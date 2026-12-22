/** The entries inside collections: reading them, opening them in the entry editor, and keeping copies right after an edit. */
import { getRequestHeaders } from '../../../../../../../script.js';
import { log } from '../../../core/log.js';
import { openVisualizer } from '../../chunk-visualizer.js';

const cache = new Map(); // Collection key -> all its entries

/** @param {string} [key] One collection; without it, all */
export const clearEntryCache = key => (key ? cache.delete(key) : cache.clear());

/**
 * Entries of a collection. Needs the server plugin.
 * @param {object} collection
 * @param {number} [limit] Without it, all entries are read, and kept for the next time
 * @returns {Promise<{ entries: object[], total: number }>}
 */
export async function readEntries(collection, limit) {
    const key = collection.registryKey || collection.id;
    const known = cache.get(key);
    if (known) return { entries: limit ? known.slice(0, limit) : known, total: known.length };

    const response = await fetch('/api/plugins/similharity/chunks/list', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({
            backend: collection.backend || 'vectra',
            collectionId: collection.id,
            source: collection.source || 'transformers',
            model: collection.model || '',
            ...(limit ? { limit } : {}),
        }),
    });
    if (!response.ok) throw new Error(`The server answered ${response.status} ${response.statusText}`);
    const data = await response.json();
    const entries = data.items || data.chunks || data.results || [];
    if (!limit) cache.set(key, entries);
    return { entries, total: Number(data.total ?? data.totalCount ?? data.count ?? collection.chunkCount ?? entries.length) };
}

const forEditor = (entry, i) => ({
    hash: entry.hash,
    index: entry.index != null && entry.index >= 0 ? entry.index : i,
    text: entry.text || entry.metadata?.text || 'No text available',
    score: 1,
    similarity: 1,
    messageAge: entry.metadata?.messageAge,
    decayApplied: false,
    decayMultiplier: 1,
    metadata: entry.metadata,
});

/** Opens the entry editor. @param {string|number} [targetHash] The entry to show first */
export async function openEntryEditor(collection, settings, targetHash = null) {
    const open = async limit => {
        const { entries, total } = await readEntries(collection, limit);
        if (entries.length === 0) {
            toastr.warning('This collection has no entries yet.', 'VectFox');
            return;
        }
        openVisualizer({
            chunks: entries.map(forEditor),
            collectionType: collection.type,
            collectionDisplayName: collection.name || collection.id,
            dbChunkCount: Math.max(total, entries.length),
            targetHash,
        }, collection.id, { ...settings, vector_backend: collection.backend }, async nextLimit => {
            clearEntryCache(collection.registryKey || collection.id); // The editor asks for them again.
            await tryTo(() => open(nextLimit));
        });
    };
    const tryTo = async action => {
        try {
            await action();
        } catch (error) {
            log.error('VectFox: Failed to load entries', error);
            toastr.error(`Couldn't load the entries: ${error.message}`, 'VectFox');
        }
    };
    if (!cache.has(collection.registryKey || collection.id)) toastr.info('Loading entries…', 'VectFox');
    await tryTo(() => open(null));
}

const isFrom = (collectionId, key, collection) => key === collectionId || (collection?.id ?? key.slice(key.indexOf(':') + 1)) === collectionId;

/**
 * Applies an edit made in the entry editor to the copies here and to search results.
 * @returns {boolean} Whether a search result changed
 */
export function applyEdit(results, { collectionId, oldHash, newHash, text, metadata } = {}) {
    const hash = newHash ?? oldHash;
    const changes = { ...metadata, ...(typeof text === 'string' ? { text } : {}) };
    for (const [key, entries] of cache) {
        if (!isFrom(collectionId, key)) continue;
        for (const entry of entries) {
            if (String(entry.hash) !== String(oldHash)) continue;
            entry.hash = hash;
            if (typeof text === 'string') entry.text = text;
            entry.metadata = { ...entry.metadata, ...changes };
        }
    }
    let changed = false;
    for (const [key, found] of Object.entries(results)) {
        const i = isFrom(collectionId, key, found.collection) ? found.hashes.findIndex(h => String(h) === String(oldHash)) : -1;
        if (i === -1) continue;
        found.hashes[i] = hash;
        found.metadata[i] = { ...found.metadata[i], ...changes };
        changed = true;
    }
    return changed;
}

/**
 * Takes deleted entries out of the copies here and out of search results.
 * @returns {boolean} Whether a search result changed
 */
export function applyDeletion(results, { collectionId, hash, hashes = [hash] } = {}) {
    const gone = new Set(hashes.map(String));
    for (const [key, entries] of cache) {
        if (isFrom(collectionId, key)) cache.set(key, entries.filter(entry => !gone.has(String(entry.hash))));
    }
    let changed = false;
    for (const [key, found] of Object.entries(results)) {
        if (!isFrom(collectionId, key, found.collection)) continue;
        const kept = found.hashes.map((h, i) => [h, found.metadata[i]]).filter(([h]) => !gone.has(String(h)));
        if (kept.length === found.hashes.length) continue;
        changed = true;
        if (kept.length === 0) delete results[key];
        else Object.assign(found, { hashes: kept.map(([h]) => h), metadata: kept.map(([, m]) => m) });
    }
    return changed;
}
