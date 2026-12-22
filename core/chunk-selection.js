/**
 * ============================================================================
 * CHUNK SELECTION
 * ============================================================================
 * Which of the retrieved ChunkBase chunks are injected: threshold, keyword
 * boost, conditions, links, split entries, duplicates and limits.
 * ============================================================================
 */

import { matchChunkKeywords } from './keyword-boost.js';
import { stripKeywordTail, splitEntryKey, joinSplitEntries, dropRepeatedChunks, rankChunks } from './chunk-assembly.js';
import { getSavedHashes } from './core-vector-api.js';
import { processChunkLinks } from './conditional-activation.js';
import { applyChunkConditions } from './chunk-conditions.js';
import { getChunkMetadata } from './collection-metadata.js';
import { getStringHash, getMessageText, readStoredChunks, expandSummaryChunks } from './chunk-retrieval.js';
import { addTrace, recordChunkFate } from './search-debug-data.js';
import { DEFAULT_MAX_INJECTED_CHUNKS } from './constants.js';
import { log } from './log.js';

/**
 * Apply threshold filter to chunks
 * @param {object[]} chunks Chunks to filter
 * @param {number} threshold Score threshold
 * @param {object} debugData Debug tracking object
 * @returns {object[]} Filtered chunks
 */
export function applyThresholdFilter(chunks, threshold, debugData) {
    const beforeCount = chunks.length;
    const filtered = chunks.filter(chunk => {
        // When Qdrant enforced dense minSimilarity on the prefetch leg, the chunk
        // has already passed the cosine relevance floor; don't re-threshold its
        // fused RRF rank score against a cosine-scale threshold.
        if (chunk.cosineFloorApplied) {
            recordChunkFate(debugData, chunk.hash, 'threshold', 'passed',
                'Passed server-side dense cosine floor',
                { score: chunk.score, threshold, cosineFloorApplied: true }
            );
            return true;
        }
        // Backwards compatibility on older Similharity builds (<3.4.0) without
        // server-side dense prefetch cosine filtering: Qdrant's built-in RRF
        // (k=2) returns rank-based scores (0.50 for single-leg rank 1, 0.333 for
        // rank 2, 0.25 for rank 3, etc.) with no cosine vectorScore. Comparing a
        // rank-only RRF score against a cosine-scale threshold drops valid
        // single-leg keyword hits and rank #3+ dual-leg hits.
        const isUnfilteredNativeRrf = Boolean(chunk.hybridSearch && chunk.metadata?.nativeSparse)
            && typeof chunk.vectorScore !== 'number'
            && chunk.score > 0;
        // On client-side hybrid (Standard/Vectra), RRF compresses vector-only
        // scores by 0.55x while preserving the raw cosine in `vectorScore`.
        // Compare against the cosine similarity (matching EventBase) so RRF
        // compression never double-drops hits that already cleared the cosine threshold.
        const effectiveScore = (chunk.hybridSearch && typeof chunk.vectorScore === 'number' && chunk.vectorScore > 0)
            ? Math.max(chunk.score, chunk.vectorScore)
            : chunk.score;
        const passes = isUnfilteredNativeRrf || effectiveScore >= threshold;
        if (!passes) {
            recordChunkFate(debugData, chunk.hash, 'threshold', 'dropped',
                `Score ${effectiveScore.toFixed(3)} < threshold ${threshold}`,
                { score: chunk.score, effectiveScore, threshold }
            );
        } else {
            recordChunkFate(debugData, chunk.hash, 'threshold', 'passed', null,
                { score: chunk.score, effectiveScore, threshold }
            );
        }
        return passes;
    });

    addTrace(debugData, 'threshold', 'Threshold filter applied', {
        threshold,
        before: beforeCount,
        after: filtered.length,
        dropped: beforeCount - filtered.length
    });

    return filtered;
}

/**
 * Boosts chunks whose keyword tags (Auto-Reformat or heuristic) are hit by
 * the query using a bounded additive bonus capped at 0.99 (so forceLinked
 * chunks at 1.0 are never evicted by keyword ties), then re-sorts descending.
 * What counts as a hit is decided by matchChunkKeywords in keyword-boost.js.
 * Mutates `chunks` in place.
 *
 * @param {object[]} chunks
 * @param {string[]} queryKeywordTexts - Lowercased keywords extracted from the query
 * @param {object} [debugData] - Optional; when provided, boost traces/stats are recorded on it
 * @param {string} [queryText] - The raw query, for multi-word tags and acronyms
 * @returns {number} Number of chunks boosted
 */
export function applyQueryKeywordBoost(chunks, queryKeywordTexts, debugData = null, queryText = '') {
    if (!chunks?.length || (!queryKeywordTexts?.length && !queryText)) return 0;

    let keywordMatchCount = 0;
    for (const chunk of chunks) {
        // Get chunk keywords — prefer vectra/qdrant metadata (plugin path),
        // fall back to extension_settings (saved during insert for no-plugin users).
        const rawKeywords = chunk.metadata?.keywords?.length > 0
            ? chunk.metadata.keywords
            : (getChunkMetadata(String(chunk.hash))?.keywords || []);
        const weightByText = new Map();
        const chunkKeywords = [];
        for (const kw of rawKeywords) {
            const text = (typeof kw === 'object' ? kw?.text : kw)?.toLowerCase();
            if (!text) continue;
            chunkKeywords.push(text);
            const w = typeof kw === 'object' && Number.isFinite(kw?.weight) ? kw.weight : 1.5;
            weightByText.set(text, Math.max(weightByText.get(text) ?? 0, w));
        }

        const matchedKeywords = matchChunkKeywords(chunkKeywords, queryKeywordTexts, queryText);

        if (matchedKeywords.length > 0) {
            const oldScore = chunk.score ?? 0;
            let maxMatchedWeight = 1.5;
            for (const mk of matchedKeywords) {
                const w = weightByText.get(mk);
                if (w && w > maxMatchedWeight) maxMatchedWeight = w;
            }
            // Mildly scale the additive bonus with tag weight (0.85x..1.25x), capped at +0.20 and <= 0.99
            const weightFactor = Math.max(0.85, Math.min(1.25, maxMatchedWeight / 1.5));
            const bonus = Math.min(0.20, (0.10 + 0.03 * (matchedKeywords.length - 1)) * weightFactor);
            const newScore = Math.min(0.99, Math.max(oldScore, oldScore + bonus));

            chunk.keywordMatched = true;
            chunk.matchedQueryKeywords = matchedKeywords;
            chunk.originalScore = chunk.originalScore ?? oldScore;
            chunk.score = newScore;
            keywordMatchCount++;

            if (debugData) {
                addTrace(debugData, 'keyword_boost', `Chunk boosted by ${matchedKeywords.length} keyword(s)`, {
                    hash: chunk.hash,
                    matchedKeywords,
                    bonus: Number(bonus.toFixed(4)),
                    newScore,
                    oldScore
                });
            }
        }
    }

    if (keywordMatchCount > 0) {
        // Keep the list sorted by score, as queryAndMergeCollections left it.
        chunks.sort((a, b) => (b.score - a.score)
            || ((b.originalScore ?? b.score) - (a.originalScore ?? a.score)));
    }

    if (debugData && keywordMatchCount > 0) {
        debugData.stages.afterKeywordBoost = [...chunks];
        debugData.stats.keywordBoosted = keywordMatchCount;
        addTrace(debugData, 'keyword_boost', `Boosted ${keywordMatchCount} chunks with keyword matches`, {
            totalChunks: chunks.length,
            boostedCount: keywordMatchCount
        });
    }

    return keywordMatchCount;
}

/**
 * Apply chunk-level conditions
 * @param {object[]} chunks Chunks to filter
 * @param {object[]} chat Current chat messages
 * @param {object} settings VECTFOX settings
 * @param {object} debugData Debug tracking object
 * @returns {Promise<object[]>} Chunks that passed conditions
 */
async function applyConditionsStage(chunks, chat, settings, debugData, runtimeContext = {}) {
    const beforeCount = chunks.length;
    // PERF: Build a Map of hash -> chunk data for tracking instead of copying entire array
    const chunkDataByHash = new Map(chunks.map(c => [c.hash, { score: c.score, conditions: c.metadata?.conditions }]));

    addTrace(debugData, 'conditions', 'Starting condition filtering', {
        chunksToFilter: beforeCount,
        hasConditions: chunks.some(c => c.metadata?.conditions)
    });

    const filtered = await applyChunkConditions(chunks, chat, settings, runtimeContext);

    // Record which chunks were dropped by conditions
    const afterConditionsHashes = new Set(filtered.map(c => c.hash));
    for (const [hash, data] of chunkDataByHash) {
        if (afterConditionsHashes.has(hash)) {
            recordChunkFate(debugData, hash, 'conditions', 'passed', null, {
                score: data.score,
                hadConditions: !!data.conditions
            });
        } else {
            recordChunkFate(debugData, hash, 'conditions', 'dropped',
                data.conditions
                    ? `Failed condition: ${JSON.stringify(data.conditions)}`
                    : 'Filtered by condition system',
                {
                    score: data.score,
                    conditions: data.conditions
                }
            );
        }
    }

    addTrace(debugData, 'conditions', 'Condition filtering completed', {
        before: beforeCount,
        after: filtered.length,
        dropped: beforeCount - filtered.length
    });

    return filtered;
}

/**
 * Process chunk links
 * - Processes explicit chunk links (soft boost / hard include)
 * @param {object[]} chunks Chunks to process
 * @param {object} settings VECTFOX settings
 * @param {object} debugData Debug tracking object
 * @returns {Promise<object[]>} Processed chunks with links applied
 */
async function applyGroupsAndLinksStage(chunks, settings, debugData) {
    const beforeCount = chunks.length;
    let processedChunks = [...chunks];

    // Build metadata map for chunks that have explicit links.
    // Backend payload (chunk.metadata.chunkLinks) is source of truth; ext_settings is the
    // legacy fallback. NOTE: processChunkLinks indexes this as a PLAIN OBJECT (map[hash]),
    // so it must be a {} — not a Map (a Map indexed with [] is always undefined).
    const chunkMetadataMap = {};
    const forceTargetCollection = new Map(); // parseInt(targetHash) -> source chunk's collectionId
    for (const chunk of processedChunks) {
        const links = chunk.metadata?.chunkLinks || getChunkMetadata(chunk.hash)?.chunkLinks;
        if (links && links.length > 0) {
            chunkMetadataMap[String(chunk.hash)] = { chunkLinks: links };
            // Links are within-collection (the link editor only lists same-collection
            // targets), so a force target lives in the source chunk's collection.
            for (const link of links) {
                if (link.mode === 'force') forceTargetCollection.set(parseInt(link.targetHash), chunk.collectionId);
            }
            chunk.forceTargets = links.filter(link => link.mode === 'force').map(link => `${chunk.collectionId}:${parseInt(link.targetHash)}`);
        }
    }

    if (Object.keys(chunkMetadataMap).length > 0) {
        const linkResult = processChunkLinks(processedChunks, chunkMetadataMap, settings.group_soft_boost || 0.15);
        processedChunks = linkResult.chunks;

        const boosted = processedChunks.filter(c => c.softLinked);
        if (boosted.length > 0) {
            addTrace(debugData, 'links', `Explicit links boosted ${boosted.length} chunks`, {});
        }

        // Force links: pull in any force-linked targets that weren't already retrieved, so
        // "target MUST appear when this chunk appears" actually holds. These bypass the
        // query/threshold/conditions stages by design (they ran earlier); dedup may still
        // skip ones already present in the chat context.
        if (linkResult.missingHardLinks?.length > 0) {
            const fetched = await fetchForceLinkedChunks(linkResult.missingHardLinks, forceTargetCollection, settings);
            const present = new Set(processedChunks.map(c => String(c.hash)));
            const toAdd = fetched.filter(c => !present.has(String(c.hash)));
            if (toAdd.length > 0) {
                processedChunks.push(...toAdd);
                addTrace(debugData, 'links', `Force links pulled in ${toAdd.length} missing target(s)`, {
                    hashes: toAdd.map(c => c.hash),
                });
            }
        }
    }

    addTrace(debugData, 'links', 'Links processing complete', {
        before: beforeCount,
        after: processedChunks.length,
    });

    return processedChunks;
}

/**
 * Fetch force-linked target chunks that weren't in the query results so they can be
 * injected (mode: 'force' = "target MUST appear").
 * @param {number[]} missingHashes Force-link target hashes not present in results
 * @param {Map<number,string>} targetCollection parseInt(hash) -> collectionId
 * @param {object} settings VECTFOX settings
 * @returns {Promise<object[]>} Chunk objects ready to inject, with the top score
 */
async function fetchForceLinkedChunks(missingHashes, targetCollection, settings) {
    const byCollection = new Map();
    for (const hash of missingHashes) {
        const collectionId = targetCollection.get(hash);
        if (!collectionId) continue; // unknown source collection — can't locate it
        if (!byCollection.has(collectionId)) byCollection.set(collectionId, []);
        byCollection.get(collectionId).push(hash);
    }

    const fetched = [];
    for (const [collectionId, hashes] of byCollection) {
        try {
            const stored = await readStoredChunks(collectionId, settings);
            if (!stored) continue;
            for (const hash of hashes) {
                const meta = stored.get(String(hash))?.metadata;
                if (!meta) {
                    log.warn(`VectFox: Force-linked target ${hash} not found in ${collectionId}`);
                    continue;
                }
                fetched.push({
                    hash,
                    metadata: meta,
                    text: stripKeywordTail(meta.text) || meta.mes || '(force-linked text not found)',
                    score: 1.0,
                    originalScore: meta.score,
                    similarity: 1.0,
                    index: meta.messageId || meta.index || 0,
                    collectionId,
                    forceLinked: true,
                });
            }
        } catch (error) {
            log.warn(`VectFox: Failed to fetch force-linked chunks from ${collectionId}:`, error.message);
        }
    }
    return fetched;
}

/**
 * Join the parts of split Auto-Reformat entries.
 *
 * An entry longer than "Max Entry Size" is stored as several chunks so each
 * part is embedded and searchable, but a part on its own is half an entry: a
 * later part lacks the definition and only the first carries the
 * relationships. When any part is retrieved, the whole entry is read from the
 * collection and injected once, in order. Several retrieved parts of one
 * entry collapse into one chunk (the best-scoring part's score is kept).
 *
 * The stored parts are found by the fields they share (see splitEntryKey), so
 * this also works for collections vectorized before it existed. If the
 * collection can't be read (or the backend keeps no metadata), the retrieved
 * parts are joined on their own.
 *
 * @param {object[]} chunks
 * @param {object} settings VECTFOX settings
 * @param {object} debugData Debug tracking object
 * @returns {Promise<object[]>}
 */
async function joinSplitEntriesStage(chunks, settings, debugData) {
    const collections = new Set(chunks.filter(c => splitEntryKey(c.metadata, c.collectionId)).map(c => c.collectionId));
    if (collections.size === 0) return chunks;

    /** @type {Map<string, Array<{text: string, metadata: object}>>} entry key → stored parts */
    const storedParts = new Map();
    for (const collectionId of collections) {
        try {
            const data = await getSavedHashes(collectionId, settings, true);
            for (const meta of data?.metadata || []) {
                const key = splitEntryKey(meta, collectionId);
                if (!key || typeof meta?.text !== 'string') continue;
                if (!storedParts.has(key)) storedParts.set(key, []);
                storedParts.get(key).push({ text: meta.text, metadata: meta });
            }
        } catch (error) {
            log.warn(`VectFox: Could not read ${collectionId} to join split entries (using the retrieved parts only):`, error.message);
        }
    }

    const result = joinSplitEntries(chunks, key => storedParts.get(key) || null);
    for (const entry of result.joined) {
        recordChunkFate(debugData, entry.hash, 'entry_parts', 'passed', `Whole entry injected (${entry.parts} parts joined)`, { parts: entry.parts });
        for (const hash of entry.absorbed) {
            recordChunkFate(debugData, hash, 'entry_parts', 'dropped', `Part of an entry already injected whole via #${entry.hash}`, { joinedInto: entry.hash });
        }
    }
    if (result.joined.length > 0) {
        addTrace(debugData, 'entry_parts', `Joined ${result.joined.length} split entr${result.joined.length === 1 ? 'y' : 'ies'} into whole entries`, {
            before: chunks.length,
            after: result.chunks.length,
        });
        log.verbose(`VectFox: Joined ${result.joined.length} split Auto-Reformat entries into whole entries (${chunks.length} → ${result.chunks.length} chunks)`);
    }
    return result.chunks;
}

/**
 * Deduplicate chunks already in chat context
 * Only checks against recent messages within the context window, not entire chat history.
 * @param {object[]} chunks Chunks to deduplicate
 * @param {object[]} chat Current chat messages
 * @param {object} settings VECTFOX settings (uses deduplication_depth)
 * @param {object} debugData Debug tracking object
 * @returns {{toInject: object[], skipped: object[]}} Chunks to inject and skipped duplicates
 */
function deduplicateChunks(chunks, chat, settings, debugData) {
    // Determine how far back to check for duplicates
    // Default to 50 messages if not specified (reasonable context window)
    const deduplicationDepth = settings.deduplication_depth ?? 50;

    addTrace(debugData, 'injection', 'Starting deduplication and injection', {
        chunksToInject: chunks.length,
        chatLength: chat.length,
        deduplicationDepth: deduplicationDepth
    });

    // 0 (or negative) means context deduplication is disabled — do NOT hash the chat
    if (deduplicationDepth <= 0) {
        log.verbose('[VECTFOX Dedup] deduplication_depth <= 0 — skipping chat context hashing');
        for (const chunk of chunks) {
            recordChunkFate(debugData, chunk.hash, 'injection', 'passed',
                'Context deduplication disabled (depth = 0) - will inject',
                { score: chunk.score, collectionId: chunk.collectionId }
            );
        }
        addTrace(debugData, 'injection', 'Deduplication skipped (depth = 0)', {
            totalChunks: chunks.length,
            toInject: chunks.length,
            skippedDuplicates: 0
        });
        return { toInject: [...chunks], skipped: [] };
    }

    // Only check the most recent N messages (within context window)
    const recentMessages = deduplicationDepth < chat.length
        ? chat.slice(-deduplicationDepth)
        : chat;

    log.verbose(`[VECTFOX Dedup] Building hash set from ${recentMessages.length} recent messages (depth: ${deduplicationDepth})`);

    const recentHashes = new Set(recentMessages.filter(msg => msg.mes).map(msg => getStringHash(getMessageText(msg))));

    const toInject = [];
    const skipped = [];
    for (const chunk of chunks) {
        if (recentHashes.has(chunk.hash)) {
            skipped.push(chunk);
            log.trace(`[VECTFOX Dedup] Skipping #${chunk.hash} (score ${chunk.score?.toFixed(4)}, ${chunk.collectionId}), already in chat: "${chunk.text?.substring(0, 80)}..."`);
            recordChunkFate(debugData, chunk.hash, 'injection', 'skipped',
                'Already in current chat context - no injection needed',
                { score: chunk.score }
            );
        } else {
            toInject.push(chunk);
            recordChunkFate(debugData, chunk.hash, 'injection', 'passed',
                'Not in current context - will inject',
                { score: chunk.score, collectionId: chunk.collectionId }
            );
        }
    }

    addTrace(debugData, 'injection', 'Deduplication complete', {
        totalChunks: chunks.length,
        toInject: toInject.length,
        skippedDuplicates: skipped.length
    });

    log.verbose(`[VECTFOX Dedup] ${toInject.length} will inject, ${skipped.length} skipped as duplicates`);

    return { toInject, skipped };
}

/**
 * Drop chunks whose text repeats another chunk's, then keep the
 * best `max_injected_chunks` overall. Top K is per collection, so without the
 * cap the injected total grows with every enabled collection. The chunks that
 * are kept stay in their order.
 * @param {object[]} chunks Chunks about to be injected
 * @param {object} settings VECTFOX settings
 * @param {object} debugData Debug tracking object
 * @returns {object[]}
 */
function limitInjectedChunks(chunks, settings, debugData) {
    const repeats = dropRepeatedChunks(rankChunks(chunks));
    for (const chunk of repeats.dropped) {
        recordChunkFate(debugData, chunk.hash, 'injection', 'dropped', 'Same text as a better-scoring chunk from another collection', { score: chunk.score, collectionId: chunk.collectionId });
    }

    const maxChunks = settings.max_injected_chunks ?? DEFAULT_MAX_INJECTED_CHUNKS;
    const cap = maxChunks > 0 ? Math.floor(maxChunks) || 1 : Infinity;
    const overCap = repeats.kept.slice(cap);
    for (const chunk of overCap) {
        recordChunkFate(debugData, chunk.hash, 'injection', 'dropped', `Over the overall limit of ${maxChunks} injected chunks`, { score: chunk.score, collectionId: chunk.collectionId });
    }

    // Optional soft token budget cap (~4 chars/token; always keeps at least the top-1 chunk)
    let kept = repeats.kept.slice(0, cap);
    const maxTokens = Number(settings.chunkbase_max_tokens_inject) || 0;
    let droppedByBudget = 0;
    if (maxTokens > 0 && kept.length > 1) {
        const budgetKept = [];
        let usedTokens = 0;
        for (const chunk of kept) {
            const cost = Math.ceil(String(chunk?.text || '').length / 4);
            if (budgetKept.length > 0 && usedTokens + cost > maxTokens) {
                droppedByBudget++;
                recordChunkFate(debugData, chunk.hash, 'injection', 'dropped', `Over ChunkBase soft token budget (${maxTokens} tokens)`, { score: chunk.score, collectionId: chunk.collectionId });
                continue;
            }
            budgetKept.push(chunk);
            usedTokens += cost;
        }
        kept = budgetKept;
    }

    if (repeats.dropped.length > 0 || overCap.length > 0 || droppedByBudget > 0) {
        addTrace(debugData, 'injection', 'Overall limit applied', {
            before: chunks.length,
            repeatedText: repeats.dropped.length,
            overLimit: overCap.length,
            overTokenBudget: droppedByBudget,
            limit: maxChunks,
            maxTokens,
            after: kept.length,
        });
        log.verbose(`VectFox: ${repeats.dropped.length} repeated, ${overCap.length} over chunk cap (${maxChunks}), and ${droppedByBudget} over token budget (${maxTokens}) dropped`);
    }
    const keptSet = new Set(kept);
    return chunks.filter(chunk => keptSet.has(chunk));
}

/**
 * Choose what to inject from the retrieved chunks. The order of the steps
 * matters: links and joined entries can bring in text that then has to be
 * checked against the chat and the limits.
 *
 * @param {object[]} retrieved Chunks from chunk-retrieval.js, best first
 * @param {object} params
 * @param {object[]} params.chat Current chat messages
 * @param {object[]} params.activationChat Messages that chunk conditions look at
 * @param {string} params.queryText
 * @param {string[]} params.queryKeywords
 * @param {object} params.settings VECTFOX settings
 * @param {object} params.runtimeContext Facts about this turn for conditions
 * @param {object} params.debugData Debug tracking object
 * @returns {Promise<{selected: object[], alreadyInChat: object[]}>}
 */
export async function selectChunks(retrieved, { chat, activationChat, queryText, queryKeywords, settings, runtimeContext, debugData }) {
    const { stages, stats } = debugData;
    stages.initial = [...retrieved];
    stats.retrievedFromVector = retrieved.length;

    let chunks = await expandSummaryChunks(retrieved, settings, debugData);
    const expandedCount = chunks.filter(c => c.expandedFromSummary).length;
    if (chunks.length !== retrieved.length || expandedCount > 0) {
        log.verbose(`VectFox: Expanded ${expandedCount} summary chunks to parent text`);
        stages.afterSummaryExpansion = [...chunks];
        stats.summariesExpanded = expandedCount;
    }

    chunks = applyThresholdFilter(chunks, settings.score_threshold || 0, debugData);
    stages.afterThreshold = [...chunks];

    // After the threshold, so a tag can't lift an irrelevant chunk over it.
    const boostedCount = applyQueryKeywordBoost(chunks, queryKeywords, debugData, queryText);
    log.verbose(`VectFox: Boosted ${boostedCount}/${chunks.length} chunks with matching keywords`);

    chunks = await applyConditionsStage(chunks, activationChat, settings, debugData, runtimeContext);
    stages.afterConditions = [...chunks];
    stats.afterConditions = chunks.length;

    chunks = await applyGroupsAndLinksStage(chunks, settings, debugData);
    stages.afterGroups = [...chunks];
    stats.afterGroups = chunks.length;

    chunks = await joinSplitEntriesStage(chunks, settings, debugData);
    const { toInject, skipped } = deduplicateChunks(chunks, chat, settings, debugData);
    return { selected: limitInjectedChunks(toInject, settings, debugData), alreadyInChat: skipped };
}
