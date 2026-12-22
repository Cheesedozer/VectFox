/**
 * ============================================================================
 * VECTFOX DATABASE BROWSER
 * ============================================================================
 * Main entry point for browsing, searching, and managing vector collections.
 * Split into focused modules:
 *   - ui/database-browser.js      (modal shell, state, Collections list & cards, Select bar)
 *   - ui/db-search.js             (unified Exact Text + Semantic AI search, cache, highlighting)
 *   - ui/db-collection-settings.js(Settings & Locks modal, Status Check, triggers/conditions)
 *   - ui/db-transfer.js           (Import/Export JSON & PNG, Rename, Model Switcher, Re-embed)
 *   - ui/size-inspector.js        (Entry Size Check modal)
 * ============================================================================
 */

import {
  loadAllCollections,
  setCollectionEnabled,
  deleteCollection,
  sanitizeHandleId,
  getCollectionListing,
  checkPluginAvailable,
} from "../core/collection-loader.js";
import { COLLECTION_PREFIXES } from "../core/collection-ids.js";
import { log } from "../core/log.js";
import { confirmDialog, promptDialog } from "./popup-dialogs.js";
import { getRequestHeaders, getCurrentChatId } from "../../../../../script.js";
import {
  cleanupOrphanedMeta,
  getCollectionActivationSummary,
  getCollectionLockCount,
  getCollectionCharacterLockCount,
  isCollectionLockedToChat,
  isCollectionLockedToCharacter,
  setCollectionLock,
  removeCollectionLock,
  setCollectionCharacterLock,
  removeCollectionCharacterLock,
  getCharacterLockKey,
  getCharacterLockDisplayName,
} from "../core/collection-metadata.js";
import { getContext } from "../../../../extensions.js";
import StringUtils from "../utils/string-utils.js";
import { openVisualizer } from "./chunk-visualizer.js";
import { exportCollection, downloadExport } from "../core/collection-export.js";
import { createSearchController } from "./db-search.js";
import {
  openCollectionSettings,
  closeCollectionSettings,
  isCollectionSettingsOpen,
  getCollectionCardStatus,
} from "./db-collection-settings.js";
import {
  handleImportFile,
  exportCollectionAsJson,
  startPngExport,
  performPngExport,
  openRenameDialog,
  closeRenameDialog,
  openModelSwitcher,
  closeModelSwitcher,
  revectorizeCollectionWithConfirm,
  clearReformatOriginalsWithConfirm,
} from "./db-transfer.js";
import {
  openSizeInspectorModal,
  closeSizeInspectorModal,
  isSizeInspectorOpen,
} from "./size-inspector.js";

// ============================================================================
// BROWSER STATE
// ============================================================================

const COLLECTIONS_PAGE_SIZE = 100;

let browserState = {
  isOpen: false,
  pluginAvailable: null,
  settings: null,
  allCollections: [],
  collections: [],
  viewMode: "collections", // 'collections' | 'search'
  filters: {
    status: "all", // 'all' | 'active' | 'paused'
    collectionType: "all", // 'all' | 'chat' | 'lorebook' | 'document' | 'character'
    sortBy: "active", // 'active' | 'name' | 'entries'
    searchQuery: "",
    showAllPersonas: false,
  },
  displayLimit: COLLECTIONS_PAGE_SIZE,
  // Cached lookups refreshed once per listing change (not per keystroke)
  isActiveById: new Map(),
  ownershipById: new Map(),
  // In-place bulk selection state
  selectMode: false,
  bulkSelected: new Set(),
  // Search state
  searchMode: "exact", // 'exact' | 'semantic'
  searchScope: "enabled",
  searchGroupMode: "relevance", // 'relevance' | 'collection'
  searchOptionsOpen: false,
  lastSearchQuery: "",
  searchResults: null,
  isSearching: false,
  exactSearchCache: new Map(), // registryKey -> items[] (persists across reopens until mutated/refreshed)
  availableResultTags: [],
  activeResultTags: [],
  // PNG export state
  pendingPngExport: null,
};

let _searchController = null;
let _searchDebounceTimer = null;

function _getSearchController() {
  if (!_searchController) {
    _searchController = createSearchController({
      getState: () => browserState,
      findCollectionByKey,
      openChunkVisualizer,
      onEnterSearchView: () => _setViewMode("search"),
      onExitSearchView: () => _setViewMode("collections"),
    });
  }
  return _searchController;
}

// ============================================================================
// PUBLIC API
// ============================================================================

export function initializeDatabaseBrowser(settings) {
  browserState.settings = settings;
  log.verbose("VECTFOX Database Browser: Initialized");
}

/**
 * Opens the Database Browser modal.
 * @param {{ typeFilter?: string, statusFilter?: string }} [options]
 */
export async function openDatabaseBrowser(options = {}) {
  if (browserState.isOpen) {
    if (options?.typeFilter) {
      browserState.filters.collectionType = options.typeFilter;
      $("#vectfox_type_filter_select").val(options.typeFilter);
      _setViewMode("collections");
      renderCollections();
    }
    return;
  }

  browserState.isOpen = true;
  // Per-open reset for privacy/freshness
  browserState.filters.showAllPersonas = false;
  browserState.selectMode = false;
  browserState.bulkSelected.clear();
  browserState.displayLimit = COLLECTIONS_PAGE_SIZE;
  browserState.searchOptionsOpen = false;
  if (options?.typeFilter) {
    browserState.filters.collectionType = options.typeFilter;
  }
  if (options?.statusFilter) {
    browserState.filters.status = options.statusFilter;
  }

  try {
    browserState.pluginAvailable = await checkPluginAvailable();

    if ($("#vectfox_database_browser_modal").length === 0) {
      createBrowserModal();
    }

    // Sync controls with state
    const isSuperadmin = browserState.settings?.superadmin === true;
    $("#vectfox_show_all_toggle")
      .prop("checked", isSuperadmin)
      .prop("disabled", isSuperadmin);
    $("#vectfox_type_filter_select").val(browserState.filters.collectionType);
    $("#vectfox_sort_select").val(browserState.filters.sortBy);
    $("#vectfox_search_options_popover").hide();
    _syncStatusPillsUI();
    _syncSelectModeUI();
    _setViewMode("collections");
    updatePluginWarningBanner();

    await refreshCollections(true);
    if (!browserState.isOpen) return; // Closed while the list was loading.

    _getSearchController().bindSearchEvents();

    $("#vectfox_database_browser_modal").fadeIn(180, () => {
      $("#vectfox_unified_search").focus();
    });
  } catch (err) {
    console.error("VECTFOX Database Browser: openDatabaseBrowser threw, resetting isOpen=false", err);
    browserState.isOpen = false;
    throw err;
  }
}

export function closeDatabaseBrowser() {
  _closeAllPopovers();
  $("#vectfox_database_browser_modal").fadeOut(180);
  browserState.isOpen = false;
  browserState.selectMode = false;
  browserState.bulkSelected.clear();
  _getSearchController().resetEventBinding();
  log.verbose("VECTFOX Database Browser: Closed");
  // Locks, names and pauses may have changed in it.
  document.dispatchEvent(new CustomEvent("vectfox:collections-updated"));
}

function updatePluginWarningBanner() {
  const $banner = $("#vectfox_plugin_warning_banner");
  if (browserState.pluginAvailable) {
    $banner.hide();
  } else {
    $banner.show();
  }
}

function _setViewMode(mode) {
  browserState.viewMode = mode === "search" ? "search" : "collections";
  const isSearch = browserState.viewMode === "search";
  $("#vectfox_view_collections").toggle(!isSearch);
  $("#vectfox_view_search").toggle(isSearch);
  if (!isSearch) {
    $("#vectfox_search_options_popover").hide();
    browserState.searchOptionsOpen = false;
  }
}

function _closeAllPopovers() {
  $("#vectfox_tools_menu").hide();
  $("#vectfox_tools_btn").attr("aria-expanded", "false");
  $("#vectfox_search_options_popover").hide();
  browserState.searchOptionsOpen = false;
  $(".vectfox-db-overflow-menu.open").removeClass("open");
}

// ============================================================================
// MODAL HTML STRUCTURE
// ============================================================================

function createBrowserModal() {
  const modalHtml = `
    <div id="vectfox_database_browser_modal" class="vectfox-modal vectfox-modal-tier-browser" role="dialog" aria-modal="true" aria-labelledby="vectfox_db_title">
      <div class="vectfox-modal-content vectfox-database-browser-content">
        <!-- Header -->
        <div class="vectfox-modal-header vectfox-db-header">
          <h3 id="vectfox_db_title"><i class="fa-solid fa-database"></i> VectFox Database</h3>
          <div class="vectfox-db-header-actions">
            <button type="button" class="vectfox-db-btn vectfox-db-btn-sm" id="vectfox_browser_refresh" title="Check for new or removed collections across local and Qdrant storage">
              <i class="fa-solid fa-arrows-rotate"></i> <span>Refresh</span>
            </button>
            <button type="button" class="vectfox-db-btn vectfox-db-btn-sm" id="vectfox_import_collection" title="Import a collection from a JSON or PNG file">
              <i class="fa-solid fa-file-import"></i> <span>Import</span>
            </button>
            <div class="vectfox-db-dropdown-wrap">
              <button type="button" class="vectfox-db-btn vectfox-db-btn-sm" id="vectfox_tools_btn" aria-haspopup="true" aria-expanded="false" title="Maintenance and diagnostic tools">
                <i class="fa-solid fa-wrench"></i> <span>Tools</span> <i class="fa-solid fa-caret-down"></i>
              </button>
              <div id="vectfox_tools_menu" class="vectfox-db-popover-menu" style="display:none;" role="menu">
                <button type="button" class="vectfox-db-menu-item" id="vectfox_tool_size_inspector" role="menuitem">
                  <i class="fa-solid fa-layer-group"></i>
                  <div>
                    <strong>Entry Size Check</strong>
                    <small>Find oversized entries that could bloat prompts</small>
                  </div>
                </button>
                <button type="button" class="vectfox-db-menu-item" id="vectfox_tool_clear_originals" role="menuitem">
                  <i class="fa-solid fa-broom"></i>
                  <div>
                    <strong>Clear Saved Source Copies</strong>
                    <small>Free storage from pre-reformat backup text</small>
                  </div>
                </button>
              </div>
            </div>
            <button type="button" class="vectfox-btn-icon" id="vectfox_browser_close" aria-label="Close Database Browser">
              <i class="fa-solid fa-xmark"></i>
            </button>
          </div>
        </div>

        <!-- Plugin Warning Banner -->
        <div id="vectfox_plugin_warning_banner" class="vectfox-warning-banner" style="display:none;">
          <i class="fa-solid fa-triangle-exclamation"></i>
          <div class="vectfox-warning-text">
            <strong>Limited Discovery Mode</strong>
            <span>Similharity plugin not detected. Only previously registered collections can be shown.
              <a href="https://github.com/Cheesedozer/VectFox/tree/Similharity-Plugin" target="_blank" rel="noopener">Install the plugin</a> for full collection discovery and entry editing.
            </span>
          </div>
          <button type="button" class="vectfox-db-btn vectfox-db-btn-sm" id="vectfox_plugin_setup_guide_btn">
            <i class="fa-solid fa-screwdriver-wrench"></i> Setup guide
          </button>
        </div>

        <!-- Unified Top Search Bar -->
        <div class="vectfox-db-searchbar-wrap">
          <div class="vectfox-db-searchbar">
            <div class="vectfox-db-search-input-box">
              <i class="fa-solid fa-magnifying-glass vectfox-db-search-icon"></i>
              <input type="text"
                     id="vectfox_unified_search"
                     class="vectfox-db-search-input"
                     placeholder="Search entries (press Enter) or filter collections…"
                     autocomplete="off"
                     aria-label="Search entries or filter collections">
              <button type="button" id="vectfox_unified_search_clear" class="vectfox-db-search-clear" style="display:none;" aria-label="Clear search">
                <i class="fa-solid fa-xmark"></i>
              </button>
            </div>
            <button type="button" id="vectfox_search_exact_btn" class="vectfox-db-btn vectfox-db-btn-primary" title="Instant free text match across titles, characters, tags, and entry text">
              <i class="fa-solid fa-magnifying-glass"></i> Search
            </button>
            <button type="button" id="vectfox_search_ai_btn" class="vectfox-db-btn vectfox-db-btn-accent" title="Find entries by meaning even if you don't remember the exact words (uses embedding AI)">
              <i class="fa-solid fa-wand-magic-sparkles"></i> AI Search
            </button>
          </div>

          <!-- Compact Search Options Popover (shown on demand from Results bar) -->
          <div id="vectfox_search_options_popover" class="vectfox-db-search-options-panel" style="display:none;">
            <div class="vectfox-db-opt-field">
              <label for="vectfox_search_scope">Search in:</label>
              <select id="vectfox_search_scope" class="vectfox-db-select vectfox-db-select-sm">
                <option value="enabled">All Enabled</option>
                <option value="all">All Collections (incl. paused)</option>
                <option value="active_chat">Active in This Chat</option>
                <option value="wikis_docs">Documents &amp; Wikis</option>
                <option value="lorebooks">Lorebooks</option>
                <option value="chats">Chats &amp; Archives</option>
              </select>
            </div>
            <div class="vectfox-db-opt-field">
              <label for="vectfox_search_topk">Max per collection:</label>
              <input type="number" id="vectfox_search_topk" class="vectfox-db-num-input" value="10" min="1" max="100">
            </div>
            <div class="vectfox-db-opt-field">
              <label for="vectfox_search_threshold" title="Leave blank for Auto (calibrated to your embedding model), or enter 0 to 1 for custom strictness">AI strictness:</label>
              <input type="text" id="vectfox_search_threshold" class="vectfox-db-num-input" value="" placeholder="Auto" title="Leave blank for Auto, or enter a number from 0 (loose) to 1 (strict)">
            </div>
          </div>
        </div>

        <!-- Main Body -->
        <div class="vectfox-browser-content">
          <!-- Collections View -->
          <div id="vectfox_view_collections" class="vectfox-db-view">
            <!-- Single Compact Filter Bar -->
            <div class="vectfox-db-filter-bar">
              <div class="vectfox-db-status-pills" role="group" aria-label="Filter by status">
                <button type="button" class="vectfox-db-pill-btn active" data-status-filter="all">All</button>
                <button type="button" class="vectfox-db-pill-btn" data-status-filter="active">
                  <i class="fa-solid fa-circle-check"></i> Active here <span id="vectfox_count_active" class="vectfox-db-pill-count">0</span>
                </button>
                <button type="button" class="vectfox-db-pill-btn" data-status-filter="paused">
                  <i class="fa-solid fa-pause"></i> Paused <span id="vectfox_count_paused" class="vectfox-db-pill-count">0</span>
                </button>
              </div>

              <div class="vectfox-db-filter-controls">
                <select id="vectfox_type_filter_select" class="vectfox-db-select vectfox-db-select-sm" aria-label="Filter by type">
                  <option value="all">All types</option>
                  <option value="chat">Chats &amp; Archives</option>
                  <option value="lorebook">Lorebooks</option>
                  <option value="document">Documents &amp; Wikis</option>
                  <option value="character">Characters</option>
                </select>

                <select id="vectfox_sort_select" class="vectfox-db-select vectfox-db-select-sm" aria-label="Sort collections">
                  <option value="active">Sort: Active first</option>
                  <option value="name">Sort: Name A–Z</option>
                  <option value="entries">Sort: Most entries</option>
                </select>

                <label id="vectfox_show_all_toggle_label" class="vectfox-db-inline-toggle"
                       title="Also show chat memories and lorebooks created by other personas. Display-only: they stay inactive in this chat.">
                  <input type="checkbox" id="vectfox_show_all_toggle">
                  <span><i class="fa-solid fa-users"></i> Other personas</span>
                </label>

                <button type="button" id="vectfox_select_mode_btn" class="vectfox-db-btn vectfox-db-btn-sm" title="Select multiple collections to enable, pause, export, or delete">
                  <i class="fa-solid fa-list-check"></i> <span>Select</span>
                </button>
              </div>
            </div>

            <!-- Collections List -->
            <div id="vectfox_collections_list" class="vectfox-collections-list">
              <div class="vectfox-db-loading"><i class="fa-solid fa-spinner fa-spin"></i> Loading collections…</div>
            </div>

            <!-- Footer (switches to contextual Bulk Action bar when Select mode is active) -->
            <div id="vectfox_browser_footer_normal" class="vectfox-browser-stats">
              <span id="vectfox_browser_stats_text">No collections</span>
              <span class="vectfox-db-footer-tip">Tip: Press <kbd>Enter</kbd> in the search bar to search inside entries</span>
            </div>

            <div id="vectfox_browser_footer_bulk" class="vectfox-db-bulk-bar" style="display:none;">
              <div class="vectfox-db-bulk-left">
                <label class="vectfox-db-inline-toggle">
                  <input type="checkbox" id="vectfox_bulk_select_all">
                  <span>All visible</span>
                </label>
                <span id="vectfox_bulk_count" class="vectfox-db-bulk-count">0 selected</span>
              </div>
              <div class="vectfox-db-bulk-buttons">
                <button type="button" id="vectfox_bulk_enable" class="vectfox-db-btn vectfox-db-btn-sm" disabled>
                  <i class="fa-solid fa-play"></i> Enable
                </button>
                <button type="button" id="vectfox_bulk_disable" class="vectfox-db-btn vectfox-db-btn-sm" disabled>
                  <i class="fa-solid fa-pause"></i> Pause
                </button>
                <button type="button" id="vectfox_bulk_export" class="vectfox-db-btn vectfox-db-btn-sm" disabled>
                  <i class="fa-solid fa-download"></i> Export
                </button>
                <button type="button" id="vectfox_bulk_delete" class="vectfox-db-btn vectfox-db-btn-sm vectfox-db-btn-danger" disabled>
                  <i class="fa-solid fa-trash"></i> Delete
                </button>
                <button type="button" id="vectfox_bulk_done" class="vectfox-db-btn vectfox-db-btn-sm">
                  Done
                </button>
              </div>
            </div>
          </div>

          <!-- Inline Search Results View -->
          <div id="vectfox_view_search" class="vectfox-db-view" style="display:none;">
            <div id="vectfox_search_results" class="vectfox-db-search-results"></div>
          </div>
        </div>

        <!-- Hidden file inputs for import & PNG custom image -->
        <input type="file" id="vectfox_import_file" accept=".json,.vectfox.json,.png,image/png" style="display:none;">
        <input type="file" id="vectfox_png_image_picker" accept="image/*" style="display:none;">
      </div>
    </div>
  `;

  $("body").append(modalHtml);
  bindBrowserEvents();
}

// ============================================================================
// EVENT BINDING (delegated, zero duplicate bindings)
// ============================================================================

function bindBrowserEvents() {
  // Header: Refresh (merged safe scan — replaces both Refresh Scan and Resync)
  $("#vectfox_browser_refresh").on("click", async function (e) {
    e.stopPropagation();
    e.preventDefault();
    const $btn = $(this);
    $btn.prop("disabled", true).html('<i class="fa-solid fa-spinner fa-spin"></i> <span>Refreshing…</span>');
    try {
      _getSearchController().invalidateCache(null);
      await refreshCollections(true);
      toastr.success("Collection list refreshed", "VectFox");
    } catch (err) {
      toastr.error(`Refresh failed: ${err.message}`, "VectFox");
    } finally {
      $btn.prop("disabled", false).html('<i class="fa-solid fa-arrows-rotate"></i> <span>Refresh</span>');
    }
  });

  // Header: Import
  $("#vectfox_import_collection").on("click", (e) => {
    e.stopPropagation();
    $("#vectfox_import_file").click();
  });

  $("#vectfox_import_file").on("change", async function (e) {
    const file = e.target.files?.[0];
    $(this).val("");
    if (!file) return;
    await handleImportFile(file, {
      getState: () => browserState,
      refreshCollections,
    });
  });

  $("#vectfox_png_image_picker").on("change", async function (e) {
    const file = e.target.files?.[0];
    $(this).val("");
    if (!file) {
      browserState.pendingPngExport = null;
      return;
    }
    await performPngExport(file, { getState: () => browserState });
  });

  // Header: Tools menu
  $("#vectfox_tools_btn").on("click", function (e) {
    e.stopPropagation();
    const $menu = $("#vectfox_tools_menu");
    const willOpen = !$menu.is(":visible");
    _closeAllPopovers();
    $menu.toggle(willOpen);
    $(this).attr("aria-expanded", String(willOpen));
  });

  $("#vectfox_tool_size_inspector").on("click", function (e) {
    e.stopPropagation();
    _closeAllPopovers();
    openSizeInspectorModal({
      collections: browserState.collections,
      openerEl: document.getElementById("vectfox_tools_btn"),
      onJumpToEntry: async (registryKey, hash) => {
        const col = findCollectionByKey(registryKey);
        if (!col) {
          toastr.warning("Collection not found", "VectFox");
          return;
        }
        await openChunkVisualizer(col, { targetHash: hash });
      },
    });
  });

  $("#vectfox_tool_clear_originals").on("click", async function (e) {
    e.stopPropagation();
    _closeAllPopovers();
    await clearReformatOriginalsWithConfirm();
  });

  // Header: Close
  $("#vectfox_browser_close").on("click", (e) => {
    e.stopPropagation();
    e.preventDefault();
    closeDatabaseBrowser();
  });

  // Prevent ST drawer auto-close on mousedown/touchstart
  $("#vectfox_database_browser_modal").on("mousedown touchstart", (e) => e.stopPropagation());

  // Backdrop click closes modal
  $("#vectfox_database_browser_modal").on("click", function (e) {
    if (e.target === this) {
      e.preventDefault();
      closeDatabaseBrowser();
    } else if (
      !$(e.target).closest(".vectfox-db-dropdown-wrap, .vectfox-db-overflow-wrap, #vectfox_search_options_popover, #vectfox_search_options_toggle").length
    ) {
      _closeAllPopovers();
    }
  });

  // Plugin setup guide button
  $("#vectfox_plugin_setup_guide_btn").on("click", async (e) => {
    e.stopPropagation();
    const { showPluginSetupGuide } = await import("./plugin-setup-guide.js");
    await showPluginSetupGuide();
    if (await checkPluginAvailable()) {
      browserState.pluginAvailable = true;
      $("#vectfox_plugin_warning_banner").hide();
      await refreshCollections(true);
    }
  });

  // Unified Search input (debounced collection filter on type; Enter searches entries)
  $("#vectfox_unified_search").on("input", function () {
    const val = String($(this).val() || "");
    $("#vectfox_unified_search_clear").toggle(val.length > 0);
    browserState.filters.searchQuery = val.trim().toLowerCase();
    browserState.displayLimit = COLLECTIONS_PAGE_SIZE;

    if (browserState.viewMode === "collections") {
      clearTimeout(_searchDebounceTimer);
      _searchDebounceTimer = setTimeout(() => renderCollections(), 150);
    }
  });

  $("#vectfox_unified_search").on("keydown", function (e) {
    if (e.key === "Enter") {
      e.preventDefault();
      _getSearchController().performSearch("exact");
    }
  });

  $("#vectfox_unified_search_clear").on("click", (e) => {
    e.stopPropagation();
    $("#vectfox_unified_search").val("").focus();
    $("#vectfox_unified_search_clear").hide();
    browserState.filters.searchQuery = "";
    if (browserState.viewMode === "search") {
      _setViewMode("collections");
    }
    renderCollections();
  });

  // Filter bar: Status pills
  $("#vectfox_database_browser_modal .vectfox-db-pill-btn").on("click", function (e) {
    e.stopPropagation();
    browserState.filters.status = $(this).attr("data-status-filter") || "all";
    browserState.displayLimit = COLLECTIONS_PAGE_SIZE;
    _syncStatusPillsUI();
    renderCollections();
  });

  // Filter bar: Type & Sort dropdowns
  $("#vectfox_type_filter_select").on("change", function () {
    browserState.filters.collectionType = String($(this).val() || "all");
    browserState.displayLimit = COLLECTIONS_PAGE_SIZE;
    renderCollections();
  });

  $("#vectfox_sort_select").on("change", function () {
    browserState.filters.sortBy = String($(this).val() || "active");
    renderCollections();
  });

  // Filter bar: Other personas toggle
  if (browserState.settings?.superadmin === true) {
    $("#vectfox_show_all_toggle").prop("checked", true).prop("disabled", true);
    $("#vectfox_show_all_toggle_label")
      .attr("title", "superadmin is enabled in settings.json — every collection is always shown.")
      .css("opacity", "0.6");
  }

  $("#vectfox_show_all_toggle").on("change", function () {
    browserState.filters.showAllPersonas = $(this).prop("checked");
    _applyPersonaVisibility();
    _rebuildCachedLookups();
    renderCollections();
  });

  // Filter bar: Select mode toggle
  $("#vectfox_select_mode_btn").on("click", (e) => {
    e.stopPropagation();
    browserState.selectMode = !browserState.selectMode;
    if (!browserState.selectMode) browserState.bulkSelected.clear();
    _syncSelectModeUI();
    renderCollections();
  });

  $("#vectfox_bulk_done").on("click", (e) => {
    e.stopPropagation();
    browserState.selectMode = false;
    browserState.bulkSelected.clear();
    _syncSelectModeUI();
    renderCollections();
  });

  // Bulk bar controls
  $("#vectfox_bulk_select_all").on("change", function () {
    const checked = $(this).is(":checked");
    const visible = _getFilteredCollections();
    browserState.bulkSelected.clear();
    if (checked) {
      for (const c of visible) browserState.bulkSelected.add(c.registryKey || c.id);
    }
    _updateBulkBarCounts();
    renderCollections();
  });

  $("#vectfox_bulk_enable").on("click", () => _runBulkSetEnabled(true));
  $("#vectfox_bulk_disable").on("click", () => _runBulkSetEnabled(false));
  $("#vectfox_bulk_export").on("click", () => _runBulkExport());
  $("#vectfox_bulk_delete").on("click", () => _runBulkDelete());

  // Single delegated handler for ALL collection card interactions
  $("#vectfox_collections_list").on("click", _handleCollectionsListClick);
  $("#vectfox_collections_list").on("change", ".vectfox-db-card-checkbox", function (e) {
    e.stopPropagation();
    const key = $(this).attr("data-collection-key");
    if ($(this).is(":checked")) {
      browserState.bulkSelected.add(key);
    } else {
      browserState.bulkSelected.delete(key);
    }
    $(this).closest(".vectfox-db-card").toggleClass("selected", $(this).is(":checked"));
    _updateBulkBarCounts();
  });

  // Topmost-modal Escape & keyboard navigation dispatcher (fixes DB-04 & DB-15)
  $(document)
    .off("keydown.vectfox_browser")
    .on("keydown.vectfox_browser", function (e) {
      if (!browserState.isOpen) return;

      // Result list Up/Down/Enter keyboard nav
      if (["ArrowDown", "ArrowUp", "Enter"].includes(e.key)) {
        if (_getSearchController().handleResultKeydown(e)) return;
      }

      if (e.key !== "Escape") return;

      // Never intercept Escape while a SillyTavern popup is open above us
      if ($(".popup:visible").length > 0) return;

      // Close strictly the topmost visible child modal first
      if ($("#vectfox_rename_modal").is(":visible")) {
        e.preventDefault();
        closeRenameDialog();
        return;
      }
      if ($("#vectfox_model_switcher_modal").is(":visible")) {
        e.preventDefault();
        closeModelSwitcher();
        return;
      }
      if (isSizeInspectorOpen()) {
        e.preventDefault();
        closeSizeInspectorModal();
        return;
      }
      if ($("#VectFox_visualizer_modal").is(":visible")) {
        // Chunk Visualizer handles its own Escape (with unsaved-changes check)
        return;
      }
      if (isCollectionSettingsOpen()) {
        e.preventDefault();
        closeCollectionSettings(false);
        return;
      }

      // Close open popovers before closing the browser
      const hadPopover =
        $("#vectfox_tools_menu").is(":visible") ||
        $("#vectfox_search_options_popover").is(":visible") ||
        $(".vectfox-db-overflow-menu.open").length > 0;
      if (hadPopover) {
        e.preventDefault();
        _closeAllPopovers();
        return;
      }

      // In Search results view, Escape returns to Collections first
      if (browserState.viewMode === "search") {
        e.preventDefault();
        _setViewMode("collections");
        return;
      }

      e.preventDefault();
      closeDatabaseBrowser();
    });
}

// ============================================================================
// PERSONA VISIBILITY & CACHED LOOKUPS
// ============================================================================

const _PERSONA_SCOPED_PREFIXES = [
  COLLECTION_PREFIXES.VECTFOX_EVENTBASE,
  COLLECTION_PREFIXES.VECTFOX_ARCHIVE_EVENT,
  COLLECTION_PREFIXES.VECTFOX_LOREBOOK,
];

const _HANDLE_BEARING_PREFIXES = [
  ..._PERSONA_SCOPED_PREFIXES,
  COLLECTION_PREFIXES.VECTFOX_CHARACTER,
  COLLECTION_PREFIXES.VECTFOX_DOCUMENT,
];

const _KNOWN_BACKEND_TAGS = ["standard", "vectra", "qdrant"];

function _extractHandleFromCollectionId(collectionId) {
  if (!collectionId) return null;
  const idLower = String(collectionId).toLowerCase();
  for (const prefix of _HANDLE_BEARING_PREFIXES) {
    const p = prefix.toLowerCase();
    if (!idLower.startsWith(p)) continue;
    const segments = idLower.slice(p.length).split("_");
    if (segments.length === 0) return null;
    const handleIdx = _KNOWN_BACKEND_TAGS.includes(segments[0]) ? 1 : 0;
    return segments[handleIdx] || null;
  }
  return null;
}

function _filterCollectionsByCurrentPersona(collections) {
  if (browserState.settings?.superadmin === true) {
    return collections;
  }

  const ownLookup = new Map();
  for (const entry of getCollectionListing(browserState.settings)) {
    ownLookup.set(entry.registryKey, entry.isOwn);
    ownLookup.set(entry.collectionId, entry.isOwn);
  }

  return collections.filter((c) => {
    const idLower = String(c.id || "").toLowerCase();
    const isPersonaScoped = _PERSONA_SCOPED_PREFIXES.some((prefix) =>
      idLower.startsWith(prefix.toLowerCase()),
    );
    if (!isPersonaScoped) return true;
    const key = c.registryKey || `${c.backend}:${c.id}`;
    return ownLookup.get(key) === true || ownLookup.get(c.id) === true;
  });
}

function _rebuildCachedLookups() {
  const isActiveById = new Map();
  const ownershipById = new Map();
  for (const entry of getCollectionListing(browserState.settings)) {
    isActiveById.set(entry.collectionId, entry.isActive);
    isActiveById.set(entry.registryKey, entry.isActive);
    const ownership = {
      isOwn: entry.isOwn,
      handle:
        entry.meta?.creatorHandle || _extractHandleFromCollectionId(entry.collectionId) || "",
    };
    ownershipById.set(entry.collectionId, ownership);
    ownershipById.set(entry.registryKey, ownership);
  }
  browserState.isActiveById = isActiveById;
  browserState.ownershipById = ownershipById;
}

function _applyPersonaVisibility() {
  const all = browserState.allCollections || [];
  browserState.collections =
    browserState.filters.showAllPersonas || browserState.settings?.superadmin === true
      ? [...all]
      : _filterCollectionsByCurrentPersona(all);
  _getSearchController().populateScopeDropdown();
}

function _foreignOwnershipWarning(collectionKey) {
  const ownership = browserState.ownershipById?.get(collectionKey);
  if (!ownership || ownership.isOwn) return "";
  return `This collection was created by persona "${ownership.handle || "unknown"}", not you.`;
}

function findCollectionByKey(key) {
  return (
    browserState.collections.find((c) => (c.registryKey || c.id) === key) ||
    browserState.allCollections.find((c) => (c.registryKey || c.id) === key) ||
    null
  );
}

// ============================================================================
// DATA REFRESH & FILTERING / SORTING
// ============================================================================

async function refreshCollections(withScan = false) {
  try {
    if (withScan) _getSearchController().invalidateCache(null);
    const allCollections = await loadAllCollections(browserState.settings, withScan);
    browserState.allCollections = allCollections;
    _applyPersonaVisibility();

    const actualIds = allCollections.map((c) => c.registryKey || c.id);
    const cleanupResult = cleanupOrphanedMeta(actualIds);
    if (cleanupResult.removed > 0) {
      log.verbose(`VectFox: Cleaned up ${cleanupResult.removed} orphaned metadata entries`);
    }

    renderCollections();
  } catch (error) {
    console.error("VectFox: Failed to load collections", error);
    $("#vectfox_collections_list").html(`
      <div class="vectfox-db-error">
        <i class="fa-solid fa-circle-exclamation"></i>
        <div>
          <strong>Could not load collections</strong>
          <p>${StringUtils.escapeHtml(error.message || "Check your connection or Similharity plugin status.")}</p>
          <button type="button" class="vectfox-db-btn" data-card-action="retry-load">
            <i class="fa-solid fa-rotate-right"></i> Retry
          </button>
        </div>
      </div>
    `);
  }
}

function _isCollectionActiveHere(c) {
  const key = c.registryKey || c.id;
  return browserState.isActiveById.get(key) === true || browserState.isActiveById.get(c.id) === true;
}

function _getFilteredCollections() {
  const { status, collectionType, searchQuery, sortBy } = browserState.filters;
  const typeMap = {
    chat: ["chat", "archive_event", "event"],
    lorebook: ["lorebook"],
    character: ["character", "persona"],
    document: ["document", "file", "doc", "paste", "select", "current", "url", "wiki", "youtube"],
  };

  let list = browserState.collections.filter((c) => {
    if (status === "active") {
      if (!c.enabled || !_isCollectionActiveHere(c)) return false;
    } else if (status === "paused") {
      if (c.enabled) return false;
    }

    if (collectionType !== "all") {
      const allowed = typeMap[collectionType];
      if (allowed && !allowed.includes(c.type)) return false;
    }

    if (searchQuery) {
      const nameHit = String(c.name || "").toLowerCase().includes(searchQuery);
      const idHit = String(c.id || "").toLowerCase().includes(searchQuery);
      if (!nameHit && !idHit) return false;
    }

    return true;
  });

  // Sort
  list.sort((a, b) => {
    if (sortBy === "name") {
      return String(a.name || a.id).localeCompare(String(b.name || b.id));
    }
    if (sortBy === "entries") {
      return (b.chunkCount || 0) - (a.chunkCount || 0) || String(a.name).localeCompare(String(b.name));
    }
    // Default: Active here (enabled) first, then Enabled, then Paused; alphabetical within each tier
    const tier = (c) => (!c.enabled ? 2 : _isCollectionActiveHere(c) ? 0 : 1);
    const diff = tier(a) - tier(b);
    if (diff !== 0) return diff;
    return String(a.name || a.id).localeCompare(String(b.name || b.id));
  });

  return list;
}

// ============================================================================
// RENDERING COLLECTIONS & CARDS
// ============================================================================

export function renderCollections() {
  const $container = $("#vectfox_collections_list");
  if (!$container.length) return;

  // Refresh lock & ownership lookups once per render (not per card)
  _rebuildCachedLookups();

  // Update status pill counts across all visible persona collections
  let activeCount = 0;
  let pausedCount = 0;
  for (const c of browserState.collections) {
    if (!c.enabled) pausedCount++;
    else if (_isCollectionActiveHere(c)) activeCount++;
  }
  $("#vectfox_count_active").text(activeCount);
  $("#vectfox_count_paused").text(pausedCount);

  const filtered = _getFilteredCollections();
  const hasFilters =
    browserState.filters.status !== "all" ||
    browserState.filters.collectionType !== "all" ||
    browserState.filters.searchQuery.length > 0;

  if (filtered.length === 0) {
    if (browserState.collections.length === 0) {
      $container.html(`
        <div class="vectfox-db-empty">
          <i class="fa-solid fa-box-open vectfox-db-empty-icon"></i>
          <p>No collections yet.</p>
          <small>Vectorize a chat, lorebook, document, or wiki — or click <strong>Import</strong> in the top bar.</small>
        </div>
      `);
    } else if (browserState.filters.searchQuery) {
      $container.html(`
        <div class="vectfox-db-empty">
          <i class="fa-solid fa-magnifying-glass vectfox-db-empty-icon"></i>
          <p>No collection names match "${StringUtils.escapeHtml(browserState.filters.searchQuery)}".</p>
          <small>Want to search inside your stored entries instead?</small>
          <div class="vectfox-db-empty-actions">
            <button type="button" class="vectfox-db-btn vectfox-db-btn-primary" data-card-action="search-entries-now">
              <i class="fa-solid fa-magnifying-glass"></i> Search inside entries
            </button>
            <button type="button" class="vectfox-db-btn" data-card-action="clear-filters">
              <i class="fa-solid fa-xmark"></i> Clear filters
            </button>
          </div>
        </div>
      `);
    } else {
      $container.html(`
        <div class="vectfox-db-empty">
          <i class="fa-solid fa-filter vectfox-db-empty-icon"></i>
          <p>No collections match your current filter.</p>
          <small>${
            browserState.filters.status === "active"
              ? "None of your collections are active in this chat yet. Switch to All and click \"Use here\" on any collection."
              : "Try clearing your filters to see all collections."
          }</small>
          ${
            hasFilters
              ? `<div class="vectfox-db-empty-actions">
                   <button type="button" class="vectfox-db-btn vectfox-db-btn-primary" data-card-action="clear-filters">
                     <i class="fa-solid fa-xmark"></i> Show all collections
                   </button>
                 </div>`
              : ""
          }
        </div>
      `);
    }
    _updateFooterStats(0, 0);
    _updateBulkBarCounts();
    return;
  }

  const page = filtered.slice(0, browserState.displayLimit);
  const currentChatId = getCurrentChatId();
  const context = getContext();
  const currentCharId = getCharacterLockKey(context);
  const currentCharName = currentCharId
    ? getCharacterLockDisplayName(currentCharId, context?.characters || [])
    : "";

  const shouldGroup =
    browserState.filters.sortBy === "active" &&
    browserState.filters.status === "all" &&
    page.some((c) => c.enabled && _isCollectionActiveHere(c));

  let html = "";
  if (shouldGroup) {
    const activeGroup = page.filter((c) => c.enabled && _isCollectionActiveHere(c));
    const otherGroup = page.filter((c) => !(c.enabled && _isCollectionActiveHere(c)));

    html += `<div class="vectfox-db-section-label"><i class="fa-solid fa-circle-check"></i> Active in this chat (${activeGroup.length})</div>`;
    html += activeGroup.map((c) => _renderCollectionCard(c, currentChatId, currentCharId, currentCharName)).join("");

    if (otherGroup.length > 0) {
      html += `<div class="vectfox-db-section-label vectfox-db-section-label-muted">Other collections (${otherGroup.length})</div>`;
      html += otherGroup.map((c) => _renderCollectionCard(c, currentChatId, currentCharId, currentCharName)).join("");
    }
  } else {
    html = page.map((c) => _renderCollectionCard(c, currentChatId, currentCharId, currentCharName)).join("");
  }

  if (filtered.length > browserState.displayLimit) {
    const remaining = filtered.length - browserState.displayLimit;
    html += `
      <div class="vectfox-db-load-more-wrap">
        <button type="button" class="vectfox-db-btn" data-card-action="load-more">
          <i class="fa-solid fa-angles-down"></i> Show more (${remaining} remaining)
        </button>
      </div>
    `;
  }

  $container.html(html);

  const totalEntries = filtered.reduce((sum, c) => sum + (c.chunkCount || 0), 0);
  _updateFooterStats(filtered.length, totalEntries);
  _updateBulkBarCounts();
}

function _getTypeIconClass(type) {
  switch (type) {
    case "chat":
    case "event":
    case "archive_event":
      return "fa-comments";
    case "lorebook":
      return "fa-book-open";
    case "character":
    case "persona":
      return "fa-user";
    case "wiki":
    case "url":
    case "youtube":
      return "fa-globe";
    case "document":
    case "file":
    case "doc":
    case "paste":
    case "select":
    case "current":
      return "fa-file-lines";
    default:
      return "fa-box";
  }
}

function _renderCollectionCard(collection, currentChatId, currentCharId, currentCharName) {
  const uniqueKey = collection.registryKey || collection.id;
  const safeKey = StringUtils.escapeHtml(uniqueKey);
  const safeName = StringUtils.escapeHtml(collection.name || collection.id);

  const isActive = _isCollectionActiveHere(collection);
  const activationSummary = getCollectionActivationSummary(uniqueKey);
  const statusInfo = getCollectionCardStatus(collection, browserState.settings, {
    isActive,
    activationSummary,
  });

  const lockedChat = Boolean(currentChatId && isCollectionLockedToChat(uniqueKey, currentChatId));
  const lockedChar = Boolean(currentCharId && isCollectionLockedToCharacter(uniqueKey, currentCharId));
  const totalLocks = getCollectionLockCount(uniqueKey) + getCollectionCharacterLockCount(uniqueKey);

  // Plain-English lock summary for card subtitle
  const subtitleParts = [
    `${collection.chunkCount || 0} entr${collection.chunkCount === 1 ? "y" : "ies"}`,
  ];
  if (lockedChat && lockedChar) {
    subtitleParts.push(`Active in this chat & for ${currentCharName || "this character"}`);
  } else if (lockedChat) {
    subtitleParts.push("Locked to this chat");
  } else if (lockedChar) {
    subtitleParts.push(`Locked to ${currentCharName || "this character"}`);
  } else if (totalLocks > 0) {
    subtitleParts.push(`Locked to ${totalLocks} other chat/char`);
  } else {
    subtitleParts.push("Not locked here");
  }

  if (activationSummary.triggerCount > 0) {
    subtitleParts.push(`Triggers: ${activationSummary.triggerCount}`);
  }
  if (activationSummary.conditionsEnabled) {
    subtitleParts.push(`Rules: ${activationSummary.conditionCount}`);
  }

  // Foreign owner badge (only when another persona created it)
  let ownerPill = "";
  const ownership = browserState.ownershipById.get(uniqueKey) || browserState.ownershipById.get(collection.id);
  if (ownership && !ownership.isOwn) {
    const safeHandle = StringUtils.escapeHtml(ownership.handle || "unknown");
    ownerPill = `<span class="vectfox-db-pill vectfox-db-pill-warn" title="Created by persona '${safeHandle}'"><i class="fa-solid fa-user"></i> ${safeHandle}</span>`;
  } else if (ownership?.isOwn && (browserState.filters.showAllPersonas || browserState.settings?.superadmin === true)) {
    ownerPill = `<span class="vectfox-db-pill vectfox-db-pill-neutral"><i class="fa-solid fa-user"></i> You</span>`;
  }

  const warningPills = statusInfo.warnings
    .map(
      (w) =>
        `<span class="vectfox-db-pill vectfox-db-pill-warn" title="${StringUtils.escapeHtml(w.title)}"><i class="fa-solid fa-triangle-exclamation"></i> ${StringUtils.escapeHtml(w.label)}</span>`,
    )
    .join("");

  const statusPillClass =
    statusInfo.statusKind === "active"
      ? "vectfox-db-pill-active"
      : statusInfo.statusKind === "triggered"
        ? "vectfox-db-pill-accent"
        : statusInfo.statusKind === "paused"
          ? "vectfox-db-pill-paused"
          : "vectfox-db-pill-neutral";
  const statusIcon =
    statusInfo.statusKind === "active"
      ? "fa-circle-check"
      : statusInfo.statusKind === "triggered"
        ? "fa-bolt"
        : statusInfo.statusKind === "paused"
          ? "fa-pause"
          : "fa-circle";

  const isSelected = browserState.bulkSelected.has(uniqueKey);
  const hasMultipleModels = Array.isArray(collection.models) && collection.models.length > 1;
  const canToggleHere = Boolean(currentChatId || currentCharId);

  const quickToggleBtn =
    collection.enabled && canToggleHere
      ? isActive
        ? `<button type="button" class="vectfox-db-btn vectfox-db-btn-sm vectfox-db-btn-active-toggle" data-card-action="remove-here" data-collection-key="${safeKey}" title="Stop using this collection in the current chat">
             <i class="fa-solid fa-check"></i> Active here
           </button>`
        : `<button type="button" class="vectfox-db-btn vectfox-db-btn-sm vectfox-db-btn-use-here" data-card-action="use-here" data-collection-key="${safeKey}" title="Activate this collection in the current chat">
             <i class="fa-solid fa-plus"></i> Use here
           </button>`
      : "";

  return `
    <div class="vectfox-db-card ${isSelected ? "selected" : ""}" data-collection-key="${safeKey}" data-status="${statusInfo.statusKind}">
      <div class="vectfox-db-card-main">
        ${
          browserState.selectMode
            ? `<label class="vectfox-db-card-select" aria-label="Select ${safeName}">
                 <input type="checkbox" class="vectfox-db-card-checkbox" data-collection-key="${safeKey}" ${isSelected ? "checked" : ""}>
               </label>`
            : ""
        }
        <div class="vectfox-db-card-body">
          <div class="vectfox-db-card-header">
            <div class="vectfox-db-card-title-wrap">
              <i class="fa-solid ${_getTypeIconClass(collection.type)} vectfox-db-card-type-icon" aria-hidden="true"></i>
              <span class="vectfox-db-card-title" title="${safeName}">${safeName}</span>
            </div>
            <div class="vectfox-db-card-pills">
              ${ownerPill}
              ${warningPills}
              <span class="vectfox-db-pill ${statusPillClass}">
                <i class="fa-solid ${statusIcon}"></i> ${StringUtils.escapeHtml(statusInfo.statusLabel)}
              </span>
            </div>
          </div>

          <div class="vectfox-db-card-subtitle">
            ${subtitleParts.map((p) => `<span>${StringUtils.escapeHtml(p)}</span>`).join('<span class="vectfox-db-dot">·</span>')}
          </div>

          <div class="vectfox-db-card-actions">
            ${quickToggleBtn}
            <button type="button" class="vectfox-db-btn vectfox-db-btn-sm vectfox-db-btn-primary" data-card-action="view-entries" data-collection-key="${safeKey}">
              <i class="fa-solid fa-eye"></i> View Entries
            </button>
            <button type="button" class="vectfox-db-btn vectfox-db-btn-sm" data-card-action="settings" data-collection-key="${safeKey}">
              <i class="fa-solid fa-sliders"></i> Settings &amp; Locks
            </button>

            <div class="vectfox-db-overflow-wrap">
              <button type="button" class="vectfox-db-btn vectfox-db-btn-sm vectfox-db-btn-more" data-card-action="toggle-more" data-collection-key="${safeKey}" aria-label="More actions for ${safeName}" aria-haspopup="true">
                <i class="fa-solid fa-ellipsis"></i>
              </button>
              <div class="vectfox-db-overflow-menu" role="menu">
                <button type="button" class="vectfox-db-menu-item" data-card-action="toggle-enabled" data-collection-key="${safeKey}" role="menuitem">
                  <i class="fa-solid ${collection.enabled ? "fa-pause" : "fa-play"}"></i>
                  <span>${collection.enabled ? "Pause everywhere" : "Enable collection"}</span>
                </button>
                <button type="button" class="vectfox-db-menu-item" data-card-action="rename" data-collection-key="${safeKey}" role="menuitem">
                  <i class="fa-solid fa-pen"></i>
                  <span>Rename</span>
                </button>
                <button type="button" class="vectfox-db-menu-item" data-card-action="export-json" data-collection-key="${safeKey}" role="menuitem">
                  <i class="fa-solid fa-file-export"></i>
                  <span>Export as JSON</span>
                </button>
                <button type="button" class="vectfox-db-menu-item" data-card-action="export-png" data-collection-key="${safeKey}" role="menuitem">
                  <i class="fa-solid fa-image"></i>
                  <span>Export as PNG</span>
                </button>
                ${
                  hasMultipleModels
                    ? `<button type="button" class="vectfox-db-menu-item" data-card-action="switch-model" data-collection-key="${safeKey}" role="menuitem">
                         <i class="fa-solid fa-code-branch"></i>
                         <span>Switch Embedding Model (${collection.models.length})</span>
                       </button>`
                    : ""
                }
                ${
                  collection.backend === "qdrant"
                    ? `<button type="button" class="vectfox-db-menu-item" data-card-action="reembed" data-collection-key="${safeKey}" role="menuitem">
                         <i class="fa-solid fa-rotate"></i>
                         <span>Re-embed Entries</span>
                       </button>`
                    : ""
                }
                <div class="vectfox-db-menu-divider"></div>
                <button type="button" class="vectfox-db-menu-item vectfox-db-menu-item-danger" data-card-action="delete" data-collection-key="${safeKey}" role="menuitem">
                  <i class="fa-solid fa-trash"></i>
                  <span>Delete Collection</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

// ============================================================================
// DELEGATED CARD ACTION HANDLER
// ============================================================================

async function _handleCollectionsListClick(e) {
  const $btn = $(e.target).closest("[data-card-action]");
  if (!$btn.length) return;
  e.stopPropagation();

  const action = $btn.attr("data-card-action");
  const key = $btn.attr("data-collection-key");

  if (action === "clear-filters") {
    browserState.filters.status = "all";
    browserState.filters.collectionType = "all";
    browserState.filters.searchQuery = "";
    $("#vectfox_unified_search").val("");
    $("#vectfox_unified_search_clear").hide();
    $("#vectfox_type_filter_select").val("all");
    _syncStatusPillsUI();
    renderCollections();
    return;
  }

  if (action === "search-entries-now") {
    _getSearchController().performSearch("exact");
    return;
  }

  if (action === "retry-load") {
    await refreshCollections(true);
    return;
  }

  if (action === "load-more") {
    browserState.displayLimit += COLLECTIONS_PAGE_SIZE;
    renderCollections();
    return;
  }

  if (action === "toggle-more") {
    const $menu = $btn.siblings(".vectfox-db-overflow-menu");
    const wasOpen = $menu.hasClass("open");
    _closeAllPopovers();
    $menu.toggleClass("open", !wasOpen);
    return;
  }

  // Any concrete menu action closes popovers first
  _closeAllPopovers();

  const collection = findCollectionByKey(key);
  if (!collection) return;

  switch (action) {
    case "use-here": {
      const chatId = getCurrentChatId();
      const charId = getCharacterLockKey(getContext());
      if (chatId) {
        setCollectionLock(key, chatId);
        toastr.success(`"${collection.name}" is now active in this chat`, "VectFox");
      } else if (charId) {
        setCollectionCharacterLock(key, String(charId));
        toastr.success(`"${collection.name}" is now active for this character`, "VectFox");
      } else {
        toastr.warning("Open a chat first to activate a collection here", "VectFox");
        return;
      }
      renderCollections();
      document.dispatchEvent(new CustomEvent("vectfox:collections-updated"));
      return;
    }

    case "remove-here": {
      const chatId = getCurrentChatId();
      const charId = getCharacterLockKey(getContext());
      const hadCharLock = Boolean(charId && isCollectionLockedToCharacter(key, String(charId)));
      const hadChatLock = Boolean(chatId && isCollectionLockedToChat(key, chatId));

      if (hadCharLock && !hadChatLock) {
        const ok = await confirmDialog(
          `"${collection.name}" is currently locked to this character (active across all chats with this character).\n\nRemove the character lock?`,
          { okButton: "Remove Lock", cancelButton: "Cancel" },
        );
        if (!ok) return;
      }

      if (chatId && hadChatLock) removeCollectionLock(key, chatId);
      if (charId && hadCharLock) removeCollectionCharacterLock(key, String(charId));
      toastr.info(`Turned off "${collection.name}" for this chat`, "VectFox");
      renderCollections();
      document.dispatchEvent(new CustomEvent("vectfox:collections-updated"));
      return;
    }

    case "view-entries": {
      const cachedItems = browserState.exactSearchCache.get(key) || null;
      await openChunkVisualizer(collection, { cachedItems });
      return;
    }

    case "settings": {
      openCollectionSettings(collection, {
        getState: () => browserState,
        renderCollections,
        openerEl: $btn[0],
        onReembed: (col) =>
          revectorizeCollectionWithConfirm(col, {
            getState: () => browserState,
            foreignWarning: _foreignOwnershipWarning(col.registryKey || col.id),
            refreshCollections,
            invalidateSearchCache: (k) => _getSearchController().invalidateCache(k),
          }),
        onSwitchModel: (col) =>
          openModelSwitcher(col, {
            renderCollections,
            invalidateSearchCache: (k) => _getSearchController().invalidateCache(k),
          }),
      });
      return;
    }

    case "toggle-enabled": {
      const newEnabled = !collection.enabled;
      const foreignWarning = _foreignOwnershipWarning(key);
      if (
        foreignWarning &&
        !(await confirmDialog(`${foreignWarning}\n\n${newEnabled ? "Enable" : "Pause"} it anyway?`))
      ) {
        return;
      }
      setCollectionEnabled(key, newEnabled);
      collection.enabled = newEnabled;
      renderCollections();
      toastr.success(`Collection ${newEnabled ? "enabled" : "paused everywhere"}`, "VectFox");
      return;
    }

    case "rename": {
      openRenameDialog(key, collection.name, {
        findCollectionByKey,
        refreshCollections,
        openerEl: $btn[0],
      });
      return;
    }

    case "export-json": {
      await exportCollectionAsJson(collection, browserState.settings);
      return;
    }

    case "export-png": {
      await startPngExport(collection, {
        getState: () => browserState,
        triggerImagePicker: () => $("#vectfox_png_image_picker").click(),
      });
      return;
    }

    case "switch-model": {
      if (collection.models?.length >= 2) {
        openModelSwitcher(collection, {
          renderCollections,
          invalidateSearchCache: (k) => _getSearchController().invalidateCache(k),
          openerEl: $btn[0],
        });
      }
      return;
    }

    case "reembed": {
      await revectorizeCollectionWithConfirm(collection, {
        getState: () => browserState,
        foreignWarning: _foreignOwnershipWarning(key),
        refreshCollections,
        invalidateSearchCache: (k) => _getSearchController().invalidateCache(k),
      });
      return;
    }

    case "delete": {
      await _deleteSingleCollection(collection, key);
      return;
    }
  }
}

async function _deleteSingleCollection(collection, key) {
  const foreignWarning = _foreignOwnershipWarning(key);
  const confirmed = await confirmDialog(
    (foreignWarning ? `${foreignWarning}\n\n` : "") +
      `Delete collection "${collection.name}"?\n\n` +
      `This will permanently remove ${collection.chunkCount || 0} entries from the vector database.\n` +
      `This action cannot be undone.`,
    { okButton: "Delete", cancelButton: "Cancel" },
  );
  if (!confirmed) return;

  try {
    const collectionSettings = {
      ...browserState.settings,
      vector_backend: collection.backend,
      source: collection.source,
      _discoveredModels: collection.models,
    };
    const result = await deleteCollection(collection.id, collectionSettings, collection.registryKey);

    // Remove from BOTH collections and allCollections so toggling Other personas never resurrects ghosts (DB-14)
    browserState.allCollections = browserState.allCollections.filter(
      (c) => (c.registryKey || c.id) !== key,
    );
    browserState.collections = browserState.collections.filter(
      (c) => (c.registryKey || c.id) !== key,
    );
    browserState.bulkSelected.delete(key);
    _getSearchController().invalidateCache(key);
    _getSearchController().populateScopeDropdown();

    renderCollections();

    if (result.success) {
      toastr.success(`Deleted "${collection.name}"`, "VectFox");
    } else {
      toastr.warning(`Partial deletion: ${result.errors.join(", ")}`, "VectFox");
    }
  } catch (error) {
    console.error("VectFox: Failed to delete collection", error);
    toastr.error(`Failed to delete collection: ${error.message}`, "VectFox");
  }
}

// ============================================================================
// IN-PLACE BULK ACTIONS
// ============================================================================

async function _runBulkSetEnabled(enabled) {
  if (browserState.bulkSelected.size === 0) return;

  const foreignCount = [...browserState.bulkSelected].filter(
    (k) => _foreignOwnershipWarning(k) !== "",
  ).length;
  if (foreignCount > 0) {
    const ok = await confirmDialog(
      `${foreignCount} of the selected collection(s) belong to another persona.\n\n${enabled ? "Enable" : "Pause"} all ${browserState.bulkSelected.size} selected anyway?`,
    );
    if (!ok) return;
  }

  for (const key of browserState.bulkSelected) {
    setCollectionEnabled(key, enabled);
    const col = findCollectionByKey(key);
    if (col) col.enabled = enabled;
  }

  toastr.success(
    `${enabled ? "Enabled" : "Paused"} ${browserState.bulkSelected.size} collection(s)`,
    "VectFox",
  );
  renderCollections();
}

async function _runBulkExport() {
  if (browserState.bulkSelected.size === 0) return;
  const count = browserState.bulkSelected.size;
  const confirmed = await confirmDialog(
    `Export ${count} collection${count === 1 ? "" : "s"}?\n\nEach collection will download as its own .vectfox.json file.`,
    { okButton: "Export", cancelButton: "Cancel" },
  );
  if (!confirmed) return;

  toastr.info(`Exporting ${count} collection(s)…`, "VectFox");
  let okCount = 0;
  for (const key of browserState.bulkSelected) {
    const col = findCollectionByKey(key);
    if (!col) continue;
    try {
      const data = await exportCollection(col.id, browserState.settings, {
        backend: col.backend,
        source: col.source || "transformers",
        model: col.model || "",
      });
      downloadExport(data, col.name || col.id);
      okCount++;
    } catch (err) {
      console.error(`VectFox: Failed to export ${col.id}`, err);
    }
  }
  toastr.success(`Exported ${okCount} collection(s)`, "VectFox");
}

async function _runBulkDelete() {
  if (browserState.bulkSelected.size === 0) return;
  const keys = [...browserState.bulkSelected];
  const names = keys
    .map((k) => findCollectionByKey(k)?.name || k)
    .slice(0, 6);
  const moreLine = keys.length > 6 ? `\n• …and ${keys.length - 6} more` : "";
  const foreignCount = keys.filter((k) => _foreignOwnershipWarning(k) !== "").length;
  const foreignLine =
    foreignCount > 0 ? `\n\nNote: ${foreignCount} belong to another persona.` : "";

  // Single clear promptDialog instead of double confirm+prompt popup (DB-14)
  const confirmText = await promptDialog(
    `Permanently delete ${keys.length} collection${keys.length === 1 ? "" : "s"}?\n\n` +
      names.map((n) => `• ${n}`).join("\n") +
      moreLine +
      foreignLine +
      `\n\nThis removes all entries and cannot be undone.\nType DELETE to confirm:`,
    "",
    { okButton: "Delete Permanently", cancelButton: "Cancel" },
  );

  if (confirmText !== "DELETE") {
    if (confirmText !== null) toastr.info("Deletion cancelled (must type DELETE)", "VectFox");
    return;
  }

  toastr.info(`Deleting ${keys.length} collection(s)…`, "VectFox");
  let successCount = 0;
  let partialCount = 0;

  for (const key of keys) {
    const col = findCollectionByKey(key);
    if (!col) continue;
    try {
      const colSettings = {
        ...browserState.settings,
        vector_backend: col.backend,
        source: col.source,
        _discoveredModels: col.models,
      };
      const res = await deleteCollection(col.id, colSettings, col.registryKey);
      _getSearchController().invalidateCache(key);
      if (res.success) successCount++;
      else partialCount++;
    } catch (err) {
      console.error(`VectFox: Failed to delete ${col.id}`, err);
      partialCount++;
    }
  }

  browserState.bulkSelected.clear();
  browserState.selectMode = false;
  _syncSelectModeUI();
  await refreshCollections(false);

  if (partialCount > 0) {
    toastr.warning(`Deleted ${successCount}, partial/failed: ${partialCount}`, "VectFox");
  } else {
    toastr.success(`Deleted ${successCount} collection(s)`, "VectFox");
  }
}

// ============================================================================
// UI SYNC HELPERS
// ============================================================================

function _syncStatusPillsUI() {
  const status = browserState.filters.status || "all";
  $("#vectfox_database_browser_modal .vectfox-db-pill-btn").removeClass("active");
  $(`#vectfox_database_browser_modal .vectfox-db-pill-btn[data-status-filter="${status}"]`).addClass("active");
}

function _syncSelectModeUI() {
  const on = browserState.selectMode;
  $("#vectfox_select_mode_btn").toggleClass("active", on);
  $("#vectfox_browser_footer_normal").toggle(!on);
  $("#vectfox_browser_footer_bulk").toggle(on);
  _updateBulkBarCounts();
}

function _updateBulkBarCounts() {
  const count = browserState.bulkSelected.size;
  $("#vectfox_bulk_count").text(`${count} selected`);
  const hasSelection = count > 0;
  $("#vectfox_bulk_enable, #vectfox_bulk_disable, #vectfox_bulk_export, #vectfox_bulk_delete").prop(
    "disabled",
    !hasSelection,
  );

  const visible = _getFilteredCollections();
  const allChecked =
    visible.length > 0 && visible.every((c) => browserState.bulkSelected.has(c.registryKey || c.id));
  $("#vectfox_bulk_select_all").prop("checked", allChecked);
}

function _updateFooterStats(shownCount, totalEntries) {
  const totalCount = browserState.collections.length;
  const text =
    shownCount === 0
      ? "No collections shown"
      : shownCount === totalCount
        ? `${shownCount} collection${shownCount === 1 ? "" : "s"} · ${totalEntries.toLocaleString()} total entries`
        : `Showing ${shownCount} of ${totalCount} collections · ${totalEntries.toLocaleString()} entries`;
  $("#vectfox_browser_stats_text").text(text);
}

// ============================================================================
// CHUNK VISUALIZER BRIDGE
// ============================================================================

async function openChunkVisualizer(collection, { targetHash = null, cachedItems = null } = {}) {
  try {
    if (!collection.backend) {
      toastr.error("Collection has no storage backend defined — please refresh.", "VectFox");
      return;
    }

    if (!browserState.pluginAvailable) {
      toastr.warning(
        "Viewing or editing entries requires the Similharity plugin. Open Setup guide above to install it.",
        "VectFox",
        { timeOut: 6000 },
      );
      return;
    }

    const collectionSettings = {
      ...browserState.settings,
      vector_backend: collection.backend,
    };

    const mapItemsToChunks = (items) =>
      items.map((item, idx) => ({
        hash: item.hash,
        index: item.index != null && item.index >= 0 ? item.index : idx,
        text: item.text || item.metadata?.text || "No text available",
        score: 1.0,
        similarity: 1.0,
        messageAge: item.metadata?.messageAge,
        decayApplied: false,
        decayMultiplier: 1.0,
        metadata: item.metadata,
      }));

    const doLoad = async (limit) => {
      toastr.info("Loading entries…", "VectFox");
      const requestBody = {
        backend: collection.backend || "vectra",
        collectionId: collection.id,
        source: collection.source || "transformers",
        model: collection.model || "",
        ...(limit ? { limit } : {}),
      };

      const response = await fetch("/api/plugins/similharity/chunks/list", {
        method: "POST",
        headers: getRequestHeaders(),
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        throw new Error(`Failed to load entries: ${response.statusText}`);
      }

      const data = await response.json();
      const results = data.items || data.chunks || data.results || [];
      const dbChunkCount = Number(
        data.total ?? data.totalCount ?? data.count ?? collection.chunkCount ?? results.length,
      );

      if (!results || results.length === 0) {
        toastr.warning("This collection has no entries yet.", "VectFox");
        return;
      }

      // Populate cache on full load so subsequent searches are instant
      if (!limit) {
        browserState.exactSearchCache.set(collection.registryKey || collection.id, results);
      }

      openVisualizer(
        {
          chunks: mapItemsToChunks(results),
          collectionType: collection.type,
          collectionDisplayName: collection.name || collection.id,
          dbChunkCount,
          targetHash,
        },
        collection.id,
        collectionSettings,
        doLoad,
      );
    };

    // Reuse cached chunks when jumping from Search to avoid a redundant round-trip!
    if (Array.isArray(cachedItems) && cachedItems.length > 0) {
      openVisualizer(
        {
          chunks: mapItemsToChunks(cachedItems),
          collectionType: collection.type,
          collectionDisplayName: collection.name || collection.id,
          dbChunkCount: Math.max(collection.chunkCount || 0, cachedItems.length),
          targetHash,
        },
        collection.id,
        collectionSettings,
        doLoad,
      );
      return;
    }

    await doLoad(null);
  } catch (error) {
    console.error("VectFox: Failed to load entries", error);
    toastr.error(`Failed to load entries: ${error.message}`, "VectFox");
  }
}
