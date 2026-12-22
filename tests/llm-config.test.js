/**
 * Tests for core/llm-config.js — the check that the shared LLM settings are
 * filled in before EventBase extraction starts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// api-keys reads ST secret state; stub it so the presence check is driven by
// the test rather than by ST internals.
const keys = { openrouter: 'sk-or-masked-1234' };
vi.mock('../core/api-keys.js', () => ({
    getOpenRouterApiKey: () => keys.openrouter,
}));

import { validateLLMConfig } from '../core/llm-config.js';

function orSettings(overrides = {}) {
    return { summarize_provider: 'openrouter', summarize_model: 'anthropic/claude-3-haiku', ...overrides };
}
function vllmSettings(overrides = {}) {
    return {
        summarize_provider: 'vllm',
        summarize_model: 'local/qwen',
        summarize_vllm_url: 'http://localhost:8000',
        ...overrides,
    };
}

beforeEach(() => {
    keys.openrouter = 'sk-or-masked-1234';
});

// ---------------------------------------------------------------------------
// validateLLMConfig
// ---------------------------------------------------------------------------

describe('validateLLMConfig', () => {
    it('accepts a complete OpenRouter config', () => {
        expect(validateLLMConfig(orSettings())).toEqual({ ok: true });
    });

    it('accepts a complete vLLM config', () => {
        expect(validateLLMConfig(vllmSettings())).toEqual({ ok: true });
    });

    it('rejects a missing or whitespace-only model before checking credentials', () => {
        expect(validateLLMConfig(orSettings({ summarize_model: '' })))
            .toEqual({ ok: false, reason: 'Summarization / EventBase extraction model is not set.' });
        expect(validateLLMConfig(orSettings({ summarize_model: '   ' })).ok).toBe(false);
        expect(validateLLMConfig({}).reason).toContain('model is not set');
    });

    it('rejects OpenRouter with no API key', () => {
        keys.openrouter = '';
        expect(validateLLMConfig(orSettings()))
            .toEqual({ ok: false, reason: 'OpenRouter API key is not set.' });
    });

    it('rejects vLLM with no base URL', () => {
        expect(validateLLMConfig(vllmSettings({ summarize_vllm_url: '  ' })))
            .toEqual({ ok: false, reason: 'vLLM Base URL is not set.' });
    });

    it('does NOT check the vLLM API key, unlike the actual call path', () => {
        // Asymmetry: the EventBase extractor throws missing_api_key, but validateLLMConfig
        // reports ok:true for the same settings.
        expect(validateLLMConfig(vllmSettings())).toEqual({ ok: true });
    });

    it('rejects unknown providers by name', () => {
        expect(validateLLMConfig(orSettings({ summarize_provider: 'ollama' })))
            .toEqual({ ok: false, reason: 'Unknown LLM provider: ollama' });
    });

    it('lowercases the provider, so "OpenRouter" is accepted', () => {
        expect(validateLLMConfig(orSettings({ summarize_provider: 'OpenRouter' }))).toEqual({ ok: true });
    });

    it('defaults to openrouter when no provider is set', () => {
        keys.openrouter = '';
        expect(validateLLMConfig({ summarize_model: 'm' }).reason).toBe('OpenRouter API key is not set.');
    });

    it('tolerates being called with no argument at all', () => {
        expect(validateLLMConfig().ok).toBe(false);
    });
});
