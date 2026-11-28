/**
 * Tests for Step 1.2 activation & trigger scan-direction fixes:
 * - checkTriggers (core/collection-metadata.js) scans newest messages (slice(-scanDepth))
 * - evaluatePatternCondition & buildSearchContext (core/conditional-activation.js)
 *   scan newest messages and populate messageRoles for user/assistant role filters.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockSettings = vi.hoisted(() => ({ vectfox: {} }));

vi.mock('../../../../extensions.js', () => ({
    extension_settings: mockSettings,
}));

vi.mock('../../../../../script.js', () => ({
    saveSettingsDebounced: vi.fn(),
}));

import { shouldCollectionActivate, setCollectionMeta } from '../core/collection-metadata.js';
import { buildSearchContext, evaluateConditions } from '../core/conditional-activation.js';

describe('Step 1.2: newest-message scan direction & messageRoles', () => {
    beforeEach(() => {
        mockSettings.vectfox = {};
    });

    const chat = [
        { mes: 'Oldest message about ancient dragons', is_user: true, name: 'Alice' },
        { mes: 'Middle filler 1', is_user: false, name: 'Bob' },
        { mes: 'Middle filler 2', is_user: true, name: 'Alice' },
        { mes: 'Newest user message mentioning starship', is_user: true, name: 'Alice' },
        { mes: 'Newest assistant reply mentioning nebula', is_user: false, name: 'Bob' },
    ];

    it('buildSearchContext populates messageRoles aligned with recentMessages (oldest-first)', () => {
        const ctx = buildSearchContext(chat, 3);
        expect(ctx.recentMessages).toEqual([
            'Middle filler 2',
            'Newest user message mentioning starship',
            'Newest assistant reply mentioning nebula',
        ]);
        expect(ctx.messageRoles).toEqual(['user', 'user', 'assistant']);
    });

    it('evaluateConditions pattern rule scans the NEWEST scanDepth messages and honors searchIn role', () => {
        const ctx = buildSearchContext(chat, 10);

        // Oldest message has "dragons", newest 2 do NOT -> scanDepth=2 must return false
        const oldPattern = {
            conditions: {
                enabled: true,
                logic: 'AND',
                rules: [{ type: 'pattern', settings: { patterns: ['dragons'], scanDepth: 2, searchIn: 'all' } }],
            },
        };
        expect(evaluateConditions(oldPattern, ctx)).toBe(false);

        // Newest 2 messages have "starship" (user) and "nebula" (assistant)
        const newestUserPattern = {
            conditions: {
                enabled: true,
                logic: 'AND',
                rules: [{ type: 'pattern', settings: { patterns: ['starship'], scanDepth: 2, searchIn: 'user' } }],
            },
        };
        expect(evaluateConditions(newestUserPattern, ctx)).toBe(true);

        // Searching assistant-only for a user-only word must fail
        const wrongRolePattern = {
            conditions: {
                enabled: true,
                logic: 'AND',
                rules: [{ type: 'pattern', settings: { patterns: ['starship'], scanDepth: 2, searchIn: 'assistant' } }],
            },
        };
        expect(evaluateConditions(wrongRolePattern, ctx)).toBe(false);

        // Searching assistant-only for assistant's newest message must pass
        const rightRolePattern = {
            conditions: {
                enabled: true,
                logic: 'AND',
                rules: [{ type: 'pattern', settings: { patterns: ['nebula'], scanDepth: 2, searchIn: 'assistant' } }],
            },
        };
        expect(evaluateConditions(rightRolePattern, ctx)).toBe(true);
    });

    it('collection trigger check scans the NEWEST scanDepth messages instead of the oldest', async () => {
        const ctx = buildSearchContext(chat, 10);

        setCollectionMeta('col_old_trigger', {
            triggers: ['dragons'],
            triggerScanDepth: 2,
        });
        setCollectionMeta('col_new_trigger', {
            triggers: ['nebula'],
            triggerScanDepth: 2,
        });

        expect(await shouldCollectionActivate('col_old_trigger', ctx)).toBe(false);
        expect(await shouldCollectionActivate('col_new_trigger', ctx)).toBe(true);
    });
});
