/**
 * ============================================================================
 * SETTINGS PERSISTENCE ARCHITECTURE TESTS
 * ============================================================================
 * Verifies:
 *   1. core/settings-store.js always reads/writes live extension_settings.vectfox
 *      (surviving object replacement without detached stale clones).
 *   2. Immediate commits flush via saveSettings() while live typing uses
 *      saveSettingsDebounced(), with automatic flush on pagehide / visibilitychange.
 *   3. patchSettings/mutateSettings never clobber unrelated keys (collections/locks).
 *   4. detectMemoryAmount returns 'custom' when top_k is customized (e.g. 20).
 *   5. UI/architecture guards: no stale Object.assign(extension_settings.vectfox, settings)
 *      in UI event handlers or tokenizer-lock, and no dead DOM IDs in sync/diagnostics.
 * ============================================================================
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, beforeEach, vi } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const mockState = vi.hoisted(() => ({
    extension_settings: { vectfox: {} },
    saveSettings: vi.fn(async () => {}),
    saveSettingsDebounced: vi.fn(),
    eventHandlers: new Map(),
}));

vi.mock('../../../../extensions.js', () => ({
    extension_settings: mockState.extension_settings,
}));

vi.mock('../../../../../script.js', () => ({
    saveSettings: mockState.saveSettings,
    saveSettingsDebounced: mockState.saveSettingsDebounced,
    event_types: { SETTINGS_UPDATED: 'settings_updated' },
    eventSource: {
        on: vi.fn((event, handler) => {
            if (!mockState.eventHandlers.has(event)) {
                mockState.eventHandlers.set(event, []);
            }
            mockState.eventHandlers.get(event).push(handler);
        }),
    },
}));

import {
    getSettings,
    setSetting,
    patchSettings,
    mutateSettings,
    flushSettings,
    hasPendingSettingsSave,
    installSettingsUnloadFlush,
    _resetSettingsStoreForTest,
} from '../core/settings-store.js';
import {
    applyMemoryAmount,
    detectMemoryAmount,
} from '../core/presets.js';

describe('core/settings-store', () => {
    beforeEach(() => {
        mockState.extension_settings.vectfox = {
            top_k: 6,
            collections: { 'qdrant:vf_doc_1': { enabled: true, scope: 'character', characterLocks: ['hero.png'] } },
            vectfox_collection_registry: ['qdrant:vf_doc_1'],
        };
        mockState.saveSettings.mockReset().mockResolvedValue(undefined);
        mockState.saveSettingsDebounced.mockReset();
        mockState.eventHandlers.clear();
        _resetSettingsStoreForTest();
    });

    it('always resolves the live extension_settings.vectfox object even if the host replaces it', () => {
        const initial = getSettings();
        expect(initial.top_k).toBe(6);

        // Simulate host replacing extension_settings.vectfox (e.g. loadExtensionSettings)
        const replacement = { top_k: 12, collections: { 'qdrant:vf_doc_2': { enabled: true } } };
        mockState.extension_settings.vectfox = replacement;

        expect(getSettings()).toBe(replacement);
        setSetting('top_k', 20, { immediate: true });
        expect(replacement.top_k).toBe(20);
        // Old detached object was NOT mutated and its stale collections were NOT copied over
        expect(initial.top_k).toBe(6);
        expect(replacement.collections).toEqual({ 'qdrant:vf_doc_2': { enabled: true } });
    });

    it('uses saveSettingsDebounced for non-immediate updates and tracks pending state', () => {
        expect(hasPendingSettingsSave()).toBe(false);
        setSetting('top_k', 20, { immediate: false });
        expect(mockState.extension_settings.vectfox.top_k).toBe(20);
        expect(mockState.saveSettingsDebounced).toHaveBeenCalledTimes(1);
        expect(mockState.saveSettings).not.toHaveBeenCalled();
        expect(hasPendingSettingsSave()).toBe(true);
    });

    it('flushes immediately via saveSettings() when immediate: true', async () => {
        setSetting('top_k', 20, { immediate: true });
        expect(mockState.extension_settings.vectfox.top_k).toBe(20);
        expect(mockState.saveSettings).toHaveBeenCalledTimes(1);
        expect(hasPendingSettingsSave()).toBe(false);
    });

    it('patchSettings preserves unrelated keys such as collections and registry', () => {
        patchSettings({ top_k: 20, max_injected_chunks: 25 }, { immediate: true });
        expect(mockState.extension_settings.vectfox.top_k).toBe(20);
        expect(mockState.extension_settings.vectfox.max_injected_chunks).toBe(25);
        expect(mockState.extension_settings.vectfox.collections['qdrant:vf_doc_1'].characterLocks).toEqual(['hero.png']);
        expect(mockState.extension_settings.vectfox.vectfox_collection_registry).toEqual(['qdrant:vf_doc_1']);
    });

    it('mutateSettings updates nested objects on live settings and persists', () => {
        mutateSettings((live) => {
            live.debug_domain = { ...(live.debug_domain || {}), qdrant: true };
        }, { immediate: true });
        expect(mockState.extension_settings.vectfox.debug_domain.qdrant).toBe(true);
        expect(mockState.saveSettings).toHaveBeenCalledTimes(1);
    });

    it('falls back to saveSettingsDebounced if immediate saveSettings() rejects', async () => {
        mockState.saveSettings.mockRejectedValueOnce(new Error('network blip'));
        await flushSettings();
        expect(mockState.saveSettings).toHaveBeenCalledTimes(1);
        expect(mockState.saveSettingsDebounced).toHaveBeenCalledTimes(1);
        expect(hasPendingSettingsSave()).toBe(true);
    });

    it('clears pending flag when SETTINGS_UPDATED fires', () => {
        installSettingsUnloadFlush();
        setSetting('top_k', 20, { immediate: false });
        expect(hasPendingSettingsSave()).toBe(true);

        const handlers = mockState.eventHandlers.get('settings_updated') || [];
        expect(handlers.length).toBeGreaterThan(0);
        handlers.forEach((fn) => fn());
        expect(hasPendingSettingsSave()).toBe(false);
    });
});

describe('core/presets detectMemoryAmount with custom top_k', () => {
    it('returns custom when top_k is customized to 20 instead of falsely highlighting balanced', () => {
        const settings = {};
        applyMemoryAmount('balanced', settings);
        expect(detectMemoryAmount(settings)).toBe('balanced');

        settings.top_k = 20;
        expect(detectMemoryAmount(settings)).toBe('custom');
    });

    it('still accurately detects low, balanced, and high tiers', () => {
        for (const tier of ['low', 'balanced', 'high']) {
            const s = {};
            applyMemoryAmount(tier, s);
            expect(detectMemoryAmount(s)).toBe(tier);
        }
    });
});

describe('UI settings architecture & DOM ID contract guards', () => {
    it('bindSettingsEvents has zero Object.assign(extension_settings.vectfox, settings) calls', () => {
        const src = fs.readFileSync(path.join(ROOT, 'ui/ui-manager.js'), 'utf-8');
        const bindStart = src.indexOf('function bindSettingsEvents(');
        const bindEnd = src.indexOf('// Store current diagnostic results');
        const bindSrc = src.slice(bindStart, bindEnd);
        expect(bindSrc).not.toMatch(/Object\.assign\(\s*extension_settings\.vectfox/);
    });

    it('core/tokenizer-lock.js does not overwrite all settings with Object.assign', () => {
        const src = fs.readFileSync(path.join(ROOT, 'core/tokenizer-lock.js'), 'utf-8');
        expect(src).not.toMatch(/Object\.assign\(\s*extension_settings\.vectfox/);
    });

    it('ui/ui-manager.js has no dead DOM IDs in _syncAdvancedControlsFromSettings or handleDiagnosticFix', () => {
        const src = fs.readFileSync(path.join(ROOT, 'ui/ui-manager.js'), 'utf-8');
        expect(src).not.toContain('#VectFox_dedup_depth');
        expect(src).not.toMatch(/#VectFox_query['"`]/);
        expect(src).not.toContain('#VectFox_agentic_enabled');
        expect(src).toContain('#VectFox_deduplication_depth');
        expect(src).toContain('#VectFox_query_depth');
        expect(src).toContain('#VectFox_agentic_retrieval_enabled');
    });

    it('#VectFox_topk binds via _bindNumberField (input + change commit flush)', () => {
        const src = fs.readFileSync(path.join(ROOT, 'ui/ui-manager.js'), 'utf-8');
        expect(src).toMatch(/_bindNumberField\('#VectFox_topk',\s*'top_k'/);
    });
});
