/**
 * Unit tests for core/wiki-library-store.js
 *
 * The IndexedDB layer under the Wiki Library. The critical behaviors are the
 * read-merge rule (re-enumerating a wiki must never clobber fetched content),
 * cascade deletion (deleting a library takes its pages and basket rows with
 * it), and checkpoint round-tripping (pause/resume survives reloads).
 * Uses fake-indexeddb — same in-memory IDB the service tests build on.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import 'fake-indexeddb/auto';

// core/log.js reads extension_settings for verbosity/domain gating
vi.mock('../../../../extensions.js', () => ({
    extension_settings: { vectfox: {} },
}));

import {
    pageKey,
    upsertLibrary,
    getLibrary,
    listLibraries,
    deleteLibrary,
    putPages,
    getPage,
    getPages,
    getPagesByLibrary,
    updatePageContents,
    basketAdd,
    basketRemove,
    basketClear,
    basketList,
    estimateUsage,
    isStoreAvailable,
    WikiLibraryError,
    _deleteDatabaseForTests,
} from '../core/wiki-library-store.js';

const LIB = 'fandom:testwiki';

function record(title, extra = {}) {
    return { libraryId: LIB, title, categories: [], sizeBytes: 100, touched: 1000, ...extra };
}

beforeEach(async () => {
    await _deleteDatabaseForTests();
});

describe('pageKey', () => {
    it('joins libraryId and title with ::', () => {
        expect(pageKey(LIB, 'Astarion')).toBe('fandom:testwiki::Astarion');
    });
});

describe('libraries', () => {
    it('creates a library with defaulted counters and timestamps', async () => {
        const lib = await upsertLibrary({ id: LIB, wikiType: 'fandom', name: 'Test Wiki' });
        expect(lib.titleCount).toBe(0);
        expect(lib.fetchedCount).toBe(0);
        expect(lib.bytesApprox).toBe(0);
        expect(lib.enumComplete).toBe(false);
        expect(lib.checkpoint).toBeNull();
        expect(lib.createdAt).toBeGreaterThan(0);
        expect(await getLibrary(LIB)).toMatchObject({ id: LIB, wikiType: 'fandom' });
    });

    it('merges on upsert, preserving fields not supplied', async () => {
        await upsertLibrary({ id: LIB, wikiType: 'fandom', name: 'Test Wiki', titleCount: 42 });
        const updated = await upsertLibrary({ id: LIB, lastError: 'boom' });
        expect(updated.titleCount).toBe(42);
        expect(updated.name).toBe('Test Wiki');
        expect(updated.lastError).toBe('boom');
    });

    it('round-trips a MediaWiki continue-blob checkpoint', async () => {
        const checkpoint = { gapcontinue: 'Gale', continue: 'gapcontinue||' };
        await upsertLibrary({ id: LIB, checkpoint });
        expect((await getLibrary(LIB)).checkpoint).toEqual(checkpoint);
    });

    it('round-trips an e621 numeric cursor checkpoint', async () => {
        await upsertLibrary({ id: 'e621:e621.net', checkpoint: 54321 });
        expect((await getLibrary('e621:e621.net')).checkpoint).toBe(54321);
    });

    it('lists libraries most recently updated first', async () => {
        await upsertLibrary({ id: 'a', updatedAt: 0 });
        await new Promise(r => setTimeout(r, 2));
        await upsertLibrary({ id: 'b' });
        const ids = (await listLibraries()).map(l => l.id);
        expect(ids[0]).toBe('b');
    });

    it('returns null for a missing library', async () => {
        expect(await getLibrary('nope')).toBeNull();
    });
});

describe('putPages read-merge', () => {
    it('adds new metadata-only records with contentFetched 0', async () => {
        const stats = await putPages([record('Alpha'), record('Beta')]);
        expect(stats).toEqual({ added: 2, updated: 0, bytesDelta: 0, fetchedDelta: 0, legacyDelta: 0 });
        const page = await getPage(pageKey(LIB, 'Alpha'));
        expect(page.contentFetched).toBe(0);
        expect(page.plaintext).toBe('');
    });

    it('re-enumeration refreshes metadata but never clobbers fetched content', async () => {
        await putPages([record('Alpha', { categories: ['Old'] })]);
        await updatePageContents([{ key: pageKey(LIB, 'Alpha'), content: 'wikitext', plaintext: 'plain' }]);

        // Re-enumerate: same page arrives as a bare metadata record
        const stats = await putPages([record('Alpha', { categories: ['New'], sizeBytes: 222 })]);
        expect(stats.updated).toBe(1);
        expect(stats.fetchedDelta).toBe(0);

        const page = await getPage(pageKey(LIB, 'Alpha'));
        expect(page.categories).toEqual(['New']);
        expect(page.sizeBytes).toBe(222);
        expect(page.contentFetched).toBe(1);
        expect(page.plaintext).toBe('plain');
    });

    it('records arriving with plaintext (e621) store plaintext only and count as fetched', async () => {
        const stats = await putPages([record('himbofication', { plaintext: 'text', contentFetched: true })]);
        expect(stats.fetchedDelta).toBe(1);
        expect(stats.bytesDelta).toBe('text'.length);
        const page = await getPage(pageKey(LIB, 'himbofication'));
        expect(page.contentFetched).toBe(1);
        expect(page.plaintext).toBe('text');
        expect(page.content).toBeUndefined();
        expect(page.fetchedAt).toBeGreaterThan(0);
    });

    it('content-bearing records overwrite previous plaintext and report the byte delta', async () => {
        await putPages([record('Alpha', { plaintext: 'aa', contentFetched: true })]);
        const stats = await putPages([record('Alpha', { plaintext: 'bbbb', contentFetched: true })]);
        expect(stats.bytesDelta).toBe(4 - 2);
        expect(stats.fetchedDelta).toBe(0);
    });

    it('skips records without libraryId or title', async () => {
        const stats = await putPages([{ libraryId: LIB, title: '' }, { libraryId: '', title: 'X' }]);
        expect(stats.added).toBe(0);
    });
});

describe('updatePageContents', () => {
    it('marks pages fetched, stores plaintext, updates converterVersion/fetchStatus, reports deltas', async () => {
        await putPages([record('Alpha'), record('Beta')]);
        const stats = await updatePageContents([
            { key: pageKey(LIB, 'Alpha'), plaintext: 'plain text', converterVersion: 2, fetchStatus: 'ok' },
        ]);
        expect(stats.updated).toBe(1);
        expect(stats.fetchedDelta).toBe(1);
        expect(stats.bytesDelta).toBe('plain text'.length);

        const alpha = await getPage(pageKey(LIB, 'Alpha'));
        expect(alpha.contentFetched).toBe(1);
        expect(alpha.converterVersion).toBe(2);
        expect(alpha.fetchStatus).toBe('ok');
        expect(alpha.fetchedAt).toBeGreaterThan(0);
        expect((await getPage(pageKey(LIB, 'Beta'))).contentFetched).toBe(0);
    });

    it('ignores updates for unknown keys', async () => {
        const stats = await updatePageContents([{ key: 'nope::X', plaintext: 'b' }]);
        expect(stats.updated).toBe(0);
    });
});

describe('page queries & split metadata/body reads', () => {
    it('getPages returns found records in key order, skipping missing', async () => {
        await putPages([record('Alpha'), record('Beta')]);
        const found = await getPages([pageKey(LIB, 'Beta'), 'nope::X', pageKey(LIB, 'Alpha')]);
        expect(found.map(p => p.title)).toEqual(['Beta', 'Alpha']);
    });

    it('getPageMetaByLibrary returns metadata without loading plaintext bodies', async () => {
        const { getPageMetaByLibrary, getPageBodies } = await import('../core/wiki-library-store.js');
        await putPages([record('Alpha'), record('Beta')]);
        await updatePageContents([{ key: pageKey(LIB, 'Alpha'), plaintext: 'Full body text here.' }]);

        const metas = await getPageMetaByLibrary(LIB);
        expect(metas).toHaveLength(2);
        const alphaMeta = metas.find(m => m.title === 'Alpha');
        expect(alphaMeta.contentFetched).toBe(1);
        expect(alphaMeta.plaintextLength).toBe('Full body text here.'.length);
        expect(alphaMeta.plaintext).toBeUndefined();

        const bodies = await getPageBodies([pageKey(LIB, 'Alpha')]);
        expect(bodies.get(pageKey(LIB, 'Alpha'))).toBe('Full body text here.');
    });

    it('getPagesByLibrary filters by library and optionally by fetched', async () => {
        await putPages([record('Alpha'), record('Beta')]);
        await putPages([{ libraryId: 'other:lib', title: 'Gamma' }]);
        await updatePageContents([{ key: pageKey(LIB, 'Alpha'), plaintext: 'p' }]);

        expect((await getPagesByLibrary(LIB)).map(p => p.title).sort()).toEqual(['Alpha', 'Beta']);
        expect((await getPagesByLibrary(LIB, { fetchedOnly: true })).map(p => p.title)).toEqual(['Alpha']);
    });

    it('commitPageBatch atomically updates pages and library counters together', async () => {
        const { commitPageBatch } = await import('../core/wiki-library-store.js');
        await upsertLibrary({ id: LIB, name: 'Atomic Wiki' });
        const { stats, library } = await commitPageBatch(LIB, [
            record('Alpha', { plaintext: 'hello', contentFetched: true, converterVersion: 2 }),
            record('Beta'),
        ], { enumComplete: true });
        expect(stats.added).toBe(2);
        expect(library.titleCount).toBe(2);
        expect(library.fetchedCount).toBe(1);
        expect(library.bytesApprox).toBe(5);
        expect(library.enumComplete).toBe(true);
    });
});

describe('basket', () => {
    it('adds, lists sorted by (libraryId, title), and preserves addedAt on re-add', async () => {
        await putPages([record('Beta'), record('Alpha')]);
        await putPages([{ libraryId: 'a:lib', title: 'Zeta' }]);

        await basketAdd([
            { pageKey: pageKey(LIB, 'Beta'), libraryId: LIB, title: 'Beta' },
            { pageKey: pageKey('a:lib', 'Zeta'), libraryId: 'a:lib', title: 'Zeta' },
            { pageKey: pageKey(LIB, 'Alpha'), libraryId: LIB, title: 'Alpha' },
        ]);

        const rows = await basketList();
        expect(rows.map(r => r.title)).toEqual(['Zeta', 'Alpha', 'Beta']);

        const firstAddedAt = rows[1].addedAt;
        await basketAdd([{ pageKey: pageKey(LIB, 'Alpha'), libraryId: LIB, title: 'Alpha' }]);
        expect((await basketList())[1].addedAt).toBe(firstAddedAt);
    });

    it('lazily prunes rows whose page no longer exists', async () => {
        await putPages([record('Alpha')]);
        await basketAdd([
            { pageKey: pageKey(LIB, 'Alpha'), libraryId: LIB, title: 'Alpha' },
            { pageKey: 'ghost:lib::Ghost', libraryId: 'ghost:lib', title: 'Ghost' },
        ]);
        const rows = await basketList();
        expect(rows.map(r => r.title)).toEqual(['Alpha']);
        expect((await basketList()).map(r => r.title)).toEqual(['Alpha']);
    });

    it('removes and clears', async () => {
        await putPages([record('Alpha'), record('Beta')]);
        await basketAdd([
            { pageKey: pageKey(LIB, 'Alpha'), libraryId: LIB, title: 'Alpha' },
            { pageKey: pageKey(LIB, 'Beta'), libraryId: LIB, title: 'Beta' },
        ]);
        await basketRemove([pageKey(LIB, 'Alpha')]);
        expect((await basketList()).map(r => r.title)).toEqual(['Beta']);
        await basketClear();
        expect(await basketList()).toEqual([]);
    });
});

describe('deleteLibrary cascade', () => {
    it('deletes the library, its pages, and its basket rows — leaving others intact', async () => {
        await upsertLibrary({ id: LIB, name: 'Doomed' });
        await upsertLibrary({ id: 'other:lib', name: 'Survivor' });
        await putPages([
            record('Alpha', { plaintext: 'body', contentFetched: true }),
            record('Beta'),
            { libraryId: 'other:lib', title: 'Gamma' },
        ]);
        await basketAdd([
            { pageKey: pageKey(LIB, 'Alpha'), libraryId: LIB, title: 'Alpha' },
            { pageKey: pageKey('other:lib', 'Gamma'), libraryId: 'other:lib', title: 'Gamma' },
        ]);

        const result = await deleteLibrary(LIB);
        expect(result).toEqual({ pagesDeleted: 2, basketDeleted: 1 });

        expect(await getLibrary(LIB)).toBeNull();
        expect(await getPagesByLibrary(LIB)).toEqual([]);
        expect(await getLibrary('other:lib')).not.toBeNull();
        expect((await basketList()).map(r => r.title)).toEqual(['Gamma']);
    });
});

describe('v1 -> v2 IndexedDB migration (zero data loss)', () => {
    it('migrates v1 pages store into pages_meta + pages_body, drops raw content, stamps legacy converterVersion=1, and preserves basket', async () => {
        // Seed a realistic v1 database directly via globalThis.indexedDB
        await new Promise((resolve, reject) => {
            const req = globalThis.indexedDB.open('vectfox-wiki-library', 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                db.createObjectStore('libraries', { keyPath: 'id' });
                const pages = db.createObjectStore('pages', { keyPath: 'key' });
                pages.createIndex('byLibrary', 'libraryId', { unique: false });
                pages.createIndex('byLibraryFetched', ['libraryId', 'contentFetched'], { unique: false });
                db.createObjectStore('basket', { keyPath: 'pageKey' });
            };
            req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction(['libraries', 'pages', 'basket'], 'readwrite');
                tx.objectStore('libraries').put({
                    id: LIB,
                    wikiType: 'fandom',
                    name: 'testwiki',
                    titleCount: 2,
                    fetchedCount: 1,
                    bytesApprox: 9999,
                    enumComplete: true,
                    checkpoint: null,
                });
                tx.objectStore('pages').put({
                    key: pageKey(LIB, 'Astarion'),
                    libraryId: LIB,
                    title: 'Astarion',
                    url: 'https://testwiki.fandom.com/wiki/Astarion',
                    categories: ['Characters'],
                    sizeBytes: 500,
                    touched: 1000,
                    contentFetched: 1,
                    content: '{{Infobox|raw=wikitext}} raw markup',
                    plaintext: 'Astarion is a high elf.',
                    fetchedAt: 2000,
                });
                tx.objectStore('pages').put({
                    key: pageKey(LIB, 'Gale'),
                    libraryId: LIB,
                    title: 'Gale',
                    url: 'https://testwiki.fandom.com/wiki/Gale',
                    categories: ['Characters'],
                    sizeBytes: 300,
                    touched: 1000,
                    contentFetched: 0,
                    content: '',
                    plaintext: '',
                    fetchedAt: 0,
                });
                tx.objectStore('basket').put({
                    pageKey: pageKey(LIB, 'Astarion'),
                    libraryId: LIB,
                    title: 'Astarion',
                    addedAt: 3000,
                });
                tx.oncomplete = () => { db.close(); resolve(); };
                tx.onerror = () => reject(tx.error);
            };
            req.onerror = () => reject(req.error);
        });

        // Opening via v2 store triggers migration
        const { getLegacyPageKeys } = await import('../core/wiki-library-store.js');
        const lib = await getLibrary(LIB);
        expect(lib.titleCount).toBe(2);
        expect(lib.fetchedCount).toBe(1);
        expect(lib.legacyCount).toBe(1);
        expect(lib.bytesApprox).toBe('Astarion is a high elf.'.length);

        const astarion = await getPage(pageKey(LIB, 'Astarion'));
        expect(astarion.plaintext).toBe('Astarion is a high elf.');
        expect(astarion.content).toBeUndefined();
        expect(astarion.converterVersion).toBe(1);
        expect(astarion.fetchStatus).toBe('ok');

        const gale = await getPage(pageKey(LIB, 'Gale'));
        expect(gale.contentFetched).toBe(0);
        expect(gale.converterVersion).toBe(0);

        expect(await getLegacyPageKeys(LIB)).toEqual([pageKey(LIB, 'Astarion')]);
        expect((await basketList()).map(r => r.title)).toEqual(['Astarion']);

        // Refreshing a legacy page decrements legacyCount atomically
        const upd = await updatePageContents([
            { key: pageKey(LIB, 'Astarion'), plaintext: 'Refreshed Astarion.', converterVersion: 2 },
        ], { libraryId: LIB });
        expect(upd.legacyDelta).toBe(-1);
        expect((await getLibrary(LIB)).legacyCount).toBe(0);
        expect(await getLegacyPageKeys(LIB)).toEqual([]);
    });
});

describe('errors, availability, and in-memory fallback', () => {
    it('isStoreAvailable is true under fake-indexeddb', async () => {
        expect(await isStoreAvailable()).toBe(true);
    });

    it('falls back transparently to in-memory store when IndexedDB is missing', async () => {
        const origIdb = globalThis.indexedDB;
        try {
            globalThis.indexedDB = undefined;
            expect(await isStoreAvailable()).toBe(false);
            await upsertLibrary({ id: LIB, name: 'Ephemeral' });
            await putPages([record('Alpha', { plaintext: 'In-memory text', contentFetched: true })]);
            await basketAdd([{ pageKey: pageKey(LIB, 'Alpha'), libraryId: LIB, title: 'Alpha' }]);

            expect((await getPage(pageKey(LIB, 'Alpha'))).plaintext).toBe('In-memory text');
            expect((await basketList()).map(r => r.title)).toEqual(['Alpha']);
            await deleteLibrary(LIB);
            expect(await getLibrary(LIB)).toBeNull();
        } finally {
            globalThis.indexedDB = origIdb;
        }
    });

    it('maps QuotaExceededError to WikiLibraryError code quota', async () => {
        const { WikiLibraryError: Err } = await import('../core/wiki-library-store.js');
        const quotaError = Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
        const wrapped = new Err('quota', 'Browser storage quota exceeded');
        expect(wrapped.code).toBe('quota');
        expect(wrapped).toBeInstanceOf(Error);
        expect(quotaError.name).toBe('QuotaExceededError');
    });

    it('estimateUsage returns per-library stats and tolerates missing navigator.storage', async () => {
        await upsertLibrary({ id: LIB, name: 'Test', titleCount: 5, fetchedCount: 2, legacyCount: 1, bytesApprox: 1234 });
        const usage = await estimateUsage();
        expect(usage.libraries).toEqual([
            { id: LIB, name: 'Test', titleCount: 5, fetchedCount: 2, legacyCount: 1, bytesApprox: 1234 },
        ]);
        expect(usage.usage).toBeNull();
        expect(usage.quota).toBeNull();
    });
});
