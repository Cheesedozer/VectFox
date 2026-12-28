/**
 * Regression tests for DB-01 & DB-14:
 * - Custom displayName saved under registryKey ("qdrant:vf_...") is read back
 *   instead of snapping back to the raw machine ID.
 * - Documents, wikis, characters, lorebooks, and archives get clean readable
 *   fallback names when no custom displayName or sourceName is set.
 * - deleteCollection removes metadata stored at registryKey as well as bare ID.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockSettings = vi.hoisted(() => ({ vectfox: { collections: {}, vectfox_collection_registry: [] } }));
const mockContext = vi.hoisted(() => ({ chatId: null, name1: 'Cooper Flanders', name2: 'Alice' }));

vi.mock('../../../../extensions.js', () => ({
    extension_settings: mockSettings,
    getContext: () => mockContext,
}));
vi.mock('../../../../../script.js', () => ({
    characters: [{ name: 'Alice', chat: 'alice_chat_1' }],
    getRequestHeaders: () => ({}),
    saveSettingsDebounced: vi.fn(),
    getCurrentChatId: () => mockContext.chatId,
    chat_metadata: {},
}));
vi.mock('../backends/backend-manager.js', () => ({ getBackend: vi.fn(), resetBackendHealth: vi.fn() }));
vi.mock('../core/core-vector-api.js', () => ({
    getSavedHashes: vi.fn(async () => []),
    purgeVectorIndex: vi.fn(async () => {}),
}));

import {
    getCollectionDisplayName,
    prettifyCollectionSegment,
    deleteCollection,
} from '../core/collection-loader.js';
import { setCollectionMeta } from '../core/collection-metadata.js';

beforeEach(() => {
    mockSettings.vectfox = { collections: {}, vectfox_collection_registry: [] };
    mockContext.chatId = null;
});

describe('prettifyCollectionSegment', () => {
    it('strips backend tag, creator handle, and trailing epoch timestamp', () => {
        expect(
            prettifyCollectionSegment(
                'qdrant_cooper_flanders_rpg_world_building_v7_md_1783962454158',
                'cooper_flanders',
            ),
        ).toBe('rpg world building v7.md');
    });

    it('handles segments without a known creatorHandle', () => {
        expect(
            prettifyCollectionSegment('standard_sparked_earth_lore_1784051622938'),
        ).toBe('sparked earth lore');
    });
});

describe('getCollectionDisplayName', () => {
    it('reads custom displayName stored at registryKey before bare collectionId (DB-01)', () => {
        const bareId = 'vf_document_qdrant_cooper_flanders_rpg_world_building_v7_md_1783962454158';
        const regKey = `qdrant:${bareId}`;
        setCollectionMeta(regKey, { displayName: 'RPG World Building' });

        expect(
            getCollectionDisplayName(bareId, { type: 'document', rawId: bareId.replace('vf_document_', '') }, regKey),
        ).toBe('RPG World Building');
    });

    it('falls back to legacy displayName stored at bare collectionId', () => {
        const bareId = 'vf_document_qdrant_user_notes_1700000000000';
        const regKey = `qdrant:${bareId}`;
        setCollectionMeta(bareId, { displayName: 'Legacy Custom Name' });

        expect(
            getCollectionDisplayName(bareId, { type: 'document', rawId: 'qdrant_user_notes_1700000000000' }, regKey),
        ).toBe('Legacy Custom Name');
    });

    it('uses sourceName when no custom displayName is set', () => {
        const bareId = 'vf_lorebook_qdrant_user_world_1700000000000';
        const regKey = `qdrant:${bareId}`;
        setCollectionMeta(regKey, { sourceName: 'Sparked Earth Lorebook' });

        expect(
            getCollectionDisplayName(bareId, { type: 'lorebook', rawId: 'qdrant_user_world_1700000000000' }, regKey),
        ).toBe('Sparked Earth Lorebook');
    });

    it('prettifies document, character, and archive IDs instead of returning raw machine IDs', () => {
        const docId = 'vf_document_qdrant_cooper_flanders_rpg_world_building_v7_md_1783962454158';
        const docKey = `qdrant:${docId}`;
        setCollectionMeta(docKey, { creatorHandle: 'cooper_flanders' });

        expect(
            getCollectionDisplayName(docId, { type: 'document', rawId: docId.replace('vf_document_', '') }, docKey),
        ).toBe('rpg world building v7.md');

        const archId = 'vf_archiveevent_qdrant_user_tavern_arc_1783962454158';
        const archKey = `qdrant:${archId}`;
        setCollectionMeta(archKey, { creatorHandle: 'user' });
        expect(
            getCollectionDisplayName(archId, { type: 'archive_event', rawId: archId.replace('vf_archiveevent_', '') }, archKey),
        ).toBe('Archive: tavern arc');
    });
});

describe('deleteCollection metadata cleanup', () => {
    it('deletes metadata stored under registryKey as well as bare collectionId', async () => {
        const bareId = 'vf_document_qdrant_user_old_1700000000000';
        const regKey = `qdrant:${bareId}`;
        mockSettings.vectfox.vectfox_collection_registry = [regKey];
        mockSettings.vectfox.collections[regKey] = { displayName: 'Old Doc', enabled: true };
        mockSettings.vectfox.collections[bareId] = { displayName: 'Old Bare', enabled: true };

        const res = await deleteCollection(bareId, { vector_backend: 'qdrant' }, regKey);
        expect(res.success).toBe(true);
        expect(mockSettings.vectfox.collections[regKey]).toBeUndefined();
        expect(mockSettings.vectfox.collections[bareId]).toBeUndefined();
    });
});
