/**
 * ============================================================================
 * EVENTBASE RANKING
 * ============================================================================
 * The steps between "candidates found" and "events to inject", one function
 * per step, no I/O: filterCandidates → scoreEvents → suppressDuplicates →
 * dropVisibleEvents. retrieveEvents() in eventbase-retrieval.js runs them.
 *
 * Candidates with `_rerankApplied` were already filtered and scored by Qdrant
 * (see buildEventRerankParams), so several steps let them through.
 * ============================================================================
 */

import { log } from './log.js';

// Default re-rank weights (tuned for long-form SillyTavern RP)
export const DEFAULT_WEIGHTS = {
    cosine: 0.55,
    importance: 0.20,
    persist: 0.15,
    recency: 0.10,
};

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
export function normalizeWeights(w) {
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
 */
function _resolveAnchorBoostAmount(settings) {
    return typeof settings.eventbase_anchor_boost === 'number'
        ? Math.max(0, Math.min(0.5, settings.eventbase_anchor_boost))
        : 0.20;
}

/**
 * Resolve the relevance floor from settings: the minimum cosine similarity
 * between the query and an event for the event to be injected. 0 = off.
 * The useful value depends on the embedding model (core/presets.js).
 */
export function resolveMinSimilarity(settings) {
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

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

/**
 * Drop candidates below the minimum importance or the relevance floor.
 * A missing importance passes: the native ST backend (Vectra) can't store it.
 * @param {object[]} candidates
 * @param {{minImportance: number, minSimilarity: number}} limits
 * @returns {{candidates: object[], afterImportance: number}}
 */
export function filterCandidates(candidates, { minImportance, minSimilarity }) {
    const important = candidates.filter(m => {
        if (m._rerankApplied) return true;
        const importance = m.importance ?? m.metadata?.importance;
        return importance == null || importance >= minImportance;
    });
    log.verbose(`[EventBase] After importance filter (>=${minImportance}): ${important.length} candidates`);

    const relevant = minSimilarity > 0
        ? important.filter(m => _passesSimilarityFloor(m, minSimilarity))
        : important;
    if (relevant.length < important.length) {
        log.verbose(`[EventBase] Relevance floor (>=${minSimilarity}) removed ${important.length - relevant.length} candidate(s)`);
    }
    return { candidates: relevant, afterImportance: important.length };
}

/**
 * Weighted sum of similarity, importance, persistence and recency — the same
 * formula Qdrant applies server-side, for candidates it did not score.
 */
function _weightedScore(meta, weights, chatLength) {
    // With hybrid search `score` is a fused rank score and `vectorScore` the
    // raw cosine; the cosine weight is meant for the latter.
    const cosine = typeof meta.vectorScore === 'number'
        ? meta.vectorScore
        : (typeof meta.score === 'number' ? meta.score : 0);
    return weights.cosine * cosine
        + weights.importance * ((meta.importance ?? 5) / 10)
        + weights.persist * (meta.should_persist === true ? 1 : 0)
        + weights.recency * _recencyBonus(meta, chatLength);
}

/**
 * Add `_finalScore` to every candidate and sort by it, best first.
 *
 * The anchor boost is added here for Qdrant-scored candidates too: it looks for
 * the event's keywords verbatim in the user's message (which also works for
 * CJK terms and names), and the server-side formula can't do that.
 * @param {object[]} candidates
 * @param {{weights: object, chatLength: number, keywordQuery?: string, settings: object}} options
 * @returns {object[]} new objects, best first
 */
export function scoreEvents(candidates, { weights, chatLength, keywordQuery, settings }) {
    const anchorText = (keywordQuery || '').toLowerCase();
    const anchorAmount = _resolveAnchorBoostAmount(settings);
    return candidates
        .map(meta => {
            const base = meta._rerankApplied
                ? (typeof meta.score === 'number' ? meta.score : 0)
                : _weightedScore(meta, weights, chatLength);
            return { ...meta, _finalScore: base + _anchorBoostFor(meta, anchorText, anchorAmount) };
        })
        .sort((a, b) => b._finalScore - a._finalScore);
}

/** A candidate this similar to the query is a real hit, not an extraction artifact. */
const DUPLICATE_SCORE_OVERRIDE = 0.75;

/** Minimum share of common characters for two events to be about the same scene. */
const DUPLICATE_CHARACTER_OVERLAP = 0.6;

function _similarityOf(event) {
    if (typeof event.score === 'number') return event.score;
    return typeof event.vectorScore === 'number' ? event.vectorScore : 0;
}

/**
 * Whether `candidate` retells `accepted`. Overlapping extraction windows can
 * produce the same event twice; all of these have to hold:
 *   - same event_type and mostly the same characters
 *   - source windows fewer than `windowGap` messages apart (unknown = close)
 *   - similar wording. Without this, neighbouring but distinct scenes of a
 *     small cast were dropped: 16–33% of events in three real chats had a
 *     partner matching the first two. Events without text skip this check.
 *   - the candidate is not itself a strong match for the query (not checked
 *     when Qdrant scored either event: a formula score is not a similarity)
 */
function _isRetellingOf(accepted, candidate, windowGap) {
    if (accepted.event_type !== candidate.event_type) return false;
    if (_characterOverlap(accepted.characters, candidate.characters) < DUPLICATE_CHARACTER_OVERLAP) return false;

    const aEnd = accepted.source_window_end;
    const cEnd = candidate.source_window_end;
    const distance = typeof aEnd === 'number' && typeof cEnd === 'number' ? Math.abs(aEnd - cEnd) : null;
    if (distance !== null && !(distance < windowGap)) return false;

    const textSimilarity = _textSimilarity(accepted, candidate);
    if (textSimilarity !== null && textSimilarity < DUPLICATE_TEXT_SIMILARITY) return false;

    const similarity = _similarityOf(candidate);
    const escapes = !candidate._rerankApplied && !accepted._rerankApplied && similarity >= DUPLICATE_SCORE_OVERRIDE;
    if (log.enabled('trace')) {
        const verdict = escapes ? 'ESCAPED dedup via score override' : 'suppressed';
        log.trace(`[EventBase] Dedup: "${candidate.event_type}" ${verdict} (sim=${similarity.toFixed(3)}${candidate._rerankApplied ? ' [formula]' : ''}, windows ${distance ?? '?'} msgs apart)`);
    }
    return !escapes;
}

/**
 * Drop repeated copies of an event (same event_id or hash) and events that
 * retell a better-scored one. `eventbase_dedup_window_gap` (0–200, default 10)
 * is how close two events must be to count as a retelling: 1 = same window
 * only, 0 = events with known positions are never compared.
 * @param {object[]} events - sorted best first, so the best copy wins
 * @param {object} settings
 * @returns {object[]}
 */
export function suppressDuplicates(events, settings) {
    const windowGap = typeof settings.eventbase_dedup_window_gap === 'number'
        ? Math.max(0, Math.min(200, settings.eventbase_dedup_window_gap))
        : 10;
    const kept = [];
    const seen = new Set();
    for (const candidate of events) {
        const identity = candidate.event_id != null
            ? `id:${candidate.event_id}`
            : (candidate._hash != null ? `h:${candidate._hash}` : null);
        if (identity) {
            if (seen.has(identity)) continue;
            seen.add(identity);
        }
        if (!kept.some(accepted => _isRetellingOf(accepted, candidate, windowGap))) kept.push(candidate);
    }
    return kept;
}

/**
 * Drop events whose source messages are among the last `deduplication_depth`
 * messages: the model already sees those. Archive events are kept, their
 * positions belong to a different chat.
 * @param {object[]} events
 * @param {{depth: number, chatLength: number}} options
 * @returns {object[]}
 */
export function dropVisibleEvents(events, { depth, chatLength }) {
    if (depth <= 0) return events;
    const threshold = chatLength - depth;
    const kept = events.filter(e => {
        if (e._rerankApplied || e._isArchive) return true;
        const windowEnd = e.source_window_end ?? -1;
        if (!(windowEnd >= threshold)) return true;
        log.trace(`[EventBase] Dedup-depth skip: event "${e.event_type}" source_window_end=${windowEnd} is within last ${depth} messages (threshold=${threshold})`);
        return false;
    });
    if (kept.length < events.length) {
        log.verbose(`[EventBase] Dedup depth (${depth}) removed ${events.length - kept.length} event(s) already visible in context`);
    }
    return kept;
}
