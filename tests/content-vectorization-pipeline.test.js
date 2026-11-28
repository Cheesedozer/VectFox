/**
 * Unit tests for Step 1.5 fixes in core/content-vectorization.js:
 * - Qdrant and Similharity-plugin Standard backends do NOT leak chunk keywords into settings.json via saveChunkMetadata
 * - Standard backend without plugin DOES call saveChunkMetadata
 * - continueMode with collectionIdOverride reuses the existing partial collection and skips already-saved hashes
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    insertVectorItems: vi.fn(async () => {}),
    getSavedHashes: vi.fn(async () => []),
    purgeVectorIndex: vi.fn(async () => {}),
    saveChunkMetadata: vi.fn(),
    setCollectionMeta: vi.fn(),
    setCollectionLock: vi.fn(),
    setCollectionCharacterLock: vi.fn(),
    registerCollection: vi.fn(),
    getBackend: vi.fn(async () => ({ pluginAvailable: true })),
    extension_settings: { vectfox: { vector_backend: 'qdrant' } },
}));

vi.mock('../../../../extensions.js', () => ({
    extension_settings: mocks.extension_settings,
    getContext: () => ({ chat: [], characterId: 0, characters: [{ avatar: 'char.png' }] }),
}));

vi.mock('../../../../../script.js', () => ({
    getCurrentChatId: () => 'chat_1',
    substituteParams: (s) => s,
    saveSettingsDebounced: vi.fn(),
}));

vi.mock('../../../../utils.js', () => ({
    getStringHash: (str) => {
        let h = 0;
        for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
        return h;
    },
    uuidv4: () => 'test-uuid',
}));

vi.mock('../core/core-vector-api.js', () => ({
    insertVectorItems: mocks.insertVectorItems,
    purgeVectorIndex: mocks.purgeVectorIndex,
    getSavedHashes: mocks.getSavedHashes,
}));

vi.mock('../core/collection-metadata.js', () => ({
    setCollectionMeta: mocks.setCollectionMeta,
    setCollectionLock: mocks.setCollectionLock,
    setCollectionCharacterLock: mocks.setCollectionCharacterLock,
    saveChunkMetadata: mocks.saveChunkMetadata,
    getCharacterLockKey: () => 'char.png',
}));

vi.mock('../core/collection-loader.js', () => ({
    registerCollection: mocks.registerCollection,
}));

vi.mock('../backends/backend-manager.js', () => ({
    getBackend: mocks.getBackend,
}));

vi.mock('../ui/progress-tracker.js', () => ({
    progressTracker: {
        show: vi.fn(),
        updateProgress: vi.fn(),
        updateCurrentItem: vi.fn(),
        updateChunks: vi.fn(),
        updateEmbeddingProgress: vi.fn(),
        complete: vi.fn(),
        addError: vi.fn(),
    },
}));

globalThis.toastr = {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
};

import { vectorizeContent } from '../core/content-vectorization.js';
import { getStringHash } from '../../../../utils.js';

describe('Step 1.5: vectorizeContent chunk-meta gating and continueMode collectionIdOverride', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.extension_settings.vectfox = { vector_backend: 'qdrant' };
        mocks.getBackend.mockResolvedValue({ pluginAvailable: true });
        mocks.getSavedHashes.mockResolvedValue([]);
    });

    it('does NOT call saveChunkMetadata on Qdrant (prevents settings.json bloat)', async () => {
        await vectorizeContent({
            contentType: 'document',
            source: { name: 'World Bible', content: 'Ironclad Agency defends New York City with Bulwark.' },
            settings: { vector_backend: 'qdrant', strategy: 'paragraph', keywordLevel: 'balanced', scope: 'character' },
        });
        expect(mocks.insertVectorItems).toHaveBeenCalledTimes(1);
        expect(mocks.saveChunkMetadata).not.toHaveBeenCalled();
    });

    it('does NOT call saveChunkMetadata on Standard backend when Similharity plugin is available', async () => {
        mocks.extension_settings.vectfox = { vector_backend: 'standard' };
        mocks.getBackend.mockResolvedValue({ pluginAvailable: true });

        await vectorizeContent({
            contentType: 'document',
            source: { name: 'World Bible', content: 'Ironclad Agency defends New York City with Bulwark.' },
            settings: { vector_backend: 'standard', strategy: 'paragraph', keywordLevel: 'balanced', scope: 'character' },
        });
        expect(mocks.saveChunkMetadata).not.toHaveBeenCalled();
    });

    it('DOES call saveChunkMetadata on Standard backend when Similharity plugin is unavailable', async () => {
        mocks.extension_settings.vectfox = { vector_backend: 'standard' };
        mocks.getBackend.mockResolvedValue({ pluginAvailable: false });

        await vectorizeContent({
            contentType: 'document',
            source: { name: 'World Bible', content: 'Ironclad Agency defends New York City with Bulwark.' },
            settings: { vector_backend: 'standard', strategy: 'paragraph', keywordLevel: 'balanced', scope: 'character' },
        });
        expect(mocks.saveChunkMetadata).toHaveBeenCalled();
    });

    it('reuses collectionIdOverride in continueMode and skips already-saved hashes', async () => {
        const p1 = 'First paragraph about Ironclad Agency.';
        const p2 = 'Second paragraph about Bulwark.';
        mocks.getSavedHashes.mockResolvedValue([getStringHash(p1)]);

        const result = await vectorizeContent({
            contentType: 'document',
            source: { name: 'World Bible', content: `${p1}\n\n${p2}` },
            settings: { vector_backend: 'qdrant', strategy: 'paragraph', scope: 'character', document_glossary_injection: false },
            continueMode: true,
            collectionIdOverride: 'vf_document_qdrant_user_world_bible_T123',
        });

        expect(result.collectionId).toBe('vf_document_qdrant_user_world_bible_T123');
        expect(mocks.getSavedHashes).toHaveBeenCalledWith('vf_document_qdrant_user_world_bible_T123', expect.any(Object));
        expect(mocks.insertVectorItems).toHaveBeenCalledTimes(1);
        const insertedItems = mocks.insertVectorItems.mock.calls[0][1];
        expect(insertedItems).toHaveLength(1);
        expect(insertedItems[0].text).toBe(p2);
    });
});
