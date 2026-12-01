/**
 * VectFox Built-in Wiki Scraper
 *
 * Browser-side scraper for Fandom, MediaWiki, and e621/e926 wikis:
 *   - Auto-detects wiki type from any pasted URL (`detectWikiSource`) and
 *     probes candidate `api.php` endpoints with `meta=siteinfo` (`probeMediaWiki`)
 *   - Live server-side title search (`searchMediaWikiLive`, `searchE621Live`)
 *   - Live category browsing (`listMediaWikiCategories`, `getCategoryMembers`)
 *   - Rendered HTML page fetching via `action=parse` (`fetchParsedPages`) with
 *     adaptive concurrency, redirect resolution, and DOM-based markdown conversion
 *     (`core/wiki-html-to-markdown.js`)
 *   - Fast title-only local indexing (`enumerateMediaWikiTitles`) and e621
 *     corpus walking (`enumerateE621Pages`) for optional `/regex/` search
 *
 * @module wikiScraper
 */

import { htmlToMarkdown } from './wiki-html-to-markdown.js';
import { log } from './log.js';

const RATE_LIMIT_MAX_ATTEMPTS = 4;
const PARSE_BATCH_FLUSH_SIZE = 10;
const PARSE_MISSING_ERROR_CODES = new Set([
    'missingtitle',
    'pagecannotexist',
    'invalidtitle',
    'nosuchpageid',
]);

/**
 * Timing knobs, read at call time (mutable so tests can zero them out).
 */
export const WIKI_SCRAPER_TIMINGS = {
    enumDelayMs: 250,           // pause between allpages / category continuation requests
    batchDelayMs: 350,          // legacy alias kept for test overrides
    parseConcurrency: 3,        // concurrent action=parse requests (drops to 1 on 429)
    parseDelayMs: 0,            // optional pause between action=parse requests
    rateLimitDefaultMs: 2000,   // base backoff when 429/5xx has no usable Retry-After (exponential)
    rateLimitMaxDelayMs: 30000, // cap on Retry-After honoring & backoff
    discoverTimeoutMs: 10000,   // per-candidate endpoint discovery timeout
    e621DelayMs: 1100,          // pause between e621 requests (site asks ≤1 req/s)
};

/**
 * Error raised by the scraper, tagged with a machine-readable code:
 * - 'network'      fetch failed (CORS block, DNS, offline)
 * - 'api'          host reachable but no valid wiki API (or bad user URL)
 * - 'rate-limited' wiki kept returning 429 past retries
 * - 'not-found'    enumeration/search found nothing
 * - 'aborted'      the caller's AbortSignal fired
 */
export class WikiScrapeError extends Error {
    constructor(code, message, { cause, suggestion } = {}) {
        super(message);
        this.name = 'WikiScrapeError';
        this.code = code;
        if (cause) this.cause = cause;
        if (suggestion) this.suggestion = suggestion;
    }
}

/** Internal marker for non-ok HTTP responses (classified as 'api' errors). */
class ApiHttpError extends Error {
    constructor(status, url) {
        super(`HTTP ${status} from ${url}`);
        this.name = 'ApiHttpError';
        this.status = status;
    }
}

/**
 * Abortable sleep that rejects immediately with WikiScrapeError('aborted')
 * when `signal` fires, clearing its timer cleanly.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function sleepAbortable(ms, signal) {
    if (signal?.aborted) {
        return Promise.reject(new WikiScrapeError('aborted', 'Wiki scrape cancelled'));
    }
    if (!ms || ms <= 0) {
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(new WikiScrapeError('aborted', 'Wiki scrape cancelled'));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener?.('abort', onAbort, { once: true });
    });
}

/**
 * Parses an HTTP Retry-After header (delay-seconds or HTTP-date) into ms.
 * Returns null when absent or unparseable.
 *
 * @param {string|null|undefined} value
 * @returns {number|null}
 */
export function parseRetryAfterMs(value) {
    if (value == null) return null;
    const trimmed = String(value).trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
        return Number.parseInt(trimmed, 10) * 1000;
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
        return Math.max(0, parsedDate - Date.now());
    }
    return null;
}

/**
 * Shared canonical formatter that combines scraped wiki pages into the single
 * markdown string consumed by prepareWikiContent and Auto-Reformat.
 *
 * @param {Array<{title: string, content: string}>} pages
 * @returns {string}
 */
export function formatWikiPages(pages) {
    return (pages ?? [])
        .map(page => `# ${String(page.title).trim()}\n\n${String(page.content).trim()}`)
        .join('\n\n---\n\n');
}

/**
 * Instantiates a stateless regular expression from a user string:
 *  - `/pattern/flags` parses pattern + flags (strict JS flags; `g`/`y` stripped
 *    so the RegExp can be safely reused across titles without lastIndex state)
 *  - bare `pattern` compiles `new RegExp(pattern)`
 * Returns undefined on empty input, invalid syntax, or invalid flags.
 *
 * @param {string} input - The input string
 * @returns {RegExp|undefined} The regular expression, or undefined if unparseable
 */
export function regexFromString(input) {
    if (typeof input !== 'string') {
        return;
    }
    const trimmed = input.trim();
    if (!trimmed) {
        return;
    }
    try {
        const slashMatch = trimmed.match(/^\/(.+)\/([a-z]*)$/i);
        if (slashMatch) {
            const [, pattern, rawFlags] = slashMatch;
            if (rawFlags && !/^(?!.*?(.).*?\1)[dgimsuvy]+$/.test(rawFlags)) {
                return;
            }
            const flags = rawFlags.replace(/[gy]/g, '');
            return new RegExp(pattern, flags);
        }
        return new RegExp(trimmed);
    } catch {
        return;
    }
}

/**
 * Strips the namespace prefix from a category title ("Category:Foo" → "Foo",
 * including localized prefixes like "Kategorie:Foo").
 */
function categoryName(title) {
    const idx = String(title ?? '').indexOf(':');
    return idx >= 0 ? String(title).slice(idx + 1) : String(title ?? '');
}

/**
 * Maps any thrown error to a WikiScrapeError with the right code.
 */
function toWikiScrapeError(error) {
    if (error instanceof WikiScrapeError) {
        return error;
    }
    if (error?.name === 'AbortError') {
        return new WikiScrapeError('aborted', 'Wiki scrape cancelled');
    }
    if (error instanceof ApiHttpError || error instanceof SyntaxError) {
        return new WikiScrapeError('api', `The wiki API returned an unusable response: ${error.message}`, { cause: error });
    }
    return new WikiScrapeError('network', error?.message || 'Network error while scraping wiki', { cause: error });
}

// ---------------------------------------------------------------------------
// Source detection & endpoint probing
// ---------------------------------------------------------------------------

const E621_PAGE_LIMIT = 320; // API max per request
const E621_ALLOWED_HOSTS = new Set(['e621.net', 'e926.net']);
const E621_MAX_ID_SENTINEL = 2147483647;

/** e621 wiki-page category ids → display names (tag-category taxonomy). */
export const E621_CATEGORY_NAMES = {
    0: 'general',
    1: 'artist',
    3: 'copyright',
    4: 'character',
    5: 'species',
    6: 'invalid',
    7: 'meta',
    8: 'lore',
};

function extractMediaWikiArticleTitle(url) {
    const pathname = url.pathname || '';
    const idx = pathname.indexOf('/wiki/');
    if (idx < 0) return null;
    const raw = pathname.slice(idx + '/wiki/'.length).replace(/\/+$/, '');
    if (!raw) return null;
    let decoded;
    try {
        decoded = decodeURIComponent(raw).replace(/_/g, ' ').trim();
    } catch {
        decoded = raw.replace(/_/g, ' ').trim();
    }
    if (!decoded || /^Special:/i.test(decoded)) {
        return null;
    }
    return decoded;
}

function extractE621ArticleTitle(url) {
    const queryTitle = url.searchParams.get('title') || url.searchParams.get('search[title]');
    if (queryTitle && queryTitle.trim()) {
        return queryTitle.trim();
    }
    const match = (url.pathname || '').match(/^\/wiki_pages\/([^/]+)$/i);
    if (match) {
        const seg = match[1];
        if (seg.toLowerCase() !== 'show_or_new' && !/^\d+$/.test(seg)) {
            try {
                return decodeURIComponent(seg).trim();
            } catch {
                return seg.trim();
            }
        }
    }
    return null;
}

function buildMediaWikiCandidatesFromUrl(url) {
    const candidates = [];
    let path = url.pathname.replace(/\/+$/, '');

    if (path.endsWith('/api.php')) {
        candidates.push(url.origin + path);
        path = path.slice(0, -'/api.php'.length);
    }

    const wikiIdx = path.indexOf('/wiki/');
    if (wikiIdx >= 0) {
        path = path.slice(0, wikiIdx);
    }
    if (path === '/wiki' || path.endsWith('/wiki')) {
        path = path.slice(0, -'/wiki'.length);
    }

    if (path.endsWith('/index.php')) {
        path = path.slice(0, -'/index.php'.length);
    }

    if (path && path !== '/') {
        candidates.push(`${url.origin}${path}/api.php`);
    }
    candidates.push(`${url.origin}/api.php`);
    candidates.push(`${url.origin}/w/api.php`);

    return [...new Set(candidates)];
}

/**
 * Auto-detects wiki type, candidate API endpoints, and optional suggested
 * article title from a single user-pasted URL (no Wiki Type dropdown needed).
 *
 * @param {string} input
 * @returns {{wikiType: 'fandom'|'mediawiki'|'e621', baseUrl: string, candidates: string[], suggestedTitle: string|null}}
 */
export function detectWikiSource(input) {
    const trimmed = String(input ?? '').trim();
    if (!trimmed) {
        throw new WikiScrapeError('api', 'Please enter a wiki URL.');
    }

    if (!trimmed.includes('.') && !trimmed.includes('/') && !trimmed.includes(':')) {
        const suggestion = `https://${trimmed.toLowerCase()}.fandom.com`;
        throw new WikiScrapeError(
            'api',
            `Please enter a full wiki URL (for example, ${suggestion}).`,
            { suggestion },
        );
    }

    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    let url;
    try {
        url = new URL(withScheme);
    } catch {
        throw new WikiScrapeError('api', `Invalid wiki URL: ${input}`);
    }

    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (E621_ALLOWED_HOSTS.has(host)) {
        const baseUrl = `https://${host}`;
        return {
            wikiType: 'e621',
            baseUrl,
            candidates: [baseUrl],
            suggestedTitle: extractE621ArticleTitle(url),
        };
    }

    const isFandom = host.endsWith('.fandom.com') || host.endsWith('.wikia.com');
    const candidates = buildMediaWikiCandidatesFromUrl(url);
    return {
        wikiType: isFandom ? 'fandom' : 'mediawiki',
        baseUrl: url.origin,
        candidates,
        suggestedTitle: extractMediaWikiArticleTitle(url),
    };
}

/**
 * GET a MediaWiki or e621 JSON API URL, retrying on rate limits (HTTP 429 /
 * Retry-After / MediaWiki "ratelimited"), transient 5xx (502/503/504), and
 * optionally transient network errors with exponential backoff and abortable sleep.
 */
async function fetchApiJson(url, { signal, retryNetwork = true, onRateLimit } = {}) {
    let lastRateLimit = false;
    let lastError = null;

    for (let attempt = 1; attempt <= RATE_LIMIT_MAX_ATTEMPTS; attempt++) {
        if (signal?.aborted) {
            throw new WikiScrapeError('aborted', 'Wiki scrape cancelled');
        }

        let response;
        try {
            response = await fetch(url, { signal });
        } catch (error) {
            if (error?.name === 'AbortError' || signal?.aborted) {
                throw new WikiScrapeError('aborted', 'Wiki scrape cancelled');
            }
            lastError = error;
            lastRateLimit = false;
            if (!retryNetwork || attempt === RATE_LIMIT_MAX_ATTEMPTS) {
                throw error;
            }
            const delayMs = Math.min(
                WIKI_SCRAPER_TIMINGS.rateLimitDefaultMs * (2 ** (attempt - 1)),
                WIKI_SCRAPER_TIMINGS.rateLimitMaxDelayMs,
            );
            log.verbose(`[WikiScraper] Transient network error, retrying in ${delayMs}ms (attempt ${attempt}/${RATE_LIMIT_MAX_ATTEMPTS})`);
            await sleepAbortable(delayMs, signal);
            continue;
        }

        let rateLimited = response.status === 429;
        const transientServerError = response.status === 502 || response.status === 503 || response.status === 504;

        if (!rateLimited && !transientServerError) {
            if (!response.ok) {
                throw new ApiHttpError(response.status, url);
            }
            const data = await response.json();
            if (data?.error?.code !== 'ratelimited') {
                return data;
            }
            rateLimited = true;
        }

        if (rateLimited) {
            lastRateLimit = true;
            onRateLimit?.();
        } else {
            lastRateLimit = false;
            lastError = new ApiHttpError(response.status, url);
        }

        if (attempt === RATE_LIMIT_MAX_ATTEMPTS) {
            break;
        }

        const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('Retry-After'));
        const baseBackoff = WIKI_SCRAPER_TIMINGS.rateLimitDefaultMs * (2 ** (attempt - 1));
        const delayMs = retryAfterMs !== null ? retryAfterMs : baseBackoff;
        log.verbose(`[WikiScraper] ${rateLimited ? 'Rate limited' : `HTTP ${response.status}`}, retrying in ${delayMs}ms (attempt ${attempt}/${RATE_LIMIT_MAX_ATTEMPTS})`);
        await sleepAbortable(Math.min(delayMs, WIKI_SCRAPER_TIMINGS.rateLimitMaxDelayMs), signal);
    }

    if (lastRateLimit) {
        throw new WikiScrapeError('rate-limited', 'The wiki is rate-limiting requests — try again in a few minutes.');
    }
    throw lastError ?? new ApiHttpError(503, url);
}

/**
 * Probes candidate `api.php` URLs with a single `siteinfo` call (general +
 * statistics + namespaces) and returns the confirmed endpoint plus metadata.
 *
 * @param {string[]} candidates - Candidate api.php URLs
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{apiUrl: string, siteName: string, articleCount: number, contentNamespaces: number[]}>}
 */
export async function probeMediaWiki(candidates, { signal } = {}) {
    let sawApiInvalid = false;
    let lastError = null;

    for (const apiUrl of candidates) {
        if (signal?.aborted) {
            throw new WikiScrapeError('aborted', 'Wiki scrape cancelled');
        }
        const perCandidateController = new AbortController();
        const onParentAbort = () => perCandidateController.abort();
        signal?.addEventListener?.('abort', onParentAbort, { once: true });
        let timedOut = false;
        const timeoutId = setTimeout(() => {
            timedOut = true;
            perCandidateController.abort();
        }, WIKI_SCRAPER_TIMINGS.discoverTimeoutMs);

        try {
            const data = await fetchApiJson(
                `${apiUrl}?action=query&meta=siteinfo&siprop=general|statistics|namespaces&format=json&origin=*`,
                { signal: perCandidateController.signal, retryNetwork: false },
            );
            if (data?.query?.general) {
                const general = data.query.general;
                const stats = data.query.statistics ?? {};
                const nsList = Object.values(data.query.namespaces ?? {})
                    .filter(ns => ns && typeof ns.id === 'number' && ns.id >= 0 && 'content' in ns)
                    .map(ns => ns.id);
                const contentNamespaces = nsList.length > 0
                    ? [...new Set([0, ...nsList])].sort((a, b) => a - b)
                    : [0];
                return {
                    apiUrl,
                    siteName: general.sitename || new URL(apiUrl).hostname,
                    articleCount: Number(stats.articles ?? stats.pages ?? 0) || 0,
                    contentNamespaces,
                };
            }
            sawApiInvalid = true;
        } catch (error) {
            if (signal?.aborted) {
                throw new WikiScrapeError('aborted', 'Wiki scrape cancelled');
            }
            if (timedOut) {
                lastError = new Error('Wiki API discovery timed out');
                log.verbose(`[WikiScraper] Endpoint candidate timed out: ${apiUrl}`);
                continue;
            }
            if (error instanceof WikiScrapeError && error.code === 'rate-limited') {
                throw error;
            }
            if (error instanceof ApiHttpError || error instanceof SyntaxError) {
                sawApiInvalid = true;
            }
            lastError = error;
            log.verbose(`[WikiScraper] Endpoint candidate failed: ${apiUrl} (${error.message})`);
        } finally {
            clearTimeout(timeoutId);
            signal?.removeEventListener?.('abort', onParentAbort);
        }
    }

    throw new WikiScrapeError(
        sawApiInvalid ? 'api' : 'network',
        sawApiInvalid
            ? 'This site does not appear to expose a MediaWiki API. If it uses a custom path, paste its api.php URL.'
            : `Could not reach this wiki from your browser (network error or cross-site requests blocked): ${lastError?.message ?? 'fetch failed'}`,
        { cause: lastError ?? undefined },
    );
}

// ---------------------------------------------------------------------------
// MediaWiki / Fandom rendered content fetcher (action=parse)
// ---------------------------------------------------------------------------

/**
 * Fetches rendered HTML for the given titles via MediaWiki `action=parse`
 * (expanding templates, Lua modules, infoboxes, tables, and tabbers), converts
 * each page to clean markdown via `htmlToMarkdown`, and emits small batches
 * through `onBatch` for crash-safe persistence.
 *
 * Uses a bounded concurrency pool (default 3) that automatically throttles
 * down to 1 on any HTTP 429 / MediaWiki `ratelimited` signal.
 *
 * @param {string} apiUrl - Confirmed api.php URL
 * @param {string[]} titles - Page titles to fetch
 * @param {object} [options]
 * @param {number} [options.concurrency] - Initial concurrent request limit
 * @param {Function} [options.onBatch] - async (pages) awaited per batch
 * @param {Function} [options.onProgress] - Called with {phase:'content', done, total}
 * @param {AbortSignal} [options.signal] - Hard cancel
 * @param {{stopped: boolean}} [options.stopToken] - Graceful Stop & Keep
 * @returns {Promise<{pages: Array<object>, stopped: boolean, remainingTitles: string[]}>}
 */
export async function fetchParsedPages(apiUrl, titles, { concurrency, onBatch, onProgress, signal, stopToken } = {}) {
    const list = Array.isArray(titles) ? titles : [];
    const total = list.length;
    if (total === 0) {
        return { pages: [], stopped: false, remainingTitles: [] };
    }

    let effectiveConcurrency = Math.max(1, Number(concurrency) || WIKI_SCRAPER_TIMINGS.parseConcurrency || 3);
    const onRateLimit = () => {
        if (effectiveConcurrency > 1) {
            effectiveConcurrency = 1;
            log.verbose('[WikiScraper] Throttling action=parse concurrency to 1 after rate limit');
        }
    };

    const parseOne = async (requestedTitle) => {
        const params = new URLSearchParams({
            action: 'parse',
            page: requestedTitle,
            prop: 'text|categories|displaytitle',
            redirects: '1',
            disablelimitreport: '1',
            disableeditsection: '1',
            disabletoc: '1',
            format: 'json',
            origin: '*',
        });

        const data = await fetchApiJson(`${apiUrl}?${params}`, { signal, onRateLimit });
        if (data?.error) {
            const code = String(data.error.code ?? '').toLowerCase();
            if (PARSE_MISSING_ERROR_CODES.has(code)) {
                return {
                    title: requestedTitle,
                    requestedTitle,
                    resolvedTitle: requestedTitle,
                    plaintext: '',
                    categories: [],
                    converterVersion: 2,
                    fetchStatus: 'missing',
                };
            }
            throw new WikiScrapeError('api', `MediaWiki parse error for "${requestedTitle}": ${data.error.info ?? data.error.code}`);
        }

        const parsed = data?.parse;
        if (!parsed) {
            return {
                title: requestedTitle,
                requestedTitle,
                resolvedTitle: requestedTitle,
                plaintext: '',
                categories: [],
                converterVersion: 2,
                fetchStatus: 'missing',
            };
        }

        const rawHtml = typeof parsed.text === 'string'
            ? parsed.text
            : (typeof parsed.text?.['*'] === 'string' ? parsed.text['*'] : '');
        const plaintext = htmlToMarkdown(rawHtml);

        const categories = [];
        for (const cat of parsed.categories ?? []) {
            if (!cat) continue;
            if ('hidden' in cat && cat.hidden !== false) continue;
            const rawName = cat['*'] ?? cat.category ?? cat.title ?? '';
            const normalized = categoryName(String(rawName).replace(/_/g, ' ')).trim();
            if (normalized && !categories.includes(normalized)) {
                categories.push(normalized);
            }
        }

        const resolvedTitle = parsed.title || requestedTitle;
        return {
            title: requestedTitle,
            requestedTitle,
            resolvedTitle,
            plaintext,
            categories,
            converterVersion: 2,
            fetchStatus: plaintext ? 'ok' : 'empty',
        };
    };

    const pages = [];
    let completedCount = 0;

    for (let offset = 0; offset < total; offset += PARSE_BATCH_FLUSH_SIZE) {
        if (signal?.aborted) {
            throw new WikiScrapeError('aborted', 'Wiki scrape cancelled');
        }
        if (stopToken?.stopped) {
            return { pages, stopped: true, remainingTitles: list.slice(offset) };
        }

        const chunk = list.slice(offset, offset + PARSE_BATCH_FLUSH_SIZE);
        const chunkResults = new Array(chunk.length);
        const attempted = new Array(chunk.length).fill(false);
        let nextIdx = 0;
        let firstError = null;

        const worker = async (workerSlot) => {
            while (true) {
                if (workerSlot >= effectiveConcurrency) return;
                if (firstError || signal?.aborted || stopToken?.stopped) return;
                const idx = nextIdx++;
                if (idx >= chunk.length) return;
                attempted[idx] = true;
                try {
                    chunkResults[idx] = await parseOne(chunk[idx]);
                } catch (error) {
                    if (!firstError) {
                        firstError = error;
                    }
                    return;
                }
                if (WIKI_SCRAPER_TIMINGS.parseDelayMs > 0 && nextIdx < chunk.length && !stopToken?.stopped && !signal?.aborted) {
                    try {
                        await sleepAbortable(WIKI_SCRAPER_TIMINGS.parseDelayMs, signal);
                    } catch (error) {
                        if (!firstError) firstError = error;
                        return;
                    }
                }
            }
        };

        const workerCount = Math.min(effectiveConcurrency, chunk.length);
        await Promise.all(Array.from({ length: workerCount }, (_, slot) => worker(slot)));

        if (firstError) {
            throw firstError;
        }
        if (signal?.aborted) {
            throw new WikiScrapeError('aborted', 'Wiki scrape cancelled');
        }

        const batchPages = [];
        const unattemptedInChunk = [];
        for (let i = 0; i < chunk.length; i++) {
            if (chunkResults[i]) {
                batchPages.push(chunkResults[i]);
            } else if (!attempted[i]) {
                unattemptedInChunk.push(chunk[i]);
            }
        }

        if (batchPages.length > 0) {
            pages.push(...batchPages);
            completedCount += batchPages.length;
            await onBatch?.(batchPages);
            onProgress?.({ phase: 'content', done: completedCount, total });
        }

        if (stopToken?.stopped) {
            return {
                pages,
                stopped: true,
                remainingTitles: [...unattemptedInChunk, ...list.slice(offset + chunk.length)],
            };
        }
    }

    return { pages, stopped: false, remainingTitles: [] };
}

// ---------------------------------------------------------------------------
// MediaWiki live search, live categories, and fast title-only local indexing
// ---------------------------------------------------------------------------

const titleSearchDisabledApis = new Set();
const e621WildcardModeByBase = new Map();

/** Test helper to clear memoized API capability flags between tests. */
export function _resetLiveSearchCachesForTests() {
    titleSearchDisabledApis.clear();
    e621WildcardModeByBase.clear();
}

function rankSearchHits(items, query) {
    const qLower = String(query ?? '').trim().toLowerCase();
    const score = (title) => {
        const lower = String(title ?? '').toLowerCase();
        if (lower === qLower) return 0;
        if (lower.startsWith(qLower)) return 1;
        if (lower.includes(qLower)) return 2;
        return 3;
    };
    return items.sort((a, b) => {
        const diff = score(a.title) - score(b.title);
        if (diff !== 0) return diff;
        return (a._order ?? 0) - (b._order ?? 0);
    });
}

/**
 * Live server-side title search for Fandom and MediaWiki wikis.
 * Runs `generator=prefixsearch` + `generator=search` (`gsrwhat=title`) in
 * parallel, merges and deduplicates results (exact → prefix → contains), and
 * auto-falls back when a wiki disables title search (`search-title-disabled`).
 */
export async function searchMediaWikiLive(apiUrl, query, { contentNamespaces = [0], limit = 25, signal } = {}) {
    const trimmed = String(query ?? '').trim();
    if (!trimmed) {
        return [];
    }
    const cappedLimit = Math.max(1, Math.min(50, Number(limit) || 25));
    const nsParam = (Array.isArray(contentNamespaces) && contentNamespaces.length > 0 ? contentNamespaces : [0]).join('|');

    const prefixParams = new URLSearchParams({
        action: 'query',
        generator: 'prefixsearch',
        gpssearch: trimmed,
        gpsnamespace: nsParam,
        gpslimit: String(cappedLimit),
        prop: 'info',
        inprop: 'url',
        format: 'json',
        origin: '*',
    });

    const runPrefix = () => fetchApiJson(`${apiUrl}?${prefixParams}`, { signal });

    const runTitleSearch = async () => {
        if (titleSearchDisabledApis.has(apiUrl)) {
            return null;
        }
        const searchParams = new URLSearchParams({
            action: 'query',
            generator: 'search',
            gsrsearch: trimmed,
            gsrwhat: 'title',
            gsrnamespace: nsParam,
            gsrlimit: String(cappedLimit),
            prop: 'info',
            inprop: 'url',
            format: 'json',
            origin: '*',
        });
        const data = await fetchApiJson(`${apiUrl}?${searchParams}`, { signal });
        const errCode = String(data?.error?.code ?? '').toLowerCase();
        if (errCode === 'search-title-disabled' || errCode === 'search-text-disabled') {
            titleSearchDisabledApis.add(apiUrl);
            return null;
        }
        if (data?.error) {
            return null;
        }
        return data;
    };

    const [prefixSettled, searchSettled] = await Promise.allSettled([runPrefix(), runTitleSearch()]);

    if (signal?.aborted) {
        throw new WikiScrapeError('aborted', 'Wiki search cancelled');
    }
    if (prefixSettled.status === 'rejected' && prefixSettled.reason?.code === 'aborted') {
        throw prefixSettled.reason;
    }
    if (searchSettled.status === 'rejected' && searchSettled.reason?.code === 'aborted') {
        throw searchSettled.reason;
    }
    if (prefixSettled.status === 'rejected' && searchSettled.status === 'rejected') {
        throw toWikiScrapeError(prefixSettled.reason);
    }

    const prefixData = prefixSettled.status === 'fulfilled' ? prefixSettled.value : null;
    const searchData = searchSettled.status === 'fulfilled' ? searchSettled.value : null;

    if (prefixData?.error && !searchData?.query) {
        throw new WikiScrapeError('api', `MediaWiki search error: ${prefixData.error.info ?? prefixData.error.code}`);
    }

    const byTitle = new Map();
    const collect = (data, baseOrder) => {
        const pages = Object.values(data?.query?.pages ?? {})
            .filter(p => p?.title && !('missing' in p) && !('invalid' in p))
            .sort((a, b) => (a.index ?? 9999) - (b.index ?? 9999));
        pages.forEach((p, idx) => {
            if (!byTitle.has(p.title)) {
                byTitle.set(p.title, {
                    title: p.title,
                    url: p.fullurl ?? '',
                    sizeBytes: Number(p.length) || 0,
                    touched: Date.parse(p.touched ?? '') || 0,
                    categories: [],
                    _order: baseOrder + idx,
                });
            }
        });
    };

    collect(prefixData, 0);
    collect(searchData, 1000);

    return rankSearchHits([...byTitle.values()], trimmed)
        .slice(0, cappedLimit)
        .map(({ _order, ...record }) => record);
}

/**
 * Lists non-empty, non-hidden categories on a MediaWiki/Fandom wiki, optionally
 * filtered by prefix (`list=allcategories`).
 */
export async function listMediaWikiCategories(apiUrl, { prefix = '', limit = 50, signal } = {}) {
    const cappedLimit = Math.max(1, Math.min(500, Number(limit) || 50));
    const params = new URLSearchParams({
        action: 'query',
        list: 'allcategories',
        acmin: '1',
        acprop: 'size|hidden',
        aclimit: String(cappedLimit),
        format: 'json',
        origin: '*',
    });
    const trimmed = String(prefix ?? '').trim();
    if (trimmed) {
        params.set('acprefix', trimmed);
    }

    const data = await fetchApiJson(`${apiUrl}?${params}`, { signal });
    if (data?.error) {
        throw new WikiScrapeError('api', `MediaWiki category list error: ${data.error.info ?? data.error.code}`);
    }

    const out = [];
    for (const cat of data?.query?.allcategories ?? []) {
        if (!cat) continue;
        if ('hidden' in cat && cat.hidden !== false) continue;
        const name = String(cat['*'] ?? cat.category ?? '').trim();
        const pages = Number(cat.pages ?? cat.size ?? 0) || 0;
        if (name && pages > 0) {
            out.push({ name, pages });
        }
    }
    return out;
}

/**
 * Fetches article members of a single MediaWiki category (`generator=categorymembers`).
 */
export async function getCategoryMembers(apiUrl, category, { contentNamespaces = [0], maxPages = 500, signal, stopToken, onProgress } = {}) {
    const cleanName = categoryName(String(category ?? '').trim()).trim();
    if (!cleanName) {
        return { pages: [], truncated: false, stopped: false };
    }
    const cmtitle = `Category:${cleanName}`;
    const nsParam = (Array.isArray(contentNamespaces) && contentNamespaces.length > 0 ? contentNamespaces : [0]).join('|');
    const cap = Math.max(1, Number(maxPages) || 500);

    const byTitle = new Map();
    let gcmcontinue = null;

    for (;;) {
        if (signal?.aborted) {
            throw new WikiScrapeError('aborted', 'Category browse cancelled');
        }
        if (stopToken?.stopped) {
            return { pages: [...byTitle.values()], truncated: false, stopped: true };
        }

        const remaining = cap - byTitle.size;
        if (remaining <= 0) {
            return { pages: [...byTitle.values()], truncated: Boolean(gcmcontinue), stopped: false };
        }

        const params = new URLSearchParams({
            action: 'query',
            generator: 'categorymembers',
            gcmtitle: cmtitle,
            gcmtype: 'page',
            gcmnamespace: nsParam,
            gcmlimit: String(Math.min(500, remaining)),
            prop: 'info',
            inprop: 'url',
            format: 'json',
            origin: '*',
        });
        if (gcmcontinue) {
            params.set('gcmcontinue', gcmcontinue);
        }

        const data = await fetchApiJson(`${apiUrl}?${params}`, { signal });
        if (data?.error) {
            throw new WikiScrapeError('api', `MediaWiki category error: ${data.error.info ?? data.error.code}`);
        }

        for (const page of Object.values(data?.query?.pages ?? {})) {
            if (!page?.title || 'missing' in page || 'invalid' in page) continue;
            if (!byTitle.has(page.title)) {
                byTitle.set(page.title, {
                    title: page.title,
                    url: page.fullurl ?? '',
                    sizeBytes: Number(page.length) || 0,
                    touched: Date.parse(page.touched ?? '') || 0,
                    categories: [cleanName],
                });
            }
        }

        onProgress?.({ phase: 'category', done: byTitle.size, total: null });

        gcmcontinue = data?.continue?.gcmcontinue ?? null;
        if (!gcmcontinue) {
            return { pages: [...byTitle.values()], truncated: false, stopped: false };
        }
        if (byTitle.size >= cap) {
            return { pages: [...byTitle.values()], truncated: true, stopped: false };
        }
        if (WIKI_SCRAPER_TIMINGS.enumDelayMs > 0) {
            await sleepAbortable(WIKI_SCRAPER_TIMINGS.enumDelayMs, signal);
        }
    }
}

/**
 * Fast title-only local enumeration (`generator=allpages` + `prop=info`, NO
 * `prop=categories`), fetching 500 non-redirect titles per request across all
 * content namespaces. Used by Advanced → "Index all titles locally".
 */
export async function enumerateMediaWikiTitles(apiUrl, { contentNamespaces = [0], resumeContinue, onBatch, onProgress, signal, stopToken } = {}) {
    const namespaces = Array.isArray(contentNamespaces) && contentNamespaces.length > 0 ? contentNamespaces : [0];
    let nsIndex = 0;
    let continueBlob = null;

    if (resumeContinue && typeof resumeContinue === 'object') {
        if (typeof resumeContinue.nsIndex === 'number') {
            nsIndex = Math.max(0, Math.min(namespaces.length - 1, resumeContinue.nsIndex));
            continueBlob = resumeContinue.continue ?? null;
        } else {
            continueBlob = resumeContinue;
        }
    }

    let count = 0;

    while (nsIndex < namespaces.length) {
        if (signal?.aborted) {
            throw new WikiScrapeError('aborted', 'Wiki index cancelled');
        }
        if (stopToken?.stopped) {
            const checkpoint = { nsIndex, continue: continueBlob };
            return { count, continue: checkpoint, stopped: true };
        }

        const ns = namespaces[nsIndex];
        const params = new URLSearchParams({
            action: 'query',
            generator: 'allpages',
            gaplimit: '500',
            gapnamespace: String(ns),
            gapfilterredir: 'nonredirects',
            prop: 'info',
            inprop: 'url',
            format: 'json',
            origin: '*',
        });
        for (const [key, value] of Object.entries(continueBlob ?? {})) {
            params.set(key, String(value));
        }

        const data = await fetchApiJson(`${apiUrl}?${params}`, { signal });
        if (data?.error) {
            throw new WikiScrapeError('api', `MediaWiki API error: ${data.error.info ?? data.error.code}`);
        }
        if (data?.['query-continue']) {
            throw new WikiScrapeError('api', 'This wiki\'s MediaWiki version is too old for title indexing.');
        }

        const records = [];
        for (const page of Object.values(data?.query?.pages ?? {})) {
            if (!page?.title || 'missing' in page || 'invalid' in page) continue;
            records.push({
                title: page.title,
                url: page.fullurl ?? '',
                categories: [],
                sizeBytes: Number(page.length) || 0,
                touched: Date.parse(page.touched ?? '') || 0,
            });
        }

        const nextContinue = data?.continue ?? null;
        let nextCheckpoint = null;
        let complete = false;
        if (nextContinue) {
            continueBlob = nextContinue;
            nextCheckpoint = { nsIndex, continue: nextContinue };
        } else {
            nsIndex += 1;
            continueBlob = null;
            if (nsIndex < namespaces.length) {
                nextCheckpoint = { nsIndex, continue: null };
            } else {
                complete = true;
            }
        }

        count += records.length;
        if (records.length > 0 || complete) {
            await onBatch?.(records, { continue: nextCheckpoint, complete });
        }
        onProgress?.({ phase: 'titles', done: count, total: null });

        if (!complete && WIKI_SCRAPER_TIMINGS.enumDelayMs > 0) {
            await sleepAbortable(WIKI_SCRAPER_TIMINGS.enumDelayMs, signal);
        }
    }

    return { count, continue: null, stopped: false };
}

// ---------------------------------------------------------------------------
// e621 / e926 adapter
// ---------------------------------------------------------------------------

/**
 * Resolves user input to an e621-family base URL (`https://e621.net` or
 * `https://e926.net`).
 */
export function resolveE621Base(input) {
    const trimmed = String(input ?? '').trim();
    if (!trimmed) {
        return 'https://e621.net';
    }
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    let hostname;
    try {
        hostname = new URL(withScheme).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
        throw new WikiScrapeError('api', `Invalid e621 URL: ${input}`);
    }
    if (!E621_ALLOWED_HOSTS.has(hostname)) {
        throw new WikiScrapeError('api', `Only e621.net / e926.net are supported by the e621 adapter (got "${hostname}").`);
    }
    return `https://${hostname}`;
}

/**
 * Converts e621 DText markup to markdown/plaintext, keeping display text and
 * shifting `h1.`–`h6.` down by 1 level (`##`–`######`) so `# ` stays exclusive
 * to the page title.
 */
export function dtextToPlaintext(dtext) {
    let text = String(dtext ?? '').replace(/\r\n/g, '\n');

    text = text.replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, '$2');
    text = text.replace(/\[\[([^\]]+)\]\]/g, '$1');
    text = text.replace(/\{\{([^}|]*)\|([^}]*)\}\}/g, '$2');
    text = text.replace(/\{\{([^}]+)\}\}/g, '$1');

    text = text.replace(/"([^"\n]+)":\[[^\]]*\]/g, '$1');
    text = text.replace(/"([^"\n]+)":(?:https?:\/\/|\/)\S+/g, '$1');

    text = text.replace(/^h([1-6])(?:#[^.\n]*)?\.[ \t]*/gm, (_, n) => `${'#'.repeat(Math.min(6, Number(n) + 1))} `);

    text = text.replace(/\[section(?:,expanded)?=([^\]]*)\]/gi, '\n$1\n');
    text = text.replace(/\[\/?(?:section(?:,expanded)?|quote|code|table|thead|tbody|tr|th|td|nodtext)\]/gi, '');

    text = text.replace(/\[\/?(?:b|i|u|s|o|sup|sub|spoiler)\]/gi, '');
    text = text.replace(/\[color=[^\]]*\]|\[\/color\]/gi, '');

    text = text.replace(/\bthumb #\d+\b/g, '');

    return text.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

function mapE621Item(item) {
    if (item?.is_deleted) {
        return null;
    }
    const title = typeof item?.title === 'string' ? item.title.trim() : '';
    const body = typeof item?.body === 'string' ? item.body : '';
    if (!title || !body.trim()) {
        return null;
    }
    const rawCategory = item?.category_id ?? item?.category_name;
    let categories = [];
    if (rawCategory !== undefined && rawCategory !== null) {
        const catId = Number(rawCategory);
        categories = Number.isFinite(catId)
            ? [E621_CATEGORY_NAMES[catId] ?? 'other']
            : [String(rawCategory)];
    }
    return {
        title,
        url: '',
        categories,
        sizeBytes: body.length,
        touched: Date.parse(item?.updated_at ?? '') || 0,
        plaintext: dtextToPlaintext(body),
        contentFetched: true,
        converterVersion: 2,
        fetchStatus: 'ok',
    };
}

/**
 * Walks the e621/e926 wiki-page corpus incrementally with a resumable id
 * cursor (`page=b<id>`), used only under Advanced → "Index all titles locally".
 */
export async function enumerateE621Pages({ url, resumeCursor, onBatch, onProgress, signal, stopToken } = {}) {
    const base = resolveE621Base(url);
    let cursor = Number.isFinite(resumeCursor) ? resumeCursor : E621_MAX_ID_SENTINEL;
    let count = 0;

    for (;;) {
        if (signal?.aborted) {
            throw new WikiScrapeError('aborted', 'Wiki scrape cancelled');
        }
        if (stopToken?.stopped) {
            return { count, cursor, done: false, stopped: true };
        }

        const params = new URLSearchParams({
            limit: String(E621_PAGE_LIMIT),
            page: `b${cursor}`,
        });
        const data = await fetchApiJson(`${base}/wiki_pages.json?${params}`, { signal });

        const items = Array.isArray(data) ? data
            : Array.isArray(data?.wiki_pages) ? data.wiki_pages : [];
        if (items.length === 0) {
            return { count, cursor, done: true, stopped: false };
        }

        let minId = Infinity;
        const records = [];
        for (const item of items) {
            const id = Number(item?.id);
            if (Number.isFinite(id) && id < minId) {
                minId = id;
            }
            const record = mapE621Item(item);
            if (record) {
                records.push(record);
            }
        }

        count += records.length;
        const nextCursor = Number.isFinite(minId) ? minId : cursor;
        await onBatch?.(records, nextCursor);
        onProgress?.({ phase: 'titles', done: count, total: null });

        if (!Number.isFinite(minId) || minId >= cursor) {
            return { count, cursor, done: true, stopped: false };
        }
        cursor = minId;

        if (items.length < E621_PAGE_LIMIT) {
            return { count, cursor, done: true, stopped: false };
        }
        if (WIKI_SCRAPER_TIMINGS.e621DelayMs > 0) {
            await sleepAbortable(WIKI_SCRAPER_TIMINGS.e621DelayMs, signal);
        }
    }
}

/**
 * Unified live search for e621/e926 wiki pages: normalizes spaces to underscores
 * and lowercase, tries wildcard `search[title]=*query*` first, and automatically
 * adapts & memoizes a fallback (`search[title]=exact` + `search[body_matches]=query`)
 * if the server rejects or ignores `*` wildcards.
 */
export async function searchE621Live(baseUrl, query, { limit = 25, signal } = {}) {
    const base = resolveE621Base(baseUrl);
    const normalized = String(query ?? '').trim().toLowerCase().replace(/\s+/g, '_');
    if (!normalized) {
        return [];
    }
    const cappedLimit = Math.max(1, Math.min(50, Number(limit) || 25));

    const fetchItems = async (paramsObj) => {
        const params = new URLSearchParams({ ...paramsObj, limit: String(cappedLimit) });
        const data = await fetchApiJson(`${base}/wiki_pages.json?${params}`, { signal });
        return Array.isArray(data) ? data
            : Array.isArray(data?.wiki_pages) ? data.wiki_pages : [];
    };

    const mapWithUrl = (rawItems) => {
        const seen = new Map();
        rawItems.forEach((item, idx) => {
            const mapped = mapE621Item(item);
            if (!mapped || seen.has(mapped.title)) return;
            seen.set(mapped.title, {
                ...mapped,
                url: `${base}/wiki_pages/show_or_new?title=${encodeURIComponent(mapped.title)}`,
                _order: idx,
            });
        });
        const cleanQuery = normalized.replace(/\*/g, '');
        return rankSearchHits([...seen.values()], cleanQuery)
            .slice(0, cappedLimit)
            .map(({ _order, ...record }) => record);
    };

    const runFallback = async () => {
        const cleanQuery = normalized.replace(/\*/g, '');
        const [exactSettled, bodySettled] = await Promise.allSettled([
            fetchItems({ 'search[title]': cleanQuery }),
            fetchItems({ 'search[body_matches]': cleanQuery }),
        ]);
        if (signal?.aborted) {
            throw new WikiScrapeError('aborted', 'Wiki search cancelled');
        }
        if (exactSettled.status === 'rejected' && exactSettled.reason?.code === 'aborted') {
            throw exactSettled.reason;
        }
        if (bodySettled.status === 'rejected' && bodySettled.reason?.code === 'aborted') {
            throw bodySettled.reason;
        }
        if (exactSettled.status === 'rejected' && bodySettled.status === 'rejected') {
            throw toWikiScrapeError(exactSettled.reason);
        }
        const combined = [
            ...(exactSettled.status === 'fulfilled' ? exactSettled.value : []),
            ...(bodySettled.status === 'fulfilled' ? bodySettled.value : []),
        ];
        return mapWithUrl(combined);
    };

    const mode = e621WildcardModeByBase.get(base);
    if (mode === 'fallback') {
        return runFallback();
    }

    const wildcardQuery = normalized.includes('*') ? normalized : `*${normalized}*`;
    try {
        const items = await fetchItems({ 'search[title]': wildcardQuery });
        const mapped = mapWithUrl(items);
        if (mapped.length > 0) {
            e621WildcardModeByBase.set(base, 'wildcard');
            return mapped;
        }
        if (!mode && !normalized.includes('*')) {
            const fallbackHits = await runFallback();
            if (fallbackHits.length > 0) {
                e621WildcardModeByBase.set(base, 'fallback');
                return fallbackHits;
            }
        }
        return [];
    } catch (error) {
        if (signal?.aborted || error?.code === 'aborted') {
            throw error instanceof WikiScrapeError ? error : new WikiScrapeError('aborted', 'Wiki search cancelled');
        }
        if (error instanceof ApiHttpError && (error.status === 400 || error.status === 422)) {
            e621WildcardModeByBase.set(base, 'fallback');
            return runFallback();
        }
        throw toWikiScrapeError(error);
    }
}
