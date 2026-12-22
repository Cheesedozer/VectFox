/**
 * The list of known collections, kept in the settings. No backend calls: what
 * a collection contains is collection-loader.js.
 */

import { extension_settings, getContext } from '../../../../extensions.js';
import { saveSettingsDebounced, getCurrentChatId } from '../../../../../script.js';
import { getCollectionMeta, setCollectionMeta, isCollectionActiveForContext, getCharacterLockKey } from './collection-metadata.js';
import { parseRegistryKey } from './collection-ids.js';
import { log } from './log.js';

/**
 * Gets or initializes the collection registry
 * @returns {string[]} Array of collection IDs
 */
export function getCollectionRegistry() {
    if (!extension_settings.vectfox.vectfox_collection_registry) {
        extension_settings.vectfox.vectfox_collection_registry = [];
    }
    return extension_settings.vectfox.vectfox_collection_registry;
}

/**
 * Sanitize a persona name into the handleId form used by collection-ID builders.
 * Must match buildEventBaseCollectionId / buildArchiveEventCollectionId.
 */
export function sanitizeHandleId(name) {
    return String(name || 'user')
        .normalize('NFC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '_')
        .replace(/^_|_$/g, '')
        .substring(0, 30) || 'user';
}

/**
 * Registers a collection in the registry (idempotent)
 * @param {string} collectionId Collection identifier
 */
export function registerCollection(collectionId) {
    if (!collectionId) {
        log.warn('VectFox: Attempted to register null/undefined collectionId, skipping');
        return;
    }
    const registry = getCollectionRegistry();
    const isNew = !registry.includes(collectionId);
    if (isNew) {
        registry.push(collectionId);
        log.verbose(`VectFox: Registered collection: ${collectionId}`);
    }

    // Stamp the creator's persona handle on the collection metadata so the DB Browser can
    // filter by current persona without parsing the collection name (which is ambiguous when
    // handle / charName contain underscores).
    //
    // Two safety conditions:
    //   (a) Don't overwrite an existing creatorHandle — first stamper wins, so a later
    //       discovery on a different persona's machine can't claim someone else's collection.
    //   (b) Only stamp when the collection name actually contains the current persona's
    //       handle. Auto-discovery registers ALL collections on the server, including ones
    //       belonging to other personas; those names won't contain our handle, so we skip
    //       them. This means foreign collections stay unstamped → DB browser falls back to
    //       name-parse filter for them (which correctly hides them from the current persona).
    try {
        const meta = getCollectionMeta(collectionId);
        if (!meta?.creatorHandle) {
            const ctx = getContext();
            const handle = sanitizeHandleId(ctx?.name1);
            const idLower = String(collectionId).toLowerCase();
            if (idLower.includes(`_${handle}_`)) {
                setCollectionMeta(collectionId, { creatorHandle: handle });
                log.trace(`VectFox: Stamped creatorHandle="${handle}" on ${collectionId}`);
            }
        }
    } catch (e) {
        log.warn('VectFox: failed to stamp creatorHandle:', e?.message);
    }

    if (isNew) {
        saveSettingsDebounced(); // Persist to disk!
    }
}

/**
 * Return every registry entry plus its metadata, annotated with `isOwn` (does
 * the current persona own this collection?) and `isActive` (is it locked to
 * the current chat / character context?).
 *
 * Single source of truth for persona/superadmin filtering AND lock-state
 * derivation when iterating the registry. Callers narrow the result by
 * collection-id prefix and/or these flags as their UX requires — they should
 * NOT re-derive ownership themselves and should NOT call
 * isCollectionActiveForContext when iterating the listing.
 *
 * Calls registerCollection(key) for every entry (idempotent) to guarantee the
 * `creatorHandle` stamp exists before the ownership check, even when callers
 * bypass loadAllCollections().
 *
 * @param {object} settings - extension_settings.vectfox
 * @returns {Array<{
 *   registryKey: string,
 *   collectionId: string,
 *   backend: string,
 *   meta: object,
 *   isOwn: boolean,
 *   isActive: boolean
 * }>}
 */
export function getCollectionListing(settings) {
    const registry = getCollectionRegistry();
    if (!Array.isArray(registry)) return [];

    const isSuperadmin = settings?.superadmin === true;
    const ownHandle = isSuperadmin
        ? null
        : sanitizeHandleId(getContext()?.name1 || '').toLowerCase();

    // Snapshot active context once per listing call.
    const chatId = getCurrentChatId();
    const characterId = getCharacterLockKey(getContext());

    return registry.map(registryKey => {
        const parsed = parseRegistryKey(registryKey);
        const collectionId = parsed.collectionId || '';
        const backend = parsed.backend || '';

        // Idempotent: stamps creatorHandle on legacy entries.
        try { registerCollection(registryKey); } catch (_) {}

        const meta = getCollectionMeta(registryKey);

        let isOwn;
        if (isSuperadmin) {
            isOwn = true;
        } else if (meta.creatorHandle) {
            isOwn = String(meta.creatorHandle).toLowerCase() === ownHandle;
        } else {
            // No stamp yet — fall back to ID substring (handles registered
            // before the creatorHandle stamp logic existed).
            isOwn = collectionId.toLowerCase().includes(`_${ownHandle}_`);
        }

        // Lock state lives at the registry-key form — match the writer side.
        const isActive = isCollectionActiveForContext(registryKey, { chatId, characterId });

        return { registryKey, collectionId, backend, meta, isOwn, isActive };
    });
}

/**
 * Unregisters a collection from the registry
 * @param {string} collectionId Collection identifier (can be plain id or source:id format)
 */
export function unregisterCollection(collectionId) {
    const registry = getCollectionRegistry();
    const index = registry.indexOf(collectionId);
    if (index !== -1) {
        registry.splice(index, 1);
        log.verbose(`VectFox: Unregistered collection: ${collectionId}`);
        saveSettingsDebounced(); // Persist to disk!
    } else {
        log.verbose(`VectFox: Collection not found in registry: ${collectionId}`);
    }
}
