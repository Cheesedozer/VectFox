/**
 * EventBase workflow characterization tests.
 *
 * These pin what core/eventbase-workflow.js does today so it can be split up
 * safely. Only the edges are mocked (host, LLM extraction, vector writes,
 * event search, progress UI); the window cache, tip, locks, registry and
 * collection IDs are the real modules.
 *
 * Changing behaviour means editing its test on purpose.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const host = vi.hoisted(() => ({
    chatId: 'Alice - chat 1',
    metadata: { integrity: 'uuid' },
    context: { name1: 'Tester', name2: 'Alice', chat: [] },
    extension_settings: { vectfox: {} },
    prompts: {},
}));
const edge = vi.hoisted(() => ({
    extractEvents: null, insertVectorItems: null, getSavedHashes: null, getStats: null,
    retrieveEvents: null, retrieveEventsWithAgent: null, runOneLiveQuery: null, lastN: null,
    progress: null,
}));

vi.mock('../../../../../script.js', () => ({
    getCurrentChatId: () => host.chatId,
    get chat_metadata() { return host.metadata; },
    characters: [],
    extension_prompts: host.prompts,
    getRequestHeaders: () => ({}),
    saveSettingsDebounced: () => {},
    setExtensionPrompt: (tag, value, position, depth) => { host.prompts[tag] = { value, position, depth }; },
    substituteParams: text => text.replaceAll('{{char}}', 'Alice'),
}));
vi.mock('../../../../extensions.js', () => ({
    extension_settings: host.extension_settings,
    getContext: () => host.context,
}));
vi.mock('../core/eventbase-extractor.js', () => ({ extractEvents: (...a) => edge.extractEvents(...a) }));
vi.mock('../core/core-vector-api.js', () => ({
    insertVectorItems: (...a) => edge.insertVectorItems(...a),
    getSavedHashes: (...a) => edge.getSavedHashes(...a),
    purgeVectorIndex: vi.fn(),
}));
vi.mock('../backends/backend-manager.js', () => ({
    getBackendForCollection: async () => ({ getStats: (...a) => edge.getStats(...a) }),
}));
vi.mock('../core/eventbase-retrieval.js', () => ({
    retrieveEvents: (...a) => edge.retrieveEvents(...a),
    _runOneLiveQuery: (...a) => edge.runOneLiveQuery(...a),
    buildEventRerankParams: params => ({ built: params.skipContextDedup }),
}));
vi.mock('../core/agentic-retrieval.js', () => ({
    retrieveEventsWithAgent: (...a) => edge.retrieveEventsWithAgent(...a),
}));
vi.mock('../core/eventbase-last-n-injection.js', () => ({ runLastNTurnInjection: (...a) => edge.lastN(...a) }));
vi.mock('../ui/progress-tracker.js', () => ({
    progressTracker: new Proxy({}, { get: (_, name) => (...a) => edge.progress[name](...a) }),
}));

import { runEventBaseIngestion, runEventBaseRetrieval, getChatAutoSyncStatus } from '../core/eventbase-workflow.js';
import { EventBaseFatalError, EventBaseExtractionError } from '../core/eventbase-schema.js';
import { getVectorizationTip, markWindowExtracted, prepareForFreshExtraction, setVectorizationTip } from '../core/eventbase-store.js';
import { isCollectionLockedToChat, setCollectionEnabled, setCollectionLock, setCollectionMeta } from '../core/collection-metadata.js';
import { registerCollection } from '../core/collection-loader.js';
import { EXTENSION_PROMPT_TAG } from '../core/constants.js';

const EVENT_TAG = `${EXTENSION_PROMPT_TAG}_eventbase`;
const NOTHING = { eventsExtracted: 0, windowsProcessed: 0, windowsSkipped: 0 };

let uuid;
let run = 0;
let stored; // every item the vector store accepted
let synced; // vectfox:eventbase-synced payloads
let settings;

const chat = (count, from = 0) => Array.from({ length: count }, (_, i) => ({
    name: i % 2 ? 'Alice' : 'Tester', is_user: i % 2 === 0, mes: `message ${from + i}`,
}));
const event = (start, end, extra = {}) => ({
    event_id: `${uuid}-${start}-${end}`, event_type: 'dialogue', importance: 5, summary: `events ${start}-${end}`,
    keywords: [], source_window_start: start, source_window_end: end, schema_version: 1, ...extra,
});
const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const collectionId = () => `vf_eventbase_qdrant_tester_alice_${uuid}`;
const registryKey = () => `qdrant:${collectionId()}`;
const ingest = (messages, options = {}) => runEventBaseIngestion({ messages, chatUUID: uuid, settings, ...options });
const extractedWindows = () => edge.extractEvents.mock.calls.map(([call]) => `${call.windowStart}-${call.windowEnd}`);
const storedWindows = () => stored.map(item => `${item.metadata.source_window_start}-${item.metadata.source_window_end}`);
/** Run with the retry waits skipped. */
const ingestFast = async (messages, options) => {
    vi.useFakeTimers();
    let done = false;
    const result = ingest(messages, options).finally(() => { done = true; });
    result.catch(() => {});
    for (let i = 0; !done && i < 500; i++) await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    return result;
};
const failedWindows = () => host.extension_settings.vectfox.eventbase_failed_windows?.[uuid];
const lastProgress = () => edge.progress.complete.mock.calls.at(-1);
/** Make the extractor throw for the window that starts at one of these indices. */
const failAt = (starts, error) => edge.extractEvents.mockImplementation(async ({ windowStart, windowEnd }) => {
    if (starts.includes(windowStart)) throw error;
    return [event(windowStart, windowEnd)];
});

beforeEach(() => {
    // A new chat per test keeps the workflow's per-chat session caches apart.
    uuid = `chat-uuid-${++run}`;
    host.chatId = `Alice - chat ${run}`;
    host.metadata = { integrity: uuid };
    host.context.chat = [];
    host.extension_settings.vectfox = {};
    for (const key of Object.keys(host.prompts)) delete host.prompts[key];
    settings = { vector_backend: 'qdrant', eventbase_window_size: 2, position: 1, depth: 4 };

    stored = [];
    edge.extractEvents = vi.fn(async ({ windowStart, windowEnd }) => [event(windowStart, windowEnd)]);
    edge.insertVectorItems = vi.fn(async (_id, items) => { stored.push(...items); });
    edge.getStats = vi.fn(async () => ({ totalChunks: stored.length }));
    edge.getSavedHashes = vi.fn(async () => stored.map(item => item.hash));
    edge.retrieveEvents = vi.fn(async () => ({ events: [event(0, 1, { text: 'x' })], debug: {} }));
    edge.retrieveEventsWithAgent = vi.fn(async () => ({ events: [], debug: {} }));
    edge.runOneLiveQuery = vi.fn(async () => []);
    edge.lastN = vi.fn(async () => ({ injected: 0 }));
    edge.progress = {
        show: vi.fn(), complete: vi.fn(), updateProgress: vi.fn(), updateChunks: vi.fn(), updateEmbeddingProgress: vi.fn(),
    };
    vi.stubGlobal('toastr', { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() });
    synced = [];
    vi.stubGlobal('document', { dispatchEvent: e => synced.push(e.detail) });
    vi.stubGlobal('CustomEvent', class { constructor(type, init) { this.type = type; this.detail = init.detail; } });
    for (const method of ['log', 'warn', 'error', 'info', 'debug']) vi.spyOn(console, method).mockImplementation(() => {});
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('ingestion: windows', () => {
    it('extracts every complete window and leaves an incomplete tail for later', async () => {
        const result = await ingest(chat(7));
        expect(result).toEqual({ eventsExtracted: 3, windowsProcessed: 3, windowsSkipped: 0 });
        expect(extractedWindows()).toEqual(['0-1', '2-3', '4-5']);
        expect(storedWindows()).toEqual(['0-1', '2-3', '4-5']);
        expect(getVectorizationTip(uuid)).toBe(6);
        expect(host.extension_settings.vectfox.eventbase_extracted_windows[uuid]).toHaveLength(3);
        expect(host.extension_settings.vectfox.eventbase_last_used_window_size[uuid]).toBe(2);
        expect(lastProgress()).toEqual([true, 'EventBase: extracted 3 event(s) from 3 window(s)']);
        expect(synced).toEqual([{ collectionId: collectionId(), eventsExtracted: 3, windowsProcessed: 3 }]);
    });

    it.each([
        ['overlap', { eventbase_window_size: 4, eventbase_window_overlap: 2 }, {}, ['0-3', '2-5', '4-7']],
        ['a missing size falls back to 4', { eventbase_window_size: undefined }, {}, ['0-3', '4-7']],
        ['a size below 2 becomes 2', { eventbase_window_size: 1 }, {}, ['0-1', '2-3', '4-5', '6-7']],
        ['overlap is capped below the size', { eventbase_window_overlap: 9 }, {}, ['0-1', '1-2', '2-3', '3-4', '4-5', '5-6', '6-7']],
        ['overrides beat the settings', { eventbase_window_overlap: 1 }, { windowSizeOverride: 4, windowOverlapOverride: 0 }, ['0-3', '4-7']],
    ])('slices windows: %s', async (_name, override, options, expected) => {
        Object.assign(settings, override);
        await ingest(chat(8), options);
        expect(extractedWindows()).toEqual(expected);
    });

    it('stores positions in the full chat when given a Start-From slice', async () => {
        await ingest(chat(4, 10), { indexOffset: 10 });
        expect(storedWindows()).toEqual(['10-11', '12-13']);
        expect(getVectorizationTip(uuid)).toBe(14);
    });

    it('drops events below the minimum importance and stamps the chat on the rest', async () => {
        settings.eventbase_min_importance_store = 5;
        edge.extractEvents.mockImplementation(async ({ windowStart: s, windowEnd: e }) => [
            event(s, e, { importance: 4, event_id: `${uuid}-low` }), event(s, e),
        ]);
        expect((await ingest(chat(2))).eventsExtracted).toBe(1);
        expect(stored.map(item => [item.importance, item.metadata.chat_uuid])).toEqual([[5, uuid]]);
    });

    it('marks a window without events as done, without an insert', async () => {
        edge.extractEvents.mockResolvedValue([]);
        expect(await ingest(chat(2))).toEqual({ eventsExtracted: 0, windowsProcessed: 1, windowsSkipped: 0 });
        expect(edge.insertVectorItems).not.toHaveBeenCalled();
        expect(getVectorizationTip(uuid)).toBe(2);
    });

    it('does not mistake a chat without events yet for a deleted collection', async () => {
        edge.extractEvents.mockResolvedValue([]);
        await ingest(chat(4), { isAutoSync: true });
        edge.extractEvents.mockClear();
        await ingest(chat(6), { isAutoSync: true });
        expect(extractedWindows()).toEqual(['4-5']);

        // Once there are events, an empty collection means "deleted" again.
        failAt([], null);
        await ingest(chat(8));
        stored = [];
        edge.extractEvents.mockClear();
        await ingest(chat(8));
        expect(extractedWindows()).toHaveLength(4);
    });

    it('extracts such a chat once more when it was saved before that was tracked', async () => {
        edge.extractEvents.mockResolvedValue([]);
        await ingest(chat(4));
        delete host.extension_settings.vectfox.eventbase_no_events_yet;
        edge.extractEvents.mockClear();
        await ingest(chat(4));
        await ingest(chat(4));
        expect(edge.extractEvents).toHaveBeenCalledTimes(2);
    });

    it('reports progress in the chunk units of the chosen strategy', async () => {
        const run = async (strategy, batchSize) => {
            await prepareForFreshExtraction(uuid);
            edge.progress.updateEmbeddingProgress.mockClear();
            await ingest(chat(8), { parallelWindows: 2, skipTipFallback: true, progressPlan: { strategy, batchSize, totalChunks: 8 } });
            return edge.progress.updateEmbeddingProgress.mock.calls.map(([done]) => done);
        };
        expect(await run('per_message')).toEqual([0, 4, 8]);
        expect(await run('conversation_turns')).toEqual([0, 2, 4]);
        expect(await run('message_batch', 4)).toEqual([0, 1, 2]);
        expect(await run('adaptive')).toEqual([0, 4, 8]);
    });
});

describe('ingestion: before any work', () => {
    it('locks the collection to the current chat even with no messages', async () => {
        expect(await ingest([])).toEqual(NOTHING);
        expect(isCollectionLockedToChat(registryKey(), host.chatId)).toBe(true);
        expect(host.extension_settings.vectfox.collections[registryKey()].scope).toBe('chat');
    });

    it('never locks an archive collection', async () => {
        const archive = 'vf_archiveevent_qdrant_tester_alice_archive';
        await ingest(chat(2), { collectionIdOverride: archive });
        expect(edge.insertVectorItems.mock.calls[0][0]).toBe(archive);
        expect(isCollectionLockedToChat(`qdrant:${archive}`, host.chatId)).toBe(false);
    });

    it.each([['registry key', registryKey], ['bare ID', collectionId]])('does nothing when paused by %s', async (_name, key) => {
        setCollectionEnabled(key(), false);
        expect(await ingest(chat(4))).toEqual(NOTHING);
        expect(edge.extractEvents).not.toHaveBeenCalled();
    });
});

describe('ingestion: resuming', () => {
    it('exits early when the last window is done, and extracts only new windows after that', async () => {
        await ingest(chat(4));
        edge.extractEvents.mockClear();
        edge.progress.show.mockClear();
        expect(await ingest(chat(4))).toEqual(NOTHING);
        expect(edge.progress.show).not.toHaveBeenCalled();
        expect(await ingest(chat(8))).toEqual({ eventsExtracted: 2, windowsProcessed: 2, windowsSkipped: 2 });
        expect(extractedWindows()).toEqual(['4-5', '6-7']);
    });

    it('starts over when the collection was emptied behind its back', async () => {
        await ingest(chat(4));
        stored = [];
        edge.extractEvents.mockClear();
        expect((await ingest(chat(4))).windowsProcessed).toBe(2);
    });

    it('keeps the caches when the store cannot be counted', async () => {
        await ingest(chat(4));
        edge.getStats.mockRejectedValue(new Error('offline'));
        edge.getSavedHashes.mockRejectedValue(new Error('offline'));
        expect(await ingest(chat(4))).toEqual(NOTHING);
    });

    it('counts saved hashes when the backend has no stats', async () => {
        await ingest(chat(4));
        edge.getStats.mockResolvedValue({});
        expect(await ingest(chat(4))).toEqual(NOTHING);
        expect(edge.getSavedHashes).toHaveBeenCalledTimes(1);
    });

    it('re-extracts an edited message inside the finished part', async () => {
        await ingest(chat(6));
        edge.extractEvents.mockClear();
        const edited = chat(8);
        edited[2].mes = 'edited';
        await ingest(edited);
        expect(extractedWindows()).toEqual(['2-3', '6-7']);
    });

    it('uses the saved tip when the window cache does not match, e.g. after a window size change', async () => {
        setVectorizationTip(uuid, 4);
        expect(await ingest(chat(8))).toEqual({ eventsExtracted: 2, windowsProcessed: 2, windowsSkipped: 2 });
        expect(extractedWindows()).toEqual(['4-5', '6-7']);
    });

    it('extracts a window the tip only partly covers', async () => {
        setVectorizationTip(uuid, 5);
        await ingest(chat(8));
        expect(extractedWindows()).toEqual(['4-5', '6-7']);
    });

    it('ignores the tip when asked to', async () => {
        setVectorizationTip(uuid, 4);
        await ingest(chat(8), { skipTipFallback: true });
        expect(extractedWindows()).toHaveLength(4);
    });

    it.each([
        ['auto-sync', { isAutoSync: true }, ['3-4', '5-6', '7-8']],
        ['Continue', { respectCoverageMarker: true }, ['3-4', '5-6', '7-8']],
        ['a plain backfill ignores it', {}, ['0-1', '2-3', '4-5', '6-7', '8-9']],
    ])('coverage marker: %s', async (_name, options, expected) => {
        host.extension_settings.vectfox.eventbase_autosync_start_marker = { [uuid]: 3 };
        await ingest(chat(10), options);
        expect(extractedWindows()).toEqual(expected);
    });
});

describe('ingestion: auto-sync', () => {
    it('counts the collection once per session, then stays local', async () => {
        await ingest(chat(2), { isAutoSync: true });
        edge.getStats.mockClear();
        await ingest(chat(2), { isAutoSync: true });
        await ingest(chat(4), { isAutoSync: true });
        expect(edge.getStats).not.toHaveBeenCalled();
        expect(edge.extractEvents).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['shows it by default', {}, {}, 1],
        ['hides it when suppressed', {}, { suppressAutoSyncPopup: true }, 0],
        ['hides it when turned off', { eventbase_autosync_popup: false }, {}, 0],
    ])('popup: %s', async (_name, override, options, count) => {
        Object.assign(settings, override);
        await ingest(chat(2), { isAutoSync: true, ...options });
        expect(toastr.info).toHaveBeenCalledTimes(count);
        expect(edge.progress.show).not.toHaveBeenCalled();
    });

    it('shows the progress window only when the setting is on', async () => {
        settings.autosync_show_progress_modal = true;
        await ingest(chat(2), { isAutoSync: true });
        expect(edge.progress.show).toHaveBeenCalledWith('EventBase Extraction', 1, 'Windows');
    });
});

describe('ingestion: order of extracts and inserts', () => {
    /** Extracts finish at once; every insert waits until the test releases it. */
    const holdInserts = () => {
        const gates = [];
        edge.insertVectorItems.mockImplementation((_id, items) => {
            const gate = deferred();
            gates.push(gate);
            return gate.promise.then(() => { stored.push(...items); });
        });
        return gates;
    };

    it('caps parallel windows between 1 and 8', async () => {
        let active = 0, peak = 0;
        edge.extractEvents.mockImplementation(async () => {
            peak = Math.max(peak, ++active);
            await tick();
            active--;
            return [];
        });
        await ingest(chat(40), { parallelWindows: 50 });
        expect(peak).toBe(8);
        peak = 0;
        await ingest(chat(6, 100), { parallelWindows: 0, skipTipFallback: true });
        expect(peak).toBe(1);
    });

    it('extracts one batch ahead of a slow insert and no further, losing nothing', async () => {
        const gates = holdInserts();
        const done = ingest(chat(8), { parallelWindows: 1 });
        await tick();
        expect(extractedWindows()).toEqual(['0-1', '2-3']); // the second one waits in the queue
        expect(gates).toHaveLength(1);
        for (let i = 0; i < 4; i++) {
            gates[i].resolve();
            await tick();
        }
        expect((await done).eventsExtracted).toBe(4);
        expect(storedWindows()).toEqual(['0-1', '2-3', '4-5', '6-7']);
    });

    it('serial mode waits for each insert', async () => {
        settings.eventbase_disable_pipeline = true;
        const gates = holdInserts();
        const done = ingest(chat(4), { parallelWindows: 1 });
        await tick();
        expect(extractedWindows()).toEqual(['0-1']);
        gates[0].resolve();
        await tick();
        expect(extractedWindows()).toEqual(['0-1', '2-3']);
        gates[1].resolve();
        await done;
    });

    it('marks windows only after their events are stored', async () => {
        const gates = holdInserts();
        const done = ingest(chat(2));
        await tick();
        expect(getVectorizationTip(uuid)).toBeUndefined();
        expect(host.extension_settings.vectfox.eventbase_extracted_windows).toBeUndefined();
        gates[0].resolve();
        await done;
        expect(getVectorizationTip(uuid)).toBe(2);
    });
});

describe('ingestion: stopping', () => {
    it('finishes the insert under way, drops the batch waiting behind it, and resumes from there', async () => {
        const controller = new AbortController();
        const gate = deferred();
        edge.insertVectorItems.mockImplementationOnce(async (_id, items) => { await gate.promise; stored.push(...items); });
        const done = ingest(chat(8), { parallelWindows: 1, abortSignal: controller.signal });
        await tick();
        controller.abort();
        gate.resolve();
        expect((await done).windowsProcessed).toBe(1);
        expect(lastProgress()).toEqual([false, 'Stopped by user']);
        expect(storedWindows()).toEqual(['0-1']);
        expect(getVectorizationTip(uuid)).toBe(2);

        await ingest(chat(8));
        expect(storedWindows()).toEqual(['0-1', '2-3', '4-5', '6-7']);
    });

    it('waits for the insert under way even when the next extract ends first', async () => {
        const controller = new AbortController();
        const insert = deferred(), extract = deferred();
        edge.insertVectorItems.mockImplementationOnce(async (_id, items) => { await insert.promise; stored.push(...items); });
        edge.extractEvents.mockImplementation(async ({ windowStart, windowEnd }) => {
            if (windowStart > 0) await extract.promise;
            return [event(windowStart, windowEnd)];
        });
        let finished = false;
        const done = ingest(chat(8), { parallelWindows: 1, abortSignal: controller.signal }).then(() => { finished = true; });
        await tick();
        controller.abort();
        extract.resolve();
        await tick();
        expect(finished).toBe(false);
        insert.resolve();
        await done;
        expect(getVectorizationTip(uuid)).toBe(2);
    });

    it('does nothing when stopped before it starts', async () => {
        expect(await ingest(chat(4), { abortSignal: AbortSignal.abort() })).toEqual(NOTHING);
        expect(edge.extractEvents).not.toHaveBeenCalled();
    });

    it('stops quietly when the insert itself is aborted', async () => {
        edge.insertVectorItems.mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        expect(await ingest(chat(2))).toEqual(NOTHING);
        expect(lastProgress()).toEqual([false, 'Stopped by user']);
        expect(getVectorizationTip(uuid)).toBeUndefined();
    });
});

describe('ingestion: failures', () => {
    it('retries a failed insert after 5 s and says it recovered', async () => {
        vi.useFakeTimers();
        edge.insertVectorItems.mockRejectedValueOnce(new Error('busy'));
        const done = ingest(chat(2));
        await vi.advanceTimersByTimeAsync(4999);
        expect(edge.insertVectorItems).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect((await done).eventsExtracted).toBe(1);
        expect(toastr.warning).toHaveBeenCalledTimes(1);
        expect(toastr.success).toHaveBeenCalledWith('Insert recovered on attempt 2/3', 'VectFox', expect.anything());
    });

    it('gives up after three tries and marks nothing', async () => {
        vi.useFakeTimers();
        edge.insertVectorItems.mockRejectedValue(new Error('disk full'));
        const failure = ingest(chat(2)).catch(error => error);
        await vi.advanceTimersByTimeAsync(15_000);
        const error = await failure;
        expect(error).toBeInstanceOf(EventBaseFatalError);
        expect(error).toMatchObject({ code: 'insert_failed_max_retries', message: expect.stringContaining('disk full') });
        expect(edge.insertVectorItems).toHaveBeenCalledTimes(3);
        expect(getVectorizationTip(uuid)).toBeUndefined();
        expect(lastProgress()[0]).toBe(false);
    });

    it('does not retry when the hedged embedding call already gave up', async () => {
        const error = Object.assign(new Error('hedge'), { isHedgeFatal: true });
        edge.insertVectorItems.mockRejectedValue(error);
        await expect(ingest(chat(2))).rejects.toBe(error);
        expect(edge.insertVectorItems).toHaveBeenCalledTimes(1);
    });

    it('stops on a fatal LLM error but keeps the finished windows of that batch', async () => {
        const fatal = new EventBaseFatalError('bad key', 'auth');
        failAt([2], fatal);
        await expect(ingest(chat(12), { parallelWindows: 3 })).rejects.toBe(fatal);
        expect(storedWindows()).toEqual(['0-1', '4-5']);
        expect(lastProgress()).toEqual([false, 'EventBase fatal error: bad key']);
        expect(synced).toEqual([]);
    });

    it.each([
        ['extraction error', () => new EventBaseExtractionError('bad JSON')],
        ['unexpected error', () => new Error('socket hang up')],
    ])('tries three times on an %s, then carries on, keeps the window for later and says so', async (_name, makeError) => {
        failAt([2], makeError());
        expect(await ingestFast(chat(6))).toEqual({ eventsExtracted: 2, windowsProcessed: 3, windowsSkipped: 0 });
        expect(extractedWindows().filter(w => w === '2-3')).toHaveLength(3);
        expect(storedWindows()).toEqual(['0-1', '4-5']);
        expect(failedWindows()).toEqual([{ hashes: [expect.any(String), expect.any(String)], tries: 1 }]);
        expect(toastr.warning).toHaveBeenCalledTimes(1);
        expect(toastr.warning.mock.calls[0][0]).toMatch(/1 group\(s\).*Use Continue/);
    });

    it('waits 3 s, then 10 s, and recovers without a warning', async () => {
        vi.useFakeTimers();
        const error = new EventBaseExtractionError('bad JSON');
        edge.extractEvents.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
        const done = ingest(chat(2));
        await vi.advanceTimersByTimeAsync(2999);
        expect(edge.extractEvents).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(edge.extractEvents).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(9999);
        expect(edge.extractEvents).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect((await done).eventsExtracted).toBe(1);
        expect(failedWindows()).toBeUndefined();
        expect(toastr.warning).not.toHaveBeenCalled();
    });

    it.each([[20_000, 20_000], [600_000, 60_000], [1000, 3000]])('a Retry-After of %i ms waits %i ms', async (retryAfterMs, waitMs) => {
        vi.useFakeTimers();
        edge.extractEvents.mockRejectedValueOnce(Object.assign(new EventBaseExtractionError('slow down'), { status: 429, retryAfterMs }));
        const done = ingest(chat(2));
        await vi.advanceTimersByTimeAsync(waitMs - 1);
        expect(edge.extractEvents).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(edge.extractEvents).toHaveBeenCalledTimes(2);
        await done;
    });

    it('does not repeat a refused request (4xx) in the same run', async () => {
        failAt([0], Object.assign(new EventBaseExtractionError('no credits'), { status: 402 }));
        await ingest(chat(2));
        expect(edge.extractEvents).toHaveBeenCalledTimes(1);
        expect(failedWindows()).toHaveLength(1);
    });

    it('stops repeating calls once six windows in a row have failed', async () => {
        edge.extractEvents.mockRejectedValue(new Error('down'));
        await ingestFast(chat(16), { parallelWindows: 1 });
        expect(edge.extractEvents).toHaveBeenCalledTimes(6 * 3 + 2);
        expect(failedWindows()).toHaveLength(8);
    });

    it('keeps repeating calls while some windows succeed', async () => {
        failAt([0, 2, 4, 6, 8, 12, 14], new Error('hiccup')); // 5 failures, a success, 2 failures
        await ingestFast(chat(16), { parallelWindows: 1 });
        expect(edge.extractEvents).toHaveBeenCalledTimes(7 * 3 + 1);
    });

    it('Stop ends a retry wait at once', async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        failAt([0], new Error('down'));
        const done = ingest(chat(2), { abortSignal: controller.signal });
        await vi.advanceTimersByTimeAsync(100);
        controller.abort(); // no timer advances after this
        expect((await done).eventsExtracted).toBe(0);
        expect(edge.extractEvents).toHaveBeenCalledTimes(1);
        expect(lastProgress()).toEqual([false, 'Stopped by user']);
    });

    describe('a failed window in a later run', () => {
        it.each([
            ['the first window, no new messages', 0, 6, ['0-1']],
            ['the first window, new messages', 0, 8, ['0-1', '6-7']],
            ['a middle window, no new messages', 2, 6, ['2-3']],
            ['a middle window, new messages', 2, 8, ['2-3', '6-7']],
            ['the last window', 4, 6, ['4-5']],
        ])('is extracted again: %s', async (_name, start, length, expected) => {
            failAt([start], new Error('down'));
            await ingestFast(chat(6));
            failAt([], null);
            edge.extractEvents.mockClear();
            await ingest(chat(length));
            expect(extractedWindows()).toEqual(expected);
            expect(failedWindows()).toBeUndefined();
            expect(new Set(storedWindows()).size).toBe(length / 2);
            expect(stored).toHaveLength(length / 2);
            expect(await ingest(chat(length))).toEqual(NOTHING);
        });

        it('is picked up by Continue and auto-sync although it lies before their marker', async () => {
            for (const options of [{ respectCoverageMarker: true }, { isAutoSync: true }]) {
                await prepareForFreshExtraction(uuid);
                stored = [];
                failAt([2], new Error('down'));
                await ingestFast(chat(6));
                host.extension_settings.vectfox.eventbase_autosync_start_marker = { [uuid]: 6 };
                failAt([], null);
                await ingest(chat(6), options);
                expect(storedWindows()).toEqual(['0-1', '4-5', '2-3']);
            }
        });

        it('is found by its messages when their positions moved', async () => {
            failAt([2], new Error('down'));
            await ingestFast(chat(6));
            failAt([], null);
            await ingest(chat(6).slice(1), { respectCoverageMarker: true });
            expect(storedWindows()).toContain('1-2');
        });

        it('is kept when a Start-From slice does not contain it, and dropped when its messages are gone', async () => {
            failAt([0], new Error('down'));
            await ingestFast(chat(6));
            failAt([], null);
            await ingest(chat(8).slice(2), { indexOffset: 2 });
            expect(storedWindows()).toContain('6-7');
            expect(failedWindows()).toHaveLength(1);
            const edited = chat(10);
            edited[0].mes = 'edited';
            await ingest(edited);
            expect(failedWindows()).toBeUndefined();
        });

        it('is not extracted twice when the window size changed', async () => {
            failAt([0, 2, 4], new Error('down'));
            await ingestFast(chat(6));
            failAt([], null);
            await ingest(chat(8), { windowSizeOverride: 4 });
            expect(storedWindows()).toEqual(['0-3', '4-7']);
            expect(failedWindows()).toBeUndefined();
        });

        it('is given up by auto-sync after three runs, but not by Continue', async () => {
            failAt([0], new Error('refused'));
            for (let run = 0; run < 3; run++) await ingestFast(chat(4), { isAutoSync: true });
            expect(toastr.warning.mock.calls.map(([text]) => /has stopped retrying/.test(text))).toEqual([false, false, true]);
            edge.extractEvents.mockClear();
            expect(await ingest(chat(4), { isAutoSync: true })).toEqual(NOTHING);
            await ingest(chat(6), { isAutoSync: true });
            expect(extractedWindows()).toEqual(['4-5']);
            failAt([], null);
            await ingest(chat(6), { respectCoverageMarker: true });
            expect(storedWindows()).toEqual(['2-3', '4-5', '0-1']);
        });

        it('is remembered after a fatal error too, without counting against it', async () => {
            failAt([0], new EventBaseFatalError('bad key', 'auth'));
            await expect(ingest(chat(6))).rejects.toThrow('bad key');
            expect(storedWindows()).toEqual(['2-3', '4-5']);
            expect(failedWindows()).toMatchObject([{ tries: 0 }]);
            failAt([], null);
            await ingest(chat(6));
            expect(storedWindows()).toEqual(['2-3', '4-5', '0-1']);
        });

        it('is forgotten with the other caches', async () => {
            failAt([0], new Error('down'));
            await ingestFast(chat(6));
            await prepareForFreshExtraction(uuid);
            expect(failedWindows()).toBeUndefined();
        });
    });

    it('fails loudly when Qdrant holds fewer points than were inserted', async () => {
        edge.getStats.mockResolvedValue({ totalChunks: 1 });
        await expect(ingest(chat(4))).rejects.toMatchObject({ code: 'insert_verification_failed', name: 'EventBaseFatalError' });
        expect(lastProgress()[0]).toBe(false);
    });

    it.each([
        ['auto-sync', {}, { isAutoSync: true }],
        ['the standard backend', { vector_backend: 'standard' }, {}],
    ])('skips that check for %s', async (_name, override, options) => {
        Object.assign(settings, override);
        await ingest(chat(4), options);
        expect(edge.getStats).not.toHaveBeenCalled();
    });
});

describe('getChatAutoSyncStatus', () => {
    const status = () => getChatAutoSyncStatus(settings);

    it('reports no chat and no collection', () => {
        expect(status()).toEqual({ state: 'no-collection' });
        host.chatId = undefined;
        expect(status()).toEqual({ state: 'no-chat' });
    });

    it('goes from partial to fully vectorized as auto-sync catches up', async () => {
        host.context.chat = [...chat(4), { mes: ' ' }];
        await ingest(chat(2), { isAutoSync: true, windowSizeOverride: 2 });
        expect(status()).toMatchObject({ state: 'partial', chatMessageCount: 4, vectorizationTip: 2, registryKey: registryKey() });
        await ingest(chat(4), { isAutoSync: true, windowSizeOverride: 2 });
        expect(status()).toMatchObject({ state: 'fully-vectorized', vectorizationTip: 4 });
    });

    it('notices a marker beyond the end of the chat', async () => {
        await ingest(chat(4));
        host.context.chat = chat(2);
        host.extension_settings.vectfox.eventbase_autosync_start_marker = { [uuid]: 4 };
        expect(status()).toMatchObject({ state: 'vectorization-ahead', markerValue: 4, chatMessageCount: 2 });
    });

    it('counts windows from the marker, so a caught-up chat is done and stays quiet', async () => {
        host.extension_settings.vectfox.eventbase_autosync_start_marker = { [uuid]: 3 };
        host.context.chat = chat(9);
        await ingest(chat(9), { isAutoSync: true });
        expect(storedWindows()).toEqual(['3-4', '5-6', '7-8']);
        toastr.info.mockClear();
        expect(await ingest(chat(9), { isAutoSync: true })).toEqual(NOTHING);
        expect(status().state).toBe('fully-vectorized');

        host.context.chat = chat(10); // half a window more
        expect(await ingest(chat(10), { isAutoSync: true })).toEqual(NOTHING);
        expect(toastr.info).not.toHaveBeenCalled();
        host.context.chat = chat(11);
        expect(status().state).toBe('partial');
    });

    it('is done when nothing follows the marker', async () => {
        await ingest(chat(5));
        host.context.chat = chat(5);
        host.extension_settings.vectfox.eventbase_autosync_start_marker = { [uuid]: 5 };
        expect(status().state).toBe('fully-vectorized');
        expect(await ingest(chat(6), { isAutoSync: true })).toEqual(NOTHING); // still one message short
        expect(toastr.info).not.toHaveBeenCalled();
    });

    it('stays partial while a failed window is waiting', async () => {
        failAt([0], new Error('down'));
        await ingestFast(chat(4));
        host.context.chat = chat(4);
        expect(status().state).toBe('partial');
        failAt([], null);
        await ingest(chat(4));
        expect(status().state).toBe('fully-vectorized');
    });
});

describe('retrieval', () => {
    const retrieve = (options = {}) => runEventBaseRetrieval({
        chat: chat(3), searchText: 'search text', settings, chatUUID: uuid, ...options,
    });
    const lockLive = (id = collectionId()) => {
        registerCollection(`qdrant:${id}`);
        setCollectionLock(`qdrant:${id}`, host.chatId);
        return `qdrant:${id}`;
    };
    const archiveId = () => `vf_archiveevent_qdrant_tester_bob_${uuid}`;
    const prompt = () => host.prompts[EVENT_TAG]?.value;

    it('clears its prompt when nothing is locked to the chat', async () => {
        host.prompts[EVENT_TAG] = { value: 'old' };
        registerCollection(registryKey());
        expect(await retrieve()).toEqual({ extraChunks: [] });
        expect(prompt()).toBe('');
        expect(edge.retrieveEvents).not.toHaveBeenCalled();
        expect(edge.lastN).toHaveBeenCalledTimes(1);
    });

    it('searches the locked collection with the last user message and injects the result', async () => {
        host.context.chat = [...chat(3), { mes: '' }];
        lockLive();
        const queryVector = [1, 2];
        await retrieve({ queryVector, activeChunkCollections: ['a'] });
        expect(edge.retrieveEvents).toHaveBeenCalledWith({
            searchText: 'search text', keywordQuery: 'message 2', queryVector, chatLength: 3, settings,
            liveCollectionIds: [registryKey()], archiveCollectionIds: [], activeChunkCollections: ['a'],
            additionalCandidates: [], skipLiveQuery: false, skipContextDedup: false,
        });
        expect(host.prompts[EVENT_TAG]).toMatchObject({ position: 1, depth: 4 });
        expect(prompt()).not.toBe('');
    });

    it.each([
        ['paused by registry key', () => setCollectionEnabled(registryKey(), false)],
        ['paused by bare ID', () => setCollectionEnabled(collectionId(), false)],
    ])('skips a collection %s', async (_name, pause) => {
        lockLive();
        pause();
        await retrieve();
        expect(edge.retrieveEvents).not.toHaveBeenCalled();
    });

    it('turns off context dedup when another chat\'s events are shared in', async () => {
        lockLive();
        lockLive('vf_eventbase_qdrant_tester_bob_other-chat');
        await retrieve();
        expect(edge.retrieveEvents.mock.calls[0][0]).toMatchObject({ skipContextDedup: true });
        expect(edge.retrieveEvents.mock.calls[0][0].liveCollectionIds).toHaveLength(2);
    });

    it('queries archives with both texts, keeps the best score per event, and survives a failed query', async () => {
        registerCollection(`qdrant:${archiveId()}`);
        setCollectionLock(archiveId(), host.chatId); // the DB Browser writes the bare ID
        edge.runOneLiveQuery
            .mockResolvedValueOnce([{ event_id: 'a', score: 0.5 }, { event_id: 'b', score: 0.4 }])
            .mockResolvedValueOnce([{ event_id: 'a', score: 0.9 }]);
        await retrieve({ queryVector: [1, 2] });
        expect(edge.runOneLiveQuery.mock.calls.map(([q]) => [q.queryText, q.queryVector])).toEqual([['message 2', null], ['search text', [1, 2]]]);
        expect(edge.runOneLiveQuery.mock.calls[0][0]).toMatchObject({ topK: 20, useNativeRerank: false, rerankParams: { built: true } });
        expect(edge.retrieveEvents.mock.calls[0][0]).toMatchObject({
            skipLiveQuery: true,
            additionalCandidates: [{ event_id: 'a', score: 0.9, _isArchive: true }, { event_id: 'b', score: 0.4, _isArchive: true }],
        });

        edge.runOneLiveQuery.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([{ event_id: 'c' }]);
        await retrieve();
        expect(edge.retrieveEvents.mock.calls[1][0].additionalCandidates).toEqual([{ event_id: 'c', _isArchive: true }]);
    });

    it('uses Agent Mode when enabled and passes its lore chunks on, even without events', async () => {
        settings.agentic_retrieval_enabled = true;
        edge.retrieveEventsWithAgent.mockResolvedValue({ events: [], extraChunks: ['lore'], debug: {} });
        host.prompts[EVENT_TAG] = { value: 'old' };
        lockLive();
        expect(await retrieve()).toEqual({ extraChunks: ['lore'] });
        expect(edge.retrieveEvents).not.toHaveBeenCalled();
        expect(prompt()).toBe('');
    });

    it('wraps the text in the global context and XML tag', async () => {
        lockLive();
        settings.rag_context = 'What {{char}} remembers:';
        settings.rag_xml_tag = 'memory';
        await retrieve();
        expect(prompt()).toMatch(/^<memory>\nWhat Alice remembers:\n\n[\s\S]+\n<\/memory>$/);
    });

    it('writes nothing once the turn is stale', async () => {
        host.prompts[EVENT_TAG] = { value: 'newer turn' };
        lockLive();
        expect(await retrieve({ isStale: () => true })).toEqual({ extraChunks: [] });
        expect(prompt()).toBe('newer turn');
        edge.retrieveEvents.mockResolvedValueOnce({ events: [] });
        await retrieve({ isStale: () => true });
        expect(prompt()).toBe('newer turn');
    });

    it('a dry run returns the text and leaves the prompt, popups and Last N alone', async () => {
        settings.retrieval_popup_on_start = settings.retrieval_popup_on_result = true;
        lockLive();
        const result = await retrieve({ dryRun: true, testMessage: 'try this' });
        expect(result).toMatchObject({ eventCount: 1, lockedCollectionsCount: 1, archiveCollectionsCount: 0 });
        expect(result.injectionText).toBeTruthy();
        expect(edge.retrieveEvents.mock.calls[0][0]).toMatchObject({ searchText: 'try this', keywordQuery: 'try this' });
        expect(prompt()).toBeUndefined();
        expect(edge.lastN).not.toHaveBeenCalled();
        expect(toastr.info).not.toHaveBeenCalled();
        expect(toastr.success).not.toHaveBeenCalled();
    });

    it('says how many events it injected, or why there were none', async () => {
        settings.retrieval_popup_on_result = true;
        lockLive();
        await retrieve();
        expect(toastr.success).toHaveBeenCalledWith('EventBase: 1 event(s) injected', 'VectFox Retrieval');
        edge.retrieveEvents.mockResolvedValueOnce({ events: [], debug: { rawCount: 3 } });
        await retrieve();
        expect(toastr.info).toHaveBeenLastCalledWith('EventBase: 3 event(s) already in context', 'VectFox Retrieval');
        edge.retrieveEvents.mockResolvedValueOnce({ events: [] });
        await retrieve();
        expect(toastr.info).toHaveBeenLastCalledWith('EventBase: no events matched', 'VectFox Retrieval');
    });

    it('still injects events when Last N fails', async () => {
        edge.lastN.mockRejectedValue(new Error('nope'));
        lockLive();
        await retrieve();
        expect(prompt()).toBeTruthy();
    });
});
