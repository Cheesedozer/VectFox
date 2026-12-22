/**
 * Comprehensive regression tests for Lorebook vectorization & Semantic WI fixes:
 *  1. Title mapping (metadata.name + metadata.entryName)
 *  2. Skipped empty/cleaned entry reporting & duplicate-text hash disambiguation
 *  3. Oversize (>6000 char) per_entry split metadata alignment (no entryUid/name shift)
 *  4. Non-per_entry (paragraph/adaptive) lorebook entry metadata preservation
 *  5. Semantic tag retrieval: regex WI keys, 3-letter proper nouns/acronyms, BM25
 *     {text, weight} tag boosting, applyBM25Scoring field boost, Qdrant sparse
 *     weight scaling, Qdrant edit sparse re-encoding, and WI query keyword boost
 *  6. Cross-lorebook UID dedup, chunk-level enabled=false filtering, disabled-entry
 *     overfetch backfill, duplicate `# Title` prevention, per-chunk context/xmlTag,
 *     dry-run token budget, uploaded-file rename skip, exact registry lookup, and
 *     StandardBackend thresholdOverride
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    insertVectorItems: vi.fn(async () => {}),
    getSavedHashes: vi.fn(async () => []),
    purgeVectorIndex: vi.fn(async () => {}),
    queryCollection: vi.fn(),
    embedQueryOnce: vi.fn(async () => null),
    saveChunkMetadata: vi.fn(),
    setCollectionMeta: vi.fn(),
    setCollectionLock: vi.fn(),
    setCollectionCharacterLock: vi.fn(),
    getCollectionMeta: vi.fn(() => ({})),
    isCollectionEnabled: vi.fn(() => true),
    shouldCollectionActivate: vi.fn(async () => true),
    registerCollection: vi.fn(),
    getBackend: vi.fn(async () => ({ pluginAvailable: true })),
    extension_settings: { vectfox: { vector_backend: 'qdrant' } },
    worldNames: ['Eldoria', 'Bestiary'],
    books: {},
    listing: [],
    registry: [],
}));

vi.mock('../../../../extensions.js', () => ({
    extension_settings: mocks.extension_settings,
    getContext: () => ({ chat: [], characterId: 0, characters: [{ avatar: 'char.png' }] }),
}));

vi.mock('../../../../../script.js', () => ({
    getCurrentChatId: () => 'chat_1',
    substituteParams: (s) => String(s).replace(/\{\{char\}\}/gi, 'Lyra').replace(/\{\{user\}\}/gi, 'Alex'),
    saveSettingsDebounced: vi.fn(),
    setExtensionPrompt: vi.fn(),
    eventSource: { on: vi.fn(), removeListener: vi.fn() },
    event_types: {},
    getRequestHeaders: vi.fn(() => ({ 'Content-Type': 'application/json' })),
}));

vi.mock('../../../../utils.js', () => ({
    getStringHash: (str) => {
        let h = 0;
        for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
        return h;
    },
    uuidv4: () => 'test-uuid',
}));

vi.mock('../../../../world-info.js', () => ({
    loadWorldInfo: vi.fn(async (name) => mocks.books[name] ?? null),
    get world_names() { return mocks.worldNames; },
}));

vi.mock('../../../../secrets.js', () => ({
    secret_state: {},
    SECRET_KEYS: { OPENROUTER: 'api_key_openrouter' },
}));

vi.mock('../../../../textgen-settings.js', () => ({
    textgen_types: { OLLAMA: 'ollama', VLLM: 'vllm' },
    textgenerationwebui_settings: { server_urls: { ollama: 'http://localhost:11434', vllm: 'http://localhost:8000' } },
}));

vi.mock('../core/core-vector-api.js', () => ({
    insertVectorItems: mocks.insertVectorItems,
    purgeVectorIndex: mocks.purgeVectorIndex,
    getSavedHashes: mocks.getSavedHashes,
    queryCollection: mocks.queryCollection,
    embedQueryOnce: mocks.embedQueryOnce,
}));

vi.mock('../core/collection-metadata.js', () => ({
    setCollectionMeta: mocks.setCollectionMeta,
    setCollectionLock: mocks.setCollectionLock,
    setCollectionCharacterLock: mocks.setCollectionCharacterLock,
    saveChunkMetadata: mocks.saveChunkMetadata,
    getCollectionMeta: mocks.getCollectionMeta,
    isCollectionEnabled: mocks.isCollectionEnabled,
    shouldCollectionActivate: mocks.shouldCollectionActivate,
    getCharacterLockKey: () => 'char.png',
    getChunkMetadata: () => null,
}));

vi.mock('../core/collection-loader.js', () => ({
    registerCollection: mocks.registerCollection,
    getCollectionListing: vi.fn(() => mocks.listing),
    getCollectionRegistry: vi.fn(() => mocks.registry),
    deleteCollection: vi.fn(async () => {}),
}));

vi.mock('../backends/backend-manager.js', () => ({
    getBackend: mocks.getBackend,
}));

vi.mock('../ui/progress-tracker.js', () => ({
    progressTracker: {
        show: vi.fn(),
        updateProgress: vi.fn(),
        updateCurrentItem: vi.fn(),
        updateChunks: vi.fn(),
        updateEmbeddingProgress: vi.fn(),
        complete: vi.fn(),
        addError: vi.fn(),
    },
}));

globalThis.toastr = {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
};

import { prepareLorebookContent } from '../core/lorebook-content-preparer.js';
import { chunkText } from '../core/chunking.js';
import { vectorizeContent, enrichChunks } from '../core/content-vectorization.js';
import {
    extractLorebookKeywords,
    extractTextKeywords,
    matchChunkKeywords,
    stripTemplateFieldLabels,
    extractKeyPhrases,
    buildCorpusDocumentFrequencies,
    extractCorpusKeywords,
} from '../core/keyword-boost.js';
import { BM25Scorer, applyBM25Scoring } from '../core/bm25-scorer.js';
import { encodeSparseDocument, hashToken } from '../core/sparse-vector-encoder.js';
import { getSemanticWorldInfoEntries, runLorebookWIDryRun, isLorebookVectorized } from '../core/world-info-integration.js';
import { detectLorebookRenames } from '../core/lorebook-rename-detector.js';
import { StandardBackend } from '../backends/standard.js';
import { QdrantBackend } from '../backends/qdrant.js';

describe('Lorebook vectorization & Semantic WI fixes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.extension_settings.vectfox = { vector_backend: 'qdrant' };
        mocks.getBackend.mockResolvedValue({ pluginAvailable: true });
        mocks.getSavedHashes.mockResolvedValue([]);
        mocks.books = {};
        mocks.listing = [];
        mocks.registry = [];
        mocks.getCollectionMeta.mockReturnValue({});
        mocks.shouldCollectionActivate.mockResolvedValue(true);
    });

    describe('1. Entry titles & metadata mapping', () => {
        it('populates both metadata.name and metadata.entryName on lorebook chunks', () => {
            const chunks = [{ text: '# Silver Spire\nAncient tower of mages.', metadata: { entryIndex: 0 } }];
            const prepared = {
                entries: [{ uid: 4, comment: 'Silver Spire', key: ['spire', 'mages'], content: 'Ancient tower of mages.' }],
            };
            const [enriched] = enrichChunks(chunks, 'lorebook', { name: 'Eldoria' }, { keywordLevel: 'balanced' }, prepared, {});
            expect(enriched.metadata.name).toBe('Silver Spire');
            expect(enriched.metadata.entryName).toBe('Silver Spire');
            expect(enriched.metadata.entryUid).toBe(4);
        });

        it('keeps entryName, entryUid, and trigger keys aligned after an oversize (>6000 char) entry splits', async () => {
            const hugePara = 'Ancient obsidian walls tower over the frozen valley of Eldoria. '.repeat(30); // ~1920 chars
            const hugeContent = Array.from({ length: 5 }, (_, i) => `Part ${i}: ${hugePara}`).join('\n\n'); // >9500 chars
            const entries = [
                { uid: 10, comment: 'Giant Chronicle', key: ['chronicle'], content: hugeContent },
                { uid: 11, comment: 'Small Tavern', key: ['tavern', 'ale'], content: 'A cozy inn by the harbor.' },
            ];
            const prepared = prepareLorebookContent({ entries }, { strategy: 'per_entry' });
            const chunks = await chunkText(prepared.text, { strategy: 'per_entry' });
            expect(chunks.length).toBeGreaterThan(2);

            const enriched = enrichChunks(chunks, 'lorebook', { name: 'Eldoria' }, { keywordLevel: 'off' }, prepared, {});
            // All leading split chunks belong to uid 10 (Giant Chronicle)
            const splitChunks = enriched.slice(0, -1);
            for (const c of splitChunks) {
                expect(c.metadata.entryUid).toBe(10);
                expect(c.metadata.entryName).toBe('Giant Chronicle');
                expect(c.metadata.name).toBe('Giant Chronicle');
                expect(c.keywords.map(k => k.text)).toContain('chronicle');
            }
            // Last chunk MUST belong to uid 11 (Small Tavern), never shifted!
            const last = enriched[enriched.length - 1];
            expect(last.metadata.entryUid).toBe(11);
            expect(last.metadata.entryName).toBe('Small Tavern');
            expect(last.metadata.name).toBe('Small Tavern');
            expect(last.keywords.map(k => k.text)).toContain('tavern');
        });

        it('preserves entry boundaries, entryName, entryUid, and trigger keys under paragraph strategy', async () => {
            const entries = [
                { uid: 1, comment: 'Alpha Guild', key: ['alpha'], content: 'Para A1.\n\nPara A2.' },
                { uid: 2, comment: 'Beta Order', key: ['beta'], content: 'Para B1.' },
            ];
            await vectorizeContent({
                contentType: 'lorebook',
                source: { type: 'file', name: 'TestBook', entries },
                settings: { vector_backend: 'qdrant', strategy: 'paragraph', keywordLevel: 'off' },
            });

            const inserted = mocks.insertVectorItems.mock.calls[0][1];
            expect(inserted).toHaveLength(3);
            expect(inserted[0].metadata.entryUid).toBe(1);
            expect(inserted[0].metadata.entryName).toBe('Alpha Guild');
            expect(inserted[1].metadata.entryUid).toBe(1);
            expect(inserted[1].metadata.entryName).toBe('Alpha Guild');
            expect(inserted[2].metadata.entryUid).toBe(2);
            expect(inserted[2].metadata.entryName).toBe('Beta Order');
            expect(inserted[2].keywords.map(k => k.text)).toContain('beta');
            expect(inserted[0].text).toBe('Para A1.');
            expect(inserted[2].text).toBe('Para B1.');
        });

        it('moves entry title into metadata.name without leaving # Title in per_entry chunk text, and still extracts single-word titles as keywords', async () => {
            const entries = [
                { uid: 1, comment: 'Silver Spire', key: [], content: 'Ancient tower of mages overlooking the bay.' },
                { uid: 2, comment: 'Mayla', key: [], content: '# Mayla\nA succubus enchantress residing in the crimson tower.' },
            ];
            await vectorizeContent({
                contentType: 'lorebook',
                source: { type: 'file', name: 'CleanTitles', entries },
                settings: { vector_backend: 'qdrant', strategy: 'per_entry', keywordLevel: 'balanced' },
            });

            const inserted = mocks.insertVectorItems.mock.calls[0][1];
            expect(inserted).toHaveLength(2);
            expect(inserted[0].metadata.name).toBe('Silver Spire');
            expect(inserted[0].text).toBe('Ancient tower of mages overlooking the bay.');
            expect(inserted[0].text).not.toContain('# Silver Spire');
            expect(inserted[0].keywords.map(k => k.text)).toContain('silver spire');

            expect(inserted[1].metadata.name).toBe('Mayla');
            expect(inserted[1].text).toBe('A succubus enchantress residing in the crimson tower.');
            expect(inserted[1].text).not.toContain('# Mayla');
            expect(inserted[1].keywords.map(k => k.text)).toContain('mayla');
        });
    });

    describe('2. Skipped entry reporting & duplicate-text hash disambiguation', () => {
        it('counts empty and whitespace-only entries in prepareLorebookContent and returns counts from vectorizeContent', async () => {
            const entries = [
                { uid: 0, comment: 'Valid 1', content: 'Real lore one.' },
                { uid: 1, comment: 'Divider', content: '' },
                { uid: 2, comment: 'Blank', content: '   \n  ' },
                { uid: 3, comment: 'Valid 2', content: 'Real lore two.' },
            ];
            const prepared = prepareLorebookContent({ entries }, { strategy: 'per_entry' });
            expect(prepared.totalEntries).toBe(4);
            expect(prepared.skippedEmpty).toBe(2);
            expect(prepared.skippedCleaned).toBe(0);
            expect(prepared.entryCount).toBe(2);

            const res = await vectorizeContent({
                contentType: 'lorebook',
                source: { type: 'file', name: 'TestBook', entries },
                settings: { vector_backend: 'qdrant', strategy: 'per_entry', keywordLevel: 'off' },
            });
            expect(res.chunkCount).toBe(2);
            expect(res.totalEntries).toBe(4);
            expect(res.skippedEmpty).toBe(2);
        });

        it('disambiguates identical-text entries so they get distinct hashes instead of overwriting each other', async () => {
            const entries = [
                { uid: 10, comment: 'Template', content: 'Identical placeholder text.' },
                { uid: 20, comment: 'Template', content: 'Identical placeholder text.' },
                { uid: 30, comment: 'Template', content: 'Identical placeholder text.' },
            ];
            await vectorizeContent({
                contentType: 'lorebook',
                source: { type: 'file', name: 'DupBook', entries },
                settings: { vector_backend: 'qdrant', strategy: 'per_entry', keywordLevel: 'off' },
            });
            const inserted = mocks.insertVectorItems.mock.calls[0][1];
            expect(inserted).toHaveLength(3);
            const uniqueHashes = new Set(inserted.map(c => c.hash));
            expect(uniqueHashes.size).toBe(3);
        });
    });

    describe('3. Semantic tag & keyword retrieval improvements', () => {
        it('parses SillyTavern regex trigger keys into clean keywords', () => {
            const kws = extractLorebookKeywords({
                key: ['/dragon|wyrm/i', '/\\b(silver blade|runeblade)\\b/gi', 'plain key'],
                keysecondary: ['/^(?:fire|flame)$/i'],
            });
            expect(kws).toEqual(expect.arrayContaining(['dragon', 'wyrm', 'silver blade', 'runeblade', 'plain key', 'fire', 'flame']));
            expect(kws.some(k => k.includes('/') || k.includes('|') || k.includes('\\b'))).toBe(false);
        });

        it('captures 3-letter capitalized proper nouns and ALL-CAPS acronyms in extractTextKeywords', () => {
            const kws = extractTextKeywords('The Elf warrior met the Orc captain and the AI council.', { level: 'balanced' });
            const texts = kws.map(k => k.text);
            expect(texts).toContain('elf');
            expect(texts).toContain('orc');
            expect(texts).toContain('ai');
        });

        it('BM25Scorer 4x tag boost works with { text, weight } keyword objects', () => {
            const scorer = new BM25Scorer({ fieldBoosting: true });
            scorer.indexDocuments([
                { text: 'A brief note about travelers.', tags: [{ text: 'dragon', weight: 2.0 }] },
                { text: 'A brief note about travelers.', tags: [{ text: 'merchant', weight: 1.5 }] },
            ]);
            expect(scorer.scoreDocument(['dragon'], 0)).toBeGreaterThan(0);
            expect(scorer.scoreDocument(['dragon'], 1)).toBe(0);
        });

        it('applyBM25Scoring (Standard A1) boosts title and keyword tags from metadata', () => {
            const results = [
                { hash: 1, text: 'Unrelated generic text here.', score: 0.6, metadata: { name: 'Nothing', keywords: [] } },
                { hash: 2, text: 'Unrelated generic text here.', score: 0.6, metadata: { name: 'Aether Forge', keywords: [{ text: 'mithril', weight: 2.0 }] } },
            ];
            const scored = applyBM25Scoring(results, 'mithril forge');
            expect(scored[0].hash).toBe(2);
            expect(scored[0].bm25Score).toBeGreaterThan(scored[1].bm25Score);
        });

        it('encodeSparseDocument weights boosted curated keywords (>1.5) higher than default (<=1.5)', () => {
            const sv = encodeSparseDocument({
                text: 'General lore.',
                title: 'Vault',
                keywords: [{ text: 'mithril', weight: 2.0 }, { text: 'auto', weight: 1.5 }],
            });
            const weightOf = (tok) => {
                const pos = sv.indices.indexOf(hashToken(tok));
                return pos >= 0 ? sv.values[pos] : 0;
            };
            expect(weightOf('mithril')).toBe(2);
            expect(weightOf('auto')).toBe(1);
        });

        it('matchChunkKeywords supports optional whole-word matching for lowercase single-word lorebook tags', () => {
            expect(matchChunkKeywords(['dragon', 'silver blade'], [], 'a dragon wields the silver blade', { matchWholeWords: true }))
                .toEqual(['dragon', 'silver blade']);
            // Whole word only: "dragons" does not false-match "dragon"
            expect(matchChunkKeywords(['dragon'], [], 'Tell me about dragons', { matchWholeWords: true }))
                .toEqual([]);
        });

        it('getSemanticWorldInfoEntries boosts entries matching curated lorebook tags', async () => {
            mocks.listing = [{
                registryKey: 'qdrant:vf_lorebook_qdrant_u_eldoria_1',
                collectionId: 'vf_lorebook_qdrant_u_eldoria_1',
                meta: { enabled: true, sourceName: 'Eldoria' },
                isOwn: true,
            }];
            mocks.queryCollection.mockResolvedValue({
                hashes: [1, 2],
                metadata: [
                    { entryUid: 1, text: 'General town description', keywords: [{ text: 'town', weight: 1.5 }], score: 0.72 },
                    { entryUid: 2, text: 'Ancient smithy', keywords: [{ text: 'runeblade', weight: 2.0 }], score: 0.68 },
                ],
            });

            const hits = await getSemanticWorldInfoEntries(['Where can I forge a runeblade?'], [], {
                enabled_world_info: true,
                world_info_threshold: 0.3,
                world_info_top_k: 3,
            });
            expect(hits[0].uid).toBe(2);
            expect(hits[0].keywordMatched).toBe(true);
            expect(hits[0].score).toBeGreaterThan(0.72);
        });

        it('Qdrant updateChunkText preserves title+keywords in sparseVector and updateChunkMetadata re-encodes sparseVector', async () => {
            const fetchMock = vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({ success: true, newHash: 999 }),
                text: async () => '{}',
            });
            global.fetch = fetchMock;
            const qdrant = new QdrantBackend();

            await qdrant.updateChunkText('vf_lorebook_qdrant_u_eldoria_1', 123, 'Updated body text.', { source: 'transformers' }, {
                title: 'Bulwark',
                keywords: [{ text: 'citadel', weight: 2.0 }],
            });
            const textPatchBody = JSON.parse(fetchMock.mock.calls[0][1].body);
            expect(textPatchBody.sparseVector.indices).toContain(hashToken('bulwark'));
            expect(textPatchBody.sparseVector.indices).toContain(hashToken('citadel'));

            await qdrant.updateChunkMetadata('vf_lorebook_qdrant_u_eldoria_1', 123, { keywords: [{ text: 'aegis', weight: 2.0 }] }, { source: 'transformers' }, {
                text: 'Updated body text.',
                title: 'Bulwark',
            });
            const metaPatchBody = JSON.parse(fetchMock.mock.calls[1][1].body);
            expect(metaPatchBody.sparseVector.indices).toContain(hashToken('aegi'));
            expect(metaPatchBody.sparseVector.indices).toContain(hashToken('bulwark'));
        });
    });

    describe('4. Multi-lorebook dedup, live filtering, formatting, rename skip, and backend threshold', () => {
        it('does not drop Lorebook B uid 0 when ST keyword-activated uid 0 from Lorebook A', async () => {
            mocks.listing = [
                { registryKey: 'qdrant:vf_lorebook_qdrant_u_book_a_1', collectionId: 'vf_lorebook_qdrant_u_book_a_1', meta: { enabled: true, sourceName: 'Book A' }, isOwn: true },
                { registryKey: 'qdrant:vf_lorebook_qdrant_u_book_b_2', collectionId: 'vf_lorebook_qdrant_u_book_b_2', meta: { enabled: true, sourceName: 'Book B' }, isOwn: true },
            ];
            mocks.queryCollection
                .mockResolvedValueOnce({ hashes: [1], metadata: [{ entryUid: 0, sourceName: 'Book A', text: 'Book A entry zero', score: 0.85 }] })
                .mockResolvedValueOnce({ hashes: [2], metadata: [{ entryUid: 0, sourceName: 'Book B', text: 'Book B entry zero', score: 0.80 }] });

            const activeFromST = [{ uid: 0, world: 'Book A', content: 'Book A entry zero' }];
            const hits = await getSemanticWorldInfoEntries(['tell me lore'], activeFromST, {
                enabled_world_info: true,
                world_info_threshold: 0.3,
                world_info_top_k: 3,
            });
            expect(hits).toHaveLength(1);
            expect(hits[0].lorebookName).toBe('Book B');
            expect(hits[0].uid).toBe(0);
        });

        it('skips chunks marked enabled: false in Entry Editor', async () => {
            mocks.listing = [{
                registryKey: 'qdrant:vf_lorebook_qdrant_u_eldoria_1',
                collectionId: 'vf_lorebook_qdrant_u_eldoria_1',
                meta: { enabled: true, sourceName: 'Eldoria' },
                isOwn: true,
            }];
            mocks.queryCollection.mockResolvedValue({
                hashes: [1, 2],
                metadata: [
                    { entryUid: 1, text: 'Disabled chunk', enabled: false, score: 0.9 },
                    { entryUid: 2, text: 'Enabled chunk', enabled: true, score: 0.7 },
                ],
            });
            const hits = await getSemanticWorldInfoEntries(['lore'], [], {
                enabled_world_info: true,
                world_info_threshold: 0.3,
                world_info_top_k: 3,
            });
            expect(hits.map(h => h.uid)).toEqual([2]);
        });

        it('overfetches to backfill disabled entries, avoids duplicate # Title, applies context/xmlTag, and enforces token budget in dry run', async () => {
            mocks.listing = [{
                registryKey: 'qdrant:vf_lorebook_qdrant_u_eldoria_1',
                collectionId: 'vf_lorebook_qdrant_u_eldoria_1',
                meta: { enabled: true, sourceName: 'Eldoria' },
                isOwn: true,
            }];
            mocks.books['Eldoria'] = {
                entries: {
                    1: { uid: 1, content: 'Disabled entry', disable: true },
                    2: { uid: 2, content: 'Live content for two.' },
                    3: { uid: 3, content: 'A'.repeat(600) },
                },
            };
            mocks.queryCollection.mockResolvedValue({
                hashes: [1, 2, 3, 4],
                metadata: [
                    { entryUid: 1, sourceName: 'Eldoria', name: 'Off Entry', text: '# Off Entry\nDisabled', score: 0.95 },
                    { entryUid: 2, sourceName: 'Eldoria', name: 'Entry Two', text: '# Entry Two\nStale', context: 'Secret for {{char}}', xmlTag: 'secret', score: 0.85 },
                    { entryUid: 3, sourceName: 'Eldoria', name: 'Huge Entry', text: '# Huge Entry\nHuge', score: 0.75 },
                    // Fallback entry without live match (e.g. uploaded book) that already starts with `# Fallback`
                    { hash: 4, name: 'Fallback', text: '# Fallback\nAlready headed body.', score: 0.70 },
                ],
            });

            // Overfetch asks for topK * 2 = 4 when world_info_top_k = 2
            const res = await runLorebookWIDryRun({
                chat: [{ mes: 'Tell me about Eldoria', is_user: true }],
                testMessage: null,
                settings: {
                    enabled_world_info: true,
                    world_info_threshold: 0.3,
                    world_info_top_k: 2,
                    world_info_max_tokens_inject: 80, // keeps entry 2, drops entry 3 (600 chars = 150 tokens)
                    world_info_respect_entry_disable: true,
                },
            });
            expect(mocks.queryCollection).toHaveBeenCalledWith(
                'qdrant:vf_lorebook_qdrant_u_eldoria_1',
                expect.any(String),
                4,
                expect.any(Object),
                expect.any(Object),
            );
            expect(res.entryCount).toBe(1);
            expect(res.injectionText).toContain('<secret>');
            expect(res.injectionText).toContain('[Secret for Lyra]');
            expect(res.injectionText).toContain('# Entry Two\nLive content for two.');
            expect(res.injectionText).not.toContain('Disabled entry');

            // Verify no duplicate `# Fallback` heading on fallback vector text
            mocks.queryCollection.mockResolvedValue({
                hashes: [4],
                metadata: [{ hash: 4, name: 'Fallback', text: '# Fallback\nAlready headed body.', score: 0.9 }],
            });
            const fallbackRes = await runLorebookWIDryRun({
                chat: [{ mes: 'Fallback test', is_user: true }],
                testMessage: null,
                settings: { enabled_world_info: true, world_info_threshold: 0.3, world_info_top_k: 2 },
            });
            expect(fallbackRes.injectionText).toContain('# Fallback\nAlready headed body.');
            expect(fallbackRes.injectionText).not.toContain('# Fallback\n# Fallback');
        });

        it('detectLorebookRenames skips uploaded standalone file lorebooks', async () => {
            const mismatches = await detectLorebookRenames([
                { id: '1', name: 'Eldoria', sourceName: 'Eldoria', sourceType: 'select' },
                { id: '2', name: 'UploadedBook', sourceName: 'UploadedBook', sourceType: 'file' },
                { id: '3', name: 'RenamedBook', sourceName: 'RenamedBook', sourceType: 'select' },
            ]);
            expect(mismatches.map(m => m.sourceName)).toEqual(['RenamedBook']);
        });

        it('isLorebookVectorized avoids substring false positives (World vs My_World_2)', () => {
            const settings = {
                vectfox_collection_registry: ['qdrant:vf_lorebook_qdrant_user_my_world_2_1700000000000'],
            };
            expect(isLorebookVectorized('My World 2', settings)).toBe(true);
            expect(isLorebookVectorized('World', settings)).toBe(false);
        });

        it('StandardBackend.queryCollection honors explicit thresholdOverride over global score_threshold', async () => {
            const fetchMock = vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({ results: [] }),
                text: async () => '{}',
            });
            global.fetch = fetchMock;
            const std = new StandardBackend();
            std.pluginAvailable = true;

            await std.queryCollection('vf_lorebook_standard_u_eldoria_1', 'dragons', 3, {
                source: 'transformers',
                score_threshold: 0.65,
            }, null, 0.25);

            const body = JSON.parse(fetchMock.mock.calls[0][1].body);
            expect(body.threshold).toBe(0.25);
        });
    });

    describe('5. Option 1: Book-wide TF-IDF, multi-word phrase extraction & template-label stripping', () => {
        it('strips card template field labels while preserving values and real entity lines', () => {
            const raw = [
                '# High Inquisitor Vane',
                'Appearance: Tall scarred figure in crimson robes.',
                '- **Personality**: Cold, calculating, obsessed with relics.',
                '## Backstory',
                'Silver Spire: Ancient citadel where Vane trained.',
                '外貌：銀髮紅瞳的劍士',
            ].join('\n');

            const stripped = stripTemplateFieldLabels(raw);
            expect(stripped).not.toContain('Appearance:');
            expect(stripped).not.toContain('Personality');
            expect(stripped).not.toContain('## Backstory');
            expect(stripped).not.toContain('外貌：');
            // Preserves values and non-template `Entity: desc` lines
            expect(stripped).toContain('Tall scarred figure in crimson robes.');
            expect(stripped).toContain('Cold, calculating, obsessed with relics.');
            expect(stripped).toContain('Silver Spire: Ancient citadel where Vane trained.');
            expect(stripped).toContain('銀髮紅瞳的劍士');
        });

        it('extracts multi-word headings, bold concepts, and capitalized entities without template headings', () => {
            const text = [
                '# Order of Ash',
                '## Personality',
                'The Silver Spire guards the **Blood Moon** relic against High Inquisitor Vane.',
            ].join('\n');
            const { phrases } = extractKeyPhrases(text, new Set(['the', 'against']));
            expect(phrases.has('order of ash')).toBe(true);
            expect(phrases.has('blood moon')).toBe(true);
            expect(phrases.has('silver spire')).toBe(true);
            expect(phrases.has('high inquisitor vane')).toBe(true);
            expect(phrases.has('personality')).toBe(false);
        });

        it('down-weights world-global terms across a lorebook while elevating entry-specific terms and phrases', () => {
            const entries = [
                { uid: 0, comment: 'Glassworks District', content: 'Appearance: Shimmering kilns in the Empire. Magic fuels every furnace for obsidian glassblowing at the **Molten Arch**.' },
                { uid: 1, comment: 'Sunken Crypt', content: 'Backstory: Beneath the Empire, dark magic sustains the bone necromancer of the Whispering Vault.' },
                { uid: 2, comment: 'Sky Harbor', content: 'Description: Airships of the Empire dock here using magic sails and brass compasses.' },
                { uid: 3, comment: 'Herbalist Row', content: 'Overview: Merchants in the Empire trade magic tinctures, moonpetal alchemy, and poultices.' },
                { uid: 4, comment: 'Iron Barracks', content: 'Details: Soldiers of the Empire train with magic halberds and siege rams.' },
                { uid: 5, comment: 'Astral Observatory', content: 'Notes: Scholars of the Empire chart magic eclipses through crystal astrolabes.' },
            ];

            const corpusStats = buildCorpusDocumentFrequencies(entries);
            expect(corpusStats.totalDocs).toBe(6);
            expect(corpusStats.df.get('empir') || corpusStats.df.get('empire')).toBe(6);
            expect(corpusStats.df.get('magic')).toBe(6);

            const kws = extractCorpusKeywords(`# ${entries[0].comment}\n${entries[0].content}`, {
                level: 'balanced',
                corpusStats,
                title: entries[0].comment,
            });
            const texts = kws.map(k => k.text);

            // Multi-word heading & bold phrases captured
            expect(texts).toContain('glassworks district');
            expect(texts).toContain('molten arch');
            // Entry-specific distinctive terms present
            expect(texts.some(t => t.includes('glassblow') || t === 'obsidian' || t === 'kilns')).toBe(true);
            // Template label stripped
            expect(texts).not.toContain('appearance');
            // World-global terms ("empire", "magic") ranked below entry-specific terms (or dropped)
            const empireKw = kws.find(k => k.text === 'empire');
            const obsidianKw = kws.find(k => k.text === 'obsidian');
            if (empireKw && obsidianKw) {
                expect(obsidianKw.weight).toBeGreaterThan(empireKw.weight);
            }
        });

        it('enrichChunks automatically applies book-wide TF-IDF and phrase extraction for lorebooks', () => {
            const entries = [
                { uid: 1, comment: 'Silver Spire', key: ['citadel'], content: 'Personality: Stoic mages in the Empire guard the **Aetherium Core**.' },
                { uid: 2, comment: 'Red Harbor', key: ['port'], content: 'Backstory: Pirates in the Empire smuggle saffron spice.' },
                { uid: 3, comment: 'Ash Desert', key: ['dunes'], content: 'Description: Nomads in the Empire cross volcanic dunes.' },
                { uid: 4, comment: 'Frost Citadel', key: ['glacier'], content: 'Overview: Wardens in the Empire patrol glacial walls.' },
                { uid: 5, comment: 'Jade Market', key: ['bazaar'], content: 'Notes: Artisans in the Empire carve emerald lanterns.' },
                { uid: 6, comment: 'Sun Temple', key: ['shrine'], content: 'History: Priests in the Empire tend solar braziers.' },
            ];
            const prepared = prepareLorebookContent({ entries }, { strategy: 'per_entry' });
            const chunks = prepared.text.map((t, i) => ({ text: t, metadata: { entryIndex: i } }));
            const enriched = enrichChunks(chunks, 'lorebook', { name: 'Eldoria' }, { keywordLevel: 'balanced' }, prepared, {});

            const spireTags = enriched[0].keywords.map(k => k.text);
            expect(spireTags).toContain('citadel');
            expect(spireTags).toContain('silver spire');
            expect(spireTags).toContain('aetherium core');
            expect(spireTags).not.toContain('personality');
        });
    });
});
