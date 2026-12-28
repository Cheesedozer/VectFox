/**
 * ============================================================================
 * VECTFOX - ADVANCED RAG SYSTEM
 * ============================================================================
 * Entry point - lean and clean
 * All logic is in separate modules - see project guidelines
 *
 * @author Kritblade
 * ============================================================================
 */

import {
    eventSource,
    event_types,
    extension_prompt_types,
} from '../../../../script.js';
import {
    ModuleWorkerWrapper,
    extension_settings,
    getContext,
} from '../../../extensions.js';
import { debounce } from '../../../utils.js';
import { debounce_timeout } from '../../../constants.js';

// VectFox modules - Core
import { synchronizeChat, rearrangeChat, vectorizeAll } from './core/chat-vectorization.js';
import { startTurn } from './core/generation-turn.js';
import { migrateOldEnabledKeys, migrateLegacyCharacterLocks } from './core/collection-metadata.js';
import { discoverAtStartup, cleanupCorruptedCollections } from './core/collection-loader.js';
import { migrateLegacyApiKeys } from './core/api-keys.js';
import { migrateRemovedProviderSettings } from './core/providers.js';
import AsyncUtils from './utils/async-utils.js';

// VectFox modules - UI
import { applyAppearance } from './ui/console/appearance.js';
import { mountCard } from './ui/console/card.js';
import { renderSettings, refreshAutoSyncCheckbox } from './ui/ui-manager.js';
import { openDiagnosticsModal } from './ui/diagnostics.js';
import { progressTracker } from './ui/progress-tracker.js';
import { askAboutRenamedLorebooks } from './ui/lorebook-rename-popup.js';
import { initializeWorldInfoIntegration, injectSemanticLorebook } from './core/world-info-integration.js';
import { installLorebookInvalidationHook } from './core/lorebook-invalidation.js';
import { CJK_TOKENIZER_MODES, setCjkTokenizerMode, ensureJiebaTokenizerLoaded, ensureJiebaTwLoaded } from './core/bm25-scorer.js';

// VectFox modules - Cotton-Tales Integration
import './core/emotion-classifier.js'; // Exposes window.VectFoxEmotionClassifier
import { log } from './core/log.js';
import { migrateDefaultMinSimilarity } from './core/presets.js';
import { getSettings, installSettingsUnloadFlush } from './core/settings-store.js';
import { confirmDialog } from './ui/popup-dialogs.js';

// SillyTavern display label — NOT the settings key. For settings, use 'vectfox' (lowercase).
const MODULE_NAME = 'VectFox';

/**
 * Returns a calibrated dense cosine similarity floor for known embedding models.
 * Different embedding models have very different baseline cosine distributions
 * (Gemini Embedding 2 sits ~0.55-0.85; Qwen3 Embedding sits ~0.35-0.75).
 * @param {string} modelId
 * @returns {number}
 */
export function recommendedMinSimilarityForModel(modelId) {
    const id = String(modelId || '').toLowerCase();
    if (id.includes('gemini-embedding-2')) return 0.60;
    if (id.includes('qwen3-embedding')) return 0.45;
    return 0;
}

// Default settings
const defaultSettings = {
    // Core vector settings
    source: 'transformers',
    vector_backend: 'standard', // Backend: 'standard' (ST Vectra, needs no setup) | 'qdrant'
    qdrant_host: 'localhost',
    qdrant_port: 6333,
    qdrant_url: '',
    // Qdrant API key: stored in ST's secret_state custom slot 'api_key_qdrant'
    // post-2026-05-26 migration. NOT in defaults — keeping it here would cause
    // the Object.assign re-introduction loop documented on the vLLM keys. The
    // Similharity plugin reads the slot server-side; the UI presence indicator
    // round-trips via /api/plugins/similharity/qdrant/key-status. Migration
    // drains any legacy settings.qdrant_api_key plaintext on first load.
    // Reader: core/api-keys.js::getQdrantApiKey (transition-fallback only),
    // core/api-keys.js::fetchQdrantApiKeyPresence (canonical presence check).
    qdrant_use_cloud: false,
    qdrant_multitenancy: false, // Use single collection with content_type field instead of separate collections
    ollama_alt_endpoint_url: '',
    ollama_use_alt_endpoint: false,
    // ollama_api_key removed 2026-05-26: ST has no SECRET_KEYS.OLLAMA and no
    // ollama auth path in additional-headers.js — the field was dead code on
    // both sides. Migration in core/api-keys.js drains-and-deletes any
    // leftover plaintext from settings.json on first load post-upgrade.
    vllm_alt_endpoint_url: '',
    vllm_use_alt_endpoint: false,
    rate_limit_calls: 60,
    rate_limit_interval: 60, // seconds

    // VEC-6: Batch insert optimization
    insert_batch_size: 32, // Chunks per insert batch (32 keeps remote embedding API batches reliable)
    document_glossary_injection: true, // Document content type only: prepend "Full Name (ACRONYM)" definitions to chunks that reference a bare acronym without it. See core/glossary-extractor.js.
    openrouter_model: 'google/gemini-embedding-2',
    // OpenRouter key: stored in SECRET_KEYS.OPENROUTER (ST's shared slot, not in
    // defaults). Reader: core/api-keys.js::getOpenRouterApiKey. The legacy
    // plaintext slot used to live here as `openrouter_api_key: ''` but kept
    // re-appearing in settings.json — every UI handler does
    // Object.assign(extension_settings.vectfox, settings) which would re-add
    // any default-declared empty field after migrateLegacyApiKeys() deleted it.
    ollama_model: 'mxbai-embed-large',
    ollama_keep: false,
    vllm_model: '',
    // vLLM key: stored in ST's SECRET_KEYS.CUSTOM (chat-side, via
    // chat_completion_source: 'custom' proxy) AND SECRET_KEYS.VLLM
    // (embedding-side, via ST's vector handler). Dual-write from VectFox UI
    // preserves the "one shared key" UX. NO plaintext field in settings.json
    // post-2026-05-26. Migration drains any legacy `vllm_api_key` plaintext
    // into both slots on first load. Reader: core/api-keys.js::getCustomApiKey
    // (presence/masked-value indicator only; real key lives server-side).

    // Retrieval & injection settings
    depth: 4,
    position: extension_prompt_types.IN_CHAT,
    min_chat_length: 0, // Minimum number of messages in chat before injection starts (0 = no minimum)
    // Number of top results to retrieve from vector DB (top-K)
    top_k: 6,
    max_injected_chunks: 12,   // Most ChunkBase chunks injected per generation across all collections (0 = no limit)
    chunkbase_max_tokens_inject: 3000, // Soft token budget for ChunkBase injection (0 = unlimited)
    retrieval_popup_on_start: false,   // Show popup when retrieval starts
    retrieval_popup_on_result: false,  // Show popup with number of retrieved results
    query: 3,
    score_threshold: 0.25,

    // Deduplication settings
    // Recent-context skip: drop candidate events whose source_window_end falls within
    // the last N messages of the chat (already visible in raw chat context).
    deduplication_depth: 6,

    // Keyword scoring method for retrieval (standard backend only; ignored when native hybrid active)
    keyword_scoring_method: 'hybrid', // 'bm25' (fast re-rank of ANN top-K) | 'hybrid' (candidate-limited hybrid fusion over expanded vector results)

    // BM25 parameters
    bm25_k1: 1.5,  // Term frequency saturation (1.2-2.0 typical)
    bm25_b: 0.75,  // Length normalization (0-1, 0.75 typical)
    // IDF source for client-side BM25 (A1/A2 paths only — A3/Qdrant always uses corpus IDF).
    // true  → df values computed once per session over the full collection (cached, ~700ms
    //         cold build for ~1.4k chunks, then sub-ms lookups). Rare-term IDF stays accurate.
    // false → df values computed only over the ANN candidate set per query (no build cost).
    //         Rare terms can look common locally → discrimination is weaker for rare-term queries.
    // Measured cost on a 1394-chunk Traditional Chinese collection: 674 ms cold build,
    // 210 ms of which is main-thread tokenize. Memory: ~400 KB cached df map per collection.
    // Note: this is "corpus IDF *weights*", not "corpus *search*". BM25 still scores only
    // the ANN top-K candidates — the toggle does not expand retrieval recall.
    bm25_use_corpus_idf: true,

    // Query keyword budget for retrieval (A1 and A2 paths)
    hybrid_keyword_level: 'balance', // 'minimal' (30) | 'balance' (50) | 'maximum' (70)

    // Keyword extraction level for INGESTION (chat history vectorization) — not retrieval
    keyword_extraction_level: 'balanced', // 'off', 'minimal', 'balanced', 'aggressive'

    // Main LLM: EventBase extraction; Agent Mode and Auto-Reformat inherit it
    summarize_provider: 'openrouter', // 'openrouter', 'vllm'
    // summarize_openrouter_api_key and summarize_vllm_api_key are NOT in
    // defaults — they're legacy plaintext fields drained by
    // migrateLegacyApiKeys() into SECRET_KEYS.OPENROUTER and
    // SECRET_KEYS.CUSTOM (chat-side) + SECRET_KEYS.VLLM (embedding-side)
    // respectively. Keeping them here would cause the same Object.assign
    // re-introduction loop documented above on the embedding-side keys.
    // Readers: core/api-keys.js helpers.
    summarize_model: '',              // Shared LLM model ID (e.g. 'anthropic/claude-haiku-5.5')
    summarize_vllm_url: '',           // Shared vLLM base URL (e.g. 'http://localhost:8000')

    // Hybrid Search fusion settings.
    // A1 (BM25 re-rank, Vectra) reads hybrid_fusion_method/weights when invoked via A2 client-side hybrid.
    // A3 (Qdrant native sparse + RRF) ignores them — fusion is server-side via Qdrant /points/query.
    hybrid_fusion_method: 'rrf',        // 'rrf' (Reciprocal Rank Fusion) or 'weighted' — A2 only
    hybrid_vector_weight: 0.5,          // Weight for vector scores (0-1) — A2 weighted mode only
    hybrid_text_weight: 0.5,            // Weight for text/BM25 scores (0-1) — A2 weighted mode only
    hybrid_rrf_k: 60,                   // RRF constant — A2 only (Qdrant uses its own default)
    hybrid_native_prefer: true,         // KEPT (no UI): A3 vs A2 selector for backends that support both. Default = prefer native.

    // RAG Prompt Context (Global level)
    // Wraps ALL injected content with context prompts and/or XML tags
    rag_context: '',      // Natural language context shown before all RAG content
    rag_xml_tag: 'VectFoxMemory',      // XML tag to wrap all RAG content (e.g., "retrieved_context")

    // Collection-level metadata (managed by collection-metadata.js)
    collections: {},

    // Collection registry (list of known collection IDs)
    vectfox_collection_registry: [],

    // World Info Integration
    enabled_world_info: false,          // Enable semantic WI activation
    world_info_threshold: 0.3,          // Score threshold for WI activation
    world_info_top_k: 3,                // Max entries to activate per lorebook
    world_info_query_depth: 3,          // Recent messages to use for query
    world_info_max_tokens_inject: 1500, // Soft token budget for semantic WI injection (0 = unlimited)
    world_info_retrieval_popup: false,  // Show popup toast when WI lorebook entries are retrieved
    world_info_respect_entry_disable: true, // Drop semantic hits whose live lorebook entry is disabled
    auto_reindex_invalidated_lorebooks: true, // Auto re-vectorize lorebooks when a writer extension reports changes (vectfox_invalidateLorebook)

    // Keyword Extraction
    custom_stopwords: '',               // Custom stopwords (comma-separated)
    cjk_tokenizer_mode: CJK_TOKENIZER_MODES.intl, // intl | jieba | jieba_tw | tiny_segmenter

    // EventBase workflow
    // Legacy fields (eventbase_provider, eventbase_model, eventbase_openrouter_api_key,
    // eventbase_vllm_url, eventbase_vllm_api_key) were unified into the Core
    // `summarize_*` keys. The init block below copies any leftover values from
    // those fields into `summarize_*` then deletes them, so they no longer
    // need defaults here. Pre-existing installs that already had values move
    // forward cleanly; new installs never see the fields at all.
    eventbase_temperature: 0.2,
    eventbase_max_tokens: 4096,
    eventbase_timeout_ms: 60000,
    eventbase_window_size: 4,                     // Chat messages per backfill extraction window
    eventbase_window_overlap: 0,                  // Window overlap to avoid edge cuts
    // Per-chat marker: auto-sync only processes windows whose start >= marker.
    // Stamped at "max(source_window_end across existing events) + 1" when auto-sync
    // is enabled on a non-empty collection, or at current chat length when collection
    // is empty. Prevents the windowFingerprint cache from triggering a full re-extraction
    // when the user changes window_size before enabling auto-sync.
    // Keyed by chat UUID.
    eventbase_autosync_start_marker: {},
    eventbase_vectorization_tip: {},              // chatUUID -> number (max source_window_end + 1)
    eventbase_failed_windows: {},                 // chatUUID -> [{ hashes, tries }]: windows a later run must retry
    eventbase_no_events_yet: {},                  // chatUUID -> true while extracted windows have produced no events
    eventbase_autosync_window_turns: 1,           // Auto-sync window in turns (1 turn = 2 messages)
    eventbase_inject_last_n_enabled: false,       // Inject last N EventBase summaries chronologically every turn
    eventbase_inject_last_n_count: 10,            // Number of recent turn summaries to inject (1-30)
    // Per-chat record of the window_size that was last used for a successful extraction
    // run. Keyed by chat UUID.
    eventbase_last_used_window_size: {},
    eventbase_min_importance_store: 4,            // Drop events below this importance before storing
    eventbase_max_events_per_window: 3,           // Hard cap on events returned per LLM call
    eventbase_retrieval_top_k: 8,                 // Events to retrieve per generation
    eventbase_retrieval_min_importance: 1,        // Minimum importance for retrieval
    eventbase_min_similarity: null,               // Relevance floor: min cosine similarity between query and event (null = recommended for the embedding model, 0 = off)
    eventbase_min_similarity_auto_migrated: true, // See migrateDefaultMinSimilarity
    eventbase_injection_format: 'compact',        // Injection format: 'compact' (chronological), 'densetext', or 'jsonarray'
    eventbase_max_tokens_inject: 1500,            // Soft token budget for EventBase injection (0 = unlimited)
    eventbase_autosync_popup: false,              // Show popup toast when auto-sync extraction runs
    autosync_show_progress_modal: false,          // Show progress modal popup during auto-sync (default: silent)
    // ─── VectFox window (ui/console/appearance.js) ──────────────────────
    ui_preset: null,                              // The preset picked last; "Changed" in Settings compares with it
    ui_theme: 'own',                              // 'own' | 'host' (the host's colours and font)
    ui_motion: null,                              // 'full' | 'reduced' | 'off' (null = off when the device asks for less motion, else full)
    // ─── Logging (core/log.js) ──────────────────────────────────────────
    // Verbosity dropdown — single noise floor for the whole pipeline.
    // 'off' (default) | 'lifecycle' | 'verbose' | 'trace'. Errors/warnings
    // always fire regardless.
    debug_verbosity: 'off',
    // Orthogonal per-subsystem deep-dives, independent of debug_verbosity.
    // Keys must match LOG_DOMAINS in core/log.js. All default off.
    debug_domain: {
        raw_llm: false,     // per-window raw LLM text + parser candidate dumps
        qdrant: false,      // native hybrid keyword/fusion diagnostics
        injection: false,   // Chunk Path: what got injected, where, why
        agent: false,       // agent-mode planner / per-query hits
    },
    vector_group_embedding_call: true,           // Path-agnostic insert toggle. true = legacy batched POST (1 POST per batch, cheaper, default — proven safe in production wire conditions when paired with hedge). false = parallel-split (1 POST per item, failure-contained, but N× the connection surface area which can amplify upstream routing stalls). Affects every call to insertVectorItems (EventBase ingestion AND content/document vectorization).
    vector_hedge_after_ms: 20000,                // 0 = hedge disabled. Default 20000 (20s) fires a duplicate request when an embedding POST hasn't returned by the threshold; race-first-wins. Helps multi-upstream gateways (OpenRouter, SiliconFlow via vllm slot) recover from connection-level routing stalls in seconds instead of 120s. Skipped for local providers (ollama/transformers).
    eventbase_disable_pipeline: false,           // false = pipelined extract↔insert (default, ~35% faster). true = serial (each batch finishes embedding before the next starts extracting; safer on slower vector DB backends). Read-site (eventbase-workflow.js) treats anything except explicit true as pipelined.
    eventbase_custom_prompt: '',                  // Custom extraction prompt (empty = use built-in default)
    // Re-rank weights (sum is normalized to 1.0 at runtime)
    eventbase_rerank_w_cosine: 0.65,
    eventbase_rerank_w_importance: 0.20,
    eventbase_rerank_w_persist: 0.00,
    eventbase_rerank_w_recency: 0.15,

    // Anchor boost: flat additive bonus when an event's keyword appears verbatim
    // in the user's last message. Rescues historically-distant events the user
    // explicitly asks about. Slider 0.00-0.50. 0 = disabled.
    eventbase_anchor_boost: 0.15,
    // Dedup temporal proximity: events N or more messages apart are treated as
    // distinct (kept). Slider 0-200, default 10. 0 = dedup fully disabled;
    // 10 catches same-window duplicates plus near-adjacent extraction artifacts
    // (windows 0-9 apart) while keeping genuinely distinct scenes 10+ msgs away.
    eventbase_dedup_window_gap: 10,

    // Native rerank: push importance filter + dedup-depth filter + weighted-sum
    // scoring into Qdrant via a formula query, in the same /query call as the
    // dense+sparse RRF hybrid. A3 (Qdrant) only — Standard backend ignores this.
    // Requires Qdrant 1.13+; falls back gracefully to the JS re-rank pipeline when
    // the route returns an error.
    eventbase_native_rerank: true,

    // ─── AgentMode (Agentic Retrieval) ──────────────────────────────────
    // Optional LLM planner step that consumes pre-search candidates plus
    // recent chat context and emits 1-4 follow-up queries which fan out in
    // parallel against Qdrant. Purely additive — never replaces the existing
    // flow. A3 (Qdrant) only.
    agentic_retrieval_enabled: false,                  // Master toggle (default OFF)
    agentic_gate_enabled: true,                        // Skip planner on short/trivial turns when pre-search is already strong
    agentic_retrieval_provider: '',                    // '' → inherit summarize_provider
    agentic_retrieval_model: '',                       // '' → inherit summarize_model
    // agentic_retrieval_openrouter_api_key and agentic_retrieval_vllm_api_key
    // are NOT in defaults — same Object.assign re-introduction reason as the
    // other legacy *_api_key slots above. Migration drains them into
    // SECRET_KEYS.OPENROUTER and SECRET_KEYS.CUSTOM + SECRET_KEYS.VLLM
    // (dual-write for vLLM, see embedding/chat split in api-keys.js header).
    agentic_retrieval_vllm_url: '',                    // '' → inherit summarize_vllm_url
    agentic_retrieval_chat_depth: 3,                   // # of past chat turns sent to planner (slider 1-10)
    agentic_retrieval_candidates_to_show: 12,          // Pre-search slice shown to planner (slider 5-20)
    agentic_retrieval_max_queries: 4,                  // Hard ceiling on planner output (slider 1-4)
    agentic_retrieval_timeout_ms: 30000,               // Planner LLM call timeout (matches summarize default; some models need >5s)
    agentic_filters_enabled: true,                     // Apply planner-emitted *_any / importance_gte filters (Phase 1.5)

    // ─── Auto-Reformat (Document/URL/Wiki) ──────────────────────────────
    // Optional, per-session LLM pass offered in Vectorize Content for
    // Document/URL/Wiki sources. Reads the source, classifies content into
    // named-entity vs. topic/lore records via a self-tagged schema, and
    // emits the final chunks directly (bypassing the mechanical strategy
    // picker for that run) once the user reviews and accepts a full
    // before/after diff. See core/reformat-schema.js / reformat-extractor.js
    // / reformat-store.js. Independent from EventBase (chat's LLM pipeline)
    // by design — no shared pipeline code, only generic utilities.
    reformat_provider: '',              // '' → inherit summarize_provider
    reformat_model: '',                 // '' → inherit summarize_model
    reformat_vllm_url: '',              // '' → inherit summarize_vllm_url
    reformat_batch_chars: 10000,        // Target input chars per LLM call (packer)
    reformat_max_output_tokens: 16000,  // Output headroom for full-fidelity bodies; models with lower caps still warn via finish_reason
    reformat_temperature: 0.2,
    reformat_timeout_ms: 90000,
    reformat_concurrency: 2,            // Parallel calls for the polish pass (extraction runs one batch at a time)
    reformat_max_body_chars: 3500,      // Oversize-entity ceiling — keeps rich lore articles unsplit; falls back to adaptive splitter above this
    reformat_name_fuzzy_threshold: 0.8, // Hallucination guardrail — min similarity to count a name as source-grounded
    reformat_ledger_detail: 'full',     // What a batch sees of earlier entries: 'full' (text of the ones it mentions) | 'names' (names only; for small models)
    reformat_enable_planning_pass: true, // Pass 0 lightweight canonical entry plan from document skeleton before extraction
    reformat_enable_polish_pass: true,   // Selective consolidation pass refining entries assembled across 2+ batches
    reformat_enable_repair_pass: true,  // End-of-run coverage check, reported as warnings (no LLM call; key name kept from the old repair pass)
    reformat_coverage_threshold: 0.5,   // Hidden/power-user — min fact-token recall per paragraph before the coverage check warns
    reformat_reasoning_effort: '',      // '' = model default | 'low' | 'medium' | 'high'
    reformat_custom_prompt: '',
    reformat_dedup_enabled: true,        // Vector-gated LLM dedup (Option D) after extraction
    reformat_auto_accept_clean: false,   // Opt-in hands-off accept when 0 warnings/conflicts/failed batches

    // ─── Hidden / Power-User ────────────────────────────────────────────
    // SUPERADMIN MODE — no GUI toggle. Set to true by hand-editing settings.json
    // (the `vectfox` block under SillyTavern's extension_settings) to enable.
    // When true, the Archive tab bypasses ALL persona / handle ID filtering
    // and shows EVERY collection on the server regardless of creatorHandle. Locking
    // a foreign collection then works normally. Intended for dev / debugging /
    // multi-persona admin scenarios. Do not expose in the UI — this is a tripwire,
    // not a feature.
    superadmin: false,
};

// Runtime settings (merged with saved settings)
let settings = { ...defaultSettings };

// Module worker for automatic syncing
const moduleWorker = new ModuleWorkerWrapper(() => synchronizeChat(getSettings(), _lastChatTriggerEvent));

// Most recent SillyTavern event that triggered the debounced chat-event handler.
// Read by synchronizeChat to suppress the auto-sync popup on MESSAGE_SENT (so the
// popup only appears after the AI's reply arrives, never mid-generation).
// If the debounce coalesces SENT+RECEIVED within one window, the later event wins.
let _lastChatTriggerEvent = null;

// Chat event handler (debounced). Each registration below sets the trigger flag
// before invoking this, so the debounced fire knows what coalesced into it.
const onChatEvent = debounce(async () => await moduleWorker.update(), debounce_timeout.relaxed);

/**
 * Generation interceptor - retrieves lorebook entries, then chat memory and other content
 */
async function vectfox_rearrangeChat(chat, _contextSize, abort, type) {
    const isCurrent = startTurn(type);
    const stopped = await injectSemanticLorebook(type, { isCurrent, askAboutRenames: askAboutRenamedLorebooks });
    if (stopped) {
        abort(true);
        return;
    }
    // The user stopped and sent again while the lorebook search was running.
    if (!isCurrent()) return;
    await rearrangeChat(chat, getSettings(), type);
}

// Export to window for ST to call
window['vectfox_rearrangeChat'] = vectfox_rearrangeChat;

/**
 * Action: Vectorize all messages in current chat
 */
async function onVectorizeAllClick() {
    const controller = new AbortController();
    progressTracker.setCancelHandler(() => controller.abort('user-stop'));
    try {
        await vectorizeAll(getSettings(), controller.signal);
    } finally {
        progressTracker.clearCancelHandler();
    }
}

/**
 * Action: Full purge - wipes ALL vector data and settings
 */
async function onPurgeClick() {
    const confirmed = await confirmDialog(
        'WARNING: This will delete ALL vector data and reset VectFox settings.\n\n' +
        'This cannot be undone. Continue?'
    );

    if (!confirmed) {
        toastr.info('Purge cancelled');
        return;
    }

    try {
        const { getRequestHeaders, saveSettings } = await import('../../../../script.js');

        // 1. Delete the plugin's vectors folder
        const res = await fetch('/api/plugins/similharity/purge-all', {
            method: 'POST',
            headers: getRequestHeaders(),
        });
        if (!res.ok) throw new Error(`plugin returned HTTP ${res.status}`);

        // 2. Clear extension_settings.vectfox
        for (const key in extension_settings.vectfox) {
            if (key !== 'enabled') {
                delete extension_settings.vectfox[key];
            }
        }

        // 3. Save, then reload. The module-level `settings` copy and every UI
        // handler still hold the old values; without a reload the next settings
        // change would Object.assign them straight back.
        await saveSettings();
        toastr.success('All vector data purged', 'Purge Complete');
        setTimeout(() => location.reload(), 1000);

    } catch (error) {
        console.error('VectFox: Purge failed:', error);
        toastr.error('Purge failed: ' + error.message);
    }
}

/**
 * Action: Cleanup corrupted/ST-native collections from disk
 */
async function onCleanupCorruptedClick() {
    const confirmed = await confirmDialog(
        'This deletes corrupted prefix-stacked collections and ST-native file_* attachments\n' +
        'from disk. Useful when reply latency is dominated by ghost collections.\n\n' +
        'Cannot be undone. Continue?'
    );
    if (!confirmed) {
        toastr.info('Cleanup cancelled');
        return;
    }

    try {
        const result = await cleanupCorruptedCollections();
        if (result.total === 0) {
            toastr.info('No corrupted or ST-native file collections found');
            return;
        }

        const { saveSettingsDebounced } = await import('../../../../script.js');
        saveSettingsDebounced();

        const failed = result.purged.filter(p => !p.ok).length;
        const succeeded = result.purged.length - failed;
        const summary = `Purged ${succeeded}/${result.total} (${result.corruption} corrupted, ${result.stFile} ST-native file). ${failed > 0 ? failed + ' failed.' : ''}`;
        if (failed === 0) {
            toastr.success(summary, 'Cleanup Complete');
        } else {
            toastr.warning(summary, 'Cleanup Partial');
        }
    } catch (error) {
        console.error('VectFox: Cleanup failed:', error);
        toastr.error('Cleanup failed: ' + error.message);
    }
}

/**
 * Action: Run diagnostics - opens the diagnostics modal
 */
function onRunDiagnosticsClick() {
    openDiagnosticsModal();
}

/**
 * Initialize VectFox extension
 */
jQuery(async () => {
    console.log('VectFox: Initializing...');

    // Load saved settings
    if (!extension_settings.vectfox) {
        extension_settings.vectfox = structuredClone(defaultSettings);
    } else if (extension_settings.vectfox.vector_backend === undefined) {
        // Profiles saved before the default became 'standard' were running on
        // Qdrant, so keep them there instead of hiding their collections.
        extension_settings.vectfox.vector_backend = 'qdrant';
    }

    // Migrate old scattered enabled keys to new collections structure
    const migrationResult = migrateOldEnabledKeys();
    if (migrationResult.migrated > 0) {
        console.log(`VectFox: Migrated ${migrationResult.migrated} old collection enabled keys`);
    }

    // Migrate legacy EventBase LLM overrides → unified Core summarize settings.
    // Copy any non-empty legacy value into the corresponding summarize_* field
    // (only if summarize_* is still empty — never clobber), then DELETE the
    // legacy field unconditionally. Previous version copied but left the
    // legacy keys behind as stale empty strings in settings.json.
    const _ebs = extension_settings.vectfox;
    const _ebLegacyMap = [
        ['eventbase_model', 'summarize_model'],
        ['eventbase_provider', 'summarize_provider'],
        ['eventbase_openrouter_api_key', 'summarize_openrouter_api_key'],
        ['eventbase_vllm_url', 'summarize_vllm_url'],
        ['eventbase_vllm_api_key', 'summarize_vllm_api_key'],
    ];
    let _ebMutated = false;
    for (const [legacy, canonical] of _ebLegacyMap) {
        if (!Object.prototype.hasOwnProperty.call(_ebs, legacy)) continue;
        const v = _ebs[legacy];
        if (!_ebs[canonical] && typeof v === 'string' && v.trim().length > 0) {
            _ebs[canonical] = v;
        }
        delete _ebs[legacy];
        _ebMutated = true;
    }

    // Removed embedding providers (2026-10): every provider except the ones in
    // core/providers.js EMBEDDING_PROVIDERS is gone. Reset a saved `source`
    // that names a removed provider, carry the legacy shared alt-endpoint pair
    // over to the per-provider keys, and drop settings only removed providers
    // read. Shares the synchronous save below. See migrateRemovedProviderSettings.
    if (migrateRemovedProviderSettings(_ebs).changed) {
        _ebMutated = true;
    }
    if (migrateDefaultMinSimilarity(_ebs)) {
        _ebMutated = true;
    }
    // chat_lock_index was a reverse chatId -> [collectionId] map that nothing
    // ever read. Its writers are gone; drop the copy saved in settings.json.
    if (Object.prototype.hasOwnProperty.call(_ebs, 'chat_lock_index')) {
        delete _ebs.chat_lock_index;
        _ebMutated = true;
    }

    // One-time harmless cleanup of confirmed dead setting keys (never touches active user settings).
    if (Object.prototype.hasOwnProperty.call(_ebs, 'eventbase_debug_qdrant_backend')) {
        if (_ebs.eventbase_debug_qdrant_backend === true) {
            if (!_ebs.debug_domain || typeof _ebs.debug_domain !== 'object') _ebs.debug_domain = {};
            _ebs.debug_domain.qdrant = true;
        }
        delete _ebs.eventbase_debug_qdrant_backend;
        _ebMutated = true;
    }
    if (_ebs.debug_domain && Object.prototype.hasOwnProperty.call(_ebs.debug_domain, 'standard')) {
        delete _ebs.debug_domain.standard;
        _ebMutated = true;
    }
    const _deadSettingKeys = [
        'enabled_chats',
        'protect',
        'insert',
        'chunk_size',
        'summarize_prompt',
        'eventbase_retrieval_filters_enabled',
        'eventbase_debug_logging',
        'eventbase_raw_llm_debug',
        'debug_vectorizing_log',
    ];
    for (const deadKey of _deadSettingKeys) {
        if (Object.prototype.hasOwnProperty.call(_ebs, deadKey)) {
            delete _ebs[deadKey];
            _ebMutated = true;
        }
    }

    if (_ebMutated) {
        // Persist deletions synchronously (NOT debounced). Migrations are
        // one-shot at init and the user may reload before a debounced save
        // would flush — leaving settings.json with stale legacy fields even
        // though extension_settings.vectfox is clean in memory. Confirmed
        // 2026-05-26 against a user whose summarize_openrouter_api_key /
        // summarize_vllm_api_key persisted on disk across multiple reloads
        // because the debounced save never fired before page close.
        const { saveSettings } = await import('../../../../script.js');
        await saveSettings();
    }

    // H-1 one-shot migration (2026-05-24): move plaintext *_api_key values
    // from settings.json to ST secret_state. Runs AFTER the eventbase →
    // summarize copy above so any user who only had eventbase_* set gets
    // the value migrated correctly. Idempotent: empty fields = no-op.
    // See core/api-keys.js for the full design.
    try {
        await migrateLegacyApiKeys();
    } catch (err) {
        console.warn('[VectFox] migrateLegacyApiKeys failed:', err?.message || err);
        // Non-fatal — readers fall back to legacy plaintext slots if migration didn't complete.
    }

    // Backfill missing default keys directly into extension_settings.vectfox
    // and alias `settings` to the live object (instead of holding a detached
    // shallow clone with its own `collections` copy). Previously, cloning
    // `collections` here meant that any subsequent UI handler calling
    // `Object.assign(extension_settings.vectfox, settings)` overwrote
    // `extension_settings.vectfox.collections` (and `vectfox_collection_registry`
    // after cleanupCollectionRegistry replaced the array) with the stale
    // startup snapshot, silently wiping locks/metadata of collections
    // vectorized after page load.
    const defaults = structuredClone(defaultSettings);
    for (const [key, value] of Object.entries(defaults)) {
        if (extension_settings.vectfox[key] === undefined) {
            extension_settings.vectfox[key] = value;
        }
    }
    if (!extension_settings.vectfox.collections || typeof extension_settings.vectfox.collections !== 'object') {
        extension_settings.vectfox.collections = {};
    }
    if (!extension_settings.vectfox.debug_domain || typeof extension_settings.vectfox.debug_domain !== 'object') {
        extension_settings.vectfox.debug_domain = { ...defaults.debug_domain };
    } else {
        for (const [domain, enabled] of Object.entries(defaults.debug_domain)) {
            if (extension_settings.vectfox.debug_domain[domain] === undefined) {
                extension_settings.vectfox.debug_domain[domain] = enabled;
            }
        }
    }
    settings = extension_settings.vectfox;
    installSettingsUnloadFlush();

    // Only default rag_xml_tag when truly unset (preserve explicit '' so users can disable XML wrapping)
    if (settings.rag_xml_tag === undefined) {
        settings.rag_xml_tag = 'VectFoxMemory';
    }

    // Initialize CJK tokenizer mode before any extraction happens.
    setCjkTokenizerMode(settings.cjk_tokenizer_mode || CJK_TOKENIZER_MODES.intl);
    if (settings.cjk_tokenizer_mode === CJK_TOKENIZER_MODES.jieba) {
        ensureJiebaTokenizerLoaded().then((ok) => {
            if (ok) {
                console.log('VectFox CJK: Jieba tokenizer initialized');
            } else {
                console.warn('VectFox CJK: Jieba tokenizer unavailable, using Intl.Segmenter fallback');
            }
        });
    }
    if (settings.cjk_tokenizer_mode === CJK_TOKENIZER_MODES.jieba_tw) {
        ensureJiebaTwLoaded().then((ok) => {
            if (ok) {
                console.log('VectFox CJK: Jieba TW tokenizer initialized');
            } else {
                console.warn('VectFox CJK: Jieba TW tokenizer unavailable, using Intl.Segmenter fallback');
            }
        });
    }

    // Render UI
    renderSettings(settings, {
        defaults: defaultSettings,
        onVectorizeAll: onVectorizeAllClick,
        onPurge: onPurgeClick,
        onCleanupCorrupted: onCleanupCorruptedClick,
        onRunDiagnostics: onRunDiagnosticsClick,
    });
    mountCard();
    applyAppearance();

    // Initialize auto-sync checkbox state for current chat (if any)
    refreshAutoSyncCheckbox(settings);

    // Initialize visualizer

    // Initialize world info integration hooks
    initializeWorldInfoIntegration();

    // Publish the cross-extension lorebook re-index hook
    installLorebookInvalidationHook();

    // Hydrate IndexedDB-backed Auto-Reformat store & lazily migrate legacy settings.json entries
    import('./core/reformat-store.js')
        .then(m => m.initReformatStore())
        .catch(err => log.warn('VectFox: initReformatStore failed (non-fatal):', err?.message || err));

    // VEC-34: Discover existing collections with retry mechanism
    // The server opens the browser at once, while Qdrant may need another minute or two.
    (async () => {
        try {
            const collections = await AsyncUtils.retry(
                () => discoverAtStartup(getSettings()),
                {
                    maxAttempts: 10,
                    delay: 2000,
                    maxDelay: 15000,
                    backoffFactor: 2,
                    onRetry: (attempt, error) => {
                        console.warn(`VectFox: Collection discovery attempt ${attempt} failed: ${error.message}. Retrying...`);
                    }
                }
            );
            if (collections.length > 0) {
                console.log(`VectFox: Discovered ${collections.length} existing collections`);
            }
            // What was drawn before the search could not know every collection.
            document.dispatchEvent(new CustomEvent('vectfox:collections-updated', { detail: { contentsChanged: true } }));
        } catch (err) {
            console.error('VectFox: Collection discovery failed after retries:', err.message);
            toastr.warning(
                `Could not load your collections: ${err.message}. Nothing was deleted. When it runs again, open the Archive and choose Refresh.`,
                'VectFox',
                { timeOut: 10000 }
            );
        }
    })();

    // Phase 1.5: backfill EventBase payload indexes on pre-existing Qdrant collections.
    if (settings.vector_backend === 'qdrant') {
        import('./core/eventbase-store.js').then(({ ensureEventBaseIndexes }) => {
            ensureEventBaseIndexes(settings).catch(err => {
                console.warn('[VectFox] EventBase index backfill failed:', err);
            });
        }).catch(() => {});
    }

    // Warn when the Similharity plugin is older than this VectFox needs.
    // Newer plugin versions are fine.
    const SIMILHARITY_MIN_VERSION = '3.4.0';
    (async () => {
        try {
            const resp = await fetch('/api/plugins/similharity/version');
            if (resp.ok) {
                const { pluginVersion } = await resp.json();
                const parts = v => String(v || '').split('.').map(n => parseInt(n, 10) || 0);
                const [have, need] = [parts(pluginVersion), parts(SIMILHARITY_MIN_VERSION)];
                const diff = [0, 1, 2].map(i => (have[i] ?? 0) - (need[i] ?? 0)).find(d => d !== 0) ?? 0;
                if (diff < 0) {
                    console.warn(`[VectFox] Similharity plugin v${pluginVersion} is older than the required v${SIMILHARITY_MIN_VERSION}. Update it: cd plugins/similharity && git pull`);
                    toastr.warning(
                        `The Similharity plugin is v${pluginVersion}; VectFox needs v${SIMILHARITY_MIN_VERSION} or newer. Update it with "git pull" in plugins/similharity and restart.`,
                        'VectFox',
                        { timeOut: 10000 }
                    );
                }
            }
        } catch (_err) {
            // similharity not installed — separate problem, not our warning to raise
        }
    })();

    // Register event handlers. Each wrapper stamps _lastChatTriggerEvent so that
    // when the debounce fires, synchronizeChat knows which event coalesced last —
    // currently only used to suppress the auto-sync popup on MESSAGE_SENT.
    const trigger = (name) => () => { _lastChatTriggerEvent = name; onChatEvent(); };
    eventSource.on(event_types.MESSAGE_DELETED, trigger('MESSAGE_DELETED'));
    // Note: Semantic WI injection happens in the generate_interceptor (vectfox_rearrangeChat), not here
    eventSource.on(event_types.MESSAGE_SENT, trigger('MESSAGE_SENT'));
    eventSource.on(event_types.MESSAGE_RECEIVED, trigger('MESSAGE_RECEIVED'));
    eventSource.on(event_types.MESSAGE_SWIPED, trigger('MESSAGE_SWIPED'));

    // When chat changes, refresh UI state to match settings
    eventSource.on(event_types.CHAT_CHANGED, () => {
        console.log('VectFox: Chat changed, refreshing UI state');
        // Characters are loaded by the first CHAT_CHANGED; convert old index-keyed
        // character locks to avatar keys (runs once per session).
        try {
            const converted = migrateLegacyCharacterLocks(getContext()?.characters);
            if (converted > 0) console.log(`VectFox: Converted ${converted} legacy character lock(s) to avatar keys`);
        } catch (err) {
            console.warn('VectFox: Character lock migration failed', err);
        }
        refreshAutoSyncCheckbox(getSettings());
    });

    console.log('VectFox: ✅ Initialized successfully');
});

/**
 * Lifecycle hook: called by SillyTavern after a successful extension update.
 * Forces a full page reload so the browser fetches the new JS/CSS files
 * instead of serving stale cached versions.
 */
export async function onUpdate() {
    console.log('VectFox: Update detected — reloading page to clear module cache');
    location.reload();
}
