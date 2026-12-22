/**
 * ============================================================================
 * EVENTBASE RETRIEVAL
 * ============================================================================
 * Finds EventRecord objects for prompt injection: queries the vector store with
 * the user's last message and with the wider context, then filters, ranks and
 * de-duplicates the results (eventbase-ranking.js).
 * ============================================================================
 */

import { queryCollection } from './core-vector-api.js';
import { getBackendForCollection, getBackend } from '../backends/backend-manager.js';
import { parseRegistryKey } from './collection-ids.js';
import { parseEmbedText } from './eventbase-schema.js';
import { checkPluginAvailable } from './collection-loader.js';
import {
    DEFAULT_WEIGHTS, normalizeWeights,
    filterCandidates, scoreEvents, suppressDuplicates, dropVisibleEvents,
} from './eventbase-ranking.js';
import { resolveMinSimilarity } from './presets.js';
import { log } from './log.js';

/**
 * Build canonical Qdrant native rerank parameters from settings + chatLength.
 * Exported so archive retrieval and Agent Mode Stage 4 share the exact same
 * score scale and minSimilarity settings as live pre-search.
 */
export function buildEventRerankParams({ settings, chatLength = 0, skipContextDedup = false, cosineInactive = false }) {
    const minImportance = settings?.eventbase_retrieval_min_importance || 1;
    const minSimilarity = resolveMinSimilarity(settings);
    const effectiveCosine = cosineInactive
        ? 0
        : (settings?.eventbase_rerank_w_cosine ?? DEFAULT_WEIGHTS.cosine);
    const weights = normalizeWeights({
        cosine: effectiveCosine,
        importance: settings?.eventbase_rerank_w_importance ?? DEFAULT_WEIGHTS.importance,
        persist: settings?.eventbase_rerank_w_persist ?? DEFAULT_WEIGHTS.persist,
        recency: settings?.eventbase_rerank_w_recency ?? DEFAULT_WEIGHTS.recency,
    });
    const halfLife = !chatLength || chatLength === 0 ? 40 : Math.max(40, chatLength * 0.20);
    const dedupDepthForFilter = settings?.deduplication_depth ?? 0;
    const visibleThreshold = dedupDepthForFilter > 0 ? chatLength - dedupDepthForFilter : -1;
    return {
        weights,
        chatLength: chatLength || 0,
        halfLife,
        minImportance,
        visibleThreshold,
        applyContextDedupFilter: !skipContextDedup,
        minSimilarity,
    };
}

/**
 * Run a single live or archive (collection, queryText) lookup. Branches
 * between the native rerank path and the existing queryCollection path.
 * Exported so archive retrieval and Agent Mode Stage 4 share the same path.
 *
 * `queryVector` is the embedding of `queryText`, when the caller has it already.
 *
 * @returns {Promise<Array<object>>} candidate metadata array (each tagged with _hash)
 */
export async function _runOneLiveQuery({
    colId, queryText, topK, ebSettings, settings,
    useNativeRerank, rerankParams, filters = {}, queryVector = null,
}) {
    const vectorHint = queryVector?.length ? { queryVector } : {};
    if (useNativeRerank) {
        try {
            const parsed = parseRegistryKey(colId);
            const backend = parsed.backend
                ? await getBackendForCollection(parsed.backend, settings)
                : await getBackend(settings);
            if (backend && typeof backend.hybridQueryWithRerank === 'function') {
                const { hashes, metadata } = await backend.hybridQueryWithRerank(
                    colId, queryText, topK, ebSettings, rerankParams, vectorHint, filters
                );
                const nativeResults = (hashes || []).map((h, i) => ({
                    ...(metadata[i] || {}),
                    _hash: h,
                    _rerankApplied: !!metadata[i]?.rerankApplied,
                }));

                return nativeResults;
            }
            // backendType !== qdrant or no method → fall through to legacy path
        } catch (err) {
            log.warn(`[EventBase] Native rerank backend resolution failed for ${colId} (falling back):`, err.message);
        }
    }

    // Legacy path: queryCollection (vector-only or hybrid, depending on settings).
    // The relevance floor goes along because only the backend knows the real
    // similarity in every case: Standard without the plugin doesn't return it.
    // Without a floor, Standard applies its score_threshold.
    const minSimilarity = rerankParams?.minSimilarity;
    const { hashes, metadata } = await queryCollection(colId, queryText, topK, ebSettings, {
        ...filters, ...vectorHint, ...(minSimilarity > 0 ? { minSimilarity } : {}),
    });
    if (!hashes?.length) return [];
    return metadata.map((m, i) => {
        const base = { ...m, _hash: hashes[i] };
        // Native ST Vectra only stores {hash, text, index} — no EventBase metadata.
        // Parse the embed text to recover content fields when they are absent.
        if (base.text && !base.event_type) {
            Object.assign(base, parseEmbedText(base.text));
        }
        return base;
    });
}

// ---------------------------------------------------------------------------
// Main retrieval function
// ---------------------------------------------------------------------------

/**
 * True when the backend returns no similarity scores: Standard without the
 * Similharity plugin (native /api/vector/query leaves them out). The cosine
 * weight is then shared out over the other three, instead of capping every
 * score; the user's saved value is kept, and the UI greys the input out.
 */
async function _hasNoSimilarityScores(settings) {
    return (settings.vector_backend || 'standard') === 'standard' && !(await checkPluginAvailable());
}

/**
 * Run every (collection, query text) pair in parallel and merge the hits by
 * event, keeping the best-scored copy. `vectorFor` returns the embedding of a
 * query text if it is known. A failed query is logged and skipped.
 */
async function _queryLiveCollections(collectionIds, queryTexts, vectorFor, queryOptions) {
    const results = await Promise.all(collectionIds.flatMap(colId => queryTexts.map(queryText =>
        _runOneLiveQuery({ colId, queryText, queryVector: vectorFor(queryText), ...queryOptions }).catch(err => {
            log.error(`[EventBase] Live query failed (${colId}):`, err);
            return [];
        })
    )));

    const byEvent = new Map();
    for (const event of results.flat()) {
        const key = event.event_id ?? event._hash ?? JSON.stringify(event);
        const existing = byEvent.get(key);
        if (!existing || event.score > existing.score) byEvent.set(key, event);
    }
    log.verbose(`[EventBase] Live query: ${collectionIds.length} collection(s) × ${queryTexts.length} query/queries → ${byEvent.size} unique events`);
    return [...byEvent.values()];
}

/**
 * Query and re-rank EventBase records for injection.
 *
 * @param {object} params
 * @param {string} params.searchText    - Recent chat messages joined (from buildSearchQuery)
 * @param {string} [params.keywordQuery] - User's last message; used for keyword extraction and
 *                                         a second parallel vector query (dual-query mode).
 *                                         Falls back to searchText when absent or identical.
 * @param {number[]|null} [params.queryVector] - Embedding of searchText, shared by the whole turn
 * @param {number} params.chatLength    - Current total chat message count (for recency)
 * @param {object} params.settings      - VectFox settings
 * @param {string[]} [params.liveCollectionIds] - EventBase collection IDs to query for live
 *        events. Resolved by the workflow from collections locked to the current chat.
 *        Empty/missing → no live query.
 * @param {object[]} [params.additionalCandidates] - Pre-queried events from archive event
 *        collections (VectFox_archiveevent_*). Already event-shaped; merged before re-ranking.
 * @param {boolean}  [params.skipLiveQuery]    - When true, skip live EventBase collection query.
 *        Used when the live collection is paused or not locked to the current chat.
 * @param {boolean}  [params.skipContextDedup] - When true, skip the dedup-depth step.
 *        Set when locked cross-chat: source_window_end values belong to a different conversation
 *        and cannot be compared to the current chat length.
 * @returns {Promise<{ events: object[], debug: object }>}
 */
export async function retrieveEvents({ searchText, keywordQuery, queryVector = null, chatLength, settings, liveCollectionIds, additionalCandidates, skipLiveQuery, skipContextDedup = false }) {
    const limit = settings.eventbase_retrieval_top_k || 8;
    const topK = limit * 2; // overfetch for re-rank

    // EventBase has its own keyword scoring setting, so ChunkBase's
    // keyword_scoring_method can't switch it into client-side hybrid mode.
    const ebSettings = { ...settings, keyword_scoring_method: settings.eventbase_keyword_scoring_method || 'bm25' };

    // Native rerank: Qdrant filters and scores in the query itself, and the
    // steps below only add the anchor boost, duplicate removal and the trim.
    const nativePrefer = settings.hybrid_native_prefer !== false;
    const useNativeRerank = settings.vector_backend === 'qdrant' && nativePrefer && settings.eventbase_native_rerank === true;

    const cosineInactive = await _hasNoSimilarityScores(settings);
    const rerankParams = buildEventRerankParams({ settings, chatLength, skipContextDedup, cosineInactive });
    const { weights, minImportance } = rerankParams;
    if (cosineInactive) {
        log.lifecycle('[EventBase] Cosine weight coerced to 0 (Standard backend, plugin unavailable). Effective weights:', weights);
    }
    log.lifecycle(`[EventBase] Retrieval start — topK overfetch=${topK}, minImportance=${minImportance}, method=${ebSettings.keyword_scoring_method}, nativePrefer=${nativePrefer}, liveCollections=${liveCollectionIds?.length || 0}, nativeRerank=${useNativeRerank}`);

    // Two queries: the user's last message (what they ask about) and the
    // multi-message context (what is going on). Empty text would be rejected by
    // the plugin with a 400, and identical text would cost double.
    const queryTexts = [...new Set([keywordQuery, searchText].filter(q => q && String(q).trim()))];

    let liveEvents = [];
    if (skipLiveQuery || !liveCollectionIds?.length) {
        log.verbose('[EventBase] Live query skipped (no locked collection or paused)');
    } else {
        liveEvents = await _queryLiveCollections(liveCollectionIds, queryTexts, text => (text === searchText ? queryVector : null), { topK, ebSettings, settings, useNativeRerank, rerankParams });
    }

    const archiveEvents = additionalCandidates || [];
    if (archiveEvents.length) {
        log.verbose(`[EventBase] Merged ${archiveEvents.length} archive event(s) into ${liveEvents.length} live candidates`);
    }

    const { candidates, afterImportance } = filterCandidates([...liveEvents, ...archiveEvents], {
        minImportance,
        minSimilarity: cosineInactive ? 0 : rerankParams.minSimilarity, // the host applied it already
    });
    const scored = scoreEvents(candidates, { weights, chatLength, keywordQuery, settings });
    const unique = suppressDuplicates(scored, settings);
    const unseen = skipContextDedup
        ? unique
        : dropVisibleEvents(unique, { depth: settings.deduplication_depth ?? 0, chatLength });
    const events = unseen.slice(0, limit);

    log.lifecycle(`[EventBase] Final events after dedup + trim: ${events.length}`);
    if (log.enabled('trace')) {
        events.forEach((e, i) => {
            log.trace(`  [${i}] type=${e.event_type} imp=${e.importance} score=${e._finalScore?.toFixed(3)} persist=${e.should_persist}`);
        });
    }

    return {
        events,
        debug: {
            dualQuery: queryTexts.length > 1,
            keywordScoringMethod: ebSettings.keyword_scoring_method,
            nativeHybridPrefer: nativePrefer,
            fusionMethod: settings.hybrid_fusion_method || 'rrf',
            nativeRerank: useNativeRerank,
            rawCount: liveEvents.length,
            archiveCandidates: archiveEvents.length,
            afterImportanceFilter: afterImportance,
            afterDedup: unique.length,
            afterContextDedup: unseen.length,
            finalCount: events.length,
            weights,
        },
    };
}
