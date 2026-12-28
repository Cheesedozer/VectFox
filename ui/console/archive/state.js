/** What the Archive tab knows: the collections, the filters, and what is open. No markup here. */
import {
    checkPluginAvailable, getCollectionListing, getCollectionRegistry, isLastScanComplete, isQdrantMissing, loadAllCollections,
} from '../../../core/collection-loader.js';
import { COLLECTION_PREFIXES } from '../../../core/collection-ids.js';
import { cleanupOrphanedMeta } from '../../../core/collection-metadata.js';
import { log } from '../../../core/log.js';
import { getSettings } from '../../../core/settings-store.js';
import { clearEntryCache } from './entries.js';

export const PAGE_SIZE = 100;

export const state = {
    get settings() { return getSettings(); },
    pluginAvailable: true, // Until checked, so that no warning flashes.
    qdrantMissing: false,
    loading: false,
    error: null,
    /** Every collection, and those shown: without other personas' unless asked for. */
    allCollections: [],
    collections: [],
    view: 'list', // 'list', 'collection' or 'search'
    openKey: null,
    filters: { status: 'all', type: 'all', sort: 'active', name: '', allPersonas: false },
    limit: PAGE_SIZE,
    selecting: false,
    selected: new Set(),
    pendingPngExport: null, // Owned by ui/db-transfer.js.
};

export const keyOf = collection => collection.registryKey || collection.id;
export const findCollection = key => state.allCollections.find(collection => keyOf(collection) === key) ?? null;
export const showsAllPersonas = () => state.filters.allPersonas || state.settings.superadmin === true;

let redraw = () => {};
/** @param {() => void} draw Shows the state again */
export const setRedraw = draw => { redraw = draw; };

/** Tells every part of VectFox, this tab included, that names, locks or pauses changed. */
export const announceChange = () => document.dispatchEvent(new CustomEvent('vectfox:collections-updated'));

// Collection key -> { isActive, isOwn, handle }
let listing = new Map();

const OWNED_BY_PERSONA = [COLLECTION_PREFIXES.VECTFOX_EVENTBASE, COLLECTION_PREFIXES.VECTFOX_ARCHIVE_EVENT, COLLECTION_PREFIXES.VECTFOX_LOREBOOK];
const WITH_HANDLE = [...OWNED_BY_PERSONA, COLLECTION_PREFIXES.VECTFOX_CHARACTER, COLLECTION_PREFIXES.VECTFOX_DOCUMENT];
const startsWithOne = (id, prefixes) => prefixes.find(prefix => String(id).toLowerCase().startsWith(prefix.toLowerCase()));

/** The persona in a collection's ID, for one made before the persona was stored with it. */
function handleFromId(id) {
    const prefix = startsWithOne(id, WITH_HANDLE);
    if (!prefix) return '';
    const parts = String(id).toLowerCase().slice(prefix.length).split('_');
    return parts[['standard', 'vectra', 'qdrant'].includes(parts[0]) ? 1 : 0] || '';
}

/** Reads locks and owners again, and which collections to show. Call it once before drawing. */
export function refreshListing() {
    listing = new Map(getCollectionListing(state.settings).flatMap(({ registryKey, collectionId, isActive, isOwn, meta }) => {
        const entry = { isActive, isOwn, handle: meta?.creatorHandle || handleFromId(collectionId) };
        return [[collectionId, entry], [registryKey, entry]];
    }));
    state.collections = showsAllPersonas()
        ? [...state.allCollections]
        : state.allCollections.filter(collection => !startsWithOne(collection.id, OWNED_BY_PERSONA) || ownerOf(collection)?.isOwn);
}

export const ownerOf = collection => listing.get(keyOf(collection)) ?? listing.get(collection.id);
export const isActiveHere = collection => Boolean(ownerOf(collection)?.isActive);

/** A sentence for questions about somebody else's collection; '' for your own. */
export function foreignWarning(collection) {
    const owner = ownerOf(collection);
    return !owner || owner.isOwn ? '' : `This collection was created by persona "${owner.handle || 'unknown'}", not you.`;
}

let loads = 0;
let loadedKeys = '';
const registryKeys = () => [...getCollectionRegistry()].sort().join('\n');

/** Whether collections were added or removed since the list was loaded. */
export const isOutOfDate = () => loadedKeys !== registryKeys();

/**
 * @param {boolean} scan Also look in storage for new and removed collections
 * @param {{ tidy?: boolean }} [options] tidy: also delete the names, locks and rules of collections that are gone.
 *   Only when the user asks to refresh, and the scan saw all storage: it also misses collections before their first entry is stored.
 */
export async function loadCollections(scan, { tidy = false } = {}) {
    const turn = ++loads;
    state.loading = true;
    state.error = null;
    if (scan) clearEntryCache();
    if (state.allCollections.length === 0) redraw(); // Says that it's loading. An older list stays as it is.
    try {
        const pluginAvailable = await checkPluginAvailable();
        const collections = await loadAllCollections(state.settings, scan);
        if (turn !== loads) return; // A newer load is under way.
        state.pluginAvailable = pluginAvailable;
        state.qdrantMissing = isQdrantMissing();
        state.allCollections = collections;
        loadedKeys = registryKeys();
        if (tidy && isLastScanComplete()) cleanupOrphanedMeta(getCollectionRegistry());
        for (const key of state.selected) if (!findCollection(key)) state.selected.delete(key);
    } catch (error) {
        if (turn !== loads) return;
        log.error('VectFox: Failed to load collections', error);
        state.error = error;
    }
    state.loading = false;
    redraw();
}

/** Takes a deleted collection off the list. */
export function forgetCollection(key) {
    state.allCollections = state.allCollections.filter(collection => keyOf(collection) !== key);
    state.selected.delete(key);
    loadedKeys = registryKeys();
}

const TYPES = {
    chat: ['chat', 'archive_event', 'event'],
    lorebook: ['lorebook'],
    character: ['character', 'persona'],
    document: ['document', 'file', 'doc', 'paste', 'select', 'current', 'url', 'wiki', 'youtube'],
};

/**
 * The collections that pass the filters, in order.
 * @param {object[]} collections
 * @param {{ status: string, type: string, sort: string, name: string }} filters
 * @param {(collection: object) => boolean} isActive
 */
export function filterCollections(collections, { status, type, sort, name }, isActive) {
    const wanted = name.trim().toLowerCase();
    const byName = (a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id));
    // Active here first, then the rest, then paused ones.
    const rank = collection => (!collection.enabled ? 2 : isActive(collection) ? 0 : 1);
    const order = {
        name: byName,
        entries: (a, b) => (b.chunkCount || 0) - (a.chunkCount || 0) || byName(a, b),
        active: (a, b) => rank(a) - rank(b) || byName(a, b),
    }[sort];
    return collections
        .filter(collection => status === 'all' || (status === 'paused' ? !collection.enabled : collection.enabled && isActive(collection)))
        .filter(collection => !TYPES[type] || TYPES[type].includes(collection.type))
        .filter(collection => !wanted || [collection.name, collection.id].some(text => String(text || '').toLowerCase().includes(wanted)))
        .sort(order);
}

export const shownCollections = () => filterCollections(state.collections, state.filters, isActiveHere);

/**
 * The collections that get a planet: what the user looks at and uses first, then the largest.
 * @param {object[]} collections
 * @param {number} limit
 * @param {(collection: object) => boolean} matters
 */
export const pickForMap = (collections, limit, matters) => [...collections]
    .sort((a, b) => matters(b) - matters(a) || (b.chunkCount || 0) - (a.chunkCount || 0))
    .slice(0, limit);
