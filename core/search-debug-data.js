/**
 * What happened during the last retrievals: filled in by the retrieval
 * pipelines, shown by ui/search-debug.js.
 */

// ============================================================================
// STATE
// ============================================================================

let lastDebugData = null;
const queryHistory = []; // Store last N queries
const MAX_QUERY_HISTORY = 13;

// ============================================================================
// DATA STRUCTURE
// ============================================================================

/**
 * Structure for debug data - populated during RAG pipeline
 * @typedef {Object} SearchDebugData
 * @property {string} query - The query text used
 * @property {number} timestamp - When the search was performed
 * @property {string} collectionId - Collection that was searched
 * @property {Object} settings - Settings used for the search
 * @property {Object} stages - Data from each pipeline stage
 * @property {Array} stages.initial - Chunks from initial vector query
 * @property {Array} stages.afterConditions - Chunks after condition filtering
 * @property {Array} stages.injected - Chunks that were actually injected
 * @property {Object} stats - Summary statistics
 */

/**
 * Creates empty debug data structure with full tracing support
 * @returns {SearchDebugData}
 */
export function createDebugData() {
    return {
        query: '',
        timestamp: Date.now(),
        collectionId: null,
        // Which pipeline produced this entry — 'chunkbase' (chat-vectorization.js:
        // ChunkBase documents/lorebooks/URLs + EventBase) or 'lorebook-wi'
        // (world-info-integration.js: semantic Lorebook World Info). Both write
        // into this same shared history; callers that want to distinguish them
        // read this field rather than guessing from shape.
        source: 'chunkbase',
        settings: {},
        stages: {
            initial: [],
            afterThreshold: [],
            afterConditions: [],
            injected: []
        },
        // Detailed trace log - every operation recorded
        trace: [],
        // Per-chunk tracking - what happened to each chunk
        chunkFates: {},
        stats: {
            totalInCollection: 0,
            retrievedFromVector: 0,
            passedThreshold: 0,
            afterConditions: 0,
            actuallyInjected: 0,
            skippedDuplicates: 0,
            tokensBudget: 0,
            tokensUsed: 0
        }
    };
}

/**
 * Adds a trace entry to debug data
 * @param {SearchDebugData} debugData
 * @param {string} stage - Pipeline stage name
 * @param {string} action - What happened
 * @param {Object} details - Additional details
 */
export function addTrace(debugData, stage, action, details = {}) {
    if (!debugData.trace) debugData.trace = [];
    debugData.trace.push({
        time: Date.now(),
        stage,
        action,
        ...details
    });
}

/**
 * Records the fate of a specific chunk
 * @param {SearchDebugData} debugData
 * @param {string} hash - Chunk hash
 * @param {string} stage - Where it was dropped/passed
 * @param {string} fate - 'passed' | 'dropped'
 * @param {string} reason - Why it was dropped (if dropped)
 * @param {Object} data - Additional data (scores, etc)
 */
export function recordChunkFate(debugData, hash, stage, fate, reason = null, data = {}) {
    if (!debugData.chunkFates) debugData.chunkFates = {};
    if (!debugData.chunkFates[hash]) {
        debugData.chunkFates[hash] = {
            hash,
            stages: [],
            finalFate: null,
            finalReason: null
        };
    }

    debugData.chunkFates[hash].stages.push({
        stage,
        fate,
        reason,
        ...data
    });

    // Update final fate if dropped
    if (fate === 'dropped') {
        debugData.chunkFates[hash].finalFate = 'dropped';
        debugData.chunkFates[hash].finalReason = reason;
        debugData.chunkFates[hash].droppedAt = stage;
    } else if (fate === 'injected') {
        debugData.chunkFates[hash].finalFate = 'injected';
    }
}

/**
 * Stores debug data for the last search
 * @param {SearchDebugData} data
 */
export function setLastSearchDebug(data) {
    lastDebugData = data;

    // Add to history (most recent first)
    queryHistory.unshift(data);

    // Keep only last N queries
    if (queryHistory.length > MAX_QUERY_HISTORY) {
        queryHistory.pop();
    }

    console.log('VectFox Debug: Stored search debug data', {
        query: data.query?.substring(0, 50) + '...',
        stages: {
            initial: data.stages.initial.length,
            afterConditions: data.stages.afterConditions.length,
            injected: data.stages.injected.length
        },
        historyCount: queryHistory.length
    });
}

/**
 * Gets the query history
 * @returns {Array<SearchDebugData>}
 */
export function getQueryHistory() {
    return queryHistory;
}

/**
 * Gets the last search debug data
 * @returns {SearchDebugData|null}
 */
export function getLastSearchDebug() {
    return lastDebugData;
}
