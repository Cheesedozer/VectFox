/**
 * ============================================================================
 * VectFox CHUNK VISUALIZER
 * ============================================================================
 * Split-panel master/detail layout for browsing and editing chunks
 * Left panel: scrollable chunk list with search/filter/sort
 * Right panel: full details of selected chunk
 *
 * @author Kritblade
 * @version 3.3.1
 * ============================================================================
 */

import {
    getChunkMetadata,
    saveChunkMetadata,
    deleteChunkMetadata,
} from '../core/collection-metadata.js';
import {
    deleteVectorItems,
    insertVectorItems,
    updateChunkText,
    updateChunkMetadata,
} from '../core/core-vector-api.js';
import { getStringHash } from '../../../../utils.js';
import { getRequestHeaders } from '../../../../../script.js';
import StringUtils from '../utils/string-utils.js';
import { log } from '../core/log.js';
import { confirmDialog, promptDialog } from './popup-dialogs.js';

// ============================================================================
// STATE
// ============================================================================

let currentResults = null;
let currentCollectionId = null;
let currentSettings = null;
let allChunks = [];
let filteredChunks = [];
// PERF: Lookup maps for O(1) chunk access instead of O(n) find() operations
let allChunksMap = new Map(); // uniqueId -> chunk
let filteredChunksMap = new Map(); // uniqueId -> index in filteredChunks
let selectedChunkId = null; // Use uniqueId, not hash (hashes can be duplicated)
let displayStart = 0;
let displayLimit = 50;
let chunkFetchLimit = 0; // 0 = no limit (fetch all)
let onReloadCallback = null;
let sortBy = 'index'; // 'index', 'length-desc', 'length-asc', 'keywords', 'modified'
let filterBy = 'all'; // 'all', 'enabled', 'disabled', 'conditions', 'keywords'
let searchQuery = '';
let bulkSelectMode = false;
let selectedChunksSet = new Set(); // uniqueIds checked in bulk mode
let lastOpenedCollectionId = null;
let hasUnsavedChanges = false;
let pendingChanges = new Map(); // hash -> {keywords, enabled, conditions, text, etc.}
let plaintextKeywordMode = false; // Toggle for plaintext keyword editing

// ============================================================================
// COLLECTION TYPE HELPERS
// ============================================================================

/**
 * Gets the appropriate Font Awesome icon for the collection type
 */
function getCollectionIcon() {
    const iconMap = {
        chat: 'fa-comments',
        archive_event: 'fa-comments',
        file: 'fa-file-lines',
        lorebook: 'fa-book-open',
        document: 'fa-file-lines',
        character: 'fa-user',
        wiki: 'fa-globe',
        url: 'fa-globe',
    };
    const cls = iconMap[currentResults?.collectionType] || 'fa-box';
    return `<i class="fa-solid ${cls}"></i>`;
}

/**
 * EventBase collections store ingested events from chat history. They use a
 * dedicated retrieval pipeline (importance/persist/recency re-rank) that
 * ignores per-chunk metadata like enabled/keywords/conditions/links.
 * Catches both the new `vf_eventbase_*` prefix and legacy `vecthare_eventbase_*`.
 */
function isEventBaseCollection() {
    const id = String(currentCollectionId || '').toLowerCase();
    return id.startsWith('vf_eventbase_') || id.includes('_eventbase_');
}

/**
 * Lorebook collections are retrieved via the dedicated World Info pipeline
 * (`core/world-info-integration.js`) into `<VectFoxLorebook>` with live ST
 * content resolution. Per-chunk links, summaries, and custom injection
 * position/depth don't apply to WI collections.
 */
function isLorebookCollection() {
    if (currentResults?.collectionType === 'lorebook') return true;
    const id = String(currentCollectionId || '').toLowerCase();
    return id.startsWith('vf_lorebook_') || id.includes('_lorebook_');
}

// ============================================================================
// CHUNK DATA HELPERS
// ============================================================================

// Phase B (read-source refactor): the vector backend payload is the source of truth for
// per-chunk fields. These are the ONLY fields still persisted to extension_settings on save
// — genuinely client-only state with no backend payload representation. Everything else goes
// to the backend via updateChunkMetadata. See plans/chunk-metadata-read-source-fix.md.
const CLIENT_ONLY_CHUNK_FIELDS = ['summaries'];

/**
 * Normalize keywords to the new format: { text: string, weight: number }
 * Handles migration from old string[] format
 * Weight is a MULTIPLIER: 1.0 = no boost, 1.5 = 50% boost, 2.0 = double
 */
function normalizeKeywords(keywords) {
    if (!keywords || !Array.isArray(keywords)) return [];
    return keywords.map(k => {
        // Old format: just a string
        if (typeof k === 'string') {
            return { text: k, weight: 1.5 }; // Default boost for legacy keywords
        }
        // New format: { text, weight }
        if (k && typeof k === 'object' && k.text) {
            return { text: k.text, weight: k.weight ?? 1.0 };
        }
        return null;
    }).filter(Boolean);
}

function getChunkData(chunk) {
    const stored = getChunkMetadata(chunk.hash) || {};
    const dbMeta = chunk.metadata || {};

    // Backend (Vectra/Qdrant payload) is the source of truth; extension_settings is a legacy
    // fallback for entries the backend lacks (e.g. pre-fix text-edited chunks — see
    // plans/chunk-metadata-read-source-fix.md). pick: first non-null wins. pickStr: also
    // treats '' as absent so an empty string means "use fallback", not "explicitly blank".
    const pick = (a, b) => (a !== undefined && a !== null ? a : b);
    const pickStr = (a, b) => (a !== undefined && a !== null && a !== '' ? a : b);

    // keywords: prefer non-empty backend array, then ext_settings override, then raw chunk keywords
    const keywords = (Array.isArray(dbMeta.keywords) && dbMeta.keywords.length > 0)
        ? dbMeta.keywords
        : (stored.keywords !== undefined ? stored.keywords : (chunk.keywords || []));

    return {
        hash: chunk.hash,
        index: chunk.index,
        text: chunk.text,
        score: chunk.score || 1,
        similarity: chunk.similarity || 1,
        messageAge: chunk.messageAge,
        // enabled defaults true; an explicit false (from either store) must survive
        enabled: pick(dbMeta.enabled, stored.enabled) !== false,
        keywords: normalizeKeywords(keywords),
        conditions: dbMeta.conditions || stored.conditions || { enabled: false, logic: 'AND', rules: [] },
        chunkLinks: dbMeta.chunkLinks || stored.chunkLinks || [],
        summaries: stored.summaries || [], // client-only (dual-vector summaries), unchanged
        name: pickStr(dbMeta.name, pickStr(stored.name, pickStr(dbMeta.entryName, dbMeta.pageTitle))) ?? null,
        // Prompt context (existing)
        context: pickStr(dbMeta.context, stored.context) ?? '',
        xmlTag: pickStr(dbMeta.xmlTag, stored.xmlTag) ?? '',
        // Injection position/depth (null = use collection/global default; 0 is a valid value)
        position: pick(dbMeta.position, stored.position) ?? null,
        depth: pick(dbMeta.depth, stored.depth) ?? null,
        // EventBase-specific fields (read-only, from DB payload)
        eventType: chunk.metadata?.event_type || null,
        importance: chunk.metadata?.importance ?? null,
        concepts: chunk.metadata?.concepts || [],
        openThreads: chunk.metadata?.open_threads || [],
        eventItems: chunk.metadata?.items || [],
    };
}

function _syncSaveButtonState() {
    const count = pendingChanges.size;
    const hasTextEdit = [...pendingChanges.values()].some(
        (u) => typeof u?.text === 'string' && u.text.trim().length > 0,
    );
    const $save = $('#VectFox_visualizer_save');
    const $discard = $('#VectFox_visualizer_discard');
    if (count > 0) {
        const label = hasTextEdit
            ? `Save &amp; Re-embed (${count})`
            : `Save Changes (${count})`;
        $save.addClass('has-unsaved').html(`<i class="fa-solid fa-floppy-disk"></i> ${label}`);
        $discard.show();
    } else {
        $save.removeClass('has-unsaved').html('<i class="fa-solid fa-floppy-disk"></i> Save');
        $discard.hide();
    }
}

function updateChunkData(hash, updates) {
    const existing = pendingChanges.get(hash) || {};
    pendingChanges.set(hash, { ...existing, ...updates });
    hasUnsavedChanges = pendingChanges.size > 0;
    allChunks.forEach(chunk => {
        if (chunk.hash === hash) {
            const pending = pendingChanges.get(hash) || {};
            chunk.data = { ...chunk.data, ...pending };
        }
    });
    _syncSaveButtonState();
}

async function saveAllChanges() {
    const count = pendingChanges.size;
    if (count === 0) {
        toastr.info('No changes to save', 'VectFox');
        return;
    }

    const $save = $('#VectFox_visualizer_save');
    $save.prop('disabled', true).html('<i class="fa-solid fa-spinner fa-spin"></i> Saving…');

    try {
        for (const [hash, updates] of pendingChanges) {
            let activeHash = hash;
            let savedText = undefined;
            const currentChunk = allChunks.find(c => c.hash === hash);
            const effectiveTitle = updates.name ?? currentChunk?.data?.name ?? currentChunk?.metadata?.entryName ?? '';
            const effectiveKeywords = updates.keywords ?? currentChunk?.data?.keywords ?? [];

            if (typeof updates.text === 'string' && updates.text.trim().length > 0) {
                const updateRes = await updateChunkText(currentCollectionId, hash, updates.text, currentSettings, {
                    title: effectiveTitle,
                    keywords: effectiveKeywords,
                });
                savedText = updates.text;
                if (updateRes && (updateRes.newHash != null || updateRes.hash != null)) {
                    activeHash = updateRes.newHash ?? updateRes.hash;
                }
                allChunks.forEach(c => {
                    if (c.hash === hash) {
                        c.hash = activeHash;
                        c.text = updates.text;
                        c.data.hash = activeHash;
                        c.data.text = updates.text;
                        c.metadata = { ...(c.metadata || {}), text: updates.text };
                    }
                });
            }

            if (updates._newSummaries?.length > 0) {
                for (const summaryText of updates._newSummaries) {
                    const summaryHash = getStringHash(summaryText);
                    const summaryItem = {
                        text: summaryText,
                        hash: summaryHash,
                        index: 0,
                        keywords: [],
                        metadata: {
                            isSummary: true,
                            parentHash: activeHash,
                            contentType: 'summary',
                        },
                    };
                    await insertVectorItems(currentCollectionId, [summaryItem], currentSettings);
                }
            }

            if (updates._deletedSummaries?.length > 0) {
                const hashesToDelete = updates._deletedSummaries.map(text => getStringHash(text));
                await deleteVectorItems(currentCollectionId, hashesToDelete, currentSettings);
            }

            // Phase B (no dual write): the vector backend is the source of truth for
            // per-chunk fields (name/context/xmlTag/position/depth/keywords/conditions/
            // enabled/chunkLinks). Only genuinely client-only state — dual-vector
            // `summaries`, which has no backend payload field — is persisted to
            // extension_settings. See plans/chunk-metadata-read-source-fix.md (W1).
            const clientOnly = {};
            for (const k of CLIENT_ONLY_CHUNK_FIELDS) {
                if (k in updates) clientOnly[k] = updates[k];
            }
            if (Object.keys(clientOnly).length > 0) {
                const existing = getChunkMetadata(activeHash) || {};
                saveChunkMetadata(activeHash, { ...existing, ...clientOnly });
            }

            const metadataUpdates = { ...updates };
            delete metadataUpdates.text;
            delete metadataUpdates._newSummaries;
            delete metadataUpdates._deletedSummaries;

            // Keep entryName synced when a chunk with an entryName is renamed
            if ('name' in metadataUpdates && currentChunk?.metadata?.entryName !== undefined) {
                metadataUpdates.entryName = metadataUpdates.name;
            }

            if (Object.keys(metadataUpdates).length > 0) {
                try {
                    await updateChunkMetadata(currentCollectionId, activeHash, metadataUpdates, currentSettings, {
                        text: savedText ?? currentChunk?.data?.text ?? currentChunk?.text ?? '',
                        title: effectiveTitle,
                        keywords: effectiveKeywords,
                    });
                    allChunks.forEach(c => {
                        if (c.hash === activeHash) {
                            c.metadata = { ...(c.metadata || {}), ...metadataUpdates };
                        }
                    });
                } catch (e) {
                    console.error('VectFox: Failed to save chunk metadata to backend:', e);
                    toastr.error(`Failed to save entry metadata — change not persisted: ${e.message}`, 'VectFox');
                    throw e;
                }
            }

            // Notify Database Browser Search cache & live results of the edit
            document.dispatchEvent(new CustomEvent('vectfox:chunk-updated', {
                detail: {
                    collectionId: currentCollectionId,
                    oldHash: hash,
                    newHash: activeHash,
                    text: savedText,
                    metadata: metadataUpdates,
                },
            }));
        }

        pendingChanges.clear();
        hasUnsavedChanges = false;
        _syncSaveButtonState();
        renderChunkList();
        renderDetailPanel();
        toastr.success(`Saved changes to ${count} entr${count === 1 ? 'y' : 'ies'}`, 'VectFox');
    } catch (error) {
        console.error('VectFox: Failed to save changes', error);
        toastr.error(`Failed to save changes: ${error.message}`, 'VectFox');
    } finally {
        $save.prop('disabled', false);
        _syncSaveButtonState();
    }
}

function discardAllChanges() {
    pendingChanges.clear();
    hasUnsavedChanges = false;
    allChunks = allChunks.map(chunk => ({
        ...chunk,
        data: getChunkData(chunk)
    }));
    allChunksMap = new Map(allChunks.map(c => [c.uniqueId, c]));
    _syncSaveButtonState();
    renderChunkList();
    renderDetailPanel();
}

// ============================================================================
// MAIN API
// ============================================================================

export function openVisualizer(results, collectionId, settings, onReload = null) {
    if (lastOpenedCollectionId !== collectionId) {
        filterBy = 'all';
        sortBy = 'index';
        lastOpenedCollectionId = collectionId;
    }

    currentResults = results;
    currentCollectionId = collectionId;
    currentSettings = settings;
    onReloadCallback = onReload;
    selectedChunkId = null;
    displayStart = 0;
    displayLimit = 50;
    searchQuery = '';
    bulkSelectMode = false;
    selectedChunksSet.clear();
    pendingChanges.clear();
    hasUnsavedChanges = false;

    allChunks = (results?.chunks || []).map((chunk, idx) => ({
        ...chunk,
        uniqueId: `chunk_${idx}_${chunk.hash}`,
        data: getChunkData(chunk)
    }));
    allChunksMap = new Map(allChunks.map(c => [c.uniqueId, c]));

    const targetHash = results?.targetHash ?? null;
    if (targetHash !== null && targetHash !== undefined) {
        filterBy = 'all';
    }

    applyFilters();

    if (targetHash !== null && targetHash !== undefined) {
        const targetIdx = filteredChunks.findIndex(c => String(c.hash) === String(targetHash));
        if (targetIdx !== -1) {
            selectedChunkId = filteredChunks[targetIdx].uniqueId;
            if (targetIdx >= displayLimit) {
                // Window around targetIdx instead of rendering 1,400+ rows synchronously (DB-11)
                displayStart = Math.max(0, targetIdx - 20);
                displayLimit = targetIdx + 30;
            }
        }
    }

    createModal();
    $('#VectFox_chunk_sort').val(sortBy);
    $('#VectFox_chunk_filter').val(filterBy);
    _syncSaveButtonState();
    renderChunkList();
    renderDetailPanel();
    bindEvents();

    $('#VectFox_visualizer_modal').fadeIn(180, () => {
        if (selectedChunkId) {
            const safeUid = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
                ? CSS.escape(selectedChunkId)
                : selectedChunkId.replace(/"/g, '\\"');
            const el = document.querySelector(`.vectfox-chunk-item[data-uid="${safeUid}"]`);
            el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    });

    _loadAndRenderCollectionMetaFooter(collectionId, settings).catch(err => {
        console.debug('[VectFox] Collection metadata footer load skipped:', err?.message);
    });
}

async function _loadAndRenderCollectionMetaFooter(collectionId, settings) {
    if ((settings?.vector_backend || 'standard') !== 'qdrant') return;
    const backend = 'qdrant';

    const stripped = String(collectionId).startsWith('qdrant:')
        ? String(collectionId).substring(7)
        : String(collectionId);
    const actualCollectionId = stripped.includes(':') ? stripped.split(':')[1] : stripped;

    let resp;
    try {
        resp = await fetch('/api/plugins/similharity/chunks/collection-metadata', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ backend, collectionId: actualCollectionId }),
        });
    } catch {
        return;
    }
    if (!resp.ok) return;
    const data = await resp.json().catch(() => null);
    const payload = data?.payload;
    if (!payload || typeof payload !== 'object') return;

    const interesting = {};
    if (payload.cjk_tokenizer_mode) interesting.cjk_tokenizer_mode = payload.cjk_tokenizer_mode;
    if (payload.migrated_at)        interesting.migrated_at        = new Date(payload.migrated_at).toISOString();
    if (payload.updated_at)         interesting.updated_at         = new Date(payload.updated_at).toISOString();
    if (payload.migrated_from)      interesting.migrated_from      = payload.migrated_from;

    if (Object.keys(interesting).length === 0) return;

    const lines = Object.entries(interesting)
        .map(([k, v]) => `<span style="margin-right:1.2em;"><b>${StringUtils.escapeHtml(k)}</b>: ${StringUtils.escapeHtml(v)}</span>`)
        .join('');

    $('#VectFox_collection_meta_footer')
        .html(`<details><summary style="cursor:pointer;"><i class="fa-solid fa-circle-info"></i> Technical storage info (read-only)</summary><div style="margin-top:6px;">${lines}</div></details>`)
        .show();
}

export async function closeVisualizer() {
    if (hasUnsavedChanges) {
        const count = pendingChanges.size;
        if (!await confirmDialog(`You have unsaved changes to ${count} entr${count === 1 ? 'y' : 'ies'}. Discard them and close?`, {
            okButton: 'Discard & Close',
            cancelButton: 'Keep Editing',
        })) {
            return;
        }
    }
    hasUnsavedChanges = false;
    pendingChanges.clear();
    $(document).off('keydown.vectfox_visualizer');
    $('#VectFox_visualizer_modal').fadeOut(180);
    currentResults = null;
    currentCollectionId = null;
    selectedChunkId = null;
}

// ============================================================================
// FILTERING & SORTING
// ============================================================================

function applyFilters() {
    let chunks = [...allChunks];

    // Broad null-guarded search across text, title, keywords, hash, index, context, xmlTag, and EventBase/Reformat metadata
    if (searchQuery) {
        const q = searchQuery.toLowerCase();
        chunks = chunks.filter(c => {
            const m = c.metadata || {};
            const d = c.data || {};
            const hay = [
                c.text || '',
                d.name || '',
                d.context || '',
                d.xmlTag || '',
                String(c.hash ?? ''),
                String(c.index ?? ''),
                m.source_window_end != null ? String(m.source_window_end) : '',
                m.event_type || '',
                m.DateTime || '',
                ...(d.keywords || []).map(k => (typeof k === 'object' ? k?.text : k) || ''),
                ...(m.aliases || []),
                ...(m.characters || []),
                ...(m.locations || []),
                ...(m.concepts || []),
                ...(m.open_threads || []),
            ].join(' ').toLowerCase();
            return hay.includes(q);
        });
    }

    // Filter
    if (filterBy.startsWith('imp:')) {
        const minImp = parseInt(filterBy.slice(4), 10) || 0;
        chunks = chunks.filter(c => Number(c.data?.importance ?? c.metadata?.importance ?? 0) >= minImp);
    } else if (filterBy.startsWith('type:')) {
        const targetType = filterBy.slice(5).toUpperCase();
        chunks = chunks.filter(c => String(c.data?.eventType || c.metadata?.event_type || '').toUpperCase() === targetType);
    } else {
        switch (filterBy) {
            case 'enabled':
                chunks = chunks.filter(c => c.data.enabled);
                break;
            case 'disabled':
                chunks = chunks.filter(c => !c.data.enabled);
                break;
            case 'conditions':
                chunks = chunks.filter(c => c.data.conditions?.enabled && c.data.conditions?.rules?.length > 0);
                break;
            case 'keywords':
                chunks = chunks.filter(c => c.data.keywords?.length > 0);
                break;
        }
    }

    // Sort
    switch (sortBy) {
        case 'length-desc':
            chunks.sort((a, b) => (b.data.text?.length || 0) - (a.data.text?.length || 0));
            break;
        case 'length-asc':
            chunks.sort((a, b) => (a.data.text?.length || 0) - (b.data.text?.length || 0));
            break;
        case 'keywords':
            chunks.sort((a, b) => (b.data.keywords?.length || 0) - (a.data.keywords?.length || 0));
            break;
        case 'modified':
            // Sort by whether chunk has customizations (keywords, conditions, name)
            chunks.sort((a, b) => {
                const aModified = (a.data.keywords?.length || 0) + (a.data.conditions?.rules?.length || 0) + (a.data.name ? 1 : 0);
                const bModified = (b.data.keywords?.length || 0) + (b.data.conditions?.rules?.length || 0) + (b.data.name ? 1 : 0);
                return bModified - aModified;
            });
            break;
        case 'index-r':
            chunks.sort((a, b) => b.index - a.index);
            break;
        default: // 'index'
            chunks.sort((a, b) => a.index - b.index);
    }

    filteredChunks = chunks;
    // PERF: Build lookup map for O(1) position lookup
    filteredChunksMap = new Map(filteredChunks.map((c, idx) => [c.uniqueId, idx]));
}

// ============================================================================
// MODAL CREATION
// ============================================================================

function createModal() {
    $('#VectFox_visualizer_modal').remove();

    const collectionName = currentResults?.collectionDisplayName || currentCollectionId || 'Collection';
    const icon = getCollectionIcon();
    const dbChunkCount = Number(currentResults?.dbChunkCount);
    const dbChunkText = Number.isFinite(dbChunkCount) && dbChunkCount >= 0
        ? dbChunkCount.toLocaleString()
        : 'Unknown';

    const eventBaseFilterOptions = isEventBaseCollection()
        ? `
            <optgroup label="EventBase Importance">
                <option value="imp:7">Importance 7+ (Major)</option>
                <option value="imp:4">Importance 4+ (Standard)</option>
            </optgroup>
            <optgroup label="EventBase Type">
                <option value="type:DECISION">Type: DECISION</option>
                <option value="type:CONFLICT">Type: CONFLICT</option>
                <option value="type:REVELATION">Type: REVELATION</option>
                <option value="type:DIALOGUE">Type: DIALOGUE</option>
                <option value="type:ACTION">Type: ACTION</option>
                <option value="type:RELATIONSHIP">Type: RELATIONSHIP</option>
                <option value="type:WORLD">Type: WORLD</option>
            </optgroup>
        `
        : '';

    const html = `
        <div id="VectFox_visualizer_modal" class="vectfox-visualizer-modal" role="dialog" aria-modal="true" aria-label="Entry Editor">
            <div class="vectfox-visualizer-container">
                <!-- Header -->
                <div class="vectfox-visualizer-header">
                    <div class="vectfox-visualizer-title">
                        <span class="vectfox-visualizer-title-icon">${icon}</span>
                        <span>${StringUtils.escapeHtml(collectionName)}</span>
                    </div>
                    <div class="vectfox-visualizer-header-actions">
                        <button type="button" class="vectfox-visualizer-discard" id="VectFox_visualizer_discard" style="display: none;" title="Discard unsaved changes">
                            <i class="fa-solid fa-rotate-left"></i> Discard
                        </button>
                        <button type="button" class="vectfox-visualizer-save" id="VectFox_visualizer_save" title="Save all text and metadata changes">
                            <i class="fa-solid fa-floppy-disk"></i> Save
                        </button>
                        <button type="button" class="vectfox-visualizer-close" id="VectFox_visualizer_close" aria-label="Close Entry Editor">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </div>
                </div>

                <!-- Body: Entry Split Panel -->
                <div class="vectfox-visualizer-body">
                    <!-- Left: Entry List -->
                    <div class="vectfox-chunk-list-panel">
                        <div class="vectfox-list-toolbar">
                            <input type="text" class="vectfox-list-search" id="VectFox_chunk_search" placeholder="Filter entries by text, title, tag, or character…">
                            <div class="vectfox-list-controls">
                                <select class="vectfox-list-sort" id="VectFox_chunk_sort">
                                    <option value="index">Sort: Original Order</option>
                                    <option value="length-desc">Sort: Longest First</option>
                                    <option value="length-asc">Sort: Shortest First</option>
                                    <option value="keywords">Sort: Most Keywords</option>
                                    <option value="modified">Sort: Customized</option>
                                    <option value="index-r">Sort: Reverse Order</option>
                                </select>
                                <select class="vectfox-list-filter" id="VectFox_chunk_filter">
                                    <option value="all">Filter: All</option>
                                    <option value="enabled">Enabled</option>
                                    <option value="disabled">Disabled</option>
                                    <option value="keywords">Has Keywords</option>
                                    <option value="conditions">Has Conditions</option>
                                    ${eventBaseFilterOptions}
                                </select>
                            </div>
                            <div class="vectfox-fetch-limit-control">
                                <label for="VectFox_fetch_limit">Load limit:</label>
                                <input type="number" id="VectFox_fetch_limit" min="0" max="99999" step="100" value="${chunkFetchLimit}" title="Maximum entries loaded from storage (0 = all)">
                                <button type="button" id="VectFox_reload_chunks" title="Reload entries from storage"><i class="fa-solid fa-rotate-right"></i> Reload</button>
                            </div>
                            <div class="vectfox-db-total" id="VectFox_db_chunk_total">Total stored: ${dbChunkText}</div>
                        </div>
                        <div class="vectfox-chunk-list" id="VectFox_chunk_list"></div>
                        <div class="vectfox-bulk-actions">
                            <label class="vectfox-bulk-toggle">
                                <input type="checkbox" id="VectFox_bulk_mode">
                                <span>Select Multiple Entries</span>
                            </label>
                            <div class="vectfox-bulk-buttons" id="VectFox_bulk_buttons" style="display: none;">
                                <button type="button" class="vectfox-bulk-btn" id="VectFox_bulk_enable">Enable</button>
                                <button type="button" class="vectfox-bulk-btn" id="VectFox_bulk_disable">Disable</button>
                                <button type="button" class="vectfox-bulk-btn vectfox-bulk-btn-danger" id="VectFox_bulk_delete">Delete Selected</button>
                            </div>
                        </div>
                        <div class="vectfox-list-status" id="VectFox_list_status"></div>
                    </div>

                    <!-- Right: Detail Panel -->
                    <div class="vectfox-chunk-detail-panel" id="VectFox_detail_panel">
                        <div class="vectfox-detail-empty">Select an entry to read or edit it</div>
                    </div>
                </div>

                <!-- Read-only technical metadata footer. Populated async after modal opens. -->
                <div class="vectfox-visualizer-meta-footer" id="VectFox_collection_meta_footer" style="display:none;"></div>
            </div>
        </div>
    `;

    $('body').append(html);
}

// ============================================================================
// CHUNK LIST RENDERING
// ============================================================================

function renderChunkList() {
    const container = $('#VectFox_chunk_list');
    const start = Math.max(0, Math.min(displayStart, Math.max(0, filteredChunks.length - 1)));
    const displayChunks = filteredChunks.slice(start, displayLimit);

    let html = '';
    if (start > 0) {
        html += `<div class="vectfox-load-more" id="VectFox_load_earlier"><i class="fa-solid fa-angles-up"></i> Load ${Math.min(50, start)} earlier entries…</div>`;
    }

    html += displayChunks.map((chunk, offset) => renderChunkItem(chunk, start + offset)).join('');

    if (filteredChunks.length > displayLimit) {
        html += `<div class="vectfox-load-more" id="VectFox_load_more"><i class="fa-solid fa-angles-down"></i> Load ${Math.min(50, filteredChunks.length - displayLimit)} more entries…</div>`;
    }

    container.html(html);
    updateStatusBar();
}

function renderChunkItem(chunk, listIndex) {
    const data = chunk.data;
    const isSelected = chunk.uniqueId === selectedChunkId;
    const hasConditions = data.conditions?.enabled && data.conditions?.rules?.length > 0;
    const hasKeywords = data.keywords?.length > 0;

    // Use the display position in the filtered/sorted list (1-based)
    const displayNumber = listIndex + 1;

    // Create a text preview (first ~60 chars, clean it up)
    const textPreview = data.text
        .replace(/\s+/g, ' ')
        .trim()
        .substring(0, 60) + (data.text.length > 60 ? '...' : '');

    // Use custom name if set, otherwise show text preview
    const displayName = data.name || textPreview;

    // Calculate text length for display
    const textLength = data.text?.length || 0;
    const textLengthDisplay = textLength > 1000 ? `${(textLength / 1000).toFixed(1)}k` : textLength;

    // Message info from metadata
    const msgId = chunk.metadata?.messageId ?? chunk.index ?? '?';
    const chunkIdx = chunk.metadata?.chunkIndex ?? 0;
    const totalChunks = chunk.metadata?.totalChunks ?? 1;

    // Build info badges
    const infoBadges = [];
    infoBadges.push(`<span class="vectfox-chunk-item-badge msg">Msg ${msgId}</span>`);
    if (totalChunks > 1) {
        infoBadges.push(`<span class="vectfox-chunk-item-badge chunk-part">${chunkIdx + 1}/${totalChunks}</span>`);
    }
    infoBadges.push(`<span class="vectfox-chunk-item-badge chars">${textLengthDisplay} chars</span>`);

    // Build feature badges
    const featureBadges = [];
    if (hasConditions) featureBadges.push(`<span class="vectfox-chunk-item-badge conditions" title="Has ${data.conditions.rules.length} condition(s)">⚡${data.conditions.rules.length}</span>`);
    if (hasKeywords) featureBadges.push(`<span class="vectfox-chunk-item-badge keywords" title="Has ${data.keywords.length} keyword(s)">🏷️${data.keywords.length}</span>`);

    const bulkCheckbox = bulkSelectMode
        ? `<input type="checkbox" class="vectfox-bulk-checkbox" data-uid="${chunk.uniqueId}" ${selectedChunksSet.has(chunk.uniqueId) ? 'checked' : ''} title="Select for bulk action">`
        : '';

    return `
        <div class="vectfox-chunk-item ${isSelected ? 'selected' : ''} ${!data.enabled ? 'disabled' : ''} ${bulkSelectMode && selectedChunksSet.has(chunk.uniqueId) ? 'bulk-checked' : ''}"
             data-uid="${chunk.uniqueId}" data-list-index="${listIndex}">
            ${bulkCheckbox}
            <div class="vectfox-chunk-item-content">
                <div class="vectfox-chunk-item-header">
                    <span class="vectfox-chunk-item-index">${displayNumber}.</span>
                    <span class="vectfox-chunk-item-name">${StringUtils.escapeHtml(displayName)}</span>
                </div>
                <div class="vectfox-chunk-item-stats">
                    <div class="vectfox-chunk-item-badges info-badges">${infoBadges.join('')}</div>
                    ${featureBadges.length > 0 ? `<div class="vectfox-chunk-item-badges feature-badges">${featureBadges.join('')}</div>` : ''}
                </div>
            </div>
        </div>
    `;
}

function updateStatusBar() {
    const shown = filteredChunks.length;
    let withConditions = 0;
    let withKeywords = 0;
    for (const c of allChunks) {
        if (c.data.conditions?.enabled && c.data.conditions?.rules?.length > 0) withConditions++;
        if (c.data.keywords?.length > 0) withKeywords++;
    }

    $('#VectFox_list_status').html(`
        <span>${shown} chunks</span>
        ${withKeywords > 0 ? `<span>• 🏷️${withKeywords}</span>` : ''}
        ${withConditions > 0 ? `<span>• ⚡${withConditions}</span>` : ''}
    `);
}

// ============================================================================
// DETAIL PANEL RENDERING
// ============================================================================

function renderDetailPanel() {
    const panel = $('#VectFox_detail_panel');

    if (!selectedChunkId) {
        panel.html('<div class="vectfox-detail-empty">Select a chunk to view details</div>');
        return;
    }

    // PERF: Use Map for O(1) lookup instead of O(n) find()
    const chunk = allChunksMap.get(selectedChunkId);
    if (!chunk) {
        console.error('VectFox: Chunk not found for uniqueId:', selectedChunkId);
        panel.html('<div class="vectfox-detail-empty">Chunk not found</div>');
        return;
    }

    const data = chunk.data;
    const wordCount = data.text.split(/\s+/).filter(Boolean).length;
    const tokenEstimate = Math.round(wordCount * 1.3);

    // PERF: Use Map for O(1) lookup instead of O(n) findIndex()
    const listPosition = filteredChunksMap.get(selectedChunkId);
    const displayNumber = listPosition !== undefined ? listPosition + 1 : '?';

    const hasConditions = data.conditions?.enabled && data.conditions?.rules?.length > 0;
    const hasSummaries = data.summaries?.length > 0;

    // Feature gating — EventBase chat ignores per-chunk enabled/keywords/conditions/links
    // (its retrieval re-ranks by importance/persist/recency). Lorebook WI honors
    // enabled, keywords, conditions, context, and XML tag, but injects through
    // <VectFoxLorebook> at global WI position/depth without chunk links or summaries.
    const isEventBase = isEventBaseCollection();
    const isLorebook = isLorebookCollection();
    const showEnabledToggle = !isEventBase;
    const showKeywords = !isEventBase;
    const showConditions = !isEventBase;
    const showChunkLinks = !isEventBase && !isLorebook;
    const showSummaries = !isLorebook;
    const showPositionControls = !isLorebook;

    panel.html(`
        <!-- Header -->
        <div class="vectfox-detail-header">
            <!-- Chunk Name - Primary/Biggest -->
            <div class="vectfox-detail-name-section">
                <input type="text" class="vectfox-chunk-name-input" id="VectFox_chunk_name"
                       placeholder="Name this chunk..."
                       value="${StringUtils.escapeHtml(data.name || '')}">
            </div>
            <button class="vectfox-detail-delete${bulkSelectMode ? ' vectfox-btn-dimmed' : ''}" id="VectFox_delete_chunk" ${bulkSelectMode ? 'disabled' : ''}>
                <i class="fa-solid fa-trash"></i> Delete
            </button>
        </div>

        <!-- Chunk Info Bar - Secondary -->
        <div class="vectfox-detail-info-bar">
            <span class="vectfox-info-item">
                <span class="vectfox-info-label">Chunk</span>
                <span class="vectfox-info-value">#${displayNumber}</span>
            </span>
            <span class="vectfox-info-divider">•</span>
            <span class="vectfox-info-item">
                <span class="vectfox-info-label">${isLorebook ? 'Entry' : 'from Message'}</span>
                <span class="vectfox-info-value">#${isLorebook && chunk.metadata?.entryUid != null ? chunk.metadata.entryUid : chunk.index}</span>
            </span>
            <span class="vectfox-info-divider">•</span>
            <span class="vectfox-info-item vectfox-info-hash" title="Click to copy hash" id="VectFox_copy_hash">
                <span class="vectfox-info-value">${chunk.hash}</span>
            </span>
        </div>

        <!-- Content -->
        <div class="vectfox-detail-content">
            <!-- Text Block - Editable Textarea -->
            <div class="vectfox-detail-text-block">
                <label class="vectfox-detail-text-label" for="VectFox_chunk_text">
                    <i class="fa-solid fa-pen"></i> Entry text <span class="vectfox-section-hint">${isLorebook ? '(updates search vector; live ST World Info text is injected at generation time)' : '(edit directly, then click Save above)'}</span>
                </label>
                <textarea class="vectfox-detail-text vectfox-detail-text-area" id="VectFox_chunk_text" rows="6">${StringUtils.escapeHtml(data.text)}</textarea>
                <div class="vectfox-detail-text-meta">
                    <span id="VectFox_text_stats">${wordCount} words • ~${tokenEstimate} tokens</span>
                </div>
            </div>

            <!-- EventBase Metadata Section (read-only) -->
            ${isEventBase ? `
            <div class="vectfox-detail-section vectfox-eventbase-meta">
                <div class="vectfox-detail-section-title">
                    <i class="fa-solid fa-database"></i> Event Metadata
                    <span class="vectfox-section-hint">(extracted by EventBase)</span>
                </div>
                <div class="vectfox-eventbase-meta-grid">
                    <div class="vectfox-meta-row">
                        <span class="vectfox-meta-label">Type</span>
                        <span class="vectfox-meta-value">${data.eventType
                            ? `<span class="vectfox-event-type-badge">${StringUtils.escapeHtml(data.eventType)}</span>`
                            : '<span class="vectfox-meta-empty">—</span>'}</span>
                    </div>
                    <div class="vectfox-meta-row">
                        <span class="vectfox-meta-label">Importance</span>
                        <span class="vectfox-meta-value">${data.importance != null
                            ? `<span class="vectfox-importance-badge vectfox-imp-${Math.min(10, Math.max(1, Math.round(data.importance)))}">${data.importance}<span class="vectfox-imp-scale">/10</span></span>`
                            : '<span class="vectfox-meta-empty">—</span>'}</span>
                    </div>
                    <div class="vectfox-meta-row">
                        <span class="vectfox-meta-label">Concepts</span>
                        <span class="vectfox-meta-value">${data.concepts.length
                            ? data.concepts.map(c => `<span class="vectfox-concept-tag">${StringUtils.escapeHtml(c)}</span>`).join('')
                            : '<span class="vectfox-meta-empty">—</span>'}</span>
                    </div>
                    <div class="vectfox-meta-row">
                        <span class="vectfox-meta-label">Items</span>
                        <span class="vectfox-meta-value">${data.eventItems.length
                            ? data.eventItems.map(it => `<span class="vectfox-concept-tag">${StringUtils.escapeHtml(it)}</span>`).join('')
                            : '<span class="vectfox-meta-empty">—</span>'}</span>
                    </div>
                    ${data.openThreads.length ? `
                    <div class="vectfox-meta-row vectfox-meta-row-full">
                        <span class="vectfox-meta-label">Open Threads</span>
                        <ul class="vectfox-open-threads-list">
                            ${data.openThreads.map(t => `<li>${StringUtils.escapeHtml(t)}</li>`).join('')}
                        </ul>
                    </div>
                    ` : ''}
                </div>
            </div>
            ` : ''}

            <!-- Status Section -->
            ${showEnabledToggle ? `
            <div class="vectfox-detail-section">
                <div class="vectfox-detail-section-title">Status</div>
                <div class="vectfox-detail-status-row">
                    ${showEnabledToggle ? `
                    <div class="vectfox-detail-toggle-item">
                        <span class="vectfox-toggle-label">Enabled</span>
                        <label class="vectfox-toggle-switch">
                            <input type="checkbox" id="VectFox_detail_enabled" ${data.enabled ? 'checked' : ''}>
                            <span class="vectfox-toggle-slider"></span>
                        </label>
                    </div>
                    ` : ''}
                </div>
            </div>
            ` : ''}

            <!-- Prompt Context Section -->
            <div class="vectfox-detail-section">
                <div class="vectfox-detail-section-title">
                    <i class="fa-solid fa-quote-left"></i> Prompt Context
                    <span class="vectfox-section-hint">(help AI understand this chunk)</span>
                </div>
                <div class="vectfox-detail-context">
                    <textarea class="vectfox-chunk-context-input" id="VectFox_chunk_context"
                              placeholder="e.g., A secret {{char}} keeps hidden from {{user}}"
                              rows="2">${StringUtils.escapeHtml(data.context || '')}</textarea>
                    <div class="vectfox-context-xmltag-row">
                        <label>XML tag:</label>
                        <input type="text" class="vectfox-chunk-xmltag-input" id="VectFox_chunk_xmltag"
                               placeholder="e.g., secret" value="${StringUtils.escapeHtml(data.xmlTag || '')}">
                    </div>
                    ${showPositionControls ? `
                    <div class="vectfox-context-injection-row">
                        <label>Injection position:</label>
                        <select id="VectFox_chunk_position" class="vectfox-chunk-position-select">
                            <option value="" ${data.position == null ? 'selected' : ''}>Use default</option>
                            <option value="2" ${data.position === 2 ? 'selected' : ''}>Before Main Prompt</option>
                            <option value="0" ${data.position === 0 ? 'selected' : ''}>After Main Prompt</option>
                            <option value="1" ${data.position === 1 ? 'selected' : ''}>In-Chat @ Depth</option>
                        </select>
                    </div>
                    <div class="vectfox-context-depth-row" id="VectFox_chunk_depth_row" style="display: ${data.position === 1 ? 'flex' : 'none'};">
                        <label>Depth: <span id="VectFox_chunk_depth_value">${data.depth ?? 2}</span></label>
                        <input type="range" id="VectFox_chunk_depth" class="vectfox-chunk-depth-slider"
                               min="0" max="50" step="1" value="${data.depth ?? 2}">
                    </div>
                    ` : ''}
                    <div class="vectfox-context-hint">Supports {{user}} and {{char}}. XML tag wraps just this chunk.</div>
                </div>
            </div>

            <!-- Keywords Section -->
            ${showKeywords ? `
            <div class="vectfox-detail-section">
                <div class="vectfox-detail-section-header">
                    <span class="vectfox-detail-section-title">Keywords <span class="vectfox-section-hint">(boost when query matches)</span></span>
                    <button class="vectfox-keyword-mode-toggle" id="VectFox_keyword_mode" title="Toggle plaintext mode">
                        <i class="fa-solid ${plaintextKeywordMode ? 'fa-tag' : 'fa-code'}"></i>
                    </button>
                </div>
                <div class="vectfox-detail-keywords" id="VectFox_keywords_container">
                    ${plaintextKeywordMode ? `
                        <textarea class="vectfox-keyword-plaintext" id="VectFox_keywords_plaintext" placeholder="keyword:1.5x, another:2x, plain">${data.keywords.map(k => k.weight !== 1.0 ? `${k.text}:${k.weight}x` : k.text).join(', ')}</textarea>
                        <div class="vectfox-keyword-plaintext-hint">Format: keyword:2x for boost, or just keyword (defaults to 1.5x)</div>
                    ` : `
                        <div class="vectfox-keywords-list">
                            ${data.keywords.map((k, idx) => `
                                <span class="vectfox-keyword-tag" data-index="${idx}">
                                    <span class="vectfox-keyword-tag-text">${StringUtils.escapeHtml(k.text || 'unnamed')}</span>
                                    <span class="vectfox-keyword-tag-weight">${k.weight}x</span>
                                    <i class="fa-solid fa-xmark vectfox-keyword-remove" data-index="${idx}"></i>
                                </span>
                            `).join('')}
                        </div>
                        <button class="vectfox-keyword-add" id="VectFox_add_keyword">+ Add keyword...</button>
                    `}
                </div>
            </div>
            ` : ''}

            <!-- Conditions Section -->
            ${showConditions ? `
            <div class="vectfox-detail-section">
                <div class="vectfox-detail-section-title">Conditions</div>
                <div class="vectfox-detail-conditions">
                    <div class="vectfox-conditions-header">
                        <label class="vectfox-conditions-toggle">
                            <input type="checkbox" id="VectFox_conditions_enabled" ${data.conditions?.enabled ? 'checked' : ''}>
                            <span>Enable conditional activation</span>
                        </label>
                        <div class="vectfox-conditions-logic">
                            <button class="vectfox-logic-btn ${data.conditions?.logic === 'AND' ? 'active' : ''}" data-logic="AND">AND</button>
                            <button class="vectfox-logic-btn ${data.conditions?.logic === 'OR' ? 'active' : ''}" data-logic="OR">OR</button>
                        </div>
                    </div>
                    <div class="vectfox-conditions-list" id="VectFox_conditions_list">
                        ${(data.conditions?.rules || []).map((rule, i) => `
                            <div class="vectfox-condition-item" data-index="${i}">
                                <span class="vectfox-condition-item-num">${i + 1}.</span>
                                <span class="vectfox-condition-item-text">${StringUtils.escapeHtml(formatConditionRule(rule))}</span>
                                <i class="fa-solid fa-xmark vectfox-condition-item-remove"></i>
                            </div>
                        `).join('')}
                    </div>
                    <button class="vectfox-add-condition-btn" id="VectFox_add_condition">+ Add Condition Rule</button>
                </div>
            </div>
            ` : ''}

            <!-- Chunk Links Section -->
            ${showChunkLinks ? `
            <div class="vectfox-detail-section">
                <div class="vectfox-detail-section-title">
                    <i class="fa-solid fa-link"></i> Chunk Links
                    <span class="vectfox-section-hint">(pull related chunks into results)</span>
                </div>
                <div class="vectfox-detail-links">
                    <div class="vectfox-links-list" id="VectFox_links_list">
                        ${(data.chunkLinks || []).map((link, i) => `
                            <div class="vectfox-link-item ${link.mode}" data-index="${i}">
                                <span class="vectfox-link-mode-badge ${link.mode}">${link.mode === 'force' ? '🔗 Force' : '〰️ Soft'}</span>
                                <span class="vectfox-link-target" title="Target hash: ${link.targetHash}">${link.targetHash.toString().substring(0, 12)}...</span>
                                <i class="fa-solid fa-xmark vectfox-link-item-remove"></i>
                            </div>
                        `).join('')}
                    </div>
                    <div class="vectfox-links-help">
                        <span class="vectfox-help-badge force">Force</span> = Target chunk MUST appear if this chunk appears<br>
                        <span class="vectfox-help-badge soft">Soft</span> = Target chunk gets score boost if this chunk appears
                    </div>
                    <button class="vectfox-add-link-btn" id="VectFox_add_link">+ Add Link</button>
                </div>
            </div>
            ` : ''}

            <!-- Summaries Section -->
            ${showSummaries ? `
            <div class="vectfox-detail-section">
                <div class="vectfox-detail-section-title">Dual-Vector Summaries</div>
                <div class="vectfox-detail-summaries">
                    <div class="vectfox-summaries-header">
                        <span>Alternative search vectors for this chunk</span>
                    </div>
                    <div class="vectfox-summaries-list" id="VectFox_summaries_list">
                        ${(data.summaries || []).map((summary, i) => {
                            const summaryHash = getStringHash(summary);
                            return `
                            <div class="vectfox-summary-item" data-index="${i}">
                                <div class="vectfox-summary-item-content">
                                    <span class="vectfox-summary-item-text">${StringUtils.escapeHtml(summary)}</span>
                                    <span class="vectfox-summary-item-hash" title="Summary vector hash">#${summaryHash}</span>
                                </div>
                                <i class="fa-solid fa-xmark vectfox-summary-item-remove"></i>
                            </div>
                        `}).join('')}
                    </div>
                    <button class="vectfox-add-summary-btn" id="VectFox_add_summary">+ Add Summary</button>
                </div>
            </div>
            ` : ''}
        </div>
    `);

    bindDetailEvents();
}

export function formatConditionRule(rule) {
    if (!rule || !rule.type) return 'Unknown condition';

    const isNegated = Boolean(rule.negate ?? rule.negated);
    const negation = isNegated ? 'NOT ' : '';
    const s = rule.settings || {};
    const legacyVal = s.value ?? rule.value ?? '';

    switch (rule.type) {
        case 'pattern': {
            const patterns = Array.isArray(s.patterns) && s.patterns.length
                ? s.patterns.join(', ')
                : legacyVal;
            return `${negation}Pattern: "${patterns}"`;
        }
        case 'speaker': {
            const speakers = Array.isArray(s.values) && s.values.length
                ? s.values.join(', ')
                : legacyVal;
            return `${negation}Speaker: ${speakers || '(none)'}`;
        }
        case 'messageCount': {
            if (s.count != null) {
                const op = s.operator || '>=';
                return `${negation}Message Count ${op} ${s.count}`;
            }
            const match = String(legacyVal).match(/^([><=!]+)?(\d+)$/);
            if (match) {
                return `${negation}Message Count ${match[1] || '>='} ${match[2]}`;
            }
            return `${negation}Message Count: ${legacyVal || '(empty)'}`;
        }
        case 'emotion': {
            const emotions = Array.isArray(s.values) && s.values.length
                ? s.values.join(', ')
                : legacyVal;
            return `${negation}Emotion: ${emotions || '(none)'}`;
        }
        case 'isGroupChat': {
            const expected = s.expected ?? s.isGroup;
            if (expected === false) return `${negation}Solo Chat Only`;
            return `${negation}Group Chat Only`;
        }
        case 'timeOfDay': {
            if (s.startTime || s.endTime) {
                return `${negation}Time of Day: ${s.startTime || '00:00'}–${s.endTime || '23:59'}`;
            }
            if (!legacyVal) return `${negation}Time of Day: (no time set)`;
            return `${negation}Time of Day: ${legacyVal}`;
        }
        case 'randomChance': {
            const percent = s.probability ?? s.percent ?? (legacyVal || 50);
            return `${negation}Random Chance: ${percent}%`;
        }
        default:
            return `${negation}${rule.type}: ${legacyVal || '(empty)'}`;
    }
}

// ============================================================================
// EVENT BINDING
// ============================================================================

function bindEvents() {
    // Save & Discard
    $('#VectFox_visualizer_save').on('click', saveAllChanges);
    $('#VectFox_visualizer_discard').on('click', async function() {
        if (!hasUnsavedChanges) return;
        const ok = await confirmDialog('Discard all unsaved changes?', {
            okButton: 'Discard',
            cancelButton: 'Keep Editing',
        });
        if (ok) {
            discardAllChanges();
            toastr.info('Unsaved changes discarded', 'VectFox');
        }
    });

    // Close
    $('#VectFox_visualizer_close').on('click', closeVisualizer);
    $('#VectFox_visualizer_modal').on('mousedown touchstart', function(e) {
        e.stopPropagation();
    });
    $('#VectFox_visualizer_modal').on('click', function(e) {
        if (e.target === this) closeVisualizer();
    });

    // Escape key closes condition/link sub-overlay first, then Visualizer (with unsaved check)
    $(document)
        .off('keydown.vectfox_visualizer')
        .on('keydown.vectfox_visualizer', function(e) {
            if (e.key !== 'Escape') return;
            if (!$('#VectFox_visualizer_modal').is(':visible')) return;
            if ($('.popup:visible').length > 0) return;

            if ($('#VectFox_condition_editor').length) {
                e.preventDefault();
                $('#VectFox_condition_editor').remove();
                return;
            }
            if ($('#VectFox_link_editor').length) {
                e.preventDefault();
                $('#VectFox_link_editor').remove();
                return;
            }
            e.preventDefault();
            closeVisualizer();
        });

    // Search
    $('#VectFox_chunk_search').on('input', debounce(function() {
        searchQuery = $(this).val();
        displayStart = 0;
        displayLimit = 50;
        applyFilters();
        renderChunkList();
    }, 200));

    // Sort
    $('#VectFox_chunk_sort').on('change', function() {
        sortBy = $(this).val();
        displayStart = 0;
        displayLimit = 50;
        applyFilters();
        renderChunkList();
    });

    // Filter
    $('#VectFox_chunk_filter').on('change', function() {
        filterBy = $(this).val();
        displayStart = 0;
        displayLimit = 50;
        applyFilters();
        renderChunkList();
    });

    // Fetch limit (0 = no limit)
    $('#VectFox_fetch_limit').on('change', function() {
        const val = parseInt($(this).val());
        chunkFetchLimit = isNaN(val) || val < 0 ? 0 : val;
        $(this).val(chunkFetchLimit);
    });

    // Reload button
    $('#VectFox_reload_chunks').off('click').on('click', function() {
        if (onReloadCallback) onReloadCallback(chunkFetchLimit);
    });

    // Entry selection
    $('#VectFox_visualizer_modal').on('click', '.vectfox-chunk-item', async function(e) {
        if ($(e.target).hasClass('vectfox-bulk-checkbox')) return;
        e.preventDefault();
        e.stopPropagation();
        const uid = $(this).attr('data-uid');
        if (!uid) return;
        if (hasUnsavedChanges && uid !== selectedChunkId) {
            if (!await confirmDialog('You have unsaved changes. Discard them and switch entries?', {
                okButton: 'Discard & Switch',
                cancelButton: 'Keep Editing',
            })) {
                return;
            }
            discardAllChanges();
        }
        selectedChunkId = uid;
        renderChunkList();
        renderDetailPanel();
    });

    // Load earlier / Load more
    $('#VectFox_visualizer_modal').on('click', '#VectFox_load_earlier', function() {
        displayStart = Math.max(0, displayStart - 50);
        renderChunkList();
    });
    $('#VectFox_visualizer_modal').on('click', '#VectFox_load_more', function() {
        displayLimit += 50;
        renderChunkList();
    });

    // Bulk mode
    $('#VectFox_bulk_mode').on('change', function() {
        bulkSelectMode = $(this).is(':checked');
        if (!bulkSelectMode) {
            selectedChunksSet.clear();
            $('#VectFox_bulk_delete').text('Delete Selected');
        }
        $('#VectFox_bulk_buttons').toggle(bulkSelectMode);
        $('#VectFox_delete_chunk').prop('disabled', bulkSelectMode).toggleClass('vectfox-btn-dimmed', bulkSelectMode);
        renderChunkList();
    });

    // Per-entry bulk checkboxes
    $('#VectFox_chunk_list').on('change', '.vectfox-bulk-checkbox', function(e) {
        e.stopPropagation();
        const uid = $(this).data('uid');
        if ($(this).is(':checked')) {
            selectedChunksSet.add(uid);
        } else {
            selectedChunksSet.delete(uid);
        }
        $(this).closest('.vectfox-chunk-item').toggleClass('bulk-checked', $(this).is(':checked'));
        const count = selectedChunksSet.size;
        const label = count > 0 ? ` (${count})` : '';
        $('#VectFox_bulk_enable').text(`Enable${label}`);
        $('#VectFox_bulk_disable').text(`Disable${label}`);
        $('#VectFox_bulk_delete').text(count > 0 ? `Delete Selected (${count})` : 'Delete Selected');
    });

    $('#VectFox_bulk_enable').on('click', () => bulkSetEnabled(true));
    $('#VectFox_bulk_disable').on('click', () => bulkSetEnabled(false));
    $('#VectFox_bulk_delete').on('click', () => bulkDelete());
}

function bindDetailEvents() {
    const chunk = allChunksMap.get(selectedChunkId);
    if (!chunk) return;

    const originalText = chunk.text;

    // Auto-size textarea to content
    const $textArea = $('#VectFox_chunk_text');
    const resizeTextArea = () => {
        const el = $textArea[0];
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${Math.min(480, Math.max(120, el.scrollHeight + 4))}px`;
    };
    resizeTextArea();

    // Copy hash to clipboard
    $('#VectFox_copy_hash').off('click').on('click', async function() {
        try {
            await navigator.clipboard.writeText(String(chunk.hash));
            toastr.success('Entry ID copied to clipboard', 'VectFox');
        } catch {
            toastr.info(`ID: ${chunk.hash}`, 'VectFox');
        }
    });

    // Entry name input
    $('#VectFox_chunk_name').on('input', debounce(function() {
        const name = $(this).val().trim();
        chunk.data.name = name || null;
        updateChunkData(chunk.hash, { name: chunk.data.name });
        renderChunkList();
    }, 300));

    // Inline textarea editing — preserves newlines cleanly and feeds into unified Save
    $textArea.on('input', function() {
        resizeTextArea();
        const newText = String($(this).val() ?? '');
        const trimmed = newText.trim();
        const wc = trimmed ? trimmed.split(/\s+/).length : 0;
        $('#VectFox_text_stats').text(`${wc} words • ~${Math.round(wc * 1.3)} tokens`);

        if (newText !== originalText) {
            updateChunkData(chunk.hash, { text: newText });
        } else {
            const existing = pendingChanges.get(chunk.hash);
            if (existing) {
                delete existing.text;
                if (Object.keys(existing).length === 0) {
                    pendingChanges.delete(chunk.hash);
                }
            }
            hasUnsavedChanges = pendingChanges.size > 0;
            _syncSaveButtonState();
        }
    });

    // Enabled toggle
    $('#VectFox_detail_enabled').on('change', function() {
        const enabled = $(this).is(':checked');
        updateChunkData(chunk.hash, { enabled });
        chunk.data.enabled = enabled;
        renderChunkList();
    });

    // Prompt context input
    $('#VectFox_chunk_context').on('input', debounce(function() {
        const context = $(this).val();
        chunk.data.context = context || '';
        updateChunkData(chunk.hash, { context: chunk.data.context });
    }, 300));

    // XML tag input (sanitize to alphanumeric + underscore/hyphen)
    $('#VectFox_chunk_xmltag').on('input', debounce(function() {
        const sanitized = $(this).val().replace(/[^a-zA-Z0-9_-]/g, '');
        $(this).val(sanitized);
        chunk.data.xmlTag = sanitized || '';
        updateChunkData(chunk.hash, { xmlTag: chunk.data.xmlTag });
    }, 300));

    // Injection position select
    $('#VectFox_chunk_position').on('change', function() {
        const val = $(this).val();
        const position = val === '' ? null : parseInt(val, 10);
        chunk.data.position = position;
        updateChunkData(chunk.hash, { position: chunk.data.position });
        // Show/hide depth row
        $('#VectFox_chunk_depth_row').toggle(position === 1);
    });

    // Injection depth slider (preserve explicit 0 instead of coercing to 2)
    $('#VectFox_chunk_depth').on('input', function() {
        const parsed = parseInt($(this).val(), 10);
        const depth = Number.isFinite(parsed) ? parsed : 2;
        $('#VectFox_chunk_depth_value').text(depth);
        chunk.data.depth = depth;
        updateChunkData(chunk.hash, { depth: chunk.data.depth });
    });

    // Delete chunk
    $('#VectFox_delete_chunk').on('click', () => deleteChunk(chunk));

    // Keyword mode toggle (plaintext vs badge)
    $('#VectFox_keyword_mode').on('click', function() {
        // If in plaintext mode, parse and save before switching
        if (plaintextKeywordMode) {
            const plaintext = $('#VectFox_keywords_plaintext').val();
            chunk.data.keywords = parsePlaintextKeywords(plaintext);
            updateChunkData(chunk.hash, { keywords: chunk.data.keywords });
        }
        plaintextKeywordMode = !plaintextKeywordMode;
        renderDetailPanel();
    });

    // Plaintext keywords - save on blur
    $('#VectFox_keywords_plaintext').on('blur', function() {
        const plaintext = $(this).val();
        chunk.data.keywords = parsePlaintextKeywords(plaintext);
        updateChunkData(chunk.hash, { keywords: chunk.data.keywords });
    });

    // Keywords - add new
    $('#VectFox_add_keyword').on('click', function() {
        $(this).replaceWith('<input type="text" class="vectfox-keyword-input" id="VectFox_keyword_input" placeholder="Enter keyword...">');
        $('#VectFox_keyword_input').focus().on('keydown', function(e) {
            if (e.key === 'Enter') {
                const keyword = $(this).val().trim();
                if (keyword && !chunk.data.keywords.some(k => k.text === keyword)) {
                    chunk.data.keywords.push({ text: keyword, weight: 1.5 }); // Default 1.5x boost
                    updateChunkData(chunk.hash, { keywords: chunk.data.keywords });
                }
                renderDetailPanel();
            } else if (e.key === 'Escape') {
                renderDetailPanel();
            }
        }).on('blur', function() {
            renderDetailPanel();
        });
    });

    // Keyword remove button
    $('.vectfox-keyword-remove').on('click', function() {
        const index = $(this).data('index');
        chunk.data.keywords.splice(index, 1);
        updateChunkData(chunk.hash, { keywords: chunk.data.keywords });
        renderDetailPanel();
    });

    // Conditions
    $('#VectFox_conditions_enabled').on('change', function() {
        chunk.data.conditions.enabled = $(this).is(':checked');
        updateChunkData(chunk.hash, { conditions: chunk.data.conditions });
    });

    $('.vectfox-logic-btn').on('click', function() {
        const logic = $(this).data('logic');
        chunk.data.conditions.logic = logic;
        updateChunkData(chunk.hash, { conditions: chunk.data.conditions });
        $('.vectfox-logic-btn').removeClass('active');
        $(this).addClass('active');
    });

    $('.vectfox-condition-item-remove').on('click', function() {
        const index = $(this).closest('.vectfox-condition-item').data('index');
        chunk.data.conditions.rules.splice(index, 1);
        updateChunkData(chunk.hash, { conditions: chunk.data.conditions });
        renderDetailPanel();
        renderChunkList();
    });

    // Add condition rule
    $('#VectFox_add_condition').on('click', function() {
        openConditionEditor(chunk);
    });

    // Chunk links
    $('#VectFox_add_link').on('click', function() {
        openLinkEditor(chunk);
    });

    $('.vectfox-link-item-remove').on('click', function() {
        const index = $(this).closest('.vectfox-link-item').data('index');
        chunk.data.chunkLinks.splice(index, 1);
        updateChunkData(chunk.hash, { chunkLinks: chunk.data.chunkLinks });
        renderDetailPanel();
    });

    // Summaries
    $('.vectfox-summary-item-remove').on('click', function() {
        const index = $(this).closest('.vectfox-summary-item').data('index');
        const summaryText = chunk.data.summaries[index];

        // Track for deletion on save
        if (!chunk.data._deletedSummaries) chunk.data._deletedSummaries = [];
        chunk.data._deletedSummaries.push(summaryText);

        // Remove from local data
        chunk.data.summaries.splice(index, 1);
        updateChunkData(chunk.hash, { summaries: chunk.data.summaries, _deletedSummaries: chunk.data._deletedSummaries });
        renderDetailPanel();
    });

    $('#VectFox_add_summary').on('click', async function() {
        const summary = await promptDialog('Enter summary text:');
        if (summary && summary.trim()) {
            const summaryText = summary.trim();

            // Track for vectorization on save
            if (!chunk.data._newSummaries) chunk.data._newSummaries = [];
            chunk.data._newSummaries.push(summaryText);

            // Add to local data
            chunk.data.summaries.push(summaryText);
            updateChunkData(chunk.hash, { summaries: chunk.data.summaries, _newSummaries: chunk.data._newSummaries });
            renderDetailPanel();
        }
    });
}

/**
 * Parse plaintext keywords format: "keyword:2x, another:1.5x, plain"
 */
function parsePlaintextKeywords(text) {
    if (!text || !text.trim()) return [];

    return text.split(',').map(item => {
        const trimmed = item.trim();
        if (!trimmed) return null;

        // Check for weight suffix like :2x or :1.5x
        const match = trimmed.match(/^(.+?):(\d+\.?\d*)x?$/i);
        if (match) {
            return { text: match[1].trim(), weight: parseFloat(match[2]) };
        }
        // No weight specified, default to 1.5x
        return { text: trimmed, weight: 1.5 };
    }).filter(Boolean);
}

// ============================================================================
// CONDITION EDITOR
// ============================================================================

const CONDITION_TYPES = [
    { value: 'pattern', label: 'Pattern Match', icon: '🔍' },
    { value: 'speaker', label: 'Speaker', icon: '💬' },
    { value: 'messageCount', label: 'Message Count', icon: '📊' },
    { value: 'emotion', label: 'Emotion', icon: '😊' },
    { value: 'isGroupChat', label: 'Group Chat', icon: '👥' },
    { value: 'timeOfDay', label: 'Time of Day', icon: '🕐' },
    { value: 'randomChance', label: 'Random Chance', icon: '🎲' },
];

function _renderConditionSettingsFields(type) {
    switch (type) {
        case 'pattern':
            return `
                <label>Patterns (comma-separated or /regex/)</label>
                <input type="text" id="VectFox_condition_patterns" class="vectfox-editor-input" placeholder="e.g. dragon, sword, /fire\\s+ball/i">
                <div style="display:flex; gap:8px; margin-top:8px;">
                    <div style="flex:1;">
                        <label>Scan Depth (messages)</label>
                        <input type="number" id="VectFox_condition_scan_depth" class="vectfox-editor-input" min="1" max="50" value="3">
                    </div>
                    <div style="flex:1;">
                        <label>Search In</label>
                        <select id="VectFox_condition_search_in" class="vectfox-editor-select">
                            <option value="any">Any message</option>
                            <option value="user">User messages</option>
                            <option value="assistant">AI messages</option>
                        </select>
                    </div>
                </div>
            `;
        case 'speaker':
            return `
                <label>Speaker Name(s) (comma-separated)</label>
                <input type="text" id="VectFox_condition_values" class="vectfox-editor-input" placeholder="e.g. Alice, Bob">
            `;
        case 'messageCount':
            return `
                <div style="display:flex; gap:8px;">
                    <div style="flex:1;">
                        <label>Operator</label>
                        <select id="VectFox_condition_operator" class="vectfox-editor-select">
                            <option value=">=">&gt;= (at least)</option>
                            <option value=">">&gt; (more than)</option>
                            <option value="<=">&lt;= (at most)</option>
                            <option value="<">&lt; (fewer than)</option>
                            <option value="==">== (exactly)</option>
                        </select>
                    </div>
                    <div style="flex:1;">
                        <label>Message Count</label>
                        <input type="number" id="VectFox_condition_count" class="vectfox-editor-input" min="0" value="10">
                    </div>
                </div>
            `;
        case 'emotion':
            return `
                <label>Emotion(s) (comma-separated: joy, anger, sadness, fear, surprise, love, neutral)</label>
                <input type="text" id="VectFox_condition_values" class="vectfox-editor-input" placeholder="e.g. anger, fear">
            `;
        case 'isGroupChat':
            return `
                <label>Group Chat State</label>
                <select id="VectFox_condition_expected" class="vectfox-editor-select">
                    <option value="true">Active only in group chats</option>
                    <option value="false">Active only in solo chats</option>
                </select>
            `;
        case 'timeOfDay':
            return `
                <div style="display:flex; gap:8px;">
                    <div style="flex:1;">
                        <label>Start Time (HH:MM)</label>
                        <input type="time" id="VectFox_condition_start_time" class="vectfox-editor-input" value="09:00">
                    </div>
                    <div style="flex:1;">
                        <label>End Time (HH:MM)</label>
                        <input type="time" id="VectFox_condition_end_time" class="vectfox-editor-input" value="17:00">
                    </div>
                </div>
            `;
        case 'randomChance':
            return `
                <label>Trigger Probability (0–100%)</label>
                <input type="number" id="VectFox_condition_probability" class="vectfox-editor-input" min="0" max="100" value="50">
            `;
        default:
            return `
                <label>Value</label>
                <input type="text" id="VectFox_condition_value" class="vectfox-editor-input" placeholder="Enter value...">
            `;
    }
}

function openConditionEditor(chunk) {
    const overlay = $(`
        <div class="vectfox-editor-overlay" id="VectFox_condition_editor">
            <div class="vectfox-editor-modal">
                <div class="vectfox-editor-header">
                    <h4><i class="fa-solid fa-bolt"></i> Add Condition Rule</h4>
                    <button class="vectfox-editor-close" id="VectFox_condition_close">×</button>
                </div>
                <div class="vectfox-editor-body">
                    <div class="vectfox-editor-field">
                        <label>Condition Type</label>
                        <select id="VectFox_condition_type" class="vectfox-editor-select">
                            ${CONDITION_TYPES.map(t => `<option value="${t.value}">${t.icon} ${t.label}</option>`).join('')}
                        </select>
                    </div>
                    <div class="vectfox-editor-field" id="VectFox_condition_settings">
                        ${_renderConditionSettingsFields('pattern')}
                    </div>
                    <div class="vectfox-editor-field">
                        <label class="vectfox-editor-checkbox">
                            <input type="checkbox" id="VectFox_condition_negate">
                            <span>Negate (NOT)</span>
                        </label>
                    </div>
                </div>
                <div class="vectfox-editor-footer">
                    <button class="vectfox-editor-btn cancel" id="VectFox_condition_cancel">Cancel</button>
                    <button class="vectfox-editor-btn primary" id="VectFox_condition_add">Add Condition</button>
                </div>
            </div>
        </div>
    `);

    $('.vectfox-visualizer-container').append(overlay);

    $('#VectFox_condition_type').on('change', function() {
        $('#VectFox_condition_settings').html(_renderConditionSettingsFields($(this).val()));
    });

    $('#VectFox_condition_close, #VectFox_condition_cancel').on('click', () => overlay.remove());
    overlay.on('click', function(e) {
        if (e.target === this) overlay.remove();
    });

    $('#VectFox_condition_add').on('click', function() {
        const type = String($('#VectFox_condition_type').val() || 'pattern');
        const negate = $('#VectFox_condition_negate').is(':checked');
        let settings = {};

        if (type === 'pattern') {
            const patterns = ($('#VectFox_condition_patterns').val() || '')
                .split(',')
                .map(s => s.trim())
                .filter(Boolean);
            if (patterns.length === 0) {
                toastr.warning('Please enter at least one pattern', 'VectFox');
                return;
            }
            const scanDepth = Math.max(1, parseInt($('#VectFox_condition_scan_depth').val(), 10) || 3);
            const searchIn = String($('#VectFox_condition_search_in').val() || 'any');
            settings = { patterns, scanDepth, searchIn };
        } else if (type === 'speaker' || type === 'emotion') {
            const values = ($('#VectFox_condition_values').val() || '')
                .split(',')
                .map(s => s.trim())
                .filter(Boolean);
            if (values.length === 0) {
                toastr.warning('Please enter at least one value', 'VectFox');
                return;
            }
            settings = { values };
        } else if (type === 'messageCount') {
            const operator = String($('#VectFox_condition_operator').val() || '>=');
            const count = parseInt($('#VectFox_condition_count').val(), 10);
            if (!Number.isFinite(count) || count < 0) {
                toastr.warning('Please enter a valid message count', 'VectFox');
                return;
            }
            settings = { operator, count };
        } else if (type === 'isGroupChat') {
            settings = { expected: $('#VectFox_condition_expected').val() === 'true' };
        } else if (type === 'timeOfDay') {
            const startTime = String($('#VectFox_condition_start_time').val() || '').trim();
            const endTime = String($('#VectFox_condition_end_time').val() || '').trim();
            if (!startTime || !endTime) {
                toastr.warning('Please choose both start and end times', 'VectFox');
                return;
            }
            settings = { startTime, endTime };
        } else if (type === 'randomChance') {
            const probability = parseInt($('#VectFox_condition_probability').val(), 10);
            if (!Number.isFinite(probability) || probability < 0 || probability > 100) {
                toastr.warning('Probability must be between 0 and 100', 'VectFox');
                return;
            }
            settings = { probability };
        } else {
            const value = ($('#VectFox_condition_value').val() || '').trim();
            if (!value) {
                toastr.warning('Please enter a value', 'VectFox');
                return;
            }
            settings = { value };
        }

        const rule = { type, negate, settings };

        if (!chunk.data.conditions.rules) {
            chunk.data.conditions.rules = [];
        }
        chunk.data.conditions.rules.push(rule);
        updateChunkData(chunk.hash, { conditions: chunk.data.conditions });

        overlay.remove();
        renderDetailPanel();
        renderChunkList();
        toastr.success('Condition added', 'VectFox');
    });
}

// ============================================================================
// LINK EDITOR
// ============================================================================

function openLinkEditor(chunk) {
    // Get available chunks to link to (excluding self)
    const availableChunks = allChunks.filter(c => c.hash !== chunk.hash);

    const overlay = $(`
        <div class="vectfox-editor-overlay" id="VectFox_link_editor">
            <div class="vectfox-editor-modal">
                <div class="vectfox-editor-header">
                    <h4><i class="fa-solid fa-link"></i> Add Chunk Link</h4>
                    <button class="vectfox-editor-close" id="VectFox_link_close">×</button>
                </div>
                <div class="vectfox-editor-body">
                    <div class="vectfox-editor-field">
                        <label>Link Mode</label>
                        <div class="vectfox-link-mode-selector">
                            <label class="vectfox-link-mode-option">
                                <input type="radio" name="link_mode" value="force" checked>
                                <span class="vectfox-link-mode-card force">
                                    <span class="icon">🔗</span>
                                    <span class="title">Force Link</span>
                                    <span class="desc">Target MUST appear when this chunk appears</span>
                                </span>
                            </label>
                            <label class="vectfox-link-mode-option">
                                <input type="radio" name="link_mode" value="soft">
                                <span class="vectfox-link-mode-card soft">
                                    <span class="icon">〰️</span>
                                    <span class="title">Soft Link</span>
                                    <span class="desc">Target gets score boost when this chunk appears</span>
                                </span>
                            </label>
                        </div>
                    </div>
                    <div class="vectfox-editor-field">
                        <label>Target Chunk</label>
                        <select id="VectFox_link_target" class="vectfox-editor-select">
                            ${availableChunks.map(c => {
                                const preview = c.data.text.substring(0, 40).replace(/\s+/g, ' ') + '...';
                                const name = c.data.name || preview;
                                return `<option value="${c.hash}">[Msg #${c.index}] ${StringUtils.escapeHtml(name)}</option>`;
                            }).join('')}
                        </select>
                    </div>
                </div>
                <div class="vectfox-editor-footer">
                    <button class="vectfox-editor-btn cancel" id="VectFox_link_cancel">Cancel</button>
                    <button class="vectfox-editor-btn primary" id="VectFox_link_add">Add Link</button>
                </div>
            </div>
        </div>
    `);

    $('.vectfox-visualizer-container').append(overlay);

    $('#VectFox_link_close, #VectFox_link_cancel').on('click', () => overlay.remove());
    overlay.on('click', function(e) {
        if (e.target === this) overlay.remove();
    });

    $('#VectFox_link_add').on('click', function() {
        const mode = $('input[name="link_mode"]:checked').val();
        const targetHash = $('#VectFox_link_target').val();

        if (!targetHash) {
            toastr.warning('Please select a target chunk', 'VectFox');
            return;
        }

        // Check for duplicate
        if (chunk.data.chunkLinks.some(l => l.targetHash === targetHash)) {
            toastr.warning('Link to this chunk already exists', 'VectFox');
            return;
        }

        chunk.data.chunkLinks.push({ targetHash, mode });
        updateChunkData(chunk.hash, { chunkLinks: chunk.data.chunkLinks });

        overlay.remove();
        renderDetailPanel();
        toastr.success('Link added', 'VectFox');
    });
}

// ============================================================================
// DELETE CHUNK
// ============================================================================

async function deleteChunk(chunk) {
    if (!await confirmDialog(`Delete entry #${chunk.index}? This cannot be undone.`, {
        okButton: 'Delete',
        cancelButton: 'Cancel',
    })) return;

    try {
        await deleteVectorItems(currentCollectionId, [chunk.hash], currentSettings);
        deleteChunkMetadata(chunk.hash);

        const idx = allChunks.findIndex(c => c.uniqueId === chunk.uniqueId);
        if (idx !== -1) allChunks.splice(idx, 1);

        document.dispatchEvent(new CustomEvent('vectfox:chunk-deleted', {
            detail: { collectionId: currentCollectionId, hashes: [chunk.hash] },
        }));

        selectedChunkId = null;
        applyFilters();
        renderChunkList();
        renderDetailPanel();
        toastr.success('Entry deleted', 'VectFox');
    } catch (error) {
        console.error('Failed to delete entry:', error);
        toastr.error('Failed to delete entry', 'VectFox');
    }
}

// ============================================================================
// BULK OPERATIONS
// ============================================================================

async function bulkDelete() {
    const targets = selectedChunksSet.size > 0
        ? filteredChunks.filter(c => selectedChunksSet.has(c.uniqueId))
        : [];
    if (targets.length === 0) {
        toastr.warning('No entries selected', 'VectFox');
        return;
    }
    if (!await confirmDialog(`Delete ${targets.length} selected entr${targets.length !== 1 ? 'ies' : 'y'}? This cannot be undone.`, {
        okButton: 'Delete Selected',
        cancelButton: 'Cancel',
    })) return;

    try {
        const hashes = targets.map(c => c.hash);
        await deleteVectorItems(currentCollectionId, hashes, currentSettings);
        for (const chunk of targets) {
            deleteChunkMetadata(chunk.hash);
            const idx = allChunks.findIndex(c => c.uniqueId === chunk.uniqueId);
            if (idx !== -1) allChunks.splice(idx, 1);
        }

        document.dispatchEvent(new CustomEvent('vectfox:chunk-deleted', {
            detail: { collectionId: currentCollectionId, hashes },
        }));

        selectedChunksSet.clear();
        if (targets.some(c => c.uniqueId === selectedChunkId)) selectedChunkId = null;
        $('#VectFox_bulk_delete').text('Delete Selected');
        applyFilters();
        renderChunkList();
        renderDetailPanel();
        toastr.success(`Deleted ${targets.length} entr${targets.length !== 1 ? 'ies' : 'y'}`, 'VectFox');
    } catch (error) {
        console.error('Failed to bulk delete entries:', error);
        toastr.error('Failed to delete entries', 'VectFox');
    }
}

function bulkSetEnabled(enabled) {
    // Operate on checked items when any are selected; otherwise on all filtered chunks.
    const targets = selectedChunksSet.size > 0
        ? filteredChunks.filter(c => selectedChunksSet.has(c.uniqueId))
        : filteredChunks;
    for (const chunk of targets) {
        chunk.data.enabled = enabled;
        updateChunkData(chunk.hash, { enabled });
    }
    renderChunkList();
    if (selectedChunkId) renderDetailPanel();
    // Reset button labels after action
    $('#VectFox_bulk_enable').text('Enable All');
    $('#VectFox_bulk_disable').text('Disable All');
    $('#VectFox_bulk_delete').text('Delete Selected');
    selectedChunksSet.clear();
    toastr.success(`${enabled ? 'Enabled' : 'Disabled'} ${targets.length} chunk${targets.length !== 1 ? 's' : ''}`, 'VectFox');
}


function debounce(func, wait) {
    let timeout;
    return function(...args) {
        clearTimeout(timeout);
        timeout = setTimeout(() => func.apply(this, args), wait);
    };
}

// ============================================================================
// INITIALIZATION
// ============================================================================

/**
 * Initialize the chunk visualizer module
 * Called from index.js on extension load
 */
export function initializeVisualizer() {
    console.log('VectFox: Chunk visualizer initialized');
    // No DOM setup needed - modal is created dynamically when opened
}

// ============================================================================
// EXPORTS
// ============================================================================

export { openVisualizer as default };
