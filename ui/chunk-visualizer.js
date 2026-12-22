/**
 * The entry editor: the entries of one collection, and everything about the chosen one.
 * Edits are kept until Save, also while you look at other entries. The markup is in ui/console/entry-editor.js.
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
import { log } from '../core/log.js';
import { detailMarkup, editorFooter, editorMarkup, pickMarkup, textStats } from './console/entry-editor.js';
import { esc } from './console/form.js';
import { copyConditions, ruleEditor } from './console/rules.js';
import { closeWindow, openWindow } from './console/shell.js';
import { confirmDialog } from './popup-dialogs.js';

const ID = 'VectFox_visualizer_modal';
const PAGE = 50;
/** The kinds of rules that make sense for one entry. */
const ENTRY_RULES = ['pattern', 'speaker', 'messageCount', 'emotion', 'isGroupChat', 'timeOfDay', 'randomChance'];

let currentResults = null;
let currentCollectionId = null;
let currentSettings = null;
let onReloadCallback = null;
let allChunks = [];
let filteredChunks = [];
let selectedChunkId = null; // A uniqueId: two entries can have the same hash.
let displayStart = 0;
let displayLimit = PAGE;
let chunkFetchLimit = 0; // 0 = all of them
let sortBy = 'index';
let filterBy = 'all';
let searchQuery = '';
let bulkSelectMode = false;
let selectedChunksSet = new Set(); // uniqueIds
let lastOpenedCollectionId = null;
let pendingChanges = new Map(); // hash -> { keywords, enabled, conditions, text, ... }
let plaintextKeywordMode = false;
let isSaving = false;

const byId = id => document.getElementById(id);
const entries = n => `${n.toLocaleString()} ${n === 1 ? 'entry' : 'entries'}`;
const currentChunk = () => allChunks.find(({ uniqueId }) => uniqueId === selectedChunkId);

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

// Phase B (read-source refactor): the vector backend payload is the source of truth for
// per-chunk fields. These are the ONLY fields still persisted to extension_settings on save
// — genuinely client-only state with no backend payload representation. Everything else goes
// to the backend via updateChunkMetadata.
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
    // fallback for entries the backend lacks (e.g. pre-fix text-edited chunks).
    // pick: first non-null wins. pickStr: also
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
        // Copies: an edit that is undone must not have changed what is stored.
        conditions: copyConditions(dbMeta.conditions || stored.conditions),
        chunkLinks: [...(dbMeta.chunkLinks || stored.chunkLinks || [])],
        summaries: [...(stored.summaries || [])], // client-only (dual-vector summaries), unchanged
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

function showPending() {
    const count = pendingChanges.size;
    const embedsAgain = [...pendingChanges.values()].some(({ text }) => typeof text === 'string');
    const saveButton = byId('VectFox_visualizer_save');
    if (!saveButton) return;
    saveButton.disabled = count === 0 || isSaving;
    saveButton.textContent = isSaving ? 'Saving…' : 'Save';
    byId('VectFox_visualizer_discard').hidden = count === 0 || isSaving;
    byId('VectFox_unsaved').textContent = count === 0 ? '' : `${entries(count)} changed.${embedsAgain ? ' New text is embedded again.' : ''}`;
}

function updateChunkData(hash, updates) {
    pendingChanges.set(hash, { ...pendingChanges.get(hash), ...updates });
    for (const chunk of allChunks) if (chunk.hash === hash) Object.assign(chunk.data, updates);
    showPending();
    redrawListSoon();
}

/** The text is as stored again. */
function dropTextChange(chunk) {
    chunk.data.text = chunk.text;
    const pending = pendingChanges.get(chunk.hash);
    if (pending) {
        delete pending.text;
        if (Object.keys(pending).length === 0) pendingChanges.delete(chunk.hash);
    }
    showPending();
    redrawListSoon();
}

async function saveEntry(hash, updates) {
    let activeHash = hash;
    let savedText;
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
        // If a later step fails, the next try goes on from here.
        const { text, ...rest } = updates;
        pendingChanges.delete(hash);
        pendingChanges.set(activeHash, rest);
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
    // extension_settings.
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
        await updateChunkMetadata(currentCollectionId, activeHash, metadataUpdates, currentSettings, {
            text: savedText ?? currentChunk?.data?.text ?? currentChunk?.text ?? '',
            title: effectiveTitle,
            keywords: effectiveKeywords,
        });
        allChunks.forEach(c => {
            if (c.hash === activeHash) {
                c.metadata = { ...(c.metadata || {}), ...structuredClone(metadataUpdates) };
                delete c.data._newSummaries;
                delete c.data._deletedSummaries;
            }
        });
    }

    // The Archive tab keeps its copies and search results right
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

async function saveAllChanges() {
    const count = pendingChanges.size;
    if (count === 0 || isSaving) return;
    const empty = allChunks.find(({ hash }) => pendingChanges.get(hash)?.text?.trim() === '');
    if (empty) {
        toastr.warning('An entry can\'t be empty. Delete it instead.', 'VectFox');
        selectEntry(empty.uniqueId);
        return;
    }

    isSaving = true;
    const body = byId(ID).querySelector('.vf-window-body');
    body.inert = true;
    showPending();
    try {
        for (const [hash, updates] of [...pendingChanges]) {
            const before = new Set(pendingChanges.keys());
            await saveEntry(hash, updates);
            // Saved under a new hash if the text changed.
            pendingChanges.delete(hash);
            for (const key of pendingChanges.keys()) if (!before.has(key)) pendingChanges.delete(key);
        }
        toastr.success(`Saved ${entries(count)}`, 'VectFox');
    } catch (error) {
        log.error('VectFox: Failed to save changes', error);
        toastr.error(`Not everything could be saved: ${error.message}`, 'VectFox');
    } finally {
        isSaving = false;
        body.inert = false;
        showPending();
        renderChunkList();
        renderDetailPanel();
    }
}

function discardAllChanges() {
    pendingChanges.clear();
    for (const chunk of allChunks) chunk.data = getChunkData(chunk);
    showPending();
    renderChunkList();
    renderDetailPanel();
}

const mayDiscard = action => pendingChanges.size === 0 || confirmDialog(
    `Your changes to ${entries(pendingChanges.size)} are not saved. ${action}`,
    { okButton: 'Don\'t save', cancelButton: 'Keep editing' },
);

// --- The window ---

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
    displayLimit = PAGE;
    searchQuery = '';
    bulkSelectMode = false;
    selectedChunksSet.clear();
    pendingChanges.clear();

    allChunks = (results?.chunks || []).map((chunk, idx) => ({
        ...chunk,
        uniqueId: `chunk_${idx}_${chunk.hash}`,
        data: getChunkData(chunk),
    }));

    const targetHash = results?.targetHash ?? null;
    if (targetHash !== null) filterBy = 'all';
    applyFilters();
    const targetIdx = targetHash === null ? -1 : filteredChunks.findIndex(c => String(c.hash) === String(targetHash));
    if (targetIdx !== -1) {
        selectedChunkId = filteredChunks[targetIdx].uniqueId;
        if (targetIdx >= displayLimit) {
            // Only the part around it, instead of thousands of rows.
            displayStart = Math.max(0, targetIdx - 20);
            displayLimit = targetIdx + 30;
        }
    }

    const stored = Number(results?.dbChunkCount);
    openWindow({
        id: ID,
        title: results?.collectionDisplayName || collectionId || 'Entries',
        subtitle: entries(allChunks.length),
        place: 'collection',
        size: 'wide',
        closeId: 'VectFox_visualizer_close',
        body: editorMarkup({
            isEventBase: isEventBaseCollection(), sortBy, filterBy, fetchLimit: chunkFetchLimit,
            stored: Number.isFinite(stored) && stored >= 0 ? stored : null,
        }),
        footer: editorFooter,
        beforeClose: () => !isSaving && mayDiscard('Close anyway?'),
        onClose: () => {
            pendingChanges.clear();
            currentResults = null;
            currentCollectionId = null;
            selectedChunkId = null;
        },
    });
    bindEvents();
    showPending();
    renderChunkList();
    renderDetailPanel();
    byId('VectFox_chunk_list').querySelector('[aria-current]')?.scrollIntoView({ block: 'center' });

    showStorageFacts(collectionId, settings).catch(error => log.debug('VectFox: No storage facts', error?.message));
}

export const closeVisualizer = () => closeWindow(ID);

/** What Qdrant knows about the collection as a whole. */
async function showStorageFacts(collectionId, settings) {
    if ((settings?.vector_backend || 'standard') !== 'qdrant') return;
    const stripped = String(collectionId).replace(/^qdrant:/, '');
    const response = await fetch('/api/plugins/similharity/chunks/collection-metadata', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ backend: 'qdrant', collectionId: stripped.includes(':') ? stripped.split(':')[1] : stripped }),
    });
    const payload = response.ok ? (await response.json())?.payload : null;
    if (!payload || currentCollectionId !== collectionId) return;

    const time = value => value && new Date(value).toLocaleString();
    const facts = [
        ['Word splitting', payload.cjk_tokenizer_mode], ['Moved here', time(payload.migrated_at)],
        ['Moved from', payload.migrated_from], ['Changed', time(payload.updated_at)],
    ].filter(([, value]) => value);
    const list = byId('VectFox_collection_meta_footer');
    list.innerHTML = facts.map(([name, value]) => `<dt>${name}</dt><dd>${esc(value)}</dd>`).join('');
    list.hidden = facts.length === 0;
}

// --- The list ---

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
}

function renderChunkList() {
    const list = byId('VectFox_chunk_list');
    if (!list) return;
    const start = Math.max(0, Math.min(displayStart, filteredChunks.length - 1));
    const isLorebook = isLorebookCollection();
    const more = (id, count, where) => (count > 0 ? `<button type="button" class="vf-btn" id="${id}">${where} ${Math.min(PAGE, count)}</button>` : '');
    const focused = list.contains(document.activeElement) ? document.activeElement.closest('[data-uid]')?.dataset.uid : null;

    list.innerHTML = more('VectFox_load_earlier', start, 'Show the previous')
        + filteredChunks.slice(start, displayLimit).map(chunk => pickMarkup(chunk, {
            isLorebook,
            isSelected: chunk.uniqueId === selectedChunkId,
            isMarked: bulkSelectMode ? selectedChunksSet.has(chunk.uniqueId) : null,
            isEdited: pendingChanges.has(chunk.hash),
        })).join('')
        + more('VectFox_load_more', filteredChunks.length - displayLimit, 'Show the next')
        + (filteredChunks.length === 0 ? `<p class="vf-note">${allChunks.length === 0 ? 'No entries are left.' : 'No entry matches.'}</p>` : '');

    if (focused) list.querySelector(`[data-uid="${CSS.escape(focused)}"] button`)?.focus({ preventScroll: true });
    byId('VectFox_list_status').textContent = filteredChunks.length === allChunks.length
        ? entries(allChunks.length)
        : `${filteredChunks.length.toLocaleString()} of ${entries(allChunks.length)}`;
}

let listTimer = null;
function redrawListSoon() {
    clearTimeout(listTimer);
    listTimer = setTimeout(renderChunkList, 200);
}

function filterAgain() {
    displayStart = 0;
    displayLimit = PAGE;
    applyFilters();
    renderChunkList();
}

function selectEntry(uniqueId) {
    selectedChunkId = uniqueId;
    renderChunkList();
    renderDetailPanel();
    const detail = byId('VectFox_detail_panel');
    detail.scrollTop = 0;
    detail.parentElement.dataset.show = 'detail'; // On phones, one of the two shows.
}

function showList() {
    byId('VectFox_detail_panel').parentElement.dataset.show = 'list';
    byId('VectFox_chunk_list').querySelector('[aria-current]')?.focus();
}

function showBulkCount() {
    const count = selectedChunksSet.size;
    byId('VectFox_bulk_mode').setAttribute('aria-pressed', String(bulkSelectMode));
    byId('VectFox_bulk_mode').textContent = bulkSelectMode ? `${count.toLocaleString()} selected. Done` : 'Select several';
    byId('VectFox_bulk_buttons').hidden = !bulkSelectMode;
    for (const button of byId('VectFox_bulk_buttons').children) button.disabled = count === 0;
}

function setBulkMode(on) {
    bulkSelectMode = on;
    selectedChunksSet.clear();
    showBulkCount();
    renderChunkList();
}

function bindEvents() {
    const on = (id, type, handler) => byId(id).addEventListener(type, handler);
    on('VectFox_visualizer_save', 'click', saveAllChanges);
    on('VectFox_visualizer_discard', 'click', async () => {
        if (await confirmDialog(`Undo your changes to ${entries(pendingChanges.size)}?`, { okButton: 'Undo', cancelButton: 'Keep editing' })) discardAllChanges();
    });
    on('VectFox_chunk_search', 'input', ({ target }) => {
        searchQuery = target.value;
        filterAgain();
    });
    on('VectFox_chunk_sort', 'change', ({ target }) => {
        sortBy = target.value;
        filterAgain();
    });
    on('VectFox_chunk_filter', 'change', ({ target }) => {
        filterBy = target.value;
        filterAgain();
    });
    on('VectFox_fetch_limit', 'change', ({ target }) => {
        chunkFetchLimit = Math.max(0, parseInt(target.value, 10) || 0);
        target.value = chunkFetchLimit;
    });
    on('VectFox_reload_chunks', 'click', async () => {
        if (onReloadCallback && await mayDiscard('Load the entries again anyway?')) onReloadCallback(chunkFetchLimit);
    });
    on('VectFox_chunk_list', 'click', ({ target }) => {
        const uid = target.closest('[data-uid]')?.dataset.uid;
        if (target.id === 'VectFox_load_earlier') {
            displayStart = Math.max(0, displayStart - PAGE);
            renderChunkList();
        } else if (target.id === 'VectFox_load_more') {
            displayLimit += PAGE;
            renderChunkList();
        } else if (uid && target.closest('button')) {
            selectEntry(uid);
        }
    });
    on('VectFox_chunk_list', 'change', ({ target }) => {
        const { uid } = target.closest('[data-uid]').dataset;
        if (target.checked) selectedChunksSet.add(uid);
        else selectedChunksSet.delete(uid);
        showBulkCount();
    });
    on('VectFox_bulk_mode', 'click', () => setBulkMode(!bulkSelectMode));
    byId('VectFox_bulk_enable')?.addEventListener('click', () => bulkSetEnabled(true));
    byId('VectFox_bulk_disable')?.addEventListener('click', () => bulkSetEnabled(false));
    on('VectFox_bulk_delete', 'click', () => deleteEntries(allChunks.filter(({ uniqueId }) => selectedChunksSet.has(uniqueId))));
}

// --- The chosen entry ---

function renderDetailPanel() {
    const panel = byId('VectFox_detail_panel');
    if (!panel) return;
    const chunk = currentChunk();
    if (!chunk) {
        panel.innerHTML = '<p class="vf-note">Choose an entry to read or edit it.</p>';
        panel.parentElement.dataset.show = 'list';
        return;
    }

    // Events are ranked by importance and age: retrieval ignores their keywords, rules and links.
    // Lorebook entries go into the prompt with the lorebook settings, so without a place of their own.
    const isEventBase = isEventBaseCollection();
    const isLorebook = isLorebookCollection();
    const parts = {
        isEventBase,
        isLorebook,
        showEnabledToggle: !isEventBase,
        showKeywords: !isEventBase,
        showConditions: !isEventBase,
        showChunkLinks: !isEventBase && !isLorebook,
        showSummaries: !isLorebook,
        showPositionControls: !isLorebook,
    };
    const nameOf = ({ data, index }) => data.name || data.text.slice(0, 60).replace(/\s+/g, ' ') || `Entry ${index}`;
    panel.innerHTML = detailMarkup(chunk, parts, {
        keywordsAsText: plaintextKeywordMode,
        targets: parts.showChunkLinks ? allChunks.filter(({ hash }) => hash !== chunk.hash).map(other => [String(other.hash), nameOf(other)]) : [],
        nameOf: hash => {
            const target = allChunks.find(other => String(other.hash) === String(hash));
            return target ? nameOf(target) : `an entry that is not loaded or gone (${hash})`;
        },
    });
    bindDetailEvents(chunk, parts);
}

/** Draws the entry again after its lists changed; the focus goes to the same place. */
function redrawDetail(focusId) {
    const panel = byId('VectFox_detail_panel');
    const { scrollTop } = panel;
    renderDetailPanel();
    panel.scrollTop = scrollTop;
    byId(focusId)?.focus({ preventScroll: true });
}

function bindDetailEvents(chunk, parts) {
    const { data } = chunk;
    const on = (id, type, handler) => byId(id)?.addEventListener(type, handler);
    const update = updates => updateChunkData(chunk.hash, updates);
    const cleanTag = text => text.replace(/[^a-zA-Z0-9_-]/g, '');

    const text = byId('VectFox_chunk_text');
    const fitText = () => {
        text.style.height = 'auto';
        text.style.height = `${Math.min(480, Math.max(120, text.scrollHeight + 4))}px`;
    };
    fitText();
    text.addEventListener('input', () => {
        fitText();
        byId('VectFox_text_stats').textContent = textStats(text.value);
        if (text.value === chunk.text) dropTextChange(chunk);
        else update({ text: text.value });
    });

    on('VectFox_back_to_list', 'click', showList);
    on('VectFox_delete_chunk', 'click', () => deleteEntries([chunk]));
    on('VectFox_chunk_name', 'input', ({ target }) => update({ name: target.value.trim() || null }));
    on('VectFox_detail_enabled', 'change', ({ target }) => update({ enabled: target.checked }));
    on('VectFox_chunk_context', 'input', ({ target }) => update({ context: target.value }));
    on('VectFox_chunk_xmltag', 'input', ({ target }) => update({ xmlTag: cleanTag(target.value) }));
    on('VectFox_chunk_xmltag', 'change', ({ target }) => { target.value = cleanTag(target.value); });

    const position = byId('VectFox_chunk_position');
    if (position) {
        const showDepth = () => { byId('VectFox_chunk_depth_row').hidden = position.value !== '1'; };
        showDepth();
        position.addEventListener('change', () => {
            showDepth();
            update({ position: position.value === '' ? null : Number(position.value) });
        });
        on('VectFox_chunk_depth', 'input', ({ target }) => {
            byId('VectFox_chunk_depth_value').textContent = target.value;
            update({ depth: Number(target.value) });
        });
    }

    if (parts.showConditions) {
        ruleEditor(byId('VectFox_conditions_list'), {
            conditions: data.conditions, kinds: ENTRY_RULES, note: 'This entry is used only when they are true.',
            onChange: () => update({ conditions: data.conditions }),
        });
    }

    const addKeywords = () => {
        const added = parsePlaintextKeywords(byId('VectFox_keyword_input').value).filter(({ text }) => !data.keywords.some(keyword => keyword.text === text));
        if (added.length > 0) update({ keywords: [...data.keywords, ...added] });
        redrawDetail('VectFox_keyword_input');
    };
    on('VectFox_add_keyword', 'click', addKeywords);
    on('VectFox_keywords_plaintext', 'input', ({ target }) => update({ keywords: parsePlaintextKeywords(target.value) }));
    on('VectFox_keyword_mode', 'click', () => {
        plaintextKeywordMode = !plaintextKeywordMode;
        redrawDetail('VectFox_keyword_mode');
    });

    on('VectFox_add_link', 'click', () => {
        const targetHash = byId('VectFox_link_target').value;
        if (!targetHash) return;
        const others = data.chunkLinks.filter(link => String(link.targetHash) !== targetHash);
        update({ chunkLinks: [...others, { targetHash, mode: byId('VectFox_link_mode').value }] });
        redrawDetail('VectFox_link_target');
    });

    // Other wordings are entries of their own, so saving has to know which ones are new and which are gone.
    const addSummary = () => {
        const summary = byId('VectFox_summary_input').value.trim();
        if (!summary || data.summaries.includes(summary)) return;
        update({
            summaries: [...data.summaries, summary],
            _newSummaries: [...(data._newSummaries || []), summary],
            _deletedSummaries: (data._deletedSummaries || []).filter(other => other !== summary),
        });
        redrawDetail('VectFox_summary_input');
    };
    on('VectFox_add_summary', 'click', addSummary);
    for (const [id, add] of [['VectFox_keyword_input', addKeywords], ['VectFox_summary_input', addSummary]]) {
        on(id, 'keydown', event => {
            if (event.key !== 'Enter' || event.isComposing) return;
            event.preventDefault();
            add();
        });
    }

    const without = (list, index) => list.filter((_, i) => i !== index);
    byId('VectFox_detail_panel').onclick = ({ target }) => {
        const index = Number(target.dataset.index);
        if (target.dataset.remove === 'keyword') {
            update({ keywords: without(data.keywords, index) });
            redrawDetail('VectFox_keyword_input');
        } else if (target.dataset.remove === 'link') {
            update({ chunkLinks: without(data.chunkLinks, index) });
            redrawDetail('VectFox_link_target');
        } else if (target.dataset.remove === 'summary') {
            const summary = data.summaries[index];
            const isNew = data._newSummaries?.includes(summary);
            update({
                summaries: without(data.summaries, index),
                _newSummaries: (data._newSummaries || []).filter(other => other !== summary),
                _deletedSummaries: [...(data._deletedSummaries || []), ...(isNew ? [] : [summary])],
            });
            redrawDetail('VectFox_summary_input');
        }
    };
}

/**
 * Parse plaintext keywords format: "keyword:2x, another:1.5x, plain"
 */
export function parsePlaintextKeywords(text) {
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

// --- Several entries at once ---

async function deleteEntries(targets) {
    if (targets.length === 0 || !await confirmDialog(
        `Delete ${targets.length === 1 ? 'this entry' : entries(targets.length)}? This can't be undone.`,
        { okButton: 'Delete', cancelButton: 'Cancel' },
    )) return;

    const collectionId = currentCollectionId;
    const hashes = targets.map(({ hash }) => hash);
    try {
        await deleteVectorItems(collectionId, hashes, currentSettings);
    } catch (error) {
        log.error('VectFox: Failed to delete entries', error);
        toastr.error(`Couldn't delete: ${error.message}`, 'VectFox');
        return;
    }
    for (const hash of hashes) {
        deleteChunkMetadata(hash);
        pendingChanges.delete(hash);
    }
    const gone = new Set(targets);
    allChunks = allChunks.filter(chunk => !gone.has(chunk));
    document.dispatchEvent(new CustomEvent('vectfox:chunk-deleted', { detail: { collectionId, hashes } }));
    toastr.success(`Deleted ${entries(targets.length)}`, 'VectFox');
    if (!byId(ID)) return;

    selectedChunksSet.clear();
    if (!currentChunk()) selectedChunkId = null;
    showBulkCount();
    showPending();
    applyFilters();
    renderChunkList();
    renderDetailPanel();
}

function bulkSetEnabled(enabled) {
    for (const chunk of allChunks) if (selectedChunksSet.has(chunk.uniqueId)) updateChunkData(chunk.hash, { enabled });
    setBulkMode(false);
    renderDetailPanel();
}
