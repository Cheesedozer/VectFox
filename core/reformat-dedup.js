/**
 * ============================================================================
 * AUTO-REFORMAT VECTOR-GATED LLM DEDUPLICATION & RECONCILIATION (OPTION D)
 * ============================================================================
 * Post-extraction deduplication for Auto-Reformat entries (both intra-run and
 * cross-collection against existing Qdrant collections):
 *
 *   1. Embed new entries ONCE via `/api/plugins/similharity/get-embedding`
 *      (attaching `_vector` so final vectorization reuses the vector at $0
 *      extra embedding cost). Gracefully falls back when `/get-embedding` is
 *      not present on older Similharity builds.
 *   2. Fast pre-filter (0 LLM calls):
 *      - `maxSim < lowThreshold (0.72)`  -> `distinct` (keep as-is)
 *      - `maxSim >= highThreshold (0.96)` or exact normalized text match
 *                                        -> `exact_duplicate` (auto-skip)
 *      - `0.72 <= maxSim < 0.96`         -> `borderline` (pull ONLY top 1–3
 *                                           candidate entries for LLM check)
 *   3. Parallel plain-JSON LLM reconciliation on ONLY the borderline queue:
 *      Strict 4-action schema:
 *        - `keep_separate`
 *        - `skip_duplicate`
 *        - `merge_into_existing`
 *        - `update_existing`
 *      Plus optional `contradiction_note` when sources disagree.
 * ============================================================================
 */

import { getRequestHeaders } from '../../../../../script.js';
import { getOpenRouterApiKey, getCustomApiKey } from './api-keys.js';
import { getEmbeddingRequestParams } from './providers.js';
import { callChatCompletion, extractReply, errorBodyText } from './llm-transport.js';
import { queryCollection, updateChunkMetadata, updateChunkText } from './core-vector-api.js';
import { resolveBackendForCollection } from './collection-ids.js';
import { buildStoredText, normalizeForMatch } from './reformat-schema.js';
import AsyncUtils from '../utils/async-utils.js';
import { log } from './log.js';

export const DEFAULT_DEDUP_LOW_THRESHOLD = 0.72;
export const DEFAULT_DEDUP_HIGH_THRESHOLD = 0.96;
const DEFAULT_EMBED_BATCH_SIZE = 32;
const DEFAULT_RECONCILE_CONCURRENCY = 4;
const MAX_CANDIDATES_PER_ENTRY = 3;
/** More than we need: the search re-ranks by keywords before it cuts the list. */
const EXISTING_SEARCH_LIMIT = 10;

const RECONCILE_SYSTEM_PROMPT = `You are a precision memory deduplicator for an AI roleplay knowledge base.
You will be given ONE new candidate entry and 1 to 3 existing entries that look semantically similar.
Decide whether the new entry is a distinct subject, an exact/redundant duplicate, complementary facts that should be merged into one of the existing entries, or an updated version that supersedes an existing entry.

Respond with ONLY a single JSON object matching this exact schema:
{
  "action": "keep_separate" | "skip_duplicate" | "merge_into_existing" | "update_existing",
  "target_index": 0,
  "merged_body": "",
  "aliases": [],
  "keywords": [],
  "relationships": [],
  "contradiction_note": ""
}

Rules:
- "keep_separate": The new entry is about a genuinely different entity, event, or distinct subtopic. Leave "merged_body" empty.
- "skip_duplicate": Every meaningful fact in the new entry is already stated in the matched entry at "target_index". Leave "merged_body" empty.
- "merge_into_existing": The new entry describes the SAME subject as existing entry "target_index" and adds new facts. Write a single clean, cohesive, third-person "merged_body" combining ALL unique facts from both without repeating sentences or stacking duplicate paragraphs. Union any new aliases, keywords, and relationships.
- "update_existing": The new entry describes the SAME subject as existing entry "target_index" and clearly supersedes outdated information. Write the updated "merged_body".
- Contradictions: If the new entry contradicts a concrete fact (dates, numbers, outcomes, affiliations, deaths) in the matched entry, do NOT silently drop either version. Preserve both versions with attribution in "merged_body" AND summarize the disagreement concisely in "contradiction_note" (otherwise set "contradiction_note" to "").
- Output ONLY valid JSON — no markdown fences, no commentary.`;

/**
 * Computes cosine similarity between two numeric vectors.
 * Returns 0 on empty or mismatched-length vectors.
 *
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number}
 */
export function cosineSimilarity(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
        return 0;
    }
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
        const va = a[i];
        const vb = b[i];
        dot += va * vb;
        normA += va * va;
        normB += vb * vb;
    }
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Fallback lexical similarity (Jaccard over normalized 4+ char tokens) used
 * only when dense embeddings are unavailable (e.g. older Similharity plugin).
 * @param {string} textA
 * @param {string} textB
 * @returns {number}
 */
function _lexicalSimilarity(textA, textB) {
    const tokA = new Set(normalizeForMatch(textA).split(' ').filter(t => t.length >= 4));
    const tokB = new Set(normalizeForMatch(textB).split(' ').filter(t => t.length >= 4));
    if (tokA.size === 0 || tokB.size === 0) return 0;
    let inter = 0;
    for (const t of tokA) if (tokB.has(t)) inter++;
    const union = tokA.size + tokB.size - inter;
    return union > 0 ? inter / union : 0;
}

/**
 * Embeds a list of Auto-Reformat entries in batches via Similharity's
 * `/api/plugins/similharity/get-embedding` endpoint.
 *
 * Returns an array of vectors parallel to `entries`, or `null` if the endpoint
 * is unavailable (404/501) so callers can fall back cleanly.
 *
 * @param {object[]} entries
 * @param {object} settings
 * @param {object} [options]
 * @param {AbortSignal|null} [options.abortSignal]
 * @param {number} [options.batchSize]
 * @param {Function} [options.onProgress]
 * @returns {Promise<number[][]|null>}
 */
export async function embedEntriesBatch(entries, settings, {
    abortSignal = null,
    batchSize = DEFAULT_EMBED_BATCH_SIZE,
    onProgress = null,
} = {}) {
    if (!Array.isArray(entries) || entries.length === 0) return [];
    const texts = entries.map(e => buildStoredText(e));
    const vectors = new Array(entries.length).fill(null);
    const embedParams = getEmbeddingRequestParams(settings || {});

    for (let start = 0; start < texts.length; start += batchSize) {
        if (abortSignal?.aborted) {
            const err = new Error('Auto-Reformat deduplication stopped by user');
            err.name = 'AbortError';
            throw err;
        }
        const slice = texts.slice(start, start + batchSize);
        let response;
        try {
            response = await fetch('/api/plugins/similharity/get-embedding', {
                method: 'POST',
                headers: getRequestHeaders(),
                signal: abortSignal
                    ? AbortSignal.any([abortSignal, AbortSignal.timeout(60000)])
                    : AbortSignal.timeout(60000),
                body: JSON.stringify({
                    texts: slice,
                    text: slice.length === 1 ? slice[0] : undefined,
                    ...embedParams,
                }),
            });
        } catch (err) {
            if (err?.name === 'AbortError' && abortSignal?.aborted) throw err;
            log.warn('[Auto-Reformat Dedup] /get-embedding request failed, falling back to non-vector prefilter:', err?.message || err);
            return null;
        }

        if (!response.ok) {
            // 404 / 501 / 405 means older Similharity build without /get-embedding
            log.warn(`[Auto-Reformat Dedup] /get-embedding returned HTTP ${response.status}; falling back gracefully`);
            return null;
        }

        const data = await response.json();
        const batchVectors = Array.isArray(data?.embeddings)
            ? data.embeddings
            : Array.isArray(data?.vectors)
                ? data.vectors
                : (Array.isArray(data?.vector) && slice.length === 1 ? [data.vector] : null);

        if (!Array.isArray(batchVectors) || batchVectors.length !== slice.length) {
            log.warn('[Auto-Reformat Dedup] Unexpected /get-embedding response shape; falling back gracefully');
            return null;
        }

        for (let k = 0; k < batchVectors.length; k++) {
            vectors[start + k] = batchVectors[k];
        }
        onProgress?.(Math.min(start + slice.length, texts.length), texts.length, 'dedup_embed');
    }

    return vectors;
}

/** Where one stored piece belongs in its entry, as buildStoredText() wants it. */
const _positionOf = meta => ({ part: meta?.subChunkIndex ?? 0, total: meta?.subChunkTotal ?? 1 });

/** The body in a stored text, without the lines that buildStoredText() puts around it. */
function _bodyOf(text, record, position) {
    const lines = text.split('\n');
    const [header, ...around] = buildStoredText({ ...record, body: '' }, position).split('\n');
    if (lines[0].trim() !== header) return text;
    lines.shift();
    if (record.hidden && lines[0] === around[0]) lines.shift();
    if (lines.length > 1 && around.length > 0 && lines.at(-1) === around.at(-1)) lines.pop();
    return lines.join('\n').trim();
}

/**
 * Finds stored entries by similarity alone. The usual search also ranks by
 * keywords, and then its score is a rank and says nothing about similarity.
 */
async function _findSimilarStored(collectionId, text, vector, settings, minSimilarity, queryCollectionFn) {
    const { hashes, metadata } = await queryCollectionFn(collectionId, text, EXISTING_SEARCH_LIMIT,
        { ...settings, hybrid_native_prefer: false, keyword_scoring_method: 'bm25' },
        { minSimilarity, ...(vector ? { queryVector: vector } : {}) });
    return hashes.map((hash, i) => ({
        hash,
        text: metadata[i]?.text,
        similarity: Number(metadata[i]?.vectorScore ?? metadata[i]?.score) || 0,
        metadata: metadata[i] || {},
    }));
}

/**
 * Extracts a normalized name/body representation from a stored Qdrant/Vectra
 * search result item so the reconciliation LLM sees clean comparable fields.
 * @param {object} item
 * @param {string} collectionId
 * @returns {object}
 */
function _normalizeExistingMatch(item, collectionId) {
    const meta = item?.metadata || {};
    const text = String(item?.text || '').trim();
    const name = String(meta.name || meta.entryName || text.split('\n')[0].slice(0, 80) || 'Existing entry').trim();
    const record = {
        source: 'existing',
        collectionId,
        hash: item?.hash ?? meta.hash ?? null,
        name,
        entry_type: meta.entry_type || 'other',
        aliases: Array.isArray(meta.aliases) ? meta.aliases : [],
        affiliation: meta.affiliation || '',
        keywords: Array.isArray(meta.keywords) ? meta.keywords.map(k => (typeof k === 'string' ? k : k?.text)).filter(Boolean) : [],
        relationships: Array.isArray(meta.relationships) ? meta.relationships : [],
        hidden: Boolean(meta.hidden),
        storedText: text,
        metadata: meta,
    };
    // Other content has no header: its text is all body.
    record.body = meta.entry_type ? _bodyOf(text, record, _positionOf(meta)) : text;
    return record;
}

/**
 * Classifies each new entry into `distinct`, `exactDuplicates`, or `borderlineQueue`
 * by comparing against:
 *   1. Earlier entries in the same run (intra-run cosine matrix, or lexical fallback)
 *   2. Selected existing vector collections (cross-collection top-3 query)
 *
 * @param {object[]} newEntries
 * @param {number[][]|null} newVectors
 * @param {object} [options]
 * @returns {Promise<{ distinct: Array<{index: number, entry: object, vector: number[]|null}>, exactDuplicates: object[], borderlineQueue: object[], unsearched: Map<string, {count: number, error: string}> }>}
 *   unsearched: per existing collection, how many entries could not be compared with it
 */
export async function findCandidateMatches(newEntries, newVectors, {
    existingCollectionIds = [],
    settings = {},
    lowThreshold = DEFAULT_DEDUP_LOW_THRESHOLD,
    highThreshold = DEFAULT_DEDUP_HIGH_THRESHOLD,
    queryCollectionFn = queryCollection,
    abortSignal = null,
    onProgress = null,
} = {}) {
    const list = Array.isArray(newEntries) ? newEntries : [];
    const hasVectors = Array.isArray(newVectors) && newVectors.length === list.length && newVectors.every(v => Array.isArray(v) && v.length > 0);
    const collections = Array.isArray(existingCollectionIds) ? existingCollectionIds.filter(Boolean) : [];

    const normTexts = list.map(e => normalizeForMatch(e.body || buildStoredText(e)));
    const storedTexts = list.map(e => buildStoredText(e));

    const distinct = [];
    const exactDuplicates = [];
    const borderlineQueue = [];
    const unsearched = new Map();

    // Track indices of earlier entries that are NOT skipped as exact duplicates
    // so intra-run comparisons only match against live earlier entries.
    const liveEarlierIndices = [];

    for (let i = 0; i < list.length; i++) {
        if (abortSignal?.aborted) {
            const err = new Error('Auto-Reformat deduplication stopped by user');
            err.name = 'AbortError';
            throw err;
        }

        const entry = list[i];
        const vec = hasVectors ? newVectors[i] : null;
        const entryHidden = Boolean(entry.hidden);

        /** @type {Array<{source: 'intra'|'existing', score: number, intraIndex?: number, collectionId?: string, hash?: string|number, entry: object, exactText?: boolean}>} */
        const candidates = [];

        // 1) Intra-run comparison against earlier kept/pending entries
        for (const j of liveEarlierIndices) {
            const other = list[j];
            if (Boolean(other.hidden) !== entryHidden) continue;

            const exactText = normTexts[i].length > 0 && normTexts[i] === normTexts[j];
            let sim = 0;
            if (exactText) {
                sim = 1.0;
            } else if (hasVectors) {
                sim = cosineSimilarity(vec, newVectors[j]);
            } else {
                // Lexical fallback when embeddings are unavailable
                const lex = _lexicalSimilarity(storedTexts[i], storedTexts[j]);
                // Scale Jaccard conservatively toward cosine range
                sim = lex >= 0.85 ? 0.97 : lex >= 0.45 ? 0.72 + (lex - 0.45) * 0.55 : lex;
            }

            if (sim >= lowThreshold) {
                candidates.push({
                    source: 'intra',
                    intraIndex: j,
                    score: sim,
                    exactText,
                    entry: other,
                });
            }
        }

        // 2) Cross-collection lookup against selected existing collections
        if (collections.length > 0) {
            const resultsPerCol = await Promise.all(collections.map(async (collId) => {
                try {
                    const items = await _findSimilarStored(collId, storedTexts[i], vec, settings, lowThreshold, queryCollectionFn);
                    return items.map(item => ({ collId, item }));
                } catch (err) {
                    log.warn(`[Auto-Reformat Dedup] Query against collection "${collId}" failed (skipping):`, err?.message || err);
                    unsearched.set(collId, { count: (unsearched.get(collId)?.count || 0) + 1, error: String(err?.message || err) });
                    return [];
                }
            }));

            for (const hits of resultsPerCol) {
                for (const { collId, item } of hits) {
                    const normalized = _normalizeExistingMatch(item, collId);
                    if (normalized.hidden !== entryHidden) continue;

                    const exactText = normTexts[i].length > 0 && (
                        normalizeForMatch(normalized.body) === normTexts[i]
                        || normalizeForMatch(normalized.storedText) === normalizeForMatch(storedTexts[i])
                    );
                    const sim = exactText ? 1.0 : item.similarity;
                    if (sim >= lowThreshold) {
                        candidates.push({
                            source: 'existing',
                            collectionId: collId,
                            hash: normalized.hash,
                            score: sim,
                            exactText,
                            entry: normalized,
                        });
                    }
                }
            }
        }

        // Sort highest similarity first and keep top MAX_CANDIDATES_PER_ENTRY
        candidates.sort((a, b) => b.score - a.score);
        const topCandidates = candidates.slice(0, MAX_CANDIDATES_PER_ENTRY);
        const top = topCandidates[0];

        if (!top || top.score < lowThreshold) {
            distinct.push({ index: i, entry, vector: vec });
            liveEarlierIndices.push(i);
        } else if (top.exactText || top.score >= highThreshold) {
            exactDuplicates.push({
                index: i,
                entry,
                matchedName: top.entry?.name || 'Existing entry',
                matchedCollectionId: top.collectionId || null,
                matchedIntraIndex: top.intraIndex ?? null,
                score: top.score,
                reason: 'exact',
            });
        } else {
            borderlineQueue.push({
                index: i,
                entry,
                vector: vec,
                candidates: topCandidates,
            });
            liveEarlierIndices.push(i);
        }

        onProgress?.(i + 1, list.length, 'dedup_scan');
    }

    return { distinct, exactDuplicates, borderlineQueue, unsearched };
}

/**
 * Resolves provider/model/endpoint for Auto-Reformat reconciliation calls,
 * reusing the exact same Auto-Reformat LLM configuration as reformat-extractor.js.
 */
function _resolveReconcileConfig(settings) {
    const provider = settings?.reformat_provider || settings?.summarize_provider || 'openrouter';
    const model = (settings?.reformat_model || '').trim() || (settings?.summarize_model || '').trim();
    const timeoutMs = Number(settings?.reformat_timeout_ms) || 60000;

    if (!model) {
        throw new Error('No LLM model configured for Auto-Reformat deduplication');
    }

    if (provider === 'openrouter') {
        const apiKey = getOpenRouterApiKey(settings);
        if (!apiKey) throw new Error('OpenRouter API key is missing');
        return {
            provider,
            model,
            timeoutMs,
            url: 'https://openrouter.ai/api/v1/chat/completions',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`,
                'HTTP-Referer': 'https://sillytavern.app',
                'X-Title': 'VectFox Auto-Reformat Dedup',
            },
        };
    }

    if (provider === 'custom' || provider === 'vllm') {
        const base = (settings?.summarize_custom_url || settings?.summarize_vllm_url || '').replace(/\/+$/, '');
        if (!base) throw new Error('Custom/vLLM URL is missing');
        const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
        const apiKey = getCustomApiKey(settings);
        const headers = { 'Content-Type': 'application/json' };
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
        return { provider, model, timeoutMs, url, headers };
    }

    throw new Error(`Unsupported reconciliation provider "${provider}"`);
}

/**
 * Default plain-JSON LLM caller for one borderline reconciliation item.
 */
async function _defaultCallReconcileLLM(userPrompt, settings, abortSignal = null) {
    const cfg = _resolveReconcileConfig(settings);
    const messages = [
        { role: 'system', content: RECONCILE_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
    ];
    const result = await callChatCompletion({
        url: cfg.url,
        headers: cfg.headers,
        model: cfg.model,
        messages,
        maxTokens: 4096,
        temperature: 0.1,
        timeoutMs: cfg.timeoutMs,
        abortSignal,
    });
    if (!result.ok) {
        throw new Error(`HTTP ${result.status}: ${errorBodyText(result)}`);
    }
    return extractReply(result.data).reply;
}

/**
 * Parses and validates the LLM's reconciliation JSON object.
 * Returns null if unparseable or missing a valid action.
 * @param {string} raw
 * @param {number} candidateCount
 * @returns {object|null}
 */
export function parseReconcileDecision(raw, candidateCount) {
    let text = String(raw || '').trim();
    if (text.startsWith('```')) {
        text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    }
    let parsed = null;
    try {
        parsed = JSON.parse(text);
    } catch {
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start !== -1 && end > start) {
            try {
                parsed = JSON.parse(text.slice(start, end + 1));
            } catch {
                return null;
            }
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

    const validActions = new Set(['keep_separate', 'skip_duplicate', 'merge_into_existing', 'update_existing']);
    const action = String(parsed.action || '').trim().toLowerCase();
    if (!validActions.has(action)) return null;

    let targetIndex = Number.isInteger(parsed.target_index) ? parsed.target_index : 0;
    if (targetIndex < 0 || targetIndex >= Math.max(1, candidateCount)) {
        targetIndex = 0;
    }

    const mergedBody = typeof parsed.merged_body === 'string' ? parsed.merged_body.trim() : '';
    if ((action === 'merge_into_existing' || action === 'update_existing') && !mergedBody) {
        return null;
    }

    return {
        action,
        target_index: targetIndex,
        merged_body: mergedBody,
        aliases: Array.isArray(parsed.aliases) ? parsed.aliases.filter(a => typeof a === 'string' && a.trim()).map(a => a.trim()) : [],
        keywords: Array.isArray(parsed.keywords) ? parsed.keywords.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim()) : [],
        relationships: Array.isArray(parsed.relationships) ? parsed.relationships : [],
        contradiction_note: typeof parsed.contradiction_note === 'string' ? parsed.contradiction_note.trim() : '',
    };
}

/**
 * Formats the user prompt for one borderline entry + its 1–3 candidates.
 */
function _buildReconcileUserPrompt(item) {
    const newBlock = JSON.stringify({
        name: item.entry.name,
        entry_type: item.entry.entry_type,
        aliases: item.entry.aliases || [],
        affiliation: item.entry.affiliation || '',
        keywords: item.entry.keywords || [],
        body: item.entry.body,
    }, null, 2);

    const candBlocks = item.candidates.map((cand, idx) => {
        const e = cand.entry;
        return `[Candidate target_index=${idx} | similarity=${cand.score.toFixed(2)} | source=${cand.source}${cand.collectionId ? ` (${cand.collectionId})` : ''}]\n` + JSON.stringify({
            name: e.name,
            entry_type: e.entry_type || 'other',
            aliases: e.aliases || [],
            affiliation: e.affiliation || '',
            keywords: e.keywords || [],
            body: e.body,
        }, null, 2);
    }).join('\n\n');

    return `NEW ENTRY:\n${newBlock}\n\nSIMILAR EXISTING ENTRIES:\n${candBlocks}\n\nReturn ONLY the JSON decision object.`;
}

/**
 * Reconciles borderline candidate matches in parallel using plain-JSON LLM calls.
 * Never throws per-item errors — any parse/API failure falls back safely to
 * `keep_separate` with a warning so zero facts are ever lost.
 *
 * @param {object[]} borderlineQueue
 * @param {object} settings
 * @param {object} [options]
 * @returns {Promise<{ decisions: Array<{item: object, decision: object}>, warnings: string[] }>}
 */
export async function reconcileBorderlineEntries(borderlineQueue, settings, {
    concurrency = DEFAULT_RECONCILE_CONCURRENCY,
    abortSignal = null,
    onProgress = null,
    callLlmFn = _defaultCallReconcileLLM,
} = {}) {
    const queue = Array.isArray(borderlineQueue) ? borderlineQueue : [];
    const warnings = [];
    if (queue.length === 0) return { decisions: [], warnings };

    let completed = 0;
    const tasks = queue.map((item) => async () => {
        if (abortSignal?.aborted) {
            const err = new Error('Auto-Reformat deduplication stopped by user');
            err.name = 'AbortError';
            throw err;
        }
        try {
            const prompt = _buildReconcileUserPrompt(item);
            const raw = await callLlmFn(prompt, settings, abortSignal);
            const parsed = parseReconcileDecision(raw, item.candidates.length);
            if (!parsed) {
                warnings.push(`Dedup reconciliation for "${item.entry.name}" returned invalid JSON — kept as separate entry.`);
                return { item, decision: { action: 'keep_separate', target_index: 0, merged_body: '', aliases: [], keywords: [], relationships: [], contradiction_note: '' } };
            }
            return { item, decision: parsed };
        } catch (err) {
            if (err?.name === 'AbortError' && abortSignal?.aborted) throw err;
            warnings.push(`Dedup reconciliation failed for "${item.entry.name}" (${err?.message || err}) — kept as separate entry.`);
            return { item, decision: { action: 'keep_separate', target_index: 0, merged_body: '', aliases: [], keywords: [], relationships: [], contradiction_note: '' } };
        } finally {
            completed++;
            onProgress?.(completed, queue.length, 'dedup');
        }
    });
    const decisions = await AsyncUtils.parallel(tasks, Math.max(1, Number(concurrency) || DEFAULT_RECONCILE_CONCURRENCY));

    return { decisions, warnings };
}

/** Case-insensitive string array union preserving first casing. */
function _unionStrings(a = [], b = []) {
    const seen = new Set();
    const out = [];
    for (const raw of [...a, ...b]) {
        const s = typeof raw === 'string' ? raw.trim() : String(raw?.text || '').trim();
        const k = s.toLowerCase();
        if (!k || seen.has(k)) continue;
        seen.add(k);
        out.push(s);
    }
    return out;
}

/** Deduplicated union of relationship arrays. */
function _unionRelationships(a = [], b = []) {
    const seen = new Set();
    const out = [];
    for (const rel of [...a, ...b]) {
        const key = typeof rel === 'string'
            ? rel.trim().toLowerCase()
            : `${String(rel?.target || '').trim().toLowerCase()}|${String(rel?.type || '').trim().toLowerCase()}`;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(rel);
    }
    return out;
}

/**
 * Full Option D deduplication pipeline:
 *   embed once -> cosine pre-filter (intra-run + existing collections) ->
 *   LLM reconcile borderline only -> build `{ toInsert, toUpdateExisting, skippedDuplicates, conflicts, warnings, stats }`.
 *
 * @param {object[]} entries - Extracted Auto-Reformat records
 * @param {object} settings - Effective VectFox settings
 * @param {object} [options]
 * @returns {Promise<{
 *   toInsert: object[],
 *   toUpdateExisting: object[],
 *   skippedDuplicates: object[],
 *   conflicts: object[],
 *   warnings: string[],
 *   stats: object,
 * }>}
 */
export async function deduplicateReformatEntries(entries, settings, {
    existingCollectionIds = [],
    lowThreshold = DEFAULT_DEDUP_LOW_THRESHOLD,
    highThreshold = DEFAULT_DEDUP_HIGH_THRESHOLD,
    concurrency = DEFAULT_RECONCILE_CONCURRENCY,
    abortSignal = null,
    onProgress = null,
    embedFn = embedEntriesBatch,
    queryCollectionFn = queryCollection,
    callLlmFn = _defaultCallReconcileLLM,
} = {}) {
    const list = Array.isArray(entries) ? entries.map(e => ({ ...e })) : [];
    const emptyStats = {
        totalInput: list.length,
        distinctCount: list.length,
        exactSkippedCount: 0,
        borderlineCheckedCount: 0,
        mergedIntraCount: 0,
        mergedExistingCount: 0,
        updatedExistingCount: 0,
        llmSkippedCount: 0,
        keptSeparateCount: 0,
        conflictCount: 0,
        vectorsReused: 0,
    };

    if (list.length === 0) {
        return { toInsert: [], toUpdateExisting: [], skippedDuplicates: [], conflicts: [], warnings: [], stats: emptyStats };
    }
    if (list.length === 1 && (!Array.isArray(existingCollectionIds) || existingCollectionIds.length === 0)) {
        return { toInsert: list, toUpdateExisting: [], skippedDuplicates: [], conflicts: [], warnings: [], stats: emptyStats };
    }

    // 1. Embed entries once (reused for final insert on unchanged entries!)
    const vectors = await embedFn(list, settings, { abortSignal, onProgress });

    // 2. Fast vector/lexical pre-filter
    const { distinct, exactDuplicates, borderlineQueue, unsearched } = await findCandidateMatches(list, vectors, {
        existingCollectionIds,
        settings,
        lowThreshold,
        highThreshold,
        queryCollectionFn,
        abortSignal,
        onProgress,
    });

    // 3. Reconcile borderline pairs in parallel
    const { decisions, warnings } = await reconcileBorderlineEntries(borderlineQueue, settings, {
        concurrency,
        abortSignal,
        onProgress,
        callLlmFn,
    });
    for (const [collectionId, { count, error }] of unsearched) {
        warnings.push(`${count} of ${list.length} entries could not be compared with "${collectionId}" (${error}).`);
    }

    // 4. Assemble final results preserving original document order
    /** @type {Map<number, object>} original index -> live entry in toInsert */
    const insertMap = new Map();
    for (const d of distinct) {
        const entry = { ...d.entry };
        if (Array.isArray(d.vector) && d.vector.length > 0) {
            entry._vector = d.vector;
        }
        insertMap.set(d.index, entry);
    }

    const skippedDuplicates = [...exactDuplicates];
    const toUpdateExisting = [];
    const conflicts = [];

    let mergedIntraCount = 0;
    let mergedExistingCount = 0;
    let updatedExistingCount = 0;
    let llmSkippedCount = 0;
    let keptSeparateCount = 0;

    // Track intra-run redirects (if entry B merged into A, and entry C targets B, follow to A)
    const intraRedirect = new Map();
    const resolveIntraIndex = (idx) => {
        let cur = idx;
        const visited = new Set();
        while (intraRedirect.has(cur) && !visited.has(cur)) {
            visited.add(cur);
            cur = intraRedirect.get(cur);
        }
        return cur;
    };

    // Process decisions in document order so chained intra-run merges are deterministic
    // Existing entries that already have an update: a second one would overwrite the first.
    const updatedTargets = new Set();
    const sortedDecisions = [...decisions].sort((a, b) => a.item.index - b.item.index);

    for (const { item, decision } of sortedDecisions) {
        const targetCand = item.candidates[decision.target_index] || item.candidates[0];

        if (decision.action === 'keep_separate') {
            const entry = { ...item.entry };
            if (Array.isArray(item.vector) && item.vector.length > 0) {
                entry._vector = item.vector;
            }
            if (decision.contradiction_note) {
                entry._contradictionNote = decision.contradiction_note;
                conflicts.push({
                    name: entry.name,
                    matchedName: targetCand?.entry?.name || '',
                    collectionId: targetCand?.collectionId || null,
                    note: decision.contradiction_note,
                });
            }
            insertMap.set(item.index, entry);
            keptSeparateCount++;
            continue;
        }

        if (decision.action === 'skip_duplicate') {
            skippedDuplicates.push({
                index: item.index,
                entry: item.entry,
                matchedName: targetCand?.entry?.name || 'Existing entry',
                matchedCollectionId: targetCand?.collectionId || null,
                matchedIntraIndex: targetCand?.intraIndex ?? null,
                score: targetCand?.score ?? 0,
                reason: 'llm_skip',
            });
            llmSkippedCount++;
            continue;
        }

        // merge_into_existing or update_existing
        if (targetCand?.source === 'intra') {
            const rootIdx = resolveIntraIndex(targetCand.intraIndex);
            const targetEntry = insertMap.get(rootIdx);
            if (!targetEntry) {
                // Defensive fallback: if target was somehow skipped, keep this entry
                const fallback = { ...item.entry, body: decision.merged_body || item.entry.body };
                insertMap.set(item.index, fallback);
                keptSeparateCount++;
                continue;
            }
            targetEntry.body = decision.merged_body;
            // Body changed -> invalidate pre-computed vector so Qdrant embeds fresh merged text
            delete targetEntry._vector;
            const extraAliases = [
                ...(item.entry.name && item.entry.name.toLowerCase() !== targetEntry.name.toLowerCase() ? [item.entry.name] : []),
                ...(item.entry.aliases || []),
                ...(decision.aliases || []),
            ];
            targetEntry.aliases = _unionStrings(targetEntry.aliases, extraAliases)
                .filter(a => a.toLowerCase() !== targetEntry.name.toLowerCase());
            targetEntry.keywords = _unionStrings(targetEntry.keywords, [...(item.entry.keywords || []), ...(decision.keywords || [])]);
            targetEntry.relationships = _unionRelationships(targetEntry.relationships, [...(item.entry.relationships || []), ...(decision.relationships || [])]);
            targetEntry._dedupMerged = true;
            if (decision.contradiction_note) {
                targetEntry._contradictionNote = targetEntry._contradictionNote
                    ? `${targetEntry._contradictionNote} | ${decision.contradiction_note}`
                    : decision.contradiction_note;
                conflicts.push({
                    name: targetEntry.name,
                    matchedName: item.entry.name,
                    collectionId: null,
                    note: decision.contradiction_note,
                });
            }
            intraRedirect.set(item.index, rootIdx);
            mergedIntraCount++;
        } else if (targetCand?.source === 'existing') {
            const existing = targetCand.entry;
            const target = `${targetCand.collectionId}#${targetCand.hash}`;
            if (updatedTargets.has(target)) {
                insertMap.set(item.index, { ...item.entry, ...(item.vector ? { _vector: item.vector } : {}) });
                keptSeparateCount++;
                continue;
            }
            updatedTargets.add(target);
            const updatedEntry = {
                ...existing,
                body: decision.merged_body,
                aliases: _unionStrings(existing.aliases, [
                    ...(item.entry.name && item.entry.name.toLowerCase() !== existing.name.toLowerCase() ? [item.entry.name] : []),
                    ...(item.entry.aliases || []),
                    ...(decision.aliases || []),
                ]).filter(a => a.toLowerCase() !== existing.name.toLowerCase()),
                keywords: _unionStrings(existing.keywords, [...(item.entry.keywords || []), ...(decision.keywords || [])]),
                relationships: _unionRelationships(existing.relationships, [...(item.entry.relationships || []), ...(decision.relationships || [])]),
                _dedupMerged: true,
                _contradictionNote: decision.contradiction_note || '',
            };
            toUpdateExisting.push({
                collectionId: targetCand.collectionId,
                hash: targetCand.hash,
                existingName: existing.name,
                sourceEntryName: item.entry.name,
                // Stored as an entry of its own when the update is declined or fails.
                sourceEntry: { ...item.entry, ...(item.vector ? { _vector: item.vector } : {}) },
                action: decision.action,
                score: targetCand.score,
                contradictionNote: decision.contradiction_note || '',
                updatedEntry,
            });
            if (decision.contradiction_note) {
                conflicts.push({
                    name: existing.name,
                    matchedName: item.entry.name,
                    collectionId: targetCand.collectionId,
                    note: decision.contradiction_note,
                });
            }
            if (decision.action === 'update_existing') updatedExistingCount++;
            else mergedExistingCount++;
        }
    }

    const toInsert = [...insertMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, entry]) => entry);

    const vectorsReused = toInsert.filter(e => Array.isArray(e._vector) && e._vector.length > 0).length;

    const stats = {
        totalInput: list.length,
        distinctCount: distinct.length,
        exactSkippedCount: exactDuplicates.length,
        borderlineCheckedCount: borderlineQueue.length,
        mergedIntraCount,
        mergedExistingCount,
        updatedExistingCount,
        llmSkippedCount,
        keptSeparateCount,
        conflictCount: conflicts.length,
        vectorsReused,
    };

    log.lifecycle(
        `[Auto-Reformat Dedup] ${list.length} input -> ${toInsert.length} insert, ` +
        `${toUpdateExisting.length} update existing, ${skippedDuplicates.length} skipped ` +
        `(${exactDuplicates.length} exact, ${llmSkippedCount} LLM), ${conflicts.length} conflict(s), ` +
        `${vectorsReused} vector(s) reused`
    );

    return {
        toInsert,
        toUpdateExisting,
        skippedDuplicates,
        conflicts,
        warnings,
        stats,
    };
}

/**
 * Writes merged facts into entries that are already stored.
 *
 * @param {object[]} updates - `toUpdateExisting` from deduplicateReformatEntries()
 * @param {object} settings
 * @returns {Promise<{ updated: number, failed: object[] }>} failed: the updates that were not written
 */
export async function applyExistingUpdates(updates, settings) {
    let updated = 0;
    const failed = [];
    for (const update of updates) {
        const { updatedEntry: entry, contradictionNote } = update;
        const meta = entry.metadata || {};
        // The collection's own backend, which need not be the selected one.
        const { backend, collectionId } = resolveBackendForCollection(update.collectionId);
        const target = { ...settings, ...(backend ? { vector_backend: backend === 'qdrant' ? 'qdrant' : 'standard' } : {}) };
        const text = meta.entry_type ? buildStoredText(entry, _positionOf(meta)) : entry.body;
        // Stored keywords carry weights; keep those and add the new words.
        const stored = Array.isArray(meta.keywords) ? meta.keywords : [];
        const known = new Set(stored.map(k => String(k?.text ?? k).toLowerCase()));
        const keywords = [...stored, ...entry.keywords.filter(k => !known.has(k.toLowerCase()))];
        const context = { title: entry.name, keywords };

        let result;
        try {
            result = await updateChunkText(collectionId, update.hash, text, target, context);
        } catch (error) {
            log.warn(`[Auto-Reformat Dedup] Could not update ${update.collectionId}#${update.hash}:`, error?.message || error);
            failed.push(update);
            continue;
        }
        updated++;
        try {
            // A changed text gives the entry a new hash.
            await updateChunkMetadata(collectionId, result?.newHash ?? result?.hash ?? update.hash, {
                aliases: entry.aliases,
                keywords,
                relationships: entry.relationships,
                ...(contradictionNote ? { contradictionNote } : {}),
            }, target, { ...context, text });
        } catch (error) {
            // The facts are in the text by now, so this is not a failed update.
            log.warn(`[Auto-Reformat Dedup] Updated ${update.collectionId}#${update.hash}, but not its keywords:`, error?.message || error);
        }
    }
    return { updated, failed };
}
