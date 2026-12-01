/**
 * ============================================================================
 * WIKI LIBRARY STORE
 * ============================================================================
 * IndexedDB persistence for the Wiki Library (DB `vectfox-wiki-library`, v2):
 *   libraries   keyPath `id`       one row per wiki + metadata & checkpoints
 *   pages_meta  keyPath `key`      `${libraryId}::${title}` — lightweight metadata
 *   pages_body  keyPath `key`      `${libraryId}::${title}` — converted plaintext
 *   basket      keyPath `pageKey`  the cross-wiki selection basket
 *
 * Splitting metadata from page bodies prevents opening the Wiki Picker from
 * deserializing hundreds of megabytes of page text into browser RAM, and
 * dropping raw markup (`content`) cuts IndexedDB usage by >=50%.
 *
 * v1 -> v2 migration streams existing v1 `pages` rows via a cursor (never
 * `getAll()`), preserves every library, basket item, and fetched plaintext,
 * stamps legacy raw-wikitext pages with `converterVersion: 1` so the UI can
 * offer a one-click Refresh, and deletes the old `pages` store.
 *
 * When IndexedDB is unavailable (e.g. restricted private browsing), the store
 * transparently falls back to an in-memory Map store with identical semantics
 * so the app needs only one scraping/picker path.
 *
 * @module wikiLibraryStore
 */

import { log } from './log.js';

const DB_NAME = 'vectfox-wiki-library';
const DB_VERSION = 2;

/**
 * Error raised by the store, tagged with a machine-readable code:
 * - 'unavailable' IndexedDB missing or unopenable
 * - 'quota'       browser storage quota exceeded — treated as Stop & Keep
 * - 'storage'     any other IndexedDB failure
 */
export class WikiLibraryError extends Error {
    constructor(code, message, { cause } = {}) {
        super(message);
        this.name = 'WikiLibraryError';
        this.code = code;
        if (cause) this.cause = cause;
    }
}

/** Builds the pages/basket primary key for a page of a library. */
export function pageKey(libraryId, title) {
    return `${libraryId}::${title}`;
}

function toStoreError(error) {
    if (error instanceof WikiLibraryError) {
        return error;
    }
    const name = error?.name ?? '';
    if (name === 'QuotaExceededError') {
        return new WikiLibraryError('quota', 'Browser storage quota exceeded — free space in the Wiki Picker Cache tab.', { cause: error });
    }
    return new WikiLibraryError('storage', error?.message || 'Wiki library storage error', { cause: error });
}

// ---------------------------------------------------------------------------
// In-memory fallback (used transparently when IndexedDB is unavailable)
// ---------------------------------------------------------------------------

let useMemoryFallback = false;
const memStore = {
    libraries: new Map(),
    pagesMeta: new Map(),
    pagesBody: new Map(),
    basket: new Map(),
};

function clearMemoryStore() {
    memStore.libraries.clear();
    memStore.pagesMeta.clear();
    memStore.pagesBody.clear();
    memStore.basket.clear();
}

// ---------------------------------------------------------------------------
// IndexedDB connection & v1 -> v2 migration
// ---------------------------------------------------------------------------

let dbPromise = null;

function openDb() {
    if (dbPromise) {
        return dbPromise;
    }
    dbPromise = new Promise((resolve, reject) => {
        const idb = globalThis.indexedDB;
        if (!idb) {
            reject(new WikiLibraryError('unavailable', 'IndexedDB is not available in this browser.'));
            return;
        }
        let request;
        try {
            request = idb.open(DB_NAME, DB_VERSION);
        } catch (error) {
            reject(new WikiLibraryError('unavailable', 'IndexedDB could not be opened.', { cause: error }));
            return;
        }
        request.onupgradeneeded = (event) => {
            const db = request.result;
            const tx = request.transaction;

            if (!db.objectStoreNames.contains('libraries')) {
                db.createObjectStore('libraries', { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains('pages_meta')) {
                const meta = db.createObjectStore('pages_meta', { keyPath: 'key' });
                meta.createIndex('byLibrary', 'libraryId', { unique: false });
                meta.createIndex('byLibraryFetched', ['libraryId', 'contentFetched'], { unique: false });
            }
            if (!db.objectStoreNames.contains('pages_body')) {
                const body = db.createObjectStore('pages_body', { keyPath: 'key' });
                body.createIndex('byLibrary', 'libraryId', { unique: false });
            }
            if (!db.objectStoreNames.contains('basket')) {
                db.createObjectStore('basket', { keyPath: 'pageKey' });
            }

            // v1 -> v2 cursor-streaming migration: preserve libraries, basket,
            // and converted plaintext; drop unused raw `content`; stamp legacy
            // fetched rows with converterVersion=1; recompute accurate counters.
            if (event.oldVersion > 0 && event.oldVersion < 2 && db.objectStoreNames.contains('pages')) {
                const oldPages = tx.objectStore('pages');
                const metaStore = tx.objectStore('pages_meta');
                const bodyStore = tx.objectStore('pages_body');
                const libStore = tx.objectStore('libraries');
                const statsByLib = new Map();

                const cursorReq = oldPages.openCursor();
                cursorReq.onsuccess = () => {
                    const cursor = cursorReq.result;
                    if (cursor) {
                        const row = cursor.value;
                        const fetched = row.contentFetched ? 1 : 0;
                        const plaintext = fetched ? String(row.plaintext ?? '') : '';
                        const converterVersion = fetched ? (Number(row.converterVersion) || 1) : 0;
                        const fetchStatus = fetched ? (row.fetchStatus || (plaintext ? 'ok' : 'empty')) : '';
                        const metaRow = {
                            key: row.key ?? pageKey(row.libraryId, row.title),
                            libraryId: String(row.libraryId ?? ''),
                            title: String(row.title ?? ''),
                            url: String(row.url ?? ''),
                            categories: Array.isArray(row.categories) ? row.categories.map(String) : [],
                            sizeBytes: Number(row.sizeBytes) || 0,
                            touched: Number(row.touched) || 0,
                            contentFetched: fetched,
                            fetchedAt: Number(row.fetchedAt) || 0,
                            converterVersion,
                            fetchStatus,
                            plaintextLength: plaintext.length,
                        };
                        metaStore.put(metaRow);
                        if (fetched && plaintext) {
                            bodyStore.put({
                                key: metaRow.key,
                                libraryId: metaRow.libraryId,
                                plaintext,
                            });
                        }

                        let st = statsByLib.get(metaRow.libraryId);
                        if (!st) {
                            st = { titleCount: 0, fetchedCount: 0, bytesApprox: 0, legacyCount: 0 };
                            statsByLib.set(metaRow.libraryId, st);
                        }
                        st.titleCount += 1;
                        if (fetched) {
                            st.fetchedCount += 1;
                            st.bytesApprox += plaintext.length;
                            if (converterVersion === 1) {
                                st.legacyCount += 1;
                            }
                        }
                        cursor.continue();
                    } else {
                        db.deleteObjectStore('pages');
                        const libCursorReq = libStore.openCursor();
                        libCursorReq.onsuccess = () => {
                            const libCursor = libCursorReq.result;
                            if (!libCursor) return;
                            const lib = libCursor.value;
                            const st = statsByLib.get(lib.id) ?? {
                                titleCount: 0,
                                fetchedCount: 0,
                                bytesApprox: 0,
                                legacyCount: 0,
                            };
                            libCursor.update({
                                ...lib,
                                titleCount: st.titleCount,
                                fetchedCount: st.fetchedCount,
                                bytesApprox: st.bytesApprox,
                                legacyCount: st.legacyCount,
                            });
                            libCursor.continue();
                        };
                    }
                };
            }
        };
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => {
                db.close();
                dbPromise = null;
            };
            useMemoryFallback = false;
            resolve(db);
        };
        request.onerror = () => {
            reject(new WikiLibraryError('unavailable', 'IndexedDB could not be opened.', { cause: request.error }));
        };
    });
    dbPromise.catch(() => { dbPromise = null; });
    return dbPromise;
}

/** Promise wrapper for a single IDBRequest. */
function requestToPromise(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(toStoreError(request.error));
    });
}

/**
 * Runs `work(stores...)` inside one IndexedDB transaction and resolves once it commits.
 */
async function withTransaction(storeNames, mode, work) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        let tx;
        try {
            tx = db.transaction(storeNames, mode);
        } catch (error) {
            reject(toStoreError(error));
            return;
        }
        const stores = storeNames.map(name => tx.objectStore(name));
        let result;
        let workError = null;
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(toStoreError(workError ?? tx.error));
        tx.onerror = () => { workError = workError ?? tx.error; };
        Promise.resolve(work(...stores))
            .then(value => { result = value; })
            .catch(error => {
                workError = error;
                try { tx.abort(); } catch { /* already aborted */ }
            });
    });
}

/**
 * Runs `idbFn()` against IndexedDB, transparently falling back to `memFn()`
 * when IndexedDB is unavailable in this browser environment.
 */
async function runWithFallback(idbFn, memFn) {
    if (useMemoryFallback) {
        return memFn();
    }
    try {
        return await idbFn();
    } catch (error) {
        if (error instanceof WikiLibraryError && error.code === 'unavailable') {
            useMemoryFallback = true;
            log.warn('[WikiLibrary] IndexedDB unavailable — using ephemeral in-memory store for this session.');
            return memFn();
        }
        throw error;
    }
}

/** Whether persistent IndexedDB storage is available (false = ephemeral memory fallback). */
export async function isStoreAvailable() {
    try {
        await openDb();
        useMemoryFallback = false;
        return true;
    } catch {
        useMemoryFallback = true;
        return false;
    }
}

export function isUsingMemoryFallback() {
    return useMemoryFallback;
}

// ---------------------------------------------------------------------------
// Libraries
// ---------------------------------------------------------------------------

/**
 * @typedef {object} WikiLibrary
 * @property {string} id - `fandom:<id>` / `mediawiki:<host+path>` / `e621:<host>`
 * @property {string} wikiType - 'fandom' | 'mediawiki' | 'e621'
 * @property {string} inputUrl - What the user typed
 * @property {string} apiUrl - Resolved api.php / API base URL
 * @property {string} name - Display name (prefers MediaWiki sitename)
 * @property {number} articleCount - Wiki-reported total articles (0 if unknown)
 * @property {number[]} contentNamespaces - Content namespace IDs (default [0])
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} titleCount
 * @property {number} fetchedCount
 * @property {number} legacyCount - Fetched pages still on converterVersion=1
 * @property {number} bytesApprox - Running sum of stored plaintext chars
 * @property {boolean} enumComplete - Title enumeration finished
 * @property {object|number|null} checkpoint - MediaWiki `continue` blob / e621 id cursor
 * @property {string} lastError
 */

function mergeLibraryRow(existing, patch, now) {
    return {
        wikiType: '',
        inputUrl: '',
        apiUrl: '',
        name: '',
        articleCount: 0,
        contentNamespaces: [0],
        createdAt: now,
        titleCount: 0,
        fetchedCount: 0,
        legacyCount: 0,
        bytesApprox: 0,
        enumComplete: false,
        checkpoint: null,
        lastError: '',
        ...(existing ?? {}),
        ...patch,
        updatedAt: now,
    };
}

/**
 * Creates or merges a library row. Fields not present in `library` are kept
 * from the stored row; counters start at zero for new rows.
 *
 * @param {Partial<WikiLibrary> & {id: string}} library
 * @returns {Promise<WikiLibrary>}
 */
export async function upsertLibrary(library) {
    if (!library?.id) {
        throw new WikiLibraryError('storage', 'upsertLibrary requires an id');
    }
    const now = Date.now();
    return runWithFallback(
        () => withTransaction(['libraries'], 'readwrite', async (libraries) => {
            const existing = await requestToPromise(libraries.get(library.id));
            const merged = mergeLibraryRow(existing, library, now);
            libraries.put(merged);
            return merged;
        }),
        () => {
            const merged = mergeLibraryRow(memStore.libraries.get(library.id), library, now);
            memStore.libraries.set(library.id, merged);
            return { ...merged };
        },
    );
}

/** @returns {Promise<WikiLibrary|null>} */
export async function getLibrary(id) {
    return runWithFallback(
        () => withTransaction(['libraries'], 'readonly', async (libraries) => {
            return (await requestToPromise(libraries.get(id))) ?? null;
        }),
        () => {
            const row = memStore.libraries.get(id);
            return row ? { ...row } : null;
        },
    );
}

/** @returns {Promise<WikiLibrary[]>} All libraries, most recently updated first. */
export async function listLibraries() {
    return runWithFallback(
        () => withTransaction(['libraries'], 'readonly', async (libraries) => {
            const all = await requestToPromise(libraries.getAll());
            return all.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
        }),
        () => [...memStore.libraries.values()]
            .map(l => ({ ...l }))
            .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
    );
}

/**
 * Deletes a library and cascades to its page metadata, bodies, and basket rows.
 *
 * @param {string} id
 * @returns {Promise<{pagesDeleted: number, basketDeleted: number}>}
 */
export async function deleteLibrary(id) {
    return runWithFallback(
        () => withTransaction(['libraries', 'pages_meta', 'pages_body', 'basket'], 'readwrite',
            async (libraries, pagesMeta, pagesBody, basket) => {
                libraries.delete(id);

                const metaKeys = await requestToPromise(pagesMeta.index('byLibrary').getAllKeys(id));
                for (const key of metaKeys) {
                    pagesMeta.delete(key);
                }
                const bodyKeys = await requestToPromise(pagesBody.index('byLibrary').getAllKeys(id));
                for (const key of bodyKeys) {
                    pagesBody.delete(key);
                }

                const basketRows = await requestToPromise(basket.getAll());
                let basketDeleted = 0;
                for (const row of basketRows) {
                    if (row.libraryId === id) {
                        basket.delete(row.pageKey);
                        basketDeleted++;
                    }
                }
                return { pagesDeleted: metaKeys.length, basketDeleted };
            }),
        () => {
            memStore.libraries.delete(id);
            let pagesDeleted = 0;
            for (const [key, row] of memStore.pagesMeta) {
                if (row.libraryId === id) {
                    memStore.pagesMeta.delete(key);
                    pagesDeleted++;
                }
            }
            for (const [key, row] of memStore.pagesBody) {
                if (row.libraryId === id) {
                    memStore.pagesBody.delete(key);
                }
            }
            let basketDeleted = 0;
            for (const [key, row] of memStore.basket) {
                if (row.libraryId === id) {
                    memStore.basket.delete(key);
                    basketDeleted++;
                }
            }
            return { pagesDeleted, basketDeleted };
        },
    );
}

// ---------------------------------------------------------------------------
// Pages (metadata + body split)
// ---------------------------------------------------------------------------

/**
 * @typedef {object} WikiPageMeta
 * @property {string} key - `${libraryId}::${title}`
 * @property {string} libraryId
 * @property {string} title
 * @property {string} resolvedTitle - Canonical title after MediaWiki redirect resolution (empty if same/unknown)
 * @property {string} url
 * @property {string[]} categories - Category names, no `Category:` prefix
 * @property {number} sizeBytes - Wiki-reported page length
 * @property {number} touched - Last-modified, ms epoch (0 if unknown)
 * @property {number} contentFetched - 0|1 (number so the compound index works)
 * @property {number} fetchedAt - ms epoch (0 if never fetched)
 * @property {number} converterVersion - 0 (unfetched), 1 (legacy wikitext), 2 (action=parse / current DText)
 * @property {string} fetchStatus - '' | 'ok' | 'missing' | 'empty'
 * @property {number} plaintextLength - Character length of stored plaintext
 */

function normalizePageInput(record) {
    const libraryId = String(record.libraryId ?? '');
    const title = String(record.title ?? '');
    const contentFetched = record.contentFetched ? 1 : 0;
    const plaintext = contentFetched ? String(record.plaintext ?? '') : '';
    const converterVersion = contentFetched ? (Number(record.converterVersion) || 2) : 0;
    const fetchStatus = contentFetched
        ? (record.fetchStatus || (plaintext ? 'ok' : 'empty'))
        : (record.fetchStatus || '');
    return {
        meta: {
            key: record.key ?? pageKey(libraryId, title),
            libraryId,
            title,
            resolvedTitle: String(record.resolvedTitle ?? ''),
            url: String(record.url ?? ''),
            categories: Array.isArray(record.categories) ? record.categories.map(String) : [],
            sizeBytes: Number(record.sizeBytes) || 0,
            touched: Number(record.touched) || 0,
            contentFetched,
            fetchedAt: Number(record.fetchedAt) || (contentFetched ? Date.now() : 0),
            converterVersion,
            fetchStatus,
            plaintextLength: plaintext.length,
        },
        plaintext,
    };
}

function mergePageMeta(existing, incomingMeta, incomingPlaintext) {
    let metaToStore = incomingMeta;
    let bodyToWrite = incomingMeta.contentFetched ? incomingPlaintext : null;

    if (existing) {
        if (!incomingMeta.contentFetched && existing.contentFetched) {
            // Read-merge: re-enumeration refreshes metadata without clobbering fetched body
            metaToStore = {
                ...incomingMeta,
                resolvedTitle: incomingMeta.resolvedTitle || existing.resolvedTitle || '',
                categories: incomingMeta.categories.length > 0 ? incomingMeta.categories : (existing.categories ?? []),
                url: incomingMeta.url || existing.url || '',
                sizeBytes: incomingMeta.sizeBytes || existing.sizeBytes || 0,
                touched: incomingMeta.touched || existing.touched || 0,
                contentFetched: existing.contentFetched,
                fetchedAt: existing.fetchedAt,
                converterVersion: existing.converterVersion ?? 1,
                fetchStatus: existing.fetchStatus ?? 'ok',
                plaintextLength: existing.plaintextLength ?? 0,
            };
            bodyToWrite = null;
        }
        const prevLen = existing.plaintextLength ?? 0;
        const prevFetched = existing.contentFetched ? 1 : 0;
        const prevLegacy = (prevFetched && (existing.converterVersion ?? 1) === 1) ? 1 : 0;
        const nextLegacy = (metaToStore.contentFetched && metaToStore.converterVersion === 1) ? 1 : 0;
        return {
            metaToStore,
            bodyToWrite,
            added: 0,
            updated: 1,
            bytesDelta: metaToStore.plaintextLength - prevLen,
            fetchedDelta: metaToStore.contentFetched - prevFetched,
            legacyDelta: nextLegacy - prevLegacy,
        };
    }

    const nextLegacy = (metaToStore.contentFetched && metaToStore.converterVersion === 1) ? 1 : 0;
    return {
        metaToStore,
        bodyToWrite,
        added: 1,
        updated: 0,
        bytesDelta: metaToStore.plaintextLength,
        fetchedDelta: metaToStore.contentFetched,
        legacyDelta: nextLegacy,
    };
}

/**
 * Bulk-inserts/updates page records in one transaction across `pages_meta` + `pages_body`.
 * Read-merge rule: metadata-only records never clobber already-fetched plaintext.
 *
 * @param {Array<object>} records
 * @returns {Promise<{added: number, updated: number, bytesDelta: number, fetchedDelta: number, legacyDelta: number}>}
 */
export async function putPages(records) {
    const normalized = (records ?? [])
        .map(normalizePageInput)
        .filter(item => item.meta.libraryId && item.meta.title);
    if (normalized.length === 0) {
        return { added: 0, updated: 0, bytesDelta: 0, fetchedDelta: 0, legacyDelta: 0 };
    }
    return runWithFallback(
        () => withTransaction(['pages_meta', 'pages_body'], 'readwrite', async (pagesMeta, pagesBody) => {
            let added = 0, updated = 0, bytesDelta = 0, fetchedDelta = 0, legacyDelta = 0;
            for (const { meta, plaintext } of normalized) {
                const existing = await requestToPromise(pagesMeta.get(meta.key));
                const res = mergePageMeta(existing, meta, plaintext);
                pagesMeta.put(res.metaToStore);
                if (res.bodyToWrite !== null) {
                    if (res.bodyToWrite) {
                        pagesBody.put({ key: meta.key, libraryId: meta.libraryId, plaintext: res.bodyToWrite });
                    } else {
                        pagesBody.delete(meta.key);
                    }
                }
                added += res.added;
                updated += res.updated;
                bytesDelta += res.bytesDelta;
                fetchedDelta += res.fetchedDelta;
                legacyDelta += res.legacyDelta;
            }
            return { added, updated, bytesDelta, fetchedDelta, legacyDelta };
        }),
        () => {
            let added = 0, updated = 0, bytesDelta = 0, fetchedDelta = 0, legacyDelta = 0;
            for (const { meta, plaintext } of normalized) {
                const existing = memStore.pagesMeta.get(meta.key);
                const res = mergePageMeta(existing, meta, plaintext);
                memStore.pagesMeta.set(meta.key, res.metaToStore);
                if (res.bodyToWrite !== null) {
                    if (res.bodyToWrite) {
                        memStore.pagesBody.set(meta.key, { key: meta.key, libraryId: meta.libraryId, plaintext: res.bodyToWrite });
                    } else {
                        memStore.pagesBody.delete(meta.key);
                    }
                }
                added += res.added;
                updated += res.updated;
                bytesDelta += res.bytesDelta;
                fetchedDelta += res.fetchedDelta;
                legacyDelta += res.legacyDelta;
            }
            return { added, updated, bytesDelta, fetchedDelta, legacyDelta };
        },
    );
}

/**
 * Atomically persists a batch of pages AND updates the owning library row's
 * counters and optional checkpoint/enumComplete inside a single transaction
 * (prevents counter drift across crashes or concurrent tabs).
 *
 * @param {string} libraryId
 * @param {Array<object>} records
 * @param {object} [libraryPatch] - Optional extra fields (checkpoint, enumComplete, lastError)
 * @returns {Promise<{stats: object, library: WikiLibrary|null}>}
 */
export async function commitPageBatch(libraryId, records, libraryPatch = {}) {
    const normalized = (records ?? [])
        .map(normalizePageInput)
        .filter(item => item.meta.libraryId && item.meta.title);
    const now = Date.now();

    return runWithFallback(
        () => withTransaction(['libraries', 'pages_meta', 'pages_body'], 'readwrite',
            async (libraries, pagesMeta, pagesBody) => {
                let added = 0, updated = 0, bytesDelta = 0, fetchedDelta = 0, legacyDelta = 0;
                for (const { meta, plaintext } of normalized) {
                    const existing = await requestToPromise(pagesMeta.get(meta.key));
                    const res = mergePageMeta(existing, meta, plaintext);
                    pagesMeta.put(res.metaToStore);
                    if (res.bodyToWrite !== null) {
                        if (res.bodyToWrite) {
                            pagesBody.put({ key: meta.key, libraryId: meta.libraryId, plaintext: res.bodyToWrite });
                        } else {
                            pagesBody.delete(meta.key);
                        }
                    }
                    added += res.added;
                    updated += res.updated;
                    bytesDelta += res.bytesDelta;
                    fetchedDelta += res.fetchedDelta;
                    legacyDelta += res.legacyDelta;
                }
                const existingLib = await requestToPromise(libraries.get(libraryId));
                let updatedLib = null;
                if (existingLib) {
                    updatedLib = mergeLibraryRow(existingLib, {
                        titleCount: Math.max(0, (existingLib.titleCount ?? 0) + added),
                        fetchedCount: Math.max(0, (existingLib.fetchedCount ?? 0) + fetchedDelta),
                        legacyCount: Math.max(0, (existingLib.legacyCount ?? 0) + legacyDelta),
                        bytesApprox: Math.max(0, (existingLib.bytesApprox ?? 0) + bytesDelta),
                        lastError: '',
                        ...libraryPatch,
                    }, now);
                    libraries.put(updatedLib);
                }
                return {
                    stats: { added, updated, bytesDelta, fetchedDelta, legacyDelta },
                    library: updatedLib,
                };
            }),
        () => {
            let added = 0, updated = 0, bytesDelta = 0, fetchedDelta = 0, legacyDelta = 0;
            for (const { meta, plaintext } of normalized) {
                const existing = memStore.pagesMeta.get(meta.key);
                const res = mergePageMeta(existing, meta, plaintext);
                memStore.pagesMeta.set(meta.key, res.metaToStore);
                if (res.bodyToWrite !== null) {
                    if (res.bodyToWrite) {
                        memStore.pagesBody.set(meta.key, { key: meta.key, libraryId: meta.libraryId, plaintext: res.bodyToWrite });
                    } else {
                        memStore.pagesBody.delete(meta.key);
                    }
                }
                added += res.added;
                updated += res.updated;
                bytesDelta += res.bytesDelta;
                fetchedDelta += res.fetchedDelta;
                legacyDelta += res.legacyDelta;
            }
            const existingLib = memStore.libraries.get(libraryId);
            let updatedLib = null;
            if (existingLib) {
                updatedLib = mergeLibraryRow(existingLib, {
                    titleCount: Math.max(0, (existingLib.titleCount ?? 0) + added),
                    fetchedCount: Math.max(0, (existingLib.fetchedCount ?? 0) + fetchedDelta),
                    legacyCount: Math.max(0, (existingLib.legacyCount ?? 0) + legacyDelta),
                    bytesApprox: Math.max(0, (existingLib.bytesApprox ?? 0) + bytesDelta),
                    lastError: '',
                    ...libraryPatch,
                }, now);
                memStore.libraries.set(libraryId, updatedLib);
            }
            return {
                stats: { added, updated, bytesDelta, fetchedDelta, legacyDelta },
                library: updatedLib ? { ...updatedLib } : null,
            };
        },
    );
}

/**
 * Returns metadata + plaintext for a single page key, or null.
 * @returns {Promise<(WikiPageMeta & {plaintext: string})|null>}
 */
export async function getPage(key) {
    return runWithFallback(
        () => withTransaction(['pages_meta', 'pages_body'], 'readonly', async (pagesMeta, pagesBody) => {
            const meta = await requestToPromise(pagesMeta.get(key));
            if (!meta) return null;
            const body = meta.contentFetched ? await requestToPromise(pagesBody.get(key)) : null;
            return { ...meta, plaintext: body?.plaintext ?? '' };
        }),
        () => {
            const meta = memStore.pagesMeta.get(key);
            if (!meta) return null;
            const body = meta.contentFetched ? memStore.pagesBody.get(key) : null;
            return { ...meta, plaintext: body?.plaintext ?? '' };
        },
    );
}

/**
 * Returns full records (metadata + plaintext) in the order of `keys`.
 * Pass `{ includeBody: false }` to avoid reading `pages_body` when only metadata is needed.
 *
 * @param {string[]} keys
 * @param {object} [options]
 * @param {boolean} [options.includeBody=true]
 * @returns {Promise<Array<WikiPageMeta & {plaintext?: string}>>}
 */
export async function getPages(keys, { includeBody = true } = {}) {
    if (!keys?.length) return [];
    const stores = includeBody ? ['pages_meta', 'pages_body'] : ['pages_meta'];
    return runWithFallback(
        () => withTransaction(stores, 'readonly', async (pagesMeta, pagesBody) => {
            const found = [];
            for (const key of keys) {
                const meta = await requestToPromise(pagesMeta.get(key));
                if (!meta) continue;
                if (includeBody) {
                    const body = meta.contentFetched ? await requestToPromise(pagesBody.get(key)) : null;
                    found.push({ ...meta, plaintext: body?.plaintext ?? '' });
                } else {
                    found.push(meta);
                }
            }
            return found;
        }),
        () => {
            const found = [];
            for (const key of keys) {
                const meta = memStore.pagesMeta.get(key);
                if (!meta) continue;
                if (includeBody) {
                    const body = meta.contentFetched ? memStore.pagesBody.get(key) : null;
                    found.push({ ...meta, plaintext: body?.plaintext ?? '' });
                } else {
                    found.push({ ...meta });
                }
            }
            return found;
        },
    );
}

/**
 * Returns ONLY metadata rows for a library (never deserializes `pages_body`).
 *
 * @param {string} libraryId
 * @param {object} [options]
 * @param {boolean} [options.fetchedOnly=false]
 * @returns {Promise<WikiPageMeta[]>}
 */
export async function getPageMetaByLibrary(libraryId, { fetchedOnly = false } = {}) {
    return runWithFallback(
        () => withTransaction(['pages_meta'], 'readonly', async (pagesMeta) => {
            if (fetchedOnly) {
                return requestToPromise(pagesMeta.index('byLibraryFetched').getAll([libraryId, 1]));
            }
            return requestToPromise(pagesMeta.index('byLibrary').getAll(libraryId));
        }),
        () => {
            const out = [];
            for (const row of memStore.pagesMeta.values()) {
                if (row.libraryId !== libraryId) continue;
                if (fetchedOnly && !row.contentFetched) continue;
                out.push({ ...row });
            }
            return out;
        },
    );
}

/**
 * Returns keys of fetched pages in a library that were converted with legacy
 * converterVersion === 1 (raw wikitext), for one-click Refresh in the UI.
 *
 * @param {string} libraryId
 * @returns {Promise<string[]>}
 */
export async function getLegacyPageKeys(libraryId) {
    const metas = await getPageMetaByLibrary(libraryId, { fetchedOnly: true });
    return metas.filter(m => (m.converterVersion ?? 1) === 1).map(m => m.key);
}

/**
 * Fetches plaintext bodies for specific keys as a Map<key, plaintext>.
 *
 * @param {string[]} keys
 * @returns {Promise<Map<string, string>>}
 */
export async function getPageBodies(keys) {
    const result = new Map();
    if (!keys?.length) return result;
    return runWithFallback(
        () => withTransaction(['pages_body'], 'readonly', async (pagesBody) => {
            for (const key of keys) {
                const row = await requestToPromise(pagesBody.get(key));
                if (row?.plaintext) {
                    result.set(key, row.plaintext);
                }
            }
            return result;
        }),
        () => {
            for (const key of keys) {
                const row = memStore.pagesBody.get(key);
                if (row?.plaintext) {
                    result.set(key, row.plaintext);
                }
            }
            return result;
        },
    );
}

/**
 * Returns full records (metadata + plaintext) for a library.
 * Prefer `getPageMetaByLibrary` when bodies are not needed.
 *
 * @param {string} libraryId
 * @param {object} [options]
 * @param {boolean} [options.fetchedOnly=false]
 * @returns {Promise<Array<WikiPageMeta & {plaintext: string}>>}
 */
export async function getPagesByLibrary(libraryId, { fetchedOnly = false } = {}) {
    return runWithFallback(
        () => withTransaction(['pages_meta', 'pages_body'], 'readonly', async (pagesMeta, pagesBody) => {
            const metas = fetchedOnly
                ? await requestToPromise(pagesMeta.index('byLibraryFetched').getAll([libraryId, 1]))
                : await requestToPromise(pagesMeta.index('byLibrary').getAll(libraryId));
            const bodies = await requestToPromise(pagesBody.index('byLibrary').getAll(libraryId));
            const bodyMap = new Map(bodies.map(b => [b.key, b.plaintext ?? '']));
            return metas.map(m => ({ ...m, plaintext: bodyMap.get(m.key) ?? '' }));
        }),
        () => {
            const out = [];
            for (const meta of memStore.pagesMeta.values()) {
                if (meta.libraryId !== libraryId) continue;
                if (fetchedOnly && !meta.contentFetched) continue;
                out.push({ ...meta, plaintext: memStore.pagesBody.get(meta.key)?.plaintext ?? '' });
            }
            return out;
        },
    );
}

/**
 * Marks pages as fetched, stores converted plaintext in `pages_body`, updates
 * metadata (`converterVersion`, `fetchStatus`, `categories`, `plaintextLength`),
 * and optionally updates the owning library row's counters atomically.
 *
 * @param {Array<{key: string, plaintext?: string, categories?: string[], converterVersion?: number, fetchStatus?: string}>} updates
 * @param {object} [options]
 * @param {string} [options.libraryId] - When provided, updates library counters inside the same tx
 * @returns {Promise<{updated: number, bytesDelta: number, fetchedDelta: number, legacyDelta: number, library?: WikiLibrary|null}>}
 */
export async function updatePageContents(updates, { libraryId } = {}) {
    if (!updates?.length) {
        return { updated: 0, bytesDelta: 0, fetchedDelta: 0, legacyDelta: 0 };
    }
    const now = Date.now();
    const stores = libraryId ? ['libraries', 'pages_meta', 'pages_body'] : ['pages_meta', 'pages_body'];

    const applyUpdate = (existing, update) => {
        const isMissing = update.fetchStatus === 'missing';
        const plaintext = isMissing ? '' : String(update.plaintext ?? '');
        const fetchStatus = update.fetchStatus || (plaintext ? 'ok' : 'empty');
        const nextFetched = isMissing ? 0 : 1;
        const converterVersion = nextFetched ? (Number(update.converterVersion) || 2) : 0;
        const prevLen = existing.plaintextLength ?? 0;
        const prevFetched = existing.contentFetched ? 1 : 0;
        const prevLegacy = (prevFetched && (existing.converterVersion ?? 1) === 1) ? 1 : 0;
        const nextLegacy = (nextFetched && converterVersion === 1) ? 1 : 0;

        const nextMeta = {
            ...existing,
            resolvedTitle: update.resolvedTitle ? String(update.resolvedTitle) : (existing.resolvedTitle ?? ''),
            categories: Array.isArray(update.categories) && update.categories.length > 0
                ? update.categories.map(String)
                : (existing.categories ?? []),
            contentFetched: nextFetched,
            fetchedAt: now,
            converterVersion,
            fetchStatus,
            plaintextLength: plaintext.length,
        };
        return {
            nextMeta,
            plaintext,
            bytesDelta: plaintext.length - prevLen,
            fetchedDelta: nextFetched - prevFetched,
            legacyDelta: nextLegacy - prevLegacy,
        };
    };

    return runWithFallback(
        () => withTransaction(stores, 'readwrite', async (...txStores) => {
            const libraries = libraryId ? txStores[0] : null;
            const pagesMeta = libraryId ? txStores[1] : txStores[0];
            const pagesBody = libraryId ? txStores[2] : txStores[1];

            let updated = 0, bytesDelta = 0, fetchedDelta = 0, legacyDelta = 0;
            for (const update of updates) {
                const existing = await requestToPromise(pagesMeta.get(update.key));
                if (!existing) continue;
                const res = applyUpdate(existing, update);
                pagesMeta.put(res.nextMeta);
                if (res.plaintext) {
                    pagesBody.put({ key: existing.key, libraryId: existing.libraryId, plaintext: res.plaintext });
                } else {
                    pagesBody.delete(existing.key);
                }
                bytesDelta += res.bytesDelta;
                fetchedDelta += res.fetchedDelta;
                legacyDelta += res.legacyDelta;
                updated++;
            }

            let updatedLib = null;
            if (libraries && libraryId) {
                const existingLib = await requestToPromise(libraries.get(libraryId));
                if (existingLib) {
                    updatedLib = mergeLibraryRow(existingLib, {
                        fetchedCount: Math.max(0, (existingLib.fetchedCount ?? 0) + fetchedDelta),
                        legacyCount: Math.max(0, (existingLib.legacyCount ?? 0) + legacyDelta),
                        bytesApprox: Math.max(0, (existingLib.bytesApprox ?? 0) + bytesDelta),
                    }, now);
                    libraries.put(updatedLib);
                }
            }
            return { updated, bytesDelta, fetchedDelta, legacyDelta, ...(libraryId ? { library: updatedLib } : {}) };
        }),
        () => {
            let updated = 0, bytesDelta = 0, fetchedDelta = 0, legacyDelta = 0;
            for (const update of updates) {
                const existing = memStore.pagesMeta.get(update.key);
                if (!existing) continue;
                const res = applyUpdate(existing, update);
                memStore.pagesMeta.set(existing.key, res.nextMeta);
                if (res.plaintext) {
                    memStore.pagesBody.set(existing.key, { key: existing.key, libraryId: existing.libraryId, plaintext: res.plaintext });
                } else {
                    memStore.pagesBody.delete(existing.key);
                }
                bytesDelta += res.bytesDelta;
                fetchedDelta += res.fetchedDelta;
                legacyDelta += res.legacyDelta;
                updated++;
            }
            let updatedLib = null;
            if (libraryId) {
                const existingLib = memStore.libraries.get(libraryId);
                if (existingLib) {
                    updatedLib = mergeLibraryRow(existingLib, {
                        fetchedCount: Math.max(0, (existingLib.fetchedCount ?? 0) + fetchedDelta),
                        legacyCount: Math.max(0, (existingLib.legacyCount ?? 0) + legacyDelta),
                        bytesApprox: Math.max(0, (existingLib.bytesApprox ?? 0) + bytesDelta),
                    }, now);
                    memStore.libraries.set(libraryId, updatedLib);
                }
            }
            return { updated, bytesDelta, fetchedDelta, legacyDelta, ...(libraryId ? { library: updatedLib ? { ...updatedLib } : null } : {}) };
        },
    );
}

// ---------------------------------------------------------------------------
// Basket
// ---------------------------------------------------------------------------

/**
 * @typedef {object} BasketRow
 * @property {string} pageKey
 * @property {string} libraryId
 * @property {string} title
 * @property {number} addedAt
 */

/**
 * @param {Array<{pageKey: string, libraryId: string, title: string}>} entries
 * @returns {Promise<number>} Number of rows written
 */
export async function basketAdd(entries) {
    if (!entries?.length) {
        return 0;
    }
    const now = Date.now();
    return runWithFallback(
        () => withTransaction(['basket'], 'readwrite', async (basket) => {
            let written = 0;
            for (const entry of entries) {
                if (!entry?.pageKey) continue;
                const existing = await requestToPromise(basket.get(entry.pageKey));
                basket.put({
                    pageKey: entry.pageKey,
                    libraryId: entry.libraryId ?? '',
                    title: entry.title ?? '',
                    addedAt: existing?.addedAt ?? now,
                });
                written++;
            }
            return written;
        }),
        () => {
            let written = 0;
            for (const entry of entries) {
                if (!entry?.pageKey) continue;
                const existing = memStore.basket.get(entry.pageKey);
                memStore.basket.set(entry.pageKey, {
                    pageKey: entry.pageKey,
                    libraryId: entry.libraryId ?? '',
                    title: entry.title ?? '',
                    addedAt: existing?.addedAt ?? now,
                });
                written++;
            }
            return written;
        },
    );
}

/** @param {string[]} pageKeys */
export async function basketRemove(pageKeys) {
    if (!pageKeys?.length) {
        return;
    }
    return runWithFallback(
        () => withTransaction(['basket'], 'readwrite', async (basket) => {
            for (const key of pageKeys) {
                basket.delete(key);
            }
        }),
        () => {
            for (const key of pageKeys) {
                memStore.basket.delete(key);
            }
        },
    );
}

export async function basketClear() {
    return runWithFallback(
        () => withTransaction(['basket'], 'readwrite', async (basket) => {
            basket.clear();
        }),
        () => {
            memStore.basket.clear();
        },
    );
}

/**
 * Lists basket rows sorted by (libraryId, title), using a lightweight readonly
 * key check on `pages_meta` (zero page bodies loaded). Only opens a readwrite
 * transaction when ghost entries actually need pruning.
 *
 * @returns {Promise<BasketRow[]>} Sorted by (libraryId, title)
 */
export async function basketList() {
    return runWithFallback(
        async () => {
            const { alive, ghosts } = await withTransaction(['basket', 'pages_meta'], 'readonly',
                async (basket, pagesMeta) => {
                    const rows = await requestToPromise(basket.getAll());
                    const found = [];
                    const dead = [];
                    for (const row of rows) {
                        const key = await requestToPromise(pagesMeta.getKey(row.pageKey));
                        if (key !== undefined) {
                            found.push(row);
                        } else {
                            dead.push(row.pageKey);
                        }
                    }
                    return { alive: found, ghosts: dead };
                });
            if (ghosts.length > 0) {
                await basketRemove(ghosts);
            }
            alive.sort((a, b) => a.libraryId.localeCompare(b.libraryId) || a.title.localeCompare(b.title));
            return alive;
        },
        () => {
            const alive = [];
            for (const [key, row] of memStore.basket) {
                if (memStore.pagesMeta.has(row.pageKey)) {
                    alive.push({ ...row });
                } else {
                    memStore.basket.delete(key);
                }
            }
            alive.sort((a, b) => a.libraryId.localeCompare(b.libraryId) || a.title.localeCompare(b.title));
            return alive;
        },
    );
}

// ---------------------------------------------------------------------------
// Usage / maintenance
// ---------------------------------------------------------------------------

/**
 * @returns {Promise<{usage: number|null, quota: number|null, libraries: Array<{id: string, name: string, titleCount: number, fetchedCount: number, legacyCount: number, bytesApprox: number}>}>}
 */
export async function estimateUsage() {
    let usage = null, quota = null;
    try {
        const estimate = await globalThis.navigator?.storage?.estimate?.();
        if (estimate) {
            usage = estimate.usage ?? null;
            quota = estimate.quota ?? null;
        }
    } catch (error) {
        log.verbose('[WikiLibrary] storage.estimate() failed:', error?.message);
    }
    const libraries = await listLibraries();
    return {
        usage,
        quota,
        libraries: libraries.map(lib => ({
            id: lib.id,
            name: lib.name,
            titleCount: lib.titleCount ?? 0,
            fetchedCount: lib.fetchedCount ?? 0,
            legacyCount: lib.legacyCount ?? 0,
            bytesApprox: lib.bytesApprox ?? 0,
        })),
    };
}

/**
 * Test/maintenance helper: closes the connection, clears memory fallback, and deletes the DB.
 * @returns {Promise<void>}
 */
export async function _deleteDatabaseForTests() {
    useMemoryFallback = false;
    clearMemoryStore();
    if (dbPromise) {
        try {
            (await dbPromise).close();
        } catch { /* ignore */ }
        dbPromise = null;
    }
    const idb = globalThis.indexedDB;
    if (!idb) {
        return;
    }
    await new Promise((resolve) => {
        const request = idb.deleteDatabase(DB_NAME);
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
    });
}
