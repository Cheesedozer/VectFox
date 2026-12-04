/**
 * Unit tests for ui/chunk-visualizer.js helpers (formatConditionRule — DB-11).
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../../extensions.js', () => ({ extension_settings: { vectfox: {} }, getContext: () => ({}) }));
vi.mock('../../../../../script.js', () => ({ getRequestHeaders: () => ({}), saveSettingsDebounced: vi.fn() }));
vi.mock('../../../../utils.js', () => ({ getStringHash: (s) => s.length }));
vi.mock('../core/collection-metadata.js', () => ({
    getChunkMetadata: vi.fn(),
    saveChunkMetadata: vi.fn(),
    deleteChunkMetadata: vi.fn(),
}));
vi.mock('../core/core-vector-api.js', () => ({
    deleteVectorItems: vi.fn(),
    insertVectorItems: vi.fn(),
    updateChunkText: vi.fn(),
    updateChunkMetadata: vi.fn(),
}));
vi.mock('../ui/popup-dialogs.js', () => ({
    confirmDialog: vi.fn(async () => true),
    promptDialog: vi.fn(async () => null),
}));

import { formatConditionRule } from '../ui/chunk-visualizer.js';

describe('formatConditionRule (DB-11)', () => {
    it('formats modern pattern rule with patterns[] and negate flag', () => {
        expect(
            formatConditionRule({
                type: 'pattern',
                negate: true,
                settings: { patterns: ['dragon', '/fire/i'], scanDepth: 3 },
            }),
        ).toBe('NOT Pattern: "dragon, /fire/i"');
    });

    it('still supports legacy negated and settings.value format', () => {
        expect(
            formatConditionRule({
                type: 'pattern',
                negated: true,
                settings: { value: 'sword' },
            }),
        ).toBe('NOT Pattern: "sword"');
    });

    it('formats speaker and emotion rules from settings.values[]', () => {
        expect(
            formatConditionRule({ type: 'speaker', negate: false, settings: { values: ['Alice', 'Bob'] } }),
        ).toBe('Speaker: Alice, Bob');
        expect(
            formatConditionRule({ type: 'emotion', negate: false, settings: { values: ['anger', 'fear'] } }),
        ).toBe('Emotion: anger, fear');
    });

    it('formats messageCount from operator + count', () => {
        expect(
            formatConditionRule({ type: 'messageCount', negate: false, settings: { operator: '>=', count: 25 } }),
        ).toBe('Message Count >= 25');
    });

    it('formats isGroupChat, timeOfDay, and randomChance cleanly', () => {
        expect(
            formatConditionRule({ type: 'isGroupChat', negate: false, settings: { expected: false } }),
        ).toBe('Solo Chat Only');
        expect(
            formatConditionRule({ type: 'timeOfDay', negate: false, settings: { startTime: '09:00', endTime: '17:00' } }),
        ).toBe('Time of Day: 09:00–17:00');
        expect(
            formatConditionRule({ type: 'randomChance', negate: false, settings: { probability: 35 } }),
        ).toBe('Random Chance: 35%');
    });
});
