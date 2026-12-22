/**
 * Regression tests for ChunkBase & Lorebook retrieval / activation / settings fixes:
 *   1. applyThresholdFilter: Qdrant native RRF scores (>0.1, e.g. 0.167–0.50) on
 *      Similharity <3.4.0 and Standard client-side hybrid cosine vectorScore preservation.
 *   2. rearrangeChat dryRun + testMessage: collection activation triggers & chunk
 *      conditions see testMessage, debugData.stages.injected is populated on dryRun,
 *      and allDuplicates is only true when chunks were actually dedup-skipped.
 *   3. Settings aliasing & UI sync guards: index.js aliases settings directly to
 *      extension_settings.vectfox (preventing UI Object.assign from clobbering
 *      newly vectorized collection locks), and ui-manager.js updates the real
 *      #VectFox_threshold_value DOM ID.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, beforeEach, vi } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const mockState = vi.hoisted(() => ({
    extension_settings: { vectfox: { collections: {}, vectfox_collection_registry: [] } },
    chat: [],
    chatId: 'chat-1',
    characterId: 0,
    characters: [{ avatar: 'Hollis.png', name: 'Hollis' }],
    lastDebugData: null,
    queryCollection: vi.fn(),
    embedQueryOnce: vi.fn(),
}));

vi.mock('../../../../extensions.js', () => ({
    extension_settings: mockState.extension_settings,
    getContext: vi.fn(() => ({
        chat: mockState.chat,
        chatId: mockState.chatId,
        characterId: mockState.characterId,
        characters: mockState.characters,
        name1: 'Marcus',
        name2: 'Hollis',
        groupId: null,
    })),
}));

vi.mock('../../../../../script.js', () => ({
    getCurrentChatId: vi.fn(() => mockState.chatId),
    is_send_press: false,
    setExtensionPrompt: vi.fn(),
    substituteParams: vi.fn(s => s),
    extension_prompts: {},
    saveSettingsDebounced: vi.fn(),
    chat_metadata: { integrity: 'uuid-test-1' },
    characters: mockState.characters,
    getRequestHeaders: vi.fn(() => ({})),
    eventSource: { on: vi.fn() },
    event_types: {},
}));

vi.mock('../../../../utils.js', () => ({
    getStringHash: vi.fn(str => {
        let h = 0;
        for (let i = 0; i < String(str).length; i++) {
            h = ((h << 5) - h + String(str).charCodeAt(i)) | 0;
        }
        return h;
    }),
}));

vi.mock('../core/core-vector-api.js', () => ({
    getSavedHashes: vi.fn(async () => []),
    queryCollection: (...args) => mockState.queryCollection(...args),
    embedQueryOnce: (...args) => mockState.embedQueryOnce(...args),
}));

vi.mock('../backends/backend-manager.js', () => ({
    isBackendAvailable: vi.fn(async () => true),
    getBackend: vi.fn(),
    getBackendForCollection: vi.fn(),
}));

vi.mock('../core/progress.js', () => ({
    progressTracker: {
        show: vi.fn(),
        updateProgress: vi.fn(),
        complete: vi.fn(),
        addError: vi.fn(),
    },
}));

vi.mock('../core/search-debug-data.js', () => ({
    createDebugData: () => ({
        query: '',
        stages: { initial: [], afterThreshold: [], afterConditions: [], afterGroups: [], injected: [] },
        stats: {},
        traces: [],
        fates: {},
    }),
    setLastSearchDebug: vi.fn(data => {
        mockState.lastDebugData = data;
    }),
    addTrace: vi.fn(),
    recordChunkFate: vi.fn(),
}));

import { rearrangeChat } from '../core/chat-vectorization.js';
import { applyThresholdFilter } from '../core/chunk-selection.js';
import { setCollectionMeta } from '../core/collection-metadata.js';

describe('applyThresholdFilter', () => {
    const mkDebug = () => ({ traces: [], fates: {} });

    it('passes chunks with server-side cosineFloorApplied regardless of RRF score', () => {
        const chunks = [
            { hash: 1, score: 0.25, cosineFloorApplied: true, hybridSearch: true, metadata: { nativeSparse: true } },
            { hash: 2, score: 0.03, cosineFloorApplied: true, hybridSearch: true, metadata: { nativeSparse: true } },
        ];
        const out = applyThresholdFilter(chunks, 0.58, mkDebug());
        expect(out.map(c => c.hash)).toEqual([1, 2]);
    });

    it('does not drop Qdrant native RRF scores (>0.1, e.g. 0.167–0.50) on older Similharity <3.4.0 without cosineFloorApplied', () => {
        const chunks = [
            { hash: 1, score: 0.50, hybridSearch: true, cosineFloorApplied: false, metadata: { nativeSparse: true } },
            { hash: 2, score: 0.333, hybridSearch: true, cosineFloorApplied: false, metadata: { nativeSparse: true } },
            { hash: 3, score: 0.167, hybridSearch: true, cosineFloorApplied: false, metadata: { nativeSparse: true } },
            { hash: 4, score: 0, hybridSearch: true, cosineFloorApplied: false, metadata: { nativeSparse: true } },
        ];
        const out = applyThresholdFilter(chunks, 0.58, mkDebug());
        expect(out.map(c => c.hash)).toEqual([1, 2, 3]);
    });

    it('uses cosine vectorScore on Standard client-side hybrid so RRF 0.55x compression does not double-drop passing hits', () => {
        const chunks = [
            // Vector-only hit: cosine 0.72 compressed by RRF to 0.396 — must pass 0.58 threshold
            { hash: 10, score: 0.396, vectorScore: 0.72, hybridSearch: true, metadata: {} },
            // Low cosine hit: both score and vectorScore below 0.58 — must be dropped
            { hash: 11, score: 0.25, vectorScore: 0.42, hybridSearch: true, metadata: {} },
        ];
        const out = applyThresholdFilter(chunks, 0.58, mkDebug());
        expect(out.map(c => c.hash)).toEqual([10]);
    });

    it('filters non-hybrid chunks normally against threshold', () => {
        const chunks = [
            { hash: 20, score: 0.65, metadata: {} },
            { hash: 21, score: 0.40, metadata: {} },
        ];
        const out = applyThresholdFilter(chunks, 0.58, mkDebug());
        expect(out.map(c => c.hash)).toEqual([20]);
    });
});

describe('rearrangeChat dryRun + testMessage fixes', () => {
    beforeEach(() => {
        mockState.extension_settings.vectfox = {
            collections: {},
            vectfox_collection_registry: [],
        };
        mockState.chat = [
            { mes: 'Just chatting about the weather today.', is_user: true, name: 'Marcus' },
            { mes: 'Yes, nice clear skies.', is_user: false, name: 'Hollis' },
        ];
        mockState.lastDebugData = null;
        mockState.queryCollection.mockReset();
        mockState.embedQueryOnce.mockReset();
        mockState.embedQueryOnce.mockResolvedValue([0.1, 0.2, 0.3]);
        globalThis.window = globalThis.window || {};
    });

    it('activates trigger-based ChunkBase collections when testMessage matches the trigger keyword and populates debugData.stages.injected', async () => {
        const key = 'qdrant:vf_document_qdrant_marcus_settlement_123';
        mockState.extension_settings.vectfox.vectfox_collection_registry = [key];
        // Trigger-only collection (NOT locked to character or chat)
        setCollectionMeta(key, {
            enabled: true,
            triggers: ['Completionists'],
            triggerMatchMode: 'any',
            triggerScanDepth: 5,
            lockedToCharacterIds: [],
            lockedToChatIds: [],
        });

        mockState.queryCollection.mockResolvedValue({
            hashes: [101],
            metadata: [{
                hash: 101,
                text: 'Completionists (organization)\nA faction of androids.',
                score: 0.50,
                hybridSearch: true,
                nativeSparse: true,
                cosineFloorApplied: true,
            }],
        });

        const settings = {
            vector_backend: 'qdrant',
            top_k: 6,
            max_injected_chunks: 12,
            score_threshold: 0.58,
            query: 3,
            deduplication_depth: 6,
            position: 1,
            depth: 4,
            rag_xml_tag: 'VectFoxMemory',
            enabled_world_info: false,
        };

        const result = await rearrangeChat(mockState.chat, settings, 'normal', {
            dryRun: true,
            testMessage: 'Who are the Completionists?',
        });

        expect(mockState.queryCollection).toHaveBeenCalledTimes(1);
        expect(result.chunkCount).toBe(1);
        expect(result.injectionText).toContain('Completionists');
        expect(mockState.lastDebugData?.stages?.injected).toHaveLength(1);
        expect(mockState.lastDebugData?.stats?.actuallyInjected).toBe(1);
    });

    it('reports allDuplicates: false when 0 chunks matched (not falsely blaming dedup)', async () => {
        const key = 'qdrant:vf_document_qdrant_marcus_settlement_456';
        mockState.extension_settings.vectfox.vectfox_collection_registry = [key];
        setCollectionMeta(key, {
            enabled: true,
            lockedToCharacterIds: ['Hollis.png'],
        });

        mockState.queryCollection.mockResolvedValue({ hashes: [], metadata: [] });

        const settings = {
            vector_backend: 'qdrant',
            top_k: 6,
            score_threshold: 0.58,
            query: 3,
            deduplication_depth: 6,
            position: 1,
            depth: 4,
            enabled_world_info: false,
        };

        const result = await rearrangeChat(mockState.chat, settings, 'normal', {
            dryRun: true,
            testMessage: 'unrelated query',
        });

        expect(result.chunkCount).toBe(0);
        expect(result.allDuplicates).toBe(false);
    });
});

describe('Settings aliasing & UI threshold label sync regression guards', () => {
    it('index.js aliases settings directly to extension_settings.vectfox without cloning collections', () => {
        const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf-8');
        expect(src).toMatch(/settings\s*=\s*extension_settings\.vectfox;/);
        expect(src).not.toMatch(/collections:\s*\{\s*\.\.\.defaultSettings\.collections/);
    });

    it('ui-manager.js updates #VectFox_threshold_value (not #VectFox_score_threshold_value) when syncing presets', () => {
        const src = fs.readFileSync(path.join(ROOT, 'ui/ui-manager.js'), 'utf-8');
        expect(src).not.toContain('#VectFox_score_threshold_value');
        expect(src).toContain("$('#VectFox_threshold_value').text(scoreThresh.toFixed(2))");
    });
});
