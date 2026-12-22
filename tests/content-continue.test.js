/**
 * Stopping a run and continuing it, with the real registry and metadata; only
 * the host and the vector database are fake.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
    settings: { vectfox: {} },
    character: 0,
    store: new Map(), // collectionId -> Map(hash -> text)
    insertLimit: Infinity,
    backends: [],
}));

vi.mock('../../../../extensions.js', () => ({
    extension_settings: h.settings,
    getContext: () => ({ name1: 'User', chat: [], characterId: h.character, characters: [{ avatar: 'aria.png' }, { avatar: 'bob.png' }] }),
}));
vi.mock('../../../../../script.js', () => ({
    getCurrentChatId: () => 'chat_1',
    getRequestHeaders: () => ({}),
    saveSettingsDebounced: vi.fn(),
    substituteParams: (s) => s,
    chat_metadata: {},
    characters: [],
}));
vi.mock('../../../../utils.js', () => ({
    getStringHash: (s) => [...String(s)].reduce((hash, c) => (hash * 31 + c.charCodeAt(0)) | 0, 7),
    uuidv4: () => 'uuid',
}));
vi.mock('../backends/backend-manager.js', () => ({ getBackend: async () => ({ pluginAvailable: true }) }));
vi.mock('../core/core-vector-api.js', () => ({
    purgeVectorIndex: vi.fn(async (id) => { h.store.delete(id); }),
    getSavedHashes: vi.fn(async (id) => [...(h.store.get(id)?.keys() ?? [])]),
    insertVectorItems: vi.fn(async (id, items, settings) => {
        h.backends.push(settings.vector_backend);
        if (!h.store.has(id)) h.store.set(id, new Map());
        items.forEach((item, i) => {
            if (i >= h.insertLimit) throw new Error('connection lost');
            h.store.get(id).set(item.hash, item.text);
        });
    }),
}));
vi.mock('../ui/progress-tracker.js', () => ({ progressTracker: new Proxy({}, { get: () => () => {} }) }));

import { vectorizeContent, continueVectorization, findUnfinishedCollection } from '../core/content-vectorization.js';
import { getCollectionListing } from '../core/collection-loader.js';
import { getCollectionLocks, getCollectionCharacterLocks } from '../core/collection-metadata.js';
import { saveReformatCache } from '../core/reformat-store.js';
import { getStringHash } from '../../../../utils.js';

const source = { type: 'paste', name: 'Bible', content: 'One.\n\nTwo.\n\nThree.' };
const settings = { vector_backend: 'qdrant', strategy: 'paragraph', keywordLevel: 'off', scope: 'character' };
const texts = (id) => [...h.store.get(id).values()];
const start = (over = {}) => vectorizeContent({ contentType: 'document', source, settings, ...over });
const find = (s = source, type = 'document') => findUnfinishedCollection(type, s, settings);
const resume = (over = {}) => continueVectorization(find(), { contentType: 'document', source, settings, ...over });

describe('continuing a stopped run', () => {
    beforeEach(async () => {
        globalThis.toastr = { info: vi.fn(), error: vi.fn(), warning: vi.fn(), success: vi.fn() };
        h.settings.vectfox = { vector_backend: 'qdrant' };
        h.character = 0;
        h.store.clear();
        h.backends = [];
        h.insertLimit = 1;
        await expect(start()).rejects.toThrow('connection lost');
        h.insertLimit = Infinity;
    });

    it('leaves a named, locked collection and finishes that one', async () => {
        const unfinished = find();
        expect(unfinished.meta).toMatchObject({ sourceName: 'Bible', contentType: 'document' });
        const id = unfinished.collectionId;
        expect(texts(id)).toEqual(['One.']);

        expect(await resume()).toMatchObject({ chunkCount: 2, collectionId: id });
        expect(texts(id)).toEqual(['One.', 'Two.', 'Three.']);
        const listing = getCollectionListing(h.settings.vectfox);
        expect(listing).toHaveLength(1);
        expect(listing[0].meta.chunkCount).toBe(3);
        expect(find()).toBeNull();
    });

    it('keeps the locks and the choices of the stopped run', async () => {
        const { registryKey, collectionId } = find();
        h.character = 1;
        h.settings.vectfox.vector_backend = 'standard';
        await resume({ settings: { vector_backend: 'standard', strategy: 'adaptive', chunkSize: 5000, scope: 'chat', keywordLevel: 'off' } });
        expect(texts(collectionId)).toHaveLength(3);
        expect(h.backends).toEqual(['qdrant', 'qdrant']);
        expect(getCollectionCharacterLocks(registryKey)).toEqual(['aria.png']);
        expect(getCollectionLocks(registryKey)).toEqual([]);
    });

    it('refuses when the content changed, instead of mixing two versions', async () => {
        const { collectionId } = find();
        await expect(resume({ source: { ...source, content: 'One.\n\nNew.' } })).rejects.toThrow('changed since this run was stopped');
        expect(texts(collectionId)).toEqual(['One.']);
        expect(find()).not.toBeNull();
    });

    it('finds nothing for other content', () => {
        expect(find({ ...source, name: 'Other' })).toBeNull();
        expect(find(source, 'lorebook')).toBeNull();
    });

    it('picks up a stopped Auto-Reformat run without accepting it again', async () => {
        const raw = { type: 'paste', name: 'Wiki', content: 'Raw.' };
        const sourceHash = getStringHash('Raw.');
        saveReformatCache(sourceHash, { chunks: [{ text: 'Entry A.' }, { text: 'Entry B.' }] });
        h.insertLimit = 1;
        await expect(start({ source: raw, settings: { ...settings, reformat: { accepted: true, sourceHash } } })).rejects.toThrow();
        h.insertLimit = Infinity;
        const unfinished = find(raw);
        await continueVectorization(unfinished, { contentType: 'document', source: raw, settings });
        expect(texts(unfinished.collectionId)).toEqual(['Entry A.', 'Entry B.']);
    });

    it('a replacement keeps the metadata of the old collection, not the open character', async () => {
        const { collectionId } = await start({ keepMeta: { displayName: 'Mine', enabled: false, lockedToCharacterIds: ['bob.png'], lockedToChatIds: ['c9'] } });
        const key = `qdrant:${collectionId}`;
        const entry = getCollectionListing(h.settings.vectfox).find(e => e.registryKey === key);
        expect(entry.meta).toMatchObject({ displayName: 'Mine', enabled: false, chunkCount: 3 });
        expect(getCollectionCharacterLocks(key)).toEqual(['bob.png']);
        expect(getCollectionLocks(key)).toEqual(['c9']);
    });
});
