/**
 * EventBase Retrieval Tests
 *
 * Primary purpose: REGRESSION GUARD for the "log is not defined" class of bug.
 * retrieveEvents() once referenced `log` (via log.enabled) without importing it,
 * throwing "ReferenceError: log is not defined" the moment the function ran —
 * but only at message-send time, never at import time, so npm test stayed green
 * and it shipped. This test CALLS retrieveEvents so any missing import / runtime
 * reference error inside the function body surfaces as a failure here.
 *
 * Isolation strategy (important — do NOT replace with a global vitest alias):
 * every DIRECT host-dependent import of eventbase-retrieval.js is mocked below
 * (eventbase-ranking.js is real: it only needs log.js). Because all of them are
 * stubbed, none of them load, so the SillyTavern host modules
 * they transitively pull in (script.js, secrets.js, extensions.js, ...) are
 * never resolved. This keeps the blast radius to this one file and needs no
 * vitest.config.js change. See [[project_vitest_host_stub]] for why the global
 * alias approach was abandoned (it collided with other tests' vi.mock calls).
 *
 * NOTE on mocking ./log.js: the `import { log }` line must still EXIST in the
 * source for the `log` binding to resolve to this mock. If someone deletes that
 * import again, `log` becomes an undefined reference and the call-time tests
 * below throw — exactly the regression we are guarding against.
 * 
 * npx vitest run --reporter=verbose 2>&1 | Tee-Object -FilePath C:\tmp\vitest-out.txt
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// --- mock every DIRECT dependency of core/eventbase-retrieval.js ---
const queryCollectionMock = vi.fn();
vi.mock('../core/core-vector-api.js', () => ({
    queryCollection: (...a) => queryCollectionMock(...a),
}));

// Native-rerank path only (Qdrant + opt-in): null unless a test sets a backend.
const getBackendMock = vi.fn(async () => null);
vi.mock('../backends/backend-manager.js', () => ({
    getBackendForCollection: (...a) => getBackendMock(...a),
    getBackend: (...a) => getBackendMock(...a),
}));

vi.mock('../core/collection-ids.js', () => ({
    parseRegistryKey: vi.fn((id) => ({ backend: null, collectionId: id })),
}));

const parseEmbedTextMock = vi.fn(() => ({}));
vi.mock('../core/eventbase-schema.js', () => ({
    parseEmbedText: (...a) => parseEmbedTextMock(...a),
}));

const checkPluginAvailableMock = vi.fn(async () => true);
vi.mock('../core/collection-loader.js', () => ({
    checkPluginAvailable: (...a) => checkPluginAvailableMock(...a),
}));

// Permissive log stub: every level is a no-op, predicates return false so the
// debug branches stay quiet. Mocking this avoids loading log.js -> extensions.js
// while STILL requiring the `import { log }` line to exist in the source.
vi.mock('../core/log.js', () => ({
    log: {
        enabled: () => false,
        domainEnabled: () => false,
        error: () => {},
        warn: () => {},
        lifecycle: () => {},
        verbose: () => {},
        trace: () => {},
        domain: () => {},
    },
    LOG_DOMAINS: [],
}));

import { retrieveEvents } from '../core/eventbase-retrieval.js';

const baseSettings = {
    vector_backend: 'standard',
    eventbase_retrieval_top_k: 8,
    eventbase_retrieval_min_importance: 1,
};

function makeEvent(i, overrides = {}) {
    return {
        event_id: `evt_${i}`,
        event_type: `type_${i}`,
        text: `Event number ${i} happened in the story.`,
        importance: 5,
        should_persist: false,
        source_window_end: i,
        score: 0.9 - i * 0.01,
        keywords: [`kw${i}`],
        ...overrides,
    };
}

beforeEach(() => {
    queryCollectionMock.mockReset();
    checkPluginAvailableMock.mockReset();
    checkPluginAvailableMock.mockResolvedValue(true);
    getBackendMock.mockReset();
    getBackendMock.mockResolvedValue(null);
    parseEmbedTextMock.mockReset();
    parseEmbedTextMock.mockReturnValue({});
});

describe('retrieveEvents', () => {
    it('runs without throwing a ReferenceError (missing-import regression guard)', async () => {
        // THE guard: the original bug threw "ReferenceError: log is not defined"
        // on the first line of the function body. This call would have failed.
        queryCollectionMock.mockResolvedValue({ hashes: [], metadata: [] });

        await expect(retrieveEvents({
            searchText: 'what happened to the hero',
            keywordQuery: 'hero',
            chatLength: 50,
            settings: baseSettings,
            liveCollectionIds: ['standard:vf_eventbase_x'],
            additionalCandidates: [],
            skipLiveQuery: false,
        })).resolves.not.toThrow();
    });

    it('returns the {events, debug} shape', async () => {
        queryCollectionMock.mockResolvedValue({ hashes: [], metadata: [] });

        const result = await retrieveEvents({
            searchText: 'recap',
            keywordQuery: 'recap',
            chatLength: 50,
            settings: baseSettings,
            liveCollectionIds: ['standard:vf_eventbase_x'],
            additionalCandidates: [],
            skipLiveQuery: false,
        });

        expect(result).toBeTypeOf('object');
        expect(Array.isArray(result.events)).toBe(true);
        expect(result.debug).toBeTypeOf('object');
    });

    it('returns ranked events from the live query (non-empty path)', async () => {
        const metadata = [makeEvent(1), makeEvent(2), makeEvent(3)];
        queryCollectionMock.mockResolvedValue({
            hashes: metadata.map(m => m.event_id),
            metadata,
        });

        const { events, debug } = await retrieveEvents({
            searchText: 'story recap',
            keywordQuery: 'story',
            chatLength: 100,
            settings: baseSettings,
            liveCollectionIds: ['standard:vf_eventbase_x'],
            additionalCandidates: [],
            skipLiveQuery: false,
        });

        expect(queryCollectionMock).toHaveBeenCalled();
        expect(events.length).toBeGreaterThan(0);
        expect(debug.rawCount).toBeGreaterThan(0);
    });

    it('skips the live query and folds in archive candidates without calling the backend', async () => {
        const archive = [makeEvent(10), makeEvent(11)];

        const { events, debug } = await retrieveEvents({
            searchText: 'recap',
            keywordQuery: 'recap',
            chatLength: 100,
            settings: baseSettings,
            liveCollectionIds: [],
            additionalCandidates: archive,
            skipLiveQuery: true,
        });

        expect(queryCollectionMock).not.toHaveBeenCalled();
        expect(debug.archiveCandidates).toBe(2);
        expect(Array.isArray(events)).toBe(true);
    });

    it('filters out events below minimum importance', async () => {
        const metadata = [
            makeEvent(1, { importance: 9 }),
            makeEvent(2, { importance: 1 }),
        ];
        queryCollectionMock.mockResolvedValue({
            hashes: metadata.map(m => m.event_id),
            metadata,
        });

        const { debug } = await retrieveEvents({
            searchText: 'q',
            keywordQuery: 'q',
            chatLength: 100,
            settings: { ...baseSettings, eventbase_retrieval_min_importance: 5 },
            liveCollectionIds: ['standard:vf_eventbase_x'],
            additionalCandidates: [],
            skipLiveQuery: false,
        });

        // Only the importance-9 event survives the >=5 filter.
        expect(debug.afterImportanceFilter).toBe(1);
    });

    // -----------------------------------------------------------------------
    // Relevance floor (eventbase_min_similarity)
    // -----------------------------------------------------------------------
    describe('relevance floor', () => {
        const run = async (metadata, minSimilarity) => {
            queryCollectionMock.mockResolvedValue({ hashes: metadata.map(m => m.event_id), metadata });
            const { events } = await retrieveEvents({
                searchText: 'q', keywordQuery: 'q', chatLength: 200,
                settings: { ...baseSettings, eventbase_min_similarity: minSimilarity },
                liveCollectionIds: ['standard:vf_eventbase_x'], additionalCandidates: [], skipLiveQuery: false,
            });
            return events.map(e => e.event_id).sort();
        };
        const events = () => [makeEvent(1, { score: 0.72 }), makeEvent(2, { score: 0.41 }), makeEvent(3, { score: 0.58 })];

        it('is off by default', async () => {
            expect(await run(events(), undefined)).toEqual(['evt_1', 'evt_2', 'evt_3']);
            expect(await run(events(), 0)).toEqual(['evt_1', 'evt_2', 'evt_3']);
        });

        it('drops events less similar to the query than the floor', async () => {
            expect(await run(events(), 0.6)).toEqual(['evt_1']);
            expect(await run(events(), 0.5)).toEqual(['evt_1', 'evt_3']);
        });

        it('injects nothing when no event reaches the floor', async () => {
            expect(await run(events(), 0.9)).toEqual([]);
        });

        it('uses the raw cosine when hybrid fusion replaced the score', async () => {
            const fused = [
                makeEvent(1, { score: 0.03, vectorScore: 0.7, hybridSearch: true }),
                makeEvent(2, { score: 0.03, vectorScore: 0.4, hybridSearch: true }),
                // fused score only: similarity unknown, so the event is kept
                makeEvent(3, { score: 0.02, hybridSearch: true }),
            ];
            expect(await run(fused, 0.6)).toEqual(['evt_1', 'evt_3']);
        });
    });

    // -----------------------------------------------------------------------
    // Duplicate suppression (step 5)
    // -----------------------------------------------------------------------
    describe('duplicate suppression', () => {
        const scene = (i, text, overrides = {}) => makeEvent(i, {
            event_type: 'dialogue_significant',
            characters: ['Aria', 'Leon'],
            source_window_end: 40 + i,
            // below DUPLICATE_SCORE_OVERRIDE (0.75), which exempts a candidate from suppression
            score: 0.6 - i * 0.01,
            text,
            ...overrides,
        });
        const run = async (metadata) => {
            queryCollectionMock.mockResolvedValue({ hashes: metadata.map(m => m.event_id), metadata });
            const { events } = await retrieveEvents({
                searchText: 'q', keywordQuery: 'q', chatLength: 200, settings: baseSettings,
                liveCollectionIds: ['standard:vf_eventbase_x'], additionalCandidates: [], skipLiveQuery: false,
            });
            return events.map(e => e.event_id);
        };

        it('keeps different events with the same type and cast a few messages apart', async () => {
            // The shape of most neighbouring events in a one-on-one chat: before
            // the wording check the second and third were dropped as duplicates.
            const ids = await run([
                scene(1, 'Aria admits to Leon that she forged the commander\'s signature on the supply order.'),
                scene(2, 'Leon tells Aria about his brother who vanished in the northern mines years ago.'),
                scene(3, 'Aria and Leon argue over whether to warn the village before the patrol arrives.'),
            ]);
            expect(ids).toEqual(['evt_1', 'evt_2', 'evt_3']);
        });

        it('suppresses the same event told twice by overlapping windows', async () => {
            const ids = await run([
                scene(1, 'Aria admits to Leon that she forged the commander\'s signature on the supply order.'),
                scene(2, 'Aria admits to Leon that she forged the signature of the commander on the supply order.'),
            ]);
            expect(ids).toEqual(['evt_1']);
        });

        it('compares CJK text by character pairs', async () => {
            const same = await run([
                scene(1, '師傅承諾幫梅拉尋找失蹤的父親暗影之翼。'),
                scene(2, '師傅承諾幫助梅拉尋找她失蹤的父親暗影之翼。'),
            ]);
            expect(same).toEqual(['evt_1']);
            const different = await run([
                scene(1, '師傅承諾幫梅拉尋找失蹤的父親暗影之翼。'),
                scene(2, '梅拉在市場偷走了商人的地圖並逃進小巷。'),
            ]);
            expect(different).toEqual(['evt_1', 'evt_2']);
        });

        it('still suppresses on type, cast and timing alone when there is no text to compare', async () => {
            const ids = await run([scene(1, ''), scene(2, '')]);
            expect(ids).toEqual(['evt_1']);
        });

        it('never treats events far apart in the chat as duplicates', async () => {
            const text = 'Aria admits to Leon that she forged the commander\'s signature.';
            const ids = await run([scene(1, text), scene(2, text, { source_window_end: 120 })]);
            expect(ids.sort()).toEqual(['evt_1', 'evt_2']);
        });

        it('deduplicates identical event_id even when characters[] is empty', async () => {
            const { events } = await retrieveEvents({
                searchText: 'q',
                keywordQuery: 'q',
                chatLength: 200,
                settings: baseSettings,
                liveCollectionIds: [],
                additionalCandidates: [
                    makeEvent(1, { event_id: 'dup_0', characters: [], score: 0.4 }),
                    makeEvent(2, { event_id: 'dup_0', characters: [], score: 0.9 }),
                ],
                skipLiveQuery: true,
            });
            expect(events).toHaveLength(1);
            expect(events[0].score).toBe(0.9);
        });

        it('compares only the summary line so identical CHARS/KEYS metadata lines do not cause false dedup', async () => {
            const sharedMeta = '\nCHARS: Aria, Leon, Marcus, Elena\nLOCS: Citadel\nKEYS: sword, shield, pact, oath, council, tower';
            const ids = await run([
                scene(1, '[dialogue_significant] Aria burns the forged ledger in the courtyard.' + sharedMeta),
                scene(2, '[dialogue_significant] Leon discovers a hidden tunnel beneath the chapel.' + sharedMeta),
            ]);
            expect(ids).toEqual(['evt_1', 'evt_2']);
        });
    });

    describe('Step 1.4: archive protection and short-keyword boundary', () => {
        it('keeps _isArchive events even when deduplication_depth exceeds chatLength and uses fixed 0.25 recency', async () => {
            const archiveHighIdx = makeEvent(1, {
                event_id: 'arch_1',
                source_window_end: 1990,
                score: 0.6,
                importance: 5,
                should_persist: false,
                _isArchive: true,
            });
            const liveRecent = makeEvent(2, {
                event_id: 'live_recent',
                source_window_end: 95,
                score: 0.6,
                importance: 5,
                should_persist: false,
            });
            const { events } = await retrieveEvents({
                searchText: 'q',
                keywordQuery: 'q',
                chatLength: 100,
                settings: { ...baseSettings, deduplication_depth: 50 },
                liveCollectionIds: [],
                additionalCandidates: [archiveHighIdx, liveRecent],
                skipLiveQuery: true,
            });
            expect(events.map(e => e.event_id)).toEqual(['arch_1']);
            // Fixed archive recency 0.25 → 0.55*0.6 + 0.20*0.5 + 0.15*0 + 0.10*0.25 = 0.455
            expect(events[0]._finalScore).toBeCloseTo(0.455, 3);
        });

        it('requires word boundaries for short 2-3 char Latin keywords in anchor boost', async () => {
            const evAi = makeEvent(1, {
                event_id: 'kw_ai',
                keywords: ['ai'],
                score: 0.5,
                importance: 5,
                should_persist: false,
                source_window_end: 10,
            });
            const noBoost = await retrieveEvents({
                searchText: 'She said hello',
                keywordQuery: 'She said hello',
                chatLength: 200,
                settings: { ...baseSettings, eventbase_anchor_boost: 0.20 },
                liveCollectionIds: [],
                additionalCandidates: [evAi],
                skipLiveQuery: true,
            });
            const withBoost = await retrieveEvents({
                searchText: 'Ask the AI core',
                keywordQuery: 'Ask the AI core',
                chatLength: 200,
                settings: { ...baseSettings, eventbase_anchor_boost: 0.20 },
                liveCollectionIds: [],
                additionalCandidates: [evAi],
                skipLiveQuery: true,
            });
            expect(withBoost.events[0]._finalScore - noBoost.events[0]._finalScore).toBeCloseTo(0.20, 3);
        });
    });

    // -----------------------------------------------------------------------
    // Querying
    // -----------------------------------------------------------------------
    const hits = (...metadata) => ({ hashes: metadata.map(m => m.event_id ?? m.hash), metadata });
    const retrieve = (overrides = {}) => retrieveEvents({
        searchText: 'wide context', keywordQuery: 'last message', chatLength: 200, settings: baseSettings,
        liveCollectionIds: ['standard:a'], additionalCandidates: [], skipLiveQuery: false, ...overrides,
    });
    const ids = result => result.events.map(e => e.event_id);

    describe('querying', () => {
        beforeEach(() => queryCollectionMock.mockResolvedValue(hits()));

        it('queries every collection with the last message and with the context, fetching twice top-K', async () => {
            const { debug } = await retrieve({ liveCollectionIds: ['standard:a', 'standard:b'] });
            expect(queryCollectionMock.mock.calls.map(c => c.slice(0, 3))).toEqual([
                ['standard:a', 'last message', 16], ['standard:a', 'wide context', 16],
                ['standard:b', 'last message', 16], ['standard:b', 'wide context', 16],
            ]);
            expect(debug.dualQuery).toBe(true);
        });

        it('skips empty and repeated query texts', async () => {
            expect((await retrieve({ keywordQuery: 'same', searchText: 'same' })).debug.dualQuery).toBe(false);
            await retrieve({ keywordQuery: '  ', searchText: 'only context' });
            await retrieve({ keywordQuery: null, searchText: undefined });
            expect(queryCollectionMock.mock.calls.map(c => c[1])).toEqual(['same', 'only context']);
        });

        it('uses its own keyword scoring method, not the ChunkBase one', async () => {
            await retrieve({ settings: { ...baseSettings, keyword_scoring_method: 'hybrid' } });
            expect(queryCollectionMock.mock.calls[0][3].keyword_scoring_method).toBe('bm25');
        });

        it('keeps the results of the other queries when one fails', async () => {
            queryCollectionMock.mockImplementation(async (colId) => {
                if (colId === 'standard:a') throw new Error('offline');
                return hits(makeEvent(1));
            });
            expect(ids(await retrieve({ liveCollectionIds: ['standard:a', 'standard:b'] }))).toEqual(['evt_1']);
        });

        it('merges an event found by both queries, keeping the better score', async () => {
            queryCollectionMock.mockImplementation(async (_, text) =>
                hits(makeEvent(1, { score: text === 'last message' ? 0.3 : 0.8 })));
            const { events, debug } = await retrieve();
            expect(debug.rawCount).toBe(1);
            expect(events.map(e => e.score)).toEqual([0.8]);
        });

        it('recovers event fields from the text when the backend stores no metadata', async () => {
            parseEmbedTextMock.mockReturnValue({ event_type: 'battle', keywords: ['sword'] });
            queryCollectionMock.mockResolvedValue({ hashes: [7], metadata: [{ hash: 7, text: '[battle] x' }] });
            const { events } = await retrieve();
            expect(events).toHaveLength(1);
            expect(events[0]).toMatchObject({ _hash: 7, event_type: 'battle', keywords: ['sword'] });
        });
    });

    describe('Qdrant native rerank', () => {
        const qdrant = { ...baseSettings, vector_backend: 'qdrant', eventbase_native_rerank: true };
        const formula = (i, o) => makeEvent(i, { rerankApplied: true, ...o });

        it('sends filters and weights to Qdrant and trusts its scores', async () => {
            const hybridQueryWithRerank = vi.fn(async () => hits(
                // would fail the importance filter, the floor and the visible-context check in JS
                formula(1, { score: 0.4, importance: 1, source_window_end: 199 }),
                formula(2, { score: 0.7, keywords: [] }),
            ));
            getBackendMock.mockResolvedValue({ hybridQueryWithRerank });
            const { events, debug } = await retrieve({
                keywordQuery: 'only', searchText: 'only',
                settings: {
                    ...qdrant, eventbase_retrieval_min_importance: 5, eventbase_min_similarity: 0.6, deduplication_depth: 6,
                },
            });
            expect(queryCollectionMock).not.toHaveBeenCalled();
            expect(hybridQueryWithRerank.mock.calls[0][4]).toEqual({
                weights: {
                    cosine: expect.closeTo(0.55), importance: expect.closeTo(0.20),
                    persist: expect.closeTo(0.15), recency: expect.closeTo(0.10),
                },
                chatLength: 200, halfLife: 40, minImportance: 5, visibleThreshold: 194,
                applyContextDedupFilter: true, minSimilarity: 0.6,
            });
            expect(events.map(e => [e.event_id, e._finalScore])).toEqual([['evt_2', 0.7], ['evt_1', 0.4]]);
            expect(debug.nativeRerank).toBe(true);
        });

        it('adds the anchor boost on top of the Qdrant score', async () => {
            getBackendMock.mockResolvedValue({ hybridQueryWithRerank: async () => hits(formula(1, { score: 0.4, keywords: ['Sunblade'] })) });
            const { events } = await retrieve({ keywordQuery: 'where is the sunblade?', settings: { ...qdrant, eventbase_anchor_boost: 0.3 } });
            expect(events[0]._finalScore).toBeCloseTo(0.7);
        });

        it('falls back to the normal query when the backend is unavailable or cannot rerank', async () => {
            queryCollectionMock.mockResolvedValue(hits(makeEvent(1)));
            getBackendMock.mockRejectedValue(new Error('down'));
            expect(ids(await retrieve({ settings: qdrant }))).toEqual(['evt_1']);
            getBackendMock.mockReset();
            getBackendMock.mockResolvedValue({});
            expect(ids(await retrieve({ settings: qdrant }))).toEqual(['evt_1']);
        });

        it('has no score escape from duplicate removal, a formula score is not a similarity', async () => {
            const twin = i => formula(i, { event_type: 't', characters: ['A'], text: 'the very same words', score: 0.95 });
            getBackendMock.mockResolvedValue({ hybridQueryWithRerank: async () => hits(twin(1), twin(2)) });
            expect(ids(await retrieve({ settings: qdrant }))).toEqual(['evt_1']);
        });
    });

    // -----------------------------------------------------------------------
    // Ranking and limits
    // -----------------------------------------------------------------------
    describe('ranking', () => {
        const only = (events, settings = {}, extra = {}) => retrieve({
            liveCollectionIds: [], additionalCandidates: events, settings: { ...baseSettings, ...settings }, ...extra,
        });

        it('weighs similarity, importance, persistence and recency', async () => {
            const { events } = await only([makeEvent(1, {
                score: 0.01, vectorScore: 0.8, importance: 7, should_persist: true, source_window_end: 160, keywords: [],
            })]);
            // age 40 = one half-life; vectorScore wins over the fused score
            expect(events[0]._finalScore).toBeCloseTo(0.55 * 0.8 + 0.20 * 0.7 + 0.15 + 0.10 * 0.5);
        });

        it('shares the cosine weight out when the backend returns no scores', async () => {
            checkPluginAvailableMock.mockResolvedValue(false);
            const { debug } = await only([]);
            expect(debug.weights.cosine).toBe(0);
            expect(debug.weights.importance).toBeCloseTo(0.20 / 0.45);
        });

        it('falls back to the default weights when all are zero', async () => {
            const { debug } = await only([], {
                eventbase_rerank_w_cosine: 0, eventbase_rerank_w_importance: 0, eventbase_rerank_w_persist: 0, eventbase_rerank_w_recency: 0,
            });
            expect(debug.weights.cosine).toBe(0.55);
        });

        it('keeps events exactly at the minimum importance and events without one', async () => {
            const events = [makeEvent(1, { importance: 5 }), makeEvent(2, { importance: 4 }), makeEvent(3, { importance: undefined })];
            expect(ids(await only(events, { eventbase_retrieval_min_importance: 5 })).sort()).toEqual(['evt_1', 'evt_3']);
        });

        it('returns the best top-K events, best first', async () => {
            const events = [1, 2, 3, 4].map(i => makeEvent(i, { score: i / 10, source_window_end: 10 }));
            expect(ids(await only(events, { eventbase_retrieval_top_k: 2 }))).toEqual(['evt_4', 'evt_3']);
        });

        it('drops events the model already sees, unless the lock is cross-chat', async () => {
            const events = [makeEvent(1, { source_window_end: 193 }), makeEvent(2, { source_window_end: 194 })];
            const depth = { deduplication_depth: 6 };
            expect(ids(await only(events, depth))).toEqual(['evt_1']);
            expect(ids(await only(events, depth, { skipContextDedup: true })).sort()).toEqual(['evt_1', 'evt_2']);
        });
    });

    describe('duplicate window', () => {
        const twin = (i, end, o) => makeEvent(i, {
            event_type: 't', characters: ['A'], text: 'the very same words', score: 0.5 - i / 100, source_window_end: end, ...o,
        });
        const kept = async (events, gap) => ids(await retrieve({
            liveCollectionIds: [], additionalCandidates: events,
            settings: { ...baseSettings, eventbase_dedup_window_gap: gap },
        })).length;

        it('compares events closer than the gap (default 10)', async () => {
            expect(await kept([twin(1, 50), twin(2, 41)])).toBe(1);
            expect(await kept([twin(1, 50), twin(2, 40)])).toBe(2);
            expect(await kept([twin(1, 50), twin(2, 50)], 0)).toBe(2);
            expect(await kept([twin(1, 50), twin(2, 50)], 1)).toBe(1);
        });

        it('treats unknown positions as close', async () => {
            expect(await kept([twin(1, undefined), twin(2, 50)], 0)).toBe(1);
        });

        it('keeps a retelling that is itself a strong match for the query', async () => {
            expect(await kept([twin(1, 50, { score: 0.9 }), twin(2, 50, { score: 0.75 })])).toBe(2);
        });

        it('gives no such exception when Qdrant scored the kept event', async () => {
            const qdrantScored = twin(1, 50, { score: 1.2, _rerankApplied: true });
            expect(await kept([qdrantScored, twin(2, 50, { score: 0.9 })])).toBe(1);
        });

        it('needs mostly the same characters', async () => {
            expect(await kept([twin(1, 50, { characters: ['A', 'B'] }), twin(2, 50, { characters: ['a', 'C'] })])).toBe(2);
        });
    });

    // The backend applies the floor per query, on the real similarity.
    describe('relevance floor in the backend', () => {
        const floor = { ...baseSettings, eventbase_min_similarity: 0.6 };

        it('goes along with every query, unless it is off', async () => {
            queryCollectionMock.mockResolvedValue(hits());
            await retrieve({ settings: floor });
            expect(queryCollectionMock.mock.calls.map(c => c[4])).toEqual([{ minSimilarity: 0.6 }, { minSimilarity: 0.6 }]);
            queryCollectionMock.mockClear();
            await retrieve({ settings: { ...floor, eventbase_min_similarity: 0 } });
            expect(queryCollectionMock.mock.calls.map(c => c[4])).toEqual([{}, {}]);
        });

        it('keeps what the host returns when the backend reports no scores', async () => {
            checkPluginAvailableMock.mockResolvedValue(false);
            // What queryCollection returns on Standard without the plugin: similarity 0 for all.
            queryCollectionMock.mockResolvedValue(hits(makeEvent(1, { score: 0.5, vectorScore: 0 })));
            expect(ids(await retrieve({ settings: floor }))).toEqual(['evt_1']);
        });

        it('keeps an event that only one of the two queries is similar enough to', async () => {
            const similarity = { 'last message': 0.56, 'wide context': 0.70 };
            queryCollectionMock.mockImplementation(async (_, text, _topK, _settings, { minSimilarity }) =>
                similarity[text] < minSimilarity ? hits() : hits(makeEvent(1, { score: 0.4, vectorScore: similarity[text] })));
            expect(ids(await retrieve({ settings: floor }))).toEqual(['evt_1']);
        });

        it('follows the embedding model when no value is set', async () => {
            queryCollectionMock.mockResolvedValue(hits());
            const auto = { ...baseSettings, eventbase_min_similarity: null };
            await retrieve({ settings: { ...auto, source: 'transformers' } });
            expect(queryCollectionMock.mock.calls[0][4]).toEqual({});
            queryCollectionMock.mockClear();
            await retrieve({ settings: { ...auto, source: 'openrouter', openrouter_model: 'google/gemini-embedding-2' } });
            expect(queryCollectionMock.mock.calls[0][4]).toEqual({ minSimilarity: 0.6 });
        });
    });

    describe('shared query embedding', () => {
        const queryVector = [0.1, 0.2];

        it('is used for the context query only, the last message has its own embedding', async () => {
            queryCollectionMock.mockResolvedValue(hits());
            await retrieve({ queryVector });
            expect(queryCollectionMock.mock.calls.map(c => [c[1], c[4]])).toEqual([
                ['last message', {}], ['wide context', { queryVector }],
            ]);
        });

        it('reaches Qdrant native rerank', async () => {
            const hybridQueryWithRerank = vi.fn(async () => hits());
            getBackendMock.mockResolvedValue({ hybridQueryWithRerank });
            await retrieve({ queryVector, settings: { ...baseSettings, vector_backend: 'qdrant', eventbase_native_rerank: true } });
            expect(hybridQueryWithRerank.mock.calls.map(c => [c[1], c[5]])).toEqual([
                ['last message', {}], ['wide context', { queryVector }],
            ]);
        });
    });
});
