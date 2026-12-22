/**
 * ============================================================================
 * VECTFOX PRESETS & SIMPLE-VIEW PROFILES
 * ============================================================================
 * Pure configuration presets for the Simple View up front.
 * Zero SillyTavern host imports so this module is directly testable in Node.
 * ============================================================================
 */

/**
 * Returns a calibrated dense cosine similarity floor for known embedding models.
 * Different models occupy very different cosine ranges:
 *   - google/gemini-embedding-2: unrelated ~0.50-0.59, related >= 0.65 -> 0.60
 *   - qwen/qwen3-embedding-*:    unrelated ~0.35-0.41, related >= 0.50 -> 0.45
 *   - unknown / local:           0 (off, rely on top-K)
 * @param {string} modelId
 * @returns {number}
 */
export function recommendedMinSimilarityForModel(modelId) {
    const id = String(modelId || '').toLowerCase();
    if (id.includes('gemini-embedding-2')) return 0.60;
    if (id.includes('qwen3-embedding')) return 0.45;
    return 0;
}

/**
 * Returns the active embedding model ID from VectFox settings.
 * @param {object} settings
 * @returns {string}
 */
export function getActiveEmbeddingModel(settings) {
    const src = settings?.source || 'transformers';
    if (src === 'openrouter') return String(settings?.openrouter_model || '');
    if (src === 'ollama') return String(settings?.ollama_model || '');
    if (src === 'vllm') return String(settings?.vllm_model || '');
    return '';
}

/**
 * The relevance floor for EventBase in effect: the user's or preset's value, or
 * the recommended one for the current embedding model when none is set (null).
 * @param {object} settings
 * @returns {number} 0..1, 0 = off
 */
export function resolveMinSimilarity(settings) {
    const saved = settings?.eventbase_min_similarity;
    const value = Number(saved ?? recommendedMinSimilarityForModel(getActiveEmbeddingModel(settings)));
    return Number.isFinite(value) && value > 0 ? Math.min(1, value) : 0;
}

/**
 * One-time migration: 0.60 used to be saved as the default for every embedding
 * model. Clear it so the floor follows the model. A 0.60 chosen by hand can't
 * be told apart; it only changes for models other than Gemini Embedding 2.
 * @param {object} settings - changed in place
 * @returns {boolean} true when the settings changed
 */
export function migrateDefaultMinSimilarity(settings) {
    if (settings.eventbase_min_similarity_auto_migrated) return false;
    settings.eventbase_min_similarity_auto_migrated = true;
    if (settings.eventbase_min_similarity === 0.60) settings.eventbase_min_similarity = null;
    return true;
}

function _round2(n) {
    return Math.round(n * 100) / 100;
}

function _calibrateSimilarity(modelId, delta = 0) {
    const base = recommendedMinSimilarityForModel(modelId);
    if (base <= 0) return 0;
    return _round2(Math.max(0.10, Math.min(0.90, base + delta)));
}

function _calibrateChunkThreshold(modelId, delta = 0) {
    const base = recommendedMinSimilarityForModel(modelId);
    if (base <= 0) return _round2(Math.max(0.10, Math.min(0.80, 0.25 + delta)));
    // ChunkBase entries are slightly longer than single events; floor sits ~0.02 below EventBase
    return _round2(Math.max(0.10, Math.min(0.90, (base - 0.02) + delta)));
}

export const PRESET_DEFINITIONS = {
    balanced_rp: {
        id: 'balanced_rp',
        label: 'Balanced RP',
        description: 'Recommended for long 2,000+ message roleplay with wikis and lorebooks. Clean chronological memories, low token cost, fast turns.',
        similarityDelta: 0,
        values: {
            eventbase_window_size: 4,
            eventbase_min_importance_store: 4,
            eventbase_retrieval_top_k: 8,
            eventbase_injection_format: 'compact',
            eventbase_max_tokens_inject: 1500,
            eventbase_rerank_w_cosine: 0.65,
            eventbase_rerank_w_importance: 0.20,
            eventbase_rerank_w_persist: 0.00,
            eventbase_rerank_w_recency: 0.15,
            eventbase_anchor_boost: 0.15,
            eventbase_dedup_window_gap: 10,
            deduplication_depth: 6,
            query: 3,
            top_k: 6,
            max_injected_chunks: 12,
            chunkbase_max_tokens_inject: 3000,
            world_info_top_k: 3,
            world_info_max_tokens_inject: 1500,
            agentic_retrieval_enabled: false,
            agentic_gate_enabled: true,
            position: 1,
            depth: 4,
        },
    },
    deep_recall: {
        id: 'deep_recall',
        label: 'Deep Recall',
        description: 'Pulls deeper history and lore with gated Agent Mode enabled for mystery, investigation, or lore-heavy campaigns.',
        similarityDelta: -0.05,
        values: {
            eventbase_window_size: 4,
            eventbase_min_importance_store: 3,
            eventbase_retrieval_top_k: 12,
            eventbase_injection_format: 'compact',
            eventbase_max_tokens_inject: 2200,
            eventbase_rerank_w_cosine: 0.60,
            eventbase_rerank_w_importance: 0.25,
            eventbase_rerank_w_persist: 0.00,
            eventbase_rerank_w_recency: 0.15,
            eventbase_anchor_boost: 0.20,
            eventbase_dedup_window_gap: 10,
            deduplication_depth: 4,
            query: 4,
            top_k: 8,
            max_injected_chunks: 16,
            chunkbase_max_tokens_inject: 4000,
            world_info_top_k: 5,
            world_info_max_tokens_inject: 2000,
            agentic_retrieval_enabled: true,
            agentic_gate_enabled: true,
            position: 1,
            depth: 4,
        },
    },
    fast_lean: {
        id: 'fast_lean',
        label: 'Fast & Lean',
        description: 'Minimum prompt tokens and fastest replies. Tighter relevance floor, smaller context budgets, Agent Mode off.',
        similarityDelta: 0.04,
        values: {
            eventbase_window_size: 6,
            eventbase_min_importance_store: 5,
            eventbase_retrieval_top_k: 5,
            eventbase_injection_format: 'compact',
            eventbase_max_tokens_inject: 900,
            eventbase_rerank_w_cosine: 0.70,
            eventbase_rerank_w_importance: 0.15,
            eventbase_rerank_w_persist: 0.00,
            eventbase_rerank_w_recency: 0.15,
            eventbase_anchor_boost: 0.15,
            eventbase_dedup_window_gap: 10,
            deduplication_depth: 6,
            query: 2,
            top_k: 4,
            max_injected_chunks: 8,
            chunkbase_max_tokens_inject: 1800,
            world_info_top_k: 2,
            world_info_max_tokens_inject: 1000,
            agentic_retrieval_enabled: false,
            agentic_gate_enabled: true,
            position: 1,
            depth: 4,
        },
    },
};

export const MEMORY_AMOUNT_LEVELS = {
    low: {
        eventbase_retrieval_top_k: 5,
        eventbase_max_tokens_inject: 900,
        top_k: 4,
        max_injected_chunks: 8,
        chunkbase_max_tokens_inject: 1800,
        world_info_top_k: 2,
        world_info_max_tokens_inject: 1000,
    },
    balanced: {
        eventbase_retrieval_top_k: 8,
        eventbase_max_tokens_inject: 1500,
        top_k: 6,
        max_injected_chunks: 12,
        chunkbase_max_tokens_inject: 3000,
        world_info_top_k: 3,
        world_info_max_tokens_inject: 1500,
    },
    high: {
        eventbase_retrieval_top_k: 12,
        eventbase_max_tokens_inject: 2200,
        top_k: 8,
        max_injected_chunks: 16,
        chunkbase_max_tokens_inject: 4000,
        world_info_top_k: 5,
        world_info_max_tokens_inject: 2000,
    },
};

export const RELEVANCE_STRICTNESS_DELTAS = {
    relaxed: -0.05,
    balanced: 0,
    strict: 0.04,
};

/**
 * Computes the exact settings patch for a preset calibrated to the active embedding model.
 * @param {string} presetId
 * @param {object} [settings]
 * @returns {object|null}
 */
export function buildPresetPatch(presetId, settings = {}) {
    const def = PRESET_DEFINITIONS[presetId];
    if (!def) return null;
    const modelId = getActiveEmbeddingModel(settings);
    return {
        ...def.values,
        eventbase_min_similarity: _calibrateSimilarity(modelId, def.similarityDelta),
        score_threshold: _calibrateChunkThreshold(modelId, def.similarityDelta),
    };
}

/**
 * Applies a preset to `settings` in-place and returns the applied patch.
 * Preserves user credentials, backend/model choices, locks, and language settings.
 * @param {string} presetId
 * @param {object} settings
 * @returns {object|null}
 */
export function applyPreset(presetId, settings) {
    const patch = buildPresetPatch(presetId, settings);
    if (!patch || !settings) return null;
    Object.assign(settings, patch);
    return patch;
}

/**
 * Detects which preset currently matches `settings`, or `'custom'`.
 * @param {object} settings
 * @returns {'balanced_rp'|'deep_recall'|'fast_lean'|'custom'}
 */
export function detectActivePreset(settings) {
    if (!settings || typeof settings !== 'object') return 'custom';
    const checkKeys = [
        'eventbase_retrieval_top_k',
        'eventbase_min_importance_store',
        'eventbase_injection_format',
        'top_k',
        'max_injected_chunks',
        'agentic_retrieval_enabled',
        'eventbase_min_similarity',
    ];
    for (const presetId of Object.keys(PRESET_DEFINITIONS)) {
        const expected = buildPresetPatch(presetId, settings);
        const matches = checkKeys.every((key) => {
            const actual = key === 'eventbase_min_similarity' ? resolveMinSimilarity(settings) : settings[key];
            const exp = expected[key];
            if (typeof exp === 'number') {
                return Math.abs(Number(actual) - exp) < 0.005;
            }
            return actual === exp;
        });
        if (matches) return presetId;
    }
    return 'custom';
}

/**
 * Applies a Memory Amount level ('low' | 'balanced' | 'high') to `settings`.
 * @param {'low'|'balanced'|'high'} level
 * @param {object} settings
 * @returns {object|null}
 */
export function applyMemoryAmount(level, settings) {
    const patch = MEMORY_AMOUNT_LEVELS[level];
    if (!patch || !settings) return null;
    Object.assign(settings, patch);
    return { ...patch };
}

/**
 * Detects the active Memory Amount tier ('low' | 'balanced' | 'high') from settings,
 * or `'custom'` when `top_k` / budgets have been customized outside the three tiers.
 * @param {object} settings
 * @returns {'low'|'balanced'|'high'|'custom'}
 */
export function detectMemoryAmount(settings) {
    const ebK = Number(settings?.eventbase_retrieval_top_k ?? 8);
    const cbMax = Number(settings?.max_injected_chunks ?? 12);
    const topK = settings?.top_k !== undefined && settings?.top_k !== null
        ? Number(settings.top_k)
        : null;

    if (topK !== null && !Number.isNaN(topK)) {
        if (topK !== MEMORY_AMOUNT_LEVELS.low.top_k
            && topK !== MEMORY_AMOUNT_LEVELS.balanced.top_k
            && topK !== MEMORY_AMOUNT_LEVELS.high.top_k) {
            return 'custom';
        }
    }

    if (ebK <= 6 && cbMax <= 9 && (topK === null || topK === MEMORY_AMOUNT_LEVELS.low.top_k)) {
        return 'low';
    }
    if ((ebK >= 11 || cbMax >= 15) && (topK === null || topK === MEMORY_AMOUNT_LEVELS.high.top_k)) {
        return 'high';
    }
    if (topK === null || topK === MEMORY_AMOUNT_LEVELS.balanced.top_k) {
        return 'balanced';
    }
    return 'custom';
}

/**
 * Applies a Relevance Strictness tier ('relaxed' | 'balanced' | 'strict') calibrated to model.
 * @param {'relaxed'|'balanced'|'strict'} level
 * @param {object} settings
 * @returns {object|null}
 */
export function applyRelevanceStrictness(level, settings) {
    if (!(level in RELEVANCE_STRICTNESS_DELTAS) || !settings) return null;
    const delta = RELEVANCE_STRICTNESS_DELTAS[level];
    const modelId = getActiveEmbeddingModel(settings);
    const patch = {
        eventbase_min_similarity: _calibrateSimilarity(modelId, delta),
        score_threshold: _calibrateChunkThreshold(modelId, delta),
    };
    Object.assign(settings, patch);
    return patch;
}

/**
 * Detects the closest Relevance Strictness tier ('relaxed' | 'balanced' | 'strict').
 * @param {object} settings
 * @returns {'relaxed'|'balanced'|'strict'}
 */
export function detectRelevanceStrictness(settings) {
    const modelId = getActiveEmbeddingModel(settings);
    const base = recommendedMinSimilarityForModel(modelId);
    if (base > 0) {
        const cur = Number(settings?.eventbase_min_similarity ?? base);
        if (cur <= base - 0.025) return 'relaxed';
        if (cur >= base + 0.02) return 'strict';
        return 'balanced';
    }
    const thresh = Number(settings?.score_threshold ?? 0.25);
    if (thresh <= 0.22) return 'relaxed';
    if (thresh >= 0.28) return 'strict';
    return 'balanced';
}
