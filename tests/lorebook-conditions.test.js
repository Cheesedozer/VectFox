/**
 * Entry conditions in the Lorebook WI pipeline, with the real condition evaluator.
 * They were silently skipped before: the pipeline imported a function that did not exist.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const _state = vi.hoisted(() => ({ chat: [], groupId: null, handlers: {}, vectfox: {} }));

vi.mock('../../../../extensions.js', () => ({
    extension_settings: { vectfox: _state.vectfox },
    getContext: vi.fn(() => ({ chat: _state.chat, groupId: _state.groupId, name1: 'User', name2: 'Seraphina' })),
}));
vi.mock('../../../../../script.js', () => ({
    setExtensionPrompt: vi.fn(),
    saveSettingsDebounced: vi.fn(),
    getCurrentChatId: vi.fn(() => 'chat1'),
    eventSource: { on: vi.fn((name, fn) => { _state.handlers[name] = fn; }) },
    event_types: { GENERATION_STARTED: 'generation_started', WORLD_INFO_ACTIVATED: 'wi_activated' },
    substituteParams: vi.fn(s => s),
}));
vi.mock('../core/core-vector-api.js', () => ({
    queryCollection: vi.fn(),
    embedQueryOnce: vi.fn(async () => null),
}));
vi.mock('../core/collection-loader.js', () => ({
    getCollectionListing: vi.fn(() => [{
        registryKey: 'vf_lorebook_x', collectionId: 'vf_lorebook_x', meta: { enabled: true, sourceName: 'Book' }, isOwn: true,
    }]),
    getCollectionRegistry: vi.fn(() => ['vf_lorebook_x']),
}));
vi.mock('../core/collection-metadata.js', () => ({
    getCollectionMeta: vi.fn(() => ({ sourceName: 'Book' })),
    isCollectionEnabled: vi.fn(() => true),
    shouldCollectionActivate: vi.fn(async () => true),
    getCharacterLockKey: vi.fn(() => null),
    getChunkMetadata: vi.fn(() => null),
}));
vi.mock('../core/lorebook-rename-detector.js', () => ({
    detectLorebookRenames: vi.fn(() => []),
}));

import { setExtensionPrompt } from '../../../../../script.js';
import { queryCollection } from '../core/core-vector-api.js';
import { shouldCollectionActivate } from '../core/collection-metadata.js';
import { startTurn } from '../core/generation-turn.js';
import { explainOutcome, getLastSearchDebug } from '../core/search-debug-data.js';
import { detectLorebookRenames } from '../core/lorebook-rename-detector.js';
import {
    getSemanticWorldInfoEntries, runLorebookWIDryRun, initializeWorldInfoIntegration, injectSemanticLorebook,
} from '../core/world-info-integration.js';

const COLLECTIONS = [{ id: 'vf_lorebook_x', name: 'Book' }];
const rule = (type, settings, negate = false) => ({ type, negate, settings });
const pattern = word => rule('pattern', { patterns: [word], scanDepth: 3, searchIn: 'any' });
const entry = (hash, rules, logic = 'AND') => ({
    hash, entryUid: hash, text: `entry ${hash}`, score: 0.9,
    ...(rules ? { conditions: { enabled: true, logic, rules } } : {}),
});
const say = (...lines) => lines.map(mes => ({ mes, is_user: true, name: 'User' }));

async function hashesFor(entries, options) {
    queryCollection.mockResolvedValue({ hashes: entries.map(e => e.hash), metadata: entries });
    const result = await getSemanticWorldInfoEntries(['query'], [], _state.vectfox, null, COLLECTIONS, null, options);
    return result.map(e => e.uid).sort();
}

beforeEach(() => {
    globalThis.window = {};
    _state.chat = say('we ride to the castle');
    _state.groupId = null;
    Object.assign(_state.vectfox, { enabled_world_info: true, world_info_threshold: 0.3, world_info_top_k: 5 });
    setExtensionPrompt.mockClear();
});

describe('lorebook entry conditions', () => {
    it('keeps entries whose rules match and drops the rest', async () => {
        expect(await hashesFor([entry(1), entry(2, [pattern('castle')]), entry(3, [pattern('dragon')])])).toEqual([1, 2]);
    });

    it('honors OR logic and negation', async () => {
        expect(await hashesFor([
            entry(1, [pattern('dragon'), pattern('castle')], 'OR'),
            entry(2, [pattern('dragon'), pattern('castle')], 'AND'),
            entry(3, [rule('pattern', { patterns: ['castle'] }, true)]),
        ])).toEqual([1]);
    });

    it('passes the generation type to the rules', async () => {
        const swipeOnly = [entry(1, [rule('generationType', { values: ['swipe'] })])];
        expect(await hashesFor(swipeOnly, { generationType: 'swipe' })).toEqual([1]);
        expect(await hashesFor(swipeOnly)).toEqual([]);
    });

    it('checks the test message in a Query Tester dry run', async () => {
        queryCollection.mockResolvedValue({ hashes: [1], metadata: [entry(1, [pattern('dragon')])] });
        const run = testMessage => runLorebookWIDryRun({ chat: _state.chat, testMessage, settings: _state.vectfox });
        expect((await run('a dragon!')).entryCount).toBe(1);
        expect((await run('a horse!')).entryCount).toBe(0);
    });

    it('counts injected entries toward their activation limit', async () => {
        queryCollection.mockResolvedValue({
            hashes: [1], metadata: [entry(1, [rule('frequency', { maxActivations: 1 })])],
        });
        const injected = async () => {
            setExtensionPrompt.mockClear();
            await injectSemanticLorebook('normal');
            return setExtensionPrompt.mock.calls.some(([, text]) => text.includes('entry 1'));
        };
        expect(await injected()).toBe(true);
        expect(await injected()).toBe(false);
    });
});

describe('rules saved by the Entry Editor', () => {
    it.each([
        ['>=', [2, 3]], ['>', [3]], ['<=', [1, 2]], ['<', [1]], ['==', [2]],
    ])('message count %s 2', async (operator, expectedCounts) => {
        const passing = [];
        for (const count of [1, 2, 3]) {
            _state.chat = say(...Array(count).fill('hi'));
            if ((await hashesFor([entry(1, [rule('messageCount', { operator, count: 2 })])])).length) passing.push(count);
        }
        expect(passing).toEqual(expectedCounts);
    });

    it('tells group chats and solo chats apart', async () => {
        const entries = [entry(1, [rule('isGroupChat', { expected: true })]), entry(2, [rule('isGroupChat', { expected: false })])];
        expect(await hashesFor(entries)).toEqual([2]);
        _state.groupId = 'group1';
        expect(await hashesFor(entries)).toEqual([1]);
    });

    it('never activates at 0% chance and always at 100%', async () => {
        const entries = [entry(1, [rule('randomChance', { probability: 0 })]), entry(2, [rule('randomChance', { probability: 100 })])];
        const random = vi.spyOn(Math, 'random').mockReturnValue(0);
        expect(await hashesFor(entries)).toEqual([2]);
        random.mockReturnValue(0.999999);
        expect(await hashesFor(entries)).toEqual([2]);
        random.mockRestore();
    });
});

describe('when lorebook retrieval runs', () => {
    it('is not tied to GENERATION_STARTED, which fires before the sent message is in the chat', () => {
        initializeWorldInfoIntegration();
        expect(_state.handlers.generation_started).toBeUndefined();
    });

    it('searches with the newest message', async () => {
        _state.chat = say('old topic', 'new topic');
        queryCollection.mockClear();
        queryCollection.mockResolvedValue({ hashes: [], metadata: [] });
        expect(await injectSemanticLorebook('normal')).toBe(false);
        expect(queryCollection.mock.calls.map(call => call[1])).toContain('new topic');
    });

    it('reports a stop when the user opens the Database Browser from the rename warning', async () => {
        detectLorebookRenames.mockReturnValueOnce([{ sourceName: 'Book' }]);
        const askAboutRenames = vi.fn(async () => true);
        queryCollection.mockClear();
        expect(await injectSemanticLorebook('normal', { askAboutRenames })).toBe(true);
        expect(askAboutRenames).toHaveBeenCalledWith([{ sourceName: 'Book' }]);
        expect(queryCollection).not.toHaveBeenCalled();
        askAboutRenames.mockResolvedValueOnce(false);
        detectLorebookRenames.mockReturnValueOnce([{ sourceName: 'Book' }]);
        expect(await injectSemanticLorebook('normal', { askAboutRenames })).toBe(false);
        expect(queryCollection).toHaveBeenCalled();
    });
});

describe('turns', () => {
    const load = () => queryCollection.mockResolvedValue({ hashes: [1], metadata: [entry(1)] });

    it('writes nothing once a newer turn has started', async () => {
        load();
        await injectSemanticLorebook('normal', { isCurrent: () => false });
        expect(setExtensionPrompt.mock.calls.filter(([, text]) => text)).toEqual([]);
    });

    it('checks lorebook collections against the entries of the previous message', async () => {
        load();
        initializeWorldInfoIntegration();
        const activated = _state.handlers.wi_activated;
        const active = [{ world: 'Tower', uid: 4 }];
        activated(active);
        startTurn('normal');
        shouldCollectionActivate.mockClear();
        await injectSemanticLorebook('normal');
        await runLorebookWIDryRun({ chat: _state.chat, testMessage: null, settings: _state.vectfox });
        expect(shouldCollectionActivate.mock.calls.map(c => c[1].activeLorebookEntries)).toEqual([active, []]);
    });
});

describe('what the Last Search window shows', () => {
    it('has a reason for every entry that was not injected', async () => {
        Object.assign(_state.vectfox, { world_info_top_k: 2 });
        const entries = [
            { ...entry(1), score: 0.95 },
            { ...entry(2), score: 0.1 },
            entry(3, [pattern('dragon')]),
            { ...entry(4), score: 0.8 },
            { ...entry(5), score: 0.7 },
        ];
        queryCollection.mockResolvedValue({ hashes: entries.map(e => e.hash), metadata: entries });
        await injectSemanticLorebook('normal');

        const data = getLastSearchDebug();
        expect(Object.fromEntries(data.stages.initial.map(c => [c.hash, explainOutcome(data, c).reason ?? 'injected']))).toEqual({
            1: 'injected',
            2: 'Score 0.100 < threshold 0.3',
            3: 'Its activation conditions were not met',
            4: 'injected',
            5: 'Over the limit of 2 entries per lorebook',
        });
    });
});
