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
    getCollectionMeta: vi.fn(() => ({})),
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
    getCollectionMeta: mocks.getCollectionMeta,
    setCollectionMeta: mocks.setCollectionMeta,
    setCollectionLock: mocks.setCollectionLock,
    setCollectionCharacterLock: mocks.setCollectionCharacterLock,
    saveChunkMetadata: mocks.saveChunkMetadata,
    getCharacterLockKey: () => 'char.png',
}));

vi.mock('../core/collection-loader.js', () => ({
    registerCollection: mocks.registerCollection,
    getCollectionListing: vi.fn(() => []),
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
import { progressTracker } from '../ui/progress-tracker.js';
import { saveReformatCache, getReformatCache } from '../core/reformat-store.js';

describe('Step 1.5: vectorizeContent chunk-meta gating and continueMode collectionIdOverride', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.extension_settings.vectfox = { vector_backend: 'qdrant' };
        mocks.getBackend.mockResolvedValue({ pluginAvailable: true });
        mocks.getSavedHashes.mockResolvedValue([]);
    });

    it('does NOT call saveChunkMetadata on Qdrant (prevents settings.json bloat)', async () => {
        mocks.getBackend.mockRejectedValue(new Error('down')); // plugin state unknown: Qdrant alone decides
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

describe('vectorizeContent', () => {
    const ID = 'vf_document_qdrant_user_bible_T1';
    const KEY = `qdrant:${ID}`;
    const run = ({ settings, source, ...rest } = {}) => vectorizeContent({
        contentType: 'document',
        source: { type: 'paste', name: 'Bible', content: 'First part.\n\nSecond part.', ...source },
        settings: { vector_backend: 'qdrant', strategy: 'paragraph', keywordLevel: 'off', ...settings },
        collectionIdOverride: ID,
        ...rest,
    });
    const inserted = () => mocks.insertVectorItems.mock.calls[0][1];
    const texts = () => inserted().map(c => c.text);

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.extension_settings.vectfox = { vector_backend: 'qdrant' };
        mocks.getBackend.mockResolvedValue({ pluginAvailable: true });
        mocks.getSavedHashes.mockResolvedValue([]);
        mocks.insertVectorItems.mockResolvedValue(undefined);
    });

    it('names and registers the collection before inserting, and marks it finished after', async () => {
        const result = await run();
        expect(result).toEqual({ success: true, chunkCount: 2, collectionId: ID });
        expect(texts()).toEqual(['First part.', 'Second part.']);
        expect(mocks.setCollectionMeta).toHaveBeenCalledWith(KEY, expect.objectContaining({
            contentType: 'document', sourceName: 'Bible', sourceType: 'paste', scope: 'character',
        }));
        expect(mocks.setCollectionMeta).toHaveBeenLastCalledWith(KEY, { chunkCount: 2, unfinished: null });
        expect(mocks.registerCollection).toHaveBeenCalledWith(KEY);
        expect(mocks.registerCollection.mock.invocationCallOrder[0]).toBeLessThan(mocks.insertVectorItems.mock.invocationCallOrder[0]);
        expect(progressTracker.complete).toHaveBeenCalledWith(true, 'Vectorized 2 chunks');
    });

    it.each([
        ['character', 'setCollectionCharacterLock', 'char.png'],
        [undefined, 'setCollectionCharacterLock', 'char.png'],
        ['chat', 'setCollectionLock', 'chat_1'],
    ])('scope %s: locks the collection before inserting', async (scope, setter, lock) => {
        await run({ settings: { scope } });
        expect(mocks[setter]).toHaveBeenCalledWith(KEY, lock);
        expect(mocks[setter].mock.invocationCallOrder[0]).toBeLessThan(mocks.insertVectorItems.mock.invocationCallOrder[0]);
    });

    it('locks nothing for a global collection', async () => {
        await run({ settings: { scope: 'global' } });
        expect(mocks.setCollectionLock).not.toHaveBeenCalled();
        expect(mocks.setCollectionCharacterLock).not.toHaveBeenCalled();
    });

    it('spells out acronyms in documents unless that is switched off', async () => {
        const source = { content: 'The Federal Hero Oversight Bureau (FHOB) rules.\n\nFHOB is severe.' };
        await run({ source });
        expect(texts()[1]).toContain('Federal Hero Oversight Bureau');
        mocks.insertVectorItems.mockClear();
        await run({ source, settings: { document_glossary_injection: false } });
        expect(texts()[1]).toBe('FHOB is severe.');
    });

    it('reports lorebook entries it left out', async () => {
        const entries = [{ uid: 1, comment: 'A', content: 'Text.' }, { uid: 2, comment: 'B', content: ' ' }];
        const result = await run({ contentType: 'lorebook', source: { type: 'file', entries }, settings: { strategy: 'per_entry' } });
        expect(result).toMatchObject({ chunkCount: 1, totalEntries: 2, skippedEmpty: 1, skippedCleaned: 0 });
        expect(progressTracker.complete).toHaveBeenCalledWith(true, 'Vectorized 1 chunks (1 skipped: 1 empty)');
    });

    it('refuses chat, unknown types and unknown sources', async () => {
        await expect(run({ contentType: 'nope' })).rejects.toThrow('Unknown content type');
        await expect(run({ contentType: 'chat', collectionIdOverride: null })).rejects.toThrow('chat');
        await expect(run({ source: { type: 'nope', content: '' } })).rejects.toThrow('Unknown source type');
        expect(mocks.insertVectorItems).not.toHaveBeenCalled();
    });

    describe('accepted Auto-Reformat result', () => {
        const content = 'Raw text.';
        const accept = (sourceHash = getStringHash(content)) => ({ source: { content }, settings: { reformat: { accepted: true, sourceHash } } });
        beforeEach(() => saveReformatCache(getStringHash(content), { chunks: [{ text: 'Written entry.', metadata: { entry_type: 'npc', name: 'Aria' } }] }));

        it('is used instead of splitting the text, and linked to the collection', async () => {
            await run(accept());
            expect(texts()).toEqual(['Written entry.']);
            expect(getReformatCache(getStringHash(content)).vectorizedInto).toEqual([ID]);
        });

        it('is ignored when the content changed or the result is gone', async () => {
            await run({ ...accept(), source: { content: 'Edited text.' } });
            expect(texts()).toEqual(['Edited text.']);
            mocks.insertVectorItems.mockClear();
            await run({ ...accept(getStringHash('Other.')), source: { content: 'Other.' } });
            expect(texts()).toEqual(['Other.']);
        });
    });

    describe('continue', () => {
        it('writes nothing when every chunk is stored', async () => {
            mocks.getSavedHashes.mockResolvedValue(['First part.', 'Second part.'].map(getStringHash));
            expect(await run({ continueMode: true })).toEqual({ success: true, chunkCount: 0, collectionId: ID });
            expect(mocks.insertVectorItems).not.toHaveBeenCalled();
            expect(mocks.setCollectionMeta.mock.calls).toEqual([[KEY, { chunkCount: 2, unfinished: null }]]);
        });

        it('inserts everything when the stored chunks can\'t be read', async () => {
            mocks.getSavedHashes.mockRejectedValue(new Error('offline'));
            expect((await run({ continueMode: true })).chunkCount).toBe(2);
        });
    });

    describe('stopping and failing', () => {
        it('stops before the insert', async () => {
            const controller = new AbortController();
            controller.abort();
            await expect(run({ abortSignal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
            expect(mocks.insertVectorItems).not.toHaveBeenCalled();
            expect(progressTracker.complete).toHaveBeenCalledWith(false, 'Stopped by user');
        });

        it('stops between insert batches', async () => {
            const controller = new AbortController();
            mocks.insertVectorItems.mockImplementation(async (_id, _items, _settings, onProgress) => {
                onProgress(1, 2);
                controller.abort();
                onProgress(2, 2);
            });
            await expect(run({ abortSignal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
            expect(progressTracker.updateEmbeddingProgress).toHaveBeenCalledTimes(1);
        });

        it('reports a failed insert and leaves the collection marked unfinished', async () => {
            mocks.insertVectorItems.mockRejectedValue(new Error('disk full'));
            await expect(run()).rejects.toThrow('disk full');
            expect(progressTracker.complete).toHaveBeenCalledWith(false, 'Vectorization failed');
            expect(mocks.setCollectionMeta).toHaveBeenCalledTimes(1);
            expect(mocks.setCollectionMeta.mock.calls[0][1].unfinished).toBeTruthy();
        });

        it('still tries the insert when the backend check fails', async () => {
            mocks.getBackend.mockRejectedValue(new Error('down'));
            expect((await run()).chunkCount).toBe(2);
        });
    });

    describe('regressions', () => {
        it.each(['document', 'url', 'wiki', 'youtube'])('stores nothing when a %s is empty or cleaned to nothing', async (contentType) => {
            for (const content of ['', '   ']) {
                await expect(run({ contentType, source: { type: contentType === 'document' ? 'paste' : contentType, content } })).rejects.toThrow('Nothing to vectorize');
            }
            expect(mocks.insertVectorItems).not.toHaveBeenCalled();
            expect(mocks.setCollectionMeta).not.toHaveBeenCalled();
        });

        it('names a web page after its title', async () => {
            await run({ contentType: 'url', source: { type: 'url', name: undefined, title: 'My page', url: 'http://x.y' } });
            expect(mocks.setCollectionMeta.mock.calls[0][1].sourceName).toBe('My page');
            expect(inserted()[0].metadata.sourceName).toBe('My page');
        });

        it('treats a stop wrapped in another error as a stop, without an error notice', async () => {
            const controller = new AbortController();
            mocks.insertVectorItems.mockImplementation(async () => {
                controller.abort('user-stop');
                throw new Error('2/2 parallel inserts in wave failed — first failure: Error: user-stop');
            });
            await expect(run({ abortSignal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
            expect(progressTracker.complete).toHaveBeenCalledWith(false, 'Stopped by user');
            expect(toastr.error).not.toHaveBeenCalled();
        });
    });
});
