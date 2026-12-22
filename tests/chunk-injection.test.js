/**
 * rearrangeChat: from the message being sent to the text in the prompt. Only
 * the host, the vector database and EventBase are fake.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
    settings: { vectfox: {} }, prompts: {}, results: {}, stored: {}, debug: null, chatId: 'c1', eventBase: null, empty: null,
}));

vi.mock('../../../../extensions.js', () => ({
    extension_settings: h.settings,
    getContext: () => ({ chat: [], name1: 'Sam', name2: 'Aria', groupId: null, characters: [{ avatar: 'aria.png' }], characterId: 0 }),
}));
vi.mock('../../../../../script.js', () => ({
    getCurrentChatId: () => h.chatId,
    is_send_press: false,
    substituteParams: (s) => String(s).replaceAll('{{user}}', 'Sam'),
    saveSettingsDebounced: vi.fn(),
    getRequestHeaders: () => ({}),
    chat_metadata: { integrity: 'uuid' },
    extension_prompts: h.prompts,
    characters: [],
    setExtensionPrompt: (tag, value, position, depth) => { h.prompts[tag] = { value, position, depth }; },
}));
vi.mock('../../../../utils.js', () => ({
    getStringHash: (s) => [...String(s)].reduce((hash, c) => (hash * 31 + c.charCodeAt(0)) | 0, 7),
    uuidv4: () => 'uuid',
}));
vi.mock('../core/core-vector-api.js', () => ({
    embedQueryOnce: vi.fn(async () => [0.1]),
    queryCollection: vi.fn(async (id) => {
        const chunks = await h.results[id];
        if (!chunks) throw new Error('unreachable');
        return { hashes: chunks.map(c => c.hash), metadata: chunks };
    }),
    getSavedHashes: vi.fn(async (id) => {
        if (!h.stored[id]) throw new Error('unreachable');
        return { hashes: h.stored[id].map(c => c.hash), metadata: h.stored[id] };
    }),
}));
vi.mock('../backends/backend-manager.js', () => ({ isBackendAvailable: async () => true }));
vi.mock('../core/eventbase-workflow.js', () => ({ runEventBaseRetrieval: vi.fn(async () => h.eventBase) }));
vi.mock('../core/collection-loader.js', () => ({
    getCollectionRegistry: () => Object.keys(h.settings.vectfox.collections),
    isCollectionEmpty: (id) => h.empty === id,
}));
vi.mock('../core/progress.js', () => ({ progressTracker: {} }));
vi.mock('../core/search-debug-data.js', () => ({
    createDebugData: () => ({ stages: {}, stats: {} }),
    setLastSearchDebug: (data) => { h.debug = data; },
    addTrace: vi.fn(),
    recordChunkFate: vi.fn(),
}));

import { rearrangeChat } from '../core/chat-vectorization.js';
import { queryCollection, embedQueryOnce } from '../core/core-vector-api.js';
import { runEventBaseRetrieval } from '../core/eventbase-workflow.js';
import { startTurn, recordActivatedEntries } from '../core/generation-turn.js';
import { getStringHash } from '../../../../utils.js';

const DOC = 'qdrant:vf_document_qdrant_sam_bible_1';
const WIKI = 'qdrant:vf_document_qdrant_sam_wiki_2';
const TAG = '3_vectfox';
const chat = [{ mes: 'Where does the guard live?', is_user: true, name: 'Sam' }];
const chunk = (hash, text, score = 0.8, extra = {}) => ({ hash, text, score, ...extra });

let settings;
const send = (over = {}, type = 'normal', options) => rearrangeChat(over.chat || chat, { ...settings, ...over }, type, options);
const prompt = () => h.prompts[TAG]?.value;
const lock = (id, meta = {}) => { h.settings.vectfox.collections[id] = { enabled: true, lockedToCharacterIds: ['aria.png'], ...meta }; };

beforeEach(() => {
    vi.clearAllMocks();
    globalThis.window = globalThis;
    globalThis.toastr = { info: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() };
    delete globalThis.VectFox_ActivationHistory;
    for (const key of Object.keys(h.prompts)) delete h.prompts[key];
    h.settings.vectfox = { collections: {} };
    h.results = {};
    h.stored = {};
    h.debug = null;
    h.chatId = 'c1';
    h.eventBase = null;
    h.empty = null;
    settings = { vector_backend: 'qdrant', top_k: 5, position: 1, depth: 2, score_threshold: 0, deduplication_depth: 5, max_injected_chunks: 10, chunkbase_max_tokens_inject: 0 };
    lock(DOC);
});

describe('what is injected', () => {
    it('injects the chunks of every active collection, grouped by collection', async () => {
        lock(WIKI, { context: 'Facts for {{user}}:', xmlTag: 'wiki' });
        h.results = { [DOC]: [chunk(1, 'A [KEYWORDS: a, b]', 0.9), chunk(2, 'B', 0.5)], [WIKI]: [chunk(3, 'C', 0.7, { context: 'Note', xmlTag: 'n' })] };
        await send({ rag_context: 'Memories', rag_xml_tag: 'M' });
        expect(prompt()).toBe('<M>\nMemories\n\nA\n\nB\n\n<wiki>\nFacts for Sam:\n\nNote\n<n>\nC\n</n>\n</wiki>\n</M>');
        expect(h.prompts[TAG]).toMatchObject({ position: 1, depth: 2 });
        expect(h.debug.stats).toMatchObject({ retrievedFromVector: 3, actuallyInjected: 3, skippedDuplicates: 0 });
    });

    it('embeds the query once and shares it', async () => {
        lock(WIKI);
        h.results = { [DOC]: [], [WIKI]: [] };
        await send();
        expect(embedQueryOnce).toHaveBeenCalledTimes(1);
        expect(queryCollection.mock.calls.map(c => c[4].queryVector)).toEqual([[0.1], [0.1]]);
        expect(runEventBaseRetrieval.mock.calls[0][0]).toMatchObject({ queryVector: [0.1], activeChunkCollections: [DOC, WIKI] });
    });

    it('leaves lorebooks, EventBase and inactive collections alone', async () => {
        lock('qdrant:vf_lorebook_qdrant_sam_x_1');
        lock('qdrant:vf_eventbase_qdrant_sam_x_uuid');
        lock(WIKI, { enabled: false });
        h.empty = 'qdrant:vf_document_qdrant_sam_empty_3';
        lock(h.empty);
        h.results = { [DOC]: [] };
        await send();
        expect(queryCollection.mock.calls.map(c => c[0])).toEqual([DOC]);
    });

    it('keeps the other results when one collection fails', async () => {
        lock(WIKI);
        h.results = { [WIKI]: [chunk(3, 'C')] };
        await send();
        expect(prompt()).toBe('C');
    });

    it('drops chunks below the threshold, already in the chat, or with repeated text', async () => {
        h.results = { [DOC]: [chunk(1, 'A', 0.9), chunk(2, 'a ', 0.8), chunk(getStringHash(chat[0].mes), 'in chat', 0.7), chunk(4, 'low', 0.2)] };
        await send({ score_threshold: 0.5 });
        expect(prompt()).toBe('A');
        expect(h.debug.stats.skippedDuplicates).toBe(1);
    });

    it('keeps chunks without a score (Standard without the plugin reports none)', async () => {
        h.results = { [DOC]: [chunk(1, 'A', 0)] };
        await send({ score_threshold: 0.6 });
        expect(prompt()).toBe('A');
    });

    it('caps the number of chunks and the size', async () => {
        h.results = { [DOC]: [chunk(1, 'a'.repeat(40), 0.9), chunk(2, 'b'.repeat(40), 0.8), chunk(3, 'c'.repeat(8), 0.7)] };
        await send({ max_injected_chunks: 2 });
        expect(h.debug.stats.actuallyInjected).toBe(2);
        await send({ chunkbase_max_tokens_inject: 12 });
        expect(prompt()).toBe(`${'a'.repeat(40)}\n\n${'c'.repeat(8)}`);
    });

    it('adds lore found by Agent Mode once', async () => {
        h.results = { [DOC]: [chunk(1, 'A', 0.5)] };
        const lore = (hash, text) => ({ hash, text, score: 0.9, collectionId: DOC, metadata: {} });
        h.eventBase = { extraChunks: [lore(1, 'A'), lore(2, 'B')] };
        await send();
        expect(prompt()).toBe('B\n\nA');
    });

    it('replaces a summary by the chunk it summarizes, and keeps it if that is gone', async () => {
        h.results = { [DOC]: [chunk(1, 'short A', 0.9, { isSummary: true, parentHash: '11' }), chunk(2, 'short B', 0.8, { isSummary: true, parentHash: 12 })] };
        h.stored = { [DOC]: [chunk(11, 'Full A [KEYWORDS: a]')] };
        await send();
        expect(prompt()).toBe('Full A\n\nshort B');
        h.stored = {};
        await send();
        expect(prompt()).toBe('short A\n\nshort B');
    });

    it('brings in a force-linked chunk', async () => {
        h.results = { [DOC]: [chunk(1, 'A', 0.9, { chunkLinks: [{ targetHash: '5', mode: 'force' }] })] };
        h.stored = { [DOC]: [chunk(5, 'Linked')] };
        await send();
        expect(prompt()).toBe('A\n\nLinked');
    });

    it('raises the score of a soft-linked chunk', async () => {
        h.results = { [DOC]: [chunk(1, 'A', 0.9, { chunkLinks: [{ targetHash: '2', mode: 'soft' }] }), chunk(2, 'B', 0.5)] };
        await send({ max_injected_chunks: 2, group_soft_boost: 0.2 });
        expect(h.debug.stages.injected.map(c => c.score)).toEqual([0.9, 0.7]);
    });

    it('joins the parts of a split entry', async () => {
        const part = i => ({ strategy: 'llm_reformat', entry_type: 'npc', name: 'Aria', subChunkTotal: 2, subChunkIndex: i });
        h.results = { [DOC]: [chunk(2, 'part two', 0.9, part(1))] };
        h.stored = { [DOC]: [chunk(1, 'part one', 0, part(0)), chunk(2, 'part two', 0, part(1))] };
        await send();
        expect(prompt()).toMatch(/part one[^]*part two/);
    });

    it('checks chunk conditions, and counts only injected chunks as activated', async () => {
        const once = { enabled: true, logic: 'AND', rules: [{ type: 'frequency', settings: { maxActivations: 1, cooldownMessages: 0 } }] };
        h.results = { [DOC]: [chunk(1, 'Once', 0.9, { conditions: once }), chunk(2, 'Always', 0.8)] };
        await send({}, 'normal', { dryRun: true });
        await send();
        expect(prompt()).toBe('Once\n\nAlways');
        await send();
        expect(prompt()).toBe('Always');
    });
});

describe('where it is injected', () => {
    it('writes one prompt per position: chunk, then collection, then global', async () => {
        lock(DOC, { position: 0, depth: 7 });
        h.results = { [DOC]: [chunk(1, 'A', 0.9), chunk(2, 'B', 0.8, { position: 1, depth: 4 })] };
        await send();
        expect(prompt()).toBe('');
        expect(h.prompts[`${TAG}_pos0`]).toEqual({ value: 'A', position: 0, depth: 7 });
        expect(h.prompts[`${TAG}_pos1`]).toEqual({ value: 'B', position: 1, depth: 4 });
    });

    it('clears everything the previous turn wrote, even when nothing follows', async () => {
        h.results = { [DOC]: [chunk(1, 'A'), chunk(2, 'B', 0.8, { position: 0 })] };
        await send();
        h.prompts[`${TAG}_eventbase`] = { value: 'old events' };
        h.chatId = null;
        await send();
        expect(Object.values(h.prompts).map(p => p.value)).toEqual(['', '', '', '']);
    });
});

describe('when nothing is injected', () => {
    it('leaves the prompt alone for quiet generations', async () => {
        h.prompts[TAG] = { value: 'keep' };
        await send({}, 'quiet');
        expect(prompt()).toBe('keep');
    });

    it('skips short chats and empty queries', async () => {
        await send({ min_chat_length: 2 });
        await send({ chat: [{ mes: ' ', is_user: true }] });
        expect(runEventBaseRetrieval).not.toHaveBeenCalled();
    });

    it('still runs EventBase without ChunkBase collections', async () => {
        h.settings.vectfox.collections = {};
        await send();
        expect(runEventBaseRetrieval).toHaveBeenCalledTimes(1);
        expect(queryCollection).not.toHaveBeenCalled();
    });

    it('still injects chunks when EventBase fails', async () => {
        runEventBaseRetrieval.mockRejectedValueOnce(new Error('boom'));
        h.results = { [DOC]: [chunk(1, 'A')] };
        await send();
        expect(prompt()).toBe('A');
    });

    it('tells EventBase to write nothing once a newer turn started or time is up', async () => {
        await send();
        const { isStale } = runEventBaseRetrieval.mock.calls[0][0];
        expect(isStale()).toBe(false);
        await send();
        expect(isStale()).toBe(true);

        vi.useFakeTimers();
        try {
            runEventBaseRetrieval.mockReturnValueOnce(new Promise(() => {}));
            const done = send();
            await vi.advanceTimersByTimeAsync(20000);
            await done;
            expect(runEventBaseRetrieval.mock.calls[2][0].isStale()).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('gives up on a search that hangs', async () => {
        vi.useFakeTimers();
        try {
            h.results = { [DOC]: new Promise(() => {}) };
            const done = send();
            await vi.advanceTimersByTimeAsync(20000);
            await done;
            expect(prompt()).toBe('');
        } finally {
            vi.useRealTimers();
        }
    });

    it('a dry run says why, and changes no prompt', async () => {
        h.prompts[TAG] = { value: 'keep' };
        const dry = () => send({}, 'normal', { dryRun: true });
        h.results = { [DOC]: [chunk(1, 'A')] };
        expect(await dry()).toEqual({ injectionText: 'A', chunkCount: 1 });
        h.results = { [DOC]: [chunk(getStringHash(chat[0].mes), 'in chat')] };
        expect(await dry()).toMatchObject({ injectionText: null, allDuplicates: true });
        lock(DOC, { lockedToCharacterIds: [] });
        expect(await dry()).toMatchObject({ noActive: true });
        h.settings.vectfox.collections = {};
        expect(await dry()).toMatchObject({ noCollections: true });
        expect(prompt()).toBe('keep');
        expect(runEventBaseRetrieval).not.toHaveBeenCalled();
    });

    it('a dry run checks triggers and conditions against the test message', async () => {
        lock(DOC, { lockedToCharacterIds: [], triggers: ['tower'] });
        const conditions = { enabled: true, logic: 'AND', rules: [{ type: 'pattern', settings: { patterns: ['tower'] } }] };
        h.results = { [DOC]: [chunk(1, 'A', 0.9, { conditions })] };
        expect(await send({}, 'normal', { dryRun: true })).toMatchObject({ noActive: true });
        expect(await send({}, 'normal', { dryRun: true, testMessage: 'the tower' })).toMatchObject({ injectionText: 'A' });
    });
});

describe('limits and links', () => {
    const force = targetHash => ({ chunkLinks: [{ targetHash, mode: 'force' }] });

    it('gives a force-linked chunk its room before lower-scoring chunks', async () => {
        h.results = { [DOC]: [chunk(1, 'a'.repeat(40), 0.9, force(5)), chunk(2, 'b'.repeat(40), 0.3)] };
        h.stored = { [DOC]: [chunk(5, 'Linked '.repeat(5))] };
        await send({ chunkbase_max_tokens_inject: 20 });
        expect(prompt()).toBe(`${'a'.repeat(40)}\n\n${'Linked '.repeat(5)}`);
        await send({ max_injected_chunks: 2 });
        expect(prompt()).not.toContain('bbb');
    });

    it('does the same when the linked chunk was found with a low score', async () => {
        h.results = { [DOC]: [chunk(1, 'A', 0.9, force('5')), chunk(2, 'B', 0.8), chunk(5, 'Linked', 0.2)] };
        await send({ max_injected_chunks: 2 });
        expect(prompt()).toBe('A\n\nLinked');
    });

    it('limits do not change the order in the prompt', async () => {
        h.results = { [DOC]: [chunk(1, 'A', 0.9, force(5)), chunk(2, 'B', 0.8)] };
        h.stored = { [DOC]: [chunk(5, 'Linked')] };
        await send();
        expect(prompt()).toBe('A\n\nB\n\nLinked');
    });

    it('never keeps a linked chunk instead of the chunk that links to it', async () => {
        h.results = { [DOC]: [chunk(1, 'A', 0.9), chunk(2, 'B', 0.5, force(5))] };
        h.stored = { [DOC]: [chunk(5, 'Linked')] };
        await send({ max_injected_chunks: 1 });
        expect(prompt()).toBe('A');
        await send({ max_injected_chunks: 2 });
        expect(prompt()).toBe('A\n\nB');
    });

    it('scores a chunk by its best summary, per collection', async () => {
        lock(WIKI);
        const summary = (hash, score) => chunk(hash, `s${hash}`, score, { isSummary: true, parentHash: 11 });
        h.results = { [DOC]: [summary(1, 0.9), summary(2, 0.3)], [WIKI]: [summary(3, 0.8)] };
        h.stored = { [DOC]: [chunk(11, 'Full')], [WIKI]: [chunk(11, 'Other')] };
        await send({ score_threshold: 0.5 });
        expect(prompt()).toBe('Full\n\nOther');
    });
});

describe('from one turn to the next', () => {
    it('a slow search writes nothing once a newer turn has started', async () => {
        let answer;
        h.results = { [DOC]: new Promise(resolve => { answer = resolve; }) };
        const slow = send();
        await vi.waitFor(() => expect(queryCollection).toHaveBeenCalled());
        h.results = { [DOC]: [chunk(2, 'New')] };
        await send();
        answer([chunk(1, 'For the old message')]);
        await slow;
        expect(prompt()).toBe('New');
        expect(h.debug.stages.injected.map(c => c.hash)).toEqual([2]);
    });

    it('"Lorebook Active" matches what the previous message activated', async () => {
        const withRule = (values, extra) => lock(DOC, {
            lockedToCharacterIds: [], conditions: { enabled: true, logic: 'AND', rules: [{ type: 'lorebookActive', settings: { values }, ...extra }] },
        });
        const turn = async () => { startTurn('normal'); await send(); return prompt(); };
        h.results = { [DOC]: [chunk(1, 'A')] };
        withRule(['Tower:4']);
        expect(await turn()).toBe('');
        recordActivatedEntries([{ world: 'Tower', uid: 4, key: ['guard'] }]);
        expect(await send({}, 'normal', { dryRun: true })).toMatchObject({ injectionText: 'A' });
        expect(await turn()).toBe('A');
        expect(await turn()).toBe(''); // that turn's scan activated nothing

        for (const [values, extra, expected] of [
            [['tower'], {}, 'A'], [['Tower:5'], {}, ''], [['guard'], {}, ''], [['4'], {}, ''], [['Tower'], { negate: true }, ''],
        ]) {
            recordActivatedEntries([{ world: 'Tower', uid: 4, key: ['guard'] }]);
            withRule(values, extra);
            expect(await turn(), values[0]).toBe(expected);
        }
    });

    it('forgets active entries when the chat changes', async () => {
        lock(DOC, { lockedToCharacterIds: [], conditions: { enabled: true, logic: 'AND', rules: [{ type: 'lorebookActive', settings: { values: ['Tower'] } }] } });
        h.results = { [DOC]: [chunk(1, 'A')] };
        recordActivatedEntries([{ world: 'Tower', uid: 4 }]);
        h.chatId = 'c2';
        startTurn('normal');
        await send();
        expect(prompt()).toBe('');
    });

    it('quiet generations are not a turn', () => {
        const isCurrent = startTurn('normal');
        startTurn('quiet');
        expect(isCurrent()).toBe(true);
        startTurn('swipe');
        expect(isCurrent()).toBe(false);
    });
});
