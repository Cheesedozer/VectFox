/** The rule editor and the keyword text of the entry editor: what older versions saved must mean the same. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../../world-info.js', () => ({ loadWorldInfo: vi.fn(), world_names: [] }));
vi.mock('../../../../extensions.js', () => ({ extension_settings: { vectfox: {} }, getContext: () => ({}) }));
vi.mock('../../../../../script.js', () => ({ getRequestHeaders: () => ({}), saveSettingsDebounced: vi.fn() }));
vi.mock('../../../../utils.js', () => ({ getStringHash: text => text.length }));
vi.mock('../core/collection-metadata.js', () => ({ getChunkMetadata: vi.fn(), saveChunkMetadata: vi.fn(), deleteChunkMetadata: vi.fn() }));
vi.mock('../core/core-vector-api.js', () => ({ deleteVectorItems: vi.fn(), insertVectorItems: vi.fn(), updateChunkText: vi.fn(), updateChunkMetadata: vi.fn() }));
vi.mock('../ui/popup-dialogs.js', () => ({ confirmDialog: vi.fn() }));
vi.mock('../ui/console/shell.js', () => ({ openWindow: vi.fn(), closeWindow: vi.fn() }));

const { copyConditions, readRule } = await import('../ui/console/rules.js');
const { parsePlaintextKeywords } = await import('../ui/chunk-visualizer.js');
const { evaluateConditionRule } = await import('../core/conditional-activation.js');

describe('readRule', () => {
    it('reads the names that the old entry editor used', () => {
        expect(readRule({ type: 'messageCount', settings: { operator: '>=', count: 25 } }).settings).toEqual({ operator: 'gte', count: 25 });
        expect(readRule({ type: 'isGroupChat', settings: { expected: false } }).settings.isGroup).toBe(false);
        expect(readRule({ type: 'pattern', settings: { patterns: ['gate'], scanDepth: 3, searchIn: 'any' } }).settings)
            .toEqual({ patterns: ['gate'], matchMode: 'any', scanDepth: 3, searchIn: 'all', caseSensitive: false });
    });

    it('reads rules with a single value', () => {
        expect(readRule({ type: 'speaker', value: 'Maren' }).settings.values).toEqual(['Maren']);
        expect(readRule({ type: 'pattern', settings: { value: 'gate' } }).settings.patterns).toEqual(['gate']);
        expect(readRule({ type: 'randomChance', value: '20' }).settings.probability).toBe(20);
    });

    it('keeps what it does not know', () => {
        const rule = { type: 'recency', negate: true, settings: { messagesAgo: 5 } };
        expect(readRule(rule)).toBe(rule);
        expect(readRule({ type: 'constructor' })).toEqual({ type: 'constructor' });
        expect(readRule({ type: 'messageCount', settings: { operator: 'between', count: 2, upperBound: 9 } }).settings).toEqual({ operator: 'between', count: 2, upperBound: 9 });
    });

    // What the editor shows for a setting that was never saved has to be what is used.
    it.each([
        ['pattern', { patterns: ['gate'] }], ['speaker', { values: ['Maren'] }], ['characterPresent', { values: ['Maren'] }], ['messageCount', { count: 3 }], ['messageCount', {}],
        ['isGroupChat', {}], ['swipeCount', { count: 1 }], ['timeOfDay', {}], ['emotion', { values: ['joy'] }], ['lorebookActive', { values: ['Harbour:3'] }],
    ])('does not change what %s with %j does', (type, settings) => {
        for (const messageCount of [2, 3, 4]) {
            const context = {
                messageCount, isGroupChat: messageCount === 2, swipeCount: messageCount - 2, recentMessages: ['The Gate is open', 'I am happy'], messageRoles: ['user', 'assistant'],
                lastSpeaker: 'Maren', messageSpeakers: ['Maren'], currentCharacter: 'Maren', activeLorebookEntries: [{ world: 'Harbour', uid: messageCount }],
            };
            const rule = { type, negate: false, settings };
            expect(evaluateConditionRule(readRule(rule), context)).toBe(evaluateConditionRule(rule, context));
        }
    });
});

it('copyConditions gives a copy, so that Cancel can undo', () => {
    const stored = { enabled: true, logic: 'OR', rules: [{ type: 'pattern', settings: { patterns: ['gate'] } }] };
    copyConditions(stored).rules[0].settings.patterns.push('key');
    expect(stored.rules[0].settings.patterns).toEqual(['gate']);
    expect(copyConditions(undefined)).toEqual({ enabled: false, logic: 'AND', rules: [] });
});

it('parsePlaintextKeywords reads weights', () => {
    expect(parsePlaintextKeywords('gate:2x, old harbour:1x, key, ')).toEqual([{ text: 'gate', weight: 2 }, { text: 'old harbour', weight: 1 }, { text: 'key', weight: 1.5 }]);
});
