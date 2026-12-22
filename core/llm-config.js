/**
 * ============================================================================
 * LLM CONFIG CHECK
 * ============================================================================
 * Checks the shared LLM settings before a run that needs them.
 * ============================================================================
 */

import { getOpenRouterApiKey } from './api-keys.js';

/**
 * Validate that the LLM configuration (provider, model, credentials) is filled in.
 * Despite their `summarize_` prefix, these settings are the shared LLM config: EventBase
 * extraction uses them, and Agent Mode and Auto-Reformat inherit them.
 *
 * @param {object} settings - VectFox settings object
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function validateLLMConfig(settings = {}) {
    const provider = (settings?.summarize_provider || 'openrouter').toLowerCase();
    const model = (settings?.summarize_model || '').trim();

    if (!model) {
        return { ok: false, reason: 'Summarization / EventBase extraction model is not set.' };
    }

    if (provider === 'openrouter') {
        const key = getOpenRouterApiKey();
        if (!key) {
            return { ok: false, reason: 'OpenRouter API key is not set.' };
        }
    } else if (provider === 'vllm') {
        const url = (settings?.summarize_vllm_url || '').trim();
        if (!url) {
            return { ok: false, reason: 'vLLM Base URL is not set.' };
        }
    } else {
        return { ok: false, reason: `Unknown LLM provider: ${provider}` };
    }

    return { ok: true };
}
