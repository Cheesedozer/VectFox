/**
 * ============================================================================
 * WIKI LIBRARY SERVICE
 * ============================================================================
 * DOM-free orchestrator for the unified Wiki Picker & cache:
 *   - Connects any wiki by URL (`connectWiki`) via auto-detection + siteinfo
 *   - Live server-side title search (`searchLive`) and category browsing
 *     (`browseCategories`, `getCategoryPages`)
 *   - On-demand rendered HTML fetching (`fetchContentForKeys`, `refreshLegacyPages`)
 *     persisting batches atomically to IndexedDB before advancing
 *   - Optional fast title-only local indexing (`startTitleIndex`, `resumeTitleIndex`)
 *     for local `/regex/` search
 *   - Cross-wiki selection basket (`saveAndAddToBasket`, `addToBasket`,
 *     `removeFromBasket`, `clearBasket`, `materializeBasket`)
 *
 * One background task at a time with two stop semantics:
 *   stopAndKeep()  graceful stop — keeps persisted batches & resume checkpoint
 *   cancelHard()   aborts in-flight requests — persisted batches remain intact
 *
 * Events: 'task-status', 'pages-added', 'pages-fetched', 'library-updated',
 * 'basket-changed'.
 *
 * @module wikiLibraryService
 */

import { getStringHash } from '../../../../utils.js';
import {
    detectWikiSource,
    probeMediaWiki,
    enumerateMediaWikiTitles,
    fetchParsedPages,
    searchMediaWikiLive,
    listMediaWikiCategories,
    getCategoryMembers,
    enumerateE621Pages,
    searchE621Live,
    formatWikiPages,
    WikiScrapeError,
    WIKI_SCRAPER_TIMINGS,
} from './wiki-scraper.js';
import {
    pageKey,
    upsertLibrary,
    getLibrary,
    listLibraries,
    deleteLibrary,
    commitPageBatch,
    getPage,
    getPages,
    getPageMetaByLibrary,
    getLegacyPageKeys,
    getPagesByLibrary,
    updatePageContents,
    basketAdd,
    basketRemove,
    basketClear,
    basketList,
    estimateUsage,
    isStoreAvailable,
    isUsingMemoryFallback,
    WikiLibraryError,
} from './wiki-library-store.js';
import { createWikiIndex } from './wiki-search-index.js';
import { log } from './log.js';

// e621's wiki-page id space (~120k) at 320/request — confirm dialog estimate
const E621_WALK_REQUEST_ESTIMATE = Math.ceil(120000 / 320);

// ---------------------------------------------------------------------------
// Event emitter
// ---------------------------------------------------------------------------

const listeners = new Map();

/**
 * @param {string} event
 * @param {Function} handler
 * @returns {Function} Unsubscribe
 */
export function on(event, handler) {
    let set = listeners.get(event);
    if (!set) {
        set = new Set();
        listeners.set(event, set);
    }
    set.add(handler);
    return () => set.delete(handler);
}

function emit(event, payload) {
    for (const handler of listeners.get(event) ?? []) {
        try {
            handler(payload);
        } catch (error) {
            log.error('[WikiLibrary] Event handler failed:', event, error);
        }
    }
}

// ---------------------------------------------------------------------------
// Index lifecycle (metadata-only load — never pulls page bodies into RAM)
// ---------------------------------------------------------------------------

let index = null;
let indexLoadPromise = null;

async function ensureIndexLoaded() {
    if (index) {
        return index;
    }
    if (!indexLoadPromise) {
        indexLoadPromise = (async () => {
            const fresh = createWikiIndex();
            const libraries = await listLibraries();
            for (const library of libraries) {
                const metas = await getPageMetaByLibrary(library.id);
                fresh.addDocs(metas);
            }
            index = fresh;
            return fresh;
        })();
        indexLoadPromise.catch(() => { indexLoadPromise = null; });
    }
    return indexLoadPromise;
}

/** Search over the loaded local index (loads metadata on first use). */
export async function search(options) {
    const idx = await ensureIndexLoaded();
    return idx.search(options ?? {});
}

// ---------------------------------------------------------------------------
// Task lifecycle
// ---------------------------------------------------------------------------

/** @type {{libraryId: string, kind: string, abortController: AbortController, stopToken: {stopped: boolean}, phase: string, done: number, total: number|null}|null} */
let activeTask = null;

export function getActiveTask() {
    return activeTask;
}

export function isBusy() {
    return activeTask !== null;
}

/** Graceful stop: keep everything persisted so far, checkpoint for resume. */
export function stopAndKeep() {
    if (activeTask) {
        activeTask.stopToken.stopped = true;
    }
}

/** Hard cancel: abort in-flight requests (persisted batches remain). */
export function cancelHard() {
    if (activeTask) {
        activeTask.abortController.abort();
    }
}

function updateTaskProgress(phase, done, total) {
    if (activeTask) {
        activeTask.phase = phase;
        activeTask.done = done;
        activeTask.total = total ?? null;
        emit('task-status', { task: { ...activeTask } });
    }
}

async function withTask(kind, libraryId, work) {
    if (activeTask) {
        throw new WikiLibraryError('busy', 'Another Wiki Library task is already running — stop it first.');
    }
    activeTask = {
        libraryId,
        kind,
        abortController: new AbortController(),
        stopToken: { stopped: false },
        phase: 'starting',
        done: 0,
        total: null,
    };
    emit('task-status', { task: { ...activeTask } });
    try {
        return await work(activeTask);
    } finally {
        activeTask = null;
        emit('task-status', { task: null });
    }
}

// ---------------------------------------------------------------------------
// Library identity & batch helper
// ---------------------------------------------------------------------------

/**
 * Whether a library has an interrupted title index worth resuming.
 */
export function isResumable(library) {
    return !!library && !library.enumComplete
        && (library.checkpoint != null || (library.titleCount ?? 0) > 0);
}

/**
 * Derives a stable library id + display name from the RESOLVED API endpoint.
 * Preserves localized Fandom paths (e.g. `fandom:fallout/es`) and distinguishes
 * `e926-wiki` from `e621-wiki`.
 */
export function deriveLibraryIdentity(wikiType, apiUrl, siteName) {
    if (wikiType === 'e621') {
        const host = new URL(apiUrl).hostname.toLowerCase().replace(/^www\./, '');
        return {
            id: `e621:${host}`,
            name: host.startsWith('e926') ? 'e926-wiki' : 'e621-wiki',
        };
    }
    const url = new URL(apiUrl);
    const path = url.pathname.replace(/\/api\.php$/, '').replace(/\/+$/, '');
    if (wikiType === 'fandom') {
        const fandomId = url.hostname.split('.')[0];
        const fallbackName = path ? `${fandomId} (${path.replace(/^\/+/, '')})` : fandomId;
        return {
            id: `fandom:${fandomId}${path}`,
            name: siteName || fallbackName,
        };
    }
    return {
        id: `mediawiki:${url.hostname}${path}`,
        name: siteName || url.hostname,
    };
}

async function commitAndEmitBatch(library, records, libraryPatch = {}) {
    const { library: updated } = await commitPageBatch(library.id, records, libraryPatch);
    if (updated) {
        Object.assign(library, updated);
        emit('library-updated', { library: { ...updated } });
    }
    if (records.length > 0) {
        emit('pages-added', { libraryId: library.id, records });
    }
    return updated;
}

// ---------------------------------------------------------------------------
// Unified Wiki Picker workflow: connect, live search, live categories,
// optional fast title-only local index, and legacy page refresh
// ---------------------------------------------------------------------------

/**
 * Auto-detects a wiki from any user-pasted URL, probes its API once for
 * siteinfo (name, article count, content namespaces), upserts the library
 * row, and returns `{ library, suggestedTitle }` ready for the Wiki Picker.
 */
export async function connectWiki(input, { signal } = {}) {
    const detected = detectWikiSource(input);
    let apiUrl;
    let siteName = '';
    let articleCount = 0;
    let contentNamespaces = [0];

    if (detected.wikiType === 'e621') {
        apiUrl = detected.baseUrl;
    } else {
        const info = await probeMediaWiki(detected.candidates, { signal });
        apiUrl = info.apiUrl;
        siteName = info.siteName;
        articleCount = info.articleCount;
        contentNamespaces = info.contentNamespaces;
    }

    const identity = deriveLibraryIdentity(detected.wikiType, apiUrl, siteName);
    const library = await upsertLibrary({
        id: identity.id,
        wikiType: detected.wikiType,
        inputUrl: String(input ?? '').trim(),
        apiUrl,
        name: identity.name,
        articleCount,
        contentNamespaces,
        lastError: '',
    });
    emit('library-updated', { library: { ...library } });
    return { library, suggestedTitle: detected.suggestedTitle };
}

async function hydrateLiveResultsWithCache(libraryId, rawResults) {
    if (!rawResults.length) return [];
    const keys = rawResults.map(r => pageKey(libraryId, r.title));
    const cached = await getPages(keys, { includeBody: false });
    const cachedByKey = new Map(cached.map(c => [c.key, c]));

    return rawResults.map(r => {
        const key = pageKey(libraryId, r.title);
        const hit = cachedByKey.get(key);
        return {
            key,
            libraryId,
            title: r.title,
            url: r.url || hit?.url || '',
            categories: r.categories?.length ? r.categories : (hit?.categories ?? []),
            sizeBytes: r.sizeBytes || hit?.sizeBytes || 0,
            touched: r.touched || hit?.touched || 0,
            contentFetched: hit ? hit.contentFetched : (r.contentFetched ? 1 : 0),
            converterVersion: hit ? (hit.converterVersion ?? 1) : (r.converterVersion ?? 0),
            fetchStatus: hit ? (hit.fetchStatus ?? '') : (r.fetchStatus ?? ''),
            plaintextLength: hit?.plaintextLength ?? (r.plaintext?.length ?? 0),
        };
    });
}

/**
 * Live server-side title search for any connected wiki (Fandom, MediaWiki,
 * or e621/e926).
 */
export async function searchLive(libraryId, query, { limit = 25, signal } = {}) {
    const library = await getLibrary(libraryId);
    if (!library) {
        throw new WikiLibraryError('storage', `Unknown library: ${libraryId}`);
    }
    const trimmed = String(query ?? '').trim();
    if (!trimmed) {
        return [];
    }

    if (library.wikiType === 'e621') {
        const idx = await ensureIndexLoaded();
        const found = await searchE621Live(library.apiUrl, trimmed, { limit, signal });
        if (found.length === 0) {
            return [];
        }
        const full = found.map(r => ({
            ...r,
            libraryId: library.id,
            key: pageKey(library.id, r.title),
        }));
        await commitAndEmitBatch(library, full);
        idx.addDocs(full);
        return full.map(r => ({
            key: r.key,
            libraryId: r.libraryId,
            title: r.title,
            url: r.url,
            categories: r.categories,
            sizeBytes: r.sizeBytes,
            touched: r.touched,
            contentFetched: 1,
            converterVersion: r.converterVersion ?? 2,
            fetchStatus: r.fetchStatus ?? 'ok',
            plaintextLength: r.plaintext?.length ?? 0,
        }));
    }

    const hits = await searchMediaWikiLive(library.apiUrl, trimmed, {
        contentNamespaces: library.contentNamespaces,
        limit,
        signal,
    });
    return hydrateLiveResultsWithCache(library.id, hits);
}

/**
 * Live category listing for MediaWiki/Fandom wikis (`list=allcategories`).
 */
export async function browseCategories(libraryId, prefix = '', { limit = 50, signal } = {}) {
    const library = await getLibrary(libraryId);
    if (!library) {
        throw new WikiLibraryError('storage', `Unknown library: ${libraryId}`);
    }
    if (library.wikiType === 'e621') {
        return [];
    }
    return listMediaWikiCategories(library.apiUrl, { prefix, limit, signal });
}

/**
 * Fetches article members of a category on a MediaWiki/Fandom wiki and
 * hydrates them with local cache status badges.
 */
export async function getCategoryPages(libraryId, category, { maxPages = 500, signal } = {}) {
    const library = await getLibrary(libraryId);
    if (!library) {
        throw new WikiLibraryError('storage', `Unknown library: ${libraryId}`);
    }
    if (library.wikiType === 'e621') {
        return { pages: [], truncated: false };
    }
    const { pages, truncated } = await getCategoryMembers(library.apiUrl, category, {
        contentNamespaces: library.contentNamespaces,
        maxPages,
        signal,
    });
    const hydrated = await hydrateLiveResultsWithCache(library.id, pages);
    return { pages: hydrated, truncated };
}

async function runE621Enumeration(library, { signal, stopToken }) {
    const idx = await ensureIndexLoaded();
    const base = new URL(library.apiUrl).origin;
    const resumeCursor = !library.enumComplete && Number.isFinite(library.checkpoint)
        ? library.checkpoint
        : undefined;

    const result = await enumerateE621Pages({
        url: base,
        resumeCursor,
        signal,
        stopToken,
        onBatch: async (records, cursor) => {
            const full = records.map(r => ({
                ...r,
                libraryId: library.id,
                key: pageKey(library.id, r.title),
                url: `${base}/wiki_pages/show_or_new?title=${encodeURIComponent(r.title)}`,
            }));
            await commitAndEmitBatch(library, full, { checkpoint: cursor });
            idx.addDocs(full);
        },
        onProgress: (p) => updateTaskProgress('titles', p.done, p.total),
    });

    if (result.done) {
        const updated = await upsertLibrary({ id: library.id, enumComplete: true });
        Object.assign(library, updated);
        emit('library-updated', { library: { ...updated } });
    }
    return { count: result.count, stopped: result.stopped, complete: result.done };
}

async function runTitleIndex(library, { signal, stopToken }) {
    const idx = await ensureIndexLoaded();
    try {
        if (library.wikiType === 'e621') {
            return await runE621Enumeration(library, { signal, stopToken });
        }
        const resumeContinue = !library.enumComplete && library.checkpoint ? library.checkpoint : undefined;
        const result = await enumerateMediaWikiTitles(library.apiUrl, {
            contentNamespaces: library.contentNamespaces,
            resumeContinue,
            signal,
            stopToken,
            onBatch: async (records, checkpoint) => {
                const full = records.map(r => ({ ...r, libraryId: library.id, key: pageKey(library.id, r.title) }));
                await commitAndEmitBatch(library, full, {
                    checkpoint: checkpoint.continue,
                    enumComplete: checkpoint.complete,
                });
                idx.addDocs(full);
            },
            onProgress: (p) => updateTaskProgress('titles', p.done, library.articleCount || p.total),
        });
        return { count: result.count, stopped: result.stopped, complete: !result.stopped && result.continue === null };
    } catch (error) {
        if (error instanceof WikiLibraryError && error.code === 'quota') {
            await upsertLibrary({ id: library.id, lastError: error.message });
            emit('library-updated', { library: { ...(await getLibrary(library.id)) } });
            return { count: 0, stopped: true, complete: false, quota: true };
        }
        if (!(error instanceof WikiScrapeError && error.code === 'aborted')) {
            await upsertLibrary({ id: library.id, lastError: error?.message ?? String(error) })
                .catch(() => { /* storage may be the thing that failed */ });
        }
        throw error;
    }
}

/**
 * Starts (or resumes) fast title-only local indexing for a connected library
 * (Advanced tab — enables local `/regex/` search across all titles).
 */
export async function startTitleIndex(libraryId) {
    await ensureIndexLoaded();
    const library = await getLibrary(libraryId);
    if (!library) {
        throw new WikiLibraryError('storage', `Unknown library: ${libraryId}`);
    }
    return withTask('enumerate', libraryId, async (task) => {
        const result = await runTitleIndex(library, {
            signal: task.abortController.signal,
            stopToken: task.stopToken,
        });
        return { libraryId, ...result };
    });
}

/** Alias for resuming an interrupted title index from its checkpoint. */
export const resumeTitleIndex = startTitleIndex;

/**
 * Estimates the request count and duration for Advanced → "Index all titles locally".
 */
export async function estimateTitleIndex(libraryId) {
    const library = await getLibrary(libraryId);
    const wikiType = library?.wikiType ?? libraryId.split(':')[0];
    if (wikiType === 'e621') {
        const requests = library?.enumComplete ? 0 : E621_WALK_REQUEST_ESTIMATE;
        return {
            articleCount: library?.articleCount ?? 0,
            titleCount: library?.titleCount ?? 0,
            requests,
            estMs: requests * WIKI_SCRAPER_TIMINGS.e621DelayMs,
        };
    }
    const total = Math.max(library?.articleCount ?? 0, library?.titleCount ?? 0);
    const remaining = library?.enumComplete ? 0 : Math.max(0, total - (library?.titleCount ?? 0));
    const requests = remaining > 0 ? Math.ceil(remaining / 500) : (library?.enumComplete ? 0 : 1);
    return {
        articleCount: library?.articleCount ?? 0,
        titleCount: library?.titleCount ?? 0,
        requests,
        estMs: requests * WIKI_SCRAPER_TIMINGS.enumDelayMs,
    };
}

/**
 * Re-fetches all cached pages in a library that are still on legacy
 * converterVersion === 1 (raw wikitext) via `action=parse`.
 */
export async function refreshLegacyPages(libraryId) {
    const legacyKeys = await getLegacyPageKeys(libraryId);
    if (legacyKeys.length === 0) {
        return { fetched: 0, stopped: false };
    }
    return fetchContentForKeys(legacyKeys, { forceRefresh: true });
}

// ---------------------------------------------------------------------------
// Content fetching
// ---------------------------------------------------------------------------

async function runContentFetch(libraryId, keys, { forceRefresh = false, signal, stopToken }) {
    const idx = await ensureIndexLoaded();
    const library = await getLibrary(libraryId);
    if (!library) {
        throw new WikiLibraryError('storage', `Unknown library: ${libraryId}`);
    }
    const metas = await getPages(keys, { includeBody: false });
    const records = forceRefresh
        ? metas
        : metas.filter(r => !r.contentFetched && r.fetchStatus !== 'missing');
    if (records.length === 0) {
        return { fetched: 0, stopped: false };
    }
    if (library.wikiType === 'e621') {
        log.warn(`[WikiLibrary] ${records.length} unfetched e621 pages — skipping (bodies arrive with search/enumeration)`);
        return { fetched: 0, stopped: false };
    }

    const titles = records.map(r => r.title);
    let fetched = 0;
    const result = await fetchParsedPages(library.apiUrl, titles, {
        signal,
        stopToken,
        onBatch: async (pages) => {
            const updates = pages.map(p => ({
                key: pageKey(libraryId, p.requestedTitle ?? p.title),
                resolvedTitle: p.resolvedTitle,
                plaintext: p.plaintext,
                converterVersion: p.converterVersion ?? 2,
                fetchStatus: p.fetchStatus ?? (p.plaintext ? 'ok' : 'empty'),
                categories: p.categories,
            }));
            const stats = await updatePageContents(updates, { libraryId });
            fetched += stats.updated;
            if (stats.library) {
                Object.assign(library, stats.library);
                emit('library-updated', { library: { ...stats.library } });
            }

            const textByKey = new Map(updates.map(u => [u.key, u.plaintext]));
            const fresh = await getPages(updates.map(u => u.key), { includeBody: false });
            for (const record of fresh) {
                idx.updateDoc({ ...record, plaintext: textByKey.get(record.key) ?? '' });
            }
            emit('pages-fetched', { libraryId, records: fresh });
        },
        onProgress: (p) => updateTaskProgress('content', p.done, p.total),
    });

    return { fetched, stopped: result.stopped };
}

/**
 * Fetches content for specific pages (basket entries, refresh actions),
 * grouped per source library. Supports Stop & Keep mid-run and forceRefresh.
 */
export async function fetchContentForKeys(keys, { forceRefresh = false } = {}) {
    const byLibrary = new Map();
    for (const key of keys ?? []) {
        const libraryId = key.split('::')[0];
        if (!byLibrary.has(libraryId)) {
            byLibrary.set(libraryId, []);
        }
        byLibrary.get(libraryId).push(key);
    }
    return withTask('fetch', [...byLibrary.keys()].join(','), async (task) => {
        let fetched = 0;
        for (const [libraryId, libraryKeys] of byLibrary) {
            if (task.stopToken.stopped) {
                return { fetched, stopped: true };
            }
            const result = await runContentFetch(libraryId, libraryKeys, {
                forceRefresh,
                signal: task.abortController.signal,
                stopToken: task.stopToken,
            });
            fetched += result.fetched;
            if (result.stopped) {
                return { fetched, stopped: true };
            }
        }
        return { fetched, stopped: false };
    });
}

// ---------------------------------------------------------------------------
// Basket
// ---------------------------------------------------------------------------

async function emitBasketChanged() {
    const rows = await basketList();
    emit('basket-changed', { count: rows.length });
    return rows;
}

/** @param {string[]} keys - Page keys to add */
export async function addToBasket(keys) {
    const records = await getPages(keys ?? [], { includeBody: false });
    await basketAdd(records.map(r => ({ pageKey: r.key, libraryId: r.libraryId, title: r.title })));
    return emitBasketChanged();
}

/**
 * Persists metadata for live-search / category-browse selections into
 * `pages_meta` (without clobbering already-fetched bodies) and adds them to
 * the basket atomically.
 */
export async function saveAndAddToBasket(libraryId, pageMetas) {
    const valid = (pageMetas ?? []).filter(p => p?.title);
    if (valid.length === 0) {
        return basketList();
    }
    const idx = await ensureIndexLoaded();
    const library = await getLibrary(libraryId);
    if (!library) {
        throw new WikiLibraryError('storage', `Unknown library: ${libraryId}`);
    }
    const full = valid.map(p => ({
        libraryId,
        key: pageKey(libraryId, p.title),
        title: p.title,
        url: p.url ?? '',
        categories: Array.isArray(p.categories) ? p.categories : [],
        sizeBytes: Number(p.sizeBytes) || 0,
        touched: Number(p.touched) || 0,
    }));
    await commitAndEmitBatch(library, full);
    idx.addDocs(full);
    await basketAdd(full.map(r => ({ pageKey: r.key, libraryId: r.libraryId, title: r.title })));
    return emitBasketChanged();
}

/** @param {string[]} keys - Page keys to remove */
export async function removeFromBasket(keys) {
    await basketRemove(keys ?? []);
    return emitBasketChanged();
}

export async function clearBasket() {
    await basketClear();
    return emitBasketChanged();
}

/** @returns {Promise<import('./wiki-library-store.js').BasketRow[]>} */
export async function getBasket() {
    return basketList();
}

/**
 * Materializes the basket into the vectorizer's wiki sourceData shape.
 * Deterministically sorted by (libraryId, title) via basketList(), and
 * deduplicated by canonical `(libraryId, resolvedTitle || title)`.
 */
export async function materializeBasket() {
    const rows = await basketList();
    const records = await getPages(rows.map(r => r.pageKey));

    const unfetchedKeys = records.filter(r => !r.contentFetched && r.fetchStatus !== 'missing').map(r => r.key);
    const legacyKeys = records.filter(r => r.contentFetched && (r.converterVersion ?? 1) === 1).map(r => r.key);
    const skippedMissingCount = records.filter(r => r.fetchStatus === 'missing').length;
    const fetched = records.filter(r => r.contentFetched && r.plaintext);
    const seenCanonical = new Set();
    const pages = [];
    for (const r of fetched) {
        const canonicalTitle = r.resolvedTitle || r.title;
        const canonicalKey = `${r.libraryId}::${canonicalTitle}`;
        if (seenCanonical.has(canonicalKey)) {
            continue;
        }
        seenCanonical.add(canonicalKey);
        pages.push({ title: canonicalTitle, content: r.plaintext });
    }
    const combinedContent = formatWikiPages(pages);

    const libraryIds = [...new Set(records.map(r => r.libraryId))];
    let name = 'wiki-basket';
    if (libraryIds.length === 1) {
        name = (await getLibrary(libraryIds[0]))?.name || name;
    }

    const selectionDescriptor = records
        .map(r => `${r.key}:${getStringHash(r.plaintext ?? '')}`)
        .join('|');

    return {
        pages,
        combinedContent,
        pageCount: pages.length,
        name,
        libraryIds,
        unfetchedKeys,
        legacyKeys,
        skippedMissingCount,
        selectionDescriptor,
    };
}

// ---------------------------------------------------------------------------
// Maintenance / passthroughs
// ---------------------------------------------------------------------------

/**
 * Deletes a library everywhere: store (cascading to pages + basket rows),
 * in-memory index, and notifies subscribers.
 */
export async function removeLibrary(libraryId) {
    const result = await deleteLibrary(libraryId);
    if (index) {
        index.removeLibrary(libraryId);
    }
    emit('library-updated', { library: null, deletedId: libraryId });
    await emitBasketChanged();
    return result;
}

export {
    getLibrary,
    listLibraries,
    getPage,
    getPages,
    getPageMetaByLibrary,
    getLegacyPageKeys,
    getPagesByLibrary,
    estimateUsage,
    isStoreAvailable,
    isUsingMemoryFallback,
    pageKey,
    WikiLibraryError,
};
