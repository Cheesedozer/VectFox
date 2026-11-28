/**
 * EventBase "Inject Last N Turn Summary" Tests
 *
 * Covers:
 * - disabled toggle clears LAST_N_PROMPT_TAG
 * - 0 events clears prompt
 * - < N events injects actual count with no padding
 * - > N events selects newest N by source_window_end and renders chronologically oldest -> newest
 * - non-EventBase chunks (eventbase !== true) are ignored
 * - stale chat guard (isStale() === true) suppresses prompt write
 * - backend read error fails safely and clears prompt
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const setExtensionPromptMock = vi.fn();
vi.mock('../../../../../script.js', () => ({
    setExtensionPrompt: (...args) => setExtensionPromptMock(...args),
}));

const getSavedHashesMock = vi.fn();
vi.mock('../core/core-vector-api.js', () => ({
    getSavedHashes: (...args) => getSavedHashesMock(...args),
}));

const getChatUUIDMock = vi.fn(() => 'chat-uuid-1');
const getRegistryBackendMock = vi.fn(() => 'qdrant');
vi.mock('../core/collection-ids.js', () => ({
    getChatUUID: (...args) => getChatUUIDMock(...args),
    getRegistryBackend: (...args) => getRegistryBackendMock(...args),
}));

const findEventBaseCollectionIdsForChatMock = vi.fn();
vi.mock('../core/eventbase-store.js', () => ({
    findEventBaseCollectionIdsForChat: (...args) => findEventBaseCollectionIdsForChatMock(...args),
}));

vi.mock('../core/log.js', () => ({
    log: {
        verbose: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        lifecycle: vi.fn(),
        trace: vi.fn(),
    },
}));

import {
    LAST_N_PROMPT_TAG,
    formatLastNEvents,
    runLastNTurnInjection,
} from '../core/eventbase-last-n-injection.js';

function makeEventMeta(end, summary, { dateTime = '', eventbase = true } = {}) {
    return {
        hash: `h_${end}`,
        text: `[DIALOGUE] ${summary}`,
        eventbase,
        source_window_end: end,
        ...(dateTime ? { DateTime: dateTime } : {}),
    };
}

describe('eventbase-last-n-injection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        getChatUUIDMock.mockReturnValue('chat-uuid-1');
        getRegistryBackendMock.mockReturnValue('qdrant');
        findEventBaseCollectionIdsForChatMock.mockReturnValue([
            { collectionId: 'vf_event_chat-uuid-1', registryKey: 'qdrant:vf_event_chat-uuid-1' },
        ]);
    });

    it('clears LAST_N_PROMPT_TAG when disabled', async () => {
        const res = await runLastNTurnInjection({
            eventbase_inject_last_n_enabled: false,
            eventbase_inject_last_n_count: 5,
            position: 1,
            depth: 4,
        });
        expect(res).toEqual({ injected: 0 });
        expect(getSavedHashesMock).not.toHaveBeenCalled();
        expect(setExtensionPromptMock).toHaveBeenCalledWith(LAST_N_PROMPT_TAG, '', 1, 4, false);
    });

    it('clears prompt when chat has 0 events', async () => {
        getSavedHashesMock.mockResolvedValue({ hashes: [], metadata: [] });
        const res = await runLastNTurnInjection({
            eventbase_inject_last_n_enabled: true,
            eventbase_inject_last_n_count: 5,
        });
        expect(res).toEqual({ injected: 0 });
        expect(setExtensionPromptMock).toHaveBeenCalledWith(LAST_N_PROMPT_TAG, '', 1, 4, false);
    });

    it('injects actual count with no padding when fewer than N events exist', async () => {
        getSavedHashesMock.mockResolvedValue({
            hashes: ['h_2', 'h_4'],
            metadata: [
                makeEventMeta(2, 'Aria entered the tavern.'),
                makeEventMeta(4, 'Bram handed over the map.', { dateTime: 'Day 1 evening' }),
            ],
        });

        const res = await runLastNTurnInjection({
            eventbase_inject_last_n_enabled: true,
            eventbase_inject_last_n_count: 10,
            position: 1,
            depth: 3,
        });

        expect(res.injected).toBe(2);
        expect(res.text).toContain('last 2 turn(s)');
        expect(res.text).toContain('Turn 1 (Msg 2): Aria entered the tavern.');
        expect(res.text).toContain('Turn 2 (Msg 4 | Day 1 evening): Bram handed over the map.');
        expect(setExtensionPromptMock).toHaveBeenCalledWith(LAST_N_PROMPT_TAG, res.text, 1, 3, false);
    });

    it('selects newest N events by source_window_end and renders chronologically oldest -> newest', async () => {
        const metas = [
            makeEventMeta(6, 'Turn C'),
            makeEventMeta(2, 'Turn A'),
            makeEventMeta(10, 'Turn E'),
            makeEventMeta(4, 'Turn B'),
            makeEventMeta(8, 'Turn D'),
        ];
        getSavedHashesMock.mockResolvedValue({
            hashes: metas.map(m => m.hash),
            metadata: metas,
        });

        const res = await runLastNTurnInjection({
            eventbase_inject_last_n_enabled: true,
            eventbase_inject_last_n_count: 3,
        });

        expect(res.injected).toBe(3);
        const lines = res.text.split('\n');
        expect(lines[0]).toContain('last 3 turn(s)');
        expect(lines[1]).toContain('Msg 6): Turn C');
        expect(lines[2]).toContain('Msg 8): Turn D');
        expect(lines[3]).toContain('Msg 10): Turn E');
        expect(res.text).not.toContain('Turn A');
        expect(res.text).not.toContain('Turn B');
    });

    it('filters out non-EventBase chunks', async () => {
        getSavedHashesMock.mockResolvedValue({
            hashes: ['h_1', 'h_2'],
            metadata: [
                makeEventMeta(10, 'Random lore chunk', { eventbase: false }),
                makeEventMeta(4, 'Real EventBase turn', { eventbase: true }),
            ],
        });

        const res = await runLastNTurnInjection({
            eventbase_inject_last_n_enabled: true,
            eventbase_inject_last_n_count: 5,
        });

        expect(res.injected).toBe(1);
        expect(res.text).toContain('Real EventBase turn');
        expect(res.text).not.toContain('Random lore chunk');
    });

    it('suppresses prompt write when chat switched mid-flight (isStale)', async () => {
        getSavedHashesMock.mockResolvedValue({
            hashes: ['h_2'],
            metadata: [makeEventMeta(2, 'Old chat turn')],
        });

        const res = await runLastNTurnInjection(
            { eventbase_inject_last_n_enabled: true, eventbase_inject_last_n_count: 5 },
            { isStale: () => true },
        );

        expect(res.injected).toBe(1);
        expect(setExtensionPromptMock).not.toHaveBeenCalled();
    });

    it('clears prompt and returns error when backend read throws', async () => {
        getSavedHashesMock.mockRejectedValue(new Error('Qdrant timeout'));

        const res = await runLastNTurnInjection({
            eventbase_inject_last_n_enabled: true,
            eventbase_inject_last_n_count: 5,
        });

        expect(res.injected).toBe(0);
        expect(res.error).toContain('Qdrant timeout');
        expect(setExtensionPromptMock).toHaveBeenCalledWith(LAST_N_PROMPT_TAG, '', 1, 4, false);
    });

    it('formatLastNEvents returns empty string for empty input', () => {
        expect(formatLastNEvents([])).toBe('');
    });
});
