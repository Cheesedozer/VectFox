/**
 * Unit tests for core/wiki-scraper.js
 *
 * Covers:
 *   - detectWikiSource (auto-detection, localized Fandom subpaths, suggestedTitle, bare-word suggestions)
 *   - probeMediaWiki (siteinfo general|statistics|namespaces, timeout, error classification)
 *   - regexFromString (strict JS flags, g/y stripping, invalid syntax/flags)
 *   - sleepAbortable, parseRetryAfterMs, formatWikiPages
 *   - fetchParsedPages (rendered HTML -> markdown, hidden category stripping, redirects, missingtitle,
 *     bounded concurrency, adaptive 429 throttle, Stop & Keep, Cancel)
 *   - searchMediaWikiLive (prefixsearch + title search merge & ranking, search-title-disabled fallback)
 *   - listMediaWikiCategories & getCategoryMembers
 *   - enumerateMediaWikiTitles (fast title-only across namespaces, Stop & Keep, resume)
 *   - resolveE621Base, dtextToPlaintext, enumerateE621Pages, searchE621Live, E621_CATEGORY_NAMES
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';

const TestDOMParser = new JSDOM().window.DOMParser;

vi.mock('../../../../extensions.js', () => ({
    extension_settings: { vectfox: {} },
}));

import {
    detectWikiSource,
    probeMediaWiki,
    regexFromString,
    sleepAbortable,
    parseRetryAfterMs,
    formatWikiPages,
    WikiScrapeError,
    WIKI_SCRAPER_TIMINGS,
    fetchParsedPages,
    searchMediaWikiLive,
    listMediaWikiCategories,
    getCategoryMembers,
    enumerateMediaWikiTitles,
    resolveE621Base,
    dtextToPlaintext,
    enumerateE621Pages,
    searchE621Live,
    _resetLiveSearchCachesForTests,
    E621_CATEGORY_NAMES,
} from '../core/wiki-scraper.js';

function jsonResponse(body, { status = 200, headers = {} } = {}) {
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (name) => lower[name.toLowerCase()] ?? null },
        json: async () => body,
    };
}

const savedTimings = { ...WIKI_SCRAPER_TIMINGS };

beforeEach(() => {
    Object.assign(WIKI_SCRAPER_TIMINGS, {
        enumDelayMs: 0,
        batchDelayMs: 0,
        parseDelayMs: 0,
        rateLimitDefaultMs: 0,
        rateLimitMaxDelayMs: 0,
        discoverTimeoutMs: 1000,
        e621DelayMs: 0,
    });
    _resetLiveSearchCachesForTests();
    vi.stubGlobal('DOMParser', TestDOMParser);
});

afterEach(() => {
    Object.assign(WIKI_SCRAPER_TIMINGS, savedTimings);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

describe('utility helpers', () => {
    it('regexFromString compiles bare patterns and /pattern/flags, strips g/y, rejects invalid flags', () => {
        const plain = regexFromString('Astarion|Gale');
        expect(plain).toBeInstanceOf(RegExp);
        expect(plain.test('Astarion')).toBe(true);
        expect(plain.test('Shadowheart')).toBe(false);

        const withFlags = regexFromString('/^gale$/ig');
        expect(withFlags).toBeInstanceOf(RegExp);
        expect(withFlags.flags).toBe('i');
        expect(withFlags.test('Gale')).toBe(true);
        expect(withFlags.test('Gale')).toBe(true); // stateless across repeated calls

        expect(regexFromString('/foo/zz')).toBeUndefined();
        expect(regexFromString('/foo/ii')).toBeUndefined();
        expect(regexFromString('[unclosed')).toBeUndefined();
        expect(regexFromString('')).toBeUndefined();
        expect(regexFromString(null)).toBeUndefined();
    });

    it('parseRetryAfterMs handles delay-seconds, HTTP-dates, and invalid input', () => {
        expect(parseRetryAfterMs('5')).toBe(5000);
        expect(parseRetryAfterMs('0')).toBe(0);
        const future = new Date(Date.now() + 10000).toUTCString();
        const ms = parseRetryAfterMs(future);
        expect(ms).toBeGreaterThan(5000);
        expect(ms).toBeLessThanOrEqual(11000);
        expect(parseRetryAfterMs('not-a-date')).toBeNull();
        expect(parseRetryAfterMs(null)).toBeNull();
    });

    it('sleepAbortable rejects immediately when signal aborts', async () => {
        const controller = new AbortController();
        const promise = sleepAbortable(5000, controller.signal);
        controller.abort();
        await expect(promise).rejects.toMatchObject({ code: 'aborted' });
    });

    it('formatWikiPages produces the canonical markdown document', () => {
        expect(formatWikiPages([
            { title: ' Alpha ', content: ' Body 1 ' },
            { title: 'Beta', content: 'Body 2' },
        ])).toBe('# Alpha\n\nBody 1\n\n---\n\n# Beta\n\nBody 2');
    });
});

// ---------------------------------------------------------------------------
// detectWikiSource & probeMediaWiki
// ---------------------------------------------------------------------------

describe('detectWikiSource', () => {
    it('detects Fandom URLs including localized language subpaths and article titles', () => {
        const en = detectWikiSource('https://baldursgate.fandom.com/wiki/Gale');
        expect(en).toMatchObject({
            wikiType: 'fandom',
            suggestedTitle: 'Gale',
            candidates: ['https://baldursgate.fandom.com/api.php', 'https://baldursgate.fandom.com/w/api.php'],
        });

        const es = detectWikiSource('https://fallout.fandom.com/es/wiki/Vault_101');
        expect(es.wikiType).toBe('fandom');
        expect(es.suggestedTitle).toBe('Vault 101');
        expect(es.candidates[0]).toBe('https://fallout.fandom.com/es/api.php');
    });

    it('detects MediaWiki URLs and strips /index.php and /wiki/... cleanly', () => {
        const res = detectWikiSource('https://bg3.wiki/w/index.php?title=Astarion');
        expect(res.wikiType).toBe('mediawiki');
        expect(res.candidates[0]).toBe('https://bg3.wiki/w/api.php');

        const art = detectWikiSource('https://minecraft.wiki/w/Creeper');
        expect(art.wikiType).toBe('mediawiki');
        expect(art.candidates).toContain('https://minecraft.wiki/api.php');
        expect(art.candidates).toContain('https://minecraft.wiki/w/api.php');
    });

    it('detects e621 and e926 URLs and extracts suggestedTitle', () => {
        expect(detectWikiSource('https://e621.net/wiki_pages/renamon')).toMatchObject({
            wikiType: 'e621',
            baseUrl: 'https://e621.net',
            suggestedTitle: 'renamon',
        });
        expect(detectWikiSource('e926.net/wiki_pages/show_or_new?title=fox')).toMatchObject({
            wikiType: 'e621',
            baseUrl: 'https://e926.net',
            suggestedTitle: 'fox',
        });
    });

    it('throws helpful error with Fandom suggestion for bare single words', () => {
        try {
            detectWikiSource('baldursgate');
            expect.fail('Expected error');
        } catch (err) {
            expect(err).toBeInstanceOf(WikiScrapeError);
            expect(err.code).toBe('api');
            expect(err.suggestion).toBe('https://baldursgate.fandom.com');
        }
    });
});

describe('probeMediaWiki', () => {
    it('probes candidates in order and extracts siteName, articleCount, and contentNamespaces', async () => {
        const fetchMock = vi.fn(async (url) => {
            if (url.startsWith('https://bg3.wiki/api.php')) {
                return jsonResponse({}, { status: 404 });
            }
            return jsonResponse({
                query: {
                    general: { sitename: 'Baldur\'s Gate 3 Wiki' },
                    statistics: { articles: 14500 },
                    namespaces: {
                        0: { id: 0, content: '' },
                        1: { id: 1 },
                        3000: { id: 3000, content: '' },
                    },
                },
            });
        });
        vi.stubGlobal('fetch', fetchMock);

        const info = await probeMediaWiki(['https://bg3.wiki/api.php', 'https://bg3.wiki/w/api.php']);
        expect(info).toEqual({
            apiUrl: 'https://bg3.wiki/w/api.php',
            siteName: 'Baldur\'s Gate 3 Wiki',
            articleCount: 14500,
            contentNamespaces: [0, 3000],
        });
    });

    it('throws network error when all candidates fail with TypeError', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
        await expect(probeMediaWiki(['https://blocked.wiki/api.php']))
            .rejects.toMatchObject({ code: 'network' });
    });

    it('throws api error when host responds 404/non-MediaWiki JSON', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ not: 'mediawiki' })));
        await expect(probeMediaWiki(['https://example.com/api.php']))
            .rejects.toMatchObject({ code: 'api' });
    });
});

// ---------------------------------------------------------------------------
// fetchParsedPages (action=parse)
// ---------------------------------------------------------------------------

describe('fetchParsedPages', () => {
    it('parses rendered HTML, strips hidden categories, resolves redirects, and maps missingtitle', async () => {
        const fetchMock = vi.fn(async (url) => {
            const page = new URL(url).searchParams.get('page');
            if (page === 'Gone') {
                return jsonResponse({ error: { code: 'missingtitle', info: 'Missing' } });
            }
            if (page === 'Alias') {
                return jsonResponse({
                    parse: {
                        title: 'Canonical',
                        text: { '*': '<div class="mw-parser-output"><p>Redirect target body.</p></div>' },
                        categories: [{ '*': 'Main_Cat' }, { '*': 'Hidden_Cat', hidden: '' }],
                    },
                });
            }
            return jsonResponse({
                parse: {
                    title: page,
                    text: { '*': `<div class="mw-parser-output"><h2>Overview</h2><p>${page} text.</p><h2>See also</h2><p>Ignore</p></div>` },
                    categories: [{ '*': 'Characters' }],
                },
            });
        });
        vi.stubGlobal('fetch', fetchMock);

        const batches = [];
        const result = await fetchParsedPages('https://x/api.php', ['Alpha', 'Alias', 'Gone'], {
            onBatch: (pages) => batches.push(pages),
        });

        expect(result.stopped).toBe(false);
        expect(result.remainingTitles).toEqual([]);
        expect(batches).toHaveLength(1);
        expect(result.pages).toEqual([
            {
                title: 'Alpha',
                requestedTitle: 'Alpha',
                resolvedTitle: 'Alpha',
                plaintext: '## Overview\n\nAlpha text.',
                categories: ['Characters'],
                converterVersion: 2,
                fetchStatus: 'ok',
            },
            {
                title: 'Alias',
                requestedTitle: 'Alias',
                resolvedTitle: 'Canonical',
                plaintext: 'Redirect target body.',
                categories: ['Main Cat'],
                converterVersion: 2,
                fetchStatus: 'ok',
            },
            {
                title: 'Gone',
                requestedTitle: 'Gone',
                resolvedTitle: 'Gone',
                plaintext: '',
                categories: [],
                converterVersion: 2,
                fetchStatus: 'missing',
            },
        ]);
    });

    it('runs with bounded concurrency and drops to concurrency 1 after a 429', async () => {
        let inFlight = 0;
        let maxInFlightBefore429 = 0;
        let maxInFlightChunk2 = 0;
        let saw429 = false;
        let callNum = 0;

        const fetchMock = vi.fn(async (url) => {
            const page = new URL(url).searchParams.get('page');
            const pageIdx = Number(page.slice(1));
            inFlight++;
            if (pageIdx <= 10) {
                maxInFlightBefore429 = Math.max(maxInFlightBefore429, inFlight);
            } else {
                maxInFlightChunk2 = Math.max(maxInFlightChunk2, inFlight);
            }
            const myCall = ++callNum;
            await new Promise(r => setTimeout(r, 5));
            inFlight--;
            if (myCall === 2 && !saw429) {
                saw429 = true;
                return jsonResponse({}, { status: 429 });
            }
            return jsonResponse({
                parse: { title: page, text: { '*': `<p>${page}</p>` }, categories: [] },
            });
        });
        vi.stubGlobal('fetch', fetchMock);

        const titles = Array.from({ length: 15 }, (_, i) => `P${i + 1}`);
        const result = await fetchParsedPages('https://x/api.php', titles, { concurrency: 3 });

        expect(result.pages).toHaveLength(15);
        expect(maxInFlightBefore429).toBeGreaterThan(1);
        expect(maxInFlightBefore429).toBeLessThanOrEqual(3);
        expect(maxInFlightChunk2).toBe(1);
    });

    it('retries transient 503 responses and succeeds', async () => {
        let attempts = 0;
        vi.stubGlobal('fetch', vi.fn(async () => {
            attempts++;
            if (attempts === 1) return jsonResponse({}, { status: 503 });
            return jsonResponse({ parse: { title: 'Alpha', text: { '*': '<p>OK</p>' }, categories: [] } });
        }));

        const res = await fetchParsedPages('https://x/api.php', ['Alpha']);
        expect(attempts).toBe(2);
        expect(res.pages[0].plaintext).toBe('OK');
    });

    it('honors stopToken between chunks and returns remainingTitles', async () => {
        vi.stubGlobal('fetch', vi.fn(async (url) => {
            const page = new URL(url).searchParams.get('page');
            return jsonResponse({ parse: { title: page, text: { '*': `<p>${page}</p>` }, categories: [] } });
        }));
        const titles = Array.from({ length: 15 }, (_, i) => `P${i + 1}`);
        const stopToken = { stopped: false };

        const result = await fetchParsedPages('https://x/api.php', titles, {
            stopToken,
            onBatch: () => { stopToken.stopped = true; },
        });

        expect(result.stopped).toBe(true);
        expect(result.pages).toHaveLength(10);
        expect(result.remainingTitles).toEqual(['P11', 'P12', 'P13', 'P14', 'P15']);
    });

    it('hard-cancels via AbortSignal', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(fetchParsedPages('https://x/api.php', ['Alpha'], { signal: controller.signal }))
            .rejects.toMatchObject({ code: 'aborted' });
    });
});

// ---------------------------------------------------------------------------
// Live search, categories, fast title-only index
// ---------------------------------------------------------------------------

describe('live search, categories, and fast title index', () => {
    it('searchMediaWikiLive merges prefixsearch + title search and ranks exact -> prefix -> contains', async () => {
        const fetchMock = vi.fn(async (url) => {
            const params = new URL(url).searchParams;
            if (params.get('generator') === 'prefixsearch') {
                return jsonResponse({
                    query: {
                        pages: {
                            1: { pageid: 1, title: 'Gale of Waterdeep', index: 1, fullurl: 'https://bg3.wiki/wiki/Gale_of_Waterdeep', length: 500 },
                            2: { pageid: 2, title: 'Gale', index: 2, fullurl: 'https://bg3.wiki/wiki/Gale', length: 1200 },
                        },
                    },
                });
            }
            if (params.get('generator') === 'search') {
                return jsonResponse({
                    query: {
                        pages: {
                            2: { pageid: 2, title: 'Gale', index: 1, fullurl: 'https://bg3.wiki/wiki/Gale', length: 1200 },
                            3: { pageid: 3, title: 'Mystra and Gale', index: 2, fullurl: 'https://bg3.wiki/wiki/Mystra_and_Gale', length: 400 },
                        },
                    },
                });
            }
            throw new Error(`Unexpected ${url}`);
        });
        vi.stubGlobal('fetch', fetchMock);

        const hits = await searchMediaWikiLive('https://bg3.wiki/w/api.php', 'gale', { contentNamespaces: [0, 3000] });
        expect(hits.map(h => h.title)).toEqual(['Gale', 'Gale of Waterdeep', 'Mystra and Gale']);
        expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get('gpsnamespace')).toBe('0|3000');
    });

    it('searchMediaWikiLive auto-disables title search when wiki returns search-title-disabled', async () => {
        const fetchMock = vi.fn(async (url) => {
            const params = new URL(url).searchParams;
            if (params.get('generator') === 'prefixsearch') {
                return jsonResponse({
                    query: { pages: { 1: { pageid: 1, title: 'Alpha', index: 1 } } },
                });
            }
            return jsonResponse({ error: { code: 'search-title-disabled', info: 'Disabled' } });
        });
        vi.stubGlobal('fetch', fetchMock);

        const first = await searchMediaWikiLive('https://old.wiki/api.php', 'Alpha');
        expect(first.map(h => h.title)).toEqual(['Alpha']);
        expect(fetchMock).toHaveBeenCalledTimes(2);

        const second = await searchMediaWikiLive('https://old.wiki/api.php', 'Alpha');
        expect(second.map(h => h.title)).toEqual(['Alpha']);
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('listMediaWikiCategories skips hidden and empty categories', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
            query: {
                allcategories: [
                    { '*': 'Companions', pages: 10 },
                    { '*': 'Hidden_maintenance', pages: 40, hidden: '' },
                    { '*': 'EmptyCat', pages: 0 },
                ],
            },
        })));

        const cats = await listMediaWikiCategories('https://x/api.php', { prefix: 'C' });
        expect(cats).toEqual([{ name: 'Companions', pages: 10 }]);
    });

    it('getCategoryMembers paginates and caps at maxPages with truncated flag', async () => {
        let call = 0;
        vi.stubGlobal('fetch', vi.fn(async () => {
            call++;
            if (call === 1) {
                return jsonResponse({
                    continue: { gcmcontinue: 'page|2' },
                    query: { pages: { 1: { pageid: 1, title: 'Astarion', fullurl: 'https://x/wiki/Astarion', length: 100 }, 2: { pageid: 2, title: 'Gale', length: 200 } } },
                });
            }
            return jsonResponse({
                continue: { gcmcontinue: 'page|4' },
                query: { pages: { 3: { pageid: 3, title: 'Shadowheart', length: 300 } } },
            });
        }));

        const res = await getCategoryMembers('https://x/api.php', 'Companions', { maxPages: 3 });
        expect(res.pages.map(p => p.title)).toEqual(['Astarion', 'Gale', 'Shadowheart']);
        expect(res.pages[0].categories).toEqual(['Companions']);
        expect(res.truncated).toBe(true);
    });

    it('enumerateMediaWikiTitles fetches title-only across multiple namespaces without prop=categories', async () => {
        const fetchMock = vi.fn(async (url) => {
            const params = new URL(url).searchParams;
            expect(params.get('prop')).toBe('info');
            const ns = params.get('gapnamespace');
            if (ns === '0') {
                return jsonResponse({ query: { pages: { 1: { pageid: 1, title: 'MainPage', length: 50 } } } });
            }
            return jsonResponse({ query: { pages: { 2: { pageid: 2, title: 'Lore:World', length: 80 } } } });
        });
        vi.stubGlobal('fetch', fetchMock);

        const batches = [];
        const res = await enumerateMediaWikiTitles('https://x/api.php', {
            contentNamespaces: [0, 3000],
            onBatch: (records, cp) => batches.push({ titles: records.map(r => r.title), cp }),
        });

        expect(res).toEqual({ count: 2, continue: null, stopped: false });
        expect(batches).toEqual([
            { titles: ['MainPage'], cp: { continue: { nsIndex: 1, continue: null }, complete: false } },
            { titles: ['Lore:World'], cp: { continue: null, complete: true } },
        ]);
    });
});

// ---------------------------------------------------------------------------
// e621 / e926 adapter
// ---------------------------------------------------------------------------

describe('e621 adapter', () => {
    it('resolveE621Base accepts e621/e926 and rejects arbitrary hosts', () => {
        expect(resolveE621Base('')).toBe('https://e621.net');
        expect(resolveE621Base('e926.net')).toBe('https://e926.net');
        expect(resolveE621Base('https://www.e621.net/wiki_pages')).toBe('https://e621.net');
        expect(() => resolveE621Base('https://danbooru.donmai.us')).toThrow(WikiScrapeError);
    });

    it('dtextToPlaintext converts links, shifts h1-h6 down by 1 level, strips thumbs/tags', () => {
        expect(dtextToPlaintext('h1. Title\nh2. Sub\nSee [[foo|Bar]] and {{tag}} [b]bold[/b] thumb #123 post #456'))
            .toBe('## Title\n### Sub\nSee Bar and tag bold  post #456');
        expect(dtextToPlaintext('h6. Deep')).toBe('###### Deep');
    });

    it('enumerateE621Pages paginates with b<cursor>, maps categories, skips deleted/empty', async () => {
        const fetchMock = vi.fn(async () => jsonResponse([
            { id: 100, title: 'renamon', body: 'A fox digimon.', is_deleted: false, category_id: 4, updated_at: '2024-06-01T00:00:00Z' },
            { id: 99, title: 'gone', body: 'X', is_deleted: true, category_id: 0 },
        ]));
        vi.stubGlobal('fetch', fetchMock);

        const batches = [];
        const res = await enumerateE621Pages({ url: '', onBatch: (records, cursor) => batches.push({ records, cursor }) });
        expect(res).toMatchObject({ count: 1, done: true, stopped: false });
        expect(batches[0].records[0]).toMatchObject({
            title: 'renamon',
            categories: ['character'],
            contentFetched: true,
            converterVersion: 2,
        });
        expect(batches[0].cursor).toBe(99);
    });

    it('searchE621Live normalizes spaces to underscores and adapts when wildcard is unsupported', async () => {
        const fetchMock = vi.fn(async (url) => {
            const params = new URL(url).searchParams;
            const titleQ = params.get('search[title]');
            const bodyQ = params.get('search[body_matches]');
            if (titleQ && titleQ.includes('*')) {
                return jsonResponse([]);
            }
            if (titleQ === 'red_fox') {
                return jsonResponse([{ id: 1, title: 'red_fox', body: 'A red fox.', is_deleted: false, category_id: 5 }]);
            }
            if (bodyQ === 'red_fox') {
                return jsonResponse([{ id: 2, title: 'fox', body: 'Includes red_fox.', is_deleted: false, category_id: 5 }]);
            }
            return jsonResponse([]);
        });
        vi.stubGlobal('fetch', fetchMock);

        const first = await searchE621Live('https://e621.net', 'Red Fox');
        expect(first.map(r => r.title)).toEqual(['red_fox', 'fox']);
        expect(first[0].url).toBe('https://e621.net/wiki_pages/show_or_new?title=red_fox');
        expect(first[0].contentFetched).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(3);

        const second = await searchE621Live('https://e621.net', 'Red Fox');
        expect(second.map(r => r.title)).toEqual(['red_fox', 'fox']);
        expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it('E621_CATEGORY_NAMES covers the e621 taxonomy', () => {
        expect(E621_CATEGORY_NAMES[1]).toBe('artist');
        expect(E621_CATEGORY_NAMES[4]).toBe('character');
        expect(E621_CATEGORY_NAMES[8]).toBe('lore');
    });
});
