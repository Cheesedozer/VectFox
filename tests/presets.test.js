/**
 * Presets & Simple-View Calibration Tests (Step 4.2)
 */

import { describe, it, expect } from 'vitest';
import {
    PRESET_DEFINITIONS,
    recommendedMinSimilarityForModel,
    resolveMinSimilarity,
    migrateDefaultMinSimilarity,
    buildPresetPatch,
    applyPreset,
    detectActivePreset,
    applyMemoryAmount,
    detectMemoryAmount,
    applyRelevanceStrictness,
    detectRelevanceStrictness,
} from '../core/presets.js';

describe('core/presets', () => {
    describe('recommendedMinSimilarityForModel', () => {
        it('returns 0.60 for Gemini Embedding 2 variants', () => {
            expect(recommendedMinSimilarityForModel('google/gemini-embedding-2')).toBe(0.60);
            expect(recommendedMinSimilarityForModel('gemini-embedding-2-exp')).toBe(0.60);
        });

        it('returns 0.45 for Qwen3 Embedding variants', () => {
            expect(recommendedMinSimilarityForModel('qwen/qwen3-embedding-8b')).toBe(0.45);
        });

        it('returns 0 for unknown or local models', () => {
            expect(recommendedMinSimilarityForModel('openai/text-embedding-3-large')).toBe(0);
            expect(recommendedMinSimilarityForModel('')).toBe(0);
        });
    });

    describe('EventBase relevance floor', () => {
        const gemini = { source: 'openrouter', openrouter_model: 'google/gemini-embedding-2' };

        it('follows the embedding model until a value is set', () => {
            expect(resolveMinSimilarity({ ...gemini, eventbase_min_similarity: null })).toBe(0.60);
            expect(resolveMinSimilarity({ source: 'transformers', eventbase_min_similarity: null })).toBe(0);
            expect(resolveMinSimilarity({ ...gemini, eventbase_min_similarity: 0 })).toBe(0);
            expect(resolveMinSimilarity({ source: 'transformers', eventbase_min_similarity: 0.3 })).toBe(0.3);
        });

        it('ignores unusable values', () => {
            expect(resolveMinSimilarity({ eventbase_min_similarity: 'x' })).toBe(0);
            expect(resolveMinSimilarity({ eventbase_min_similarity: -1 })).toBe(0);
            expect(resolveMinSimilarity({ eventbase_min_similarity: 2 })).toBe(1);
        });

        it('clears the old 0.60 default once and leaves other values alone', () => {
            const settings = { eventbase_min_similarity: 0.60 };
            expect(migrateDefaultMinSimilarity(settings)).toBe(true);
            expect(settings.eventbase_min_similarity).toBeNull();
            settings.eventbase_min_similarity = 0.60; // chosen by the user afterwards
            expect(migrateDefaultMinSimilarity(settings)).toBe(false);
            expect(settings.eventbase_min_similarity).toBe(0.60);

            for (const value of [0, 0.45, 0.61]) {
                const own = { eventbase_min_similarity: value };
                migrateDefaultMinSimilarity(own);
                expect(own.eventbase_min_similarity).toBe(value);
            }
        });
    });

    describe('applyPreset & detectActivePreset', () => {
        it('recognises a preset while the relevance floor is automatic', () => {
            const settings = { source: 'openrouter', openrouter_model: 'google/gemini-embedding-2' };
            applyPreset('balanced_rp', settings);
            settings.eventbase_min_similarity = null;
            expect(detectActivePreset(settings)).toBe('balanced_rp');
        });

        it('applies balanced_rp calibrated to Gemini Embedding 2 and preserves user keys/models', () => {
            const settings = {
                vector_backend: 'qdrant',
                qdrant_url: 'https://my.cloud.qdrant.io',
                source: 'openrouter',
                openrouter_model: 'google/gemini-embedding-2',
                summarize_model: 'anthropic/claude-haiku-5.5',
            };

            const patch = applyPreset('balanced_rp', settings);
            expect(patch).toBeTruthy();
            expect(settings.eventbase_min_similarity).toBe(0.60);
            expect(settings.score_threshold).toBe(0.58);
            expect(settings.eventbase_retrieval_top_k).toBe(8);
            expect(settings.eventbase_injection_format).toBe('compact');
            expect(settings.agentic_retrieval_enabled).toBe(false);
            expect(settings.qdrant_url).toBe('https://my.cloud.qdrant.io');
            expect(settings.summarize_model).toBe('anthropic/claude-haiku-5.5');
            expect(detectActivePreset(settings)).toBe('balanced_rp');
        });

        it('calibrates deep_recall and fast_lean floors relative to model baseline', () => {
            const gemini = { source: 'openrouter', openrouter_model: 'google/gemini-embedding-2' };
            applyPreset('deep_recall', gemini);
            expect(gemini.eventbase_min_similarity).toBe(0.55);
            expect(gemini.score_threshold).toBe(0.53);
            expect(gemini.agentic_retrieval_enabled).toBe(true);
            expect(detectActivePreset(gemini)).toBe('deep_recall');

            const qwen = { source: 'openrouter', openrouter_model: 'qwen/qwen3-embedding-8b' };
            applyPreset('fast_lean', qwen);
            expect(qwen.eventbase_min_similarity).toBe(0.49);
            expect(qwen.score_threshold).toBe(0.47);
            expect(qwen.eventbase_retrieval_top_k).toBe(5);
            expect(detectActivePreset(qwen)).toBe('fast_lean');
        });

        it('calibrates unknown models to floor 0 without crashing', () => {
            const unknown = { source: 'transformers' };
            applyPreset('balanced_rp', unknown);
            expect(unknown.eventbase_min_similarity).toBe(0);
            expect(unknown.score_threshold).toBe(0.25);
            expect(detectActivePreset(unknown)).toBe('balanced_rp');
        });

        it('returns custom when a tracked preset setting is modified', () => {
            const settings = { source: 'openrouter', openrouter_model: 'google/gemini-embedding-2' };
            applyPreset('balanced_rp', settings);
            expect(detectActivePreset(settings)).toBe('balanced_rp');

            settings.eventbase_retrieval_top_k = 14;
            expect(detectActivePreset(settings)).toBe('custom');
        });

        it('returns null for unknown preset IDs', () => {
            expect(buildPresetPatch('nonexistent', {})).toBeNull();
            expect(applyPreset('nonexistent', {})).toBeNull();
            expect(Object.keys(PRESET_DEFINITIONS)).toEqual(['balanced_rp', 'deep_recall', 'fast_lean']);
        });
    });

    describe('Simple View tiers (Memory Amount & Relevance Strictness)', () => {
        it('switches and detects low / balanced / high memory amounts', () => {
            const settings = {};
            applyMemoryAmount('low', settings);
            expect(detectMemoryAmount(settings)).toBe('low');
            expect(settings.max_injected_chunks).toBe(8);

            applyMemoryAmount('high', settings);
            expect(detectMemoryAmount(settings)).toBe('high');
            expect(settings.eventbase_retrieval_top_k).toBe(12);

            applyMemoryAmount('balanced', settings);
            expect(detectMemoryAmount(settings)).toBe('balanced');
        });

        it('switches and detects relaxed / balanced / strict relevance for Gemini Embedding 2', () => {
            const settings = { source: 'openrouter', openrouter_model: 'google/gemini-embedding-2' };
            applyRelevanceStrictness('relaxed', settings);
            expect(settings.eventbase_min_similarity).toBe(0.55);
            expect(detectRelevanceStrictness(settings)).toBe('relaxed');

            applyRelevanceStrictness('strict', settings);
            expect(settings.eventbase_min_similarity).toBe(0.64);
            expect(detectRelevanceStrictness(settings)).toBe('strict');

            applyRelevanceStrictness('balanced', settings);
            expect(settings.eventbase_min_similarity).toBe(0.60);
            expect(detectRelevanceStrictness(settings)).toBe('balanced');
        });
    });
});
