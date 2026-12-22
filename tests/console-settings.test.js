import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../extensions.js', () => ({ extension_settings: { vectfox: {} } }));
vi.mock('../../../../../script.js', () => ({ saveSettingsDebounced: vi.fn(), saveSettings: vi.fn() }));

import { buildPresetPatch, PRESET_DEFINITIONS } from '../core/presets.js';
import { getBaseline, isChanged } from '../ui/console/settings/baseline.js';
import { GROUPS } from '../ui/console/settings/groups.js';

const rows = GROUPS.flatMap(group => group.sections.flatMap(section => section.rows));
const list = JSON.parse(readFileSync(new URL('../smoke/settings-fields.json', import.meta.url)));

describe('the settings groups', () => {
    it('list every row once', () => {
        const ids = rows.map(row => row.id);
        expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    });

    it('name the setting that each control saves, so "Changed" looks at the right one', () => {
        const keyless = ['VectFox_autosync_enabled', 'VectFox_enabled_world_info']; // Different in each chat.
        for (const row of rows.filter(({ id }) => id in list.fields && !keyless.includes(id))) {
            expect(row.key, row.id).toBe(list.fields[row.id].saves);
        }
    });

    it('ask for a key when any feature uses its provider', () => {
        const shown = (id, settings) => rows.find(row => row.id === id).when(settings);
        const local = { source: 'transformers', summarize_provider: 'vllm', reformat_provider: '' };
        expect(shown('VectFox_openrouter_apikey', local)).toBe(false);
        expect(shown('VectFox_vllm_api_key', local)).toBe(true);
        expect(shown('VectFox_openrouter_apikey', { ...local, reformat_provider: 'openrouter' })).toBe(true);
        expect(shown('VectFox_openrouter_apikey', { ...local, agentic_retrieval_provider: 'openrouter' })).toBeFalsy();
        expect(shown('VectFox_openrouter_apikey', { ...local, agentic_retrieval_provider: 'openrouter', agentic_retrieval_enabled: true })).toBe(true);
    });
});

describe('changed settings', () => {
    const defaults = { query: 3, top_k: 10, eventbase_min_similarity: null, reformat_model: '', debug_domain: { agent: false } };
    const changed = settings => Object.keys(settings).filter(key => isChanged(key, settings, getBaseline(settings, defaults)));

    it('are those that differ from the defaults', () => {
        expect(changed({ ...defaults })).toEqual([]);
        expect(changed({ ...defaults, query: 4 })).toEqual(['query']);
    });

    it('are not those that a picked preset set', () => {
        for (const id of Object.keys(PRESET_DEFINITIONS)) {
            const settings = { ...defaults, source: 'transformers' };
            Object.assign(settings, buildPresetPatch(id, settings), { ui_preset: id });
            expect(changed(settings).filter(key => !['ui_preset', 'source'].includes(key)), id).toEqual([]);
        }
    });

    it('are not those of a preset picked before VectFox remembered which one', () => {
        const settings = { ...defaults, source: 'transformers' };
        Object.assign(settings, buildPresetPatch('deep_recall', settings));
        expect(changed(settings).filter(key => key !== 'source')).toEqual([]);
    });

    it('treat an empty field and a missing one as the same', () => {
        expect(isChanged('reformat_model', {}, defaults)).toBe(false);
    });

    it('look inside debug_domain', () => {
        const settings = { ...defaults, debug_domain: { agent: true } };
        expect(isChanged('debug_domain.agent', settings, getBaseline(settings, defaults))).toBe(true);
    });
});
