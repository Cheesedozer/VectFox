/**
 * Unit tests for collection card status classification and embedding model
 * mismatch detection in ui/db-collection-settings.js (DB-06).
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../../extensions.js', () => ({ extension_settings: { vectfox: {} }, getContext: () => ({}) }));
vi.mock('../../../../../script.js', () => ({
    getCurrentChatId: () => null,
    eventSource: { on: vi.fn() },
    event_types: { CHAT_CHANGED: 'chat_changed' },
    saveSettingsDebounced: vi.fn(),
}));
// The window itself.
vi.mock('../ui/console/shell.js', () => ({ openWindow: vi.fn(), closeWindow: vi.fn(), isWindowOpen: () => false }));
vi.mock('../ui/console/rules.js', () => ({ copyConditions: vi.fn(), ruleEditor: vi.fn() }));
vi.mock('../../../../secrets.js', () => ({ secret_state: {}, SECRET_KEYS: {} }));
vi.mock('../../../../textgen-settings.js', () => ({ textgenerationwebui_settings: {} }));
vi.mock('../ui/popup-dialogs.js', () => ({ confirmDialog: vi.fn(async () => true) }));

import {
    detectCollectionModelMismatch,
    getCollectionCardStatus,
} from '../ui/db-collection-settings.js';

describe('detectCollectionModelMismatch', () => {
    it('detects provider mismatch (e.g. transformers vs openrouter)', () => {
        const res = detectCollectionModelMismatch(
            { source: 'transformers', model: 'cohesion-v2' },
            { source: 'openrouter', openrouter_model: 'google/gemini-embedding-2' },
        );
        expect(res).not.toBeNull();
        expect(res.stored).toContain('transformers');
        expect(res.current).toContain('openrouter');
    });

    it('detects model mismatch under the same provider', () => {
        const res = detectCollectionModelMismatch(
            { source: 'openrouter', model: 'qwen/qwen3-embedding-8b' },
            { source: 'openrouter', openrouter_model: 'google/gemini-embedding-2' },
        );
        expect(res).not.toBeNull();
        expect(res.stored).toBe('qwen/qwen3-embedding-8b');
        expect(res.current).toBe('google/gemini-embedding-2');
    });

    it('returns null when provider and model match (including short vs prefixed model names)', () => {
        expect(
            detectCollectionModelMismatch(
                { source: 'openrouter', model: 'gemini-embedding-2' },
                { source: 'openrouter', openrouter_model: 'google/gemini-embedding-2' },
            ),
        ).toBeNull();
    });

    it('does not false-alarm when collection source is unknown or model is unset', () => {
        expect(
            detectCollectionModelMismatch(
                { source: 'unknown', model: '' },
                { source: 'openrouter', openrouter_model: 'google/gemini-embedding-2' },
            ),
        ).toBeNull();
        expect(
            detectCollectionModelMismatch(
                { source: 'openrouter', model: '' },
                { source: 'openrouter', openrouter_model: 'google/gemini-embedding-2' },
            ),
        ).toBeNull();
    });
});

describe('getCollectionCardStatus', () => {
    it('marks enabled + non-empty + locked collection as Active here', () => {
        const st = getCollectionCardStatus(
            { enabled: true, chunkCount: 42, source: 'openrouter', model: 'google/gemini-embedding-2' },
            { source: 'openrouter', openrouter_model: 'google/gemini-embedding-2' },
            { isActive: true },
        );
        expect(st.statusKind).toBe('active');
        expect(st.statusLabel).toBe('Active here');
        expect(st.warnings).toHaveLength(0);
    });

    it('marks 0-chunk collection as Empty warning instead of green Active (DB-06)', () => {
        const st = getCollectionCardStatus(
            { enabled: true, chunkCount: 0, source: 'transformers', model: '' },
            { source: 'transformers' },
            { isActive: false },
        );
        expect(st.statusKind).toBe('ready');
        expect(st.warnings.some((w) => w.code === 'empty')).toBe(true);
    });

    it('surfaces trigger count when collection activates via triggers', () => {
        const st = getCollectionCardStatus(
            { enabled: true, chunkCount: 15, source: 'openrouter', model: '' },
            { source: 'openrouter' },
            { isActive: false, activationSummary: { triggerCount: 3, conditionsEnabled: false, conditionCount: 0 } },
        );
        expect(st.statusKind).toBe('triggered');
        expect(st.statusLabel).toBe('Triggers (3)');
    });

    it('marks globally disabled collection as Paused', () => {
        const st = getCollectionCardStatus(
            { enabled: false, chunkCount: 20 },
            { source: 'openrouter' },
            { isActive: true },
        );
        expect(st.statusKind).toBe('paused');
        expect(st.statusLabel).toBe('Paused');
    });
});
