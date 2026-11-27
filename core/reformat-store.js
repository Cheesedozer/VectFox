/**
 * ============================================================================
 * AUTO-REFORMAT STORE (IndexedDB-backed + Sync Mirror + Checkpoints)
 * ============================================================================
 * The "freeze" and checkpoint persistence layer for Auto-Reformat:
 *   - Accepted drafts (`caches`) live in IndexedDB (`vectfox_reformat_db`)
 *     instead of `extension_settings.vectfox.reformat_cache` (`settings.json`),
 *     eliminating multi-MB settings.json bloat and server sync timeouts.
 *   - Per-batch progress checkpoints (`checkpoints`) also persist to IndexedDB
 *     after every batch so large 300-page wikis can be paused, reloaded, and
 *     resumed from the exact batch index without losing work.
 *   - An in-memory mirror keeps all existing synchronous read/write callers
 *     (`getReformatCache`, `saveReformatCache`, `recordReformatVectorization`,
 *     invalidation hooks) working without breaking API compatibility.
 *   - On first init, any legacy entries in `extension_settings.vectfox.reformat_cache`
 *     are transparently migrated into IndexedDB and cleared from settings.json.
 * ============================================================================
 */

import { extension_settings } from '../../../../extensions.js';
import { saveSettingsDebounced } from '../../../../../script.js';
import { getBackendFromCollectionId, normalizeBackendForId } from './collection-ids.js';
import {
    isReformatIdbAvailable,
    idbGetAllCaches,
    idbPutCache,
    idbDeleteCache,
    idbGetAllCheckpoints,
    idbGetCheckpoint,
    idbPutCheckpoint,
    idbDeleteCheckpoint,
    _resetReformatIdbForTests,
} from './reformat-idb.js';
import { log } from './log.js';

/**
 * @typedef {object} ReformatCacheEntry
 * @property {object[]} chunks - Accepted, validated reformatted chunks
 * @property {string} originalText - Raw pre-reformat source text (retained for audit/revert)
 * @property {string} contentType - 'document' | 'url' | 'wiki' | 'youtube'
 * @property {string} sourceName
 * @property {number} acceptedAt - Date.now() at accept time
 * @property {string} providerModel - e.g. "openrouter:anthropic/claude-haiku-4.5"
 * @property {number} schemaVersion
 * @property {string} runId - `${sourceHash}_${acceptedAt}`
 * @property {string} selectionDescriptor - For Wiki Library basket sources
 * @property {string[]} vectorizedInto - Bare collection IDs this result has been vectorized into
 */

/** @type {Map<string, ReformatCacheEntry>} */
const _cacheMap = new Map();
/** @type {Map<string, object>} */
const _checkpointMap = new Map();
let _initPromise = null;
let _initialized = false;

/**
 * Loads persisted Auto-Reformat caches and checkpoints from IndexedDB into
 * the in-memory mirror, and performs one-time lazy migration of any legacy
 * `extension_settings.vectfox.reformat_cache` entries out of `settings.json`.
 * Safe to call repeatedly (idempotent).
 *
 * @returns {Promise<{migrated: number, loadedCaches: number, loadedCheckpoints: number}>}
 */
export async function initReformatStore() {
    if (_initPromise) return _initPromise;
    _initPromise = (async () => {
        let loadedCaches = 0;
        let loadedCheckpoints = 0;
        let migrated = 0;

        if (isReformatIdbAvailable()) {
            const [rows, cps] = await Promise.all([
                idbGetAllCaches(),
                idbGetAllCheckpoints(),
            ]);
            for (const row of rows) {
                if (row?.sourceHash && !_cacheMap.has(String(row.sourceHash))) {
                    const { sourceHash, ...rest } = row;
                    _cacheMap.set(String(sourceHash), rest);
                    loadedCaches++;
                }
            }
            for (const cp of cps) {
                if (cp?.sourceHash && !_checkpointMap.has(String(cp.sourceHash))) {
                    _checkpointMap.set(String(cp.sourceHash), cp);
                    loadedCheckpoints++;
                }
            }
        }

        // One-time migration out of extension_settings.vectfox.reformat_cache
        const legacy = extension_settings?.vectfox?.reformat_cache;
        if (legacy && typeof legacy === 'object') {
            const legacyEntries = Object.entries(legacy);
            if (legacyEntries.length > 0) {
                for (const [sourceHash, entry] of legacyEntries) {
                    if (!sourceHash || !entry) continue;
                    const key = String(sourceHash);
                    if (!_cacheMap.has(key)) {
                        _cacheMap.set(key, entry);
                    }
                    if (isReformatIdbAvailable()) {
                        await idbPutCache(key, _cacheMap.get(key));
                    }
                    migrated++;
                }
                extension_settings.vectfox.reformat_cache = {};
                try { saveSettingsDebounced(); } catch (_) {}
                log.lifecycle(`VectFox: Migrated ${migrated} Auto-Reformat cache entry/entries from settings.json into IndexedDB`);
            }
        }

        _initialized = true;
        return { migrated, loadedCaches, loadedCheckpoints };
    })();
    return _initPromise;
}

/**
 * Fallback sync hydration for callers that read before initReformatStore()
 * finishes (e.g., if legacy entries sit in extension_settings before async IDB boot).
 */
function _syncLegacyFallback(sourceHash) {
    const legacy = extension_settings?.vectfox?.reformat_cache;
    if (!legacy || typeof legacy !== 'object') return null;
    if (sourceHash) {
        const key = String(sourceHash);
        if (legacy[key] && !_cacheMap.has(key)) {
            _cacheMap.set(key, legacy[key]);
        }
        return _cacheMap.get(key) || null;
    }
    for (const [k, v] of Object.entries(legacy)) {
        if (k && v && !_cacheMap.has(String(k))) {
            _cacheMap.set(String(k), v);
        }
    }
    return null;
}

/**
 * @param {string} sourceHash
 * @returns {ReformatCacheEntry|null}
 */
export function getReformatCache(sourceHash) {
    if (!sourceHash) return null;
    const key = String(sourceHash);
    if (_cacheMap.has(key)) return _cacheMap.get(key);
    return _syncLegacyFallback(key);
}

/**
 * Async variant that ensures IndexedDB has been hydrated before reading.
 * @param {string} sourceHash
 * @returns {Promise<ReformatCacheEntry|null>}
 */
export async function getReformatCacheAsync(sourceHash) {
    if (!sourceHash) return null;
    if (!_initialized) await initReformatStore();
    return getReformatCache(sourceHash);
}

/**
 * Stores an accepted Auto-Reformat result in memory and IndexedDB.
 * Does NOT write large payloads into extension_settings.vectfox.reformat_cache.
 *
 * @param {string} sourceHash
 * @param {Omit<ReformatCacheEntry, 'runId' | 'acceptedAt'> & {acceptedAt?: number}} data
 * @returns {ReformatCacheEntry|null}
 */
export function saveReformatCache(sourceHash, data) {
    if (!sourceHash) {
        log.warn('VectFox: saveReformatCache called with null/undefined sourceHash');
        return null;
    }
    const key = String(sourceHash);
    const acceptedAt = data.acceptedAt || Date.now();
    const entry = {
        chunks: data.chunks || [],
        originalText: data.originalText || '',
        contentType: data.contentType || '',
        sourceName: data.sourceName || '',
        acceptedAt,
        providerModel: data.providerModel || '',
        schemaVersion: data.schemaVersion || 1,
        runId: `${key}_${acceptedAt}`,
        selectionDescriptor: data.selectionDescriptor || '',
        vectorizedInto: [],
    };

    _cacheMap.set(key, entry);
    // Persist asynchronously to IndexedDB (never bloat settings.json)
    void idbPutCache(key, entry);
    // Clean any stale legacy copy if present
    if (extension_settings?.vectfox?.reformat_cache?.[key]) {
        delete extension_settings.vectfox.reformat_cache[key];
        try { saveSettingsDebounced(); } catch (_) {}
    }

    log.lifecycle(`VectFox: Saved Auto-Reformat cache for source ${key} (${entry.chunks.length} chunks, runId=${entry.runId})`);
    return entry;
}

/**
 * Records that a cached Auto-Reformat result was vectorized into a collection,
 * so delete-time invalidation can map that collection back to this entry.
 *
 * @param {string} sourceHash
 * @param {string} collectionId - Bare collection ID (no registry-key prefix)
 */
export function recordReformatVectorization(sourceHash, collectionId) {
    if (!sourceHash || !collectionId) return;
    const key = String(sourceHash);
    const entry = getReformatCache(key);
    if (!entry) {
        log.warn(`VectFox: recordReformatVectorization: no cache entry for source ${key}`);
        return;
    }
    if (!Array.isArray(entry.vectorizedInto)) entry.vectorizedInto = [];
    if (!entry.vectorizedInto.includes(collectionId)) {
        entry.vectorizedInto.push(collectionId);
        void idbPutCache(key, entry);
        log.lifecycle(`VectFox: Linked Auto-Reformat cache ${key} → collection ${collectionId}`);
    }
}

/**
 * Delete-time invalidation: unlinks the given collections from every cache
 * entry, and deletes an entry once its last linked collection is gone.
 *
 * @param {string[]} collectionIds - Bare collection IDs that were deleted
 * @returns {{invalidated: number, unlinked: number}}
 */
export function invalidateReformatCacheForCollections(collectionIds) {
    const result = { invalidated: 0, unlinked: 0 };
    if (!Array.isArray(collectionIds) || collectionIds.length === 0) {
        return result;
    }
    _syncLegacyFallback(null);
    const deleted = new Set(collectionIds.filter(Boolean));
    if (deleted.size === 0) return result;

    for (const [sourceHash, entry] of [..._cacheMap.entries()]) {
        if (!Array.isArray(entry.vectorizedInto) || entry.vectorizedInto.length === 0) continue;
        const remaining = entry.vectorizedInto.filter((id) => !deleted.has(id));
        if (remaining.length === entry.vectorizedInto.length) continue;
        if (remaining.length === 0) {
            _cacheMap.delete(sourceHash);
            void idbDeleteCache(sourceHash);
            if (extension_settings?.vectfox?.reformat_cache?.[sourceHash]) {
                delete extension_settings.vectfox.reformat_cache[sourceHash];
            }
            result.invalidated++;
            log.lifecycle(`VectFox: Invalidated Auto-Reformat cache ${sourceHash} — last vectorized collection deleted`);
        } else {
            entry.vectorizedInto = remaining;
            void idbPutCache(sourceHash, entry);
            result.unlinked++;
            log.lifecycle(`VectFox: Unlinked deleted collection(s) from Auto-Reformat cache ${sourceHash} (${remaining.length} remaining)`);
        }
    }
    return result;
}

/**
 * Purge-all invalidation: deletes every cache entry that was vectorized into
 * the given backend.
 *
 * @param {string} backend - settings.vector_backend value ('standard'|'vectra'|'qdrant')
 * @returns {number} Number of entries invalidated
 */
export function invalidateAllVectorizedReformatCaches(backend) {
    _syncLegacyFallback(null);
    const purgedBackend = normalizeBackendForId(backend) || 'standard';
    let invalidated = 0;

    for (const [sourceHash, entry] of [..._cacheMap.entries()]) {
        if (!Array.isArray(entry.vectorizedInto) || entry.vectorizedInto.length === 0) continue;
        const remaining = entry.vectorizedInto.filter((id) => {
            const idBackend = getBackendFromCollectionId(id);
            return idBackend !== null && idBackend !== purgedBackend;
        });
        if (remaining.length === 0) {
            _cacheMap.delete(sourceHash);
            void idbDeleteCache(sourceHash);
            if (extension_settings?.vectfox?.reformat_cache?.[sourceHash]) {
                delete extension_settings.vectfox.reformat_cache[sourceHash];
            }
            invalidated++;
            log.lifecycle(`VectFox: Invalidated Auto-Reformat cache ${sourceHash} — backend '${purgedBackend}' purged`);
        } else if (remaining.length !== entry.vectorizedInto.length) {
            entry.vectorizedInto = remaining;
            void idbPutCache(sourceHash, entry);
        }
    }
    return invalidated;
}

/**
 * @param {string} sourceHash
 */
export function deleteReformatCache(sourceHash) {
    if (!sourceHash) return;
    const key = String(sourceHash);
    if (_cacheMap.has(key)) {
        _cacheMap.delete(key);
        void idbDeleteCache(key);
        log.lifecycle(`VectFox: Deleted Auto-Reformat cache for source ${key}`);
    }
    if (extension_settings?.vectfox?.reformat_cache?.[key]) {
        delete extension_settings.vectfox.reformat_cache[key];
        try { saveSettingsDebounced(); } catch (_) {}
    }
}

/**
 * Lists all cached entries with their storage footprint, for the Database
 * Browser's "Clear Auto-Reformat originals" maintenance action.
 * @returns {Array<{sourceHash: string, sourceName: string, contentType: string, acceptedAt: number, originalTextBytes: number, chunkCount: number}>}
 */
export function listReformatCacheEntries() {
    _syncLegacyFallback(null);
    return [..._cacheMap.entries()].map(([sourceHash, entry]) => ({
        sourceHash,
        sourceName: entry.sourceName,
        contentType: entry.contentType,
        acceptedAt: entry.acceptedAt,
        originalTextBytes: entry.originalText ? entry.originalText.length : 0,
        chunkCount: Array.isArray(entry.chunks) ? entry.chunks.length : 0,
    }));
}

/**
 * Clears the retained `originalText` for every cached entry (keeps the
 * accepted chunks/runId intact).
 * @returns {number} Number of entries cleared
 */
export function clearAllReformatOriginals() {
    _syncLegacyFallback(null);
    let cleared = 0;
    for (const [sourceHash, entry] of _cacheMap.entries()) {
        if (entry.originalText) {
            entry.originalText = '';
            void idbPutCache(sourceHash, entry);
            cleared++;
        }
    }
    if (cleared > 0) {
        log.lifecycle(`VectFox: Cleared originalText from ${cleared} Auto-Reformat cache entry/entries`);
    }
    return cleared;
}

// ============================================================================
// PER-BATCH CHECKPOINTS (Resume / Retry Failed Batches)
// ============================================================================

/**
 * Saves an in-progress Auto-Reformat checkpoint after each batch.
 * @param {string} sourceHash
 * @param {object} checkpoint
 * @returns {Promise<object|null>}
 */
export async function saveReformatCheckpoint(sourceHash, checkpoint) {
    if (!sourceHash || !checkpoint) return null;
    const key = String(sourceHash);
    const record = {
        sourceHash: key,
        sourceName: checkpoint.sourceName || '',
        contentType: checkpoint.contentType || '',
        totalBatches: Number(checkpoint.totalBatches) || 0,
        nextBatchIndex: Number(checkpoint.nextBatchIndex) || 0,
        ledger: Array.isArray(checkpoint.ledger) ? checkpoint.ledger : [],
        failedBatchIndices: Array.isArray(checkpoint.failedBatchIndices) ? checkpoint.failedBatchIndices : [],
        warnings: Array.isArray(checkpoint.warnings) ? checkpoint.warnings : [],
        updatedAt: checkpoint.updatedAt || Date.now(),
    };
    _checkpointMap.set(key, record);
    await idbPutCheckpoint(key, record);
    return record;
}

/**
 * Synchronous checkpoint lookup from the in-memory mirror.
 * @param {string} sourceHash
 * @returns {object|null}
 */
export function getReformatCheckpoint(sourceHash) {
    if (!sourceHash) return null;
    return _checkpointMap.get(String(sourceHash)) || null;
}

/**
 * Async checkpoint lookup (reads IndexedDB directly if not yet hydrated).
 * @param {string} sourceHash
 * @returns {Promise<object|null>}
 */
export async function getReformatCheckpointAsync(sourceHash) {
    if (!sourceHash) return null;
    const key = String(sourceHash);
    if (_checkpointMap.has(key)) return _checkpointMap.get(key);
    const fromIdb = await idbGetCheckpoint(key);
    if (fromIdb) _checkpointMap.set(key, fromIdb);
    return fromIdb || null;
}

/**
 * Clears a saved checkpoint once a run completes cleanly or the user starts fresh.
 * @param {string} sourceHash
 * @returns {Promise<void>}
 */
export async function clearReformatCheckpoint(sourceHash) {
    if (!sourceHash) return;
    const key = String(sourceHash);
    _checkpointMap.delete(key);
    await idbDeleteCheckpoint(key);
}

/**
 * Test-only reset helper.
 */
export async function _resetReformatStoreForTests() {
    _cacheMap.clear();
    _checkpointMap.clear();
    _initPromise = null;
    _initialized = false;
    await _resetReformatIdbForTests();
}
