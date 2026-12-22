/**
 * ============================================================================
 * EVENTBASE WORKFLOW
 * ============================================================================
 * Top-level orchestrators for EventBase ingestion and retrieval.
 * These replace the Phase-1 throwing stubs.
 *
 * Exported:
 *   runEventBaseIngestion({ messages, chatUUID, settings, abortSignal })
 *   runEventBaseRetrieval({ chat, searchText, settings })
 * ============================================================================
 */

import { setExtensionPrompt, extension_prompts, getCurrentChatId, substituteParams } from '../../../../../script.js';
import { extension_settings, getContext } from '../../../../extensions.js';
import { getChatUUID, parseRegistryKey, COLLECTION_PREFIXES, buildRegistryKey, buildChatSearchPatterns, matchesPatterns } from './collection-ids.js';
import { getCollectionRegistry, getCollectionListing } from './collection-loader.js';
import { EXTENSION_PROMPT_TAG } from './constants.js';
import { EventBaseFatalError, EventBaseExtractionError } from './eventbase-schema.js';
import { extractEvents } from './eventbase-extractor.js';
import { insertEvents, isWindowAlreadyExtracted, markWindowExtracted, clearExtractionCachesForChat, buildEventBaseCollectionId, isLastWindowExtracted, getVectorizationTip, setVectorizationTip, shouldUseTipFallback, getIngestibleMessages, getAutoSyncMarker, getFailedWindows, findFailedWindow, recordFailedWindow, forgetFailedWindow, hasNoEventsYet, setNoEventsYet } from './eventbase-store.js';
import { getSavedHashes } from './core-vector-api.js';
import { retrieveEvents, _runOneLiveQuery, buildEventRerankParams } from './eventbase-retrieval.js';
import { retrieveEventsWithAgent } from './agentic-retrieval.js';
import { formatEventsForInjectionDetailed } from './eventbase-injection.js';
import { isCollectionEnabled, isCollectionLockedToChat, setCollectionLock, setCollectionMeta } from './collection-metadata.js';
import { getBackendForCollection } from '../backends/backend-manager.js';
import { progressTracker } from '../ui/progress-tracker.js';
import { log } from './log.js';

/** Extension prompt tag for EventBase (distinct from legacy chunks tag) */
const EVENTBASE_PROMPT_TAG = `${EXTENSION_PROMPT_TAG}_eventbase`;

/**
 * Session-memoized set of collection IDs confirmed non-empty on the backend.
 * Prevents Auto-Sync from running a remote probe on every single turn when
 * the last window is already extracted.
 */
const _verifiedNonEmptyCollections = new Set();

/**
 * Lightweight count probe for a collection: prefers backend.getStats()
 * (single cheap metadata call) over downloading every hash via getSavedHashes().
 * Returns a non-negative integer count, or null if the probe fails.
 * @param {string} collectionId
 * @param {object} settings
 * @returns {Promise<number|null>}
 */
async function _probeCollectionPointCount(collectionId, settings) {
    if (!collectionId) return null;
    try {
        const backend = await getBackendForCollection(collectionId, settings);
        if (backend && typeof backend.getStats === 'function') {
            const bareId = parseRegistryKey(collectionId).collectionId || collectionId;
            const stats = await backend.getStats(bareId, settings);
            const count = stats?.totalChunks ?? stats?.count ?? stats?.pointsCount ?? stats?.vectorCount ?? stats?.chunkCount;
            if (typeof count === 'number' && Number.isFinite(count)) {
                return count;
            }
        }
    } catch (_) {
        // Fall through to getSavedHashes fallback
    }
    try {
        const hashes = await getSavedHashes(collectionId, settings);
        return Array.isArray(hashes) ? hashes.length : null;
    } catch (_) {
        return null;
    }
}

/** LLM calls per window and run, and the waits between them. */
const EXTRACT_ATTEMPTS = 3;
const EXTRACT_BACKOFF_MS = [3000, 10000];
const MAX_RETRY_AFTER_MS = 60000;
/** After this many failed windows in a row the provider is down: one call per window is enough. */
const PROVIDER_DOWN_AFTER = 6;
/** Auto-Sync gives up on a window after this many failed runs; Continue still retries it. */
const AUTOSYNC_MAX_FAILED_RUNS = 3;

const _msgHash = m => m.hash ?? _djb2(`${m.name || ''}:${(m.mes || '').trim()}`);

/** Wait, but return at once when the user presses Stop. */
function _sleep(ms, abortSignal) {
    return new Promise(resolve => {
        if (abortSignal?.aborted) return resolve();
        const done = () => {
            clearTimeout(timer);
            abortSignal?.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        abortSignal?.addEventListener('abort', done);
    });
}

/**
 * extractEvents with retries for failures that may pass: rate limits, server
 * errors, timeouts and unreadable replies. Fatal errors and other 4xx
 * responses are thrown at once.
 */
async function _extractWithRetry(params, { attempts, abortSignal, onRetry }) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await extractEvents(params);
        } catch (err) {
            const refused = err?.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;
            if (err instanceof EventBaseFatalError || refused || attempt >= attempts || abortSignal?.aborted) throw err;
            const waitMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(EXTRACT_BACKOFF_MS[attempt - 1], err?.retryAfterMs || 0));
            log.warn(`[EventBase] Window ${params.windowIndex}: attempt ${attempt}/${attempts} failed, retrying in ${waitMs / 1000}s — ${err?.message || err}`);
            onRetry(attempt, waitMs);
            await _sleep(waitMs, abortSignal);
            if (abortSignal?.aborted) throw err;
        }
    }
}

/**
 * Find the chat's failed windows in the current messages.
 * @returns {{ found: { pos: number, record: object }[], missing: object[] }} missing = edited or deleted since
 */
function _locateFailedWindows(messages, uuid) {
    const records = getFailedWindows(uuid);
    if (records.length === 0) return { found: [], missing: [] };
    const hashes = messages.map(m => String(_msgHash(m)));
    const found = [], missing = [];
    for (const record of records) {
        const pos = hashes.findIndex((_, i) => record.hashes.every((h, j) => hashes[i + j] === h));
        if (pos >= 0) found.push({ pos, record });
        else missing.push(record);
    }
    return { found, missing };
}

/** Position in `messages` where windows start: the coverage marker, if it lies inside them. */
function _markerPosition(uuid, indexOffset = 0) {
    const marker = getAutoSyncMarker(uuid);
    return typeof marker === 'number' && marker > indexOffset ? marker - indexOffset : 0;
}

// ---------------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------------

/**
 * Run the EventBase ingestion pipeline over a slice of chat messages.
 *
 * Sliding window approach:
 *   - Window size:    settings.eventbase_window_size    (default 2; may be overridden via windowSizeOverride param)
 *   - Overlap:        settings.eventbase_window_overlap (default 0; may be overridden via windowOverlapOverride param)
 * Each window is sent to the LLM for structured event extraction.
 * Already-extracted windows are skipped (dedup by source hashes).
 *
 * Auto-sync callers pass *Override params (derived from
 * settings.eventbase_autosync_window_turns) so they don't read the settings
 * keys at all. One-off Vectorize Content and backfill callers omit the
 * overrides and read the settings keys directly.
 *
 * @param {object} params
 * @param {object[]} params.messages    - Ingestible chat messages (see getIngestibleMessages), possibly a Start-From slice
 * @param {number}  [params.indexOffset] - Position of messages[0] in the full ingestible list (Start-From slices)
 * @param {string}  [params.chatUUID]   - Override chat UUID
 * @param {object}   params.settings    - VectFox settings
 * @param {AbortSignal|null} [params.abortSignal]
 * @param {{ strategy?: string, batchSize?: number, totalChunks?: number }|null} [params.progressPlan]
 * @returns {Promise<{ eventsExtracted: number, windowsProcessed: number, windowsSkipped: number }>}
 */
export async function runEventBaseIngestion({
    messages,
    chatUUID,
    settings,
    abortSignal = null,
    progressPlan = null,
    collectionIdOverride = null,
    parallelWindows = 3,
    isAutoSync = false,
    suppressAutoSyncPopup = false,
    skipTipFallback = false,
    indexOffset = 0,
    windowSizeOverride = undefined,
    windowOverlapOverride = undefined,
    respectCoverageMarker = false,
}) {
    const uuid = chatUUID || getChatUUID();

    // Respect the global collection pause toggle before doing any extraction,
    // ingestion, or insertion work. Pause is a hard stop regardless of chat locks.
    const collectionId = collectionIdOverride || buildEventBaseCollectionId(uuid, settings?.vector_backend);

    // Lock to current chat at start so the index is populated even if vectorization is interrupted.
    // Archive collections are excluded — they are locked manually by the user.
    // Stamping scope='chat' is required for isCollectionActiveForContext() to return true:
    // it gates on scope first, so a lock without scope leaves the collection inert.
    //
    // Metadata writes go to the registry-key form ("backend:id") to match the
    // import path, loader, and cleanupOrphanedMeta. Bare-ID writes would land in
    // a different bucket and get nuked by the orphan-cleanup pass.
    const _startChatId = getCurrentChatId();
    if (_startChatId && !collectionId.startsWith(COLLECTION_PREFIXES.VECTFOX_ARCHIVE_EVENT)) {
        const _startRegistryKey = buildRegistryKey(collectionId, settings);
        setCollectionLock(_startRegistryKey, _startChatId);
        setCollectionMeta(_startRegistryKey, { scope: 'chat' });
    }

    const candidateKeys = [
        buildRegistryKey(collectionId, settings),
        collectionId,  // fallback for bare-ID entries written by older versions
    ].filter(Boolean);
    const disabledKey = candidateKeys.find(key => key && !isCollectionEnabled(key));
    if (disabledKey) {
        log.lifecycle(`[EventBase] Collection paused (key="${disabledKey}") — skipping ingestion`);
        return { eventsExtracted: 0, windowsProcessed: 0, windowsSkipped: 0 };
    }

    const windowSize = windowSizeOverride != null
        ? Math.max(2, windowSizeOverride)
        : Math.max(2, settings.eventbase_window_size || 4);
    const windowOverlap = windowOverlapOverride != null
        ? Math.max(0, Math.min(windowSize - 1, windowOverlapOverride))
        : Math.max(0, Math.min(windowSize - 1, settings.eventbase_window_overlap ?? 0));
    const step = windowSize - windowOverlap;
    const minImportanceStore = settings.eventbase_min_importance_store || 1;

    const CONCURRENCY = Math.min(8, Math.max(1, parallelWindows));

    // Coordinator mode: pipelined (default) vs serial (opt-in via "Serial
    // extract→insert" checkbox in the EventBase tab).
    //
    // - DEFAULT: pipelined — batch N's insert overlaps batch N+1's extract.
    //   ~35% faster wall time. An earlier 2026-05-30 A/B showed pipelined
    //   producing ~44% fewer events/window than serial (0.98 vs 1.74) and
    //   the gap was originally blamed on per-key concurrency contention,
    //   but it was actually a hedge bug: hedge timers fired during
    //   in-flight inserts that were still progressing, wiping events out
    //   of the queue. Bug fixed; pipelined is the safe default now.
    //
    // - SERIAL opt-in (checkbox): each batch finishes embedding before
    //   the next batch starts extracting. Safer if a future regression
    //   reintroduces the queue-wipe class of bug. Anything except explicit
    //   `false` is treated as the new pipelined default; only an explicit
    //   `true` enables serial mode.
    const disablePipeline = settings?.eventbase_disable_pipeline === true;

    if (!messages?.length) return { eventsExtracted: 0, windowsProcessed: 0, windowsSkipped: 0 };

    // Coverage start-marker gate (shared by Auto-Sync and C4 unified Continue).
    // Start window slicing directly at the marker so changing window_size never
    // skips messages or triggers a backfill storm. The up-to-date check has to
    // use the same start, or its last window never matches an extracted one.
    const sliceStartPos = isAutoSync || respectCoverageMarker ? _markerPosition(uuid, indexOffset) : 0;
    const failedToRetry = () => _locateFailedWindows(messages, uuid).found
        .filter(({ record }) => !isAutoSync || record.tries < AUTOSYNC_MAX_FAILED_RUNS);
    const isUpToDate = () => {
        const remaining = messages.slice(sliceStartPos);
        const noneNew = (isAutoSync && remaining.length < windowSize)
            || isLastWindowExtracted(remaining, windowSize, step, uuid, _msgHash);
        return noneNew && failedToRetry().length === 0;
    };

    const cacheEntries = extension_settings?.vectfox?.eventbase_extracted_windows?.[uuid];
    const hasCachedWindows = Array.isArray(cacheEntries) && cacheEntries.length > 0;

    // Fast path for Auto-Sync once this collection was confirmed non-empty in
    // the current session: O(1) quick-exit with ZERO remote HTTP calls.
    if (isAutoSync && collectionId && _verifiedNonEmptyCollections.has(collectionId)) {
        if (isUpToDate()) {
            log.lifecycle('[EventBase] Quick-exit: last window already extracted (session-verified), nothing new');
            return { eventsExtracted: 0, windowsProcessed: 0, windowsSkipped: 0 };
        }
    }

    // If the fingerprint cache says windows were extracted, verify via a cheap
    // getStats() count check (once per session for Auto-Sync; always on manual
    // backfill) that the collection wasn't externally deleted.
    // A chat without any events yet has an empty collection on purpose.
    if (hasCachedWindows && !hasNoEventsYet(uuid) && collectionId && (!isAutoSync || !_verifiedNonEmptyCollections.has(collectionId))) {
        const count = await _probeCollectionPointCount(collectionId, settings);
        if (count === 0) {
            _verifiedNonEmptyCollections.delete(collectionId);
            log.lifecycle('[EventBase] Collection is empty but cache has entries — resetting extraction caches');
            clearExtractionCachesForChat(uuid);
        } else if (typeof count === 'number' && count > 0) {
            _verifiedNonEmptyCollections.add(collectionId);
        }
    }

    // Still true while no window of this chat has produced an event.
    const noEventsYet = hasNoEventsYet(uuid)
        || !extension_settings?.vectfox?.eventbase_extracted_windows?.[uuid]?.length;

    // Quick-exit: check only the LAST complete window fingerprint against the Set cache.
    // If it's already extracted, all prior windows are done too (processed in order),
    // except the failed ones, which are remembered separately.
    if (isUpToDate()) {
        log.lifecycle(`[EventBase] Quick-exit: last window already extracted, nothing new`);
        return { eventsExtracted: 0, windowsProcessed: 0, windowsSkipped: 0 };
    }

    // Past the quick-exit: at least the last window is new, so real work will happen.
    // Fire the auto-sync popup here so it shows once per ingestion call regardless of
    // whether older windows turn out to be dedup-skipped in the loop below.
    // suppressAutoSyncPopup is set by synchronizeChat when the trigger was MESSAGE_SENT
    // (user-send mid-generation) — extraction still runs, only the toast is hidden.
    const popupAllowed = isAutoSync && !suppressAutoSyncPopup && settings.eventbase_autosync_popup !== false;
    log.verbose(`[EventBase Popup] auto-sync gate: isAutoSync=${isAutoSync}, suppressAutoSyncPopup=${suppressAutoSyncPopup}, eventbase_autosync_popup=${settings.eventbase_autosync_popup} → fire=${popupAllowed}`);
    if (popupAllowed) {
        try { toastr.info('Auto-Sync: extracting events...', 'VectFox', { timeOut: 3000 }); } catch (_) {}
    }

    // Always-on trace so the user can confirm auto-sync ran without enabling debug logging.
    // popupShown=false here means popup was suppressed (e.g. MESSAGE_SENT) — extraction still runs.
    if (isAutoSync) log.lifecycle(`[VectFox AutoSync] running — messages=${messages.length}, popupShown=${popupAllowed}`);

    if (sliceStartPos > 0) {
        log.lifecycle(`[EventBase] Coverage marker: slicing from pos=${sliceStartPos} (indexOffset=${indexOffset})`);
    }

    // start/end are positions in the full ingestible-message list
    // (getIngestibleMessages). When the caller passed a Start-From slice,
    // indexOffset is where that slice begins, so stored indices stay
    // comparable with the chat length used for recency.
    const windows = [];
    for (let pos = sliceStartPos; pos < messages.length; pos += step) {
        const endPos = Math.min(pos + windowSize - 1, messages.length - 1);
        const msgs = messages.slice(pos, endPos + 1);
        if (msgs.length < windowSize) break; // tail is incomplete — wait for more messages
        windows.push({ start: pos + indexOffset, end: endPos + indexOffset, msgs });
    }

    log.lifecycle(`[EventBase] Ingestion: ${messages.length} messages → ${windows.length} windows (size=${windowSize}, overlap=${windowOverlap})`);

    let eventsExtracted = 0;
    let windowsProcessed = 0;
    let windowsSkipped = 0;

    // Smart fast-forward: windows are processed in order, so already-extracted ones
    // cluster at the front. Linear-scan past them with cheap Set.has() lookups instead
    // of spinning up Promise.allSettled batches that do the same check 3-at-a-time.
    // The per-window inner check at line ~210 stays as a safety net for edit-in-middle
    // cases (where an old message's hash changes and breaks the contiguity assumption).
    let fastForwardSkipped = 0;
    while (fastForwardSkipped < windows.length) {
        const win = windows[fastForwardSkipped];
        const hashes = win.msgs.map(_msgHash);
        const isDone = await isWindowAlreadyExtracted(hashes, null, settings, uuid);
        if (!isDone) break;
        fastForwardSkipped++;
    }
    // Tip-based fallback: if the fingerprint cache gave 0 skips (cache empty/stale)
    // and a collection exists, read persisted vectorizationTip synchronously to
    // fast-forward past already-covered windows without probing the backend.
    const useTipFallback = shouldUseTipFallback({
        skipTipFallback,
        fastForwardSkipped,
        hasCollection: !!collectionId,
    });
    if (!useTipFallback && skipTipFallback) {
        log.lifecycle('[EventBase] shouldUseTipFallback=false — caller explicitly opted out (skipTipFallback=true)');
    }
    if (useTipFallback) {
        try {
            const tip = getVectorizationTip(uuid);
            if (typeof tip === 'number' && tip > 0) {
                let i = 0;
                while (i < windows.length && windows[i].end < tip) {
                    const win = windows[i];
                    const hashes = win.msgs.map(_msgHash);
                    if (!findFailedWindow(hashes, uuid)) markWindowExtracted(hashes, uuid);
                    i++;
                }
                if (i > 0) {
                    fastForwardSkipped = i;
                    log.lifecycle(`[EventBase] Tip-based fast-forward: skipped ${i} window(s) already in collection (tip=${tip}), starting at window ${i}`);
                }
            }
        } catch (e) {
            log.warn('[EventBase] Tip-based fast-forward failed, will re-extract from start:', e?.message || e);
        }
    }

    if (fastForwardSkipped > 0) {
        windowsSkipped = fastForwardSkipped;
        log.lifecycle(`[EventBase] Fast-forward: skipped ${fastForwardSkipped} already-extracted window(s), starting at window ${fastForwardSkipped}`);
    }

    // Put failed windows from earlier runs in front of the remaining ones.
    const failed = _locateFailedWindows(messages, uuid);
    if (indexOffset === 0) {
        // The whole chat is here, so these were edited or deleted since.
        for (const record of failed.missing) forgetFailedWindow(record.hashes, uuid);
    }
    const firstRemaining = windows[fastForwardSkipped]?.start ?? Infinity;
    const lastRemaining = windows.at(-1)?.end ?? -1;
    const retryWindows = [];
    for (const { pos, record } of failed.found) {
        const start = pos + indexOffset;
        const end = start + record.hashes.length - 1;
        if (start >= firstRemaining && end <= lastRemaining) {
            // The remaining windows cover it, possibly at another window size.
            if (!windows.some(w => w.start === start && w.end === end)) forgetFailedWindow(record.hashes, uuid);
            continue;
        }
        retryWindows.push({ start, end, msgs: messages.slice(pos, pos + record.hashes.length) });
    }
    if (retryWindows.length > 0) {
        windows.splice(fastForwardSkipped, 0, ...retryWindows);
        log.lifecycle(`[EventBase] Retrying ${retryWindows.length} window(s) that failed in an earlier run`);
    }

    const showProgressModal = !isAutoSync || settings.autosync_show_progress_modal === true;
    if (showProgressModal) {
        progressTracker.show('EventBase Extraction', windows.length, 'Windows');
    }

    const totalLegacyChunks = Number(progressPlan?.totalChunks) || 0;
    const legacyStrategy = progressPlan?.strategy || 'per_message';
    const legacyBatchSize = Math.max(1, Number(progressPlan?.batchSize) || 1);
    if (totalLegacyChunks > 0) {
        // Keep the CHUNKS card on legacy math (total + remaining), like standard vectorization.
        progressTracker.updateEmbeddingProgress(0, totalLegacyChunks);
    }

    // Windows whose extraction failed in this run, and the last reason.
    const failedNow = [];
    let failedInARow = 0;
    let lastFailure = '';
    // -----------------------------------------------------------------------
    // Pipelined extract/insert loop.
    //
    // Today's serial barrier was: dispatch 8 extracts → await all → await insert
    // → next 8. The slow tail of the extract phase + the insert phase were
    // additive, leaving the LLM lane idle while Qdrant wrote.
    //
    // The coordinator below runs ONE extract and ONE insert concurrently, with
    // a single-slot queue between them. Steady-state cycle becomes
    // max(extract_phase, insert_phase) instead of extract+insert. Per the
    // user's reference run (10.8s extract, 5.8s insert), ~35% wall-time win.
    //
    // Three helpers, three responsibilities:
    //   _runOneExtractBatch  — the existing per-window extract logic, moved
    //                          intact into a function so the coordinator can
    //                          call it as a black box.
    //   _insertWithRetry     — wraps insertEvents with up to 3 attempts +
    //                          exponential-ish backoff. Per user spec: insert
    //                          failures after 3 retries are fatal — surface
    //                          Qdrant's error to the user and bubble.
    //   _finalizeBatch       — the existing insert + mark + tip + progress
    //                          logic, moved intact. Calls _insertWithRetry.
    //                          State-mutation order preserved (insert →
    //                          markWindowExtracted → setVectorizationTip →
    //                          progress) so "no corrupted state" invariant
    //                          holds even if the user clicks Stop mid-pipeline.
    //
    // The coordinator drives 4 state variables: nextBatchFirstIdx (cursor),
    // pendingExtract (Promise|null), pendingInsert (Promise|null),
    // queuedResult (ExtractResult|null). The single-slot queue means at most
    // ONE batch is extracted-but-not-inserted at any time — deeper queue
    // would not help (slow stage gates throughput) and only adds memory +
    // complicates abort.
    // -----------------------------------------------------------------------

    /**
     * Per-batch extractor — moved verbatim from the original loop. Runs N
     * windows in parallel via Promise.allSettled, builds the {events, hashes,
     * ends} packet the finalizer needs. Throws EventBaseFatalError only when
     * the underlying LLM call surfaces one (auth/config errors).
     *
     * @param {object[]} windowsSlice
     * @param {number}   batchFirstIdx  Absolute index of this batch's first window
     * @returns {Promise<object>} ExtractResult
     */
    async function _runOneExtractBatch(windowsSlice, batchFirstIdx) {
        const batchStartedAt = performance.now();
        const batchLastIdx = batchFirstIdx + windowsSlice.length - 1;
        log.verbose(`[EventBase concurrency] Dispatching batch: windows ${batchFirstIdx}-${batchLastIdx} (size=${windowsSlice.length}, CONCURRENCY=${CONCURRENCY}) at t=${batchStartedAt.toFixed(1)}ms`);

        const batchResults = await Promise.allSettled(
            windowsSlice.map(async (win, batchOffset) => {
                const wIdx = batchFirstIdx + batchOffset;
                const winStartedAt = performance.now();
                log.verbose(`[EventBase concurrency] Window ${wIdx}: dispatched at +${(winStartedAt - batchStartedAt).toFixed(1)}ms`);

                if (abortSignal?.aborted) return { skipped: true };

                // Compute source hashes for dedup check
                const sourceHashes = win.msgs.map(_msgHash);

                // Skip if already extracted
                const alreadyDone = await isWindowAlreadyExtracted(
                    sourceHashes,
                    win.msgs.map((_, i) => win.start + i),
                    settings,
                    uuid,
                );
                if (alreadyDone) {
                    // Per-window skip log removed — the "Ingestion complete: skipped=N"
                    // summary at the end already conveys this. For a 720-message chat
                    // with windowSize=2, this used to spam ~360 lines per AI reply.
                    return { skipped: true };
                }

                if (isAutoSync && findFailedWindow(sourceHashes, uuid)?.tries >= AUTOSYNC_MAX_FAILED_RUNS) {
                    return { skipped: true };
                }

                // LLM extraction
                let rawEvents;
                const extractStart = performance.now();
                try {
                    rawEvents = await _extractWithRetry({
                        messages: win.msgs,
                        windowStart: win.start,
                        windowEnd: win.end,
                        settings,
                        windowIndex: wIdx,
                    }, {
                        attempts: failedInARow < PROVIDER_DOWN_AFTER ? EXTRACT_ATTEMPTS : 1,
                        abortSignal,
                        onRetry: (attempt, waitMs) => progressTracker.updateProgress(
                            batchFirstIdx,
                            `LLM call failed, retry ${attempt}/${EXTRACT_ATTEMPTS - 1} in ${waitMs / 1000}s...`,
                        ),
                    });
                    failedInARow = 0;
                    const extractMs = performance.now() - extractStart;
                    log.verbose(`[EventBase concurrency] Window ${wIdx}: LLM extract done in ${extractMs.toFixed(0)}ms (finished at +${(performance.now() - batchStartedAt).toFixed(1)}ms from batch start)`);
                } catch (err) {
                    // Cancellation by the user is expected and should not be logged as a failure.
                    if (abortSignal?.aborted) {
                        log.verbose(`[EventBase] Window ${wIdx}: request aborted`);
                        return { skipped: true };
                    }
                    // Remember the window: other windows of this batch may move the tip past it.
                    if (err instanceof EventBaseFatalError) {
                        recordFailedWindow(sourceHashes, uuid, false);
                        throw err; // propagate
                    }
                    recordFailedWindow(sourceHashes, uuid);
                    failedNow.push(sourceHashes);
                    failedInARow++;
                    lastFailure = String(err?.message || err);
                    const kind = err instanceof EventBaseExtractionError ? 'extraction' : 'unexpected';
                    log.warn(`[EventBase] Window ${wIdx}: ${kind} error (kept for the next run) — ${lastFailure}`);
                    return { skipped: false, events: [] };
                }

                // Attach chat_uuid to each event
                const annotated = rawEvents.map(e => ({ ...e, chat_uuid: uuid }));

                // Filter by minimum importance
                const toStore = annotated.filter(e => e.importance >= minImportanceStore);
                if (toStore.length < annotated.length) {
                    log.verbose(`[EventBase] Window ${wIdx}: dropped ${annotated.length - toStore.length} event(s) below minImportance=${minImportanceStore}`);
                }

                return { skipped: false, events: toStore, sourceHashes, windowEnd: win.end };
            }),
        );

        const extractPhaseEndedAt = performance.now();
        log.verbose(`[EventBase concurrency] Batch extract phase complete: ${(extractPhaseEndedAt - batchStartedAt).toFixed(0)}ms wall (${windowsSlice.length} window(s))`);

        // Reduce per-window results into the {events, hashes, ends} packet the
        // finalizer needs to write. Same coalescing as the original loop.
        const allEvents = [];
        const hashesToMark = [];
        const endsExtracted = [];
        for (const r of batchResults) {
            if (r.status !== 'fulfilled' || r.value?.skipped) continue;
            const { events: winEvents, sourceHashes: winHashes, windowEnd } = r.value;
            if (!winHashes) continue; // extraction failed — do not mark
            if (winEvents?.length > 0) {
                allEvents.push(...winEvents);
            }
            hashesToMark.push(winHashes);
            if (typeof windowEnd === 'number') endsExtracted.push(windowEnd);
        }

        return {
            batchFirstIdx,
            batchLastIdx,
            batchResults,
            allEvents,
            hashesToMark,
            endsExtracted,
            batchStartedAt,
            extractPhaseEndedAt,
        };
    }

    /**
     * Wraps insertEvents with up to 3 attempts. Backoff between attempts is
     * short (500ms / 1000ms) — these retries exist for transient Qdrant
     * hiccups, not for sustained outages. On exhaustion, throws an
     * EventBaseFatalError tagged "insert_failed_max_retries" so the UI can
     * popup the underlying Qdrant message (which is what the user actually
     * needs to debug). Pre-flight abort check before each attempt avoids
     * pointless retries when the user already pressed Stop.
     */
    async function _insertWithRetry(events, batchFirstIdx) {
        let lastErr;
        for (let attempt = 1; attempt <= 3; attempt++) {
            if (abortSignal?.aborted) {
                const err = new Error('Aborted before insert attempt');
                err.name = 'AbortError';
                throw err;
            }
            try {
                await insertEvents(events, settings, abortSignal, collectionId);
                // If we got here after a retry, signal recovery to the user so the
                // earlier toast ("retrying...") gets a closing parenthesis.
                if (attempt > 1) {
                    try { toastr.success(`Insert recovered on attempt ${attempt}/3`, 'VectFox', { timeOut: 4000 }); } catch (_) {}
                }
                return; // success
            } catch (err) {
                if (err?.name === 'AbortError' || abortSignal?.aborted) throw err;
                // Hedge-fatal bypass: the inner hedge already burned ~60s on 4 fresh-connection
                // attempts in parallel. Outer retry would just trigger another 60s of identical
                // hedging — same upstream, same routing pool, no new information. Throw up to
                // the coordinator so user can press Continue later when conditions improve.
                if (err?.isHedgeFatal === true) throw err;
                lastErr = err;
                log.warn(`[EventBase] Insert batch starting at window ${batchFirstIdx} attempt ${attempt}/3 failed: ${err?.message || err}`);
                if (attempt < 3) {
                    // Backoff bumped from 500/1000ms to 5s/10s. The shorter delays
                    // were too aggressive for the common failure mode we hit in
                    // practice: Qdrant under transient load returning truncated
                    // JSON. 5-10s gives the server time to settle instead of
                    // pounding it again immediately. See Doc/log.txt 2026-05-30
                    // 01:18:34 incident — Similharity threw "Unexpected end of
                    // JSON input" which is a truncated-response symptom.
                    const backoffMs = attempt === 1 ? 5000 : 10000;
                    // Visibility: tell the user this is a retry, not a hang.
                    // Without this signal, retry attempts look identical to a
                    // stall and users press Stop unnecessarily (which throws
                    // away an in-flight retry that probably would have worked).
                    try {
                        toastr.warning(
                            `Insert failed (attempt ${attempt}/3), retrying in ${backoffMs/1000}s. Server said: ${(err?.message || '').slice(0, 120)}`,
                            'VectFox — retrying',
                            { timeOut: backoffMs + 500 },
                        );
                    } catch (_) {}
                    progressTracker.updateProgress(
                        nextBatchFirstIdx,
                        `Insert retry ${attempt}/3 — waiting ${backoffMs/1000}s...`,
                    );
                    await new Promise(r => setTimeout(r, backoffMs));
                }
            }
        }
        throw new EventBaseFatalError(
            `EventBase: insert failed after 3 retries — ${lastErr?.message || lastErr}`,
            'insert_failed_max_retries',
        );
    }

    /**
     * Per-batch finalizer — calls _insertWithRetry, then marks windows
     * extracted + bumps tip + updates progress, IN THAT ORDER. The order is
     * the "no corrupted state" invariant: we never mark a window as covered
     * before its events are durable in Qdrant.
     *
     * Returns a tally the coordinator merges into the run totals. Fatal
     * insert errors bubble (Promise.race in the coordinator surfaces them).
     */
    async function _finalizeBatch(extractResult) {
        const { batchFirstIdx, batchResults, allEvents, hashesToMark, endsExtracted, batchStartedAt, extractPhaseEndedAt } = extractResult;

        let didInsert = false;
        if (!abortSignal?.aborted && allEvents.length > 0) {
            await _insertWithRetry(allEvents, batchFirstIdx);
            didInsert = true;
            if (collectionId) _verifiedNonEmptyCollections.add(collectionId);
        }
        // Mark windows once insert succeeded (even if abortSignal flipped while
        // the POST was on the wire — those events ARE durable in Qdrant, so not
        // marking would cause duplicate re-extraction on resume), or when there
        // were zero events and we were not aborted.
        if (didInsert || (!abortSignal?.aborted && allEvents.length === 0)) {
            for (const winHashes of hashesToMark) {
                markWindowExtracted(winHashes, uuid);
            }
            for (const end of endsExtracted) {
                setVectorizationTip(uuid, end + 1);
            }
            if (didInsert) setNoEventsYet(uuid, false);
            else if (hashesToMark.length > 0 && noEventsYet && eventsExtracted === 0) setNoEventsYet(uuid, true);
        }

        const batchEndedAt = performance.now();
        const insertPhaseMs = batchEndedAt - extractPhaseEndedAt;
        const extractPhaseMs = extractPhaseEndedAt - batchStartedAt;
        log.lifecycle(`[EventBase concurrency] Batch DONE: total=${(batchEndedAt - batchStartedAt).toFixed(0)}ms (extract=${extractPhaseMs.toFixed(0)}ms parallel, insert=${insertPhaseMs.toFixed(0)}ms — 1 batched POST with ${allEvents.length} event(s))`);

        // Tally results, watch for fatal LLM errors (extract-side fatals
        // arrive as rejected promises in batchResults).
        const tally = { eventsAdded: 0, windowsProcessed: 0, windowsSkipped: 0, fatalError: null };
        for (const result of batchResults) {
            if (result.status === 'rejected') {
                const err = result.reason;
                if (err instanceof EventBaseFatalError) {
                    tally.fatalError = err;
                    return tally; // coordinator handles the fatal
                }
                log.warn('[EventBase] Batch window error:', err?.message || err);
            } else {
                if (result.value?.skipped) {
                    tally.windowsSkipped++;
                } else {
                    tally.windowsProcessed++;
                    tally.eventsAdded += (result.value?.events?.length || 0);
                }
            }
        }

        return tally;
    }

    /**
     * Update progress display for one finalized batch. Called by the
     * coordinator after each insert resolves — matches the user's "show
     * stored, not extracted" preference (decision #2 in the design chat).
     * The `batchLastIdx + 1` value is the next window to process; passing it
     * to updateProgress keeps the progress bar advancing at the rhythm of
     * inserts, not extracts.
     */
    function _updateProgressAfterFinalize(extractResult) {
        if (totalLegacyChunks > 0) {
            const advancedWindowIdx = extractResult.batchLastIdx + 1;
            const coveredMessages = Math.min(messages.length, (advancedWindowIdx * step) + windowOverlap);
            const processedLegacyChunks = _estimateProcessedLegacyChunks({
                coveredMessages,
                totalMessages: messages.length,
                totalChunks: totalLegacyChunks,
                strategy: legacyStrategy,
                batchSize: legacyBatchSize,
            });
            progressTracker.updateEmbeddingProgress(processedLegacyChunks, totalLegacyChunks);
        }

        progressTracker.updateChunks(eventsExtracted);
        progressTracker.updateProgress(
            extractResult.batchLastIdx + 1,
            `${eventsExtracted} event(s) found, processing windows...`,
        );
    }

    // -----------------------------------------------------------------------
    // Coordinator — single-slot pipelined loop.
    // -----------------------------------------------------------------------
    let nextBatchFirstIdx = fastForwardSkipped;
    let pendingExtract = null;  // Promise<ExtractResult> | null
    let pendingInsert  = null;  // Promise<Tally> | null
    let queuedResult   = null;  // ExtractResult waiting for insert slot | null
    // Race-wrapper promises tagged with kind so Promise.race can tell which
    // side finished. They wrap pendingExtract / pendingInsert respectively;
    // a winner.kind === 'extract' result discharges pendingExtract, and
    // 'insert' discharges pendingInsert.
    let extractKey = null;
    let insertKey  = null;

    while (true) {
        if (abortSignal?.aborted) {
            // Per design: drain in-flight insert so what landed in Qdrant is
            // accompanied by its mark+tip writes. Discard any in-flight
            // extract (its events were never inserted). Discard queuedResult
            // (same reason). On the next run, those windows re-extract from
            // a clean state.
            if (pendingInsert) {
                try { await pendingInsert; } catch (_) { /* swallow — we're stopping */ }
            }
            if (pendingExtract) {
                try { await pendingExtract; } catch (_) { /* swallow */ }
            }
            progressTracker.complete(false, 'Stopped by user');
            return { eventsExtracted, windowsProcessed, windowsSkipped };
        }

        // Decide what can start this iteration. Order is load-bearing:
        // start the insert FIRST so queuedResult clears, then start the
        // extract against the updated state. Doing extract first would let
        // queuedResult block the new extract in the same tick that the
        // insert was about to consume it — which was the bug the first
        // pipeline iteration shipped with: extract N+1 always waited a
        // full extra cycle for the in-flight insert to finish, instead of
        // running alongside it. Net effect: serial barrier reappeared and
        // wall time matched pre-pipeline.
        if (!pendingInsert && queuedResult !== null) {
            const toInsert = queuedResult;
            queuedResult = null;
            pendingInsert = _finalizeBatch(toInsert);
            insertKey = pendingInsert.then(
                t => ({ kind: 'insert', tally: t, extractResult: toInsert }),
                e => ({ kind: 'insert', error: e, extractResult: toInsert }),
            );
        }

        // Single-slot invariant — three gates on starting a new extract:
        //   (a) !pendingExtract        — no extract currently running
        //   (b) queuedResult === null  — no PRIOR extract result waiting to be
        //                                 inserted. Without this gate, when
        //                                 insert is much slower than extract,
        //                                 each new extract silently overwrites
        //                                 the previously-queued extract result
        //                                 in the race resolver (queuedResult =
        //                                 winner.result), and those events are
        //                                 lost. Symptoms: ~50% recall vs serial
        //                                 mode, no errors logged, pipeline
        //                                 dispatches batches unboundedly while
        //                                 inserts stack up. See 2026-05-30
        //                                 investigation in conversation logs.
        //   (c) !insertBarrier         — pipelined opt-out (serial mode)
        //                                 additionally blocks on in-flight
        //                                 insert. Used purely as a diagnostic
        //                                 fallback now that (b) is correct.
        // The first if (insert-start) above will consume queuedResult if it can.
        // So if queuedResult is still non-null here, it means insert IS in
        // flight — we MUST NOT start a new extract because there's nowhere to
        // put its result. Correct single-slot behavior: at most one extract
        // + one insert in flight + one queued result.
        const insertBarrier = disablePipeline && pendingInsert !== null;
        if (!pendingExtract && queuedResult === null && !insertBarrier && nextBatchFirstIdx < windows.length) {
            const slice = windows.slice(nextBatchFirstIdx, nextBatchFirstIdx + CONCURRENCY);
            const sliceFirstIdx = nextBatchFirstIdx;
            nextBatchFirstIdx += slice.length;
            pendingExtract = _runOneExtractBatch(slice, sliceFirstIdx);
            extractKey = pendingExtract.then(
                r => ({ kind: 'extract', result: r }),
                e => ({ kind: 'extract', error: e }),
            );
        }

        // Terminal state: nothing pending, nothing queued, no more windows.
        if (!pendingExtract && !pendingInsert) break;

        // Race whichever is in flight.
        const inFlight = [];
        if (pendingExtract) inFlight.push(extractKey);
        if (pendingInsert)  inFlight.push(insertKey);

        const winner = await Promise.race(inFlight);

        if (winner.kind === 'extract') {
            pendingExtract = null;
            extractKey = null;
            if (winner.error) {
                // Extract-side fatal (auth/config). Drain any in-flight insert
                // — that data is already on the wire, we must not tear it
                // down. Then surface the fatal.
                if (pendingInsert) {
                    try { await pendingInsert; } catch (_) { /* secondary */ }
                }
                progressTracker.complete(false, `EventBase fatal error: ${winner.error.message}`);
                throw winner.error;
            }
            queuedResult = winner.result;
        } else {
            // insert-side resolution
            pendingInsert = null;
            insertKey = null;
            if (winner.error) {
                // _insertWithRetry threw — either max-retries fatal (already
                // an EventBaseFatalError) or an AbortError. Drain in-flight
                // extract before surfacing.
                if (pendingExtract) {
                    try { await pendingExtract; } catch (_) { /* swallow */ }
                }
                if (winner.error?.name === 'AbortError') {
                    progressTracker.complete(false, 'Stopped by user');
                    return { eventsExtracted, windowsProcessed, windowsSkipped };
                }
                // Surface the Qdrant error to the user. EventBaseFatalError
                // is caught at the UI layer and turned into a popup.
                const errMsg = winner.error?.message || String(winner.error);
                progressTracker.complete(false, `Stopped — ${errMsg}`);
                throw winner.error;
            }
            // Insert succeeded — fold tally and update progress.
            const tally = winner.tally;
            if (tally.fatalError) {
                // Extract-side fatal that came through batchResults rather
                // than as a rejected promise. Same handling as above.
                if (pendingExtract) {
                    try { await pendingExtract; } catch (_) { /* swallow */ }
                }
                progressTracker.complete(false, `EventBase fatal error: ${tally.fatalError.message}`);
                throw tally.fatalError;
            }
            eventsExtracted  += tally.eventsAdded;
            windowsProcessed += tally.windowsProcessed;
            windowsSkipped   += tally.windowsSkipped;
            _updateProgressAfterFinalize(winner.extractResult);
        }
    }

    // End-of-run silent-loss check. The per-batch hash uniqueness assertion in
    // eventbase-store.js insertEvents() catches intra-batch collisions; this
    // catches CROSS-batch collisions or any other loss mechanism in the layers
    // beneath us (Similharity plugin silently dropping items, payload validation
    // rejecting fields, Qdrant accepting but not persisting, etc.).
    //
    // History: in May 2026 we discovered a 32-bit djb2 hash collision bug that
    // silently dropped ~40% of events from a 2382-message backfill. The plugin
    // logged "Inserted N", Qdrant returned 200, the events were just gone.
    // The hash was widened to 53 bits — but a "rare" silent-loss bug is worse
    // than a loud one, so we now actively verify what landed at the end of
    // every run.
    //
    // Cost: one extra HTTP round-trip per ingestion run (not per batch). For a
    // 25-minute backfill, +0.5s is irrelevant. Skipped on the Standard backend
    // since this path only exists for Qdrant collections; the Standard backend
    // has its own atomicity story.
    // Skip on Auto-Sync (runs every turn; per-batch insert errors already fail loudly)
    // and use the lightweight stats probe on manual backfills.
    if (!isAutoSync && collectionId && eventsExtracted > 0 && settings?.vector_backend === 'qdrant') {
        try {
            const storedCount = await _probeCollectionPointCount(collectionId, settings);
            if (typeof storedCount === 'number' && storedCount < eventsExtracted) {
                log.warn(
                    `[EventBase] SILENT LOSS DETECTED: this run inserted ${eventsExtracted} events, ` +
                    `but the collection holds only ${storedCount} total points. At least ` +
                    `${eventsExtracted - storedCount} events were dropped between the workflow ` +
                    `and Qdrant. Investigate the Similharity plugin log for the time range ` +
                    `of this run.`,
                );
                progressTracker.complete(false,
                    `Silent loss detected: ${eventsExtracted - storedCount} event(s) inserted but not stored. Check console.`,
                );
                throw Object.assign(
                    new Error(`EventBase: silent insert loss — sent ${eventsExtracted} events, only ${storedCount} stored in collection.`),
                    { code: 'insert_verification_failed', name: 'EventBaseFatalError' },
                );
            }
            log.lifecycle(`[EventBase] Verification: ${eventsExtracted} inserted this run, ${storedCount ?? 'unknown'} total stored.`);
        } catch (verifyErr) {
            // Only re-throw our own verification failure. Network errors on the
            // verification round-trip itself shouldn't kill an otherwise-successful
            // run — they're advisory only.
            if (verifyErr?.code === 'insert_verification_failed') throw verifyErr;
            log.warn('[EventBase] Verification probe failed (advisory, not fatal):', verifyErr?.message || verifyErr);
        }
    }

    progressTracker.complete(true, `EventBase: extracted ${eventsExtracted} event(s) from ${windowsProcessed} window(s)`);

    log.lifecycle(`[EventBase] Ingestion complete: extracted=${eventsExtracted}, processed=${windowsProcessed}, skipped=${windowsSkipped}`);

    if (failedNow.length > 0) {
        const gaveUp = isAutoSync && failedNow.some(hashes => findFailedWindow(hashes, uuid)?.tries >= AUTOSYNC_MAX_FAILED_RUNS);
        const next = gaveUp
            ? 'Auto-Sync has stopped retrying. Use Continue in Vectorize Content to try again.'
            : isAutoSync ? 'Auto-Sync will try again on its next run.' : 'Use Continue to try again.';
        try {
            toastr.warning(
                `The LLM call failed for ${failedNow.length} group(s) of messages, so their events are missing. ${next} Last error: ${lastFailure.slice(0, 120)}`,
                'VectFox',
                { timeOut: 10000, escapeHtml: true },
            );
        } catch (_) { /* toastr missing */ }
    }

    // Record the window size used for this successful run (diagnostic only).
    // Stamp only when extraction actually ran — pure-skip runs don't reset it.
    if (uuid && windowsProcessed > 0) {
        const { setLastUsedWindowSize } = await import('./eventbase-store.js');
        setLastUsedWindowSize(uuid, windowSize);
    }

    // Notify the UI so the Chat Auto-Sync LED can flip from yellow → green.
    // Cheap signal; listeners just re-evaluate state, they don't read this payload.
    if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
        document.dispatchEvent(new CustomEvent('vectfox:eventbase-synced', {
            detail: { collectionId, eventsExtracted, windowsProcessed }
        }));
    }

    return { eventsExtracted, windowsProcessed, windowsSkipped };
}

// ---------------------------------------------------------------------------
// Retrieval
// ---------------------------------------------------------------------------

/**
 * Scan the registry for archive event collections (VectFox_archiveevent_*) that are
 * enabled and locked to the current chat. These are included in Phase A retrieval.
 *
 * Uses direct enabled + lock checks (not shouldCollectionActivate) because archive
 * collections have no triggers/conditions and would be BLOCKED by the activation filter.
 *
 * @param {string} currentChatId
 * @returns {{ collectionId: string, registryKey: string }[]}
 */
function _gatherArchiveEventCollections(currentChatId) {
    if (!currentChatId) return [];
    const registry = getCollectionRegistry();
    const results = [];
    for (const registryKey of registry) {
        const parsed = parseRegistryKey(registryKey);
        const colId = parsed.collectionId;
        if (!colId?.startsWith(COLLECTION_PREFIXES.VECTFOX_ARCHIVE_EVENT)) continue;

        // Pause and lock metadata can live under either the registry key (backend:collectionId)
        // or the bare collectionId — the DB Browser pause toggle uses registry key while the
        // "Active for current chat" checkbox uses bare collectionId. Check both for safety.
        const candidateKeys = [registryKey, colId].filter(Boolean);

        const pausedKey = candidateKeys.find(key => !isCollectionEnabled(key));
        if (pausedKey) {
            log.trace(`[EventBase] Archive event collection skipped (paused: "${pausedKey}")`);
            continue;
        }

        const isLocked = candidateKeys.some(key => isCollectionLockedToChat(key, currentChatId));
        if (!isLocked) {
            log.trace(`[EventBase] Archive event collection skipped (not locked to chat): ${colId}`);
            continue;
        }

        results.push({ collectionId: colId, registryKey });
    }
    return results;
}

/**
 * Scan the registry for live EventBase collections (VectFox_eventbase_*) that
 * are enabled and locked to the current chat.
 *
 * The chat UUID embedded in the ID is only used for write-side collision
 * avoidance. For reads, the lock is the activation gate — a user can lock
 * another chat's EventBase to the current chat to share its data (e.g. after
 * branching/duplicating a chat).
 *
 * @param {string} currentChatId
 * @returns {{ collectionId: string, registryKey: string }[]}
 */
function _gatherLockedEventBaseCollections(currentChatId) {
    if (!currentChatId) return [];
    const registry = getCollectionRegistry();
    const results = [];
    const seenIds = new Set();
    for (const registryKey of registry) {
        const parsed = parseRegistryKey(registryKey);
        const colId = parsed.collectionId;
        if (!colId?.startsWith(COLLECTION_PREFIXES.VECTFOX_EVENTBASE)) continue;
        if (seenIds.has(colId)) continue;

        const candidateKeys = [registryKey, colId].filter(Boolean);

        const pausedKey = candidateKeys.find(key => !isCollectionEnabled(key));
        if (pausedKey) {
            log.trace(`[EventBase] Live collection skipped (paused: "${pausedKey}")`);
            continue;
        }

        const isLocked = candidateKeys.some(key => isCollectionLockedToChat(key, currentChatId));
        if (!isLocked) {
            log.trace(`[EventBase] Live collection skipped (not locked to chat): ${colId}`);
            continue;
        }

        seenIds.add(colId);
        results.push({ collectionId: colId, registryKey });
    }
    return results;
}

/**
 * Run the EventBase retrieval pipeline and inject the result into the prompt.
 *
 * @param {object} params
 * @param {object[]} params.chat       - Full ST chat array
 * @param {string}   params.searchText - Query text (from buildSearchQuery)
 * @param {object}   params.settings   - VectFox settings
 * @param {string}  [params.chatUUID]  - Override chat UUID
 * @returns {Promise<void>}
 */
export async function runEventBaseRetrieval({ chat, searchText, settings, chatUUID, dryRun = false, testMessage = null, isStale = null, queryVector = null, activeChunkCollections = [] }) {
    const uuid = chatUUID || getChatUUID();
    const currentChatId = getCurrentChatId();

    // Run "Inject Last N Turn Summary" in parallel with semantic retrieval (or clear stale slot when off)
    const lastNPromise = !dryRun
        ? (async () => {
            try {
                const { runLastNTurnInjection } = await import('./eventbase-last-n-injection.js');
                return await runLastNTurnInjection(settings, { chatUUID: uuid, isStale });
            } catch (err) {
                log.warn('[LastN] runLastNTurnInjection failed (non-fatal):', err?.message || err);
                return { injected: 0 };
            }
        })()
        : Promise.resolve({ injected: 0 });

    // --- Gather all live EventBase collections locked to the current chat ---
    const lockedLiveCollections = _gatherLockedEventBaseCollections(currentChatId);
    const queryEventbase = lockedLiveCollections.length > 0;

    log.lifecycle(`[EventBase] Live retrieval: uuid=${uuid}, lockedLiveCollections=${lockedLiveCollections.length}, ids=${JSON.stringify(lockedLiveCollections.map(c => c.collectionId))}`);

    // --- Find archive event collections locked to this chat ---
    const archiveCollections = _gatherArchiveEventCollections(currentChatId);

    if (!queryEventbase && archiveCollections.length === 0) {
        await lastNPromise;
        log.lifecycle('[EventBase] No live collection and no archive collections — skipping Phase A');
        if (dryRun) return { injectionText: null, eventCount: 0, lockedCollectionsCount: lockedLiveCollections.length, archiveCollectionsCount: archiveCollections.length };
        if (!isStale?.()) setExtensionPrompt(EVENTBASE_PROMPT_TAG, '', settings.position, settings.depth, false);
        return { extraChunks: [] };
    }

    log.verbose(`[EventBase] Phase A: live=${queryEventbase}, archiveCollections=${archiveCollections.length}, searchText length=${searchText?.length}`);

    log.verbose(`[EventBase Popup] on-start gate: retrieval_popup_on_start=${settings.retrieval_popup_on_start}, dryRun=${dryRun} → fire=${!dryRun && !!settings.retrieval_popup_on_start}`);
    if (!dryRun && settings.retrieval_popup_on_start) {
        toastr.info('Retrieving context from EventBase...', 'VectFox Retrieval');
    }

    // Extract the user's most recent message for focused keyword extraction.
    // In dryRun / testMessage mode the caller supplies the message directly.
    const lastUserMessage = [...(chat || [])]
        .reverse()
        .find(m => !m.is_system && m.is_user);
    const keywordQuery = testMessage || lastUserMessage?.mes?.trim() || null;
    const effectiveSearchText = testMessage || searchText;

    if (keywordQuery) {
        log.verbose(`[EventBase] Keyword query (user last message, ${keywordQuery.length} chars):`, keywordQuery.slice(0, 120));
    }

    const chatLength = getIngestibleMessages(getContext().chat || chat).length;

    // --- Query archive event collections in parallel (dual-query + native rerank) ---
    // Archive events belong to a different chat's index space, so we disable
    // context dedup filtering and stamp `_isArchive: true` (neutral recency 0.25,
    // never filtered by live chat deduplication_depth).
    const topK = (settings.eventbase_retrieval_top_k || 10) * 2;
    const ebSettings = { ...settings, keyword_scoring_method: settings.eventbase_keyword_scoring_method || 'bm25' };
    const useNativeRerank = (
        settings.vector_backend === 'qdrant'
        && settings.hybrid_native_prefer !== false
        && settings.eventbase_native_rerank === true
    );
    const archiveRerankParams = buildEventRerankParams({
        settings,
        chatLength,
        skipContextDedup: true,
    });
    const archiveQueryTexts = [keywordQuery, effectiveSearchText]
        .filter(q => q && String(q).trim())
        .filter((q, i, arr) => arr.indexOf(q) === i);

    const archiveEventPromises = [];
    for (const { registryKey: archKey, collectionId: archColId } of archiveCollections) {
        for (const qText of archiveQueryTexts) {
            archiveEventPromises.push(
                _runOneLiveQuery({
                    colId: archKey,
                    queryText: qText,
                    topK,
                    ebSettings,
                    settings,
                    useNativeRerank,
                    rerankParams: archiveRerankParams,
                })
                    .then(hits => hits.map(meta => ({ ...meta, _isArchive: true })))
                    .catch(err => {
                        log.error(`[EventBase] Archive event collection query failed (${archColId}):`, err);
                        return [];
                    })
            );
        }
    }

    const archiveResults = await Promise.all(archiveEventPromises);
    // Dedup archive dual-query hits by event_id / _hash keeping max score
    const archiveMap = new Map();
    for (const ev of archiveResults.flat()) {
        const key = ev.event_id ?? ev._hash ?? JSON.stringify(ev);
        const prev = archiveMap.get(key);
        if (!prev || (ev.score ?? 0) > (prev.score ?? 0)) {
            archiveMap.set(key, ev);
        }
    }
    const additionalCandidates = [...archiveMap.values()];

    if (additionalCandidates.length > 0) {
        log.verbose(`[EventBase] Queried ${archiveCollections.length} archive event collection(s) → ${additionalCandidates.length} unique event(s)`);
    }

    // Cross-chat lock: collection UUID embedded in the ID differs from the current chat UUID.
    const isCrossChat = lockedLiveCollections.some(c => !c.collectionId.includes(uuid));

    const retrieveFn = settings.agentic_retrieval_enabled ? retrieveEventsWithAgent : retrieveEvents;
    const { events, extraChunks = [], debug } = await retrieveFn({
        searchText: effectiveSearchText,
        keywordQuery,
        queryVector,
        chatLength,
        settings,
        liveCollectionIds: lockedLiveCollections.map(c => c.registryKey),
        archiveCollectionIds: archiveCollections.map(c => c.registryKey),
        activeChunkCollections,
        additionalCandidates,
        skipLiveQuery: !queryEventbase,
        skipContextDedup: isCrossChat,
    });

    await lastNPromise;

    log.trace('[EventBase] Retrieval debug:', debug);

    if (!dryRun && isStale?.()) {
        log.warn('[EventBase] Retrieval finished after turn timed out or was superseded — skipping stale prompt write');
        return { extraChunks: [] };
    }

    if (!events?.length) {
        log.lifecycle('[EventBase] No events to inject');
        log.verbose(`[EventBase Popup] no-events branch gate: retrieval_popup_on_result=${settings.retrieval_popup_on_result} → fire=${!dryRun && !!settings.retrieval_popup_on_result}`);
        if (!dryRun && settings.retrieval_popup_on_result) {
            const rawCount = debug?.rawCount ?? 0;
            const msg = rawCount > 0
                ? `EventBase: ${rawCount} event(s) already in context`
                : 'EventBase: no events matched';
            toastr.info(msg, 'VectFox Retrieval');
        }
        if (dryRun) return { injectionText: null, eventCount: 0, lockedCollectionsCount: lockedLiveCollections.length, archiveCollectionsCount: archiveCollections.length };
        setExtensionPrompt(EVENTBASE_PROMPT_TAG, '', settings.position, settings.depth, false);
        return { extraChunks };
    }

    const injectionResult = formatEventsForInjectionDetailed(events, settings);
    let injectionText = injectionResult.text;
    const injectedCount = injectionResult.includedCount;
    if (!injectionText) {
        log.verbose('[EventBase] Injection text empty after formatting');
        if (dryRun) return { injectionText: null, eventCount: 0, lockedCollectionsCount: lockedLiveCollections.length, archiveCollectionsCount: archiveCollections.length };
        setExtensionPrompt(EVENTBASE_PROMPT_TAG, '', settings.position, settings.depth, false);
        return { extraChunks };
    }

    log.verbose(`[EventBase Popup] success gate: retrieval_popup_on_result=${settings.retrieval_popup_on_result}, dryRun=${dryRun}, injectedCount=${injectedCount} → fire=${!dryRun && !!settings.retrieval_popup_on_result}`);
    if (!dryRun && settings.retrieval_popup_on_result) {
        toastr.success(`EventBase: ${injectedCount} event(s) injected`, 'VectFox Retrieval');
    }

    // Apply global RAG context if configured (same as legacy chunk path)
    const globalContext = settings.rag_context ? substituteParams(settings.rag_context) : '';
    if (globalContext) {
        injectionText = `${globalContext}\n\n${injectionText}`;
    }

    // Wrap with XML tag if configured (same as legacy path)
    const xmlTag = settings.rag_xml_tag || '';
    if (xmlTag) {
        injectionText = `<${xmlTag}>\n${injectionText}\n</${xmlTag}>`;
    }

    // Dry-run: return text without touching the extension prompt slot
    if (dryRun) {
        return { injectionText, eventCount: injectedCount, lockedCollectionsCount: lockedLiveCollections.length, archiveCollectionsCount: archiveCollections.length };
    }

    if (isStale?.()) {
        log.warn('[EventBase] Turn became stale before prompt write — aborting injection');
        return { extraChunks: [] };
    }

    // Clear any previous EventBase injection
    setExtensionPrompt(EVENTBASE_PROMPT_TAG, '', settings.position, settings.depth, false);

    // Inject using the same slot mechanism as legacy chunks
    setExtensionPrompt(EVENTBASE_PROMPT_TAG, injectionText, settings.position, settings.depth, false);

    if (log.domainEnabled('injection')) {
        log.domain('injection', `[EventBase] Injected ${injectedCount} event(s) (requested ${events.length}), text length: ${injectionText.length}`);
        log.domain('injection', `[EventBase] setExtensionPrompt tag="${EVENTBASE_PROMPT_TAG}" position=${settings.position} depth=${settings.depth}`);
        // Verify the slot is actually populated
        const slotContent = extension_prompts[EVENTBASE_PROMPT_TAG];
        log.domain('injection', `[EventBase] Slot verification — key exists: ${EVENTBASE_PROMPT_TAG in extension_prompts}, value type: ${typeof slotContent?.value}, length: ${slotContent?.value?.length ?? slotContent?.length ?? '?'}`);
        log.domain('injection', '[EventBase] extension_prompts keys:', Object.keys(extension_prompts));
        log.domain('injection', '[EventBase] Injection preview:', injectionText.slice(0, 300));
    }

    return { extraChunks };
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/**
 * Estimate how many legacy chunks are effectively processed based on covered messages.
 * This keeps EventBase progress aligned with the Vectorize Content chunk semantics.
 *
 * @param {object} params
 * @param {number} params.coveredMessages
 * @param {number} params.totalMessages
 * @param {number} params.totalChunks
 * @param {string} params.strategy
 * @param {number} params.batchSize
 * @returns {number}
 */
function _estimateProcessedLegacyChunks({ coveredMessages, totalMessages, totalChunks, strategy, batchSize }) {
    if (totalChunks <= 0 || totalMessages <= 0) return 0;

    const covered = Math.max(0, Math.min(totalMessages, coveredMessages));
    let processed = 0;

    switch (strategy) {
        case 'per_message':
            processed = covered;
            break;
        case 'conversation_turns':
            processed = Math.ceil(covered / 2);
            break;
        case 'message_batch':
            processed = Math.ceil(covered / Math.max(1, batchSize));
            break;
        default: {
            // Fallback to proportional estimate for size-based strategies.
            const ratio = covered / totalMessages;
            processed = Math.round(totalChunks * ratio);
            break;
        }
    }

    return Math.max(0, Math.min(totalChunks, processed));
}

/**
 * Minimal djb2 hash (matches eventbase-extractor.js — kept local to avoid circular dep).
 * @param {string} str
 * @returns {number}
 */
function _djb2(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) {
        h = ((h << 5) + h) ^ str.charCodeAt(i);
        h >>>= 0;
    }
    return h;
}

/**
 * Returns true if every complete window after the auto-sync marker has already
 * been extracted for this chat and no failed window is waiting for a retry. Uses the same hash + window parameters as the main
 * ingestion loop so the result is authoritative.
 *
 * Without a marker, returns false when messages.length < windowSize (nothing
 * extractable yet).
 *
 * @param {object[]} messages  - Filtered chat messages (non-empty)
 * @param {object}   settings  - VectFox settings
 * @param {string}   chatUUID  - Current chat UUID
 * @returns {boolean}
 */
function isChatFullyVectorized(messages, settings, chatUUID, windowSizeOverride = undefined, windowOverlapOverride = undefined) {
    const windowSize = windowSizeOverride != null
        ? Math.max(2, windowSizeOverride)
        : Math.max(2, settings.eventbase_window_size || 4);
    const windowOverlap = windowOverlapOverride != null
        ? Math.max(0, Math.min(windowSize - 1, windowOverlapOverride))
        : Math.max(0, Math.min(windowSize - 1, settings.eventbase_window_overlap ?? 0));
    const step = windowSize - windowOverlap;
    // Auto-Sync only handles messages after its marker.
    const start = _markerPosition(chatUUID);
    const remaining = messages.slice(start);
    if (_locateFailedWindows(messages, chatUUID).found.length > 0) return false;
    if (start > 0 && remaining.length < windowSize) return true;
    return isLastWindowExtracted(remaining, windowSize, step, chatUUID, _msgHash);
}

/**
 * Synchronous in-memory evaluation of chat auto-sync state for the current chat.
 * No backend probes — uses the registry, the eventbase window cache, persisted
 * vectorization tip, and extension_settings only.
 *
 * @param {object} settings - extension_settings.vectfox
 * @returns {object}
 */
export function getChatAutoSyncStatus(settings) {
    const chatId = getCurrentChatId();
    if (!chatId) return { state: 'no-chat' };

    const uuid = getChatUUID();
    if (!uuid) return { state: 'no-chat' };

    const patterns = buildChatSearchPatterns(chatId, uuid);
    const listing = getCollectionListing(settings);
    const match = listing.find(({ collectionId, registryKey, isOwn }) => {
        if (!isOwn) return false;
        const idLower = collectionId.toLowerCase();
        if (!idLower.startsWith('vf_eventbase_') && !idLower.includes('eventbase_')) return false;
        return matchesPatterns(collectionId, patterns) || matchesPatterns(registryKey, patterns);
    });

    if (!match) return { state: 'no-collection' };

    const ctx = getContext();
    const messages = getIngestibleMessages(ctx?.chat);
    const chatMessageCount = messages.length;

    const markerValue = extension_settings?.vectfox?.eventbase_autosync_start_marker?.[uuid];
    if (typeof markerValue === 'number' && markerValue > chatMessageCount) {
        return {
            state: 'vectorization-ahead',
            collectionId: match.collectionId,
            registryKey: match.registryKey,
            chatMessageCount,
            markerValue,
        };
    }

    const turns = Math.max(1, Math.min(20, Number(settings?.eventbase_autosync_window_turns) || 1));
    const fullyVectorized = isChatFullyVectorized(messages, settings, uuid, turns * 2, 0);
    const vectorizationTip = getVectorizationTip(uuid);

    return {
        state: fullyVectorized ? 'fully-vectorized' : 'partial',
        collectionId: match.collectionId,
        registryKey: match.registryKey,
        chatMessageCount,
        markerValue: typeof markerValue === 'number' ? markerValue : undefined,
        vectorizationTip: typeof vectorizationTip === 'number' ? vectorizationTip : undefined,
    };
}
