/**
 * ============================================================================
 * VECTFOX COLLECTION LOADER
 * ============================================================================
 * Data access layer for managing vector collections and chunks
 *
 * @author Kritblade
 * ============================================================================
 */

import { extension_settings } from '../../../../extensions.js';
import { getContext } from '../../../../extensions.js';
import { characters, getRequestHeaders, saveSettingsDebounced } from '../../../../../script.js';
import { getSavedHashes } from './core-vector-api.js';
import {
    isCollectionEnabled,
    deleteCollectionMeta,
    ensureCollectionMeta,
    getCollectionMeta,
    setCollectionMeta,
} from './collection-metadata.js';
import { purgeVectorIndex } from './core-vector-api.js';
import { getBackend, resetBackendHealth } from '../backends/backend-manager.js';
import { getCollectionRegistry, registerCollection, unregisterCollection } from './collection-registry.js';
import { checkPluginAvailable, isPluginAbsent, isPluginDetected, resetPluginAvailability } from './plugin-status.js';
import { log } from './log.js';
// Import from collection-ids.js - single source of truth for collection ID operations
import {
    getChatUUID,
    parseCollectionId,
    buildChatSearchPatterns,
    matchesPatterns,
    parseRegistryKey,
    COLLECTION_PREFIXES,
    buildRegistryKey,
} from './collection-ids.js';

/**
 * Detect collection IDs that VECTFOX should NOT register or query.
 * Two categories:
 *   1. Prefix-stacked corruption — IDs that start with a known backend name without
 *      a colon separator (e.g. "vectraopenrouterfile_xxx"). These come from a prior
 *      bug where the registry key was used as the on-disk collection name. The
 *      filesystem stripped colons, leaving folders that get re-discovered each load.
 *   2. ST-native file attachments — IDs starting with "file_<digits>". Created by
 *      SillyTavern's built-in Vector Storage extension when files are attached to
 *      chat. VECTFOX can't usefully retrieve from them (different embedding model
 *      and lifecycle) and they pollute the query path.
 *
 * @param {string} collectionId - Plain collection ID (no backend:source: prefix)
 * @returns {string|null} Reason string when filtered, null when ID is OK
 */
function getCollectionFilterReason(collectionId) {
    if (!collectionId || typeof collectionId !== 'string') return null;

    // (1) Internal VECTFOX system collections (health checks, test indexes).
    if (collectionId.startsWith('__vectfox_')) {
        return 'internal-system';
    }

    // (2) Stacked-prefix corruption. Real collection IDs never start with a backend
    // name; backend is only used in the registry key with colon separators.
    if (/^(vectra|qdrant|standard)(?![:_])/i.test(collectionId)) {
        return 'corrupted-prefix-stacked';
    }

    // (3) ST-native file attachments — `file_` followed by digits.
    if (/^file_\d+$/.test(collectionId)) {
        return 'st-native-file';
    }

    return null;
}

/**
 * COMPLETE collection deletion - removes from ALL THREE stores:
 * 1. Vector backend (actual embeddings)
 * 2. Registry (collection tracking)
 * 3. Metadata (display names, settings, chunk info)
 *
 * This is the ONE function that should be called to fully delete a collection.
 * All other delete functions are partial and will leave ghosts.
 *
 * @param {string} collectionId - Collection ID to delete
 * @param {object} settings - VECTFOX settings (for backend routing)
 * @param {string} [registryKey] - Optional registry key (source:id format) if different from collectionId
 * @returns {Promise<{success: boolean, errors: string[], vectorsDeleted: boolean, registryDeleted: boolean, metadataDeleted: boolean}>}
 */
export async function deleteCollection(collectionId, settings, registryKey = null) {
    const errors = [];
    let vectorsDeleted = false;
    let registryDeleted = false;
    let metadataDeleted = false;

    log.verbose(`VectFox: Deleting collection ${collectionId} (registry key: ${registryKey || collectionId})`);

    // Step 1: Delete vectors from backend (most important - actual data)
    try {
        await purgeVectorIndex(collectionId, settings);
        vectorsDeleted = true;
        log.verbose(`VectFox: ✓ Deleted vectors for ${collectionId}`);
    } catch (error) {
        errors.push(`Vectors: ${error.message}`);
        log.warn(`VectFox: ✗ Failed to delete vectors for ${collectionId}:`, error.message);
        // Continue anyway - registry/metadata cleanup is still valuable
    }

    // Step 2: Unregister from registry (try both formats)
    try {
        const keyToUnregister = registryKey || collectionId;
        unregisterCollection(keyToUnregister);

        // Also try the other format if they differ
        if (registryKey && registryKey !== collectionId) {
            unregisterCollection(collectionId);
        }

        registryDeleted = true;
        log.verbose(`VectFox: ✓ Unregistered ${collectionId}`);
    } catch (error) {
        errors.push(`Registry: ${error.message}`);
        log.warn(`VectFox: ✗ Failed to unregister ${collectionId}:`, error.message);
    }

    // Step 3: Delete metadata (try both registryKey and bare collectionId)
    try {
        const metaKey = registryKey || collectionId;
        deleteCollectionMeta(metaKey);
        if (registryKey && registryKey !== collectionId) {
            deleteCollectionMeta(collectionId);
        }
        metadataDeleted = true;
        log.verbose(`VectFox: ✓ Deleted metadata for ${collectionId}`);
    } catch (error) {
        errors.push(`Metadata: ${error.message}`);
        log.warn(`VectFox: ✗ Failed to delete metadata for ${collectionId}:`, error.message);
    }

    // Step 4: Clear EventBase window fingerprint cache if this is an EventBase collection.
    // The UUID is always the last underscore-separated segment of the collection ID.
    if (collectionId.startsWith(COLLECTION_PREFIXES.VECTFOX_EVENTBASE)) {
        try {
            const { clearExtractionCachesForChat } = await import('./eventbase-store.js');
            const chatUUID = collectionId.split('_').pop();
            // Drop both window + tip caches together. Leaving the tip stale makes the
            // next re-vectorize fast-forward past every window (tip says "already at
            // message N") and extract 0 events.
            if (chatUUID) clearExtractionCachesForChat(chatUUID);
        } catch {
            // Best-effort — don't fail the whole delete if this breaks.
        }
    }

    // Step 5: Invalidate any Auto-Reformat freeze whose last vectorized copy
    // lived in this collection — otherwise the next Auto-Reformat of the same
    // source "instantly completes" by reusing chunks whose vectors are gone.
    if (vectorsDeleted || registryDeleted) {
        try {
            const { invalidateReformatCacheForCollections } = await import('./reformat-store.js');
            invalidateReformatCacheForCollections([collectionId]);
        } catch {
            // Best-effort — don't fail the whole delete if this breaks.
        }
    }

    const success = vectorsDeleted && registryDeleted && metadataDeleted;

    if (success) {
        log.verbose(`VectFox: ✓ Fully deleted collection ${collectionId}`);
    } else {
        // VEC-28: Warn about partial deletion to prevent zombie collections
        const warningMsg = `VectFox: ⚠️ PARTIAL DELETION of ${collectionId} - may create zombie collection. Errors: ${errors.join(', ')}`;
        log.error(warningMsg);
        // Only treat as critical failure if ALL steps failed
        if (!vectorsDeleted && !registryDeleted && !metadataDeleted) {
            throw new Error(`Complete deletion failure for ${collectionId}: ${errors.join(', ')}`);
        }
    }

    return {
        success,
        errors,
        vectorsDeleted,
        registryDeleted,
        metadataDeleted,
    };
}

/**
 * Cleans up registry by removing null entries and duplicates
 */
function cleanupCollectionRegistry() {
    const registry = getCollectionRegistry();
    const cleaned = [...new Set(registry.filter(id => id != null && id !== ''))];
    extension_settings.vectfox.vectfox_collection_registry = cleaned;
    const removed = registry.length - cleaned.length;
    if (removed > 0) {
        log.lifecycle(`VectFox: Cleaned registry - removed ${removed} invalid/duplicate entries`);
        saveSettingsDebounced(); // Persist to disk!
    }
    return removed;
}

/**
 * Cleans up test collections from registry (visualizer/production tests)
 * Call this to remove ghost test entries that weren't properly cleaned up.
 *
 * @returns {number} Number of registry entries removed
 */
export function cleanupTestCollections() {
    const registry = getCollectionRegistry();
    const testPatterns = [
        'vectfox_visualizer_test_',
        '__vectfox_test_',
        'vectfox_test_',
    ];

    const isTestEntry = (id) => {
        if (!id) return false;
        for (const pattern of testPatterns) {
            if (id.includes(pattern)) return true;
        }
        return false;
    };

    const cleaned = registry.filter(id => {
        if (isTestEntry(id)) {
            log.verbose(`VectFox: Removing test collection from registry: ${id}`);
            return false;
        }
        return id != null;
    });

    const removed = registry.length - cleaned.length;
    if (removed > 0) {
        extension_settings.vectfox.vectfox_collection_registry = cleaned;
        log.lifecycle(`VectFox: Cleaned ${removed} test collection entries from registry`);
        saveSettingsDebounced(); // Persist to disk!
    }

    return removed;
}

// parseCollectionId is now imported from collection-ids.js

/**
 * Prettifies a raw collection ID segment into a human-readable label.
 * Strips backend tags (qdrant/standard/vectra), creator handle prefix when known,
 * and trailing 10-14 digit epoch timestamps, then converts underscores to spaces.
 * @param {string} raw
 * @param {string} [creatorHandle]
 * @returns {string}
 */
export function prettifyCollectionSegment(raw, creatorHandle = '') {
    let s = String(raw || '').trim();
    if (!s) return '';

    // Strip optional backend segment at the start (e.g. "qdrant_", "standard_", "vectra_")
    s = s.replace(/^(?:qdrant|standard|vectra)_/i, '');

    // Strip creator handle prefix when known (e.g. "cooper_flanders_")
    if (creatorHandle) {
        const handlePrefix = `${String(creatorHandle).toLowerCase()}_`;
        if (s.toLowerCase().startsWith(handlePrefix) && s.length > handlePrefix.length) {
            s = s.slice(handlePrefix.length);
        }
    }

    // Strip trailing epoch timestamp (10-14 digits)
    s = s.replace(/_\d{10,14}$/, '');

    // Convert common trailing file extensions (_md, _txt, _json, _pdf, _html) back to .ext
    s = s.replace(/_(md|txt|json|pdf|html|docx|epub)$/i, '.$1');

    // Replace remaining underscores with spaces and collapse whitespace
    s = s.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
    return s;
}

/**
 * Gets display name for a collection.
 * Checks custom `displayName` (at registryKey first, then bare collectionId),
 * then `sourceName`, then falls back to a clean human-readable name derived
 * from the collection type and ID.
 * @param {string} collectionId Bare collection identifier
 * @param {object} metadata Parsed collection metadata ({ type, rawId })
 * @param {string|null} [registryKey] Full registry key ("backend:id")
 * @returns {string} Human-readable name
 */
export function getCollectionDisplayName(collectionId, metadata = {}, registryKey = null) {
    // Check for custom display name first (registryKey is canonical; bare ID is legacy fallback)
    const regMeta = registryKey ? getCollectionMeta(registryKey) : null;
    const bareMeta = getCollectionMeta(collectionId);

    const customName = regMeta?.displayName || bareMeta?.displayName;
    if (customName) {
        return customName;
    }

    const sourceName = regMeta?.sourceName || bareMeta?.sourceName;
    const creatorHandle = regMeta?.creatorHandle || bareMeta?.creatorHandle || '';

    // Generate name based on type
    const context = getContext();

    switch (metadata?.type) {
        case 'chat': {
            const chatId = metadata.rawId || collectionId;

            if (context?.chatId === chatId && context?.name2) {
                return `Chat: ${context.name2}`;
            }

            const character = Array.isArray(characters)
                ? characters.find(c => c.chat === chatId)
                : null;
            if (character?.name) {
                return `Chat: ${character.name}`;
            }

            // Strip backend/handle and trailing UUID segment if present
            let cleaned = String(chatId || '').replace(/^(?:qdrant|standard|vectra)_/i, '');
            if (creatorHandle) {
                const hp = `${String(creatorHandle).toLowerCase()}_`;
                if (cleaned.toLowerCase().startsWith(hp) && cleaned.length > hp.length) {
                    cleaned = cleaned.slice(hp.length);
                }
            }
            const underscoreIndex = cleaned.lastIndexOf('_');
            if (underscoreIndex > 0) {
                const charName = cleaned.substring(0, underscoreIndex).replace(/_+/g, ' ').trim();
                if (charName) return `Chat: ${charName}`;
            }

            return `Chat #${String(chatId).substring(0, 8)}`;
        }

        case 'archive_event': {
            if (sourceName) return `Archive: ${sourceName}`;
            const pretty = prettifyCollectionSegment(metadata.rawId || collectionId, creatorHandle);
            return pretty ? `Archive: ${pretty}` : collectionId;
        }

        case 'lorebook': {
            if (sourceName) return sourceName;
            const pretty = prettifyCollectionSegment(metadata.rawId || collectionId, creatorHandle);
            return pretty || collectionId;
        }

        case 'character':
        case 'persona': {
            if (sourceName) return sourceName;
            const pretty = prettifyCollectionSegment(metadata.rawId || collectionId, creatorHandle);
            return pretty || collectionId;
        }

        case 'document':
        case 'file':
        case 'doc':
        case 'paste':
        case 'select':
        case 'current':
        case 'wiki':
        case 'url':
        case 'youtube': {
            if (sourceName) return sourceName;
            const pretty = prettifyCollectionSegment(metadata.rawId || collectionId, creatorHandle);
            return pretty || collectionId;
        }

        default: {
            if (sourceName) return sourceName;
            return collectionId;
        }
    }
}

// Cache for plugin collection data
let pluginCollectionData = null;

// What the last search for collections could not look at. Collections it
// didn't find may still exist then, so nothing about them may be deleted.
let lastScan = { complete: false, qdrantMissing: false };

/** Whether the last search saw all storage, so that what it didn't find is really gone. */
export const isLastScanComplete = () => lastScan.complete;
/** Whether Qdrant is in use but could not be searched. */
export const isQdrantMissing = () => lastScan.qdrantMissing;

const isQdrantKey = key => parseRegistryKey(key).backend === 'qdrant';
const usesQdrant = settings => settings?.vector_backend === 'qdrant' || getCollectionRegistry().some(isQdrantKey);

/**
 * Tells the plugin where Qdrant is. It forgets that when the server restarts,
 * and leaves Qdrant out of its list of collections until it is told again.
 * @returns {Promise<boolean>} Whether Qdrant answered
 */
async function connectQdrant(settings) {
    try {
        await getBackend(settings, 'qdrant');
        return true;
    } catch (error) {
        log.warn('VectFox: Qdrant is not available:', error.message);
        return false;
    }
}

async function fetchPluginCollections() {
    const response = await fetch('/api/plugins/similharity/collections', {
        method: 'GET',
        headers: getRequestHeaders()
    });
    if (!response.ok) {
        log.warn(`⚠️ VectFox: Plugin collections endpoint failed (status: ${response.status})`);
        log.verbose('   💡 Make sure the Similharity plugin is installed and running');
        return null;
    }
    const data = await response.json();
    return data.success && Array.isArray(data.collections) ? data : null;
}

/** Older plugins don't say whether they searched Qdrant. */
const sawQdrant = data => data.qdrantScanned ?? data.collections.some(({ backend }) => backend === 'qdrant');

/**
 * Discovers existing collections using server plugin (scans file system)
 * @param {object} settings VECTFOX settings
 * @returns {Promise<string[]>} Array of discovered collection IDs
 */
async function discoverViaPlugin(settings) {
    try {
        log.trace('🔍 VectFox: Requesting collection discovery from plugin...');

        const needsQdrant = usesQdrant(settings);
        const connected = needsQdrant && await connectQdrant(settings);
        // Plugin now scans ALL sources, not just the current one
        let data = await fetchPluginCollections();
        if (data?.qdrantScanned === false && connected) {
            // The server restarted while this page was open: our connection is out of date.
            resetBackendHealth('qdrant');
            if (await connectQdrant(settings)) data = await fetchPluginCollections();
        }

        if (data) {
            const qdrantMissing = needsQdrant && !sawQdrant(data) && !(connected && data.qdrantScanned === undefined);
            lastScan = { complete: !qdrantMissing, qdrantMissing };
            log.lifecycle(`✅ VectFox: Plugin found ${data.collections.length} collections across all sources`);

            // Log the sources found
            const sourcesSummary = {};
            data.collections.forEach(c => {
                sourcesSummary[c.source] = (sourcesSummary[c.source] || 0) + 1;
            });
            log.trace('   Sources:', Object.entries(sourcesSummary).map(([s, count]) => `${s}: ${count}`).join(', '));

            // Cache the plugin data (includes chunk counts, sources, AND backends)
            // Key format: "backend:source:collectionId" to handle same collection in multiple backends
            const known = Object.entries(pluginCollectionData ?? {});
            pluginCollectionData = Object.fromEntries(qdrantMissing ? known.filter(([key]) => isQdrantKey(key)) : []);
            const uniqueKeys = [];

            let skippedCorruption = 0;
            let skippedStFile = 0;
            let skippedInternal = 0;
            let emptyCount = 0;
            const emptyList = [];
            for (const collection of data.collections) {
                const backend = collection.backend || 'standard';

                // Strip backend prefix from collection.id if it's already there
                // Some backends (like Qdrant) may return IDs with backend prefix
                let collectionId = collection.id;
                if (collectionId.startsWith(`${backend}:`)) {
                    collectionId = collectionId.substring(backend.length + 1);
                    log.trace(`   🔧 Stripped backend prefix from collection ID: ${collection.id} → ${collectionId}`);
                }

                // Skip corrupted/ST-native/internal IDs at discovery time
                const filterReason = getCollectionFilterReason(collectionId);
                if (filterReason) {
                    if (filterReason === 'corrupted-prefix-stacked') skippedCorruption++;
                    else if (filterReason === 'st-native-file') skippedStFile++;
                    else if (filterReason === 'internal-system') skippedInternal++;
                    log.trace(`   ⛔ Skipping ${collectionId} (${filterReason})`);
                    continue;
                }

                // Track empty collections for the summary log (still added to registry
                // so DB Browser can show them and the user can delete them)
                if (!collection.chunkCount) {
                    emptyCount++;
                    emptyList.push(buildRegistryKey(collectionId, backend));
                }

                log.trace(`   - ${buildRegistryKey(collectionId, backend)} (${collection.chunkCount} chunks)`);

                const collectionData = {
                    chunkCount: collection.chunkCount,
                    source: collection.source,
                    backend: backend,
                    model: collection.model || '',  // Primary model path
                    models: collection.models || []  // All available models
                };

                // Cache by "backend:id" — embedding source is not part of the key.
                // The plugin's /collections endpoint groups by (source, collectionId),
                // so the same vectra collectionId can appear in multiple entries (one
                // per source folder on disk: e.g. openai/, transformers/). When that
                // happens, keep the entry with the highest chunkCount — that's the
                // populated one. Last-write-wins would otherwise let an empty/stub
                // source folder clobber the real data and surface as "0 chunks" in
                // the UI.
                const cacheKey = buildRegistryKey(collectionId, backend);
                const existing = pluginCollectionData[cacheKey];
                const incomingCount = collectionData.chunkCount || 0;
                const existingCount = existing?.chunkCount || 0;
                if (!existing || incomingCount > existingCount) {
                    if (existing && existingCount !== incomingCount) {
                        log.trace(`   🔀 Collision on ${cacheKey}: keeping ${incomingCount} chunks (source=${collectionData.source}) over ${existingCount} (source=${existing.source})`);
                    }
                    pluginCollectionData[cacheKey] = collectionData;
                    uniqueKeys.push(cacheKey);
                }

                // Also cache by sanitized version (for backend lookups) — same dedup rule
                const sanitized = collectionId.replace(/[^a-zA-Z0-9_.-]/g, '_');
                if (sanitized !== collectionId) {
                    const sanitizedKey = buildRegistryKey(sanitized, backend);
                    const sanitizedExisting = pluginCollectionData[sanitizedKey];
                    if (!sanitizedExisting || incomingCount > (sanitizedExisting.chunkCount || 0)) {
                        pluginCollectionData[sanitizedKey] = collectionData;
                    }
                }
            }

            // IMPORTANT: Replace registry with what plugin found (removes stale entries)
            // This ensures the registry matches actual disk state
            const currentRegistry = getCollectionRegistry();
            const pluginKeySet = new Set(uniqueKeys);

            if (skippedCorruption > 0 || skippedStFile > 0 || skippedInternal > 0) {
                log.lifecycle(`   🛡️ Discovery filter excluded ${skippedCorruption} corrupted + ${skippedStFile} ST-native + ${skippedInternal} internal collection(s)`);
            }
            if (emptyCount > 0) {
                log.verbose(`   ⚠️ ${emptyCount} empty collection(s) with 0 chunks (kept in registry — delete them in the Archive to clean up):`);
                emptyList.forEach(id => log.trace(`      - ${id}`));
            }

            log.trace(`\n📋 VectFox: Updating registry...`);
            log.trace(`   Current registry has ${currentRegistry.length} entries`);
            log.trace(`   Plugin discovered ${uniqueKeys.length} collections`);

            // The plugin probes every standard (vectra) and qdrant collection that
            // actually exists. Anything in the registry that was NOT found = stale,
            // except Qdrant's while Qdrant could not be searched: retrieval only
            // looks at registered collections, so removing them would silence them.
            const updatedRegistry = getCollectionRegistry();
            const staleEntries = updatedRegistry.filter(key => !pluginKeySet.has(key) && !(qdrantMissing && isQdrantKey(key)));
            if (staleEntries.length > 0) {
                log.trace(`   🗑️  Removing ${staleEntries.length} stale registry entries:`);
                for (const staleKey of staleEntries) {
                    log.trace(`      - ${staleKey}`);
                    unregisterCollection(staleKey);
                }
            }

            // Register all discovered collections with backend:id format
            let newRegistrations = 0;
            for (const key of uniqueKeys) {
                if (!getCollectionRegistry().includes(key)) {
                    newRegistrations++;
                    log.trace(`   ➕ Registering: ${key}`);
                } else {
                    log.trace(`   ⏭️  Already registered: ${key}`);
                }
                registerCollection(key);
            }
            if (newRegistrations > 0) {
                log.lifecycle(`   ✅ Registered ${newRegistrations} new collections`);
            }

            log.lifecycle(`   Final registry size: ${getCollectionRegistry().length}\n`);

            return uniqueKeys;
        }
    } catch (error) {
        log.error('VectFox: Plugin discovery failed:', error);
    }

    return [];
}

/**
 * Cleanup corrupted/ST-native collections from disk.
 *
 * Re-fetches the raw plugin discovery list (bypasses the discovery filter so we
 * can SEE the corrupted entries), then calls the plugin's /chunks/purge endpoint
 * for each one. Also clears any matching registry entries.
 *
 * @returns {Promise<{purged: Array<{key: string, ok: boolean, error?: string}>, total: number, corruption: number, stFile: number}>}
 */
export async function cleanupCorruptedCollections() {
    const result = {
        purged: [],
        total: 0,
        corruption: 0,
        stFile: 0,
    };

    try {
        const response = await fetch('/api/plugins/similharity/collections', {
            method: 'GET',
            headers: getRequestHeaders(),
        });

        if (!response.ok) {
            throw new Error(`Plugin /collections returned ${response.status}`);
        }

        const data = await response.json();
        if (!data.success || !Array.isArray(data.collections)) {
            throw new Error('Plugin returned no collection list');
        }

        // Pick out everything our discovery filter would skip
        const targets = [];
        for (const collection of data.collections) {
            const backend = collection.backend || 'standard';
            let collectionId = collection.id;
            if (collectionId.startsWith(`${backend}:`)) {
                collectionId = collectionId.substring(backend.length + 1);
            }

            const reason = getCollectionFilterReason(collectionId);
            if (reason) {
                targets.push({
                    backend,
                    source: collection.source || 'transformers',
                    collectionId,
                    reason,
                    registryKey: `${backend}:${collection.source}:${collectionId}`,
                });
            }
        }

        result.total = targets.length;
        result.corruption = targets.filter(t => t.reason === 'corrupted-prefix-stacked').length;
        result.stFile = targets.filter(t => t.reason === 'st-native-file').length;

        if (targets.length === 0) {
            log.lifecycle('VECTFOX cleanup: no corrupted or ST-native file collections found on disk');
            return result;
        }

        log.lifecycle(`VECTFOX cleanup: purging ${targets.length} collection(s) (${result.corruption} corrupted, ${result.stFile} ST-native file)`);

        for (const target of targets) {
            try {
                const purgeResp = await fetch('/api/plugins/similharity/chunks/purge', {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({
                        backend: target.backend,
                        collectionId: target.collectionId,
                        source: target.source,
                    }),
                });

                if (!purgeResp.ok) {
                    const body = await purgeResp.text().catch(() => '');
                    throw new Error(`HTTP ${purgeResp.status}: ${body.substring(0, 200)}`);
                }

                // Drop from registry too
                unregisterCollection(target.registryKey);

                result.purged.push({ key: target.registryKey, ok: true });
                log.verbose(`   ✅ Purged ${target.registryKey} (${target.reason})`);
            } catch (err) {
                result.purged.push({ key: target.registryKey, ok: false, error: err.message });
                log.warn(`   ❌ Failed to purge ${target.registryKey}: ${err.message}`);
            }
        }

        // Reset plugin cache so a subsequent discovery sees the fresh state
        resetPluginAvailability();
    } catch (error) {
        log.error('VECTFOX cleanup: failed', error);
        throw error;
    }

    return result;
}

/**
 * Probes a collection ID to check if it exists
 * @param {string} collectionId - Collection ID to probe
 * @param {object} settings - VECTFOX settings
 * @returns {Promise<{exists: boolean, count: number, failed?: boolean}>} failed: it could not be checked
 */
async function probeCollection(collectionId, settings) {
    try {
        const hashes = await getSavedHashes(collectionId, settings);
        if (hashes && hashes.length > 0) {
            return { exists: true, count: hashes.length };
        }
    } catch (error) {
        log.verbose(`VectFox: Could not check ${collectionId}:`, error.message);
        return { exists: false, count: 0, failed: true };
    }
    return { exists: false, count: 0 };
}

/**
 * Discovers existing collections by probing the registry and known patterns
 * Without the plugin, we can't scan the filesystem directly, so we:
 * 1. Check all collections already in the registry (may have been created before)
 * 2. Probe for current chat's collection
 * 3. Probe for collections based on known character names
 *
 * @param {object} settings VECTFOX settings
 * @returns {Promise<string[]>} Array of discovered collection IDs
 */
async function discoverViaFallback(settings) {
    const discovered = [];
    const probed = new Set();

    log.lifecycle('VectFox: Running fallback discovery (no plugin)...');

    // 1. Validate existing registry entries - remove stale ones
    const registry = getCollectionRegistry();
    const validRegistryEntries = [];
    let complete = true;
    const qdrantMissing = usesQdrant(settings); // Only the plugin can reach it.

    for (const registryKey of [...registry]) {
        if (probed.has(registryKey)) continue;
        probed.add(registryKey);

        // Parse the registry key to get the actual collection ID
        const parsed = parseRegistryKey(registryKey);
        const collectionId = parsed.collectionId;

        const result = parsed.backend === 'qdrant'
            ? { failed: true }
            : await probeCollection(collectionId, parsed.backend ? { ...settings, vector_backend: parsed.backend } : settings);
        if (result.failed) {
            complete = false;
            discovered.push(registryKey);
        } else if (result.exists) {
            validRegistryEntries.push(registryKey);
            if (!discovered.includes(registryKey)) {
                discovered.push(registryKey);
            }
            log.verbose(`VectFox: Verified registry entry: ${collectionId} (${result.count} chunks)`);
        } else {
            // Remove stale entry
            unregisterCollection(registryKey);
            log.verbose(`VectFox: Removed stale registry entry: ${registryKey}`);
        }
    }

    // 3. Probe for character-based collections
    for (const char of characters) {
        if (!char.name) continue;

        const sanitizedName = char.name.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').substring(0, 30);

        // VECTFOX character collection format
        const charCollectionId = `${COLLECTION_PREFIXES.VECTFOX_CHARACTER}${sanitizedName}`;
        if (!probed.has(charCollectionId)) {
            probed.add(charCollectionId);
            const result = await probeCollection(charCollectionId, settings);
            if (result.exists) {
                registerCollection(charCollectionId);
                discovered.push(charCollectionId);
                log.verbose(`VectFox: Discovered character collection: ${charCollectionId} (${result.count} chunks)`);
            }
        }
    }

    // Note: Without filesystem access, we can't discover collections with unknown IDs
    // The registry is our primary source of truth for non-current-chat collections

    lastScan = { complete: complete && !qdrantMissing, qdrantMissing };
    log.lifecycle(`VectFox: Fallback discovery complete. Found ${discovered.length} collections.`);
    return discovered;
}

/**
 * Discovers existing collections (uses plugin if available, fallback otherwise)
 * @param {object} settings VECTFOX settings
 * @returns {Promise<string[]>} Array of discovered collection IDs
 */
export async function discoverExistingCollections(settings) {
    lastScan = { complete: false, qdrantMissing: false };
    const hasPlugin = await checkPluginAvailable();

    if (hasPlugin) {
        log.trace('VectFox: Using plugin for collection discovery');
        return await discoverViaPlugin(settings);
    } else if (!isPluginAbsent()) {
        // The server didn't answer. Without the plugin we would search less, and unregister what we can't see.
        log.warn('VectFox: The server did not answer, keeping the known collections');
        return [...getCollectionRegistry()];
    } else {
        log.lifecycle('VectFox: Plugin not available, using fallback discovery');
        return await discoverViaFallback(settings);
    }
}

/**
 * discoverExistingCollections for page load, when the server or Qdrant may still be starting.
 * @throws When storage the user has chosen could not be searched yet, so that the caller tries again
 */
export async function discoverAtStartup(settings) {
    const found = await discoverExistingCollections(settings);
    const { complete, qdrantMissing } = lastScan;
    if (isPluginAbsent()) return found; // Waiting won't install it.
    // Old Qdrant collections of somebody who uses Standard now are no reason to wait.
    if (!complete && (settings.vector_backend === 'qdrant' || !qdrantMissing)) {
        throw new Error(qdrantMissing ? 'Qdrant is not answering' : 'The collections could not be read');
    }
    return found;
}

/**
 * SINGLE SOURCE OF TRUTH: Check if a specific chat has vectors
 * This runs discovery if needed and checks all possible locations
 * @param {object} settings VECTFOX settings
 * @param {string} [overrideChatId] Optional chat ID override
 * @param {string} [overrideUUID] Optional UUID override
 * @returns {Promise<{hasVectors: boolean, collectionId: string|null, chunkCount: number}>}
 */
export async function doesChatHaveVectors(settings, overrideChatId, overrideUUID) {
    // Always run discovery first to ensure registry is current
    await discoverExistingCollections(settings);

    const registry = getCollectionRegistry();

    // Get current chat identifiers
    const uuid = overrideUUID || getChatUUID();
    const chatId = overrideChatId || (getContext().chatId);

    // Use unified pattern builder from collection-ids.js
    const searchPatterns = buildChatSearchPatterns(chatId, uuid);

    log.verbose(`VectFox: Searching for chat vectors. UUID: ${uuid}, Patterns:`, searchPatterns);

    // Collect ALL matching collections, then pick the best one
    // This handles ghost collections (empty) vs real collections (has chunks)
    const matchingCollections = [];

    for (const registryKey of registry) {
        // Use unified registry key parser from collection-ids.js
        const parsed = parseRegistryKey(registryKey);
        const collectionId = parsed.collectionId;

        // Use unified pattern matching from collection-ids.js
        const matches = matchesPatterns(registryKey, searchPatterns) ||
                       matchesPatterns(collectionId, searchPatterns);

        if (matches) {
            // Get chunk count, source, and backend from plugin cache if available
            let chunkCount = 0;
            let source = parsed.source || 'unknown';
            let backend = parsed.backend || 'standard';

            if (pluginCollectionData && pluginCollectionData[registryKey]) {
                const cacheData = pluginCollectionData[registryKey];
                chunkCount = cacheData.chunkCount || 0;
                source = cacheData.source || source;
                backend = cacheData.backend || backend;
            }

            matchingCollections.push({
                collectionId,
                registryKey,
                chunkCount,
                source,
                backend
            });
            log.verbose(`VectFox: Found matching collection ${collectionId} (${chunkCount} chunks, backend: ${backend})`);
        }
    }

    // If we found matches, return ALL of them sorted by chunk count (best first)
    if (matchingCollections.length > 0) {
        // Sort by chunk count descending
        matchingCollections.sort((a, b) => b.chunkCount - a.chunkCount);

        const best = matchingCollections[0];
        log.verbose(`VectFox: Found ${matchingCollections.length} matching collection(s), best is ${best.collectionId} with ${best.chunkCount} chunks`);

        return {
            hasVectors: true,
            collectionId: best.collectionId,
            registryKey: best.registryKey,
            chunkCount: best.chunkCount,
            allMatches: matchingCollections  // Return ALL matches for user selection
        };
    }

    log.verbose('VectFox: No vectors found for current chat');
    return { hasVectors: false, collectionId: null, registryKey: null, chunkCount: 0 };
}

/**
 * Loads all collections with metadata
 * @param {object} settings VECTFOX settings
 * @param {boolean} autoDiscover If true, attempts to discover unregistered collections
 * @returns {Promise<object[]>} Array of collection objects
 */
export async function loadAllCollections(settings, autoDiscover = true) {
    log.trace('🐰 VectFox: Loading all collections for the Archive...');

    // Clean up registry first (remove nulls and duplicates)
    cleanupCollectionRegistry();

    // Auto-discover existing collections on first load
    if (autoDiscover) {
        await discoverExistingCollections(settings);
    }

    const registry = getCollectionRegistry();
    log.trace(`VectFox: Registry contains ${registry.length} collection(s):`, registry);

    const collections = [];
    const hasPlugin = isPluginDetected();

    for (const registryKey of registry) {
        try {
            // Use unified registry key parser from collection-ids.js
            const parsedKey = parseRegistryKey(registryKey);
            const collectionId = parsedKey.collectionId;
            const registrySource = parsedKey.source;
            const registryBackend = parsedKey.backend;

            // Ensure creatorHandle is stamped for any entry that was registered before the stamp
            // logic landed, or imported from another session. registerCollection() is idempotent:
            // won't duplicate, won't overwrite an existing handle, and only saves for truly new entries.
            registerCollection(registryKey);

            log.trace(`VectFox: Loading collection: ${collectionId} (backend: ${registryBackend || 'unknown'}, source: ${registrySource || 'unknown'})`);

            // First check stored metadata for user-defined contentType (authoritative source)
            const storedMeta = getCollectionMeta(registryKey) || getCollectionMeta(collectionId);
            const parsedMeta = parseCollectionId(collectionId);

            // One-time migration: scope='global' is no longer supported. Rewrite to 'character'
            // so the rest of the codebase only has to handle 'character' and 'chat'. The collection
            // will stop auto-activating until the user re-checks "Active for current chat".
            if (storedMeta.scope === 'global') {
                const collectionsMap = extension_settings?.vectfox?.collections || {};
                const writeKey = collectionsMap[registryKey] ? registryKey : collectionId;
                setCollectionMeta(writeKey, { scope: 'character' });
                storedMeta.scope = 'character';
                log.verbose(`VectFox: Migrated ${collectionId} from scope='global' to scope='character'`);
            }

            // `storedMeta.scope` is already auto-resolved by getCollectionMeta
            // (always returns 'chat' or 'character', never null or 'unknown').
            // No defensive read needed here — the canonical resolution lives
            // in getEffectiveScope. See Doc/collection_helper.md.
            const metadata = {
                type: storedMeta.contentType || parsedMeta.type,
                scope: storedMeta.scope,
                rawId: parsedMeta.rawId,
            };
            log.trace(`VectFox:   Type: ${metadata.type}, Scope: ${metadata.scope}${storedMeta.contentType ? ' (from stored meta)' : ' (parsed from ID)'}`);

            let chunkCount = 0;
            let hashes = [];
            let source = registrySource || 'unknown';
            let backend = registryBackend || 'standard';
            let model = '';
            let models = [];

            // If plugin is available, use chunk count, source, and backend from plugin cache
            // Cache key is "backend:collectionId" (same as registryKey for plugin-managed collections)
            const cacheKey = registryKey;
            if (hasPlugin && pluginCollectionData && pluginCollectionData[cacheKey]) {
                log.trace(`VectFox:   Using plugin mode - getting data from cache`);
                const cacheData = pluginCollectionData[cacheKey];
                source = cacheData.source;
                backend = cacheData.backend;
                models = cacheData.models || [];

                // Check if user has a preferred model saved
                const collectionMeta = getCollectionMeta(registryKey);
                const preferredModel = collectionMeta?.preferredModel;

                if (preferredModel !== undefined && models.some(m => m.path === preferredModel)) {
                    // User has a valid preferred model
                    model = preferredModel;
                    const modelInfo = models.find(m => m.path === preferredModel);
                    chunkCount = modelInfo?.chunkCount || 0;
                    log.verbose(`VectFox:   Using user's preferred model: ${model}`);
                } else {
                    // Use plugin's default (most chunks)
                    model = cacheData.model || '';
                    chunkCount = cacheData.chunkCount || 0;
                }

                log.trace(`VectFox:   Plugin reported ${chunkCount} chunks (backend: ${backend}, source: ${source}, models: ${models.length})`);
            } else if (lastScan.qdrantMissing && backend === 'qdrant') {
                log.verbose(`VectFox:   Qdrant can't be reached, so the number of entries is unknown`);
            } else {
                // Fallback mode: registry key tells us the backend. If it's qdrant, query
                // qdrant directly. Otherwise try standard first.
                const registryBk = registryBackend || settings.vector_backend || 'standard';
                log.verbose(`VectFox:   Using fallback mode - backend from registry: ${registryBk}`);
                const fallbackSettings = { ...settings, vector_backend: registryBk };
                try {
                    hashes = await getSavedHashes(collectionId, fallbackSettings);
                    chunkCount = hashes?.length || 0;
                    log.verbose(`VectFox:   Found ${chunkCount} hashes via ${registryBk} backend`);
                } catch (standardError) {
                    // Try the currently-configured backend if different
                    if (settings.vector_backend && settings.vector_backend !== registryBk) {
                        log.verbose(`VectFox:   ${registryBk} backend failed, trying ${settings.vector_backend}`);
                        try {
                            hashes = await getSavedHashes(collectionId, settings);
                            chunkCount = hashes?.length || 0;
                            log.verbose(`VectFox:   Found ${chunkCount} hashes via ${settings.vector_backend}`);
                        } catch (altError) {
                            log.warn(`VectFox:   Both backends failed for ${collectionId}`);
                            chunkCount = 0;
                        }
                    } else {
                        log.warn(`VectFox:   ${registryBk} backend failed for ${collectionId}`);
                        chunkCount = 0;
                    }
                }
            }

            const displayName = getCollectionDisplayName(collectionId, metadata, registryKey);
            log.trace(`VectFox:   Display name: ${displayName}`);

            // Metadata is stored under the registry-key form ("backend:id") so it
            // stays consistent with setCollectionLock, cleanupOrphanedMeta, and the
            // import path. Writing at the bare collectionId would land in a different
            // bucket that the orphan-cleanup pass would immediately remove.
            const enabled = isCollectionEnabled(registryKey);
            ensureCollectionMeta(registryKey, { scope: metadata.scope });

            collections.push({
                id: collectionId,           // Original collection ID (for API calls)
                registryKey: registryKey,   // Full key with source (for internal tracking)
                name: displayName,
                type: metadata.type,
                scope: metadata.scope,
                chunkCount: chunkCount,
                enabled: enabled,
                hashes: hashes,
                rawId: metadata.rawId,
                source: source,
                backend: backend,
                model: model,               // Primary model path for vectra lookups
                models: models              // All available models [{name, path, chunkCount}]
            });
            log.trace(`VectFox:   ✓ Added to collections list`);
        } catch (error) {
            log.error(`VectFox: Failed to load collection ${registryKey}`, error);
            log.error(`VectFox:   Error details:`, error.message);
            log.error(`VectFox:   Stack:`, error.stack);
            // Continue loading other collections
        }
    }

    log.trace(`\n✅ VectFox: Loaded ${collections.length} non-empty collections for the Archive`);
    if (collections.length === 0 && registry.length > 0) {
        log.trace(`⚠️ VectFox: ${registry.length} collections in registry but all are empty!`);
        log.trace(`   💡 Collections need to have vectorized chunks to appear in the Archive`);
        log.trace(`   💡 Try vectorizing your chat or content first`);
    } else if (collections.length === 0 && registry.length === 0) {
        log.trace(`ℹ️ VectFox: No collections registered yet`);
        log.trace(`   💡 Collections are created when you vectorize chat messages or documents`);
    }

    return collections;
}

// The registry and the plugin check are separate files, so that code this file depends on can use them.
export { getCollectionRegistry, getCollectionListing, registerCollection, sanitizeHandleId, unregisterCollection } from './collection-registry.js';
export { checkPluginAvailable, resetPluginAvailability } from './plugin-status.js';

// Re-export from collection-metadata.js for backwards compatibility
export { setCollectionEnabled, isCollectionEnabled } from './collection-metadata.js';

/**
 * Returns true if the collection has 0 chunks according to the plugin discovery cache.
 * Used by retrieval to skip empty collections without querying them.
 * @param {string} registryKey - e.g. "vectra:vf_lorebook_story1_..."
 * @returns {boolean}
 */
export function isCollectionEmpty(registryKey) {
    if (!pluginCollectionData) return false;
    const cached = pluginCollectionData[registryKey];
    return cached !== undefined && !cached.chunkCount;
}

// Re-export chunk metadata functions from collection-metadata.js for backwards compatibility
export { getChunkMetadata, saveChunkMetadata, deleteChunkMetadata } from './collection-metadata.js';
