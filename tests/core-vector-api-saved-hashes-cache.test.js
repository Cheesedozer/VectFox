/**
 * Unit tests for core/core-vector-api.js's getSavedHashes(..., includeMetadata=true)
 * cache and single-call listChunks routing.
 *
 * Verifies:
 *  - single backend.listChunks call (no redundant double fetch)
 *  - registry-key prefixes ("qdrant:vf_...") are stripped and routed to the collection's backend
 *  - item.text and item.hash are preserved onto metadata (required by split-entry rejoin)
 *  - cache hit avoids network calls; concurrent calls dedupe to one in-flight fetch
 *  - hashes-only fallback when listChunks fails is NOT cached
 *  - includeMetadata=false stays uncached
 *  - every write path invalidates the collection's cache
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../../script.js', () => ({
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
}));

vi.mock('../../../../extensions.js', () => ({
    extension_settings: { vectfox: {} },
    modules: [],
}));

vi.mock('../core/providers.js', () => ({
    getModelFromSettings: () => 'test-model',
}));

const savedHashesSpy = vi.fn(async () => [1, 2, 3]);
const listChunksSpy = vi.fn(async () => ({
    items: [
        { hash: 1, text: 'text A', metadata: { name: 'A' } },
        { hash: 2, text: 'text B', metadata: { name: 'B' } },
        { hash: 3, text: 'text C', metadata: { name: 'C' } },
    ],
}));
const qdrantListChunksSpy = vi.fn(async () => ({
    items: [
        { hash: 101, text: 'Qdrant Part 1', metadata: { name: 'Entry', subChunkIndex: 0, subChunkTotal: 2 } },
    ],
}));

vi.mock('../backends/backend-manager.js', () => ({
    getBackend: vi.fn(async () => ({
        getSavedHashes: savedHashesSpy,
        listChunks: listChunksSpy,
        insertVectorItems: vi.fn(async () => {}),
        deleteVectorItems: vi.fn(async () => {}),
        purgeVectorIndex: vi.fn(async () => {}),
        purgeAllVectorIndexes: vi.fn(async () => {}),
        updateChunkText: vi.fn(async () => ({ ok: true })),
        updateChunkMetadata: vi.fn(async () => ({ ok: true })),
    })),
    getBackendForCollection: vi.fn(async (backendName) => (
        backendName === 'qdrant'
            ? { listChunks: qdrantListChunksSpy, getSavedHashes: savedHashesSpy }
            : { listChunks: listChunksSpy, getSavedHashes: savedHashesSpy }
    )),
    invalidateBackendHealth: vi.fn(),
    recordQuery: vi.fn(),
    recordInsert: vi.fn(),
    recordDelete: vi.fn(),
    recordError: vi.fn(),
}));

vi.mock('../core/reformat-store.js', () => ({
    invalidateAllVectorizedReformatCaches: vi.fn(),
}));

import {
    getSavedHashes,
    insertVectorItems,
    deleteVectorItems,
    purgeVectorIndex,
    purgeAllVectorIndexes,
    updateChunkText,
    updateChunkMetadata,
    clearSavedHashesMetaCache,
} from '../core/core-vector-api.js';

const settings = { vector_backend: 'standard', source: 'transformers' };

beforeEach(() => {
    vi.clearAllMocks();
    clearSavedHashesMetaCache();
    savedHashesSpy.mockImplementation(async () => [1, 2, 3]);
    listChunksSpy.mockImplementation(async () => ({
        items: [
            { hash: 1, text: 'text A', metadata: { name: 'A' } },
            { hash: 2, text: 'text B', metadata: { name: 'B' } },
            { hash: 3, text: 'text C', metadata: { name: 'C' } },
        ],
    }));
    qdrantListChunksSpy.mockImplementation(async () => ({
        items: [
            { hash: 101, text: 'Qdrant Part 1', metadata: { name: 'Entry', subChunkIndex: 0, subChunkTotal: 2 } },
        ],
    }));
    globalThis.toastr = { success: vi.fn(), error: vi.fn() };
});

function flushMicrotasks() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

describe('getSavedHashes(..., includeMetadata=true) — caching & routing', () => {
    it('fetches once via backend.listChunks, preserves text+hash, and serves subsequent calls from cache', async () => {
        const first = await getSavedHashes('col1', settings, true);
        expect(listChunksSpy).toHaveBeenCalledTimes(1);
        expect(savedHashesSpy).not.toHaveBeenCalled();
        expect(first).toEqual({
            hashes: [1, 2, 3],
            metadata: [
                { name: 'A', hash: 1, text: 'text A' },
                { name: 'B', hash: 2, text: 'text B' },
                { name: 'C', hash: 3, text: 'text C' },
            ],
        });

        const second = await getSavedHashes('col1', settings, true);
        expect(listChunksSpy).toHaveBeenCalledTimes(1);
        expect(second).toBe(first);
    });

    it('strips registry-key prefix and routes to the collection backend (fixes Qdrant split-entry rejoin)', async () => {
        const result = await getSavedHashes('qdrant:vf_document_qdrant_user_lore_123', settings, true);
        expect(qdrantListChunksSpy).toHaveBeenCalledTimes(1);
        expect(qdrantListChunksSpy).toHaveBeenCalledWith(
            'vf_document_qdrant_user_lore_123',
            settings,
            expect.objectContaining({ limit: 10000 }),
        );
        expect(result.hashes).toEqual([101]);
        expect(result.metadata[0]).toMatchObject({
            name: 'Entry',
            hash: 101,
            text: 'Qdrant Part 1',
            subChunkIndex: 0,
            subChunkTotal: 2,
        });
    });

    it('dedupes concurrent calls into a single in-flight fetch', async () => {
        let resolveList;
        listChunksSpy.mockImplementationOnce(() => new Promise(resolve => { resolveList = resolve; }));

        const p1 = getSavedHashes('col1', settings, true);
        const p2 = getSavedHashes('col1', settings, true);

        await flushMicrotasks();
        expect(listChunksSpy).toHaveBeenCalledTimes(1);

        resolveList({ items: [{ hash: 9, text: 'X text', metadata: { name: 'X' } }] });
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toBe(r2);
    });

    it('keeps separate cache entries per collection', async () => {
        await getSavedHashes('col1', settings, true);
        await getSavedHashes('col2', settings, true);
        expect(listChunksSpy).toHaveBeenCalledTimes(2);

        await getSavedHashes('col1', settings, true);
        await getSavedHashes('col2', settings, true);
        expect(listChunksSpy).toHaveBeenCalledTimes(2);
    });

    it('does not cache the hashes-only fallback when listChunks fails', async () => {
        listChunksSpy.mockRejectedValueOnce(new Error('plugin unavailable'));

        const first = await getSavedHashes('col1', settings, true);
        expect(first).toEqual([1, 2, 3]);
        expect(savedHashesSpy).toHaveBeenCalledTimes(1);

        listChunksSpy.mockResolvedValueOnce({ items: [{ hash: 1, text: 'A text', metadata: { name: 'A' } }] });
        const second = await getSavedHashes('col1', settings, true);
        expect(second).toEqual({ hashes: [1], metadata: [{ name: 'A', hash: 1, text: 'A text' }] });
    });

    it('the includeMetadata=false path is never cached — always calls the backend fresh', async () => {
        savedHashesSpy.mockImplementationOnce(async () => [1]).mockImplementationOnce(async () => [1, 2]);

        const first = await getSavedHashes('col1', settings, false);
        const second = await getSavedHashes('col1', settings, false);
        expect(first).toEqual([1]);
        expect(second).toEqual([1, 2]);
        expect(savedHashesSpy).toHaveBeenCalledTimes(2);
    });
});

describe('getSavedHashes(..., true) cache — invalidation on writes', () => {
    async function warmCache(collectionId = 'col1') {
        await getSavedHashes(collectionId, settings, true);
    }

    it('insertVectorItems invalidates the collection\'s cache', async () => {
        await warmCache('col1');
        listChunksSpy.mockClear();

        await insertVectorItems('col1', [{ hash: 1, text: 'x' }], settings);

        listChunksSpy.mockResolvedValueOnce({
            items: [
                { hash: 1, text: 'A', metadata: { name: 'A' } },
                { hash: 2, text: 'B', metadata: { name: 'B' } },
            ],
        });
        const result = await getSavedHashes('col1', settings, true);
        expect(listChunksSpy).toHaveBeenCalledTimes(1);
        expect(result.metadata).toHaveLength(2);
    });

    it('deleteVectorItems invalidates the collection\'s cache', async () => {
        await warmCache('col1');
        listChunksSpy.mockClear();

        await deleteVectorItems('col1', [1], settings);

        listChunksSpy.mockResolvedValueOnce({ items: [] });
        await getSavedHashes('col1', settings, true);
        expect(listChunksSpy).toHaveBeenCalledTimes(1);
    });

    it('purgeVectorIndex invalidates the collection\'s cache', async () => {
        await warmCache('col1');
        listChunksSpy.mockClear();

        await purgeVectorIndex('col1', settings);

        listChunksSpy.mockResolvedValueOnce({ items: [] });
        await getSavedHashes('col1', settings, true);
        expect(listChunksSpy).toHaveBeenCalledTimes(1);
    });

    it('purgeAllVectorIndexes invalidates every collection\'s cache', async () => {
        await warmCache('col1');
        await warmCache('col2');
        listChunksSpy.mockClear();

        await purgeAllVectorIndexes(settings);

        listChunksSpy.mockResolvedValue({ items: [] });
        await getSavedHashes('col1', settings, true);
        await getSavedHashes('col2', settings, true);
        expect(listChunksSpy).toHaveBeenCalledTimes(2);
    });

    it('updateChunkText invalidates the collection\'s cache', async () => {
        await warmCache('col1');
        listChunksSpy.mockClear();

        await updateChunkText('col1', 1, 'new text', settings);

        listChunksSpy.mockResolvedValueOnce({ items: [{ hash: 1, text: 'new text', metadata: { name: 'edited' } }] });
        const result = await getSavedHashes('col1', settings, true);
        expect(listChunksSpy).toHaveBeenCalledTimes(1);
        expect(result.metadata).toEqual([{ name: 'edited', hash: 1, text: 'new text' }]);
    });

    it('updateChunkMetadata invalidates the collection\'s cache', async () => {
        await warmCache('col1');
        listChunksSpy.mockClear();

        await updateChunkMetadata('col1', 1, { enabled: false }, settings);

        listChunksSpy.mockResolvedValueOnce({ items: [{ hash: 1, text: 't', metadata: { name: 'edited-meta' } }] });
        const result = await getSavedHashes('col1', settings, true);
        expect(listChunksSpy).toHaveBeenCalledTimes(1);
        expect(result.metadata).toEqual([{ name: 'edited-meta', hash: 1, text: 't' }]);
    });

    it('a write to one collection does not invalidate another collection\'s cache', async () => {
        await warmCache('col1');
        await warmCache('col2');
        listChunksSpy.mockClear();

        await insertVectorItems('col1', [{ hash: 1, text: 'x' }], settings);

        await getSavedHashes('col2', settings, true);
        expect(listChunksSpy).not.toHaveBeenCalled();
    });
});
