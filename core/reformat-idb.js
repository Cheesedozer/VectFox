/**
 * ============================================================================
 * AUTO-REFORMAT INDEXEDDB STORAGE
 * ============================================================================
 * Thin IndexedDB persistence layer for Auto-Reformat caches and per-batch
 * checkpoints (`vectfox_reformat_db`, version 1):
 *   - caches       keyPath `sourceHash` — accepted Auto-Reformat drafts
 *   - checkpoints  keyPath `sourceHash` — in-progress batch checkpoints for resume
 *
 * Keeps multi-megabyte Auto-Reformat payloads and raw source copies OUT of
 * SillyTavern's `settings.json` (which syncs on every debounced save).
 * Gracefully degrades to no-op/null when IndexedDB is unavailable.
 * ============================================================================
 */

import { log } from './log.js';

const DB_NAME = 'vectfox_reformat_db';
const DB_VERSION = 1;

let dbPromise = null;

/**
 * Returns true if IndexedDB exists in this runtime.
 * @returns {boolean}
 */
export function isReformatIdbAvailable() {
    return typeof globalThis.indexedDB !== 'undefined' && globalThis.indexedDB !== null;
}

function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        if (!isReformatIdbAvailable()) {
            reject(new Error('IndexedDB unavailable'));
            return;
        }
        let req;
        try {
            req = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
        } catch (err) {
            reject(err);
            return;
        }
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains('caches')) {
                db.createObjectStore('caches', { keyPath: 'sourceHash' });
            }
            if (!db.objectStoreNames.contains('checkpoints')) {
                db.createObjectStore('checkpoints', { keyPath: 'sourceHash' });
            }
        };
        req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => {
                db.close();
                dbPromise = null;
            };
            resolve(db);
        };
        req.onerror = () => reject(req.error || new Error('Failed to open vectfox_reformat_db'));
    });
    dbPromise.catch(() => { dbPromise = null; });
    return dbPromise;
}

function reqToPromise(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function withStore(storeName, mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction([storeName], mode);
        const store = tx.objectStore(storeName);
        let result;
        let resultReady = false;
        tx.oncomplete = () => resolve(resultReady ? result : undefined);
        tx.onerror = () => reject(tx.error || new Error(`IDB tx error on ${storeName}`));
        tx.onabort = () => reject(tx.error || new Error(`IDB tx aborted on ${storeName}`));
        Promise.resolve()
            .then(() => fn(store))
            .then(val => { result = val; resultReady = true; })
            .catch(err => {
                try { tx.abort(); } catch (_) {}
                reject(err);
            });
    });
}

export async function idbGetAllCaches() {
    if (!isReformatIdbAvailable()) return [];
    try {
        const rows = await withStore('caches', 'readonly', store => reqToPromise(store.getAll()));
        return Array.isArray(rows) ? rows : [];
    } catch (err) {
        log.warn('[ReformatIDB] getAllCaches failed:', err?.message || err);
        return [];
    }
}

export async function idbGetCache(sourceHash) {
    if (!sourceHash || !isReformatIdbAvailable()) return null;
    try {
        const row = await withStore('caches', 'readonly', store => reqToPromise(store.get(String(sourceHash))));
        return row || null;
    } catch (err) {
        log.warn('[ReformatIDB] getCache failed:', err?.message || err);
        return null;
    }
}

export async function idbPutCache(sourceHash, entry) {
    if (!sourceHash || !isReformatIdbAvailable()) return false;
    try {
        await withStore('caches', 'readwrite', store =>
            reqToPromise(store.put({ ...entry, sourceHash: String(sourceHash) }))
        );
        return true;
    } catch (err) {
        log.warn('[ReformatIDB] putCache failed:', err?.message || err);
        return false;
    }
}

export async function idbDeleteCache(sourceHash) {
    if (!sourceHash || !isReformatIdbAvailable()) return false;
    try {
        await withStore('caches', 'readwrite', store => reqToPromise(store.delete(String(sourceHash))));
        return true;
    } catch (err) {
        log.warn('[ReformatIDB] deleteCache failed:', err?.message || err);
        return false;
    }
}

export async function idbGetAllCheckpoints() {
    if (!isReformatIdbAvailable()) return [];
    try {
        const rows = await withStore('checkpoints', 'readonly', store => reqToPromise(store.getAll()));
        return Array.isArray(rows) ? rows : [];
    } catch (err) {
        log.warn('[ReformatIDB] getAllCheckpoints failed:', err?.message || err);
        return [];
    }
}

export async function idbGetCheckpoint(sourceHash) {
    if (!sourceHash || !isReformatIdbAvailable()) return null;
    try {
        const row = await withStore('checkpoints', 'readonly', store => reqToPromise(store.get(String(sourceHash))));
        return row || null;
    } catch (err) {
        log.warn('[ReformatIDB] getCheckpoint failed:', err?.message || err);
        return null;
    }
}

export async function idbPutCheckpoint(sourceHash, checkpoint) {
    if (!sourceHash || !isReformatIdbAvailable()) return false;
    try {
        await withStore('checkpoints', 'readwrite', store =>
            reqToPromise(store.put({ ...checkpoint, sourceHash: String(sourceHash) }))
        );
        return true;
    } catch (err) {
        log.warn('[ReformatIDB] putCheckpoint failed:', err?.message || err);
        return false;
    }
}

export async function idbDeleteCheckpoint(sourceHash) {
    if (!sourceHash || !isReformatIdbAvailable()) return false;
    try {
        await withStore('checkpoints', 'readwrite', store => reqToPromise(store.delete(String(sourceHash))));
        return true;
    } catch (err) {
        log.warn('[ReformatIDB] deleteCheckpoint failed:', err?.message || err);
        return false;
    }
}

/** Test-only helper to close and drop the cached DB handle between Vitest cases. */
export async function _resetReformatIdbForTests() {
    if (dbPromise) {
        try {
            const db = await dbPromise;
            db.close();
        } catch (_) {}
        dbPromise = null;
    }
    if (isReformatIdbAvailable()) {
        await new Promise((resolve) => {
            const req = globalThis.indexedDB.deleteDatabase(DB_NAME);
            req.onsuccess = () => resolve();
            req.onerror = () => resolve();
            req.onblocked = () => resolve();
        });
    }
}
