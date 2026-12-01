/**
 * Unit tests for core/wiki-library-service.js
 *
 * End-to-end over fake-indexeddb + fetch mocks + JSDOM DOMParser:
 *   - connectWiki (auto-detection, siteinfo, suggestedTitle)
 *   - searchLive (MediaWiki cache hydration without writing unselected hits, e621 auto-persist)
 *   - saveAndAddToBasket (persists live hits & protects already-fetched bodies)
 *   - browseCategories & getCategoryPages
 *   - startTitleIndex / resumeTitleIndex (Stop & Keep, hard cancel, busy guard, e621 walk)
 *   - fetchContentForKeys & refreshLegacyPages (action=parse, skipping cached, upgrading v1)
 *   - basket + materializeBasket (deterministic order, redirect canonical dedup, missing count)
 *   - removeLibrary cascade & deriveLibraryIdentity
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import 'fake-indexeddb/auto';

const TestDOMParser = new JSDOM().window.DOMParser;

vi.mock('../../../../extensions.js', () => ({
    extension_settings: { vectfox: {} },
}));
vi.mock('../../../../utils.js', () => ({
    getStringHash: (str) => {
        let hash = 0;
        for (let i = 0; i < String(str).length; i++) {
            hash = ((hash << 5) - hash + String(str).charCodeAt(i)) | 0;
        }
        return hash;
    },
}));

let svc, store, scraper;

beforeEach(async () => {
    vi.resetModules();
    vi.restoreAllMocks();
    vi.stubGlobal('DOMParser', TestDOMParser);
    store = await import('../core/wiki-library-store.js');
    await store._deleteDatabaseForTests();
    scraper = await import('../core/wiki-scraper.js');
    Object.assign(scraper.WIKI_SCRAPER_TIMINGS, {
        enumDelayMs: 0,
        batchDelayMs: 0,
        parseDelayMs: 0,
        rateLimitDefaultMs: 0,
        rateLimitMaxDelayMs: 0,
        discoverTimeoutMs: 1000,
        e621DelayMs: 0,
    });
    svc = await import('../core/wiki-library-service.js');
});

afterEach(() => {
    vi.unstubAllGlobals();
});

function jsonResponse(body) {
    return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => body,
    };
}

const SITEINFO = {
    query: {
        general: { sitename: 'Test Wiki' },
        statistics: { articles: 3 },
        namespaces: { 0: { id: 0, content: '' } },
    },
};

function gpage(pageid, title, length = 100) {
    return {
        pageid,
        ns: 0,
        title,
        length,
        touched: '2024-01-01T00:00:00Z',
        fullurl: `https://testwiki.fandom.com/wiki/${title}`,
    };
}

function installMediaWikiMock({ gate, redirects = {}, missing = new Set() } = {}) {
    const fetchMock = vi.fn(async (url) => {
        const params = new URL(url).searchParams;
        if (params.get('meta') === 'siteinfo') {
            return jsonResponse(SITEINFO);
        }
        if (params.get('generator') === 'allpages') {
            if (params.get('gapcontinue') === 'Gamma') {
                if (gate) await gate.promise;
                return jsonResponse({ query: { pages: { 3: gpage(3, 'Gamma', 55) } } });
            }
            return jsonResponse({
                continue: { gapcontinue: 'Gamma', continue: 'gapcontinue||' },
                query: { pages: { 1: gpage(1, 'Alpha'), 2: gpage(2, 'Beta') } },
            });
        }
        if (params.get('action') === 'parse') {
            const page = params.get('page');
            if (missing.has(page)) {
                return jsonResponse({ error: { code: 'missingtitle', info: 'Missing' } });
            }
            const resolved = redirects[page] ?? page;
            return jsonResponse({
                parse: {
                    title: resolved,
                    text: { '*': `<div class="mw-parser-output"><p><b>${resolved}</b> body text</p></div>` },
                    categories: [{ '*': 'Characters' }, { '*': 'Hidden_cat', hidden: '' }],
                },
            });
        }
        throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

const LIB = 'fandom:testwiki';

describe('startTitleIndex / resumeTitleIndex', () => {
    it('indexes titles fast, persists checkpoints, updates the local index, and completes', async () => {
        installMediaWikiMock();
        const added = [];
        const libraryEvents = [];
        svc.on('pages-added', (e) => added.push(e.records.map(r => r.title)));
        svc.on('library-updated', (e) => e.library && libraryEvents.push({ checkpoint: e.library.checkpoint, enumComplete: e.library.enumComplete }));

        const { library: connected } = await svc.connectWiki('https://testwiki.fandom.com');
        const result = await svc.startTitleIndex(connected.id);

        expect(result).toMatchObject({ libraryId: LIB, count: 3, stopped: false, complete: true });
        expect(added).toEqual([['Alpha', 'Beta'], ['Gamma']]);

        const library = await svc.getLibrary(LIB);
        expect(library).toMatchObject({
            wikiType: 'fandom',
            apiUrl: 'https://testwiki.fandom.com/api.php',
            name: 'Test Wiki',
            titleCount: 3,
            fetchedCount: 0,
            enumComplete: true,
            checkpoint: null,
        });

        expect(libraryEvents.some(e =>
            e.checkpoint?.continue?.gapcontinue === 'Gamma' && e.enumComplete === false)).toBe(true);

        const { keys } = await svc.search({ query: '/^gam/i' });
        expect(keys).toEqual([store.pageKey(LIB, 'Gamma')]);
    });

    it('Stop & Keep persists a checkpoint and resumeTitleIndex finishes without duplicates', async () => {
        installMediaWikiMock();
        const { library: connected } = await svc.connectWiki('https://testwiki.fandom.com');
        const off = svc.on('pages-added', () => {
            svc.stopAndKeep();
            off();
        });

        const stopped = await svc.startTitleIndex(connected.id);
        expect(stopped).toMatchObject({ count: 2, stopped: true, complete: false });

        let library = await svc.getLibrary(LIB);
        expect(library.enumComplete).toBe(false);
        expect(library.titleCount).toBe(2);

        const resumed = await svc.resumeTitleIndex(LIB);
        expect(resumed).toMatchObject({ count: 1, stopped: false, complete: true });

        library = await svc.getLibrary(LIB);
        expect(library.titleCount).toBe(3);
        expect(library.enumComplete).toBe(true);
    });

    it('hard cancel throws aborted but keeps batches persisted before the abort', async () => {
        installMediaWikiMock();
        const { library: connected } = await svc.connectWiki('https://testwiki.fandom.com');
        const off = svc.on('pages-added', () => {
            svc.cancelHard();
            off();
        });

        await expect(svc.startTitleIndex(connected.id)).rejects.toMatchObject({ code: 'aborted' });
        expect((await store.getPagesByLibrary(LIB)).map(p => p.title).sort()).toEqual(['Alpha', 'Beta']);
        expect(svc.getActiveTask()).toBeNull();
    });

    it('rejects a second task while one is running (busy), then completes the first', async () => {
        let release;
        const gate = { promise: new Promise(r => { release = r; }) };
        installMediaWikiMock({ gate });
        const { library: connected } = await svc.connectWiki('https://testwiki.fandom.com');

        const firstBatch = new Promise(resolve => {
            const off = svc.on('pages-added', () => { off(); resolve(); });
        });
        const running = svc.startTitleIndex(connected.id);
        await firstBatch;

        await expect(svc.resumeTitleIndex(LIB)).rejects.toMatchObject({ code: 'busy' });

        release();
        const result = await running;
        expect(result.complete).toBe(true);
    });

    it('e621 startTitleIndex persists cursor checkpoints and stores pages born content-fetched', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => jsonResponse([
            { id: 100, title: 'himbofication', body: 'A tag.', is_deleted: false, category_id: 0 },
            { id: 99, title: 'renamon', body: 'A character.', is_deleted: false, category_id: 4 },
        ])));
        const { library } = await svc.connectWiki('https://e621.net');
        const res = await svc.startTitleIndex(library.id);
        expect(res).toMatchObject({ libraryId: 'e621:e621.net', count: 2, complete: true });

        const updated = await svc.getLibrary(library.id);
        expect(updated.fetchedCount).toBe(2);
        expect(updated.enumComplete).toBe(true);
    });
});

describe('fetchContentForKeys & refreshLegacyPages', () => {
    it('fetches content for selected pages via action=parse, skips cached, and updates full-text index', async () => {
        const fetchMock = installMediaWikiMock();
        const { library } = await svc.connectWiki('https://testwiki.fandom.com');
        await svc.startTitleIndex(library.id);

        const keys = [store.pageKey(LIB, 'Alpha'), store.pageKey(LIB, 'Gamma')];
        const result = await svc.fetchContentForKeys(keys);
        expect(result).toEqual({ fetched: 2, stopped: false });

        const alpha = await store.getPage(store.pageKey(LIB, 'Alpha'));
        expect(alpha.contentFetched).toBe(1);
        expect(alpha.converterVersion).toBe(2);
        expect(alpha.plaintext).toBe('Alpha body text');
        expect(alpha.categories).toEqual(['Characters']);

        const callsBefore = fetchMock.mock.calls.length;
        const again = await svc.fetchContentForKeys([store.pageKey(LIB, 'Alpha')]);
        expect(again).toEqual({ fetched: 0, stopped: false });
        expect(fetchMock.mock.calls.length).toBe(callsBefore);

        const { keys: hits } = await svc.search({ query: 'body text', mode: 'fulltext' });
        expect(hits.sort()).toEqual(keys.sort());
    });

    it('refreshLegacyPages upgrades only converterVersion=1 pages', async () => {
        installMediaWikiMock();
        const { library } = await svc.connectWiki('https://testwiki.fandom.com');
        await svc.startTitleIndex(library.id);

        await store.updatePageContents([
            { key: store.pageKey(LIB, 'Alpha'), plaintext: 'Legacy Alpha', converterVersion: 1 },
            { key: store.pageKey(LIB, 'Beta'), plaintext: 'Current Beta', converterVersion: 2 },
        ], { libraryId: LIB });

        expect((await svc.getLibrary(LIB)).legacyCount).toBe(1);
        const res = await svc.refreshLegacyPages(LIB);
        expect(res).toEqual({ fetched: 1, stopped: false });
        expect((await svc.getLibrary(LIB)).legacyCount).toBe(0);
        expect((await store.getPage(store.pageKey(LIB, 'Alpha'))).plaintext).toBe('Alpha body text');
        expect((await store.getPage(store.pageKey(LIB, 'Beta'))).plaintext).toBe('Current Beta');
    });
});

describe('isResumable & estimateTitleIndex', () => {
    it('evaluates resumable state accurately', () => {
        expect(svc.isResumable(null)).toBe(false);
        expect(svc.isResumable({ enumComplete: true, checkpoint: null, titleCount: 10 })).toBe(false);
        expect(svc.isResumable({ enumComplete: false, checkpoint: { nsIndex: 0, continue: { gapcontinue: 'X' } }, titleCount: 0 })).toBe(true);
        expect(svc.isResumable({ enumComplete: false, checkpoint: null, titleCount: 50 })).toBe(true);
        expect(svc.isResumable({ enumComplete: false, checkpoint: null, titleCount: 0 })).toBe(false);
    });

    it('estimateTitleIndex reports MediaWiki and e621 walk costs', async () => {
        await store.upsertLibrary({ id: 'fandom:big', wikiType: 'fandom', articleCount: 5000, titleCount: 0 });
        const mwEst = await svc.estimateTitleIndex('fandom:big');
        expect(mwEst.requests).toBe(10);

        const e6Est = await svc.estimateTitleIndex('e621:e621.net');
        expect(e6Est.requests).toBeGreaterThan(300);
    });
});

describe('connectWiki, searchLive, saveAndAddToBasket, browseCategories', () => {
    it('connectWiki auto-detects Fandom/MediaWiki/e621, stores siteinfo, and extracts suggestedTitle', async () => {
        vi.stubGlobal('fetch', vi.fn(async (url) => {
            if (url.includes('meta=siteinfo')) {
                return jsonResponse({
                    query: {
                        general: { sitename: 'BG3 Wiki' },
                        statistics: { articles: 14200 },
                        namespaces: { 0: { id: 0, content: '' }, 3000: { id: 3000, content: '' } },
                    },
                });
            }
            throw new Error(`Unexpected ${url}`);
        }));

        const mw = await svc.connectWiki('https://bg3.wiki/wiki/Shadowheart');
        expect(mw.suggestedTitle).toBe('Shadowheart');
        expect(mw.library).toMatchObject({
            id: 'mediawiki:bg3.wiki',
            wikiType: 'mediawiki',
            name: 'BG3 Wiki',
            articleCount: 14200,
            contentNamespaces: [0, 3000],
        });

        const e6 = await svc.connectWiki('https://e926.net/wiki_pages/renamon');
        expect(e6.suggestedTitle).toBe('renamon');
        expect(e6.library).toMatchObject({
            id: 'e621:e926.net',
            wikiType: 'e621',
            name: 'e926-wiki',
        });
    });

    it('searchLive hydrates MediaWiki hits with cache state without writing unselected hits, and saveAndAddToBasket persists selected hits', async () => {
        vi.stubGlobal('fetch', vi.fn(async (url) => {
            const params = new URL(url).searchParams;
            if (params.get('meta') === 'siteinfo') {
                return jsonResponse({ query: { general: { sitename: 'BG3 Wiki' }, statistics: { articles: 500 } } });
            }
            if (params.get('generator') === 'prefixsearch') {
                return jsonResponse({
                    query: {
                        pages: {
                            1: { pageid: 1, title: 'Gale', index: 1, fullurl: 'https://bg3.wiki/wiki/Gale', length: 900 },
                            2: { pageid: 2, title: 'Gale Ending', index: 2, fullurl: 'https://bg3.wiki/wiki/Gale_Ending', length: 300 },
                        },
                    },
                });
            }
            if (params.get('generator') === 'search') {
                return jsonResponse({ query: { pages: {} } });
            }
            throw new Error(`Unexpected ${url}`);
        }));

        const { library } = await svc.connectWiki('https://bg3.wiki');
        await store.putPages([{
            libraryId: library.id,
            title: 'Gale',
            plaintext: 'Cached body',
            contentFetched: true,
            converterVersion: 2,
        }]);

        const hits = await svc.searchLive(library.id, 'Gale');
        expect(hits).toHaveLength(2);
        expect(hits[0]).toMatchObject({ title: 'Gale', contentFetched: 1, converterVersion: 2 });
        expect(hits[1]).toMatchObject({ title: 'Gale Ending', contentFetched: 0 });
        expect(await store.getPage(store.pageKey(library.id, 'Gale Ending'))).toBeNull();

        await svc.saveAndAddToBasket(library.id, hits);
        expect((await svc.getBasket()).map(r => r.title)).toEqual(['Gale', 'Gale Ending']);
        expect((await store.getPage(store.pageKey(library.id, 'Gale'))).plaintext).toBe('Cached body');
        expect((await store.getPage(store.pageKey(library.id, 'Gale Ending'))).contentFetched).toBe(0);
    });

    it('searchLive on e621 auto-persists returned bodies into cache', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => jsonResponse([
            { id: 7, title: 'renamon', body: 'A fox digimon.', is_deleted: false, category_id: 4 },
        ])));
        const { library } = await svc.connectWiki('https://e621.net');
        const hits = await svc.searchLive(library.id, 'renamon');
        expect(hits).toHaveLength(1);
        expect(hits[0]).toMatchObject({ title: 'renamon', contentFetched: 1, converterVersion: 2 });
        expect((await store.getPage(store.pageKey(library.id, 'renamon'))).plaintext).toBe('A fox digimon.');
    });

    it('browseCategories and getCategoryPages work for MediaWiki and return empty on e621', async () => {
        vi.stubGlobal('fetch', vi.fn(async (url) => {
            const params = new URL(url).searchParams;
            if (params.get('meta') === 'siteinfo') {
                return jsonResponse({ query: { general: { sitename: 'Test' } } });
            }
            if (params.get('list') === 'allcategories') {
                return jsonResponse({ query: { allcategories: [{ '*': 'Companions', pages: 2 }] } });
            }
            if (params.get('generator') === 'categorymembers') {
                return jsonResponse({ query: { pages: { 1: { pageid: 1, title: 'Astarion', fullurl: 'https://t/wiki/Astarion', length: 200 } } } });
            }
            throw new Error(`Unexpected ${url}`);
        }));

        const { library: mw } = await svc.connectWiki('https://t.fandom.com');
        expect(await svc.browseCategories(mw.id, 'C')).toEqual([{ name: 'Companions', pages: 2 }]);
        const members = await svc.getCategoryPages(mw.id, 'Companions');
        expect(members.pages.map(p => p.title)).toEqual(['Astarion']);

        const { library: e6 } = await svc.connectWiki('https://e621.net');
        expect(await svc.browseCategories(e6.id)).toEqual([]);
        expect(await svc.getCategoryPages(e6.id, 'species')).toEqual({ pages: [], truncated: false });
    });
});

describe('basket + materializeBasket + removeLibrary', () => {
    async function seedTwoLibraries() {
        await store.upsertLibrary({ id: 'fandom:bg3', wikiType: 'fandom', name: 'bg3', apiUrl: 'https://bg3.fandom.com/api.php' });
        await store.upsertLibrary({ id: 'e621:e621.net', wikiType: 'e621', name: 'e621-wiki', apiUrl: 'https://e621.net' });
        await store.putPages([
            { libraryId: 'fandom:bg3', title: 'Astarion', plaintext: 'Astarion is a vampire spawn.', contentFetched: true, converterVersion: 2 },
            { libraryId: 'fandom:bg3', title: 'Gale', plaintext: 'Gale is a wizard.', contentFetched: true, converterVersion: 2 },
            { libraryId: 'fandom:bg3', title: 'Unfetched Page', contentFetched: false },
            { libraryId: 'e621:e621.net', title: 'himbofication', plaintext: 'Tag wiki body.', contentFetched: true, converterVersion: 2 },
        ]);
    }

    it('add order does not change combinedContent or selectionDescriptor', async () => {
        await seedTwoLibraries();
        const orderA = [
            store.pageKey('fandom:bg3', 'Gale'),
            store.pageKey('e621:e621.net', 'himbofication'),
            store.pageKey('fandom:bg3', 'Astarion'),
        ];
        await svc.addToBasket(orderA);
        const first = await svc.materializeBasket();

        await svc.clearBasket();
        await svc.addToBasket([...orderA].reverse());
        const second = await svc.materializeBasket();

        expect(first.combinedContent).toBe(second.combinedContent);
        expect(first.selectionDescriptor).toBe(second.selectionDescriptor);
        expect(first.pages.map(p => p.title)).toEqual(['himbofication', 'Astarion', 'Gale']);
        expect(first.name).toBe('wiki-basket');
    });

    it('deduplicates redirect aliases pointing to the same canonical resolvedTitle and counts missing pages', async () => {
        installMediaWikiMock({
            redirects: { 'Alpha Alias': 'Alpha' },
            missing: new Set(['Deleted Page']),
        });
        const { library } = await svc.connectWiki('https://testwiki.fandom.com');
        await svc.saveAndAddToBasket(library.id, [
            { title: 'Alpha' },
            { title: 'Alpha Alias' },
            { title: 'Deleted Page' },
        ]);
        const keys = [
            store.pageKey(LIB, 'Alpha'),
            store.pageKey(LIB, 'Alpha Alias'),
            store.pageKey(LIB, 'Deleted Page'),
        ];
        await svc.fetchContentForKeys(keys);

        const basket = await svc.materializeBasket();
        expect(basket.pages).toEqual([{ title: 'Alpha', content: 'Alpha body text' }]);
        expect(basket.skippedMissingCount).toBe(1);
        expect(basket.unfetchedKeys).toEqual([]);
    });

    it('removeLibrary cascades store deletion, drops index docs, and prunes the basket', async () => {
        installMediaWikiMock();
        const { library } = await svc.connectWiki('https://testwiki.fandom.com');
        await svc.saveAndAddToBasket(library.id, [{ title: 'Alpha' }]);

        const counts = [];
        svc.on('basket-changed', (e) => counts.push(e.count));
        await svc.removeLibrary(LIB);

        expect(await svc.getLibrary(LIB)).toBeNull();
        expect((await svc.search({})).total).toBe(0);
        expect(counts).toEqual([0]);
    });

    it('deriveLibraryIdentity preserves Fandom language subpaths and names e926-wiki', () => {
        expect(svc.deriveLibraryIdentity('fandom', 'https://fallout.fandom.com/es/api.php'))
            .toEqual({ id: 'fandom:fallout/es', name: 'fallout (es)' });
        expect(svc.deriveLibraryIdentity('fandom', 'https://fallout.fandom.com/es/api.php', 'Fallout Wiki ES'))
            .toEqual({ id: 'fandom:fallout/es', name: 'Fallout Wiki ES' });
        expect(svc.deriveLibraryIdentity('mediawiki', 'https://example.com/w/api.php', 'Example Wiki'))
            .toEqual({ id: 'mediawiki:example.com/w', name: 'Example Wiki' });
        expect(svc.deriveLibraryIdentity('e621', 'https://e926.net'))
            .toEqual({ id: 'e621:e926.net', name: 'e926-wiki' });
    });
});
