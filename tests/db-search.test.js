/**
 * Unit tests for ui/db-search.js pure ranking, pre-cap keyword filtering,
 * match-centered highlighting (XSS-safe), tag extraction, and concurrency pool.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../../extensions.js', () => ({ extension_settings: { vectfox: {} }, getContext: () => ({}) }));
vi.mock('../../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
vi.mock('../core/core-vector-api.js', () => ({
    queryCollection: vi.fn(),
    embedQueryOnce: vi.fn(),
}));

import {
    runWithConcurrency,
    scoreExactMatch,
    filterAndRankExactItems,
    buildHighlightedSnippet,
    extractResultTags,
    formatMatchScore,
    collectionsInScope,
    resolveSearchFloor,
    searchEntries,
    wordsToHighlight,
} from '../ui/db-search.js';
import { embedQueryOnce, queryCollection } from '../core/core-vector-api.js';

describe('scoreExactMatch & filterAndRankExactItems', () => {
    it('ranks exact title match above casual body mentions even when stored later (DB-05)', () => {
        const items = [];
        // 15 casual mentions stored BEFORE the character's main entry
        for (let i = 0; i < 15; i++) {
            items.push({
                hash: `body_${i}`,
                text: `In chapter ${i}, someone briefly mentioned Cooper in passing.`,
                metadata: { name: `Chapter ${i}` },
            });
        }
        // Main character bio stored at index 15 (past topK=10)
        items.push({
            hash: 'cooper_bio',
            text: 'Cooper Flanders is the archivist of the Sparked Earth.',
            metadata: { name: 'Cooper', keywords: [{ text: 'cooper', weight: 1.5 }] },
        });

        const { matches, totalMatches } = filterAndRankExactItems(items, 'Cooper', [], 10);
        expect(totalMatches).toBe(16);
        expect(matches).toHaveLength(10);
        expect(matches[0].item.hash).toBe('cooper_bio');
        expect(matches[0].matchField).toBe('title');
    });

    it('applies keyword filter BEFORE the topK cutoff (fixes DB-05 keyword bug)', () => {
        const items = [];
        for (let i = 0; i < 40; i++) {
            items.push({
                hash: `h_${i}`,
                text: `Alice walked through room ${i}.`,
                metadata: { keywords: i === 35 ? ['magic'] : ['mundane'] },
            });
        }

        // Empty text query + keyword filter 'magic' with topK=10 must find index 35
        const res = filterAndRankExactItems(items, '', ['magic'], 10);
        expect(res.matches).toHaveLength(1);
        expect(res.matches[0].item.hash).toBe('h_35');
    });

    it('requires all space-separated terms to match', () => {
        const item = { hash: '1', text: 'Alice went to the harbor', metadata: {} };
        expect(scoreExactMatch(item, ['alice', 'harbor']).score).toBeGreaterThan(0);
        expect(scoreExactMatch(item, ['alice', 'castle']).score).toBe(0);
    });
});

describe('buildHighlightedSnippet', () => {
    it('centers snippet around deep match and wraps matched terms in <mark>', () => {
        const longText = 'A'.repeat(320) + ' Cooper arrived at the northern gate. ' + 'B'.repeat(200);
        const { snippetHtml, needsExpand } = buildHighlightedSnippet(longText, ['cooper'], 260);
        expect(needsExpand).toBe(true);
        expect(snippetHtml).toContain('<mark>Cooper</mark>');
        expect(snippetHtml.startsWith('…')).toBe(true);
    });

    it('escapes HTML payloads safely while highlighting', () => {
        const raw = '<img src=x onerror=alert(1)> Cooper <script>bad()</script>';
        const { snippetHtml } = buildHighlightedSnippet(raw, ['cooper'], 260);
        expect(snippetHtml).not.toContain('<img');
        expect(snippetHtml).not.toContain('<script>');
        expect(snippetHtml).toContain('&lt;img');
        expect(snippetHtml).toContain('<mark>Cooper</mark>');
    });
});

describe('extractResultTags', () => {
    it('extracts top tags sorted by frequency across results', () => {
        const results = {
            c1: {
                metadata: [
                    { keywords: [{ text: 'Magic' }, 'Guild'], characters: ['Alice'] },
                    { keywords: ['magic'], characters: ['Alice', 'Bob'] },
                ],
            },
        };
        const tags = extractResultTags(results, 5);
        expect(tags[0]).toEqual({ text: 'alice', count: 2 });
        expect(tags[1]).toEqual({ text: 'magic', count: 2 });
        expect(tags.map((t) => t.text)).toContain('guild');
    });
});

describe('formatMatchScore', () => {
    it('returns plain-English labels without exposing raw RRF math on the pill', () => {
        const rrf = formatMatchScore({ score: 0.032, nativeHybrid: true }, 0, 'semantic');
        expect(rrf.label).toBe('Strong match');
        expect(rrf.title).toContain('0.032');

        const exactTitle = formatMatchScore({ exactMatch: true, matchField: 'title' }, 0, 'exact');
        expect(exactTitle.label).toBe('Title match');
    });

    it('shows a percentage only for a real similarity', () => {
        const match = metadata => formatMatchScore(metadata, 6, 'semantic');
        // score is a rank or a mix with keywords as soon as there is a vectorScore.
        expect(match({ score: 0.03, vectorScore: 0.8, textScore: 0.5 })).toMatchObject({ label: 'Strong (80%)', strength: 80 });
        // Standard without the plugin reports 0.
        expect(match({ score: 0, vectorScore: 0 })).toMatchObject({ label: 'Match #7', strength: null });
    });
});

describe('searchEntries', () => {
    const one = { id: 'one', registryKey: 'vectra:one', enabled: true, type: 'lorebook' };
    const two = { id: 'two', registryKey: 'vectra:two', enabled: false, type: 'wiki' };
    const base = { query: 'key', collections: [one, two], topK: 5, floor: 0.5, settings: {} };

    it('returns what queryCollection finds by meaning, and leaves out what is too far off', async () => {
        embedQueryOnce.mockResolvedValue([1, 2]);
        queryCollection.mockImplementation(async key => {
            if (key === 'vectra:two') throw new Error('offline');
            return {
                hashes: [1, 2, 3, 4],
                metadata: [{ text: 'near', vectorScore: 0.9 }, { text: 'far', vectorScore: 0.2 }, { text: 'no score', score: 0, vectorScore: 0 }, { text: 'rank', vectorScore: 0.03 }],
            };
        });
        const { results, failed } = await searchEntries({ ...base, mode: 'semantic' });
        expect(results['vectra:one']).toMatchObject({ hashes: [1, 3, 4], mode: 'semantic', collection: one });
        expect(failed).toEqual([two]);
        expect(queryCollection).toHaveBeenCalledWith('vectra:one', 'key', 5, {}, { queryVector: [1, 2], minSimilarity: 0.5 });
    });

    it('reads every entry for exact words', async () => {
        const listEntries = async ({ id }) => (id === 'one' ? [{ hash: 7, text: 'A key.', metadata: { name: 'Gate' } }, { hash: 8, text: 'No.' }] : []);
        const { results, failed } = await searchEntries({ ...base, mode: 'exact', listEntries });
        expect(Object.keys(results)).toEqual(['vectra:one']);
        expect(results['vectra:one']).toMatchObject({ hashes: [7], metadata: [{ name: 'Gate', text: 'A key.', exactMatch: true }] });
        expect(failed).toEqual([]);
    });

    it('looks where the user chose', () => {
        const inScope = (scope, isActive = () => false) => collectionsInScope([one, two], scope, isActive).map(({ id }) => id);
        expect(inScope('enabled')).toEqual(['one']);
        expect(inScope('all')).toEqual(['one', 'two']);
        expect(inScope('wikis_docs')).toEqual(['two']);
        expect(inScope('active_chat', ({ id }) => id === 'two')).toEqual(['two']);
        expect(inScope('collection:vectra:two')).toEqual(['two']);
    });

    it('keeps strictness between 0 and 1, and none for an unknown model', () => {
        expect(['', 'auto', '0.7', '5', 'x'].map(value => resolveSearchFloor(value, {}))).toEqual([0, 0, 0.7, 1, 0]);
    });
});

describe('runWithConcurrency', () => {
    it('never exceeds concurrency limit and preserves item order', async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        const inputs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
        const out = await runWithConcurrency(inputs, 3, async (n) => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 5));
            inFlight--;
            return n * 2;
        });
        expect(maxInFlight).toBeLessThanOrEqual(3);
        expect(out).toEqual(inputs.map((n) => n * 2));
    });
});

describe('wordsToHighlight', () => {
    it('leaves out punctuation and stop words when searching by meaning', () => {
        expect(wordsToHighlight('Who has the "Keys"?', 'semantic')).toEqual(['keys']);
        expect(wordsToHighlight('港の鍵？', 'semantic')).toEqual(['港の鍵']);
        expect(wordsToHighlight('the?', 'semantic')).toEqual([]);
    });
    it('keeps every word as typed when searching for exact words', () => {
        expect(wordsToHighlight('The keys?', 'exact')).toEqual(['the', 'keys?']);
    });
});
