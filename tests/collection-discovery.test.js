/** Which collections stay registered when storage can't be searched. Retrieval only looks at registered ones. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
    settings: { vectfox: {} },
    getBackend: null,
    resetBackendHealth: null,
    getSavedHashes: null,
}));
vi.mock('../../../../extensions.js', () => ({ extension_settings: h.settings, getContext: () => ({ name1: 'User' }) }));
vi.mock('../../../../../script.js', () => ({
    characters: [], chat_metadata: {}, getCurrentChatId: () => 'chat_1', getRequestHeaders: () => ({}), saveSettingsDebounced: () => {}, substituteParams: s => s,
}));
vi.mock('../../../../utils.js', () => ({ getStringHash: s => s.length, uuidv4: () => 'uuid' }));
vi.mock('../backends/backend-manager.js', () => ({
    getBackend: (...args) => h.getBackend(...args),
    resetBackendHealth: (...args) => h.resetBackendHealth(...args),
}));
vi.mock('../core/core-vector-api.js', () => ({ getSavedHashes: (...args) => h.getSavedHashes(...args), purgeVectorIndex: vi.fn() }));

import {
    discoverAtStartup, discoverExistingCollections, getCollectionRegistry, isLastScanComplete, isQdrantMissing, resetPluginAvailability,
} from '../core/collection-loader.js';

const QDRANT = 'qdrant:vf_document_user_a_1';
const GONE = 'qdrant:vf_document_user_gone_1';
const LOCAL = 'vectra:vf_document_user_b_1';
const settings = { vector_backend: 'qdrant' };

let server;
beforeEach(() => {
    resetPluginAvailability();
    server = { health: 200, reports: true, connected: false, running: true, local: [{ id: 'vf_document_user_b_1', backend: 'vectra', chunkCount: 1 }] };
    h.settings.vectfox = { vectfox_collection_registry: [QDRANT, LOCAL], collections: {} };
    h.getBackend = vi.fn(async () => {
        if (!server.running) throw new Error('fetch failed');
        server.connected = true;
    });
    h.resetBackendHealth = vi.fn();
    h.getSavedHashes = vi.fn(async () => [1]);
    vi.stubGlobal('fetch', vi.fn(async url => {
        if (url.endsWith('/health')) return { ok: server.health === 200, status: server.health, json: async () => ({ status: 'ok' }) };
        if (server.fails) return { ok: false, status: 500 };
        const inQdrant = server.connected ? [{ id: 'vf_document_user_a_1', backend: 'qdrant', chunkCount: 2 }] : [];
        return { ok: true, status: 200, json: async () => ({
            success: true, collections: [...server.local, ...inQdrant], ...(server.reports && { qdrantScanned: server.connected }),
        }) };
    }));
});

describe('looking for collections with the plugin', () => {
    it('connects to Qdrant first, which the plugin forgets when the server restarts', async () => {
        await discoverAtStartup(settings);
        expect(getCollectionRegistry().sort()).toEqual([QDRANT, LOCAL]);
        expect(isLastScanComplete()).toBe(true);
    });

    it('connects again when the server restarted behind an open page', async () => {
        h.getBackend = vi.fn(async () => { if (h.resetBackendHealth.mock.calls.length) server.connected = true; });
        await discoverExistingCollections(settings);
        expect(h.resetBackendHealth).toHaveBeenCalledWith('qdrant');
        expect(isLastScanComplete()).toBe(true);
    });

    it.each([true, false])('keeps Qdrant collections while Qdrant is off (plugin reports it: %s)', async reports => {
        Object.assign(server, { running: false, reports, local: [] });
        await expect(discoverAtStartup(settings)).rejects.toThrow('Qdrant');
        expect(getCollectionRegistry()).toEqual([QDRANT]); // The local one is really gone.
        expect(isLastScanComplete()).toBe(false);
        expect(isQdrantMissing()).toBe(true);
    });

    it('still removes Qdrant collections that are gone', async () => {
        getCollectionRegistry().push(GONE);
        await discoverExistingCollections(settings);
        expect(getCollectionRegistry()).not.toContain(GONE);
    });

    it('does not make Standard users wait for old Qdrant collections', async () => {
        server.running = false;
        await discoverAtStartup({ vector_backend: 'standard' });
        expect(getCollectionRegistry()).toContain(QDRANT);
    });

    it('leaves Qdrant alone when nothing uses it', async () => {
        h.settings.vectfox.vectfox_collection_registry = [LOCAL];
        await discoverAtStartup({ vector_backend: 'standard' });
        expect(h.getBackend).not.toHaveBeenCalled();
        expect(isLastScanComplete()).toBe(true);
    });

    it('changes nothing and tries again when the list could not be read', async () => {
        server.fails = true;
        await expect(discoverAtStartup(settings)).rejects.toThrow();
        expect(getCollectionRegistry()).toEqual([QDRANT, LOCAL]);
    });
});

describe('looking for collections without the plugin', () => {
    it('does not take a server that is still starting for a missing plugin', async () => {
        server.health = 503;
        await expect(discoverAtStartup(settings)).rejects.toThrow();
        expect(h.getSavedHashes).not.toHaveBeenCalled();
        server.health = 200;
        await discoverAtStartup(settings);
        expect(isLastScanComplete()).toBe(true);
    });

    it('removes only what is really gone', async () => {
        server.health = 404;
        const failing = 'vectra:vf_document_user_failing_1';
        getCollectionRegistry().push(failing);
        h.getSavedHashes = vi.fn(async id => { if (id.includes('failing')) throw new Error('timeout'); return []; });
        await discoverAtStartup(settings);
        expect(getCollectionRegistry()).toEqual([QDRANT, failing]);
        expect(isLastScanComplete()).toBe(false);
    });
});
