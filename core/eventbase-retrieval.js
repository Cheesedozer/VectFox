/**
 * ============================================================================
 * EVENTBASE RETRIEVAL
 * ============================================================================
 * Retrieves and re-ranks EventRecord objects from Qdrant for prompt injection.
 *
 * Pipeline:
 *  1. Dual vector query — user's last message + full context (Promise.all); merge by max score
 *  2. Filter by minimum importance
 *  3. Re-rank using weighted formula: cosine + importance + persist + recency
 *  4. Suppress near-duplicate events (same type + high character overlap)
 *  5. Return top-K events with debug metadata
 * ============================================================================
 */

import { queryCollection } from './core-vector-api.js';
import { getBackendForCollection, getBackend } from '../backends/backend-manager.js';
import { parseRegistryKey } from './collection-ids.js';
import { parseEmbedText } from './eventbase-schema.js';
import { checkPluginAvailable } from './collection-loader.js';
import { log } from './log.js';

// ---------------------------------------------------------------------------
// Default re-rank weights (tuned for long-form SillyTavern RP)
// ---------------------------------------------------------------------------

const DEFAULT_WEIGHTS = {
    cosine: 0.55,
    importance: 0.20,
    persist: 0.15,
    recency: 0.10,
};

// ---------------------------------------------------------------------------
// Re-rank helpers
// ---------------------------------------------------------------------------

/**
 * Compute overlap ratio between two string arrays (Jaccard index).
 * @param {string[]} a
 * @param {string[]} b
 * @returns {number} 0..1
 */
function _characterOverlap(a, b) {
    if (!a?.length || !b?.length) return 0;
    const setA = new Set(a.map(s => s.toLowerCase()));
    const setB = new Set(b.map(s => s.toLowerCase()));
    let intersection = 0;
    for (const v of setA) {
        if (setB.has(v)) intersection++;
    }
    return intersection / (setA.size + setB.size - intersection);
}

/**
 * Minimum word overlap for two events to count as the same event told twice.
 * Measured on three real chats (347 events): unrelated events from one chat
 * share 12–16% of their words (99th percentile 26%, they have the cast's
 * names in common), and the one true duplicate shared 61%.
 */
const DUPLICATE_TEXT_SIMILARITY = 0.4;

/**
 * Words of an event's text for the duplicate check: lowercased runs of
 * letters/digits of 3+ characters, plus character pairs for CJK text, which
 * has no spaces to split on.
 * @param {string} text
 * @returns {Set<string>}
 */
function _textTokens(text) {
    const tokens = new Set();
    const lower = String(text || '').toLowerCase();
    for (const m of lower.matchAll(/[^\s\p{P}\p{S}]+/gu)) {
        const word = m[0];
        if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(word)) {
            for (let i = 0; i < word.length - 1; i++) tokens.add(word.slice(i, i + 2));
            if (word.length === 1) tokens.add(word);
        } else if (word.length >= 3) {
            tokens.add(word);
        }
    }
    return tokens;
}

/**
 * Extract only the summary line (line 0, without leading "[event_type] ") from
 * an event so Qdrant metadata lines (CHARS:, KEYS:, [KEYWORDS:]) do not skew
 * Jaccard word similarity in pairwise duplicate detection.
 * @param {object} ev
 * @returns {string}
 */
function _summaryLine(ev) {
    if (ev?.summary && typeof ev.summary === 'string') return ev.summary;
    const raw = typeof ev?.text === 'string' ? ev.text : '';
    if (!raw) return '';
    const firstLine = raw.split('\n')[0] || '';
    return firstLine.replace(/^\[[^\]]+\]\s*/, '').trim();
}

/**
 * Share of words two events' summaries have in common (Jaccard index), or null
 * when either has no text to compare.
 * @param {object} a
 * @param {object} b
 * @returns {number|null} 0..1
 */
function _textSimilarity(a, b) {
    const tokensA = _textTokens(_summaryLine(a));
    const tokensB = _textTokens(_summaryLine(b));
    if (tokensA.size === 0 || tokensB.size === 0) return null;
    let shared = 0;
    for (const t of tokensA) if (tokensB.has(t)) shared++;
    return shared / (tokensA.size + tokensB.size - shared);
}

/**
 * Recency bonus: exponential decay over the distance from the latest message.
 * Events whose source window ends near the current chat tail score higher.
 * Archive events (_isArchive) receive a neutral fixed recency (0.25) because
 * their source_window_end comes from a different chat's index space.
 * @param {object} event
 * @param {number} chatLength
 * @returns {number} 0..1
 */
function _recencyBonus(event, chatLength) {
    if (event?._isArchive) return 0.25;
    if (!chatLength || chatLength === 0) return 0.5;
    const endIdx = event.source_window_end ?? 0;
    const age = chatLength - endIdx;
    // Half-life scales with chat length: 20% of total messages (floor 40).
    // In a 2000-msg chat the half-life is 400 msgs so old foundational events
    // still contribute; in a short 100-msg chat it stays at a minimum of 40.
    const halfLife = Math.max(40, chatLength * 0.20);
    return Math.pow(0.5, Math.max(0, age) / halfLife);
}

/**
 * Normalize 4 weights so they sum to 1.0.
 * @param {object} w
 * @returns {object}
 */
function _normalizeWeights(w) {
    const sum = w.cosine + w.importance + w.persist + w.recency;
    if (sum <= 0) return { ...DEFAULT_WEIGHTS };
    return {
        cosine: w.cosine / sum,
        importance: w.importance / sum,
        persist: w.persist / sum,
        recency: w.recency / sum,
    };
}

/**
 * Resolve the anchor boost amount from settings (clamped to [0, 0.5]).
 * Shared by the main scoring loop and compare-mode JS scoring.
 */
function _resolveAnchorBoostAmount(settings) {
    return typeof settings.eventbase_anchor_boost === 'number'
        ? Math.max(0, Math.min(0.5, settings.eventbase_anchor_boost))
        : 0.20;
}

/**
 * Resolve the relevance floor from settings: the minimum cosine similarity
 * between the query and an event for the event to be injected. 0 = off (the
 * default: the useful value depends on the embedding model).
 */
function _resolveMinSimilarity(settings) {
    const value = Number(settings.eventbase_min_similarity);
    return Number.isFinite(value) && value > 0 ? Math.min(1, value) : 0;
}

/**
 * Relevance floor for the JS path (Standard backend, archive events, the
 * fallback when native rerank is unavailable). Native-rerank candidates were
 * filtered by the plugin. A candidate whose cosine similarity is not known
 * passes: with hybrid fusion `score` is a fused rank score, not a cosine,
 * and comparing it to the floor would drop everything.
 */
function _passesSimilarityFloor(meta, minSimilarity) {
    if (meta._rerankApplied) return true;
    const cosine = typeof meta.vectorScore === 'number'
        ? meta.vectorScore
        : (!meta.hybridSearch && typeof meta.score === 'number' ? meta.score : null);
    return cosine === null || cosine >= minSimilarity;
}

const SHORT_LATIN_KEYWORD_RE = /^[a-z0-9]{2,3}$/i;

/**
 * Anchor boost for a single event: a flat bonus when one of its keywords
 * appears verbatim in the user's last message. Short Latin keywords (2–3 chars,
 * e.g. "ai", "arc") require word boundaries so "ai" does not match "said".
 */
function _anchorBoostFor(meta, anchorText, anchorAmount) {
    if (!(anchorAmount > 0) || !anchorText) return 0;
    return (meta.keywords || []).some(k => {
        if (typeof k !== 'string' || k.length < 2) return false;
        const lower = k.toLowerCase();
        if (SHORT_LATIN_KEYWORD_RE.test(lower)) {
            return new RegExp(`\\b${lower}\\b`, 'i').test(anchorText);
        }
        return anchorText.includes(lower);
    }) ? anchorAmount : 0;
}

/**
 * Build canonical Qdrant native rerank parameters from settings + chatLength.
 * Exported so archive retrieval and Agent Mode Stage 4 share the exact same
 * score scale and minSimilarity settings as live pre-search.
 */
export function buildEventRerankParams({ settings, chatLength = 0, skipContextDedup = false, cosineInactive = false }) {
    const minImportance = settings?.eventbase_retrieval_min_importance || 1;
    const minSimilarity = _resolveMinSimilarity(settings || {});
    const effectiveCosine = cosineInactive
        ? 0
        : (settings?.eventbase_rerank_w_cosine ?? DEFAULT_WEIGHTS.cosine);
    const weights = _normalizeWeights({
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
 * @returns {Promise<Array<object>>} candidate metadata array (each tagged with _hash)
 */
export async function _runOneLiveQuery({
    colId, queryText, topK, ebSettings, settings,
    useNativeRerank, rerankParams, filters = {},
}) {
    if (useNativeRerank) {
        try {
            const parsed = parseRegistryKey(colId);
            const backend = parsed.backend
                ? await getBackendForCollection(parsed.backend, settings)
                : await getBackend(settings);
            if (backend && typeof backend.hybridQueryWithRerank === 'function') {
                const { hashes, metadata } = await backend.hybridQueryWithRerank(
                    colId, queryText, topK, ebSettings, rerankParams, {}, filters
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
    const { hashes, metadata } = await queryCollection(colId, queryText, topK, ebSettings, filters);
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
 * Query and re-rank EventBase records for injection.
 *
 * @param {object} params
 * @param {string} params.searchText    - Recent chat messages joined (from buildSearchQuery)
 * @param {string} [params.keywordQuery] - User's last message; used for keyword extraction and
 *                                         a second parallel vector query (dual-query mode).
 *                                         Falls back to searchText when absent or identical.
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
export async function retrieveEvents({ searchText, keywordQuery, chatLength, settings, liveCollectionIds, additionalCandidates, skipLiveQuery, skipContextDedup = false }) {
    const topK = (settings.eventbase_retrieval_top_k || 8) * 2; // overfetch for re-rank
    const minImportance = settings.eventbase_retrieval_min_importance || 1;
    const minSimilarity = _resolveMinSimilarity(settings);

    // EventBase always uses its own keyword scoring key so that ChunkBase's
    // keyword_scoring_method setting never accidentally switches EventBase into
    // client-side hybrid mode. Default is 'bm25'; override via eventbase_keyword_scoring_method.
    const ebSettings = { ...settings, keyword_scoring_method: settings.eventbase_keyword_scoring_method || 'bm25' };

    // Native rerank: push importance filter + dedup-depth filter + weighted-sum
    // scoring into Qdrant via a formula query, in the same /query call as the
    // existing dense+sparse RRF hybrid. Gated on Qdrant backend + native hybrid
    // preference + opt-in flag (default off). When on, the per-collection call
    // returns events with their formula score already in `score`, and the rest
    // of this pipeline (anchor boost, pairwise dedup, final trim) runs on top.
    // See plans/qdrant-native-eventbase-rerank-formula.md.
    const useNativeRerank = (
        settings.vector_backend === 'qdrant'
        && settings.hybrid_native_prefer !== false
        && settings.eventbase_native_rerank === true
    );

    // Detect "no vector scoring" state — Standard backend without the Similharity
    // plugin returns score=0 from the native /api/vector/query path (see
    // backends/standard.js:438). Coerce cosine to 0 so _normalizeWeights
    // redistributes its share onto importance/persist/recency, instead of
    // leaving it as dead weight that silently caps the effective scoring budget.
    // The user's saved cosine value is preserved and takes effect again the
    // moment the plugin is installed or they switch to a backend with real
    // vector scores. The UI mirrors this state by greying out the cosine input.
    const activeBackend = settings.vector_backend || 'standard';
    const cosineInactive = activeBackend === 'standard' && !(await checkPluginAvailable());
    const effectiveCosine = cosineInactive
        ? 0
        : (settings.eventbase_rerank_w_cosine ?? DEFAULT_WEIGHTS.cosine);

    // Build re-rank params once — values are constant across the per-(collection,
    // queryText) calls in this retrieve invocation.
    const rerankWeights = _normalizeWeights({
        cosine: effectiveCosine,
        importance: settings.eventbase_rerank_w_importance ?? DEFAULT_WEIGHTS.importance,
        persist: settings.eventbase_rerank_w_persist ?? DEFAULT_WEIGHTS.persist,
        recency: settings.eventbase_rerank_w_recency ?? DEFAULT_WEIGHTS.recency,
    });
    if (cosineInactive) {
        log.lifecycle(`[EventBase] Cosine weight coerced to 0 (Standard backend, plugin unavailable). Effective weights:`, rerankWeights);
    }
    const halfLife = !chatLength || chatLength === 0 ? 40 : Math.max(40, chatLength * 0.20);
    const dedupDepthForFilter = settings.deduplication_depth ?? 0;
    const visibleThresholdForFilter = dedupDepthForFilter > 0 ? chatLength - dedupDepthForFilter : -1;
    const rerankParams = {
        weights: rerankWeights,
        chatLength: chatLength || 0,
        halfLife,
        minImportance,
        visibleThreshold: visibleThresholdForFilter,
        applyContextDedupFilter: !skipContextDedup,
        // Relevance floor, applied server-side by Similharity 3.3.5+ (older
        // plugins ignore the field). See _passesSimilarityFloor for the JS path.
        minSimilarity,
    };

    if (log.enabled('lifecycle')) {
        const method = ebSettings.keyword_scoring_method;
        const nativePrefer = settings.hybrid_native_prefer !== false;
        log.lifecycle(`[EventBase] Retrieval start — topK overfetch=${topK}, minImportance=${minImportance}, method=${method}, nativePrefer=${nativePrefer}, liveCollections=${liveCollectionIds?.length || 0}, nativeRerank=${useNativeRerank}`);
    }

    // 1. Dual vector query against each locked live EventBase collection.
    //    userQuery  → user's last message: high-precision, intent-focused
    //    searchText → full multi-message context: broad narrative coverage
    //    Empty/undefined inputs are dropped (B5: dryRun callers may pass only
    //    one of the two; firing a query with empty text returns plugin 400).
    //    Identical strings are deduped so we never pay double cost.
    //    Skipped entirely when no live collection is available.
    let rawCandidates = [];
    const queryTexts = [keywordQuery, searchText]
        .filter(q => q && String(q).trim())
        .filter((q, i, arr) => arr.indexOf(q) === i);
    const dualQuery = queryTexts.length > 1;

    // Per-(collection, queryText) live query. When useNativeRerank is on AND the
    // collection resolves to a Qdrant backend, dispatch to hybridQueryWithRerank
    // and tag results with _rerankApplied. Otherwise fall back to the existing
    // queryCollection path.

    if (skipLiveQuery || !liveCollectionIds?.length) {
        log.verbose('[EventBase] Live query skipped (no locked collection or paused)');
    } else {
        const promises = [];
        for (const colId of liveCollectionIds) {
            for (const queryText of queryTexts) {
                promises.push(
                    _runOneLiveQuery({
                        colId,
                        queryText,
                        topK,
                        ebSettings,
                        settings,
                        useNativeRerank,
                        rerankParams,
                    }).catch(err => {
                        log.error(`[EventBase] Live query failed (${colId}):`, err);
                        return [];
                    })
                );
            }
        }

        const allResults = await Promise.all(promises);

        // Merge by event_id (or hash fallback) — keep the copy with the highest
        // cosine score so the re-ranker sees the best similarity signal per event.
        const mergedMap = new Map();
        for (const event of allResults.flat()) {
            const key = event.event_id ?? event._hash ?? JSON.stringify(event);
            const existing = mergedMap.get(key);
            if (!existing || event.score > existing.score) {
                mergedMap.set(key, event);
            }
        }
        rawCandidates = [...mergedMap.values()];

        log.verbose(`[EventBase] Live query: ${liveCollectionIds.length} collection(s) × ${queryTexts.length} query/queries → ${rawCandidates.length} unique events`);
    }

    // Merge in events pre-queried from archive event collections (VectFox_archiveevent_*).
    const allCandidates = additionalCandidates?.length
        ? [...rawCandidates, ...additionalCandidates]
        : rawCandidates;

    if (additionalCandidates?.length) {
        log.verbose(`[EventBase] Merged ${additionalCandidates.length} archive event(s) into ${rawCandidates.length} live candidates`);
    }

    // 3. Filter by minimum importance — server already filtered _rerankApplied
    // candidates via the outer range filter in the formula query, so they pass
    // through unconditionally. Non-rerank candidates (archive events or fallback
    // path results) still go through the JS filter.
    //
    // Native ST backend (Vectra) cannot store arbitrary metadata, so importance
    // is never persisted for native-inserted events. When importance is absent,
    // default to minImportance (i.e. just-pass) rather than 0 so native users
    // still get results. Plugin/Qdrant data always carries the field.
    const importanceFiltered = allCandidates.filter(m => {
        if (m._rerankApplied) return true;
        const imp = m.importance ?? m.metadata?.importance;
        if (imp == null) return true;   // missing importance → pass (native backend)
        return imp >= minImportance;
    });

    log.verbose(`[EventBase] After importance filter (>=${minImportance}): ${importanceFiltered.length} candidates`);

    // 3b. Relevance floor for candidates the server did not already filter.
    const candidates = minSimilarity > 0
        ? importanceFiltered.filter(m => _passesSimilarityFloor(m, minSimilarity))
        : importanceFiltered;
    if (candidates.length < importanceFiltered.length) {
        log.verbose(`[EventBase] Relevance floor (>=${minSimilarity}) removed ${importanceFiltered.length - candidates.length} candidate(s)`);
    }

    // 3. Reuse normalized weights (already accounts for cosineInactive on Standard w/o plugin)
    const weights = rerankWeights;

    // 4. Re-rank
    // Pre-build anchor keyword lookup from the user's last message so that events
    // whose keywords explicitly match what the user just asked about get a boost.
    // Matching is substring-based (event keyword appears verbatim in anchor text)
    // which handles CJK multi-char terms (e.g. 贖身) and Latin names alike.
    const anchorText = (keywordQuery || '').toLowerCase();

    // Anchor boost is computed for ALL candidates (both rerank-applied and not)
    // because anchor matching is intentionally substring-based — a semantic the
    // server-side formula path cannot replicate (multi-token LLM-extracted
    // keywords like "贖身的儀式" need verbatim substring presence in the user's
    // message, not tokenized any-of). Configurable via `eventbase_anchor_boost`.
    const anchorBoostAmount = _resolveAnchorBoostAmount(settings);

    const scored = candidates.map(meta => {
        const anchorBoost = _anchorBoostFor(meta, anchorText, anchorBoostAmount);

        if (meta._rerankApplied) {
            // Server-side formula already computed the weighted sum (cosine ×
            // RRF×scale + importance + persist + recency_decay). Just add the
            // client-side anchor boost on top — same additive shape as the JS
            // path's final line.
            const finalScore = (typeof meta.score === 'number' ? meta.score : 0) + anchorBoost;
            return { ...meta, _finalScore: finalScore };
        }

        // Legacy JS scoring (Standard backend, archive events, fallback path).
        // When hybrid is active, metadata carries vectorScore (raw cosine) separately
        // from the fusion score stored in .score. Prefer vectorScore so the re-ranker's
        // cosine weight retains its correct semantic meaning regardless of fusion method.
        const cosineScore = typeof meta.vectorScore === 'number'
            ? meta.vectorScore
            : (typeof meta.score === 'number' ? meta.score : 0);
        const importanceNorm = (meta.importance ?? 5) / 10;
        const persistBonus = meta.should_persist === true ? 1 : 0;
        const recencyBonus = _recencyBonus(meta, chatLength);

        const finalScore =
            weights.cosine * cosineScore +
            weights.importance * importanceNorm +
            weights.persist * persistBonus +
            weights.recency * recencyBonus +
            anchorBoost;

        return { ...meta, _finalScore: finalScore };
    });

    scored.sort((a, b) => b._finalScore - a._finalScore);

    // 5. Duplicate suppression — same event_type + character overlap >= 60%
    //    AND temporal proximity (source windows within DUPLICATE_WINDOW_GAP messages)
    //    AND the two texts say the same thing
    //    AND similarity score below DUPLICATE_SCORE_OVERRIDE.
    //
    //    ALL of these have to hold for a candidate to be suppressed:
    //      (a) Same event_type as an already-accepted event
    //      (b) Character overlap (Jaccard) >= 60%
    //      (c) Source windows within DUPLICATE_WINDOW_GAP messages
    //      (d) Candidate's raw similarity score below DUPLICATE_SCORE_OVERRIDE
    //      (e) The two events' texts share >= DUPLICATE_TEXT_SIMILARITY of
    //          their words
    //
    //    (e) exists because (a)+(b)+(c) describe "same kind of scene with the
    //    same people around the same time", which in a chat with a small cast
    //    is true of most neighbouring events whether or not they repeat each
    //    other. In three real chats 16–33% of all events had such a partner,
    //    and those pairs shared no more words than two random events did, so
    //    distinct events were being dropped. An event with no text to compare
    //    is still suppressed on (a)–(d) alone.
    //
    //    Why each condition:
    //      (a)+(b) catch the "same cast + same scene type" duplicate pattern that
    //              overlapping ingestion windows produce.
    //      (c)     prevents false positives where two distinct scenes happen to share
    //              the same cast type 50 days / 1000 messages apart.
    //      (d)     score-based escape hatch — a candidate that scored above 0.75 on
    //              the query is almost certainly a real signal the user asked for,
    //              not an ingestion artifact. Let it survive even if (a)+(b)+(c)
    //              would normally flag it. The thinking: real duplicates from
    //              overlapping windows tend to share scores closely with their
    //              "winner"; if a "duplicate" significantly out-scores or matches
    //              the query, it's more likely a distinct event with similar shape.
    //
    //    DUPLICATE_WINDOW_GAP is intentionally small (20 messages). Real ingestion
    //    duplicates come from overlapping windows during extraction (window size is
    //    typically 2-6 messages, so adjacent windows are within a few messages).
    //    Anything beyond 20 messages is almost certainly a distinct narrative beat.
    //
    //    DUPLICATE_SCORE_OVERRIDE = 0.75 is intentionally high. Most Qdrant RRF
    //    scores land in 0.2-0.6; crossing 0.75 means the query text and event are
    //    very tightly aligned (often a near-exact concept/keyword anchor match).
    // Configurable via `eventbase_dedup_window_gap` (Core tab slider, 0-200,
    // default 10). Semantics: events N or more messages apart are kept.
    //   0   → temporal-proximity dedup fully DISABLED (every distance kept,
    //         including same-window duplicates that were extracted from one chunk).
    //   1   → only literal same-window (distance=0) duplicates suppressed.
    //   10  → distances 0..9 suppressed; 10+ kept (default).
    //   200 → aggressive dedup (max).
    const DUPLICATE_WINDOW_GAP = typeof settings.eventbase_dedup_window_gap === 'number'
        ? Math.max(0, Math.min(200, settings.eventbase_dedup_window_gap))
        : 10;
    const DUPLICATE_SCORE_OVERRIDE = 0.75;
    const _candidateSimScore = (c) =>
        typeof c.score === 'number' ? c.score :
        typeof c.vectorScore === 'number' ? c.vectorScore : 0;

    const dedupedEvents = [];
    const seenEventKeys = new Set();
    for (const candidate of scored) {
        // Always deduplicate identical event_id or _hash first, regardless of
        // characters.length or DUPLICATE_WINDOW_GAP (scored is sorted desc so
        // the highest-scoring copy wins).
        const identityKey = candidate.event_id != null
            ? `id:${candidate.event_id}`
            : (candidate._hash != null ? `h:${candidate._hash}` : null);
        if (identityKey) {
            if (seenEventKeys.has(identityKey)) continue;
            seenEventKeys.add(identityKey);
        }

        let isDuplicate = false;
        for (const accepted of dedupedEvents) {
            if (accepted.event_type !== candidate.event_type) continue;
            if (_characterOverlap(accepted.characters || [], candidate.characters || []) < 0.6) continue;

            // Temporal proximity check: only suppress when source windows are close.
            const aEnd = accepted.source_window_end;
            const cEnd = candidate.source_window_end;
            const haveTiming = typeof aEnd === 'number' && typeof cEnd === 'number';
            const withinWindow = haveTiming
                ? Math.abs(aEnd - cEnd) < DUPLICATE_WINDOW_GAP
                : true;  // unknown timing → treat as suspect (legacy safety)

            if (!withinWindow) continue;

            // (e) Different wording means a different event, not a duplicate.
            const textSimilarity = _textSimilarity(accepted, candidate);
            if (textSimilarity !== null && textSimilarity < DUPLICATE_TEXT_SIMILARITY) continue;

            if (!candidate._rerankApplied && !accepted._rerankApplied) {
                const candSim = _candidateSimScore(candidate);
                if (candSim >= DUPLICATE_SCORE_OVERRIDE) {
                    log.trace(`[EventBase] Dedup: "${candidate.event_type}" ESCAPED dedup via score override (sim=${candSim.toFixed(3)} >= ${DUPLICATE_SCORE_OVERRIDE}, windows ${haveTiming ? Math.abs(aEnd - cEnd) + ' msgs' : '?'} apart)`);
                    continue;  // not a duplicate after all — let it through
                }
            }

            isDuplicate = true;
            if (log.enabled('trace')) {
                const simForLog = _candidateSimScore(candidate);
                log.trace(`[EventBase] Dedup: "${candidate.event_type}" suppressed (sim=${simForLog.toFixed(3)}${candidate._rerankApplied ? ' [formula]' : ''}, ${haveTiming ? `windows ${Math.abs(aEnd - cEnd)} msgs apart` : 'no timing info'})`);
            }
            break;
        }
        if (!isDuplicate) dedupedEvents.push(candidate);
    }

    // 6. Dedup depth — skip events whose source window is already visible in recent context.
    // Archive events (_isArchive) come from a different chat's index space and must NEVER
    // be filtered against the live chat's deduplication_depth.
    const dedupDepth = settings.deduplication_depth ?? 0;
    const visibleThreshold = dedupDepth > 0 ? chatLength - dedupDepth : -1;

    const contextDedupedEvents = (skipContextDedup || dedupDepth <= 0)
        ? dedupedEvents
        : dedupedEvents.filter(e => {
            if (e._rerankApplied || e._isArchive) return true;
            const windowEnd = e.source_window_end ?? -1;
            const inRecentContext = windowEnd >= visibleThreshold;
            if (inRecentContext) {
                log.trace(`[EventBase] Dedup-depth skip: event "${e.event_type}" source_window_end=${windowEnd} is within last ${dedupDepth} messages (threshold=${visibleThreshold})`);
            }
            return !inRecentContext;
        });

    if (contextDedupedEvents.length < dedupedEvents.length) {
        log.verbose(`[EventBase] Dedup depth (${dedupDepth}) removed ${dedupedEvents.length - contextDedupedEvents.length} event(s) already visible in context`);
    }

    // 7. Trim to requested top-K
    const finalTopK = settings.eventbase_retrieval_top_k || 8;
    const finalEvents = contextDedupedEvents.slice(0, finalTopK);

    log.lifecycle(`[EventBase] Final events after dedup + trim: ${finalEvents.length}`);
    if (log.enabled('trace')) {
        finalEvents.forEach((e, i) => {
            log.trace(`  [${i}] type=${e.event_type} imp=${e.importance} score=${e._finalScore?.toFixed(3)} persist=${e.should_persist}`);
        });
    }

    return {
        events: finalEvents,
        debug: {
            dualQuery,
            keywordScoringMethod: ebSettings.keyword_scoring_method,
            nativeHybridPrefer: settings.hybrid_native_prefer !== false,
            fusionMethod: settings.hybrid_fusion_method || 'rrf',
            nativeRerank: useNativeRerank,
            rawCount: rawCandidates.length,
            archiveCandidates: additionalCandidates?.length || 0,
            afterImportanceFilter: importanceFiltered.length,
            afterDedup: dedupedEvents.length,
            afterContextDedup: contextDedupedEvents.length,
            finalCount: finalEvents.length,
            weights,
        },
    };
}
