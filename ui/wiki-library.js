/**
 * ============================================================================
 * WIKI PICKER MODAL (formerly Wiki Library)
 * ============================================================================
 * Unified browser-side wiki picking experience for Fandom, MediaWiki, and
 * e621/e926:
 *   - Connect any wiki by pasting its URL (auto-detected, zero dropdowns)
 *   - Search page titles live via MediaWiki prefixsearch+search or e621 API
 *   - Browse live categories and pick whole categories (MediaWiki/Fandom)
 *   - Tick pages directly into the persistent Selected pane (cross-wiki)
 *   - Click "Continue with N pages" to download only the uncached pages via
 *     rendered HTML (`action=parse`) and hand them to Auto-Reformat/Vectorize
 *   - Manage cached wikis & refresh legacy v1 pages (Cache tab)
 *   - Optionally build a fast local title index for `/regex/` (Advanced tab)
 *
 * All remote strings (wiki names, page titles, categories, error messages)
 * are rendered strictly via `.text()`, never interpolated into `.html()`.
 * All confirmations use `confirmDialog` from `./popup-dialogs.js` so they
 * work identically in SillyTavern and SillyBunny.
 *
 * @module wikiLibraryUI
 */

import * as wikiLibrary from '../core/wiki-library-service.js';
import { WikiScrapeError } from '../core/wiki-scraper.js';
import { confirmDialog } from './popup-dialogs.js';

// ============================================================================
// STATE
// ============================================================================

const pickerState = {
    isOpen: false,
    activeTab: 'search',          // 'search' | 'categories' | 'cache' | 'advanced'
    activeLibraryId: null,        // currently selected wiki id
    libraries: [],                // cached list of WikiLibrary rows
    suggestedTitle: null,         // article title extracted from pasted URL
    searchQuery: '',
    searchResults: [],            // current Search tab results
    searchLoading: false,
    searchError: '',
    searchAbort: null,
    catPrefix: '',
    catList: [],                  // live category list
    catSelected: null,            // currently open category name (null = list view)
    catMembers: [],               // pages in catSelected
    catTruncated: false,
    catLoading: false,
    catError: '',
    catAbort: null,
    basketRows: [],               // BasketRow[]
    basketMetas: new Map(),       // key -> WikiPageMeta
    basketKeys: new Set(),
    connectOpen: false,
    connectBusy: false,
    unsubs: [],
    refreshQueued: false,
};

function formatBytes(n) {
    const value = Number(n) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function isSafeHttpUrl(url) {
    try {
        const parsed = new URL(String(url ?? ''));
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

function getActiveLibrary() {
    return pickerState.libraries.find(l => l.id === pickerState.activeLibraryId) ?? null;
}

function isRegexQuery(q) {
    return /^\/.+\/[a-z]*$/i.test(String(q ?? '').trim());
}

// ============================================================================
// OPEN / CLOSE
// ============================================================================

/**
 * Opens the unified Wiki Picker modal.
 *
 * @param {object} [options]
 * @param {string|null} [options.libraryId] - Pre-select this wiki
 * @param {string|null} [options.suggestedTitle] - Pre-fill search with an article title from a pasted URL
 * @param {(() => Promise<void>)|null} [options.onUse] - Called for "Continue with N pages", after closing
 */
export async function openWikiPicker({ libraryId = null, suggestedTitle = null, onUse = null } = {}) {
    pickerState.onUse = onUse;
    if (pickerState.isOpen) {
        $('#vectfox_wiki_library_modal').appendTo('body');
        if (libraryId) {
            pickerState.activeLibraryId = libraryId;
            await refreshLibraries();
            await onActiveLibraryChanged({ suggestedTitle });
        }
        return;
    }
    pickerState.isOpen = true;
    try {
        if ($('#vectfox_wiki_library_modal').length === 0) {
            createPickerModal();
            bindModalEvents();
        }
        // Always move to the end of <body> so it layers above Content Vectorizer
        // even when Content Vectorizer was recreated after a previous picker open.
        $('#vectfox_wiki_library_modal').appendTo('body');
        subscribeServiceEvents();

        await refreshLibraries();
        if (libraryId && pickerState.libraries.some(l => l.id === libraryId)) {
            pickerState.activeLibraryId = libraryId;
        } else if (!pickerState.activeLibraryId || !pickerState.libraries.some(l => l.id === pickerState.activeLibraryId)) {
            pickerState.activeLibraryId = pickerState.libraries[0]?.id ?? null;
        }

        // Open the inline Connect bar automatically when no wikis exist yet
        pickerState.connectOpen = pickerState.libraries.length === 0;
        updateConnectBarVisibility();

        $('#vectfox_wl_ephemeral_banner').toggle(wikiLibrary.isUsingMemoryFallback());
        renderTaskStrip(wikiLibrary.getActiveTask());

        await refreshBasketState();
        switchTab('search');

        if (suggestedTitle) {
            pickerState.suggestedTitle = suggestedTitle;
            pickerState.searchQuery = suggestedTitle;
            $('#vectfox_wl_query').val(suggestedTitle);
        } else {
            pickerState.suggestedTitle = null;
        }

        await onActiveLibraryChanged({ suggestedTitle });
        $('#vectfox_wiki_library_modal').css('display', 'flex').hide().fadeIn(200, () => {
            if (pickerState.connectOpen) {
                $('#vectfox_wl_connect_url').trigger('focus');
            } else {
                $('#vectfox_wl_query').trigger('focus');
            }
        });
    } catch (err) {
        pickerState.isOpen = false;
        throw err;
    }
}

/** Backward-compatible alias for openWikiPicker. */
export const openWikiLibrary = openWikiPicker;

export function closeWikiLibrary() {
    abortPendingFetches();
    $('#vectfox_wiki_library_modal').fadeOut(200);
    pickerState.isOpen = false;
    for (const unsub of pickerState.unsubs) {
        try { unsub(); } catch { /* already gone */ }
    }
    pickerState.unsubs = [];
}

export const closeWikiPicker = closeWikiLibrary;

function abortPendingFetches() {
    if (pickerState.searchAbort) {
        pickerState.searchAbort.abort();
        pickerState.searchAbort = null;
    }
    if (pickerState.catAbort) {
        pickerState.catAbort.abort();
        pickerState.catAbort = null;
    }
}

function subscribeServiceEvents() {
    const scheduleRefresh = () => {
        if (pickerState.refreshQueued || !pickerState.isOpen) return;
        pickerState.refreshQueued = true;
        setTimeout(async () => {
            pickerState.refreshQueued = false;
            if (!pickerState.isOpen) return;
            await refreshLibraries();
            await refreshBasketState();
            if (pickerState.activeTab === 'cache') {
                await renderCacheTab();
            } else if (pickerState.activeTab === 'advanced') {
                await renderAdvancedTab();
            } else if (pickerState.activeTab === 'search') {
                renderSearchResults();
            } else if (pickerState.activeTab === 'categories') {
                renderCategoriesView();
            }
        }, 350);
    };

    pickerState.unsubs.push(wikiLibrary.on('pages-added', scheduleRefresh));
    pickerState.unsubs.push(wikiLibrary.on('pages-fetched', scheduleRefresh));
    pickerState.unsubs.push(wikiLibrary.on('library-updated', async () => {
        if (pickerState.isOpen) {
            await refreshLibraries();
            scheduleRefresh();
        }
    }));
    pickerState.unsubs.push(wikiLibrary.on('basket-changed', async () => {
        if (pickerState.isOpen) {
            await refreshBasketState();
            renderSearchResults();
            renderCategoriesView();
        }
    }));
    pickerState.unsubs.push(wikiLibrary.on('task-status', ({ task }) => {
        if (pickerState.isOpen) {
            renderTaskStrip(task);
            updateFooterSummary();
            if (!task) {
                scheduleRefresh();
            }
        }
    }));
}

// ============================================================================
// MODAL SHELL (built once; stopPropagation bound once!)
// ============================================================================

function createPickerModal() {
    const modalHtml = `
        <div id="vectfox_wiki_library_modal" class="vectfox-modal">
            <div class="vectfox-modal-content vectfox-wl-content">
                <div class="vectfox-modal-header">
                    <h3><i class="fa-solid fa-book-open"></i> Wiki Picker</h3>
                    <button class="vectfox-btn-icon" id="vectfox_wl_close" title="Close">✕</button>
                </div>

                <!-- Wiki Selector + Connect URL Header Bar -->
                <div class="vectfox-wl-header-bar">
                    <div class="vectfox-wl-wiki-bar">
                        <label for="vectfox_wl_wiki_select" class="vectfox-wl-sr-label">Wiki</label>
                        <select id="vectfox_wl_wiki_select" class="vectfox-select vectfox-wl-wiki-select" title="Active wiki"></select>
                        <button id="vectfox_wl_toggle_connect" class="vectfox-btn-sm" title="Connect another wiki by URL">
                            <i class="fa-solid fa-plus"></i> Add Wiki
                        </button>
                    </div>
                    <div class="vectfox-wl-connect-row" id="vectfox_wl_connect_row" style="display: none;">
                        <input type="text" id="vectfox_wl_connect_url" class="vectfox-input"
                               placeholder="Paste any wiki URL (Fandom, MediaWiki, bg3.wiki, e621.net…)" autocomplete="off">
                        <button id="vectfox_wl_connect_btn" class="vectfox-btn-primary vectfox-btn-sm">
                            <i class="fa-solid fa-plug"></i> Connect
                        </button>
                    </div>
                    <div class="vectfox-wl-connect-error" id="vectfox_wl_connect_error" style="display: none;"></div>
                </div>

                <!-- Ephemeral fallback notice (only if IndexedDB unavailable) -->
                <div class="vectfox-wl-notice" id="vectfox_wl_ephemeral_banner" style="display: none;">
                    <i class="fa-solid fa-triangle-exclamation"></i>
                    <span>Browser storage is restricted — your cache will reset when you close this tab, but searching and vectorizing work normally.</span>
                </div>

                <!-- Running-task strip -->
                <div class="vectfox-wl-task-strip" id="vectfox_wl_task_strip" style="display: none;">
                    <span id="vectfox_wl_task_text"></span>
                    <span class="vectfox-wl-task-actions">
                        <button id="vectfox_wl_stop_keep" class="vectfox-btn-secondary vectfox-btn-sm" title="Stop now and keep everything downloaded so far.">
                            <i class="fa-solid fa-hand"></i> Stop &amp; Keep
                        </button>
                        <button id="vectfox_wl_cancel" class="vectfox-btn-danger vectfox-btn-sm" title="Abort the current request. Saved pages are kept.">
                            <i class="fa-solid fa-stop"></i> Cancel
                        </button>
                    </span>
                </div>

                <!-- 4 Tabs -->
                <div class="vectfox-wl-tabs">
                    <button class="vectfox-wl-tab-btn active" data-wl-tab="search">
                        <i class="fa-solid fa-magnifying-glass"></i> Search
                    </button>
                    <button class="vectfox-wl-tab-btn" data-wl-tab="categories" id="vectfox_wl_categories_tab">
                        <i class="fa-solid fa-folder-tree"></i> Categories
                    </button>
                    <button class="vectfox-wl-tab-btn" data-wl-tab="cache" id="vectfox_wl_cache_tab">
                        <i class="fa-solid fa-database"></i> Cache
                    </button>
                    <button class="vectfox-wl-tab-btn" data-wl-tab="advanced">
                        <i class="fa-solid fa-gear"></i> Advanced
                    </button>
                </div>

                <!-- Modal Body -->
                <div class="vectfox-modal-body vectfox-wl-body">
                    <!-- Split layout for Search & Categories -->
                    <div class="vectfox-wl-split" id="vectfox_wl_split_view">
                        <!-- Left pane: Search or Categories -->
                        <div class="vectfox-wl-pane-main">
                            <!-- Search panel -->
                            <div class="vectfox-wl-panel active" data-wl-panel="search">
                                <div class="vectfox-wl-search-row">
                                    <input type="text" id="vectfox_wl_query" class="vectfox-input"
                                           placeholder="Search page titles live…" autocomplete="off">
                                    <button id="vectfox_wl_query_clear" class="vectfox-btn-icon" title="Clear search" style="display: none;">✕</button>
                                </div>
                                <div class="vectfox-wl-suggested-banner" id="vectfox_wl_suggested_banner" style="display: none;"></div>
                                <div class="vectfox-wl-toolbar">
                                    <span class="vectfox-wl-status-text" id="vectfox_wl_search_status"></span>
                                    <button id="vectfox_wl_search_select_all" class="vectfox-btn-sm" style="display: none;">
                                        <i class="fa-solid fa-check-double"></i> Select all shown
                                    </button>
                                </div>
                                <div class="vectfox-wl-list" id="vectfox_wl_search_list"></div>
                            </div>

                            <!-- Categories panel -->
                            <div class="vectfox-wl-panel" data-wl-panel="categories">
                                <div class="vectfox-wl-search-row" id="vectfox_wl_cat_filter_row">
                                    <input type="text" id="vectfox_wl_cat_prefix" class="vectfox-input"
                                           placeholder="Filter categories by prefix (e.g. Characters, Quests)…" autocomplete="off">
                                    <button id="vectfox_wl_cat_reload" class="vectfox-btn-sm" title="Load categories">
                                        <i class="fa-solid fa-arrows-rotate"></i>
                                    </button>
                                </div>
                                <div class="vectfox-wl-toolbar" id="vectfox_wl_cat_toolbar">
                                    <button id="vectfox_wl_cat_back" class="vectfox-btn-sm" style="display: none;">
                                        <i class="fa-solid fa-arrow-left"></i> Categories
                                    </button>
                                    <span class="vectfox-wl-status-text" id="vectfox_wl_cat_status"></span>
                                    <button id="vectfox_wl_cat_select_all" class="vectfox-btn-sm" style="display: none;">
                                        <i class="fa-solid fa-check-double"></i> Select all in category
                                    </button>
                                </div>
                                <div class="vectfox-wl-list" id="vectfox_wl_cat_list"></div>
                            </div>
                        </div>

                        <!-- Right pane: Selected pages (backed by basket) -->
                        <div class="vectfox-wl-pane-selected">
                            <div class="vectfox-wl-selected-head">
                                <span id="vectfox_wl_selected_title"><strong>Selected (0)</strong></span>
                                <button id="vectfox_wl_basket_clear" class="vectfox-btn-sm vectfox-btn-danger-outline" style="display: none;">
                                    Clear all
                                </button>
                            </div>
                            <div class="vectfox-wl-list vectfox-wl-selected-list" id="vectfox_wl_selected_list"></div>
                        </div>
                    </div>

                    <!-- Full-width Cache panel -->
                    <div class="vectfox-wl-full-panel" data-wl-panel="cache" style="display: none;">
                        <div class="vectfox-wl-list" id="vectfox_wl_cache_list"></div>
                        <div class="vectfox-wl-storage-footer" id="vectfox_wl_storage_footer"></div>
                    </div>

                    <!-- Full-width Advanced panel -->
                    <div class="vectfox-wl-full-panel" data-wl-panel="advanced" style="display: none;">
                        <div id="vectfox_wl_advanced_content" class="vectfox-wl-advanced"></div>
                    </div>
                </div>

                <!-- Sticky Footer -->
                <div class="vectfox-wl-footer">
                    <span class="vectfox-wl-footer-summary" id="vectfox_wl_footer_summary">No pages selected yet.</span>
                    <button id="vectfox_wl_continue" class="vectfox-btn-primary" disabled>
                        Continue with 0 pages <i class="fa-solid fa-arrow-right"></i>
                    </button>
                </div>
            </div>
        </div>
    `;
    $('body').append(modalHtml);
    $('#vectfox_wiki_library_modal').hide();

    // Bind ONCE (SillyTavern / SillyBunny close drawers on mousedown/touchstart)
    $('#vectfox_wiki_library_modal').on('mousedown touchstart', function (e) {
        e.stopPropagation();
    });
}

function bindModalEvents() {
    $('#vectfox_wl_close').on('click', closeWikiLibrary);
    $('#vectfox_wl_stop_keep').on('click', () => wikiLibrary.stopAndKeep());
    $('#vectfox_wl_cancel').on('click', () => wikiLibrary.cancelHard());

    // Header wiki switcher & connect bar
    $('#vectfox_wl_wiki_select').on('change', async function () {
        const val = $(this).val();
        if (val && val !== pickerState.activeLibraryId) {
            pickerState.activeLibraryId = val;
            pickerState.suggestedTitle = null;
            await onActiveLibraryChanged();
        }
    });

    $('#vectfox_wl_toggle_connect').on('click', () => {
        pickerState.connectOpen = !pickerState.connectOpen;
        updateConnectBarVisibility();
        if (pickerState.connectOpen) {
            $('#vectfox_wl_connect_url').trigger('focus');
        }
    });

    $('#vectfox_wl_connect_btn').on('click', handleConnectWiki);
    $('#vectfox_wl_connect_url').on('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            handleConnectWiki();
        }
    });

    // Tabs
    $('.vectfox-wl-tab-btn').on('click', async function () {
        const tab = $(this).data('wl-tab');
        switchTab(tab);
        await renderActiveTab();
    });

    // Live search input (debounced 300ms)
    let searchTimer;
    $('#vectfox_wl_query').on('input', function () {
        const val = $(this).val();
        pickerState.searchQuery = val;
        $('#vectfox_wl_query_clear').toggle(Boolean(val.trim()));
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => runSearch(), 300);
    });
    $('#vectfox_wl_query').on('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            clearTimeout(searchTimer);
            runSearch();
        }
    });
    $('#vectfox_wl_query_clear').on('click', () => {
        pickerState.searchQuery = '';
        pickerState.suggestedTitle = null;
        $('#vectfox_wl_query').val('').trigger('focus');
        $('#vectfox_wl_query_clear').hide();
        $('#vectfox_wl_suggested_banner').hide();
        runSearch();
    });

    $('#vectfox_wl_search_select_all').on('click', async () => {
        const lib = getActiveLibrary();
        if (!lib || pickerState.searchResults.length === 0) return;
        await wikiLibrary.saveAndAddToBasket(lib.id, pickerState.searchResults);
    });

    // Categories tab
    let catTimer;
    $('#vectfox_wl_cat_prefix').on('input', function () {
        pickerState.catPrefix = $(this).val();
        clearTimeout(catTimer);
        catTimer = setTimeout(() => loadCategoryList(), 300);
    });
    $('#vectfox_wl_cat_prefix').on('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            clearTimeout(catTimer);
            loadCategoryList();
        }
    });
    $('#vectfox_wl_cat_reload').on('click', () => loadCategoryList());
    $('#vectfox_wl_cat_back').on('click', () => {
        pickerState.catSelected = null;
        pickerState.catMembers = [];
        pickerState.catTruncated = false;
        renderCategoriesView();
    });
    $('#vectfox_wl_cat_select_all').on('click', async () => {
        const lib = getActiveLibrary();
        if (!lib || pickerState.catMembers.length === 0) return;
        await wikiLibrary.saveAndAddToBasket(lib.id, pickerState.catMembers);
    });

    // Selected pane Clear all
    $('#vectfox_wl_basket_clear').on('click', async () => {
        if (pickerState.basketRows.length === 0) return;
        const confirmed = await confirmDialog(
            `Remove all ${pickerState.basketRows.length} selected page(s)?\nCached page text stays in your local cache.`,
            { okButton: 'Clear selection', cancelButton: 'Keep' },
        );
        if (confirmed) {
            await wikiLibrary.clearBasket();
        }
    });

    // Primary Footer CTA: Continue with N pages
    $('#vectfox_wl_continue').on('click', handleContinue);
}

// ============================================================================
// HEADER / CONNECT WIKI
// ============================================================================

function updateConnectBarVisibility() {
    $('#vectfox_wl_connect_row').toggle(pickerState.connectOpen);
    if (!pickerState.connectOpen) {
        $('#vectfox_wl_connect_error').hide().empty();
    }
}

async function refreshLibraries() {
    pickerState.libraries = await wikiLibrary.listLibraries();
    const select = $('#vectfox_wl_wiki_select').empty();
    if (pickerState.libraries.length === 0) {
        select.append($('<option value="">').text('No wiki connected yet — paste a URL below'));
        pickerState.activeLibraryId = null;
    } else {
        for (const lib of pickerState.libraries) {
            const countHint = lib.articleCount > 0
                ? ` (${lib.articleCount.toLocaleString()} articles)`
                : (lib.titleCount > 0 ? ` (${lib.titleCount.toLocaleString()} indexed)` : '');
            select.append($('<option>').val(lib.id).text(`${lib.name}${countHint}`));
        }
        if (pickerState.activeLibraryId && pickerState.libraries.some(l => l.id === pickerState.activeLibraryId)) {
            select.val(pickerState.activeLibraryId);
        } else {
            pickerState.activeLibraryId = pickerState.libraries[0].id;
            select.val(pickerState.activeLibraryId);
        }
    }

    // Show legacy badge on Cache tab if any wiki has v1 pages
    const totalLegacy = pickerState.libraries.reduce((sum, l) => sum + (l.legacyCount ?? 0), 0);
    const cacheTab = $('#vectfox_wl_cache_tab').empty();
    cacheTab.append($('<i class="fa-solid fa-database"></i>')).append(document.createTextNode(' Cache'));
    if (totalLegacy > 0) {
        cacheTab.append($('<span class="vectfox-wl-tab-pill">').text(String(totalLegacy)));
    }

    updateCategoryTabVisibility();
}

function updateCategoryTabVisibility() {
    const lib = getActiveLibrary();
    const isE621 = lib?.wikiType === 'e621';
    $('#vectfox_wl_categories_tab').toggle(!isE621);
    if (isE621 && pickerState.activeTab === 'categories') {
        switchTab('search');
    }
}

async function handleConnectWiki() {
    if (pickerState.connectBusy) return;
    const input = $('#vectfox_wl_connect_url').val().trim();
    const errEl = $('#vectfox_wl_connect_error').hide().empty();
    if (!input) {
        errEl.text('Please paste a wiki URL first.').show();
        return;
    }

    pickerState.connectBusy = true;
    const btn = $('#vectfox_wl_connect_btn');
    btn.prop('disabled', true).html('<i class="fa-solid fa-spinner fa-spin"></i> Connecting…');
    try {
        const { library, suggestedTitle } = await wikiLibrary.connectWiki(input);
        pickerState.activeLibraryId = library.id;
        pickerState.connectOpen = false;
        $('#vectfox_wl_connect_url').val('');
        updateConnectBarVisibility();
        await refreshLibraries();

        if (suggestedTitle) {
            pickerState.suggestedTitle = suggestedTitle;
            pickerState.searchQuery = suggestedTitle;
            $('#vectfox_wl_query').val(suggestedTitle);
            $('#vectfox_wl_query_clear').show();
        }
        switchTab('search');
        await onActiveLibraryChanged({ suggestedTitle });
        toastr.success(`Connected to ${library.name}`, 'VectFox');
    } catch (err) {
        errEl.empty().append($('<span>').text(err?.message || 'Could not connect to this wiki.'));
        if (err instanceof WikiScrapeError && err.suggestion) {
            errEl.append(document.createTextNode(' '));
            errEl.append($('<button type="button" class="vectfox-wl-link-btn">')
                .text(`Use ${err.suggestion}`)
                .on('click', () => {
                    $('#vectfox_wl_connect_url').val(err.suggestion);
                    handleConnectWiki();
                }));
        }
        errEl.show();
    } finally {
        pickerState.connectBusy = false;
        btn.prop('disabled', false).html('<i class="fa-solid fa-plug"></i> Connect');
    }
}

async function onActiveLibraryChanged({ suggestedTitle = null } = {}) {
    abortPendingFetches();
    updateCategoryTabVisibility();
    pickerState.catSelected = null;
    pickerState.catList = [];
    pickerState.catMembers = [];
    pickerState.catPrefix = '';
    $('#vectfox_wl_cat_prefix').val('');

    const lib = getActiveLibrary();
    const placeholder = lib
        ? (lib.wikiType === 'e621'
            ? `Search tags on ${lib.name}… (spaces become underscores)`
            : `Search titles on ${lib.name}…${lib.titleCount > 0 ? ' (or /regex/)' : ''}`)
        : 'Connect a wiki URL above to start searching…';
    $('#vectfox_wl_query').attr('placeholder', placeholder);

    const banner = $('#vectfox_wl_suggested_banner');
    if (suggestedTitle && lib) {
        banner.empty()
            .append($('<i class="fa-solid fa-link"></i>'))
            .append(document.createTextNode(' Searching for page from your URL: '))
            .append($('<strong>').text(suggestedTitle))
            .show();
    } else {
        banner.hide().empty();
    }

    await renderActiveTab();
}

// ============================================================================
// TABS & TASK STRIP
// ============================================================================

function switchTab(tab) {
    pickerState.activeTab = tab;
    $('.vectfox-wl-tab-btn').removeClass('active');
    $(`.vectfox-wl-tab-btn[data-wl-tab="${tab}"]`).addClass('active');

    const isSplit = tab === 'search' || tab === 'categories';
    $('#vectfox_wl_split_view').toggle(isSplit);
    $('.vectfox-wl-full-panel').hide();

    if (isSplit) {
        $('.vectfox-wl-panel').removeClass('active');
        $(`.vectfox-wl-panel[data-wl-panel="${tab}"]`).addClass('active');
    } else {
        $(`.vectfox-wl-full-panel[data-wl-panel="${tab}"]`).show();
    }
}

async function renderActiveTab() {
    if (pickerState.activeTab === 'search') {
        await runSearch();
    } else if (pickerState.activeTab === 'categories') {
        if (pickerState.catSelected) {
            renderCategoriesView();
        } else {
            await loadCategoryList();
        }
    } else if (pickerState.activeTab === 'cache') {
        await renderCacheTab();
    } else if (pickerState.activeTab === 'advanced') {
        await renderAdvancedTab();
    }
}

function renderTaskStrip(task) {
    const strip = $('#vectfox_wl_task_strip');
    if (!task) {
        strip.hide();
        return;
    }
    let text;
    if (task.phase === 'titles') {
        const total = task.total ? ` / ~${task.total.toLocaleString()}` : '';
        text = `Indexing titles… ${task.done.toLocaleString()}${total}`;
    } else if (task.phase === 'content') {
        text = `Downloading pages… ${task.done}/${task.total ?? '?'}`;
    } else {
        text = 'Working…';
    }
    $('#vectfox_wl_task_text').text(text);
    strip.show();
}

// ============================================================================
// SEARCH TAB (LIVE SERVER SEARCH + LOCAL /REGEX/ WHEN INDEXED)
// ============================================================================

async function runSearch() {
    if (pickerState.searchAbort) {
        pickerState.searchAbort.abort();
        pickerState.searchAbort = null;
    }
    const lib = getActiveLibrary();
    const query = pickerState.searchQuery.trim();
    pickerState.searchError = '';

    if (!lib) {
        pickerState.searchResults = [];
        pickerState.searchLoading = false;
        renderSearchResults();
        return;
    }

    // Empty query: show recently cached pages in this wiki (metadata-only, fast)
    if (!query) {
        pickerState.searchLoading = false;
        const metas = await wikiLibrary.getPageMetaByLibrary(lib.id, { fetchedOnly: true });
        metas.sort((a, b) => (b.fetchedAt ?? 0) - (a.fetchedAt ?? 0));
        pickerState.searchResults = metas.slice(0, 50);
        renderSearchResults({ recentMode: true });
        return;
    }

    // Local /regex/ mode when user wraps query in /.../
    if (isRegexQuery(query)) {
        if ((lib.titleCount ?? 0) === 0) {
            pickerState.searchResults = [];
            pickerState.searchLoading = false;
            pickerState.searchError = 'Regex search uses a local title index. Open the Advanced tab and click "Index all titles locally" first.';
            renderSearchResults();
            return;
        }
        pickerState.searchLoading = true;
        renderSearchResults();
        try {
            const { keys } = await wikiLibrary.search({
                libraryId: lib.id,
                query,
                mode: 'title',
                limit: 200,
            });
            pickerState.searchResults = await wikiLibrary.getPages(keys, { includeBody: false });
        } catch (err) {
            pickerState.searchResults = [];
            pickerState.searchError = err?.message || 'Regex search failed.';
        } finally {
            pickerState.searchLoading = false;
            renderSearchResults();
        }
        return;
    }

    // Live server search
    const controller = new AbortController();
    pickerState.searchAbort = controller;
    pickerState.searchLoading = true;
    renderSearchResults();

    try {
        const hits = await wikiLibrary.searchLive(lib.id, query, {
            limit: 30,
            signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        pickerState.searchResults = hits;
    } catch (err) {
        if (controller.signal.aborted || err?.code === 'aborted') return;
        pickerState.searchResults = [];
        pickerState.searchError = err?.message || 'Live search failed.';
    } finally {
        if (pickerState.searchAbort === controller) {
            pickerState.searchAbort = null;
        }
        pickerState.searchLoading = false;
        renderSearchResults();
    }
}

function renderSearchResults({ recentMode = false } = {}) {
    const lib = getActiveLibrary();
    const list = $('#vectfox_wl_search_list').empty();
    const status = $('#vectfox_wl_search_status');
    const selectAllBtn = $('#vectfox_wl_search_select_all');

    if (!lib) {
        status.text('');
        selectAllBtn.hide();
        list.append($('<div class="vectfox-wl-empty">').text('Paste a wiki URL above and click Connect to search pages.'));
        return;
    }

    if (pickerState.searchLoading) {
        status.text('Searching…');
        selectAllBtn.hide();
        list.append($('<div class="vectfox-wl-empty">').html('<i class="fa-solid fa-spinner fa-spin"></i> Searching…'));
        return;
    }

    if (pickerState.searchError) {
        status.text('');
        selectAllBtn.hide();
        list.append($('<div class="vectfox-wl-empty vectfox-wl-error-msg">').text(pickerState.searchError));
        return;
    }

    const results = pickerState.searchResults;
    if (results.length === 0) {
        selectAllBtn.hide();
        if (!pickerState.searchQuery.trim()) {
            status.text('');
            list.append($('<div class="vectfox-wl-empty">').text(
                `Type a page title above to search ${lib.name} live — no full index needed.`));
        } else {
            status.text('0 matches');
            list.append($('<div class="vectfox-wl-empty">').text(`No pages matched "${pickerState.searchQuery.trim()}".`));
        }
        return;
    }

    status.text(recentMode
        ? `Recently cached on ${lib.name} (${results.length})`
        : `${results.length} result${results.length === 1 ? '' : 's'}`);
    selectAllBtn.show();

    for (const page of results) {
        list.append(buildSelectablePageRow(lib.id, page));
    }
}

function buildSelectablePageRow(libraryId, page) {
    const key = page.key ?? wikiLibrary.pageKey(libraryId, page.title);
    const isChecked = pickerState.basketKeys.has(key);
    const row = $('<div class="vectfox-wl-row">').toggleClass('is-selected', isChecked);

    const checkbox = $('<input type="checkbox">')
        .prop('checked', isChecked)
        .on('change', async function () {
            const wantSelected = this.checked;
            if (wantSelected) {
                await wikiLibrary.saveAndAddToBasket(libraryId, [page]);
            } else {
                await wikiLibrary.removeFromBasket([key]);
            }
        });
    row.append(checkbox);

    row.append(buildStatusDot(page));

    const titleEl = isSafeHttpUrl(page.url)
        ? $('<a class="vectfox-wl-title" target="_blank" rel="noopener noreferrer">').attr('href', page.url).text(page.title)
        : $('<span class="vectfox-wl-title">').text(page.title);
    row.append(titleEl);

    if (page.sizeBytes > 0) {
        row.append($('<span class="vectfox-wl-size">').text(formatBytes(page.sizeBytes)));
    }
    return row;
}

function buildStatusDot(meta) {
    const dot = $('<span class="vectfox-wl-fetched-dot">');
    if (meta?.fetchStatus === 'missing') {
        dot.addClass('is-missing').attr('title', 'Page not found on wiki');
    } else if (meta?.contentFetched) {
        if ((meta.converterVersion ?? 1) === 1) {
            dot.addClass('is-legacy').attr('title', 'Cached (older format — use Refresh in Cache tab for improved tables/infoboxes)');
        } else {
            dot.addClass('is-fetched').attr('title', 'Cached locally (ready)');
        }
    } else {
        dot.addClass('is-unfetched').attr('title', 'Will download when you click Continue');
    }
    return dot;
}

// ============================================================================
// CATEGORIES TAB (LIVE CATEGORY BROWSING — MEDIAWIKI / FANDOM)
// ============================================================================

async function loadCategoryList() {
    if (pickerState.catAbort) {
        pickerState.catAbort.abort();
        pickerState.catAbort = null;
    }
    const lib = getActiveLibrary();
    pickerState.catError = '';
    if (!lib || lib.wikiType === 'e621') {
        pickerState.catList = [];
        pickerState.catLoading = false;
        renderCategoriesView();
        return;
    }

    const controller = new AbortController();
    pickerState.catAbort = controller;
    pickerState.catLoading = true;
    renderCategoriesView();

    try {
        pickerState.catList = await wikiLibrary.browseCategories(lib.id, pickerState.catPrefix, {
            limit: 60,
            signal: controller.signal,
        });
    } catch (err) {
        if (controller.signal.aborted || err?.code === 'aborted') return;
        pickerState.catList = [];
        pickerState.catError = err?.message || 'Could not load categories.';
    } finally {
        if (pickerState.catAbort === controller) {
            pickerState.catAbort = null;
        }
        pickerState.catLoading = false;
        renderCategoriesView();
    }
}

async function openCategory(categoryName) {
    if (pickerState.catAbort) {
        pickerState.catAbort.abort();
        pickerState.catAbort = null;
    }
    const lib = getActiveLibrary();
    if (!lib) return;

    const controller = new AbortController();
    pickerState.catAbort = controller;
    pickerState.catSelected = categoryName;
    pickerState.catMembers = [];
    pickerState.catTruncated = false;
    pickerState.catError = '';
    pickerState.catLoading = true;
    renderCategoriesView();

    try {
        const res = await wikiLibrary.getCategoryPages(lib.id, categoryName, {
            maxPages: 500,
            signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        pickerState.catMembers = res.pages;
        pickerState.catTruncated = res.truncated;
    } catch (err) {
        if (controller.signal.aborted || err?.code === 'aborted') return;
        pickerState.catError = err?.message || 'Could not load category pages.';
    } finally {
        if (pickerState.catAbort === controller) {
            pickerState.catAbort = null;
        }
        pickerState.catLoading = false;
        renderCategoriesView();
    }
}

function renderCategoriesView() {
    const lib = getActiveLibrary();
    const list = $('#vectfox_wl_cat_list').empty();
    const status = $('#vectfox_wl_cat_status');
    const backBtn = $('#vectfox_wl_cat_back');
    const selectAllBtn = $('#vectfox_wl_cat_select_all');
    const filterRow = $('#vectfox_wl_cat_filter_row');

    if (!lib) {
        filterRow.hide();
        backBtn.hide();
        selectAllBtn.hide();
        status.text('');
        list.append($('<div class="vectfox-wl-empty">').text('Connect a wiki URL above to browse categories.'));
        return;
    }

    const inCategory = Boolean(pickerState.catSelected);
    filterRow.toggle(!inCategory);
    backBtn.toggle(inCategory);

    if (pickerState.catLoading) {
        selectAllBtn.hide();
        status.text(inCategory ? `Loading "${pickerState.catSelected}"…` : 'Loading categories…');
        list.append($('<div class="vectfox-wl-empty">').html('<i class="fa-solid fa-spinner fa-spin"></i> Loading…'));
        return;
    }

    if (pickerState.catError) {
        selectAllBtn.hide();
        status.text('');
        list.append($('<div class="vectfox-wl-empty vectfox-wl-error-msg">').text(pickerState.catError));
        return;
    }

    if (!inCategory) {
        selectAllBtn.hide();
        if (pickerState.catList.length === 0) {
            status.text('0 categories');
            list.append($('<div class="vectfox-wl-empty">').text('No matching categories found.'));
            return;
        }
        status.text(`${pickerState.catList.length} categories`);
        for (const cat of pickerState.catList) {
            const row = $('<div class="vectfox-wl-row vectfox-wl-cat-row">')
                .on('click', () => openCategory(cat.name));
            row.append($('<i class="fa-solid fa-folder vectfox-wl-cat-icon"></i>'));
            row.append($('<span class="vectfox-wl-title">').text(cat.name));
            row.append($('<span class="vectfox-wl-size">').text(`${cat.pages.toLocaleString()} pg`));
            list.append(row);
        }
        return;
    }

    // Category members view
    const members = pickerState.catMembers;
    const truncNote = pickerState.catTruncated ? ' (first 500)' : '';
    status.text(`${pickerState.catSelected}: ${members.length} page${members.length === 1 ? '' : 's'}${truncNote}`);
    selectAllBtn.toggle(members.length > 0);

    if (members.length === 0) {
        list.append($('<div class="vectfox-wl-empty">').text('No article pages in this category.'));
        return;
    }
    for (const page of members) {
        list.append(buildSelectablePageRow(lib.id, page));
    }
}

// ============================================================================
// SELECTED PANE & FOOTER (BACKED BY BASKET)
// ============================================================================

async function refreshBasketState() {
    pickerState.basketRows = await wikiLibrary.getBasket();
    pickerState.basketKeys = new Set(pickerState.basketRows.map(r => r.pageKey));
    const metas = await wikiLibrary.getPages(pickerState.basketRows.map(r => r.pageKey), { includeBody: false });
    pickerState.basketMetas = new Map(metas.map(m => [m.key, m]));
    renderSelectedPane();
    updateFooterSummary();
}

function renderSelectedPane() {
    const rows = pickerState.basketRows;
    $('#vectfox_wl_selected_title').empty().append($('<strong>').text(`Selected (${rows.length})`));
    $('#vectfox_wl_basket_clear').toggle(rows.length > 0);

    const list = $('#vectfox_wl_selected_list').empty();
    if (rows.length === 0) {
        list.append($('<div class="vectfox-wl-empty">').text('Tick pages on the left to add them here. You can pick from multiple wikis.'));
        return;
    }

    const nameOf = new Map(pickerState.libraries.map(l => [l.id, l.name]));
    const byLib = new Map();
    for (const row of rows) {
        if (!byLib.has(row.libraryId)) byLib.set(row.libraryId, []);
        byLib.get(row.libraryId).push(row);
    }

    for (const [libraryId, group] of byLib) {
        const details = $('<details class="vectfox-wl-basket-group" open>');
        const summary = $('<summary>');
        summary.append($('<span class="vectfox-wl-basket-group-name">').text(nameOf.get(libraryId) ?? libraryId));
        summary.append($('<span class="vectfox-wl-basket-group-count">').text(` (${group.length})`));
        summary.append($('<button type="button" class="vectfox-btn-icon" title="Remove all pages from this wiki">')
            .html('<i class="fa-solid fa-xmark"></i>')
            .on('click', async (e) => {
                e.preventDefault();
                await wikiLibrary.removeFromBasket(group.map(r => r.pageKey));
            }));
        details.append(summary);

        for (const entry of group) {
            const meta = pickerState.basketMetas.get(entry.pageKey);
            const row = $('<div class="vectfox-wl-row vectfox-wl-selected-row">');
            row.append(buildStatusDot(meta));
            row.append($('<span class="vectfox-wl-title">').text(entry.title));
            row.append($('<button type="button" class="vectfox-btn-icon" title="Remove">')
                .html('<i class="fa-solid fa-xmark"></i>')
                .on('click', () => wikiLibrary.removeFromBasket([entry.pageKey])));
            details.append(row);
        }
        list.append(details);
    }
}

function updateFooterSummary() {
    const rows = pickerState.basketRows;
    const count = rows.length;
    let cached = 0;
    let toFetch = 0;
    let legacy = 0;

    for (const row of rows) {
        const meta = pickerState.basketMetas.get(row.pageKey);
        if (meta?.contentFetched) {
            cached++;
            if ((meta.converterVersion ?? 1) === 1) legacy++;
        } else if (meta?.fetchStatus !== 'missing') {
            toFetch++;
        }
    }

    const summary = $('#vectfox_wl_footer_summary');
    if (count === 0) {
        summary.text('No pages selected yet.');
    } else {
        const parts = [`${count} selected`];
        if (cached > 0) parts.push(`${cached} cached`);
        if (toFetch > 0) parts.push(`${toFetch} will download`);
        if (legacy > 0) parts.push(`${legacy} older format`);
        summary.text(parts.join(' · '));
    }

    const btn = $('#vectfox_wl_continue');
    const busy = wikiLibrary.isBusy();
    btn.prop('disabled', count === 0 || busy);
    btn.empty()
        .append(document.createTextNode(
            toFetch > 0
                ? `Download ${toFetch} & Continue (${count}) `
                : `Continue with ${count} page${count === 1 ? '' : 's'} `,
        ))
        .append($('<i class="fa-solid fa-arrow-right"></i>'));
}

async function handleContinue() {
    if (wikiLibrary.isBusy()) {
        toastr.warning('A wiki download is already running — wait or click Stop & Keep.', 'VectFox');
        return;
    }

    let basket = await wikiLibrary.materializeBasket();
    if (basket.pageCount === 0 && basket.unfetchedKeys.length === 0) {
        toastr.info('Select at least one page first.', 'VectFox');
        return;
    }

    if (basket.unfetchedKeys.length > 0) {
        try {
            const res = await wikiLibrary.fetchContentForKeys(basket.unfetchedKeys);
            if (res.stopped) {
                toastr.info(`Stopped — kept ${res.fetched} newly downloaded page(s).`, 'VectFox');
            }
        } catch (err) {
            if (err instanceof WikiScrapeError && err.code === 'aborted') {
                toastr.info('Download cancelled — pages already fetched were kept.', 'VectFox');
            } else {
                toastr.error(`Download failed: ${err?.message || err}`, 'VectFox');
                return;
            }
        }
        basket = await wikiLibrary.materializeBasket();
        await refreshBasketState();
    }

    if (basket.pageCount === 0) {
        toastr.warning('None of the selected pages had usable text to vectorize.', 'VectFox');
        return;
    }

    if (basket.skippedMissingCount > 0) {
        toastr.info(`Skipped ${basket.skippedMissingCount} missing page(s).`, 'VectFox');
    }

    const { onUse } = pickerState;
    if (onUse) {
        closeWikiLibrary();
        await onUse();
    }
}

// ============================================================================
// CACHE TAB
// ============================================================================

async function renderCacheTab() {
    const usage = await wikiLibrary.estimateUsage();
    const libraries = await wikiLibrary.listLibraries();

    const list = $('#vectfox_wl_cache_list').empty();
    if (libraries.length === 0) {
        list.append($('<div class="vectfox-wl-empty">').text('No wikis cached yet.'));
    }

    for (const library of libraries) {
        const card = $('<div class="vectfox-wl-storage-card">');
        const head = $('<div class="vectfox-wl-storage-head">');
        head.append($('<span class="vectfox-wl-storage-name">').text(library.name));
        head.append($('<span class="vectfox-wl-badge">').text(library.wikiType));
        if ((library.legacyCount ?? 0) > 0) {
            head.append($('<span class="vectfox-wl-badge vectfox-wl-badge-warn">').text(`${library.legacyCount} older format`));
        }
        card.append(head);

        const stats = $('<div class="vectfox-wl-storage-stats">');
        stats.append($('<span>').text(`${(library.fetchedCount ?? 0).toLocaleString()} cached pages`));
        if ((library.titleCount ?? 0) > 0) {
            stats.append($('<span>').text(`${library.titleCount.toLocaleString()} titles indexed`));
        }
        stats.append($('<span>').text(`~${formatBytes(library.bytesApprox ?? 0)} text`));
        card.append(stats);

        if (library.lastError) {
            card.append($('<div class="vectfox-wl-storage-error">').text(`Last error: ${library.lastError}`));
        }

        const actions = $('<div class="vectfox-wl-storage-actions">');
        if ((library.legacyCount ?? 0) > 0) {
            actions.append($('<button type="button" class="vectfox-btn-sm">')
                .html(`<i class="fa-solid fa-arrows-rotate"></i> Refresh ${library.legacyCount} older page${library.legacyCount === 1 ? '' : 's'}`)
                .on('click', () => runGuarded(
                    () => wikiLibrary.refreshLegacyPages(library.id),
                    (r) => r.stopped
                        ? `Stopped — refreshed ${r.fetched} page(s)`
                        : `Refreshed ${r.fetched} page(s) with improved parser`,
                )));
        }

        actions.append($('<button type="button" class="vectfox-btn-sm vectfox-btn-danger-outline">')
            .html('<i class="fa-solid fa-trash"></i> Delete cache')
            .on('click', async () => {
                const confirmed = await confirmDialog(
                    `Delete "${library.name}" from the local wiki cache?\n\n${(library.fetchedCount ?? 0).toLocaleString()} cached page(s) and their selection entries will be removed. Collections you already vectorized are NOT affected.`,
                    { okButton: 'Delete cache', cancelButton: 'Cancel' },
                );
                if (confirmed) {
                    await wikiLibrary.removeLibrary(library.id);
                    toastr.success(`Deleted "${library.name}"`, 'VectFox');
                    await refreshLibraries();
                    await refreshBasketState();
                    await renderCacheTab();
                }
            }));

        card.append(actions);
        list.append(card);
    }

    const footer = $('#vectfox_wl_storage_footer').empty();
    if (usage.usage != null && usage.quota != null && usage.quota > 0) {
        const percent = Math.min(100, (usage.usage / usage.quota) * 100);
        footer.append($('<div class="vectfox-wl-usage-text">').text(
            `Browser storage: ${formatBytes(usage.usage)} of ${formatBytes(usage.quota)} used (${percent.toFixed(1)}%)`));
        footer.append($('<div class="vectfox-wl-usage-bar">')
            .append($('<div class="vectfox-wl-usage-fill">').css('width', `${percent}%`)));
    }
}

// ============================================================================
// ADVANCED TAB (OPTIONAL FAST TITLE-ONLY LOCAL INDEX FOR /REGEX/)
// ============================================================================

async function renderAdvancedTab() {
    const container = $('#vectfox_wl_advanced_content').empty();
    const lib = getActiveLibrary();

    if (!lib) {
        container.append($('<div class="vectfox-wl-empty">').text('Connect a wiki URL above first.'));
        return;
    }

    const estimate = await wikiLibrary.estimateTitleIndex(lib.id);
    const resumable = wikiLibrary.isResumable(lib);

    const card = $('<div class="vectfox-wl-storage-card">');
    card.append($('<div class="vectfox-wl-storage-name">').text(`Local Title Index — ${lib.name}`));
    card.append($('<p class="vectfox-wl-advanced-desc">').text(
        lib.wikiType === 'e621'
            ? 'Optional: walk the full e621 tag wiki corpus locally so you can filter all tags with /regex/ patterns. Live search on the Search tab works immediately without this.'
            : 'Optional: download the full list of page titles from this wiki (titles only, no page text) so you can search with /regex/ patterns in the Search tab. Normal live search and category browsing work without this.',
    ));

    const statusLine = $('<div class="vectfox-wl-storage-stats">');
    if (lib.enumComplete) {
        statusLine.append($('<span>').text(`Status: Complete (${(lib.titleCount ?? 0).toLocaleString()} titles indexed)`));
    } else if (resumable) {
        statusLine.append($('<span>').text(`Status: Paused (${(lib.titleCount ?? 0).toLocaleString()} titles saved — checkpoint ready)`));
    } else {
        statusLine.append($('<span>').text('Status: Not indexed locally'));
    }
    if (lib.articleCount > 0) {
        statusLine.append($('<span>').text(`Wiki articles: ~${lib.articleCount.toLocaleString()}`));
    }
    if (estimate.requests > 0) {
        const secs = Math.max(1, Math.round(estimate.estMs / 1000));
        const durLabel = secs >= 90 ? `~${Math.round(secs / 60)} min` : `~${secs}s`;
        statusLine.append($('<span>').text(`Est. ${estimate.requests.toLocaleString()} req (${durLabel})`));
    }
    card.append(statusLine);

    const actions = $('<div class="vectfox-wl-storage-actions">');
    if (!lib.enumComplete) {
        const label = resumable
            ? 'Resume title indexing'
            : (lib.articleCount > 0
                ? `Index all ~${lib.articleCount.toLocaleString()} titles locally`
                : 'Index all titles locally');
        actions.append($('<button type="button" class="vectfox-btn-secondary vectfox-btn-sm">')
            .append($('<i class="fa-solid fa-list"></i>'))
            .append(document.createTextNode(` ${label}`))
            .on('click', async () => {
                if (lib.wikiType === 'e621' && !resumable && estimate.requests > 0) {
                    const minutes = Math.max(1, Math.round(estimate.estMs / 60000));
                    const ok = await confirmDialog(
                        `Indexing the full e621 wiki downloads its entire tag corpus (~${estimate.requests} requests over ~${minutes} minutes at 1 req/sec).\n\nProgress is saved continuously — you can click Stop & Keep at any time and resume later.\n\nStart full e621 index?`,
                        { okButton: 'Start index', cancelButton: 'Cancel' },
                    );
                    if (!ok) return;
                }
                await runGuarded(
                    () => wikiLibrary.startTitleIndex(lib.id),
                    (r) => r.stopped
                        ? 'Stopped — indexed titles kept for resume'
                        : `Indexed ${(r.count ?? 0).toLocaleString()} title(s) — /regex/ search is now ready`,
                );
            }));
    }
    card.append(actions);
    container.append(card);

    const tip = $('<div class="vectfox-wl-advanced-tip">');
    tip.append($('<i class="fa-solid fa-circle-info"></i>'));
    tip.append($('<span>').text(
        `Endpoint: ${lib.apiUrl}. If a custom MediaWiki site uses an unusual path, paste its full api.php URL in the "+ Add Wiki" bar above.`,
    ));
    container.append(tip);
}

// ============================================================================
// GUARDED TASK RUNNER
// ============================================================================

async function runGuarded(fn, successMessage) {
    if (wikiLibrary.isBusy()) {
        toastr.warning('Another wiki task is already running — stop it first.', 'VectFox');
        return;
    }
    try {
        const result = await fn();
        const msg = typeof successMessage === 'function' ? successMessage(result) : successMessage;
        if (msg) toastr.success(msg, 'VectFox');
    } catch (err) {
        if (err instanceof WikiScrapeError && err.code === 'aborted') {
            toastr.info('Cancelled — saved progress was kept.', 'VectFox');
        } else {
            toastr.error(err?.message || String(err), 'VectFox');
        }
    } finally {
        await refreshLibraries();
        await refreshBasketState();
        await renderActiveTab();
    }
}
