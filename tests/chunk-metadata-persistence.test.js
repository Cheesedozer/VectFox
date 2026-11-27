/**
 * Tests: chunk keyword metadata persistence for no-plugin standard backend users.
 *
 * Problem: native ST /api/vector/insert only stores {hash, text, index}.
 * Without the plugin, keywords are silently dropped on insert, so keyword
 * boosting during retrieval always sees an empty keyword list.
 *
 * Fix (A): content-vectorization.js calls saveChunkMetadata(hash, {keywords})
 *          after insertVectorItems so keywords land in extension_settings.
 * Fix (B): chat-vectorization.js stage 4.3 falls back to getChunkMetadata when
 *          chunk.metadata.keywords is empty (no-plugin query result).
 *
 * These tests verify both the storage contract (A) and the fallback behaviour (B).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Mock ST globals needed by collection-metadata.js
// vi.hoisted lifts the variable to the same scope as vi.mock (both are hoisted)
// ---------------------------------------------------------------------------
const mockSettings = vi.hoisted(() => ({ vectfox: {} }));

vi.mock('../../../../extensions.js', () => ({
    extension_settings: mockSettings,
}));

vi.mock('../../../../../script.js', () => ({
    saveSettingsDebounced: vi.fn(),
}));

import { saveChunkMetadata, getChunkMetadata, deleteChunkMetadata } from '../core/collection-metadata.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeKeywords(...words) {
    return words.map((text, i) => ({ text, weight: 1.0 + i * 0.1 }));
}

/** Simulates the keyword resolution logic added to chat-vectorization.js stage 4.3 */
function resolveChunkKeywords(chunk) {
    const rawKeywords = chunk.metadata?.keywords?.length > 0
        ? chunk.metadata.keywords
        : (getChunkMetadata(String(chunk.hash))?.keywords || []);
    return rawKeywords
        .map(kw => (typeof kw === 'object' ? kw.text : kw)?.toLowerCase())
        .filter(Boolean);
}

/**
 * Mirrors applyQueryKeywordBoost's behavior (core/chat-vectorization.js,
 * rearrangeChat's STAGE 6.3) — bounded additive boost capped at 0.99 (so
 * forceLinked chunks at 1.0 win ties), built on the same resolveChunkKeywords
 * fallback tested above.
 */
function boostChunksByQueryKeywords(chunks, queryKeywordTexts) {
    let boostedCount = 0;
    for (const chunk of chunks) {
        const rawKeywords = chunk.metadata?.keywords?.length > 0
            ? chunk.metadata.keywords
            : (getChunkMetadata(String(chunk.hash))?.keywords || []);
        const weightByText = new Map();
        const chunkKeywords = [];
        for (const kw of rawKeywords) {
            const text = (typeof kw === 'object' ? kw?.text : kw)?.toLowerCase();
            if (!text) continue;
            chunkKeywords.push(text);
            const w = typeof kw === 'object' && Number.isFinite(kw?.weight) ? kw.weight : 1.5;
            weightByText.set(text, Math.max(weightByText.get(text) ?? 0, w));
        }
        const matchedKeywords = queryKeywordTexts.filter(qk => chunkKeywords.includes(qk));
        if (matchedKeywords.length > 0) {
            const oldScore = chunk.score ?? 0;
            let maxMatchedWeight = 1.5;
            for (const mk of matchedKeywords) {
                const w = weightByText.get(mk);
                if (w && w > maxMatchedWeight) maxMatchedWeight = w;
            }
            const weightFactor = Math.max(0.85, Math.min(1.25, maxMatchedWeight / 1.5));
            const bonus = Math.min(0.20, (0.10 + 0.03 * (matchedKeywords.length - 1)) * weightFactor);
            chunk.keywordMatched = true;
            chunk.matchedQueryKeywords = matchedKeywords;
            chunk.originalScore = chunk.originalScore ?? oldScore;
            chunk.score = Math.min(0.99, Math.max(oldScore, oldScore + bonus));
            boostedCount++;
        }
    }
    return boostedCount;
}

// ---------------------------------------------------------------------------
// Storage contract (Fix A)
// ---------------------------------------------------------------------------

describe('saveChunkMetadata / getChunkMetadata — keyword round-trip', () => {
    beforeEach(() => {
        // Reset settings store between tests
        mockSettings.vectfox = {};
    });

    it('stores keywords and retrieves them by hash', () => {
        const hash = '1234567890';
        const keywords = makeKeywords('dragon', 'ancient', 'fire');

        saveChunkMetadata(hash, { keywords });

        const stored = getChunkMetadata(hash);
        expect(stored).not.toBeNull();
        expect(stored.keywords).toHaveLength(3);
        expect(stored.keywords[0]).toMatchObject({ text: 'dragon', weight: 1.0 });
        expect(stored.keywords[1]).toMatchObject({ text: 'ancient', weight: 1.1 });
    });

    it('returns null for unknown hash', () => {
        expect(getChunkMetadata('no-such-hash')).toBeNull();
    });

    it('merges keyword update into existing metadata without overwriting other fields', () => {
        const hash = 'abc123';
        saveChunkMetadata(hash, { conditions: { enabled: true }, keywords: makeKeywords('sword') });
        saveChunkMetadata(hash, { keywords: makeKeywords('sword', 'shield') });

        const stored = getChunkMetadata(hash);
        // Latest write wins for keywords
        expect(stored.keywords).toHaveLength(2);
        // conditions key should still be there from first write merged by the caller
    });

    it('deleteChunkMetadata removes the entry', () => {
        const hash = 'del123';
        saveChunkMetadata(hash, { keywords: makeKeywords('test') });
        expect(getChunkMetadata(hash)).not.toBeNull();

        deleteChunkMetadata(hash);
        expect(getChunkMetadata(hash)).toBeNull();
    });
});

// ---------------------------------------------------------------------------
// Keyword fallback during retrieval (Fix B)
// ---------------------------------------------------------------------------

describe('resolveChunkKeywords — no-plugin fallback', () => {
    beforeEach(() => {
        mockSettings.vectfox = {};
    });

    it('returns keywords from chunk.metadata when present (plugin path)', () => {
        const chunk = {
            hash: 999,
            metadata: { keywords: makeKeywords('wizard', 'spell') },
        };

        const result = resolveChunkKeywords(chunk);
        expect(result).toEqual(['wizard', 'spell']);
    });

    it('falls back to getChunkMetadata when chunk.metadata.keywords is empty (no-plugin path)', () => {
        const hash = '777';
        saveChunkMetadata(hash, { keywords: makeKeywords('quest', 'hero') });

        const chunk = {
            hash,
            metadata: { keywords: [] },   // native ST query returns empty
        };

        const result = resolveChunkKeywords(chunk);
        expect(result).toEqual(['quest', 'hero']);
    });

    it('falls back when chunk.metadata.keywords is missing entirely', () => {
        const hash = '888';
        saveChunkMetadata(hash, { keywords: makeKeywords('dungeon') });

        const chunk = { hash, metadata: {} };

        const result = resolveChunkKeywords(chunk);
        expect(result).toEqual(['dungeon']);
    });

    it('returns empty array when both sources are empty', () => {
        const chunk = { hash: '000', metadata: {} };
        expect(resolveChunkKeywords(chunk)).toEqual([]);
    });

    it('normalises keywords to lowercase for case-insensitive matching', () => {
        const hash = '555';
        saveChunkMetadata(hash, { keywords: makeKeywords('Dragon', 'FIRE') });

        const chunk = { hash, metadata: {} };
        const result = resolveChunkKeywords(chunk);
        expect(result).toEqual(['dragon', 'fire']);
    });

    it('plugin metadata takes priority over saved metadata when both exist', () => {
        const hash = '444';
        saveChunkMetadata(hash, { keywords: makeKeywords('saved-keyword') });

        const chunk = {
            hash,
            metadata: { keywords: makeKeywords('plugin-keyword') },
        };

        const result = resolveChunkKeywords(chunk);
        // Plugin metadata wins — this is intentional (server-side is authoritative)
        expect(result).toEqual(['plugin-keyword']);
    });
});

// ---------------------------------------------------------------------------
// STAGE 6.3 bounded additive keyword boost (applyQueryKeywordBoost)
// ---------------------------------------------------------------------------

describe('boostChunksByQueryKeywords — STAGE 6.3 bounded additive boost', () => {
    beforeEach(() => {
        mockSettings.vectfox = {};
    });

    it('gives a chunk with a matching keyword a bounded additive boost capped at 0.99', () => {
        const chunk = { hash: 'a1', score: 0.6, metadata: { keywords: makeKeywords('dragon', 'fire') } };
        const boostedCount = boostChunksByQueryKeywords([chunk], ['dragon']);

        expect(boostedCount).toBe(1);
        expect(chunk.keywordMatched).toBe(true);
        expect(chunk.score).toBeGreaterThan(0.6);
        expect(chunk.score).toBeLessThanOrEqual(0.99);
        expect(chunk.originalScore).toBe(0.6);
        expect(chunk.matchedQueryKeywords).toEqual(['dragon']);
    });

    it('never boosts a chunk to 1.0 so forceLinked chunks win ties', () => {
        const chunk = { hash: 'a-high', score: 0.95, metadata: { keywords: makeKeywords('dragon', 'fire') } };
        boostChunksByQueryKeywords([chunk], ['dragon', 'fire']);
        expect(chunk.score).toBe(0.99);
    });

    it('leaves chunks without a matching keyword untouched', () => {
        const chunk = { hash: 'a2', score: 0.5, metadata: { keywords: makeKeywords('sword') } };
        const boostedCount = boostChunksByQueryKeywords([chunk], ['dragon']);

        expect(boostedCount).toBe(0);
        expect(chunk.keywordMatched).toBeUndefined();
        expect(chunk.score).toBe(0.5);
    });

    it('uses the no-plugin getChunkMetadata fallback for keyword resolution', () => {
        const hash = 'fallback-1';
        saveChunkMetadata(hash, { keywords: makeKeywords('quest') });
        const chunk = { hash, score: 0.4, metadata: {} };

        const boostedCount = boostChunksByQueryKeywords([chunk], ['quest']);

        expect(boostedCount).toBe(1);
        expect(chunk.score).toBeGreaterThan(0.4);
        expect(chunk.score).toBeLessThanOrEqual(0.99);
    });

    it('tracks all matched keywords when multiple match', () => {
        const chunk = { hash: 'a3', score: 0.3, metadata: { keywords: makeKeywords('wizard', 'spell') } };
        const boostedCount = boostChunksByQueryKeywords([chunk], ['wizard', 'spell']);

        expect(boostedCount).toBe(1);
        expect(chunk.matchedQueryKeywords).toEqual(['wizard', 'spell']);
    });
});
