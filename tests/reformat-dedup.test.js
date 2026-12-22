/**
 * Unit tests for core/reformat-dedup.js (Option D: Vector-Gated LLM Deduplication)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../../script.js', () => ({
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
}));

vi.mock('../../../../extensions.js', () => ({
    extension_settings: { vectfox: {} },
    getContext: () => ({}),
}));

vi.mock('../core/api-keys.js', () => ({
    getOpenRouterApiKey: () => 'mock-key',
    getCustomApiKey: () => 'mock-key',
}));

vi.mock('../core/providers.js', () => ({
    getEmbeddingRequestParams: () => ({ source: 'openrouter', model: 'google/gemini-embedding-2' }),
}));

vi.mock('../core/core-vector-api.js', () => ({
    queryCollection: vi.fn(),
    updateChunkText: vi.fn(),
    updateChunkMetadata: vi.fn(),
}));

import {
    applyExistingUpdates,
    cosineSimilarity,
    findCandidateMatches,
    parseReconcileDecision,
    deduplicateReformatEntries,
} from '../core/reformat-dedup.js';
import { updateChunkMetadata, updateChunkText } from '../core/core-vector-api.js';

/** What queryCollection() returns. The score is a rank or a mix with keywords; vectorScore is the similarity. */
const found = (...items) => ({
    hashes: items.map(({ hash }) => hash),
    metadata: items.map(({ hash, text, similarity, metadata }) => ({ ...metadata, hash, text, score: 1, vectorScore: similarity })),
});

function mkEntry(name, body, overrides = {}) {
    return {
        entry_type: 'character',
        name,
        aliases: [],
        affiliation: '',
        relationships: [],
        keywords: [name.toLowerCase()],
        hidden: false,
        body,
        ...overrides,
    };
}

beforeEach(() => {
    vi.restoreAllMocks();
});

describe('cosineSimilarity', () => {
    it('computes accurate cosine similarity and handles edge cases', () => {
        expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1.0, 5);
        expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0.0, 5);
        expect(cosineSimilarity([1, 1], [1, 0])).toBeCloseTo(Math.SQRT1_2, 5);
        expect(cosineSimilarity([], [1])).toBe(0);
        expect(cosineSimilarity([1, 2], [1])).toBe(0);
    });
});

describe('parseReconcileDecision', () => {
    it('parses fenced JSON and normalizes fields', () => {
        const raw = '```json\n{"action":"merge_into_existing","target_index":1,"merged_body":"Combined lore.","aliases":["Hero"],"keywords":["shield"],"relationships":[],"contradiction_note":"Year 102 vs Year 105"}\n```';
        const parsed = parseReconcileDecision(raw, 2);
        expect(parsed).toEqual({
            action: 'merge_into_existing',
            target_index: 1,
            merged_body: 'Combined lore.',
            aliases: ['Hero'],
            keywords: ['shield'],
            relationships: [],
            contradiction_note: 'Year 102 vs Year 105',
        });
    });

    it('rejects merge/update actions with empty merged_body or unknown actions', () => {
        expect(parseReconcileDecision('{"action":"merge_into_existing","merged_body":""}', 1)).toBeNull();
        expect(parseReconcileDecision('{"action":"delete_everything"}', 1)).toBeNull();
        expect(parseReconcileDecision('not json at all', 1)).toBeNull();
    });
});

describe('findCandidateMatches', () => {
    it('buckets entries into distinct (<0.72), borderline (0.72-0.95), and exact_duplicate (>=0.96)', async () => {
        const entries = [
            mkEntry('Bulwark', 'Bulwark is the lead hero of Ironclad Agency.'),
            mkEntry('Ironclad Citadel', 'A fortress in the northern mountains.'), // orthogonal -> distinct
            mkEntry('Eleanor Graves', 'Eleanor leads the Ironclad heroes in New York.'), // cos ~0.85 -> borderline
            mkEntry('Bulwark Copy', 'Bulwark is the lead hero of Ironclad Agency!'), // cos ~0.99 -> exact
        ];
        // Construct exact unit vectors with known cosines against [1, 0, 0]:
        // [0, 1, 0] -> cos = 0.0 (distinct)
        // [0.85, Math.sqrt(1 - 0.85^2), 0] -> cos = 0.85 (borderline)
        // [0.98, Math.sqrt(1 - 0.98^2), 0] -> cos = 0.98 (exact duplicate)
        const vectors = [
            [1, 0, 0],
            [0, 1, 0],
            [0.85, Math.sqrt(1 - 0.85 * 0.85), 0],
            [0.98, Math.sqrt(1 - 0.98 * 0.98), 0],
        ];

        const { distinct, exactDuplicates, borderlineQueue } = await findCandidateMatches(entries, vectors);

        expect(distinct.map(d => d.entry.name)).toEqual(['Bulwark', 'Ironclad Citadel']);
        expect(exactDuplicates).toHaveLength(1);
        expect(exactDuplicates[0].entry.name).toBe('Bulwark Copy');
        expect(exactDuplicates[0].reason).toBe('exact');
        expect(borderlineQueue).toHaveLength(1);
        expect(borderlineQueue[0].entry.name).toBe('Eleanor Graves');
        expect(borderlineQueue[0].candidates[0].intraIndex).toBe(0);
    });

    it('never matches hidden truth entries against public entries', async () => {
        const entries = [
            mkEntry('Bulwark', 'Bulwark turns her skin to metal.', { hidden: false }),
            mkEntry('Bulwark: Hidden truth', 'Bulwark turns her skin to metal.', { hidden: true }),
        ];
        const vectors = [[1, 0], [1, 0]];
        const { distinct, exactDuplicates, borderlineQueue } = await findCandidateMatches(entries, vectors);
        expect(distinct).toHaveLength(2);
        expect(exactDuplicates).toHaveLength(0);
        expect(borderlineQueue).toHaveLength(0);
    });
});

describe('deduplicateReformatEntries', () => {
    it('reuses vectors for distinct entries, skips exact duplicates with 0 LLM calls, and merges intra-run borderline matches with contradiction propagation', async () => {
        const entries = [
            mkEntry('Bulwark', 'Bulwark founded Ironclad in Year 102.', { keywords: ['ironclad'] }),
            mkEntry('Solaris', 'Solaris controls solar plasma.', { keywords: ['plasma'] }),
            mkEntry('Commander Graves', 'Graves founded Ironclad in Year 105 and trained Solaris.', { keywords: ['mentor'] }),
            mkEntry('Bulwark Duplicate', 'Bulwark founded Ironclad in Year 102.'),
        ];
        const vectors = [
            [1, 0, 0],
            [0, 1, 0],
            [0.82, 0, Math.sqrt(1 - 0.82 * 0.82)],
            [0.99, 0, Math.sqrt(1 - 0.99 * 0.99)],
        ];

        const callLlmFn = vi.fn(async () => JSON.stringify({
            action: 'merge_into_existing',
            target_index: 0,
            merged_body: 'Bulwark (Commander Graves) founded Ironclad (Year 102 in one account; Year 105 in another) and trained Solaris.',
            aliases: ['Eleanor Graves'],
            keywords: ['founder'],
            relationships: [{ target: 'Solaris', type: 'trained' }],
            contradiction_note: 'Founding year conflict: Year 102 vs Year 105',
        }));

        const res = await deduplicateReformatEntries(entries, {}, {
            embedFn: async () => vectors,
            callLlmFn,
        });

        // Only 1 borderline entry hit the LLM (Commander Graves)
        expect(callLlmFn).toHaveBeenCalledTimes(1);
        expect(res.toInsert).toHaveLength(2); // Bulwark (merged) + Solaris (distinct)
        expect(res.skippedDuplicates).toHaveLength(1);
        expect(res.conflicts).toHaveLength(1);
        expect(res.conflicts[0].note).toContain('Year 102 vs Year 105');

        const bulwark = res.toInsert.find(e => e.name === 'Bulwark');
        const solaris = res.toInsert.find(e => e.name === 'Solaris');
        expect(bulwark._dedupMerged).toBe(true);
        expect(bulwark._vector).toBeUndefined(); // mutated body invalidates old vector
        expect(bulwark.aliases).toContain('Commander Graves');
        expect(bulwark.aliases).toContain('Eleanor Graves');
        expect(bulwark.keywords).toContain('mentor');
        expect(bulwark.keywords).toContain('founder');
        expect(bulwark._contradictionNote).toContain('Year 102 vs Year 105');
        // Unchanged distinct entry preserves its pre-computed vector ($0 extra embed)
        expect(solaris._vector).toEqual([0, 1, 0]);
        expect(res.stats.vectorsReused).toBe(1);
    });

    it('handles cross-collection update_existing, skip_duplicate, and keep_separate cleanly', async () => {
        const entries = [
            mkEntry('Ironclad Law', 'Updated penalty is 10 years exile.'),
            mkEntry('Old Fact', 'Already stored verbatim.'),
            mkEntry('Distinct Topic', 'New topic with moderate lexical overlap.'),
        ];
        const vectors = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

        const queryCollectionFn = vi.fn(async (collId, text) => {
            if (text.includes('Ironclad Law')) {
                return found({
                    hash: 'h-law-1',
                    similarity: 0.84,
                    text: 'Ironclad Law (concept)\nOld penalty was 5 years.',
                    metadata: { name: 'Ironclad Law', entry_type: 'concept', keywords: ['law'] },
                });
            }
            if (text.includes('Old Fact')) {
                return found({
                    hash: 'h-old-1',
                    similarity: 0.88,
                    text: 'Old Fact (concept)\nAlready stored with same details.',
                    metadata: { name: 'Old Fact', entry_type: 'concept' },
                });
            }
            return found({
                hash: 'h-other-1',
                similarity: 0.76,
                text: 'Unrelated Topic (concept)\nDifferent subject.',
                metadata: { name: 'Unrelated Topic', entry_type: 'concept' },
            });
        });

        const callLlmFn = vi.fn(async (prompt) => {
            if (prompt.includes('Ironclad Law')) {
                return JSON.stringify({
                    action: 'update_existing',
                    target_index: 0,
                    merged_body: 'Ironclad Law sets the penalty at 10 years exile (superseding the earlier 5-year penalty).',
                    aliases: [],
                    keywords: ['exile'],
                    relationships: [],
                    contradiction_note: 'Penalty updated from 5 years to 10 years exile',
                });
            }
            if (prompt.includes('Old Fact')) {
                return JSON.stringify({ action: 'skip_duplicate', target_index: 0, merged_body: '' });
            }
            return JSON.stringify({ action: 'keep_separate', target_index: 0, merged_body: '' });
        });

        const res = await deduplicateReformatEntries(entries, {}, {
            existingCollectionIds: ['vf_wiki_qdrant_world_1'],
            embedFn: async () => vectors,
            queryCollectionFn,
            callLlmFn,
        });

        expect(res.toUpdateExisting).toHaveLength(1);
        expect(res.toUpdateExisting[0].collectionId).toBe('vf_wiki_qdrant_world_1');
        expect(res.toUpdateExisting[0].hash).toBe('h-law-1');
        expect(res.toUpdateExisting[0].action).toBe('update_existing');
        expect(res.toUpdateExisting[0].updatedEntry.body).toContain('10 years exile');

        expect(res.skippedDuplicates).toHaveLength(1);
        expect(res.skippedDuplicates[0].reason).toBe('llm_skip');

        expect(res.toInsert).toHaveLength(1);
        expect(res.toInsert[0].name).toBe('Distinct Topic');
        expect(res.toInsert[0]._vector).toEqual([0, 0, 1]);
    });

    it('falls back safely to keep_separate with a warning on LLM parse error or outage', async () => {
        const entries = [
            mkEntry('Alpha', 'First hero description.'),
            mkEntry('Alpha Variant', 'Second hero description.'),
        ];
        const vectors = [[1, 0], [0.8, 0.6]];

        const res = await deduplicateReformatEntries(entries, {}, {
            embedFn: async () => vectors,
            callLlmFn: async () => 'totally broken output',
        });

        expect(res.toInsert).toHaveLength(2);
        expect(res.warnings.some(w => /invalid JSON/i.test(w))).toBe(true);
    });

    it('degrades gracefully when /get-embedding is unavailable (embedFn returns null)', async () => {
        const entries = [
            mkEntry('Hero', 'Bulwark guards the northern fortress gate.'),
            mkEntry('Hero Copy', 'Bulwark guards the northern fortress gate.'),
            mkEntry('Citadel', 'A sprawling underground archive beneath the mountains.'),
        ];

        const callLlmFn = vi.fn();
        const res = await deduplicateReformatEntries(entries, {}, {
            embedFn: async () => null,
            callLlmFn,
        });

        expect(callLlmFn).not.toHaveBeenCalled();
        expect(res.toInsert).toHaveLength(2);
        expect(res.skippedDuplicates).toHaveLength(1);
        expect(res.stats.vectorsReused).toBe(0);
    });
});

describe('existing collections', () => {
    const ID = 'qdrant:vf_document_world_1';
    const law = (similarity, overrides = {}) => ({
        hash: 11, similarity, text: 'Ironclad Law (concept)\nThe penalty is exile.',
        metadata: { name: 'Ironclad Law', entry_type: 'concept', keywords: [{ text: 'law', weight: 1.5 }], ...overrides },
    });
    const merge = vi.fn();
    const run = (entries, queryCollectionFn) => deduplicateReformatEntries(entries, { keyword_scoring_method: 'hybrid' }, {
        existingCollectionIds: [ID],
        embedFn: async () => entries.map((_, i) => entries.map((__, j) => Number(i === j))),
        queryCollectionFn,
        callLlmFn: merge,
    });
    const merged = body => JSON.stringify({ action: 'merge_into_existing', target_index: 0, merged_body: body, keywords: ['Exile', 'LAW'] });

    beforeEach(() => {
        merge.mockReset().mockResolvedValue(merged('Exile, for ten years.'));
        updateChunkText.mockReset().mockResolvedValue({ newHash: 99 });
        updateChunkMetadata.mockReset().mockResolvedValue({});
    });

    it('judges by similarity, not by the search score', async () => {
        const entries = [mkEntry('Ironclad Law', 'Ten years.')];
        const far = await run(entries, async () => found(law(0.4)));
        expect(far.toInsert).toHaveLength(1);
        expect(merge).not.toHaveBeenCalled();

        const query = vi.fn(async () => found(law(0.98)));
        expect((await run(entries, query)).skippedDuplicates).toHaveLength(1);
        // Every search with keywords returns ranks in place of similarities.
        expect(query.mock.calls[0][3]).toMatchObject({ hybrid_native_prefer: false, keyword_scoring_method: 'bm25' });
    });

    it('recognizes the same body under its stored header', async () => {
        const res = await run([mkEntry('Law', 'The penalty is exile.')], async () => found(law(0)));
        expect(res.skippedDuplicates).toHaveLength(1);
    });

    it('shows the model a stored body without the lines around it', async () => {
        const text = 'Maren (character)\nShe sails.\nMaren belongs to the guild.';
        await run([mkEntry('Maren', 'She sails far.')], async () => found({ hash: 1, similarity: 0.8, text, metadata: { name: 'Maren', entry_type: 'character', affiliation: 'the guild' } }));
        expect(merge.mock.calls[0][0]).toContain('"body": "She sails."');
    });

    it('never lets a second update overwrite the first', async () => {
        const res = await run([mkEntry('Law A', 'Ten years.'), mkEntry('Law B', 'No appeal.')], async () => found(law(0.8)));
        expect(res.toUpdateExisting.map(u => u.sourceEntryName)).toEqual(['Law A']);
        expect(res.toInsert.map(e => e.name)).toEqual(['Law B']);
    });

    it('says which collection could not be searched', async () => {
        const res = await run([mkEntry('Law', 'Ten years.')], async () => { throw new Error('offline'); });
        expect(res.toInsert).toHaveLength(1);
        expect(res.warnings).toEqual([`1 of 1 entries could not be compared with "${ID}" (offline).`]);
    });

    it('writes an update where the collection is, and its keywords under the new hash', async () => {
        const { toUpdateExisting } = await run([mkEntry('Law', 'Ten years.')], async () => found(law(0.8, { subChunkIndex: 1, subChunkTotal: 2 })));
        expect(await applyExistingUpdates(toUpdateExisting, { vector_backend: 'standard' })).toEqual({ updated: 1, failed: [] });
        expect(updateChunkText.mock.calls[0].slice(0, 3)).toEqual(['vf_document_world_1', 11, 'Ironclad Law (concept), part 2 of 2\nExile, for ten years.']);
        expect(updateChunkText.mock.calls[0][3].vector_backend).toBe('qdrant');
        const [, hash, metadata] = updateChunkMetadata.mock.calls[0];
        expect(hash).toBe(99);
        expect(metadata.keywords).toEqual([{ text: 'law', weight: 1.5 }, 'Exile']);
        // Search scores and the old text must not end up in storage.
        expect(Object.keys(metadata).sort()).toEqual(['aliases', 'keywords', 'relationships']);
    });

    it('leaves other content without a header, and hands back what it could not write', async () => {
        const plain = { hash: 5, similarity: 0.8, text: 'A page about law.', metadata: {} };
        const { toUpdateExisting } = await run([mkEntry('Law', 'Ten years.')], async () => found(plain));
        await applyExistingUpdates(toUpdateExisting, {});
        expect(updateChunkText.mock.calls[0][2]).toBe('Exile, for ten years.');

        updateChunkText.mockRejectedValue(new Error('gone'));
        const { updated, failed } = await applyExistingUpdates(toUpdateExisting, {});
        expect(updated).toBe(0);
        expect(failed[0].sourceEntry).toMatchObject({ name: 'Law', body: 'Ten years.' });
    });
});
