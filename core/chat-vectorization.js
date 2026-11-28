/**
 * ============================================================================
 * VECTFOX CHAT VECTORIZATION
 * ============================================================================
 * Core logic for vectorizing chat messages and retrieving relevant context
 *
 * @author Kritblade
 * @version 3.3.1
 * ============================================================================
 */

import { getCurrentChatId, is_send_press, setExtensionPrompt, substituteParams, extension_prompts } from '../../../../../script.js';
import { getContext } from '../../../../extensions.js';
import { getStringHash as calculateHash } from '../../../../utils.js';
import { extractChatKeywords, matchChunkKeywords } from './keyword-boost.js';
import { stripKeywordTail, splitEntryKey, joinSplitEntries, dropRepeatedChunks, capChunks } from './chunk-assembly.js';
import {
    getSavedHashes,
    queryCollection,
    embedQueryOnce,
} from './core-vector-api.js';
import { cleanText } from './text-cleaning.js';
import { isBackendAvailable } from '../backends/backend-manager.js';
import { getCollectionRegistry, isCollectionEmpty } from './collection-loader.js';
import { isCollectionEnabled, filterActiveCollections, getCharacterLockKey } from './collection-metadata.js';
import { progressTracker } from '../ui/progress-tracker.js';
import { buildSearchContext, filterChunksByConditions, processChunkLinks } from './conditional-activation.js';
import { getChunkMetadata, getCollectionMeta } from './collection-metadata.js';

import { createDebugData, setLastSearchDebug, addTrace, recordChunkFate } from '../ui/search-debug.js';
import { LRUCache } from '../utils/data-structures.js';
import { getIngestibleMessages } from './eventbase-store.js';
import { EXTENSION_PROMPT_TAG, HASH_CACHE_SIZE, RETRIEVAL_TIMEOUT_MS, DEFAULT_MAX_INJECTED_CHUNKS } from './constants.js';
import AsyncUtils from '../utils/async-utils.js';
import { log } from './log.js';
// Import from collection-ids.js - single source of truth for collection ID operations
import {
    getChatUUID,
    COLLECTION_PREFIXES,
    INTERNAL_COLLECTION_IDS,
    parseCollectionId,
    parseRegistryKey,
    getRegistryBackend,
} from './collection-ids.js';

// Hash cache for performance
const hashCache = new LRUCache(HASH_CACHE_SIZE);

// Tracks all multi-position extension prompt tags written across turns so they are all cleared
const writtenPositionTags = new Set();

// Monotonic turn token so timed-out background EventBase requests can never write stale prompts
let _currentTurnToken = 0;

export { getChatUUID, parseCollectionId, parseRegistryKey };

/**
 * Gets the hash value for a string (with LRU caching)
 * @param {string} str Input string
 * @returns {number} Hash value
 */
function getStringHash(str) {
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

/**
 * Applies chunk-level conditions to filter results
 * @param {object[]} chunks Chunks with metadata
 * @param {object[]} chat Chat messages for context
 * @param {object} settings VECTFOX settings
 * @param {object} [runtimeContext] Runtime generation metadata (generationType, isGroupChat, currentCharacter, activeLorebookEntries)
 * @returns {Promise<object[]>} Filtered chunks
 */
async function applyChunkConditions(chunks, chat, settings, runtimeContext = {}) {
    let filtered = chunks;

    // Check if any chunks have conditions (from chunk metadata)
    const chunksWithConditions = filtered.map(chunk => {
        // Backend payload is source of truth; ext_settings is the legacy fallback.
        const conditions = chunk.metadata?.conditions || getChunkMetadata(chunk.hash)?.conditions;
        if (conditions?.enabled) {
            return { ...chunk, conditions };
        }
        return chunk;
    });

    // If no chunks have conditions, return filtered
    const hasAnyConditions = chunksWithConditions.some(c => c.conditions?.enabled);
    if (!hasAnyConditions) {
        return filtered;
    }

    const stContext = getContext();
    const contextWindow = Math.max(settings.query || 3, 10);

    // Build search context for condition evaluation using live runtime metadata
    const context = buildSearchContext(chat, contextWindow, chunksWithConditions, {
        generationType: runtimeContext.generationType || 'normal',
        isGroupChat: runtimeContext.isGroupChat ?? (stContext.groupId != null),
        currentCharacter: runtimeContext.currentCharacter ?? (stContext.name2 || null),
        activeLorebookEntries: runtimeContext.activeLorebookEntries || [],
        currentChatId: runtimeContext.currentChatId ?? getCurrentChatId(),
        currentCharacterId: runtimeContext.currentCharacterId ?? getCharacterLockKey(stContext),
        activationHistory: window.VectFox_ActivationHistory || {}
    });

    // Filter chunks by their conditions (activation history is tracked after
    // limitInjectedChunks so dropped chunks do not consume cooldowns)
    const conditionFilteredChunks = filterChunksByConditions(chunksWithConditions, context);

    log.verbose(`VectFox: Chunk conditions filtered ${filtered.length} → ${conditionFilteredChunks.length}`);
    return conditionFilteredChunks;
}

/**
 * Tracks chunk activation for frequency/cooldown conditions
 * @param {number} hash Chunk hash
 * @param {number} messageCount Current message count
 */
function trackChunkActivation(hash, messageCount) {
    if (!window.VectFox_ActivationHistory) {
        window.VectFox_ActivationHistory = {};
    }

    const history = window.VectFox_ActivationHistory[hash] || { count: 0, lastActivation: null };
    window.VectFox_ActivationHistory[hash] = {
        count: history.count + 1,
        lastActivation: messageCount
    };
}

/**
 * Synchronizes chat with vector index using simple FIFO queue
 *
 * How it works:
 * 1. Get all messages, get all vectorized hashes from DB
 * 2. Queue = messages not yet in DB (by hash)
 * 3. Process batch: take message, chunk it, insert chunks, remove from queue
 * 4. Repeat until queue empty
 *
 * @param {object} settings VECTFOX settings
 * @param {string|null} [triggerEvent] SillyTavern event that triggered the sync (for logging)
 * @returns {Promise<object>} Progress info
 */
export async function synchronizeChat(settings, triggerEvent = null) {
    log.lifecycle(`[AutoSync] synchronizeChat: invoked (trigger=${triggerEvent || 'unknown'})`);

    const chatId = getCurrentChatId();
    if (!chatId) {
        log.lifecycle('[AutoSync] BAIL: no chatId');
        return { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
    }

    const uuid = getChatUUID();
    if (!uuid) {
        log.lifecycle('[AutoSync] BAIL: no chatUUID');
        return { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
    }

    // Find EventBase collections registered for this chat and check the per-collection auto-sync flag
    const { findEventBaseCollectionIdsForChat } = await import('./eventbase-store.js');
    const { isCollectionAutoSyncEnabled } = await import('./collection-metadata.js');
    const backend = getRegistryBackend(settings?.vector_backend);
    const eventbaseCollections = findEventBaseCollectionIdsForChat(uuid, backend);
    // Metadata is keyed by the registry-key form ("backend:id"), matching the
    // write paths (eventbase-workflow.js, content-vectorization.js, ui-manager.js).
    if (log.enabled('lifecycle')) {
        const flagPerCollection = eventbaseCollections.map(({ registryKey }) => `${registryKey}=${isCollectionAutoSyncEnabled(registryKey)}`);
        log.lifecycle(`[AutoSync] uuid=${uuid}, backend=${backend}, eventbaseCollections=${eventbaseCollections.length}, autoSyncFlags=[${flagPerCollection.join(', ')}]`);
    }
    const autoSyncEnabled = eventbaseCollections.some(({ registryKey }) => isCollectionAutoSyncEnabled(registryKey));

    if (!autoSyncEnabled) {
        log.lifecycle('[AutoSync] BAIL: no collection has autoSync=true');
        return { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
    }

    const context = getContext();
    if (!Array.isArray(context.chat)) {
        log.lifecycle('[AutoSync] BAIL: context.chat is not an array');
        return { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
    }

    const { runEventBaseIngestion } = await import('./eventbase-workflow.js');
    const messages = getIngestibleMessages(context.chat);
    const turns = Math.max(1, Math.min(20, Number(settings.eventbase_autosync_window_turns) || 1));
    log.lifecycle(`[AutoSync] calling runEventBaseIngestion: messages=${messages.length}, turns=${turns} (window=${turns * 2})`);
    let result;
    try {
        result = await runEventBaseIngestion({
            messages,
            chatUUID: uuid,
            settings,
            isAutoSync: true,
            // Suppress the popup when the trigger was the user sending a message —
            // the popup should only appear after the AI's reply, not mid-generation.
            // MESSAGE_RECEIVED (and edits/swipes/deletes) still get the popup.
            suppressAutoSyncPopup: triggerEvent === 'MESSAGE_SENT',
            windowSizeOverride: turns * 2,
            windowOverlapOverride: 0,
        });
    } catch (err) {
        // A retired/unknown model (extraction OR embedding) would otherwise be
        // swallowed by ST's ModuleWorkerWrapper and silently re-fail every message.
        // Warn the user once and pause auto-sync so the loop stops until they fix it.
        const { isInvalidModelConfigError, notifyInvalidModel, pauseAutoSyncForChat } = await import('./model-config-notifier.js');
        if (isInvalidModelConfigError(err)) {
            notifyInvalidModel(err.message);
            await pauseAutoSyncForChat(uuid, backend);
            return { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
        }
        throw err;
    }
    log.lifecycle(`[AutoSync] runEventBaseIngestion result:`, result);

    return {
        remaining: 0,
        messagesProcessed: result.eventsExtracted,
        chunksCreated: result.eventsExtracted,
    };
}

// ============================================================================
// REARRANGE CHAT PIPELINE - Helper Functions
// ============================================================================
// These functions break down the rearrangeChat logic into discrete stages
// for better maintainability and testability.
// ============================================================================

/**
 * Stage 1: Gather all collections that should be queried
 * @param {object} settings VECTFOX settings
 * @returns {string[]} Array of collection IDs to query
 */
function gatherCollectionsToQuery(settings) {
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

const MAX_SEARCH_QUERY_CHARS = 2000;

/**
 * Stage 2: Build the search query from recent messages.
 * Applies user text-cleaning patterns so HTML/thinking/MVU markup never
 * pollutes dense/sparse search, and caps total length to 2000 chars
 * preserving the newest text.
 * @param {object[]} chat Current chat messages
 * @param {object} settings VECTFOX settings
 * @returns {string} Query text
 */
function buildSearchQuery(chat, settings) {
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
 * Stage 3: Query all active collections in parallel and merge results
 * @param {string[]} activeCollections Collections that passed activation filters
 * @param {string} queryText Search query
 * @param {object} settings VECTFOX settings
 * @param {object[]} chat Current chat messages
 * @param {object} debugData Debug tracking object
 * @param {number[]|null} [queryVector] Optional pre-computed dense query vector
 * @returns {Promise<object[]>} Array of chunk objects with scores
 */
async function queryAndMergeCollections(activeCollections, queryText, settings, chat, debugData, queryVector = null) {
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
                const hash = getStringHash(substituteParams(getTextWithoutAttachments(msg)));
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

/**
 * Stage 3.5: Expand summary chunks to their parent chunks (dual-vector system)
 * When a summary chunk matches a query, we want to inject the full parent text instead.
 * The summary's score is preserved since that's what semantically matched.
 *
 * @param {object[]} chunks Chunks from query results
 * @param {string[]} activeCollections Collections that were queried
 * @param {object} settings VECTFOX settings
 * @param {object} debugData Debug tracking object
 * @returns {Promise<object[]>} Chunks with summaries expanded to parents
 */
async function expandSummaryChunks(chunks, activeCollections, settings, debugData) {
    const expandedChunks = [];
    const parentHashesNeeded = new Map(); // parentHash -> { summaryChunk, collectionId }

    // First pass: identify which chunks are summaries and need parent expansion
    for (const chunk of chunks) {
        const meta = chunk.metadata || {};
        const isSummary = meta.isSummaryChunk || meta.isSummary || meta.isSummaryVector;
        const parentHash = meta.parentHash;

        if (isSummary && parentHash) {
            // Track this summary for parent lookup (preserve numeric hash type for strict Set/Map matches)
            const typedParentHash = (typeof parentHash === 'string' && /^-?\d+$/.test(parentHash))
                ? Number(parentHash)
                : parentHash;
            parentHashesNeeded.set(String(parentHash), {
                parentHash: typedParentHash,
                summaryChunk: chunk,
                collectionId: chunk.collectionId
            });

            addTrace(debugData, 'summary_expansion', `Summary chunk found, will expand to parent`, {
                summaryHash: chunk.hash,
                parentHash: typedParentHash,
                summaryScore: chunk.score?.toFixed(3),
                collectionId: chunk.collectionId
            });
        } else {
            // Not a summary, keep as-is
            expandedChunks.push(chunk);
        }
    }

    // If no summaries found, return original chunks
    if (parentHashesNeeded.size === 0) {
        return chunks;
    }

    // Second pass: fetch parent chunks from the vector DB
    // Group by collection for efficiency
    const parentsByCollection = new Map();
    for (const [, info] of parentHashesNeeded) {
        const collectionId = info.collectionId;
        if (!parentsByCollection.has(collectionId)) {
            parentsByCollection.set(collectionId, []);
        }
        parentsByCollection.get(collectionId).push({ parentHash: info.parentHash, summaryChunk: info.summaryChunk });
    }

    // Fetch parents from each collection
    for (const [collectionId, parentInfos] of parentsByCollection) {
        try {
            // Get all chunks from this collection with metadata
            const collectionData = await getSavedHashes(collectionId, settings, true);

            if (collectionData && collectionData.metadata) {
                // Build a lookup map of hash -> chunk data
                const chunkLookup = new Map();
                for (let i = 0; i < collectionData.hashes.length; i++) {
                    const hash = String(collectionData.hashes[i]);
                    chunkLookup.set(hash, { rawHash: collectionData.hashes[i], meta: collectionData.metadata[i] });
                }

                // Find each parent and create expanded chunk
                for (const { parentHash, summaryChunk } of parentInfos) {
                    const entry = chunkLookup.get(String(parentHash));
                    const parentData = entry?.meta;

                    if (parentData) {
                        const resolvedHash = entry.rawHash !== undefined ? entry.rawHash : parentHash;
                        // Found parent - create expanded chunk with parent's text but summary's score
                        const expandedChunk = {
                            ...summaryChunk,
                            hash: resolvedHash, // Use parent's typed hash for deduplication & link matching
                            text: stripKeywordTail(parentData.text) || parentData.mes || '(parent text not found)',
                            metadata: {
                                ...parentData,
                                expandedFromSummary: true,
                                originalSummaryHash: summaryChunk.hash,
                                originalSummaryScore: summaryChunk.score
                            },
                            // Keep summary's score since that's what matched the query
                            score: summaryChunk.score,
                            originalScore: summaryChunk.originalScore,
                            expandedFromSummary: true
                        };

                        expandedChunks.push(expandedChunk);

                        recordChunkFate(debugData, resolvedHash, 'summary_expansion', 'passed',
                            `Expanded from summary #${summaryChunk.hash}`, {
                                summaryHash: summaryChunk.hash,
                                parentTextLength: expandedChunk.text?.length || 0,
                                inheritedScore: summaryChunk.score?.toFixed(3)
                            });

                        addTrace(debugData, 'summary_expansion', `Parent chunk retrieved`, {
                            parentHash: resolvedHash,
                            summaryHash: summaryChunk.hash,
                            parentTextLength: expandedChunk.text?.length || 0
                        });
                    } else {
                        // Parent not found - keep the summary chunk as fallback
                        log.warn(`VectFox: Parent chunk ${parentHash} not found for summary ${summaryChunk.hash}, using summary text`);
                        expandedChunks.push(summaryChunk);

                        recordChunkFate(debugData, summaryChunk.hash, 'summary_expansion', 'passed',
                            `Parent not found, using summary text`, {
                                parentHash: parentHash,
                                fallback: true
                            });
                    }
                }
            } else {
                // Couldn't get collection data - keep summaries as-is
                for (const { summaryChunk } of parentInfos) {
                    expandedChunks.push(summaryChunk);
                }
            }
        } catch (error) {
            log.warn(`VectFox: Failed to expand summaries from ${collectionId}:`, error.message);
            // Keep summaries as-is on error
            for (const { summaryChunk } of parentInfos) {
                expandedChunks.push(summaryChunk);
            }
        }
    }

    addTrace(debugData, 'summary_expansion', 'Summary expansion complete', {
        originalCount: chunks.length,
        summariesExpanded: parentHashesNeeded.size,
        finalCount: expandedChunks.length
    });

    return expandedChunks;
}

/**
 * Stage 4: Apply threshold filter to chunks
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
        // Compare against the cosine similarity (matching EventBase and
        // queryMultipleCollections) so RRF compression never double-drops hits
        // that already cleared the cosine threshold.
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
 * Stage 6: Apply chunk-level conditions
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
 * Stage 6.5: Process chunk links
 * - Processes explicit chunk links (soft boost / hard include)
 * @param {object[]} chunks Chunks to process
 * @param {string[]} activeCollections Active collection IDs (unused, kept for call-site compatibility)
 * @param {object} settings VECTFOX settings
 * @param {object} debugData Debug tracking object
 * @returns {Promise<object[]>} Processed chunks with links applied
 */
async function applyGroupsAndLinksStage(chunks, activeCollections, settings, debugData) {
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
 * injected (mode: 'force' = "target MUST appear"). Targets are grouped by collection
 * (links are within-collection) and pulled from the backend via getSavedHashes(..., true).
 * Forced chunks are marked forceLinked and given a top score so they survive to injection.
 * @param {number[]} missingHashes Force-link target hashes not present in results
 * @param {Map<number,string>} targetCollection parseInt(hash) -> collectionId
 * @param {object} settings VECTFOX settings
 * @returns {Promise<object[]>} Chunk objects ready to inject
 */
async function fetchForceLinkedChunks(missingHashes, targetCollection, settings) {
    // Group missing hashes by their collection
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
            const data = await getSavedHashes(collectionId, settings, true);
            if (!data?.metadata) continue;
            const lookup = new Map();
            for (let i = 0; i < data.hashes.length; i++) {
                lookup.set(String(data.hashes[i]), data.metadata[i]);
            }
            for (const hash of hashes) {
                const meta = lookup.get(String(hash));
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
 * Stage 8.7: Join the parts of split Auto-Reformat entries.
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
 * Stage 9.5: Drop chunks whose text repeats another chunk's, then keep the
 * best `max_injected_chunks` overall. Top K is per collection, so without the
 * cap the injected total grows with every enabled collection.
 * @param {object[]} chunks Chunks about to be injected, best first
 * @param {object} settings VECTFOX settings
 * @param {object} debugData Debug tracking object
 * @returns {object[]}
 */
function limitInjectedChunks(chunks, settings, debugData) {
    const repeats = dropRepeatedChunks(chunks);
    for (const chunk of repeats.dropped) {
        recordChunkFate(debugData, chunk.hash, 'injection', 'dropped', 'Same text as a better-scoring chunk from another collection', { score: chunk.score, collectionId: chunk.collectionId });
    }

    const maxChunks = settings.max_injected_chunks ?? DEFAULT_MAX_INJECTED_CHUNKS;
    const capped = capChunks(repeats.kept, maxChunks);
    for (const chunk of capped.dropped) {
        recordChunkFate(debugData, chunk.hash, 'injection', 'dropped', `Over the overall limit of ${maxChunks} injected chunks`, { score: chunk.score, collectionId: chunk.collectionId });
    }

    // Optional soft token budget cap (~4 chars/token; always keeps at least the top-1 chunk)
    let kept = capped.kept;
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

    if (repeats.dropped.length > 0 || capped.dropped.length > 0 || droppedByBudget > 0) {
        addTrace(debugData, 'injection', 'Overall limit applied', {
            before: chunks.length,
            repeatedText: repeats.dropped.length,
            overLimit: capped.dropped.length,
            overTokenBudget: droppedByBudget,
            limit: maxChunks,
            maxTokens,
            after: kept.length,
        });
        log.verbose(`VectFox: ${repeats.dropped.length} repeated, ${capped.dropped.length} over chunk cap (${maxChunks}), and ${droppedByBudget} over token budget (${maxTokens}) dropped`);
    }
    return kept;
}

/**
 * Stage 7: Deduplicate chunks already in chat context
 * Only checks against recent messages within the context window, not entire chat history.
 * @param {object[]} chunks Chunks to deduplicate
 * @param {object[]} chat Current chat messages
 * @param {object} settings VECTFOX settings (uses deduplication_depth)
 * @param {object} debugData Debug tracking object
 * @returns {{toInject: object[], skipped: object[]}} Chunks to inject and skipped duplicates
 */
export function deduplicateChunks(chunks, chat, settings, debugData) {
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
    log.verbose(`[VECTFOX Dedup] Total chat length: ${chat.length}, checking duplicates in last ${recentMessages.length} messages`);

    // Build set of hashes currently in chat context
    const currentChatHashes = new Set();
    const chatHashMap = new Map(); // For debugging: hash -> message preview

    recentMessages.forEach((msg, idx) => {
        if (msg.mes) {
            const cleanedText = substituteParams(getTextWithoutAttachments(msg));
            const hash = getStringHash(cleanedText);
            currentChatHashes.add(hash);

            // Store sample for debugging (first occurrence only)
            // Calculate absolute index in full chat
            const absoluteIndex = chat.length - recentMessages.length + idx;
            if (!chatHashMap.has(hash)) {
                chatHashMap.set(hash, {
                    index: absoluteIndex,
                    preview: cleanedText.substring(0, 80),
                    isUser: msg.is_user,
                    name: msg.name
                });
            }
        }
    });

    log.verbose(`[VECTFOX Dedup] Built hash set with ${currentChatHashes.size} unique message hashes from recent context`);

    const toInject = [];
    const skipped = [];

    for (const chunk of chunks) {
        const isInChat = currentChatHashes.has(chunk.hash);

        if (isInChat) {
            const matchedMsg = chatHashMap.get(chunk.hash);
            log.trace(`[VECTFOX Dedup] ❌ SKIPPING chunk (hash: ${chunk.hash})`);
            log.trace(`  Chunk text: "${chunk.text?.substring(0, 80)}..."`);
            log.trace(`  Matches chat message #${matchedMsg.index} from ${matchedMsg.name}: "${matchedMsg.preview}..."`);
            log.trace(`  Score: ${chunk.score?.toFixed(4)}, Collection: ${chunk.collectionId}`);

            skipped.push(chunk);
            recordChunkFate(debugData, chunk.hash, 'injection', 'skipped',
                'Already in current chat context - no injection needed',
                { score: chunk.score }
            );
        } else {
            log.trace(`[VECTFOX Dedup] ✅ KEEPING chunk (hash: ${chunk.hash}, score: ${chunk.score?.toFixed(4)})`);
            log.trace(`  Text: "${chunk.text?.substring(0, 80)}..."`);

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

    log.verbose(`[VECTFOX Dedup] FINAL: ${toInject.length} will inject, ${skipped.length} skipped as duplicates`);

    return { toInject, skipped };
}

/**
 * Builds the nested prompt structure with context and XML tags at each level.
 * Groups chunks by collection and applies wrapping in this order:
 * 1. Global wrapper (outermost)
 * 2. Collection wrapper (groups chunks from same collection)
 * 3. Chunk wrapper (innermost, per-chunk)
 *
 * @param {object[]} chunks Chunks to inject
 * @param {object} settings VECTFOX settings
 * @returns {string} Formatted injection text
 */
function buildNestedInjectionText(chunks, settings) {
    // Group chunks by collection
    const byCollection = new Map();
    for (const chunk of chunks) {
        const collId = chunk.collectionId || 'unknown';
        if (!byCollection.has(collId)) {
            byCollection.set(collId, []);
        }
        byCollection.get(collId).push(chunk);
    }

    // Build collection blocks
    const collectionBlocks = [];

    for (const [collectionId, collChunks] of byCollection) {
        // Get collection metadata for context/xmlTag
        const collMeta = getCollectionMeta(collectionId) || {};
        const collContext = collMeta.context ? substituteParams(collMeta.context) : '';
        const collXmlTag = collMeta.xmlTag || '';

        // Build chunk texts with per-chunk wrapping
        const chunkTexts = collChunks.map(chunk => {
            const chunkMeta = getChunkMetadata(chunk.hash) || {};
            const dbMeta = chunk.metadata || {};
            // Backend payload is source of truth; ext_settings is the legacy fallback.
            const rawContext = dbMeta.context || chunkMeta.context;
            const chunkContext = rawContext ? substituteParams(rawContext) : '';
            const chunkXmlTag = dbMeta.xmlTag || chunkMeta.xmlTag || '';
            const text = chunk.text || '(text not available)';

            // Build chunk with optional wrapping
            let chunkBlock = '';

            if (chunkContext) {
                chunkBlock += chunkContext + '\n';
            }

            if (chunkXmlTag) {
                chunkBlock += `<${chunkXmlTag}>\n${text}\n</${chunkXmlTag}>`;
            } else {
                chunkBlock += text;
            }

            return chunkBlock;
        });

        // Join chunks within this collection
        let collectionBlock = chunkTexts.join('\n\n');

        // Apply collection-level wrapping
        if (collContext) {
            collectionBlock = collContext + '\n\n' + collectionBlock;
        }

        if (collXmlTag) {
            collectionBlock = `<${collXmlTag}>\n${collectionBlock}\n</${collXmlTag}>`;
        }

        collectionBlocks.push(collectionBlock);
    }

    // Join all collection blocks
    let fullText = collectionBlocks.join('\n\n');

    // Apply global-level wrapping
    const globalContext = settings.rag_context ? substituteParams(settings.rag_context) : '';
    const globalXmlTag = settings.rag_xml_tag || '';

    if (globalContext) {
        fullText = globalContext + '\n\n' + fullText;
    }

    if (globalXmlTag) {
        fullText = `<${globalXmlTag}>\n${fullText}\n</${globalXmlTag}>`;
    }

    return fullText;
}

/**
 * Resolves the effective injection position for a chunk using cascade:
 * chunk → collection → global
 * @param {object} chunk Chunk with collectionId
 * @param {object} settings VECTFOX settings
 * @returns {{position: number, depth: number}} Resolved position and depth
 */
function resolveChunkInjectionPosition(chunk, settings) {
    const chunkMeta = getChunkMetadata(chunk.hash) || {};
    const dbMeta = chunk.metadata || {};
    const collMeta = getCollectionMeta(chunk.collectionId) || {};

    // Cascade: chunk (backend payload → ext_settings fallback) → collection → global
    const position = dbMeta.position ?? chunkMeta.position ?? collMeta.position ?? settings.position ?? 0;
    const depth = dbMeta.depth ?? chunkMeta.depth ?? collMeta.depth ?? settings.depth ?? 2;

    return { position, depth };
}

/**
 * Stage 8: Format and inject chunks into prompt
 * Supports per-chunk/per-collection injection positions via cascade resolution.
 * Groups chunks by their resolved position+depth and creates separate injections.
 *
 * @param {object[]} chunksToInject Chunks to inject
 * @param {object} settings VECTFOX settings
 * @param {object} debugData Debug tracking object
 * @returns {{verified: boolean, text: string}} Injection result
 */
function injectChunksIntoPrompt(chunksToInject, settings, debugData) {
    const injectionDebug = log.domainEnabled('injection');
    // Control print: Log chunks QUEUED for injection (not yet injected)
    if (injectionDebug) {
        log.domain('injection', `[VECTFOX Injection Control] Preparing to inject ${chunksToInject.length} chunks`);
        log.domain('injection', '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        let emptyTextCount = 0;
        chunksToInject.forEach((chunk, idx) => {
            const textLength = chunk.text?.length || 0;
            const hasValidText = textLength > 0 && chunk.text !== '(text not found)' && chunk.text !== '(text not available)';
            if (!hasValidText) emptyTextCount++;

            log.domain('injection', `  [${idx + 1}/${chunksToInject.length}] CHUNK QUEUED FOR INJECTION ${!hasValidText ? '⚠️ EMPTY/INVALID TEXT' : ''}`);
            log.domain('injection', `      Hash: ${chunk.hash}`);
            log.domain('injection', `      Score: ${chunk.score?.toFixed(4)}`);
            log.domain('injection', `      Collection: ${chunk.collectionId}`);
            log.domain('injection', `      Text length: ${textLength} chars ${!hasValidText ? '⚠️' : '✓'}`);
            log.domain('injection', `      Text preview: "${chunk.text?.substring(0, 120)}${textLength > 120 ? '...' : ''}"`);
            log.domain('injection', '      ─────────────────────────────────────────────────────────────────');
        });
        if (emptyTextCount > 0) {
            log.warn(`[VECTFOX Injection Control] ⚠️ WARNING: ${emptyTextCount}/${chunksToInject.length} chunks have empty or placeholder text!`);
        }
        log.domain('injection', '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    }

    // Group chunks by resolved injection position+depth
    const positionGroups = new Map(); // "position:depth" → chunks[]

    for (const chunk of chunksToInject) {
        const { position, depth } = resolveChunkInjectionPosition(chunk, settings);
        const key = `${position}:${depth}`;

        if (!positionGroups.has(key)) {
            positionGroups.set(key, { position, depth, chunks: [] });
        }
        positionGroups.get(key).chunks.push(chunk);
    }

    // If all chunks go to the same position, use the simple single-injection path
    if (positionGroups.size === 1) {
        const [_, group] = [...positionGroups.entries()][0];
        const insertedText = buildNestedInjectionText(group.chunks, settings);

        if (injectionDebug) {
            log.domain('injection', `[VECTFOX Injection Control] Single position injection: position="${group.position}", depth=${group.depth}, chunks=${group.chunks.length}, textLength=${insertedText.length}`);
            log.domain('injection', `[VECTFOX Injection Control] Injection text preview: "${insertedText.substring(0, 200)}${insertedText.length > 200 ? '...' : ''}"`); 
        }

        setExtensionPrompt(EXTENSION_PROMPT_TAG, insertedText, group.position, group.depth, false);

        // Verify injection
        const verifiedPrompt = extension_prompts[EXTENSION_PROMPT_TAG];
        const injectionVerified = verifiedPrompt && verifiedPrompt.value === insertedText;

        if (injectionDebug) {
            log.domain('injection', `[VECTFOX Injection Control] Injection verification: ${injectionVerified ? '✓ PASSED' : '✗ FAILED'}`);
            log.domain('injection', `[VECTFOX Injection Control] extension_prompts[${EXTENSION_PROMPT_TAG}]:`, {
                exists: !!verifiedPrompt,
                valueLength: verifiedPrompt?.value?.length,
                position: verifiedPrompt?.position,
                depth: verifiedPrompt?.depth,
                valuePreview: verifiedPrompt?.value?.substring(0, 100)
            });
        }

        if (!injectionVerified) {
            log.warn('VectFox: ⚠️ Injection verification failed!', {
                expected: insertedText.substring(0, 100) + '...',
                actual: verifiedPrompt?.value?.substring(0, 100) + '...',
                promptExists: !!verifiedPrompt
            });
        }

        // Record final fate for injected chunks
        group.chunks.forEach(chunk => {
            recordChunkFate(debugData, chunk.hash, 'final', 'injected', null, {
                score: chunk.score,
                collectionId: chunk.collectionId
            });
        });

        return { verified: injectionVerified, text: insertedText };
    }

    // Multiple injection positions - create separate extension prompts for each
    if (injectionDebug) log.domain('injection', `[VECTFOX Injection Control] Multiple position injection: ${positionGroups.size} different positions`);

    // Clear the main tag first (will be unused when multi-position)
    setExtensionPrompt(EXTENSION_PROMPT_TAG, '', settings.position, settings.depth, false);

    let allVerified = true;
    const allTexts = [];
    let groupIndex = 0;

    for (const [key, group] of positionGroups) {
        // Preserve global rag_context / rag_xml_tag wrapper on each position group
        const groupText = buildNestedInjectionText(group.chunks, settings);

        if (injectionDebug) {
            log.domain('injection', `[VECTFOX Injection Control] Position group ${groupIndex + 1}/${positionGroups.size}: key="${key}", chunks=${group.chunks.length}, textLength=${groupText.length}`);
            group.chunks.forEach((chunk, idx) => {
                log.domain('injection', `    [${idx + 1}/${group.chunks.length}] Hash: ${chunk.hash}, Score: ${chunk.score?.toFixed(4)}`);
            });
        }

        // Use unique tag per position group and remember it for clean clearing next turn
        const tag = `${EXTENSION_PROMPT_TAG}_pos${groupIndex}`;
        writtenPositionTags.add(tag);

        setExtensionPrompt(tag, groupText, group.position, group.depth, false);

        // Verify
        const verifiedPrompt = extension_prompts[tag];
        const verified = verifiedPrompt && verifiedPrompt.value === groupText;

        if (injectionDebug) log.domain('injection', `[VECTFOX Injection Control] Position group ${groupIndex + 1} verification: ${verified ? '✓ PASSED' : '✗ FAILED'}`);

        if (!verified) {
            log.warn(`VectFox: ⚠️ Injection verification failed for position ${key}`, {
                tag,
                expected: groupText.substring(0, 100) + '...',
                actual: verifiedPrompt?.value?.substring(0, 100) + '...'
            });
            allVerified = false;
        }

        // Record fates
        group.chunks.forEach(chunk => {
            recordChunkFate(debugData, chunk.hash, 'final', 'injected', null, {
                score: chunk.score,
                collectionId: chunk.collectionId,
                position: group.position,
                depth: group.depth
            });
        });

        allTexts.push(groupText);
        groupIndex++;
    }

    if (injectionDebug) log.domain('injection', `[VECTFOX Injection Control] Injection complete: ${allVerified ? '✓ All verified' : '✗ Some failed'}, ${allTexts.length} groups`);

    return {
        verified: allVerified,
        text: allTexts.join('\n\n---\n\n') // Combine for debug output
    };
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

// ============================================================================
// MAIN ORCHESTRATOR
// ============================================================================

/**
 * Searches for and injects relevant past messages from ALL enabled collections
 * This includes chat collections (if enabled_chats is true) AND any other
 * enabled collections like lorebooks, documents, character files, etc.
 *
 * @param {object[]} chat Current chat messages
 * @param {object} settings VECTFOX settings
 * @param {string} type Generation type
 */
export async function rearrangeChat(chat, settings, type, { dryRun = false, testMessage = null } = {}) {
    log.lifecycle(`🐰 VectFox: rearrangeChat called (type: ${type}, chat length: ${chat?.length || 0}${dryRun ? ', dryRun=true' : ''})`);

    try {
        // === EARLY EXITS ===
        if (!dryRun && type === 'quiet') {
            log.trace('VectFox: Skipping quiet prompt');
            return;
        }

        // Clear extension prompts (main + EventBase + all position-specific tags from previous runs)
        const turnToken = dryRun ? 0 : ++_currentTurnToken;
        if (!dryRun) {
            setExtensionPrompt(EXTENSION_PROMPT_TAG, '', settings.position, settings.depth, false);
            setExtensionPrompt(`${EXTENSION_PROMPT_TAG}_eventbase`, '', settings.position, settings.depth, false);
            const posPrefix = `${EXTENSION_PROMPT_TAG}_pos`;
            const tagsToClear = new Set(writtenPositionTags);
            for (const key of Object.keys(extension_prompts || {})) {
                if (key.startsWith(posPrefix)) tagsToClear.add(key);
            }
            for (const posTag of tagsToClear) {
                setExtensionPrompt(posTag, '', 0, 0, false);
            }
            writtenPositionTags.clear();
        }

        if (!getCurrentChatId() || !Array.isArray(chat)) {
            log.trace('VectFox: No chat selected');
            return dryRun ? { injectionText: null, chunkCount: 0 } : undefined;
        }

        const minChatLength = settings.min_chat_length ?? 0;
        if (!dryRun && minChatLength > 0 && chat.length < minChatLength) {
            log.warn(`⚠️ VectFox: Not enough messages to inject chunks (${chat.length} < ${minChatLength})`);
            log.lifecycle(`   💡 You need at least ${minChatLength} messages before chunk injection starts`);
            return;
        }

        // === STAGE 1: Build search query ONCE for both EventBase and ChunkBase ===
        const queryText = testMessage || buildSearchQuery(chat, settings);
        if (queryText.length === 0) {
            log.trace('VectFox: No text to query');
            return dryRun ? { injectionText: null, chunkCount: 0 } : undefined;
        }

        // === STAGE 2: Gather & filter ChunkBase collections (local/fast) ===
        const collectionsToQuery = gatherCollectionsToQuery(settings);
        const hasCollections = collectionsToQuery.length > 0;
        const canQueryWI = settings.enabled_world_info;

        // Build shared runtime metadata for collection & chunk condition evaluators
        const stContext = getContext();
        const conditionRuntimeContext = {
            generationType: type || 'normal',
            isGroupChat: stContext.groupId != null,
            currentCharacter: stContext.name2 || null,
            activeLorebookEntries: [],
            currentChatId: getCurrentChatId(),
            currentCharacterId: getCharacterLockKey(stContext),
        };

        // When running a Query Tester dry-run with a synthetic testMessage,
        // include it in the message list scanned by collection triggers and
        // chunk conditions so keyword-triggered collections activate accurately.
        const activationChat = (testMessage && String(testMessage).trim())
            ? [...chat, { mes: String(testMessage), is_user: true, name: stContext.name1 || 'User' }]
            : chat;

        let activeCollections = [];
        if (hasCollections) {
            const searchContext = buildSearchContext(activationChat, Math.max(settings.query || 3, 10), [], conditionRuntimeContext);
            activeCollections = await filterActiveCollections(collectionsToQuery, searchContext);
            const preEmptyFilter = activeCollections.length;
            activeCollections = activeCollections.filter(key => !isCollectionEmpty(key));
            if (activeCollections.length < preEmptyFilter) {
                log.verbose(`VectFox: Skipped ${preEmptyFilter - activeCollections.length} empty collection(s) from retrieval`);
            }
        }

        // Embed the shared query vector ONCE per turn so EventBase + N ChunkBase
        // collections all reuse the same vector instead of 6–10 embedding calls.
        const needsRetrieval = !dryRun || activeCollections.length > 0;
        const sharedQueryVector = needsRetrieval
            ? await embedQueryOnce(queryText, settings).catch(() => null)
            : null;

        // Launch Phase A (EventBase) immediately so it overlaps with Phase B (ChunkBase)!
        const eventBasePromise = !dryRun
            ? (async () => {
                const { runEventBaseRetrieval } = await import('./eventbase-workflow.js');
                const eventBaseTimeoutMs = settings.agentic_retrieval_enabled
                    ? RETRIEVAL_TIMEOUT_MS + Math.min(15000, settings.agentic_retrieval_timeout_ms || 12000)
                    : RETRIEVAL_TIMEOUT_MS;
                let eventBaseTimedOut = false;
                try {
                    return await AsyncUtils.timeout(
                        runEventBaseRetrieval({
                            chat,
                            searchText: queryText,
                            queryVector: sharedQueryVector,
                            activeChunkCollections: activeCollections,
                            settings,
                            chatUUID: getChatUUID(),
                            isStale: () => eventBaseTimedOut || turnToken !== _currentTurnToken,
                        }),
                        eventBaseTimeoutMs,
                        'EventBase retrieval timed out',
                    );
                } catch (error) {
                    eventBaseTimedOut = true;
                    log.error('VectFox EventBase: retrieval error (non-fatal, message sends without event memory):', error);
                    return null;
                }
            })()
            : Promise.resolve(null);

        if (!hasCollections && !canQueryWI) {
            await eventBasePromise;
            log.trace('[VECTFOX ChunkBase] No enabled ChunkBase collections and World Info disabled — skipping non-chat chunk injection (this is normal if you only use EventBase).');
            return dryRun ? { injectionText: null, chunkCount: 0, noCollections: true } : undefined;
        }
        if (activeCollections.length === 0 && !canQueryWI) {
            await eventBasePromise;
            log.trace('[VECTFOX ChunkBase] No active Standard/ChunkBase collections and World Info disabled — skipping non-chat chunk injection (this is normal if you only use EventBase).');
            return dryRun ? { injectionText: null, chunkCount: 0, noActive: true } : undefined;
        }
        if (activeCollections.length > 0) {
            log.verbose(`✅ VectFox: ${activeCollections.length} collections passed activation filters:`, activeCollections);
        } else {
            log.verbose('VectFox: No ChunkBase collections active (lorebooks are handled by the Lorebook WI pipeline)');
        }

        // === STAGE 2.5: Extract keywords from query message ===
        const extractionLevel = settings.keyword_extraction_level || 'balanced';
        const queryKeywords = extractChatKeywords(queryText, {
            level: extractionLevel,
            baseWeight: settings.keyword_boost_base_weight || 1.5,
            settings,
        });
        const queryKeywordTexts = queryKeywords.map(kw => kw.text.toLowerCase());
        log.trace(`VectFox: Extracted ${queryKeywords.length} keywords from query:`, queryKeywordTexts);

        // === INITIALIZE DEBUG DATA ===
        const debugData = createDebugData();
        debugData.query = queryText;
        debugData.queryKeywords = queryKeywordTexts;
        debugData.collectionId = activeCollections.length > 0 ? activeCollections.join(', ') : 'world_info_only';
        debugData.collectionsQueried = activeCollections;
        const effectiveTopK = settings.top_k ?? settings.insert;
        debugData.settings = {
            threshold: settings.score_threshold,
            topK: effectiveTopK,
            protect: settings.protect,
            chatLength: chat.length
        };

        addTrace(debugData, 'init', 'Pipeline started', {
            collectionsQueried: activeCollections,
            queryLength: queryText.length,
            threshold: settings.score_threshold,
            topK: effectiveTopK,
            protect: settings.protect
        });

        // === STAGE 4: Query all ChunkBase collections in parallel alongside Phase A ===
        if (activeCollections.length > 0 && settings.retrieval_popup_on_start && !dryRun) {
            toastr.info(`Retrieving context from ${activeCollections.length} collection(s)...`, 'VectFox Retrieval');
        }

        const chunkBasePromise = activeCollections.length > 0
            ? AsyncUtils.timeout(
                queryAndMergeCollections(activeCollections, queryText, settings, chat, debugData, sharedQueryVector),
                RETRIEVAL_TIMEOUT_MS,
                'Chunk retrieval timed out',
            ).catch(error => {
                log.error('VectFox: chunk retrieval error (non-fatal, message sends without chunk memory):', error);
                return [];
            })
            : Promise.resolve([]);

        const [ebResult, chunkBaseResults] = await Promise.all([eventBasePromise, chunkBasePromise]);
        let chunks = Array.isArray(chunkBaseResults) ? chunkBaseResults : [];
        // Merge any cross-pipeline lore chunks retrieved by Agent Mode (Step 5.2)
        if (Array.isArray(ebResult?.extraChunks) && ebResult.extraChunks.length > 0) {
            const seenHashes = new Set(chunks.map(c => `${c.collectionId}:${c.hash}`));
            for (const extra of ebResult.extraChunks) {
                const key = `${extra.collectionId}:${extra.hash}`;
                if (!seenHashes.has(key)) {
                    seenHashes.add(key);
                    chunks.push(extra);
                }
            }
            chunks.sort((a, b) => (b.score || 0) - (a.score || 0));
        }

        if (activeCollections.length > 0 && settings.retrieval_popup_on_result && !dryRun) {
            toastr.success(`Retrieved ${chunks.length} result(s) from backend`, 'VectFox Retrieval');
        }

        log.verbose(`VectFox: Retrieved ${chunks.length} total chunks from ${activeCollections.length} collections`);

        debugData.stages.initial = [...chunks];
        debugData.stats.retrievedFromVector = chunks.length;

        // === STAGE 4.5: Expand summary chunks to parent chunks (dual-vector) ===
        const chunksBeforeExpansion = chunks.length;
        chunks = await expandSummaryChunks(chunks, activeCollections, settings, debugData);
        if (chunks.length !== chunksBeforeExpansion || chunks.some(c => c.expandedFromSummary)) {
            const expandedCount = chunks.filter(c => c.expandedFromSummary).length;
            log.verbose(`VectFox: Expanded ${expandedCount} summary chunks to parent text`);
            debugData.stages.afterSummaryExpansion = [...chunks];
            debugData.stats.summariesExpanded = expandedCount;
        }

        // === STAGE 6: Threshold filter ===
        const threshold = settings.score_threshold || 0;
        chunks = applyThresholdFilter(chunks, threshold, debugData);
        debugData.stages.afterThreshold = [...chunks];

        // === STAGE 6.3: Boost chunks with matching query keywords (after threshold filter) ===
        if (chunks.length > 0) {
            const keywordMatchCount = applyQueryKeywordBoost(chunks, queryKeywordTexts, debugData, queryText);
            if (keywordMatchCount > 0) {
                log.verbose(`VectFox: Boosted ${keywordMatchCount}/${chunks.length} chunks with matching keywords`);
            } else {
                log.verbose(`VectFox: No chunks matched query keywords, all ${chunks.length} chunks keep original scores`);
            }
        }

        // === STAGE 8: Chunk conditions ===
        chunks = await applyConditionsStage(chunks, activationChat, settings, debugData, conditionRuntimeContext);
        debugData.stages.afterConditions = [...chunks];
        debugData.stats.afterConditions = chunks.length;

        // === STAGE 8.5: Chunk Groups and Links ===
        chunks = await applyGroupsAndLinksStage(chunks, activeCollections, settings, debugData);
        debugData.stages.afterGroups = [...chunks];
        debugData.stats.afterGroups = chunks.length;

        // Store for legacy visualizer
        window.VectFox_LastSearch = {
            chunks: chunks,
            query: queryText,
            timestamp: Date.now(),
            settings: { threshold: settings.score_threshold, topK: (settings.top_k ?? settings.insert) }
        };
        log.verbose(`VectFox: Stored ${chunks.length} chunks for visualizer`);

        // === STAGE 8.7: Join the parts of split Auto-Reformat entries ===
        chunks = await joinSplitEntriesStage(chunks, settings, debugData);

        // === STAGE 9: Deduplicate ===
        log.verbose(`[VECTFOX Deduplication] Starting with ${chunks.length} chunks before deduplication`);
        log.verbose(`[VECTFOX Deduplication] Current chat has ${chat.length} messages`);

        const { toInject: notInChat, skipped: skippedDuplicates } = deduplicateChunks(chunks, chat, settings, debugData);

        // === STAGE 9.5: Repeated text and the overall limit ===
        const chunksToInject = limitInjectedChunks(notInChat, settings, debugData);

        // Track cooldown/frequency activation ONLY for chunks that actually survive to injection
        if (!dryRun) {
            for (const chunk of chunksToInject) {
                if (chunk.conditions?.enabled) {
                    trackChunkActivation(chunk.hash, chat.length);
                }
            }
        }

        log.verbose(`[VECTFOX Deduplication] After deduplication: ${chunksToInject.length} to inject, ${skippedDuplicates.length} skipped`);
        if (skippedDuplicates.length > 0) {
            log.verbose(`[VECTFOX Deduplication] Skipped chunks (already in chat):`);
            skippedDuplicates.forEach((chunk, idx) => {
                log.trace(`  [${idx + 1}] Hash: ${chunk.hash}, Score: ${chunk.score?.toFixed(4)}, Text: "${chunk.text?.substring(0, 80)}..."`);
            });
        }

        if (chunksToInject.length === 0) {
            const wasDeduped = skippedDuplicates.length > 0;
            if (wasDeduped) {
                log.lifecycle('ℹ️ VectFox: All retrieved chunks already in context, nothing to inject');
                log.verbose(`   ${skippedDuplicates.length} chunks were skipped (already in current chat)`);
                log.lifecycle('[VectFox] Injection blocked: All retrieved chunks are already present in the current chat context. Adjust temporal decay or query depth if you want older messages.');
            } else {
                log.lifecycle('ℹ️ VectFox: 0 chunks passed retrieval filters, nothing to inject');
            }
            debugData.stages.injected = [];
            debugData.stats.actuallyInjected = 0;
            debugData.stats.skippedDuplicates = skippedDuplicates.length;
            addTrace(debugData, 'injection', 'PIPELINE COMPLETE - NO INJECTION NEEDED', {
                reason: wasDeduped ? 'All chunks already in current context' : 'No chunks passed retrieval filters',
                skippedCount: skippedDuplicates.length
            });
            setLastSearchDebug(debugData);
            return dryRun ? { injectionText: null, chunkCount: 0, allDuplicates: wasDeduped } : undefined;
        }

        log.verbose(`[VECTFOX Deduplication] ✅ ${chunksToInject.length} chunks will proceed to injection`);

        // === STAGE 10: Inject into prompt (or return dry-run result) ===
        if (dryRun) {
            const injectionText = buildNestedInjectionText(chunksToInject, settings);
            debugData.stages.injected = chunksToInject;
            debugData.stats.actuallyInjected = chunksToInject.length;
            debugData.stats.skippedDuplicates = skippedDuplicates.length;
            debugData.injection = {
                verified: true,
                text: injectionText,
                position: settings.position,
                depth: settings.depth,
                promptTag: EXTENSION_PROMPT_TAG,
                charCount: injectionText.length,
                dryRun: true,
            };
            setLastSearchDebug(debugData);
            return { injectionText, chunkCount: chunksToInject.length };
        }

        const injection = injectChunksIntoPrompt(chunksToInject, settings, debugData);

        log.lifecycle(`\n✅ VectFox: Successfully injected ${chunksToInject.length} chunk(s) into prompt`);
        log.verbose(`   Verification: ${injection.verified ? '✓ PASSED' : '✗ FAILED'}`);
        log.verbose(`   Total characters injected: ${injection.text.length}\n`);

        // Finalize debug data
        debugData.stages.injected = chunksToInject;
        debugData.stats.actuallyInjected = chunksToInject.length;
        debugData.stats.skippedDuplicates = skippedDuplicates.length;
        debugData.injection = {
            verified: injection.verified,
            text: injection.text,
            position: settings.position,
            depth: settings.depth,
            promptTag: EXTENSION_PROMPT_TAG,
            charCount: injection.text.length
        };

        addTrace(debugData, 'final', 'PIPELINE COMPLETE - SUCCESS', {
            injectedCount: chunksToInject.length,
            skippedDuplicates: skippedDuplicates.length,
            injectedHashes: chunksToInject.map(c => c.hash),
            totalTokens: injection.text.length,
            position: settings.position,
            depth: settings.depth,
            verified: injection.verified
        });

        setLastSearchDebug(debugData);
        log.lifecycle(`VectFox: ✅ Injected ${chunksToInject.length} chunks (${skippedDuplicates.length} skipped - already in context)`);

    } catch (error) {
        toastr.error(`Generation interceptor aborted: ${error.message}`, 'VectFox');
        log.error('VectFox: Failed to rearrange chat', error);
    }
}

/**
 * Vectorizes entire chat
 * @param {object} settings VECTFOX settings
 * @param {AbortSignal|null} [abortSignal]
 */
export async function vectorizeAll(settings, abortSignal = null, {
    startFromMessage = 1,
    parallelWindows = 1,
    progressPlan = null,
    skipTipFallback = false,
    respectCoverageMarker = false,
} = {}) {
    try {
        const chatId = getCurrentChatId();
        if (!chatId) {
            toastr.info('No chat selected', 'Vectorization aborted');
            return;
        }

        // Pre-flight check: verify backend is available before starting
        const backendName = settings.vector_backend || 'standard';
        const backendAvailable = await isBackendAvailable(backendName, settings);
        if (!backendAvailable) {
            toastr.error(
                `Backend "${backendName}" is not available. Check your settings or start the backend service.`,
                'Vectorization aborted'
            );
            log.error(`VectFox: Backend ${backendName} failed health check before vectorization`);
            return;
        }

        if (abortSignal?.aborted) {
            return;
        }
        if (is_send_press) {
            toastr.info('Message generation is in progress.', 'Vectorization aborted');
            throw new Error('Message generation in progress');
        }

        const context = getContext();
        if (!Array.isArray(context.chat)) return;

        const allMessages = getIngestibleMessages(context.chat);
        const indexOffset = startFromMessage > 1 ? Math.min(startFromMessage - 1, allMessages.length) : 0;
        const messages = allMessages.slice(indexOffset);

        const { runEventBaseIngestion } = await import('./eventbase-workflow.js');
        const result = await runEventBaseIngestion({
            messages,
            chatUUID: getChatUUID(),
            settings,
            abortSignal,
            isAutoSync: false,
            parallelWindows,
            progressPlan,
            skipTipFallback,
            respectCoverageMarker,
            indexOffset,
        });

        if (chatId !== getCurrentChatId()) {
            progressTracker.complete(false, 'Chat changed during vectorization');
            throw new Error('Chat changed');
        }

        if (abortSignal?.aborted) {
            progressTracker.complete(false, `Stopped — saved ${result.eventsExtracted} events from ${result.windowsProcessed} windows so far`);
            return;
        }

        progressTracker.complete(true, `EventBase: extracted ${result.eventsExtracted} events from ${result.windowsProcessed} windows`);
        toastr.success(`EventBase: extracted ${result.eventsExtracted} events across ${result.windowsProcessed} windows`, 'VectFox');
        log.lifecycle(`VectFox: ✅ Vectorization complete — ${result.eventsExtracted} events, ${result.windowsProcessed} windows processed, ${result.windowsSkipped} skipped`);
    } catch (error) {
        log.error('VectFox: Failed to vectorize all', error);
        progressTracker.addError(error.message);
        progressTracker.complete(false, 'Vectorization failed');
        const { isInvalidModelConfigError, notifyInvalidModel } = await import('./model-config-notifier.js');
        if (isInvalidModelConfigError(error)) {
            notifyInvalidModel(error.message);
        } else {
            toastr.error(`Vectorization failed: ${error.message}`, 'VectFox');
        }
    }
}

