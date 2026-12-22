/**
 * ============================================================================
 * CHUNK RETRIEVAL
 * ============================================================================
 * Which ChunkBase collections to search this turn, with what text, and what
 * they return. Choosing between the results is chunk-selection.js.
 * ============================================================================
 */

import { substituteParams } from '../../../../../script.js';
import { getStringHash as calculateHash } from '../../../../utils.js';
import { stripKeywordTail } from './chunk-assembly.js';
import { getSavedHashes, queryCollection } from './core-vector-api.js';
import { cleanText } from './text-cleaning.js';
import { getCollectionRegistry, isCollectionEmpty } from './collection-loader.js';
import { isCollectionEnabled, filterActiveCollections } from './collection-metadata.js';
import { buildSearchContext } from './conditional-activation.js';
import { addTrace, recordChunkFate } from './search-debug-data.js';
import { LRUCache } from '../utils/data-structures.js';
import { HASH_CACHE_SIZE } from './constants.js';
import { COLLECTION_PREFIXES, INTERNAL_COLLECTION_IDS, parseRegistryKey } from './collection-ids.js';
import { log } from './log.js';

const hashCache = new LRUCache(HASH_CACHE_SIZE);

/**
 * Gets the hash value for a string (with LRU caching)
 * @param {string} str Input string
 * @returns {number} Hash value
 */
export function getStringHash(str) {
    const cached = hashCache.get(str);
    if (cached !== undefined) {
        return cached;
    }
    const hash = calculateHash(str);
    hashCache.set(str, hash);
    return hash;
}

/**
 * Gets message text without file attachments
 * Matches behavior of ST vectors extension for hash compatibility
 * @param {object} message Chat message object
 * @returns {string} Message text without attachment prefix
 */
function getTextWithoutAttachments(message) {
    const fileLength = message?.extra?.fileLength || 0;
    return String(message?.mes || '').substring(fileLength).trim();
}

/** A message's text as it was hashed when chat messages were stored as chunks. */
export function getMessageText(message) {
    return substituteParams(getTextWithoutAttachments(message));
}

/**
 * Gather all collections that should be queried
 * @param {object} settings VECTFOX settings
 * @returns {string[]} Array of collection IDs to query
 */
export function gatherCollectionsToQuery(settings) {
    const collectionsToQuery = [];
    const registry = getCollectionRegistry();

    // Workflow isolation:
    //   vf_eventbase_*     → always excluded (EventBase pipeline owns them)
    //   vf_archiveevent_*  → always excluded (EventBase pipeline owns them)
    //   vf_lorebook_*      → always excluded (Lorebook WI pipeline owns them, injects to <VectFoxLorebook>)
    for (const registryKey of registry) {
        const parsedKey = parseRegistryKey(registryKey);
        const collectionId = parsedKey.collectionId;

        if (collectionId?.startsWith(COLLECTION_PREFIXES.VECTFOX_EVENTBASE) ||
            collectionId?.startsWith(COLLECTION_PREFIXES.VECTFOX_ARCHIVE_EVENT) ||
            collectionId?.startsWith(COLLECTION_PREFIXES.VECTFOX_LOREBOOK)) {
            continue;
        }

        if (INTERNAL_COLLECTION_IDS.includes(collectionId)) {
            continue;
        }

        if (isCollectionEnabled(registryKey)) {
            collectionsToQuery.push(registryKey);
        }
    }

    return collectionsToQuery;
}

/**
 * The collections that are active for this turn (locks, triggers, conditions)
 * and hold chunks.
 */
export async function findActiveCollections(collections, activationChat, settings, runtimeContext) {
    if (collections.length === 0) return [];
    const searchContext = buildSearchContext(activationChat, Math.max(settings.query || 3, 10), [], runtimeContext);
    const active = await filterActiveCollections(collections, searchContext);
    const withChunks = active.filter(key => !isCollectionEmpty(key));
    if (withChunks.length < active.length) {
        log.verbose(`VectFox: Skipped ${active.length - withChunks.length} empty collection(s) from retrieval`);
    }
    return withChunks;
}

const MAX_SEARCH_QUERY_CHARS = 2000;

/**
 * Build the search query from recent messages.
 * Applies user text-cleaning patterns so HTML/thinking/MVU markup never
 * pollutes dense/sparse search, and caps total length to 2000 chars
 * preserving the newest text.
 * @param {object[]} chat Current chat messages
 * @param {object} settings VECTFOX settings
 * @returns {string} Query text
 */
export function buildSearchQuery(chat, settings) {
    const queryCount = Math.max(1, Number(settings?.query) || 3);
    const recentMessages = chat
        .filter(x => !x.is_system)
        .slice(-queryCount)
        .map(x => {
            const raw = substituteParams(x.mes || '');
            try {
                return cleanText(raw);
            } catch {
                return raw;
            }
        })
        .filter(s => s && s.trim().length > 0);

    const joined = recentMessages.join('\n').trim();
    if (joined.length <= MAX_SEARCH_QUERY_CHARS) return joined;
    return joined.slice(-MAX_SEARCH_QUERY_CHARS).trim();
}

/**
 * Query all active collections in parallel and merge results
 * @param {string[]} activeCollections Collections that passed activation filters
 * @param {string} queryText Search query
 * @param {object} settings VECTFOX settings
 * @param {object[]} chat Current chat messages
 * @param {object} debugData Debug tracking object
 * @param {number[]|null} [queryVector] Optional pre-computed dense query vector
 * @returns {Promise<object[]>} Array of chunk objects with scores
 */
export async function queryAndMergeCollections(activeCollections, queryText, settings, chat, debugData, queryVector = null) {
    const effectiveTopK = settings.top_k ?? settings.insert;
    const minSimilarity = Number(settings.score_threshold) > 0 ? Number(settings.score_threshold) : null;
    const queryHints = {
        ...(Array.isArray(queryVector) && queryVector.length > 0 ? { queryVector } : {}),
        ...(minSimilarity ? { minSimilarity } : {}),
    };

    // PERF: Build hash-to-message Map lazily only if a returned chunk lacks meta.text
    let chatHashMap = null;
    const getChatHashMap = () => {
        if (chatHashMap) return chatHashMap;
        chatHashMap = new Map();
        for (const msg of chat) {
            if (msg.mes) {
                const hash = getStringHash(getMessageText(msg));
                if (!chatHashMap.has(hash)) {
                    chatHashMap.set(hash, msg);
                }
            }
        }
        return chatHashMap;
    };

    const perCollectionChunks = await Promise.all(activeCollections.map(async (collectionId) => {
        try {
            const queryResults = await queryCollection(collectionId, queryText, effectiveTopK, settings, queryHints);

            // TRACE: Vector query results for this collection
            addTrace(debugData, 'vector_search', `Query completed for ${collectionId}`, {
                hashesReturned: queryResults.hashes.length,
                hashes: queryResults.hashes.slice(0, 5),
                scoreBreakdown: queryResults.metadata.slice(0, 5).map(m => ({
                    finalScore: m.score?.toFixed(3),
                    originalScore: m.originalScore?.toFixed(3),
                    keywordBoost: m.keywordBoost?.toFixed(2) || '1.00',
                    matchedKeywords: m.matchedKeywords || [],
                    keywordBoosted: m.keywordBoosted || false
                }))
            });

            log.trace(`VectFox: Retrieved ${queryResults.hashes.length} chunks from ${collectionId}`);

            // Build chunks with text for visualizer
            return queryResults.metadata.map((meta, idx) => {
                const hash = queryResults.hashes[idx];

                // Prefer text from metadata (stored in vector DB)
                let text = stripKeywordTail(meta.text);
                let textSource = 'metadata';

                // Fallback: try to find in chat messages if not in metadata
                // PERF: Use lazily-built Map for O(1) lookup instead of hashing full chat up front
                if (!text) {
                    const chatMessage = getChatHashMap().get(hash);
                    text = chatMessage ? substituteParams(chatMessage.mes) : '(text not found)';
                    textSource = chatMessage ? 'chat_lookup' : 'not_found';

                    // Debug: Log when text is not found
                    if (textSource === 'not_found') {
                        log.warn(`[VectFox] ⚠️ Chunk text not found! hash=${hash}, meta.text=${meta.text ? 'exists' : 'missing'}, chatMessage=${chatMessage ? 'found' : 'not found'}`);
                    }
                }

                // TRACE: Record initial chunk state
                recordChunkFate(debugData, hash, 'vector_search', 'passed', null, {
                    finalScore: meta.score || 1.0,
                    originalScore: meta.originalScore,
                    keywordBoost: meta.keywordBoost,
                    matchedKeywords: meta.matchedKeywords,
                    textSource,
                    textLength: text?.length || 0,
                    collectionId
                });

                return {
                    hash: hash,
                    metadata: meta,
                    score: meta.score || 1.0,
                    originalScore: meta.originalScore,
                    keywordBoost: meta.keywordBoost,
                    matchedKeywords: meta.matchedKeywords,
                    matchedKeywordsWithWeights: meta.matchedKeywordsWithWeights,
                    keywordBoosted: meta.keywordBoosted,
                    similarity: meta.score || 1.0,
                    text: text,
                    index: meta.messageId || meta.index || 0,
                    collectionId: collectionId,
                    decayApplied: false,
                    // Hybrid search scores
                    vectorScore: meta.vectorScore,
                    textScore: meta.textScore,
                    hybridSearch: meta.hybridSearch,
                    cosineFloorApplied: Boolean(meta.cosineFloorApplied),
                };
            });
        } catch (error) {
            log.warn(`VectFox: Failed to query collection ${collectionId}:`, error.message);
            addTrace(debugData, 'vector_search', `Query failed for ${collectionId}`, {
                error: error.message
            });
            return [];
        }
    }));

    const chunksForVisualizer = perCollectionChunks.flat();

    // Sort merged results by score (descending).
    // No global topK cap here — each collection already queried with effectiveTopK.
    // The overall limit (max_injected_chunks) is applied last, in limitInjectedChunks.
    chunksForVisualizer.sort((a, b) => b.score - a.score);

    return chunksForVisualizer;
}

/** Add the lore chunks Agent Mode found that the normal search did not. */
export function mergeAgentChunks(chunks, extraChunks) {
    if (!Array.isArray(extraChunks) || extraChunks.length === 0) return chunks;
    const keyOf = chunk => `${chunk.collectionId}:${chunk.hash}`;
    const seen = new Set(chunks.map(keyOf));
    const merged = [...chunks];
    for (const extra of extraChunks) {
        if (seen.has(keyOf(extra))) continue;
        seen.add(keyOf(extra));
        merged.push(extra);
    }
    return merged.sort((a, b) => (b.score || 0) - (a.score || 0));
}

/**
 * Everything stored in a collection, by hash.
 * @returns {Promise<Map<string, {hash: any, metadata: object}>|null>} null when the backend returns no metadata
 */
export async function readStoredChunks(collectionId, settings) {
    const data = await getSavedHashes(collectionId, settings, true);
    if (!data?.metadata) return null;
    return new Map(data.hashes.map((hash, i) => [String(hash), { hash, metadata: data.metadata[i] }]));
}

/**
 * Replace summary chunks by the chunk they summarize (dual-vector system). The
 * summary's score is kept, since that is what matched the query; of several
 * summaries of one chunk, the best. A summary whose parent can't be read is
 * used as it is.
 *
 * @param {object[]} chunks Chunks from query results
 * @param {object} settings VECTFOX settings
 * @param {object} debugData Debug tracking object
 * @returns {Promise<object[]>} Chunks with summaries expanded to parents
 */
export async function expandSummaryChunks(chunks, settings, debugData) {
    const expandedChunks = [];
    const summariesByParent = new Map(); // "collection:parent" → best-scoring summary
    for (const chunk of chunks) {
        const meta = chunk.metadata || {};
        const isSummary = meta.isSummaryChunk || meta.isSummary || meta.isSummaryVector;
        if (!isSummary || !meta.parentHash) {
            expandedChunks.push(chunk);
            continue;
        }
        // Hashes are numbers everywhere else, which later Set/Map lookups rely on.
        const parentHash = (typeof meta.parentHash === 'string' && /^-?\d+$/.test(meta.parentHash))
            ? Number(meta.parentHash)
            : meta.parentHash;
        const key = `${chunk.collectionId}:${parentHash}`;
        const best = summariesByParent.get(key);
        if (!best || (chunk.score || 0) > (best.summary.score || 0)) summariesByParent.set(key, { parentHash, summary: chunk });
        addTrace(debugData, 'summary_expansion', 'Summary chunk found, will expand to parent', {
            summaryHash: chunk.hash,
            parentHash,
            summaryScore: chunk.score?.toFixed(3),
            collectionId: chunk.collectionId,
        });
    }
    if (summariesByParent.size === 0) return chunks;

    const byCollection = new Map();
    for (const entry of summariesByParent.values()) {
        const { collectionId } = entry.summary;
        if (!byCollection.has(collectionId)) byCollection.set(collectionId, []);
        byCollection.get(collectionId).push(entry);
    }

    for (const [collectionId, entries] of byCollection) {
        let stored = null;
        try {
            stored = await readStoredChunks(collectionId, settings);
        } catch (error) {
            log.warn(`VectFox: Failed to expand summaries from ${collectionId}:`, error.message);
        }
        for (const { parentHash, summary } of entries) {
            const parent = stored?.get(String(parentHash));
            expandedChunks.push(parent?.metadata ? _withParentText(summary, parent, debugData) : summary);
            if (stored && !parent?.metadata) {
                log.warn(`VectFox: Parent chunk ${parentHash} not found for summary ${summary.hash}, using summary text`);
                recordChunkFate(debugData, summary.hash, 'summary_expansion', 'passed', 'Parent not found, using summary text', { parentHash, fallback: true });
            }
        }
    }

    addTrace(debugData, 'summary_expansion', 'Summary expansion complete', {
        originalCount: chunks.length,
        summariesExpanded: summariesByParent.size,
        finalCount: expandedChunks.length,
    });
    return expandedChunks;
}

function _withParentText(summary, parent, debugData) {
    const text = stripKeywordTail(parent.metadata.text) || parent.metadata.mes || '(parent text not found)';
    recordChunkFate(debugData, parent.hash, 'summary_expansion', 'passed', `Expanded from summary #${summary.hash}`, {
        summaryHash: summary.hash,
        parentTextLength: text.length,
        inheritedScore: summary.score?.toFixed(3),
    });
    addTrace(debugData, 'summary_expansion', 'Parent chunk retrieved', {
        parentHash: parent.hash,
        summaryHash: summary.hash,
        parentTextLength: text.length,
    });
    return {
        ...summary,
        hash: parent.hash, // For deduplication and link matching
        text,
        metadata: {
            ...parent.metadata,
            expandedFromSummary: true,
            originalSummaryHash: summary.hash,
            originalSummaryScore: summary.score,
        },
        expandedFromSummary: true,
    };
}
