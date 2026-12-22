/**
 * The Archive tab: your collections, one of them opened, or the results of a search. Each has its own colours.
 * This file holds the frame and what the buttons lead to; the parts are drawn by list.js and search.js.
 */
import { openContentVectorizer } from '../../content-vectorizer.js';
import { closeCollectionSettings, isCollectionSettingsOpen } from '../../db-collection-settings.js';
import {
    clearReformatOriginalsWithConfirm, closeModelSwitcher, closeRenameDialog, handleImportFile, performPngExport,
} from '../../db-transfer.js';
import { showPluginSetupGuide } from '../../plugin-setup-guide.js';
import { closeSizeInspectorModal, isSizeInspectorOpen, openSizeInspectorModal } from '../../size-inspector.js';
import { collectionMark, coreDrawing } from '../icons.js';
import { BULK_ACTIONS, COLLECTION_ACTIONS, editEntries } from './actions.js';
import { applyDeletion, applyEdit, readEntries } from './entries.js';
import { collectionActions, collectionHeader, count, entryCount, listMarkup, previewMarkup } from './list.js';
import { drawMap, initMap, startMap } from './map.js';
import { clearSearch, countResults, deleteResult, resultsHeader, resultsMarkup, runSearch, scopeOptions, search } from './search.js';
import {
    findCollection, isActiveHere, isOutOfDate, keyOf, loadCollections, PAGE_SIZE, refreshListing, setRedraw, showsAllPersonas,
    shownCollections, state,
} from './state.js';

const PLACES = { list: 'archive', collection: 'collection', search: 'search' }; // Colours, in styles/console/tokens.css
const PREVIEW_ENTRIES = 30;
const FILTER_DELAY = 150;

let panel = null;
let isFresh = false; // The list was loaded since the window opened.
let toolsOpen = false;
let preview = null; // The first entries of the opened collection: { of, entries, total, error }
let lastDrawn = '';
let drawnScopes = '';

const byId = id => document.getElementById(id);
const part = selector => panel.querySelector(selector);

const segment = (label, name, options, chosen) => `
    <div class="vf-segment" role="radiogroup" aria-label="${label}">
        ${options.map(([value, text]) => `<label><input type="radio" name="${name}" value="${value}"${value === chosen ? ' checked' : ''}>${text}</label>`).join('')}
    </div>`;
const select = (id, label, options, chosen) => `
    <select class="vf-field" id="${id}" aria-label="${label}">
        ${options.map(([value, text]) => `<option value="${value}"${value === chosen ? ' selected' : ''}>${text}</option>`).join('')}
    </select>`;
const button = (action, label, attributes = '') => `<button type="button" class="vf-btn" data-action="${action}" ${attributes}>${label}</button>`;

export const archiveMarkup = () => `
    <form class="vf-find" role="search">
        <input type="search" class="vf-field" id="VectFox_archive_search" autocomplete="off" aria-label="Search entries or find a collection" placeholder="Search or find a collection">
        ${segment('How to search', 'VectFox_search_mode', [['semantic', 'By meaning'], ['exact', 'Exact words']], search.mode)}
        <button type="submit" class="vf-btn vf-btn-main" id="VectFox_archive_find">Search</button>
        ${button('options', 'Options', 'aria-expanded="false" aria-controls="VectFox_search_options"')}
        <div id="VectFox_search_options" hidden>
            <label>Search in <select class="vf-field" id="VectFox_search_scope"></select></label>
            <label>Results per collection <input type="number" class="vf-field" id="VectFox_search_topk" min="1" max="100" value="${search.topK}"></label>
            <label title="How close in meaning an entry must be, from 0 (loose) to 1 (strict). Empty: what suits your embedding model.">Strictness, 0 to 1 <input type="text" inputmode="decimal" class="vf-field" id="VectFox_search_strictness" placeholder="Automatic"></label>
        </div>
    </form>
    <div class="vf-map" aria-hidden="true"></div>
    <div class="vf-core">${coreDrawing()}<div class="vf-core-mark"></div><p class="vf-big"><b></b><span></span></p></div>
    <section class="vf-list" aria-label="Collections">
        <header></header>
        <div class="vf-body" tabindex="-1"></div>
        <footer hidden></footer>
        <input type="file" id="VectFox_archive_import" accept=".json,.vectfox.json,.png,image/png" hidden>
        <input type="file" id="VectFox_archive_png" accept="image/*" hidden>
    </section>`;

function listHeader() {
    const used = state.collections.filter(collection => collection.enabled && isActiveHere(collection)).length;
    const paused = state.collections.filter(collection => !collection.enabled).length;
    return `<h2 tabindex="-1">Your collections</h2>
        ${segment('Which collections', 'VectFox_status_filter', [['all', `All ${state.collections.length}`], ['active', `Used here ${used}`], ['paused', `Paused ${paused}`]], state.filters.status)}`;
}

const listTools = () => `
    <div class="vf-tools">
        ${select('VectFox_type_filter', 'Type', [['all', 'All types'], ['chat', 'Chats'], ['lorebook', 'Lorebooks'], ['document', 'Documents and wikis'], ['character', 'Characters']], state.filters.type)}
        ${select('VectFox_sort', 'Order', [['active', 'Used here first'], ['name', 'By name'], ['entries', 'Most entries first']], state.filters.sort)}
        ${button('add', 'Add content')}
        ${button('select', state.selecting ? 'Done selecting' : 'Select', `aria-pressed="${state.selecting}"`)}
        ${button('tools', 'More', `aria-expanded="${toolsOpen}"`)}
        ${toolsOpen ? `<div class="vf-more-tools">
            <label class="vf-tool"><span><b>Other personas</b><span class="vf-note">${state.settings.superadmin === true ? 'Always shown: superadmin is on in settings.json.' : 'Also show what other personas made. It stays off in your chats.'}</span></span>
                <input type="checkbox" class="vf-switch" id="VectFox_other_personas"${showsAllPersonas() ? ' checked' : ''}${state.settings.superadmin === true ? ' disabled' : ''}></label>
            <div class="vf-tool"><span><b>Import</b><span class="vf-note">From a JSON or PNG file that VectFox exported.</span></span>${button('import', 'Choose file')}</div>
            <div class="vf-tool"><span><b>Refresh</b><span class="vf-note">Look for new or removed collections in storage.</span></span>${button('refresh', state.loading ? 'Looking…' : 'Refresh', state.loading ? 'disabled' : '')}</div>
            <div class="vf-tool"><span><b>Entry sizes</b><span class="vf-note">Find entries so long that they crowd your prompt.</span></span>${button('sizes', 'Check')}</div>
            <div class="vf-tool"><span><b>Saved source copies</b><span class="vf-note">The original texts kept by Auto-Reformat. Entries stay.</span></span>${button('clear-sources', 'Clear')}</div>
        </div>` : ''}
    </div>
    ${state.pluginAvailable ? '' : `<div class="vf-pad vf-notice"><p>The server plugin isn't installed, so VectFox shows only the collections it already knows, and you can't read or edit their entries.</p>${button('setup-plugin', 'Set up the plugin')}</div>`}`;

function selectionBar() {
    const shown = shownCollections();
    const all = shown.length > 0 && shown.every(collection => state.selected.has(keyOf(collection)));
    const off = state.selected.size ? '' : 'disabled';
    return `<label><input type="checkbox" id="VectFox_select_all"${all ? ' checked' : ''}> All shown</label><span class="vf-note" role="status">${state.selected.size} selected</span>
        <div class="vf-buttons">${button('bulk-enable', 'Turn on', off)}${button('bulk-pause', 'Pause', off)}${button('bulk-export', 'Export', off)}${button('bulk-delete', 'Delete', off)}</div>`;
}

/** What the big line says. */
function headline(collection) {
    if (state.view === 'collection') return [collection.name || collection.id, entryCount(collection.chunkCount)];
    if (state.view === 'search') {
        if (search.running) return ['…', `looking in ${count(search.searched, 'collection')}`];
        const { found, collections } = countResults();
        return [`${found.toLocaleString()} found`, `in ${count(collections, 'collection')}`];
    }
    if (state.collections.length === 0) return state.loading ? ['…', 'loading'] : ['0', 'entries stored'];
    const entries = state.collections.reduce((sum, { chunkCount }) => sum + (chunkCount || 0), 0);
    return [entries.toLocaleString(), `${entries === 1 ? 'entry' : 'entries'} in ${count(state.collections.length, 'collection')}`];
}

/** Finds an element again after its part was drawn anew. */
function findAgain(el) {
    if (el.id) return byId(el.id);
    const { action, key, hash, tag } = el.dataset;
    const same = el.type === 'radio'
        ? other => other.name === el.name && other.checked
        : other => 'action' in el.dataset === 'action' in other.dataset && other.dataset.action === action
            && other.dataset.key === key && other.dataset.hash === hash && other.dataset.tag === tag;
    return [...panel.querySelectorAll('button, input')].find(same);
}

function draw() {
    const root = panel.closest('.vf-ui');
    if (root.hidden || panel.hidden) return;

    refreshListing();
    let collection = state.view === 'collection' ? findCollection(state.openKey) : null;
    if (state.view === 'collection' && !collection) state.view = search.query ? 'search' : 'list'; // It was deleted.
    if (collection) void loadPreview(collection);

    const { view } = state;
    const bodyMarkup = {
        list: () => listTools() + listMarkup(),
        collection: () => collectionActions(collection) + previewMarkup(collection, preview?.entries || preview?.error ? preview : null),
        search: resultsMarkup,
    }[view]();
    const headerMarkup = {
        list: listHeader,
        collection: () => button('back', search.query ? 'Back to results' : 'All collections') + collectionHeader(collection),
        search: resultsHeader,
    }[view]();

    const focused = panel.contains(document.activeElement) ? document.activeElement : null;
    root.dataset.vfPlace = PLACES[view];
    const [list, header, body, footer] = ['.vf-list', '.vf-list > header', '.vf-body', '.vf-list > footer'].map(part);
    header.innerHTML = headerMarkup;
    body.innerHTML = bodyMarkup;
    footer.hidden = view !== 'list' || !state.selecting;
    footer.innerHTML = footer.hidden ? '' : selectionBar();
    if (focused && !focused.isConnected) (findAgain(focused) ?? body).focus({ preventScroll: true });

    const [big, small] = headline(collection);
    part('.vf-big b').textContent = big;
    part('.vf-big b').classList.toggle('vf-name', view === 'collection');
    part('.vf-big b').classList.toggle('vf-long', view === 'collection' && big.length > 22);
    part('.vf-big span').textContent = small;
    part('.vf-core > svg').toggleAttribute('hidden', view === 'collection');
    part('.vf-core-mark').innerHTML = view === 'collection' ? collectionMark(big) : '';
    const scopes = scopeOptions();
    if (scopes !== drawnScopes) byId('VectFox_search_scope').innerHTML = drawnScopes = scopes;

    // Something else came into view: start at its top, with its entrance.
    const nowDrawn = [view, state.openKey, search.running, state.loading && !state.allCollections.length].join();
    list.classList.toggle('vf-enter', nowDrawn !== lastDrawn);
    if (nowDrawn !== lastDrawn) body.scrollTop = 0;
    lastDrawn = nowDrawn;
    drawMap();
}

async function loadPreview(collection) {
    const of = [keyOf(collection), collection.model, collection.chunkCount].join();
    if (preview?.of === of || !state.pluginAvailable) return;
    const own = preview = { of };
    try {
        Object.assign(own, await readEntries(collection, PREVIEW_ENTRIES));
    } catch (error) {
        own.error = error;
    }
    if (preview === own && state.view === 'collection') draw();
}

function show(view, focus) {
    state.view = view;
    draw();
    part(focus ?? '.vf-list h2')?.focus({ preventScroll: true });
}

function openCollection(key) {
    state.openKey = key;
    show('collection');
}

/** Leaves a search and the name filter, for the full list. */
function resetSearch() {
    clearSearch();
    state.filters.name = '';
    byId('VectFox_archive_search').value = '';
}

/**
 * One step back inside the tab, for Escape and the Back button.
 * @returns {boolean} false when it was at the full list already
 */
export function stepBack() {
    if (state.view === 'collection') {
        show(search.query ? 'search' : 'list');
        // Back to where the user came from.
        [...panel.querySelectorAll('[data-action="open"]')].find(({ dataset }) => dataset.key === state.openKey)?.focus();
        return true;
    }
    if (state.view === 'search') {
        resetSearch();
        show('list');
        return true;
    }
    if (state.selecting) {
        toggleSelecting();
        return true;
    }
    return false;
}

function toggleSelecting() {
    state.selecting = !state.selecting;
    state.selected.clear();
    draw();
}

function startSearch() {
    const query = byId('VectFox_archive_search').value.trim();
    if (!query) {
        toastr.info('Type a name or a phrase to search your entries', 'VectFox');
        byId('VectFox_archive_search').focus();
        return;
    }
    search.query = query;
    state.view = 'search';
    void runSearch(() => { if (search.query) draw(); });
}

function setSearchMode(mode) {
    search.mode = mode;
    part(`[name="VectFox_search_mode"][value="${mode}"]`).checked = true;
    if (state.view === 'search') startSearch();
}

const refresh = async () => {
    await loadCollections(true, { tidy: true });
    if (!state.error) toastr.success('Collection list refreshed', 'VectFox');
};

const ACTIONS = {
    ...BULK_ACTIONS,
    back: stepBack,
    open: ({ dataset }) => openCollection(dataset.key),
    add: () => openContentVectorizer(),
    import: () => byId('VectFox_archive_import').click(),
    refresh,
    select: toggleSelecting,
    tools: () => { toolsOpen = !toolsOpen; draw(); },
    more: () => { state.limit += PAGE_SIZE; draw(); },
    'clear-filters': () => { Object.assign(state.filters, { status: 'all', type: 'all' }); resetSearch(); draw(); },
    'clear-sources': clearReformatOriginalsWithConfirm,
    sizes: openerEl => openSizeInspectorModal({
        collections: state.collections,
        openerEl,
        onJumpToEntry: (key, hash) => {
            const collection = findCollection(key);
            if (collection) return editEntries(collection, hash);
        },
    }),
    'setup-plugin': async () => {
        await showPluginSetupGuide();
        await loadCollections(true);
    },
    options: el => {
        const options = byId('VectFox_search_options');
        options.hidden = !options.hidden;
        el.setAttribute('aria-expanded', String(!options.hidden));
    },
    search: startSearch,
    'by-meaning': () => setSearchMode('semantic'),
    'by-words': () => setSearchMode('exact'),
    'search-all': () => { search.scope = 'all'; startSearch(); },
    'open-result': ({ dataset }) => editEntries(findCollection(dataset.key), dataset.hash),
    expand: ({ dataset }) => {
        const id = `${dataset.key} ${dataset.hash}`;
        if (!search.expanded.delete(id)) search.expanded.add(id);
        draw();
    },
    'delete-result': async ({ dataset }) => { if (await deleteResult(dataset.key, dataset.hash)) draw(); },
    tag: ({ dataset: { tag } }) => {
        search.activeTags = search.activeTags.includes(tag) ? search.activeTags.filter(t => t !== tag) : [...search.activeTags, tag];
        draw();
    },
    'clear-tags': () => { search.activeTags = []; draw(); },
};

function onClick(event) {
    const el = event.target.closest('[data-action]');
    if (!el) return;
    const { action, key } = el.dataset;
    if (action in ACTIONS) return ACTIONS[action](el);
    const collection = findCollection(key);
    if (collection) return COLLECTION_ACTIONS[action](collection, el);
}

/** What each field does with a new value. */
const FIELDS = {
    VectFox_type_filter: ({ value }) => { state.filters.type = value; state.limit = PAGE_SIZE; draw(); },
    VectFox_sort: ({ value }) => { state.filters.sort = value; draw(); },
    VectFox_other_personas: ({ checked }) => { state.filters.allPersonas = checked; draw(); },
    VectFox_select_all: ({ checked }) => { state.selected = new Set(checked ? shownCollections().map(keyOf) : []); draw(); },
    VectFox_search_group: ({ value }) => { search.group = value; draw(); },
    VectFox_search_scope: ({ value }) => { search.scope = value; searchAgain(); },
    VectFox_search_topk: el => { el.value = search.topK = Math.max(1, Math.min(100, parseInt(el.value, 10) || 10)); searchAgain(); },
    VectFox_search_strictness: ({ value }) => { search.strictness = value; searchAgain(); },
};
const searchAgain = () => { if (state.view === 'search') startSearch(); };

async function onChange({ target }) {
    if (target.name === 'VectFox_status_filter') {
        state.filters.status = target.value;
        state.limit = PAGE_SIZE;
        draw();
    } else if (target.name === 'VectFox_search_mode') {
        setSearchMode(target.value);
    } else if ('select' in target.dataset) {
        state.selected[target.checked ? 'add' : 'delete'](target.dataset.key);
        draw();
    } else if (target.type === 'file') {
        const file = target.files?.[0];
        target.value = '';
        if (target.id === 'VectFox_archive_png') {
            if (file) await performPngExport(file, { getState: () => state });
            else state.pendingPngExport = null;
        } else if (file) {
            await handleImportFile(file, { getState: () => state, refreshCollections: scan => loadCollections(scan) });
        }
    } else {
        FIELDS[target.id]?.(target);
    }
}

let filterTimer = null;

/** Typing finds collections by name; the search itself waits for Enter or the button. */
function onType({ target }) {
    if (target.id !== 'VectFox_archive_search' || (state.view === 'search' && target.value)) return;
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => {
        const name = target.value;
        if (state.view === 'search' && name) return; // A search started meanwhile.
        if (state.view !== 'list' || !name) clearSearch();
        state.view = 'list';
        state.filters.name = name;
        state.limit = PAGE_SIZE;
        draw();
    }, FILTER_DELAY);
}

/** Up and Down move through collections, entries and results, also from the search field. */
function onArrow(event) {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const stops = [...panel.querySelectorAll('.vf-item, .vf-entry')];
    const inList = event.target.closest('.vf-list li');
    if (!stops.length || (!inList && event.target.id !== 'VectFox_archive_search') || event.target.matches('select, [type="radio"]')) return;
    const at = inList ? stops.findIndex(stop => inList.contains(stop)) : -1;
    const next = stops[at + (event.key === 'ArrowDown' ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.scrollIntoView({ block: 'nearest' });
}

/** Escape closes the topmost of the older windows that this tab opens. */
function closeWindowAbove(event) {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const isOpen = id => Boolean(byId(id)?.getClientRects().length);
    if (document.querySelector('dialog.popup[open]')) return; // The host closes its own question.
    const close = isOpen('vectfox_rename_modal') ? closeRenameDialog
        : isOpen('vectfox_model_switcher_modal') ? closeModelSwitcher
            : isOpen('VectFox_visualizer_modal') ? null // It asks about unsaved changes itself.
                : isSizeInspectorOpen() ? closeSizeInspectorModal
                    : isCollectionSettingsOpen() ? () => closeCollectionSettings(false) : null;
    if (!close) return;
    event.preventDefault();
    close();
}

/** @param {HTMLElement} element The tab's panel, holding archiveMarkup() */
export function initArchive(element) {
    panel = element;
    setRedraw(draw);
    initMap(panel, openCollection);
    panel.addEventListener('click', onClick);
    panel.addEventListener('change', onChange);
    panel.addEventListener('input', onType);
    panel.addEventListener('keydown', onArrow);
    part('form').addEventListener('submit', event => {
        event.preventDefault();
        clearTimeout(filterTimer);
        startSearch();
    });
    document.addEventListener('keydown', closeWindowAbove);
    document.addEventListener('vectfox:chat-status', draw);
    document.addEventListener('vectfox:collections-updated', ({ detail }) => {
        if (!isFresh) return; // The list is loaded when the tab shows.
        if (!state.loading && (detail?.contentsChanged || isOutOfDate())) void loadCollections(true);
        else draw();
    });
    document.addEventListener('vectfox:chunk-updated', ({ detail }) => {
        applyEdit(search.results, detail);
        preview = null;
        draw();
    });
    document.addEventListener('vectfox:chunk-deleted', ({ detail }) => {
        applyDeletion(search.results, detail);
        const collection = state.allCollections.find(({ id }) => id === detail.collectionId);
        if (collection) collection.chunkCount = Math.max(0, (collection.chunkCount || 0) - (detail.hashes?.length ?? 1));
        preview = null;
        draw();
    });
}

/** Draws the tab, and loads the list if the window was just opened. */
export function showArchive() {
    draw();
    if (isFresh) return;
    isFresh = true;
    startMap();
    void loadCollections(true);
}

/**
 * Starts the tab anew, at the full list. The type, order and status chosen before stay.
 * @param {{ typeFilter?: string }} [options] typeFilter: 'chat', 'lorebook', 'document' or 'character'
 */
export function resetArchive({ typeFilter } = {}) {
    isFresh = false;
    toolsOpen = false;
    lastDrawn = '';
    preview = null;
    Object.assign(state, { view: 'list', openKey: null, limit: PAGE_SIZE, selecting: false });
    state.selected.clear();
    state.filters.allPersonas = false;
    if (typeFilter) Object.assign(state.filters, { type: typeFilter, status: 'all' });
    resetSearch();
}
