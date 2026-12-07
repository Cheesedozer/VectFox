/**
 * ============================================================================
 * CORE VECTOR API CLIENT
 * ============================================================================
 * Abstraction layer for vector operations.
 * Routes to different backends: ST's Vectra API (Standard) or Qdrant.
 *
 * Embeddings are always generated server-side (by ST or the Similharity
 * plugin); this module never embeds text in the browser.
 *
 * Functions:
 * - getSavedHashes() - GET existing hashes from a collection
 * - insertVectorItems() - POST embeddings to backend
 * - queryCollection() - POST query to find similar vectors
 * - queryMultipleCollections() - POST query across multiple collections
 * - deleteVectorItems() - DELETE specific hashes
 * - purgeVectorIndex() - DELETE entire collection
 * - purgeAllVectorIndexes() - DELETE all collections
 * - purgeFileVectorIndex() - DELETE file-specific collection
 *
 * @author Base: Cohee#1207 | VectFox: Backend abstraction
 * ============================================================================
 */

import { getRequestHeaders } from '../../../../../script.js';
import { getBackend, getBackendForCollection, invalidateBackendHealth, recordQuery, recordInsert, recordDelete, recordError } from '../backends/backend-manager.js';
import { resolveBackendForCollection, getRegistryBackend } from './collection-ids.js';
import { getModelFromSettings, getEmbeddingRequestParams } from './providers.js';
import { getOverfetchAmount } from './keyword-boost.js';
import { applyBM25Scoring, porterStemmer } from './bm25-scorer.js';
import { hybridSearch } from './hybrid-search.js';
import { extractQueryKeywords, RETRIEVAL_KEYWORD_LEVELS, isCJKToken } from './query-keyword-extractor.js';
import { log } from './log.js';

/**
 * Lazy + best-effort cache invalidation for the corpus-IDF stats.
 *
 * Called from the chunk-write paths (insert / delete / purge). Any failure
 * here must NOT break the write — worst case is stale IDF until the next page
 * reload, which is the pre-fix behavior anyway. Dynamic import keeps the
 * corpus-stats module load deferred to when it's actually needed.
 */
async function _invalidateCorpusStats(collectionId, reason) {
    if (!collectionId) return;
    try {
        const mod = await import('./corpus-stats.js');
        mod.clearCorpusStatsCache(collectionId);
        log.trace(`[CorpusStats] Invalidated cache for ${collectionId} (${reason})`);
    } catch (err) {
        // Silent — invalidation is best-effort. Stale stats are acceptable;
        // a stack trace mid-write is not.
    }
}

/**
 * Session cache for getSavedHashes(collectionId, settings, includeMetadata=true) —
 * the full-collection metadata variant used by chat-vectorization.js's
 * expandSummaryChunks/fetchForceLinkedChunks on every message retrieval that
 * surfaces a summary/force-linked chunk. Uncached, that call downloads the
 * ENTIRE collection (hashes via backend.getSavedHashes + a second full
 * /chunks/list metadata fetch) from scratch on every message — the exact
 * full-collection scan vector search exists to avoid, and it can fire twice
 * in one rearrangeChat call (expandSummaryChunks then fetchForceLinkedChunks).
 *
 * Deliberately NOT applied to the includeMetadata=false (plain hashes) path —
 * insertVectorItems' dedup-by-hash logic reads that path and needs a fresh
 * result on every call, not a cached one.
 *
 * Same lazy-rebuild invalidation policy as corpus-stats.js: entries are
 * dropped on write, not eagerly rebuilt, so the cost lands on the next read.
 */
const _savedHashesMetaCache = new Map(); // collectionId -> {hashes, metadata}
const _savedHashesMetaInflight = new Map(); // collectionId -> Promise (dedupe concurrent fetches)

/**
 * Clears the getSavedHashes(..., true) cache. Mirrors clearCorpusStatsCache's
 * shape (collectionId or omit-for-all) so both caches invalidate the same way
 * from the same call sites.
 * @param {string} [collectionId]
 */
export function clearSavedHashesMetaCache(collectionId) {
    if (collectionId) {
        _savedHashesMetaCache.delete(collectionId);
        _savedHashesMetaInflight.delete(collectionId);
    } else {
        _savedHashesMetaCache.clear();
        _savedHashesMetaInflight.clear();
    }
}

function _invalidateSavedHashesMetaCache(collectionId, reason) {
    if (!collectionId) return;
    if (!_savedHashesMetaCache.has(collectionId) && !_savedHashesMetaInflight.has(collectionId)) return;
    clearSavedHashesMetaCache(collectionId);
    log.trace(`[SavedHashesMeta] Invalidated cache for ${collectionId} (${reason})`);
}
import AsyncUtils from '../utils/async-utils.js';
import {
    RETRY_MAX_ATTEMPTS,
    RETRY_INITIAL_DELAY_MS,
    RETRY_MAX_DELAY_MS,
    RETRY_BACKOFF_MULTIPLIER,
    VECTOR_LIST_LIMIT
} from './constants.js';

/**
 * VEC-33: Wrapper for backend operations that invalidates health cache on error
 * @param {Function} operation - Async function that performs the backend operation
 * @param {object} settings - Settings object (used to determine backend name)
 * @returns {Promise<any>} Result of the operation
 * @throws {Error} Re-throws the original error after invalidating cache
 */
async function withHealthInvalidation(operation, settings) {
    try {
        return await operation();
    } catch (error) {
        // Invalidate health cache for the backend that failed
        const backendName = settings?.vector_backend || 'standard';
        invalidateBackendHealth(backendName, error);
        throw error;
    }
}

/**
 * Rate limiter that respects user settings dynamically.
 */
class DynamicRateLimiter {
    constructor() {
        this.timestamps = [];
    }

    /**
     * Executes a function if rate limits allow, or waits until they do.
     * @param {Function} fn Function to execute
     * @param {object} settings Settings containing rate_limit_calls and rate_limit_interval
     * @returns {Promise<any>} Result of the function
     */
    async execute(fn, settings) {
        const maxCalls = settings.rate_limit_calls || 0; // 0 = disabled
        const intervalMs = (settings.rate_limit_interval || 60) * 1000;

        if (maxCalls <= 0) {
            return await fn();
        }

        // Clean up old timestamps
        const now = Date.now();
        this.timestamps = this.timestamps.filter(t => now - t < intervalMs);

        if (this.timestamps.length >= maxCalls) {
            // Calculate wait time
            const oldest = this.timestamps[0];
            const waitTime = (oldest + intervalMs) - now;

            if (waitTime > 0) {
                log.verbose(`VectFox: Rate limit reached. Waiting ${Math.round(waitTime / 1000)}s...`);
                await AsyncUtils.sleep(waitTime + 100); // Add small buffer
            }

            // Recursive call to re-check
            return this.execute(fn, settings);
        }

        // Add timestamp and execute
        this.timestamps.push(Date.now());
        return await fn();
    }
}

// Global rate limiter instance
const dynamicRateLimiter = new DynamicRateLimiter();

/**
 * Helper to batch array into chunks
 * @template T
 * @param {T[]} array
 * @param {number} size
 * @returns {T[][]}
 */
function chunkArray(array, size) {
    const chunks = [];
    for (let i = 0; i < array.length; i += size) {
        chunks.push(array.slice(i, i + size));
    }
    return chunks;
}

/**
 * callWithHedge — fire a duplicate request after a threshold to dodge connection-level
 * routing stalls on multi-upstream embedding providers (OpenRouter, SiliconFlow behind
 * the vllm slot, etc.). Race-first-wins via Promise — whoever finishes first settles.
 *
 * Why it works: routing affinity at OpenRouter and similar gateways is per-HTTP-connection.
 * Once your traffic lands on a stuck upstream, the SAME request stays stuck until ST's
 * 120s timeout fires. A NEW connection at t=15s gets a fresh routing decision and often
 * lands on a healthy upstream — confirmed 2026-05-30 (attempt 1 hung 120s, identical
 * payload on attempt 2 succeeded in 1.1s).
 *
 * Safety: same input → deterministic embedding → same hash → Qdrant upsert idempotent on
 * point ID. Whichever attempt wins, the data is correct. Late-arriving losers harmlessly
 * upsert the same point with identical data.
 *
 * Hedge-fatal: if all (maxHedges + 1) attempts fail (or are still in flight) by the hard
 * cutoff at (maxHedges + 1) × thresholdMs, throw an error with `name === 'HedgeFatalError'`
 * and `isHedgeFatal === true`. The shouldRetry filter in RETRY_CONFIG checks this flag and
 * skips retrying — the user can resume manually via Continue button. See
 * plans/embedding-resilience-hedge-and-diagnostics.md §6.
 *
 * @param {Function} fn - Async function to call (each invocation must be safe to repeat)
 * @param {number} thresholdMs - Time between attempts (e.g., 15000)
 * @param {number} maxHedges - Number of hedges to fire after primary (e.g., 3)
 * @param {object} ctx - { debugOn, batchIdx, totalBatches, provider } for logging
 * @returns {Promise<*>} - Result of the first attempt to succeed
 */
export async function callWithHedge(fn, thresholdMs, maxHedges, ctx) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timers = [];
        const errors = [];
        const controllers = [];
        const { debugOn, batchIdx, totalBatches, provider } = ctx || {};

        const isRateLimitError = (e) => {
            if (!e) return false;
            if (e.status === 429) return true;
            const msg = String(e.message || '');
            return /\b429\b|rate[\s_-]?limit|too many requests/i.test(msg);
        };

        const settle = (kind, val, winnerIdx = -1) => {
            if (settled) return;
            settled = true;
            for (const t of timers) clearTimeout(t);
            // Abort all losing/in-flight attempts so they stop consuming API quota
            controllers.forEach((ctrl, idx) => {
                if (idx !== winnerIdx && !ctrl.signal.aborted) {
                    try { ctrl.abort(); } catch (_) {}
                }
            });
            kind === 'ok' ? resolve(val) : reject(val);
        };

        const label = (i) => (i === 0 ? 'primary' : `hedge ${i}/${maxHedges}`);

        const fire = (attemptIdx) => {
            const start = performance.now();
            const controller = new AbortController();
            controllers[attemptIdx] = controller;
            fn(controller.signal).then(
                (r) => {
                    if (settled) return; // someone else already won
                    if (attemptIdx > 0) {
                        // A hedge (not the primary) won — recovered-from anomaly.
                        const elapsed = ((performance.now() - start) / 1000).toFixed(1);
                        log.warn(`VectFox: hedge — ${label(attemptIdx)} WON for batch ${batchIdx}/${totalBatches} via ${provider} after ${elapsed}s`);
                    } else {
                        const elapsed = ((performance.now() - start) / 1000).toFixed(1);
                        log.lifecycle(`VectFox: hedge — primary WON for batch ${batchIdx}/${totalBatches} via ${provider} after ${elapsed}s`);
                    }
                    settle('ok', r, attemptIdx);
                },
                (e) => {
                    if (settled) return;
                    errors.push({ attemptIdx, error: e });
                    if (debugOn) {
                        const elapsed = ((performance.now() - start) / 1000).toFixed(1);
                        log.warn(
                            `VectFox: hedge — ${label(attemptIdx)} FAILED after ${elapsed}s for batch ${batchIdx}/${totalBatches} — ${e?.name || 'Error'}: ${e?.message || e}`,
                        );
                    }
                    // Abort short-circuit: user pressed Stop, every future hedge would
                    // also bail with AbortError before even making the HTTP request.
                    if (e?.name === 'AbortError') {
                        settle('err', e);
                        return;
                    }
                    // Rate-limit (HTTP 429) short-circuit: do NOT fire more concurrent
                    // hedges into a throttled endpoint, and do NOT tag isHedgeFatal so
                    // outer AsyncUtils.retry backs off cleanly instead of aborting bulk jobs.
                    if (isRateLimitError(e)) {
                        settle('err', e);
                        return;
                    }
                    // A permanent error (bad key, bad model, 4xx) will fail the same way
                    // on every hedge; report it now, unchanged, instead of waiting out
                    // the cutoff and replacing it with a HedgeFatalError.
                    if (!RETRY_CONFIG.shouldRetry(e)) {
                        settle('err', e);
                        return;
                    }
                    // Transient failures don't settle — a later hedge may still succeed
                },
            );
        };

        // Primary at t=0
        fire(0);

        // Schedule hedges at t=thresholdMs, 2×thresholdMs, ..., maxHedges×thresholdMs
        for (let i = 1; i <= maxHedges; i++) {
            timers.push(setTimeout(() => {
                if (!settled) {
                    if (debugOn) {
                        log.warn(
                            `VectFox: hedge ${i}/${maxHedges} firing at t=${(i * thresholdMs) / 1000}s — batch ${batchIdx}/${totalBatches} via ${provider} (primary still slow)`,
                        );
                    }
                    fire(i);
                }
            }, i * thresholdMs));
        }

        // Hard fatal cutoff at t=(maxHedges + 1) × thresholdMs.
        // Catches both "all attempts failed" and "all attempts still in flight, none returned"
        // — either way, after 4 attempts to a routing-variant provider, more retries won't help.
        timers.push(setTimeout(() => {
            if (settled) return;
            const lastError = errors.length ? errors[errors.length - 1].error : null;
            const tail = lastError
                ? `last error: ${lastError?.name || 'Error'}: ${lastError?.message || lastError}`
                : `${maxHedges + 1} attempts still in-flight at cutoff, none returned`;
            const fatalErr = new Error(
                `Hedge fatal: ${maxHedges + 1} attempts to ${provider} over ${((maxHedges + 1) * thresholdMs) / 1000}s — ${tail}`,
            );
            fatalErr.name = 'HedgeFatalError';
            fatalErr.isHedgeFatal = true;
            settle('err', fatalErr);
        }, (maxHedges + 1) * thresholdMs));
    });
}

// Retry configuration for transient failures (matches AsyncUtils.retry signature)
const RETRY_CONFIG = {
    maxAttempts: RETRY_MAX_ATTEMPTS,
    delay: RETRY_INITIAL_DELAY_MS,
    maxDelay: RETRY_MAX_DELAY_MS,
    backoffFactor: RETRY_BACKOFF_MULTIPLIER,
    shouldRetry: (error) => {
        // Hedge-fatal errors carry an isHedgeFatal flag. After hedge already
        // burned 4 fresh-connection attempts in ~60s without success, an
        // immediate outer retry would just trigger another 60s of hedge —
        // upstream is genuinely broken for our payload. Throw straight up to
        // the coordinator so the user can press Continue later. See
        // plans/embedding-resilience-hedge-and-diagnostics.md §6.5.
        if (error?.isHedgeFatal === true) return false;
        // Catch AbortSignal.timeout()'s DOMException ("TimeoutError" / message
        // "signal timed out") before the keyword fallback. The string "timed
        // out" is a separate word form from "timeout" and the keyword list
        // missed it, so OpenRouter embedding stalls that tripped ST's HTTP
        // timeout silently bypassed retry and killed the backfill mid-run.
        // See production failure 2026-05-30 10:26:26 — Doc/log.txt.
        if (error?.name === 'TimeoutError') return true;
        const message = error?.message?.toLowerCase() || '';
        const isRetryable =
            message.includes('network') ||
            message.includes('timeout') ||
            message.includes('timed out') ||
            message.includes('failed to fetch') ||
            message.includes('fetch') ||
            message.includes('suspended') ||
            message.includes('429') ||
            message.includes('rate limit') ||
            message.includes('too many requests') ||
            message.includes('502') ||
            message.includes('503') ||
            message.includes('504');
        return isRetryable;
    }
};

/**
 * Gets the saved hashes for a collection
 * @param {string} collectionId Collection ID
 * @param {object} settings VectFox settings object
 * @param {boolean} includeMetadata If true, returns {hashes: [], metadata: []} instead of just hashes
 * @returns {Promise<number[]|{hashes: number[], metadata: object[]}>} Saved hashes or full data
 */
export async function getSavedHashes(collectionId, settings, includeMetadata = false) {
    if (!includeMetadata) {
        const backend = await getBackend(settings);
        return await backend.getSavedHashes(collectionId, settings);
    }

    const cached = _savedHashesMetaCache.get(collectionId);
    if (cached) return cached;

    const inflight = _savedHashesMetaInflight.get(collectionId);
    if (inflight) return inflight;

    const promise = _fetchSavedHashesWithMetadata(collectionId, settings)
        .then(result => {
            // Only cache the full {hashes, metadata} shape — the hashes-only
            // fallback (plugin call failed) must not poison the next call
            // into skipping metadata forever.
            if (result && typeof result === 'object' && !Array.isArray(result)) {
                _savedHashesMetaCache.set(collectionId, result);
            }
            return result;
        })
        .finally(() => {
            _savedHashesMetaInflight.delete(collectionId);
        });
    _savedHashesMetaInflight.set(collectionId, promise);
    return promise;
}

/**
 * Uncached full fetch backing getSavedHashes(..., true) — hashes from the
 * backend plus full metadata from the unified /chunks/list plugin endpoint
 * (works across all backends). Split out so the cache wrapper above can
 * dedupe concurrent calls and skip this entirely on a warm cache.
 */
async function _fetchSavedHashesWithMetadata(collectionId, settings) {
    const resolved = resolveBackendForCollection(collectionId);
    const bareCollectionId = resolved.collectionId;
    const backend = resolved.backend
        ? await getBackendForCollection(resolved.backend, settings)
        : await getBackend(settings);

    if (typeof backend?.listChunks === 'function') {
        try {
            const data = await backend.listChunks(bareCollectionId, settings, { limit: VECTOR_LIST_LIMIT });
            if (Array.isArray(data?.items)) {
                const hashes = [];
                const metadata = [];
                for (const item of data.items) {
                    const hash = item?.hash;
                    hashes.push(hash);
                    const baseMeta = (item?.metadata && typeof item.metadata === 'object') ? item.metadata : {};
                    const text = typeof item?.text === 'string'
                        ? item.text
                        : (typeof baseMeta.text === 'string' ? baseMeta.text : undefined);
                    metadata.push({
                        ...baseMeta,
                        ...(hash !== undefined ? { hash } : {}),
                        ...(text !== undefined ? { text } : {}),
                    });
                }
                return { hashes, metadata };
            }
        } catch (error) {
            log.warn('VectFox: Failed to get full metadata from listChunks, falling back to hashes only:', error?.message || error);
        }
    }

    // Fallback: return hashes as array (no-plugin / native ST path)
    return await backend.getSavedHashes(bareCollectionId, settings);
}

/**
 * Inserts vector items into a collection
 * Handles batching and rate limiting.
 * @param {string} collectionId - The collection to insert into
 * @param {{ hash: number, text: string }[]} items - The items to insert
 * @param {object} settings VectFox settings object
 * @param {Function} onProgress - Optional callback (embedded, total) => void for progress updates
 * @returns {Promise<void>}
 */
export async function insertVectorItems(collectionId, items, settings, onProgress = null, abortSignal = null) {
    const backend = await getBackend(settings);

    try {
        // Embeddings are generated server-side - the backend handles everything
        // VEC-6: Use configurable batch size for optimized bulk inserts
        // Some providers need smaller batches - Ollama and Transformers work best with batch size of 1
        // Qdrant with local GPU sources (transformers/ollama) also defaults to 1:
        // the Similharity server embeds all items in a single HTTP request sequentially,
        // so 5 items = 5×T on the GPU inside one request, which 504s for large models.
        // Sending 1 item per call keeps each request under the gateway timeout.
        // API-based sources (openrouter, vllm) can batch safely — the server
        // runs those in parallel so total time stays ~T regardless of item count.
        const localGpuSources = new Set(['transformers', 'ollama']);
        const configuredBatchSize = settings.insert_batch_size || 50;
        const hasExplicitBatchSize = !!settings.insert_batch_size;
        const hasRateLimit = settings.rate_limit_calls > 0;

        // Parallel-split insert — see plans/embedding-resilience-hedge-and-diagnostics.md §5.
        // Default behavior: each event becomes its own embedding+insert POST, fired in
        // parallel waves. Contains the blast radius when ONE upstream worker is stuck
        // (SiliconFlow, vLLM-the-software) or ONE routing decision is bad (OpenRouter) —
        // the stuck item retries in isolation while the rest finish normally.
        //
        // The `vector_group_embedding_call` setting (UI checkbox in the Core tab →
        // Embedding section — path-agnostic, applies to every caller of insertVectorItems
        // including EventBase ingestion AND content/document vectorization in
        // content-vectorization.js). Default unchecked. Checking it
        // opts INTO the legacy production behavior: a single batched POST containing all
        // items. Cheaper (fewer HTTP calls) but ONE stuck item hangs the WHOLE batch —
        // see the 555s monster batches observed 2026-05-30.
        //
        // Gated to non-local, non-rate-limited providers regardless of the setting —
        // Ollama already uses batch=1 sequentially, and rate-limit requires serial
        // execution via dynamicRateLimiter.
        const groupEmbeddingCall = settings?.vector_group_embedding_call === true;
        const shouldParallelSplit = (
            !groupEmbeddingCall
            && !localGpuSources.has(settings.source)
            && !hasRateLimit
            && items.length > 1
        );

        // Force 1-item batches for local GPU sources unless user overrides explicitly.
        // Also force 1-item batches when parallel-split experiment is active.
        const BATCH_SIZE = shouldParallelSplit
            ? 1
            : ((!hasExplicitBatchSize && localGpuSources.has(settings.source)) ? 1 : configuredBatchSize);
        const batches = chunkArray(items, BATCH_SIZE);

        log.verbose(`VectFox: Processing ${items.length} items in ${batches.length} batch(es) of up to ${BATCH_SIZE}${hasRateLimit ? ` with rate limit (Max ${settings.rate_limit_calls} calls / ${settings.rate_limit_interval}s)` : ''}${shouldParallelSplit ? ` [parallel-split: ${batches.length} concurrent POSTs in waves of up to 16]` : ''}`);

        if (abortSignal?.aborted) throw Object.assign(new Error('Vectorization stopped by user'), { name: 'AbortError' });

        // Hedge gating — opt-in via `vector_hedge_after_ms` setting (0 = off).
        // Skipped for local providers where opening a new HTTP connection wouldn't
        // change routing (Ollama / transformers all land on
        // the same single endpoint regardless of connection identity).
        // See plans/embedding-resilience-hedge-and-diagnostics.md §6.
        const rawHedgeAfterMs = Number(settings?.vector_hedge_after_ms) || 0;
        const HEDGE_MAX_COUNT = 3;
        const hedgeEnabled = (
            rawHedgeAfterMs > 0
            && !localGpuSources.has(settings.source)
        );
        const hedgeAfterMs = hedgeEnabled ? rawHedgeAfterMs : 0;

        if (hedgeEnabled) {
            log.lifecycle(`VectFox: hedge enabled — threshold ${hedgeAfterMs}ms, max ${HEDGE_MAX_COUNT} hedges, total budget ${((HEDGE_MAX_COUNT + 1) * hedgeAfterMs) / 1000}s per insert call`);
        }

        // Factored-out per-batch retry+log closure shared by serial and parallel paths.
        // Each invocation gets its OWN attempt counter and timing — under parallel-split
        // the per-item logs interleave but each line carries `batch X/Y` so they remain
        // attributable.
        const makeProcessBatch = (batch, batchIdx, batchItemCount) => async () => {
            let attemptCount = 0;
            await AsyncUtils.retry(async () => {
                attemptCount++;
                const attemptStart = performance.now();
                const debugOn = log.enabled('verbose');
                log.verbose(
                    `VectFox: insert batch ${batchIdx}/${batches.length} attempt ${attemptCount}/${RETRY_CONFIG.maxAttempts} — POST ${batchItemCount} item(s) via ${settings.source}${hedgeEnabled ? ' [hedge armed]' : ''}`,
                );
                try {
                    if (abortSignal?.aborted) throw Object.assign(new Error('Vectorization stopped by user'), { name: 'AbortError' });
                    const insertCall = (hedgeSignal = null) => {
                        const effectiveSignal = (abortSignal && hedgeSignal && typeof AbortSignal?.any === 'function')
                            ? AbortSignal.any([abortSignal, hedgeSignal])
                            : (abortSignal || hedgeSignal || null);
                        return backend.insertVectorItems(collectionId, batch, settings, effectiveSignal);
                    };
                    if (hedgeEnabled) {
                        await callWithHedge(insertCall, hedgeAfterMs, HEDGE_MAX_COUNT, {
                            debugOn,
                            batchIdx,
                            totalBatches: batches.length,
                            provider: settings.source,
                        });
                    } else {
                        await insertCall();
                    }
                    if (attemptCount > 1) {
                        const elapsed = ((performance.now() - attemptStart) / 1000).toFixed(1);
                        log.verbose(
                            `VectFox: insert batch ${batchIdx}/${batches.length} attempt ${attemptCount} succeeded after ${elapsed}s`,
                        );
                    }
                } catch (err) {
                    // Per-attempt failure log with elapsed time + provider + batch size.
                    // Without elapsed, "TimeoutError: signal timed out" tells you
                    // nothing — was it a fast connection refusal or a 120s upstream
                    // stall? Knowing the duration distinguishes "vLLM is down" (fails
                    // in <1s) from "OpenRouter routing storm" (fails at exactly
                    // ST's ~120s HTTP timeout). The provider/items context narrows
                    // where in the call chain it died: ST request → embedding
                    // provider call → Qdrant upsert.
                    if (debugOn) {
                        const elapsed = ((performance.now() - attemptStart) / 1000).toFixed(1);
                        log.warn(
                            `VectFox: insert batch ${batchIdx}/${batches.length} attempt ${attemptCount}/${RETRY_CONFIG.maxAttempts} FAILED after ${elapsed}s — ${err?.name || 'Error'}: ${err?.message || err} (provider=${settings.source}, items=${batchItemCount})`,
                        );
                    }
                    throw err;
                }
            }, RETRY_CONFIG);
        };

        if (shouldParallelSplit) {
            // Parallel waves of up to MAX_PARALLEL concurrent inserts. Each batch is 1
            // item with its own RETRY_CONFIG budget. Promise.allSettled lets all in-flight
            // finish even if one fails — successful ones are durable in Qdrant. If any
            // failed after retries, throw composite so the coordinator marks the WHOLE
            // batch failed (windows stay unmarked; resume re-extracts and hash-deterministic
            // upsert idempotently re-inserts the already-durable items).
            const MAX_PARALLEL = 16;
            for (let wave = 0; wave < batches.length; wave += MAX_PARALLEL) {
                const slice = batches.slice(wave, wave + MAX_PARALLEL);
                const results = await Promise.allSettled(
                    slice.map((batch, idx) => {
                        const processBatch = makeProcessBatch(batch, wave + idx + 1, batch.length);
                        return processBatch();
                    }),
                );
                const failed = results.filter(r => r.status === 'rejected');
                if (failed.length > 0) {
                    const sample = failed[0].reason;
                    // Hedge-fatal propagation: if ANY of the wave's failures hit hedge-fatal
                    // (4 fresh-connection attempts in 60s with no success), the upstream is
                    // genuinely broken for our payload. Propagating isHedgeFatal lets the
                    // OUTER _insertWithRetry short-circuit and avoid burning 12+ minutes
                    // per retry × N retries on a wave that's certain to fail again the
                    // same way. Without this, the composite Error would hide the flag and
                    // the outer retry would re-run the whole 12-batch hedged wave 3 times
                    // (~36 minutes). Observed 2026-05-30 with similharity plugin 2.1MB
                    // truncated-JSON 500s under parallel-split + hedge concurrent load.
                    const anyHedgeFatal = failed.some(f => f.reason?.isHedgeFatal === true);
                    const composite = new Error(
                        `VectFox: ${failed.length}/${slice.length} parallel inserts in wave failed — first failure: ${sample?.name || 'Error'}: ${sample?.message || sample}`,
                    );
                    if (anyHedgeFatal) {
                        composite.name = 'HedgeFatalError';
                        composite.isHedgeFatal = true;
                    }
                    throw composite;
                }
                if (onProgress) {
                    onProgress(Math.min(wave + slice.length, items.length), items.length);
                }
            }
        } else {
            // Existing serial path — preserves rate-limited and local-GPU semantics.
            for (let i = 0; i < batches.length; i++) {
                const processBatch = makeProcessBatch(batches[i], i + 1, batches[i].length);
                if (hasRateLimit) {
                    await dynamicRateLimiter.execute(processBatch, settings);
                } else {
                    await processBatch();
                }
                if (onProgress) {
                    const embeddedCount = (i + 1) * BATCH_SIZE;
                    const actualEmbedded = Math.min(embeddedCount, items.length);
                    onProgress(actualEmbedded, items.length);
                }
            }
        }

        // VEC-18: Record successful insert operation
        recordInsert(settings?.vector_backend || 'standard', items.length);
        // Stale-stats fix: chunks just changed → next BM25 corpus-IDF query
        // must rebuild instead of returning pre-write df values. Fire-and-forget.
        _invalidateCorpusStats(collectionId, `insert ${items.length} item(s)`);
        _invalidateSavedHashesMetaCache(collectionId, `insert ${items.length} item(s)`);
    } catch (error) {
        // VEC-18: Record error
        recordError(settings?.vector_backend || 'standard', error);
        throw error;
    }
}

/**
 * Deletes vector items from a collection
 *
 * Deliberately does NOT invalidate the Auto-Reformat cache: inserted chunk
 * hashes can differ from cached chunk text (glossary injection mutates text
 * before insert), so hash-matching is unsound, and a partial delete doesn't
 * mean the source was never reformatted. The reuse-vs-rerun prompt in
 * runAutoReformat covers this case.
 *
 * @param {string} collectionId - The collection to delete from
 * @param {number[]} hashes - The hashes of the items to delete
 * @param {object} settings VectFox settings object
 * @returns {Promise<void>}
 */
export async function deleteVectorItems(collectionId, hashes, settings) {
    const backend = await getBackend(settings);
    try {
        // VEC-33: Wrap with health invalidation
        const result = await withHealthInvalidation(
            () => backend.deleteVectorItems(collectionId, hashes, settings),
            settings
        );
        // VEC-18: Record successful delete operation
        recordDelete(settings?.vector_backend || 'standard', hashes.length);
        // Stale-stats fix: corpus shrank.
        _invalidateCorpusStats(collectionId, `delete ${hashes?.length || 0} hash(es)`);
        _invalidateSavedHashesMetaCache(collectionId, `delete ${hashes?.length || 0} hash(es)`);
        return result;
    } catch (error) {
        // VEC-18: Record error
        recordError(settings?.vector_backend || 'standard', error);
        throw error;
    }
}

let _embedEndpointUnsupported = false;

/** Test-only reset for the /get-embedding capability flag. */
export function _resetEmbedQueryOnceCacheForTests() {
    _embedEndpointUnsupported = false;
}

/**
 * Computes a single dense query vector once per turn via Similharity's
 * `/api/plugins/similharity/get-embedding` endpoint so querying 5+ collections
 * across EventBase + ChunkBase + World Info reuses one embedding call instead
 * of 6–10 redundant provider calls.
 *
 * Gracefully returns `null` when non-Qdrant, when the plugin doesn't expose
 * `/get-embedding` (404/405/501 — memoized for the session so we never pay
 * repeated 404 round-trips), or on any network error.
 *
 * @param {string} queryText
 * @param {object} settings
 * @returns {Promise<number[]|null>}
 */
export async function embedQueryOnce(queryText, settings) {
    if (_embedEndpointUnsupported) return null;
    if (!queryText || !String(queryText).trim()) return null;
    if ((settings?.vector_backend || 'standard') !== 'qdrant') return null;

    try {
        const response = await fetch('/api/plugins/similharity/get-embedding', {
            method: 'POST',
            headers: getRequestHeaders(),
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({
                text: String(queryText),
                texts: [String(queryText)],
                ...getEmbeddingRequestParams(settings),
            }),
        });
        if (!response.ok) {
            if (response.status === 404 || response.status === 405 || response.status === 501) {
                _embedEndpointUnsupported = true;
            }
            return null;
        }
        const data = await response.json();
        const vec = Array.isArray(data?.vector)
            ? data.vector
            : Array.isArray(data?.embedding)
                ? data.embedding
                : Array.isArray(data?.embeddings?.[0])
                    ? data.embeddings[0]
                    : Array.isArray(data?.vectors?.[0])
                        ? data.vectors[0]
                        : null;
        return Array.isArray(vec) && vec.length > 0 ? vec : null;
    } catch {
        return null;
    }
}

/**
 * Queries a single collection for similar vectors
 * Applies keyword boost system: overfetch → boost → trim
 * @param {string} collectionId - The collection to query
 * @param {string} searchText - The text to query
 * @param {number} topK - The number of results to return
 * @param {object} settings VectFox settings object
 * @param {object} [filters] Optional payload filters plus optional { queryVector, minSimilarity }
 * @returns {Promise<{ hashes: number[], metadata: object[]}>} - Hashes and metadata of the results
 */
export async function queryCollection(collectionId, searchText, topK, settings, filters = {}) {
    // Canonical routing (Doc/collection_helper.md): resolveBackendForCollection accepts either form
    //   (registry-key "backend:id" or bare ID) and returns the backend label
    //   plus the BARE collectionId for downstream calls. Falls back to
    //   getBackend(settings) only when BOTH resolution paths fail, which
    //   should never happen for a well-formed VectFox collection ID.
    const resolved = resolveBackendForCollection(collectionId);
    const bareCollectionId = resolved.collectionId;
    const backend = resolved.backend
        ? await getBackendForCollection(resolved.backend, settings)
        : await getBackend(settings);

    // Separate retrieval hints (queryVector / minSimilarity) from Qdrant payload filters
    const {
        queryVector = null,
        minSimilarity = null,
        ...payloadFilters
    } = filters || {};

    // Append concepts_any terms to the query text so BM25 naturally boosts events containing
    // those theme words — without hard-filtering anything out.
    let effectiveQuery = searchText;
    let effectiveQueryVector = queryVector;
    if (Array.isArray(payloadFilters.concepts_any) && payloadFilters.concepts_any.length > 0) {
        effectiveQuery = `${searchText} ${payloadFilters.concepts_any.join(' ')}`;
        effectiveQueryVector = null; // query text changed, let backend re-embed or match sparse
        if (log.enabled('lifecycle')) {
            log.verbose(`[VectFox] concepts_any appended to query text: [${payloadFilters.concepts_any.join(', ')}]`);
        }
    }

    // Three-case routing:
    //   A3 — server-side hybrid (Qdrant with prefer_native ON) — dense vector search +
    //         full-corpus payload/text keyword matching via Qdrant scroll, fused in plugin code
    //         (NOT Qdrant native dense+sparse-vector hybrid; no sparse vectors stored)
    //   A2 — client-side hybrid over ANN candidates (standard backend, method = 'hybrid')
    //   A1 — BM25 re-rank of ANN top-K (standard backend default, method = 'bm25')
    const nativeHybridAvailable = backend?.supportsHybridSearch?.() === true;
    const preferNative = settings.hybrid_native_prefer !== false;
    const useHybridPath = (nativeHybridAvailable && preferNative) || settings.keyword_scoring_method === 'hybrid';

    if (useHybridPath) {
        if (log.enabled('lifecycle')) {
            const reason = nativeHybridAvailable && preferNative ? 'native' : 'client-side';
            log.verbose(`[VectFox] Hybrid search (${reason}), dispatching to hybrid search module`);
        }
        const queryStart = Date.now();
        try {
            const result = await hybridSearch(collectionId, effectiveQuery, topK, settings, {
                filters: payloadFilters,
                queryVector: effectiveQueryVector,
                minSimilarity,
            });
            const queryLatency = Date.now() - queryStart;
            recordQuery(resolved.backend || settings?.vector_backend || 'standard', queryLatency);
            if (log.enabled('lifecycle')) {
                const scores = (result.metadata || []).map(m => (m.score ?? 0).toFixed(4));
                const fusionMethod = (settings.hybrid_fusion_method || 'rrf').toUpperCase();
                log.verbose(`[VectFox] Hybrid search (${fusionMethod}) response: ${result.hashes?.length ?? 0} result(s) in ${queryLatency}ms, scores=[${scores.join(', ')}]`);
            }
            return result;
        } catch (error) {
            recordError(resolved.backend || settings?.vector_backend || 'standard', error);
            throw error;
        }
    }

    // Standard vector search flow (A1/A2). Filters are not supported here.
    if (Object.keys(payloadFilters).length > 0 && log.enabled('lifecycle')) {
        log.warn('[VectFox] queryCollection: filters ignored on A1/A2 Standard backend path');
    }
    // Overfetch to allow keyword-boosted chunks to surface
    const overfetchAmount = getOverfetchAmount(topK);
    // VEC-18: Track query latency for health dashboard
    const queryStart = Date.now();
    let rawResults;
    // Backend name for metrics — resolved backend wins, fall back to settings.
    const actualBackendName = resolved.backend || settings?.vector_backend || 'standard';
    try {
        const queryArgs = [bareCollectionId, effectiveQuery, overfetchAmount, settings, effectiveQueryVector];
        if (typeof minSimilarity === 'number' && minSimilarity >= 0) {
            queryArgs.push(minSimilarity);
        }
        rawResults = await backend.queryCollection(...queryArgs);
        const queryLatency = Date.now() - queryStart;
        recordQuery(actualBackendName, queryLatency);
        if (log.enabled('lifecycle')) {
            const scores = (rawResults.metadata || []).map(m => (m.score ?? 0).toFixed(4));
            log.verbose(`[EventBase] Embedding search response: ${rawResults.hashes?.length ?? 0} result(s) in ${queryLatency}ms, scores=[${scores.join(', ')}]`);
        }
    } catch (error) {
        // VEC-18: Record query error
        recordError(actualBackendName, error);
        throw error;
    }

    // Convert to format expected by keyword boost
    const resultsForBoost = rawResults.metadata.map((meta, idx) => ({
        hash: rawResults.hashes[idx],
        score: meta.score || 0,
        metadata: meta,
        text: meta.text || ''
    }));

    let finalResults = await scoreResults(resultsForBoost, effectiveQuery, topK, settings, bareCollectionId);

    if (log.enabled('trace')) {
        const idfMode = settings.bm25_use_corpus_idf ? 'corpus-IDF' : 'local-IDF';
        finalResults.forEach((r, i) => {
            log.trace(`[VectFox] #${i + 1} final=${r.score?.toFixed(4)} vector=${r.vectorScore?.toFixed(4) ?? 'n/a'} bm25=${r.bm25Score?.toFixed(4) ?? 'n/a'} (A1 BM25 re-rank, ${idfMode})`);
        });
    }

    // Convert back to expected format
    return {
        hashes: finalResults.map(r => r.hash),
        metadata: finalResults.map(r => ({
            ...r.metadata,
            score: r.score,
            originalScore: r.originalScore || r.vectorScore,
            keywordBoost: r.keywordBoost,
            bm25Score: r.bm25Score,
            normalizedBM25: r.normalizedBM25,
            vectorScore: r.vectorScore,
            matchedKeywords: r.matchedKeywords,
            matchedKeywordsWithWeights: r.matchedKeywordsWithWeights,
            keywordBoosted: r.keywordBoosted
        }))
    };
}

async function scoreResults(resultsForBoost, searchText, topK, settings, collectionId = null) {
    // Short-circuit: nothing to re-rank means no need to extract keywords or run BM25.
    if (!resultsForBoost || resultsForBoost.length === 0) {
        return [];
    }

    // A1 — BM25 re-rank over ANN top-K candidates only (no full corpus scan)
    const level = settings?.hybrid_keyword_level || 'balance';
    const maxKeywords = RETRIEVAL_KEYWORD_LEVELS[level]?.maxKeywords ?? 50;
    const rawKeywords = extractQueryKeywords(searchText, maxKeywords, settings?.cjk_tokenizer_mode);
    const queryTokens = rawKeywords.map(token => isCJKToken(token) ? token : porterStemmer(token));

    // Optional: full-corpus IDF (A/B toggle in Core → Hybrid Search & BM25).
    // Fetches and tokenizes every chunk of the collection on first use, then
    // caches in-memory for the session.
    //
    // Hardening: this is an *enhancement* on top of valid vector results. Any
    // failure — module load error, network blip, plugin 5xx, tokenizer crash —
    // must NOT discard the ANN results. We catch every failure mode, log it
    // clearly, and continue with corpusStats=null (= local-IDF BM25, the
    // pre-toggle default). Without this, a single ./corpus-stats.js import
    // error bubbles up through scoreResults → queryCollection →
    // eventbase-retrieval.js:400 catch, which discards every match.
    let corpusStats = null;
    if (settings?.bm25_use_corpus_idf === true && collectionId) {
        try {
            const mod = await import('./corpus-stats.js');
            corpusStats = await mod.getCorpusStats(collectionId, settings);
            if (!corpusStats && log.enabled('lifecycle')) {
                log.warn(`[VectFox] Corpus-IDF disabled for ${collectionId}: getCorpusStats returned null (plugin unavailable or /chunks/list failed). Falling back to local-IDF BM25.`);
            }
        } catch (err) {
            log.warn(`[VectFox] Corpus-IDF unavailable for ${collectionId}, falling back to local-IDF BM25. Reason: ${err?.message || err}`);
            corpusStats = null;
        }
    }

    const bm25Results = applyBM25Scoring(resultsForBoost, searchText, {
        k1: settings.bm25_k1 || 1.5,
        b: settings.bm25_b || 0.75,
        alpha: 0.5,
        beta: 0.5,
        queryTokens,
        corpusStats,
    });
    return bm25Results.slice(0, topK);
}

/**
 * Queries multiple collections for a given text.
 * @param {string[]} collectionIds - Collection IDs to query
 * @param {string} searchText - Text to query
 * @param {number} topK - Number of results to return
 * @param {number} threshold - Score threshold
 * @param {object} settings VectFox settings object
 * @returns {Promise<Record<string, { hashes: number[], metadata: object[] }>>} - Results mapped to collection IDs
 */
export async function queryMultipleCollections(collectionIds, searchText, topK, threshold, settings) {
    const backend = await getBackend(settings);

    // Three-case routing (mirrors queryCollection):
    //   A3/A2 — native or client-side hybrid per collection
    //   A1    — BM25 re-rank after bulk ANN (below)
    const nativeHybridAvailable = backend?.supportsHybridSearch?.() === true;
    const preferNative = settings.hybrid_native_prefer !== false;
    const useHybridPath = (nativeHybridAvailable && preferNative) || settings.keyword_scoring_method === 'hybrid';

    if (useHybridPath) {
        if (log.enabled('lifecycle')) {
            const reason = nativeHybridAvailable && preferNative ? 'native' : 'client-side';
            log.verbose(`[VectFox] Hybrid search (${reason}) for multi-collection query`);
        }
        // hybridSearch has no threshold of its own; apply the caller's to the
        // vector similarity, as the standard path does in the backend.
        const applyThreshold = (result) => {
            if (!(threshold > 0) || !Array.isArray(result?.metadata)) return result;
            const keep = result.metadata.map(m => (m?.vectorScore ?? m?.score ?? 0) >= threshold);
            return {
                ...result,
                hashes: (result.hashes || []).filter((_, i) => keep[i]),
                metadata: result.metadata.filter((_, i) => keep[i]),
            };
        };
        const processedResults = {};
        for (const collectionId of collectionIds) {
            try {
                const queryStart = Date.now();
                processedResults[collectionId] = applyThreshold(await hybridSearch(collectionId, searchText, topK, settings));
                const queryLatency = Date.now() - queryStart;
                recordQuery(settings?.vector_backend || 'standard', queryLatency);
            } catch (error) {
                log.warn(`[VectFox] Hybrid search failed for ${collectionId}:`, error.message);
                recordError(settings?.vector_backend || 'standard', error);
                processedResults[collectionId] = { hashes: [], metadata: [] };
            }
        }
        return processedResults;
    }

    // Standard vector search flow
    // Get raw results from backend (with overfetch for each collection)
    const overfetchAmount = getOverfetchAmount(topK);
    // VEC-18: Track query latency for health dashboard
    const queryStart = Date.now();
    let rawResults;
    try {
        rawResults = await backend.queryMultipleCollections(collectionIds, searchText, overfetchAmount, threshold, settings);
        const queryLatency = Date.now() - queryStart;
        recordQuery(settings?.vector_backend || 'standard', queryLatency);
    } catch (error) {
        // VEC-18: Record query error
        recordError(settings?.vector_backend || 'standard', error);
        throw error;
    }

    // Apply scoring to each collection's results
    const processedResults = {};

    for (const [collectionId, collectionResults] of Object.entries(rawResults)) {
        if (!collectionResults || !collectionResults.metadata) {
            processedResults[collectionId] = collectionResults;
            continue;
        }

        // Convert to format expected by scoring functions
        const resultsForBoost = collectionResults.metadata.map((meta, idx) => ({
            hash: collectionResults.hashes[idx],
            score: meta.score || 0,
            metadata: meta,
            text: meta.text || ''
        }));

        let finalResults = await scoreResults(resultsForBoost, searchText, topK, settings, collectionId);

        // Convert back to expected format
        processedResults[collectionId] = {
            hashes: finalResults.map(r => r.hash),
            metadata: finalResults.map(r => ({
                ...r.metadata,
                score: r.score,
                originalScore: r.originalScore || r.vectorScore,
                keywordBoost: r.keywordBoost,
                bm25Score: r.bm25Score,
                normalizedBM25: r.normalizedBM25,
                vectorScore: r.vectorScore,
                matchedKeywords: r.matchedKeywords,
                matchedKeywordsWithWeights: r.matchedKeywordsWithWeights,
                keywordBoosted: r.keywordBoosted
            }))
        };
    }

    return processedResults;
}

/**
 * Purges the vector index for a collection.
 * @param {string} collectionId Collection ID to purge
 * @param {object} settings VectFox settings object
 * @returns {Promise<boolean>} True if deleted, false if not
 */
export async function purgeVectorIndex(collectionId, settings) {
    try {
        const backend = await getBackend(settings);
        await backend.purgeVectorIndex(collectionId, settings);
        log.lifecycle(`VectFox: Purged vector index for collection ${collectionId}`);
        // Stale-stats fix: entire collection is gone.
        _invalidateCorpusStats(collectionId, 'purge');
        _invalidateSavedHashesMetaCache(collectionId, 'purge');
        return true;
    } catch (error) {
        // VEC-33: Invalidate health cache on operation error
        invalidateBackendHealth(settings?.vector_backend || 'standard', error);
        log.error('VectFox: Failed to purge', error);
        return false;
    }
}

/**
 * Purges the vector index for a file.
 * @param {string} collectionId File collection ID to purge
 * @param {object} settings VectFox settings object
 * @returns {Promise<void>}
 */
export async function purgeFileVectorIndex(collectionId, settings) {
    try {
        log.lifecycle(`VectFox: Purging file vector index for collection ${collectionId}`);
        const backend = await getBackend(settings);
        await backend.purgeFileVectorIndex(collectionId, settings);
        log.lifecycle(`VectFox: Purged vector index for collection ${collectionId}`);
    } catch (error) {
        // VEC-33: Invalidate health cache on operation error
        invalidateBackendHealth(settings?.vector_backend || 'standard', error);
        log.error('VectFox: Failed to purge file', error);
    }
}

/**
 * Purges all vector indexes.
 * @param {object} settings VectFox settings object
 * @returns {Promise<void>}
 */
export async function purgeAllVectorIndexes(settings) {
    try {
        const backend = await getBackend(settings);
        await backend.purgeAllVectorIndexes(settings);
        // Every collection on this backend is gone — drop the Auto-Reformat
        // freezes that were vectorized into it (see reformat-store.js).
        const { invalidateAllVectorizedReformatCaches } = await import('./reformat-store.js');
        invalidateAllVectorizedReformatCaches(settings?.vector_backend || 'standard');
        // Every collection is gone — drop cached full-collection metadata too.
        clearSavedHashesMetaCache();
        log.lifecycle('VectFox: Purged all vector indexes');
        toastr.success('All vector indexes purged', 'Purge successful');
    } catch (error) {
        // VEC-33: Invalidate health cache on operation error
        invalidateBackendHealth(settings?.vector_backend || 'standard', error);
        log.error('VectFox: Failed to purge all', error);
        toastr.error('Failed to purge all vector indexes', 'Purge failed');
    }
}

/**
 * List chunks in a collection
 * Routes through the active backend so model is resolved via getModelFromSettings,
 * not from a stale collection.model field.
 * @param {string} collectionId - Collection ID
 * @param {object} settings - VectFox settings (must include vector_backend + source)
 * @param {object} options - {offset, limit, includeVectors}
 * @returns {Promise<{items: Array<{hash, text, metadata}>, total: number}>}
 */
export async function listChunks(collectionId, settings, options = {}) {
    const backend = await getBackend(settings);
    return await backend.listChunks(collectionId, settings, options);
}

/**
 * Update chunk text (triggers re-embedding)
 * @param {string} collectionId - Collection ID
 * @param {number} hash - Chunk hash
 * @param {string} newText - New text content
 * @param {object} settings - VectFox settings
 */
export async function updateChunkText(collectionId, hash, newText, settings, options = {}) {
    const backend = await getBackend(settings);
    const result = await backend.updateChunkText(collectionId, hash, newText, settings, options);
    _invalidateSavedHashesMetaCache(collectionId, `update chunk text (hash ${hash})`);
    return result;
}

/**
 * Update chunk metadata (no re-embedding)
 * @param {string} collectionId - Collection ID
 * @param {number} hash - Chunk hash
 * @param {object} metadata - Metadata to update (keywords, enabled, etc.)
 * @param {object} settings - VectFox settings
 * @param {object} [options] - Optional context ({ text, title, keywords }) for sparse vector re-encoding
 */
export async function updateChunkMetadata(collectionId, hash, metadata, settings, options = {}) {
    const backend = await getBackend(settings);
    const result = await backend.updateChunkMetadata(collectionId, hash, metadata, settings, options);
    _invalidateSavedHashesMetaCache(collectionId, `update chunk metadata (hash ${hash})`);
    return result;
}
