/**
 * The Wiki Picker: connect a wiki by its link (Fandom, MediaWiki, e621), find pages by title or category,
 * and choose them, also from several wikis. "Continue" downloads only the pages that aren't saved yet.
 * The markup is in ui/console/wiki-picker.js, the wikis and saved pages in core/wiki-library-service.js.
 */
import * as wikiLibrary from '../core/wiki-library-service.js';
import { WikiScrapeError } from '../core/wiki-scraper.js';
import { options } from './console/form.js';
import { closeWindow, isWindowOpen, openWindow } from './console/shell.js';
import {
    categoriesMarkup, chosenMarkup, countChosen, pages, pagesMarkup, pickerFooter, pickerMarkup, savedMarkup, titlesMarkup,
} from './console/wiki-picker.js';
import { confirmDialog } from './popup-dialogs.js';

const ID = 'vectfox_wiki_library_modal';
const TYPING_PAUSE_MS = 300;
const EVENTS_PAUSE_MS = 350;

/** Kept while the page is open, so the picker opens where it was left. */
const state = {
    tab: 'search', // See TABS in ui/console/wiki-picker.js
    libraries: [],
    libraryId: null, // The wiki that is searched
    query: '',
    results: [],
    areRecent: false, // The results are saved pages, not matches
    searching: null, // AbortController of the running search
    searchError: '',
    prefix: '',
    categories: [],
    category: null, // Name of the open one
    members: [],
    isCut: false, // The category has more pages than were loaded
    browsing: null, // AbortController of the running request
    categoryError: '',
    chosen: [], // Rows of the basket
    chosenKeys: new Set(),
    chosenMetas: new Map(), // Page key: what is known about the page
    onUse: null,
};
let unsubscribe = [];
let typingTimer = 0;
let eventsTimer = 0;

const el = id => document.getElementById(`vectfox_wl_${id}`);
const isOpen = () => isWindowOpen(ID);
const show = (id, on) => { el(id).hidden = !on; };
const activeLibrary = () => state.libraries.find(({ id }) => id === state.libraryId) ?? null;
const isRegexQuery = query => /^\/.+\/[a-z]*$/i.test(query.trim());
const isAborted = (err, controller) => controller.signal.aborted || err?.code === 'aborted';

/**
 * @param {object} [options]
 * @param {string|null} [options.libraryId] The wiki to start with
 * @param {string|null} [options.suggestedTitle] What to search for first, such as the page of a pasted link
 * @param {(() => Promise<void>)|null} [options.onUse] Called after "Continue", when the chosen pages are saved
 */
export async function openWikiPicker({ libraryId = null, suggestedTitle = null, onUse = null } = {}) {
    state.onUse = onUse;
    if (libraryId) state.libraryId = libraryId;
    if (suggestedTitle) state.query = suggestedTitle;
    state.tab = 'search';
    stopListening();

    const root = openWindow({
        id: ID,
        title: 'Pick wiki pages',
        place: 'add',
        size: 'wide',
        closeId: 'vectfox_wl_close',
        body: pickerMarkup({ tab: state.tab, query: state.query, inMemory: wikiLibrary.isUsingMemoryFallback() }),
        footer: pickerFooter,
        onClose: () => {
            stopRequests();
            stopListening();
        },
    });
    listen(root);
    showTask(wikiLibrary.getActiveTask());
    await loadLibraries();
    await loadChosen();
    if (!isOpen()) return;
    if (state.libraries.length === 0) toggleConnect(true);
    else el('query').focus();
    await showLibrary();
}

export const closeWikiLibrary = () => closeWindow(ID, true);

function stopRequests() {
    clearTimeout(typingTimer);
    state.searching?.abort();
    state.browsing?.abort();
    state.searching = state.browsing = null;
}

function stopListening() {
    clearTimeout(eventsTimer);
    eventsTimer = 0;
    for (const stop of unsubscribe) stop();
    unsubscribe = [];
}

/** Waits for a pause in the typing. */
function soon(run) {
    clearTimeout(typingTimer);
    typingTimer = setTimeout(run, TYPING_PAUSE_MS);
}

function listen(root) {
    // Downloads send many of these; one refresh is enough.
    const refreshSoon = () => {
        eventsTimer ||= setTimeout(async () => {
            eventsTimer = 0;
            await loadLibraries();
            await loadChosen();
            await redraw();
        }, EVENTS_PAUSE_MS);
    };
    unsubscribe = [
        wikiLibrary.on('pages-added', refreshSoon),
        wikiLibrary.on('pages-fetched', refreshSoon),
        wikiLibrary.on('library-updated', refreshSoon),
        wikiLibrary.on('basket-changed', loadChosen),
        wikiLibrary.on('task-status', ({ task }) => {
            showTask(task);
            showSummary();
            if (!task) refreshSoon();
        }),
    ];

    root.addEventListener('submit', event => {
        event.preventDefault();
        void connect(el('connect_url').value.trim());
    });
    root.addEventListener('input', ({ target }) => {
        if (target.id === 'vectfox_wl_query') {
            state.query = target.value;
            soon(runSearch);
        } else if (target.id === 'vectfox_wl_cat_prefix') {
            state.prefix = target.value;
            soon(loadCategories);
        }
    });
    root.addEventListener('keydown', ({ key, target }) => {
        if (key !== 'Enter') return;
        const run = { vectfox_wl_query: runSearch, vectfox_wl_cat_prefix: loadCategories }[target.id];
        if (!run) return;
        clearTimeout(typingTimer);
        void run();
    });
    root.addEventListener('change', async ({ target }) => {
        if (target.name === 'vectfox_wl_tab') await showTab(target.value);
        else if (target.id === 'vectfox_wl_wiki_select') {
            state.libraryId = target.value;
            await showLibrary();
        } else if (target.dataset.page) {
            const key = target.dataset.page;
            const page = [...state.results, ...state.members].find(one => keyOf(one) === key);
            if (!target.checked) await wikiLibrary.removeFromBasket([key]);
            else if (page) await wikiLibrary.saveAndAddToBasket(state.libraryId, [page]);
        }
    });
    root.addEventListener('click', async ({ target }) => {
        const pressed = target.closest('button');
        if (!pressed) return;
        const { category, remove, removeWiki, refresh, delete: deleted, suggestion } = pressed.dataset;
        if (category) await openCategory(category);
        else if (remove) await wikiLibrary.removeFromBasket([remove]);
        else if (removeWiki) await wikiLibrary.removeFromBasket(state.chosen.filter(row => row.libraryId === removeWiki).map(row => row.pageKey));
        else if (refresh) {
            await runGuarded(() => wikiLibrary.refreshLegacyPages(refresh), ({ stopped, fetched }) => `${stopped ? 'Stopped. ' : ''}Downloaded ${pages(fetched)} again`);
        } else if (deleted) await deleteSaved(deleted);
        else if (suggestion) await connect(suggestion);
        else await BUTTONS[pressed.id]?.();
    });
}

const BUTTONS = {
    vectfox_wl_toggle_connect: () => toggleConnect(el('connect_row').hidden),
    vectfox_wl_stop_keep: () => wikiLibrary.stopAndKeep(),
    vectfox_wl_cancel: () => wikiLibrary.cancelHard(),
    vectfox_wl_search_select_all: () => wikiLibrary.saveAndAddToBasket(state.libraryId, state.results),
    vectfox_wl_cat_select_all: () => wikiLibrary.saveAndAddToBasket(state.libraryId, state.members),
    vectfox_wl_cat_back: async () => {
        state.browsing?.abort();
        Object.assign(state, { browsing: null, category: null, members: [], isCut: false, categoryError: '' });
        el('cat_prefix').value = state.prefix;
        if (state.categories.length === 0) await loadCategories();
        else drawCategories();
        el('cat_prefix').focus();
    },
    vectfox_wl_basket_clear: async () => {
        const question = `Remove all ${pages(state.chosen.length)} you chose?\n\nWhat is already downloaded stays saved.`;
        if (await confirmDialog(question, { okButton: 'Remove all', cancelButton: 'Keep' })) await wikiLibrary.clearBasket();
    },
    vectfox_wl_index: indexTitles,
    vectfox_wl_continue: useChosen,
};

// ---------------------------------------------------------------- Wikis

const keyOf = page => page.key ?? wikiLibrary.pageKey(state.libraryId, page.title);

async function loadLibraries() {
    state.libraries = await wikiLibrary.listLibraries();
    if (!activeLibrary()) state.libraryId = state.libraries[0]?.id ?? null;
    if (!isOpen()) return;
    const select = el('wiki_select');
    select.innerHTML = state.libraries.length === 0 ? '<option value="">No wiki yet</option>'
        : options(state.libraries.map(({ id, name, articleCount, titleCount }) => [id, articleCount > 0 ? `${name} (${articleCount.toLocaleString()} pages)` : titleCount > 0 ? `${name} (${titleCount.toLocaleString()} titles)` : name]), state.libraryId);
    select.disabled = state.libraries.length === 0;
}

function toggleConnect(on) {
    show('connect_row', on);
    show('connect_error', false);
    el('toggle_connect').setAttribute('aria-expanded', String(on));
    if (on) el('connect_url').focus();
}

let isConnecting = false;
async function connect(link) {
    if (isConnecting) return;
    const error = el('connect_error');
    error.hidden = true;
    if (!link) {
        error.textContent = 'Paste a link to the wiki first.';
        error.hidden = false;
        return;
    }
    isConnecting = true;
    el('connect_url').value = link;
    const connectButton = el('connect_btn');
    connectButton.disabled = true;
    connectButton.textContent = 'Connecting…';
    try {
        const { library, suggestedTitle } = await wikiLibrary.connectWiki(link);
        state.libraryId = library.id;
        if (suggestedTitle) state.query = suggestedTitle;
        toastr.success(`Connected to ${library.name}`, 'VectFox', { escapeHtml: true });
        await loadLibraries();
        if (!isOpen()) return;
        el('connect_url').value = '';
        toggleConnect(false);
        el('query').value = state.query;
        el('query').focus();
        await showLibrary('search');
    } catch (err) {
        if (!isOpen()) return;
        error.textContent = `${err?.message || 'This wiki could not be reached.'} `;
        if (err instanceof WikiScrapeError && err.suggestion) {
            const use = document.createElement('button');
            Object.assign(use, { type: 'button', className: 'vf-link', textContent: `Use ${err.suggestion}` });
            use.dataset.suggestion = err.suggestion;
            error.append(use);
        }
        error.hidden = false;
    } finally {
        isConnecting = false;
        connectButton.disabled = false;
        connectButton.textContent = 'Connect';
    }
}

/** Shows the chosen wiki, after another one was picked. */
async function showLibrary(tab = state.tab) {
    stopRequests();
    Object.assign(state, { results: [], prefix: '', categories: [], category: null, members: [], isCut: false, categoryError: '' });
    const library = activeLibrary();
    const hasCategories = library?.wikiType !== 'e621';
    el('cat_prefix').value = '';
    el('query').placeholder = !library ? 'Add a wiki first' : hasCategories ? `Search the titles of ${library.name}` : `Search the tags of ${library.name}`;
    document.querySelector('[data-wl-tab="categories"]').hidden = !hasCategories;
    await showTab(tab === 'categories' && !hasCategories ? 'search' : tab);
}

async function showTab(tab) {
    state.tab = tab;
    document.querySelector('.vf-wiki').dataset.tab = tab;
    document.querySelector(`[name="vectfox_wl_tab"][value="${tab}"]`).checked = true;
    if (tab === 'search') await runSearch();
    else if (tab === 'categories' && !state.category) await loadCategories();
    else await redraw();
}

/** Shows what is known now, without asking the wiki. */
async function redraw() {
    if (!isOpen()) return;
    if (state.tab === 'search') drawResults();
    else if (state.tab === 'categories') drawCategories();
    else if (state.tab === 'cache') {
        const usage = await wikiLibrary.estimateUsage();
        if (isOpen()) el('cache_list').innerHTML = savedMarkup(state.libraries, usage);
    } else if (state.tab === 'advanced') {
        const library = activeLibrary();
        const markup = library ? titlesMarkup(library, await wikiLibrary.estimateTitleIndex(library.id), wikiLibrary.isResumable(library)) : '<p>Add a wiki first.</p>';
        if (isOpen()) el('advanced_content').innerHTML = markup;
    }
}

function showTask(task) {
    show('task_strip', Boolean(task));
    if (!task) return;
    const of = task.total ? ` of ${task.phase === 'titles' ? 'about ' : ''}${task.total.toLocaleString()}` : '';
    el('task_text').textContent = task.phase === 'titles' ? `Downloading titles: ${task.done.toLocaleString()}${of}`
        : task.phase === 'content' ? `Downloading pages: ${task.done.toLocaleString()}${of}` : 'Working…';
}

// ---------------------------------------------------------------- Search

async function runSearch() {
    clearTimeout(typingTimer);
    state.searching?.abort();
    const controller = new AbortController();
    state.searching = controller;
    state.searchError = '';
    const library = activeLibrary();
    const query = state.query.trim();
    let results = [];
    let error = '';
    if (library) drawResults();
    try {
        if (!library) { /* Nothing to search in. */ }
        else if (!query) {
            const metas = await wikiLibrary.getPageMetaByLibrary(library.id, { fetchedOnly: true });
            results = metas.sort((a, b) => (b.fetchedAt ?? 0) - (a.fetchedAt ?? 0)).slice(0, 50);
        } else if (!isRegexQuery(query)) results = await wikiLibrary.searchLive(library.id, query, { limit: 30, signal: controller.signal });
        else if ((library.titleCount ?? 0) === 0) error = 'To search with a pattern, download the titles first: see "All titles".';
        else {
            const { keys } = await wikiLibrary.search({ libraryId: library.id, query, mode: 'title', limit: 200 });
            results = await wikiLibrary.getPages(keys, { includeBody: false });
        }
    } catch (err) {
        if (isAborted(err, controller)) return;
        error = err?.message || 'The search failed.';
    }
    if (state.searching !== controller) return; // A newer search runs.
    Object.assign(state, { searching: null, results, searchError: error, areRecent: !query });
    drawResults();
}

const withChoice = page => ({ key: keyOf(page), page, chosen: state.chosenKeys.has(keyOf(page)) });

function drawResults() {
    if (!isOpen()) return;
    const { results, searching, searchError, areRecent } = state;
    const library = activeLibrary();
    const status = !library ? 'Add a wiki to search in it.'
        : searching ? 'Searching…'
            : searchError || (results.length === 0
                ? (areRecent ? 'Type the title of a page, or a part of it.' : `No page matches "${state.query.trim()}".`)
                : areRecent ? 'Pages you saved' : `${pages(results.length)} found`);
    el('search_status').textContent = status;
    el('search_status').classList.toggle('vf-warning', Boolean(searchError));
    show('search_select_all', !searching && results.length > 0);
    el('search_list').innerHTML = searching || results.length === 0 ? '' : pagesMarkup(results.map(withChoice));
}

// ---------------------------------------------------------------- Categories

/** Runs a request for the Categories tab; a newer one stops it. */
async function browse(run) {
    clearTimeout(typingTimer);
    state.browsing?.abort();
    const controller = new AbortController();
    Object.assign(state, { browsing: controller, categoryError: '' });
    drawCategories();
    try {
        const found = await run(controller.signal);
        if (state.browsing === controller) Object.assign(state, found);
    } catch (err) {
        if (isAborted(err, controller)) return;
        state.categoryError = err?.message || 'The categories could not be loaded.';
    }
    if (state.browsing !== controller) return;
    state.browsing = null;
    drawCategories();
}

async function loadCategories() {
    state.category = null;
    if (!activeLibrary()) return drawCategories();
    await browse(async signal => ({ categories: await wikiLibrary.browseCategories(state.libraryId, state.prefix, { limit: 60, signal }) }));
}

async function openCategory(name) {
    Object.assign(state, { category: name, members: [], isCut: false });
    await browse(async signal => {
        const { pages: members, truncated } = await wikiLibrary.getCategoryPages(state.libraryId, name, { maxPages: 500, signal });
        return { members, isCut: truncated };
    });
}

function drawCategories() {
    if (!isOpen()) return;
    const { category, categories, members, browsing, categoryError, isCut } = state;
    show('cat_prefix', !category);
    show('cat_back', Boolean(category));
    show('cat_select_all', Boolean(category) && !browsing && members.length > 0);
    el('cat_status').classList.toggle('vf-warning', Boolean(categoryError));
    el('cat_status').textContent = !activeLibrary() ? 'Add a wiki to see its categories.'
        : browsing ? 'Loading…'
            : categoryError || (category ? `${category}: ${isCut ? `the first ${pages(members.length)}` : pages(members.length)}`
                : categories.length === 0 ? 'No category matches.' : 'Open a category to choose its pages.');
    el('cat_list').innerHTML = browsing || categoryError ? ''
        : category ? pagesMarkup(members.map(withChoice)) : categoriesMarkup(categories);
}

// ---------------------------------------------------------------- Chosen pages

async function loadChosen() {
    const rows = await wikiLibrary.getBasket();
    const metas = await wikiLibrary.getPages(rows.map(({ pageKey }) => pageKey), { includeBody: false });
    Object.assign(state, { chosen: rows, chosenKeys: new Set(rows.map(({ pageKey }) => pageKey)), chosenMetas: new Map(metas.map(meta => [meta.key, meta])) });
    if (!isOpen()) return;

    const groups = new Map();
    for (const row of rows) {
        if (!groups.has(row.libraryId)) groups.set(row.libraryId, { id: row.libraryId, name: state.libraries.find(({ id }) => id === row.libraryId)?.name ?? row.libraryId, rows: [] });
        groups.get(row.libraryId).rows.push(row);
    }
    el('selected_title').textContent = `Chosen (${rows.length})`;
    document.querySelector('[data-wl-tab="chosen"] span').textContent = `Chosen (${rows.length})`;
    show('basket_clear', rows.length > 0);
    el('selected_list').innerHTML = chosenMarkup([...groups.values()], state.chosenMetas);
    // Only the ticks change, so the one that was just pressed keeps the focus.
    for (const box of document.querySelectorAll('.vf-wiki [data-page]')) box.checked = state.chosenKeys.has(box.dataset.page);
    showSummary();
}

function showSummary() {
    const total = state.chosen.length;
    const { toDownload, old } = countChosen(state.chosen, state.chosenMetas);
    el('footer_summary').textContent = total === 0 ? 'No pages chosen yet'
        : [`${pages(total)} chosen`, toDownload > 0 ? `${toDownload} to download` : '', old > 0 ? `${old} in an older format` : ''].filter(Boolean).join(', ');
    el('continue').disabled = total === 0 || wikiLibrary.isBusy();
    el('continue').textContent = toDownload > 0 ? 'Download and continue' : 'Continue';
}

async function useChosen() {
    if (wikiLibrary.isBusy()) {
        toastr.warning('Another download is running. Wait for it, or stop it.', 'VectFox');
        return;
    }
    let chosen = await wikiLibrary.materializeBasket();
    if (chosen.unfetchedKeys.length > 0) {
        try {
            const { stopped, fetched } = await wikiLibrary.fetchContentForKeys(chosen.unfetchedKeys);
            if (stopped) toastr.info(`Stopped. ${pages(fetched)} downloaded.`, 'VectFox');
        } catch (err) {
            if (!(err instanceof WikiScrapeError && err.code === 'aborted')) {
                toastr.error(`The download failed: ${err?.message || err}`, 'VectFox', { escapeHtml: true });
                return;
            }
            toastr.info('Stopped. What was downloaded is kept.', 'VectFox');
        }
        chosen = await wikiLibrary.materializeBasket();
        await loadChosen();
    }
    if (chosen.pageCount === 0) {
        toastr.warning('None of the chosen pages has text to use.', 'VectFox');
        return;
    }
    if (chosen.skippedMissingCount > 0) toastr.info(`${pages(chosen.skippedMissingCount)} not in the wiki, so left out.`, 'VectFox');
    if (!state.onUse || !isOpen()) return; // Closed during the download: the pages stay chosen.
    await closeWikiLibrary();
    await state.onUse();
}

// ---------------------------------------------------------------- Saved pages, all titles

async function deleteSaved(id) {
    const { name, fetchedCount = 0 } = state.libraries.find(library => library.id === id);
    const question = `Delete "${name}" and its ${pages(fetchedCount)} from this browser?\n\nIts pages are no longer chosen either. Collections you made from it stay.`;
    if (!await confirmDialog(question, { okButton: 'Delete', cancelButton: 'Cancel' })) return;
    await wikiLibrary.removeLibrary(id);
    toastr.success(`Deleted "${name}"`, 'VectFox', { escapeHtml: true });
    await loadLibraries();
    await loadChosen();
    if (isOpen()) await showLibrary();
}

async function indexTitles() {
    const library = activeLibrary();
    const estimate = await wikiLibrary.estimateTitleIndex(library.id);
    if (library.wikiType === 'e621' && !wikiLibrary.isResumable(library) && estimate.requests > 0) {
        const minutes = Math.max(1, Math.round(estimate.estMs / 60000));
        const question = `Download all tags of e621? That takes about ${estimate.requests} requests and ${minutes} minutes.\n\nYou can stop at any time and continue later.`;
        if (!await confirmDialog(question, { okButton: 'Download', cancelButton: 'Cancel' })) return;
    }
    await runGuarded(() => wikiLibrary.startTitleIndex(library.id),
        ({ stopped, count = 0 }) => (stopped ? 'Stopped. You can continue later.' : `${count.toLocaleString()} titles downloaded. You can search with patterns now.`));
}

/** Runs a long task, one at a time. */
async function runGuarded(run, describe) {
    if (wikiLibrary.isBusy()) {
        toastr.warning('Another download is running. Wait for it, or stop it.', 'VectFox');
        return;
    }
    try {
        toastr.success(describe(await run()), 'VectFox');
    } catch (err) {
        if (err instanceof WikiScrapeError && err.code === 'aborted') toastr.info('Stopped. What was downloaded is kept.', 'VectFox');
        else toastr.error(err?.message || String(err), 'VectFox', { escapeHtml: true });
    } finally {
        await loadLibraries();
        await loadChosen();
        await redraw();
    }
}
