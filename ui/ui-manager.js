/**
 * ============================================================================
 * VectFox UI MANAGER
 * ============================================================================
 * Handles ALL UI rendering and event binding
 * Keeps index.js clean and lean
 *
 * @author Kritblade
 * ============================================================================
 */

import { getCurrentChatId, eventSource, event_types, getRequestHeaders } from '../../../../../script.js';
import { extension_settings, getContext } from '../../../../extensions.js';
import { writeSecret, SECRET_KEYS, secret_state, readSecretState } from '../../../../secrets.js';
import {
    getOpenRouterApiKey,
    getCustomApiKey,
    getQdrantApiKey,
    fetchQdrantApiKeyPresence,
} from '../core/api-keys.js';
import StringUtils from '../utils/string-utils.js';
import { openDatabaseBrowser } from './database-browser.js';
import { openContentVectorizer } from './content-vectorizer.js';
import { openQueryTestModal, openSearchDebugModal } from './search-debug.js';
import { openTextCleaningManager } from './text-cleaning-manager.js';
import { progressTracker } from './progress-tracker.js';
import { resetBackendHealth } from '../backends/backend-manager.js';
import { getHealthModalHtml, initializeHealthDashboard } from './health-dashboard.js';
import { getCollectionRegistry, getCollectionListing, checkPluginAvailable } from '../core/collection-loader.js';
import { getCollectionMeta } from '../core/collection-metadata.js';
import { parseRegistryKey } from '../core/collection-ids.js';
import { getModelField, getEmbeddingRequestParams } from '../core/providers.js';
import { CJK_TOKENIZER_MODES, setCjkTokenizerMode, ensureJiebaTokenizerLoaded, ensureJiebaTwLoaded } from '../core/bm25-scorer.js';
import { log } from '../core/log.js';
import { confirmDialog } from './popup-dialogs.js';
import { mountConsole, openSetting } from './console/console.js';
import { getBaseline } from './console/settings/baseline.js';
import { refreshSettings, setControlSync } from './console/settings/panel.js';
import { resolveMinSimilarity } from '../core/presets.js';
import {
    getSettings,
    setSetting,
    patchSettings,
    mutateSettings,
    flushSettings,
} from '../core/settings-store.js';

/**
 * Renders the VectFox settings UI
 * @param {object} settings - VectFox settings object
 * @param {object} callbacks - Object containing callback functions
 * @param {object} callbacks.defaults - VectFox's default settings
 * @param {Function} callbacks.onVectorizeAll - Called when "Vectorize All" is clicked
 * @param {Function} callbacks.onPurge - Called when "Purge" is clicked
 * @param {Function} callbacks.onCleanupCorrupted - Called when "Cleanup Corrupted" is clicked
 * @param {Function} callbacks.onRunDiagnostics - Called when "Run Diagnostics" is clicked
 */
export function renderSettings(settings, callbacks) {
    log.lifecycle('VectFox UI: Rendering settings...');

    // Ensure extension_settings.vectfox exists before any UI event handlers fire.
    // In production index.js passes extension_settings.vectfox itself; in tests a
    // standalone object may be passed while extension_settings.vectfox is empty.
    if (!extension_settings.vectfox || typeof extension_settings.vectfox !== 'object') {
        extension_settings.vectfox = (settings && typeof settings === 'object') ? settings : {};
    } else if (settings && settings !== extension_settings.vectfox && Object.keys(extension_settings.vectfox).length === 0) {
        Object.assign(extension_settings.vectfox, settings);
    }

    mountConsole(callbacks.defaults ?? {});

    const html = `
        <!-- Diagnostics Modal -->
        <div id="VectFox_diagnostics_modal" class="vectfox-modal" style="display: none;">
            <div class="vectfox-modal-overlay"></div>
            <div class="vectfox-modal-content vectfox-diagnostics-modal">
                <div class="vectfox-modal-header">
                    <h3>
                        <i class="fa-solid fa-stethoscope"></i>
                        <span id="VectFox_diagnostics_title">Run Diagnostics</span>
                    </h3>
                    <button class="vectfox-modal-close" id="VectFox_diagnostics_close">
                        <i class="fa-solid fa-times"></i>
                    </button>
                </div>
                <div class="vectfox-modal-body">
                    <!-- Phase 1: Category Selection -->
                    <div id="VectFox_diagnostics_selection" class="vectfox-diagnostics-phase">
                        <p class="vectfox-diagnostics-intro">Select which diagnostic categories to run:</p>

                        <div class="vectfox-diagnostics-categories">
                            <label class="vectfox-diagnostics-category-option">
                                <input type="checkbox" id="VectFox_diag_infrastructure" checked>
                                <div class="vectfox-diagnostics-category-card">
                                    <i class="fa-solid fa-server"></i>
                                    <div class="vectfox-diagnostics-category-info">
                                        <strong>Infrastructure</strong>
                                        <span>Backend connections, plugins, API endpoints</span>
                                    </div>
                                </div>
                            </label>

                            <label class="vectfox-diagnostics-category-option">
                                <input type="checkbox" id="VectFox_diag_configuration" checked>
                                <div class="vectfox-diagnostics-category-card">
                                    <i class="fa-solid fa-sliders"></i>
                                    <div class="vectfox-diagnostics-category-info">
                                        <strong>Configuration</strong>
                                        <span>Settings validation, chunk size, thresholds</span>
                                    </div>
                                </div>
                            </label>

                            <label class="vectfox-diagnostics-category-option">
                                <input type="checkbox" id="VectFox_diag_visualizer" checked>
                                <div class="vectfox-diagnostics-category-card">
                                    <i class="fa-solid fa-eye"></i>
                                    <div class="vectfox-diagnostics-category-info">
                                        <strong>Visualizer</strong>
                                        <span>Chunk editing, deletion, summary vectors</span>
                                    </div>
                                </div>
                            </label>

                            <label class="vectfox-diagnostics-category-option">
                                <input type="checkbox" id="VectFox_diag_production">
                                <div class="vectfox-diagnostics-category-card">
                                    <i class="fa-solid fa-vial"></i>
                                    <div class="vectfox-diagnostics-category-info">
                                        <strong>Production Tests</strong>
                                        <span>Live embedding, storage, retrieval tests</span>
                                    </div>
                                </div>
                            </label>
                        </div>

                        <div class="vectfox-diagnostics-actions">
                            <button class="vectfox-btn-secondary" id="VectFox_diag_cancel">Cancel</button>
                            <button class="vectfox-btn-primary" id="VectFox_diag_run">
                                <i class="fa-solid fa-play"></i> Run Diagnostics
                            </button>
                        </div>
                    </div>

                    <!-- Phase 2: Running -->
                    <div id="VectFox_diagnostics_running" class="vectfox-diagnostics-phase" style="display: none;">
                        <div class="vectfox-diagnostics-spinner">
                            <i class="fa-solid fa-spinner fa-spin"></i>
                            <span>Running diagnostics...</span>
                        </div>
                    </div>

                    <!-- Phase 3: Results -->
                    <div id="VectFox_diagnostics_results" class="vectfox-diagnostics-phase" style="display: none;">
                        <div id="VectFox_diagnostics_content"></div>
                        <div class="vectfox-diagnostics-footer">
                            <button class="vectfox-btn-secondary" id="VectFox_diag_back">
                                <i class="fa-solid fa-arrow-left"></i> Run Again
                            </button>
                            <button class="vectfox-btn-secondary" id="VectFox_diag_copy">
                                <i class="fa-solid fa-copy"></i> Copy Report
                            </button>
                            <button class="vectfox-btn-danger" id="VectFox_diag_fix_all" style="display: none;">
                                <i class="fa-solid fa-wand-magic-sparkles"></i> Fix All Issues
                            </button>
                            <button class="vectfox-btn-primary" id="VectFox_diag_done">Done</button>
                        </div>
                    </div>
                </div>
            </div>
        </div>

        ${getHealthModalHtml()}
    `;


    // On body, so the host's panels never clip them.
    $('body').append(html);
    $('#VectFox_health_modal').on('mousedown touchstart', e => e.stopPropagation());

    // Bind all events
    bindSettingsEvents(settings, callbacks);

    // Initialize modal
    initializeDiagnosticsModal();

    // Initialize health dashboard
    initializeHealthDashboard();

    log.lifecycle('VectFox UI: Settings rendered');
}

/**
 * Initializes diagnostics modal functionality
 */
function initializeDiagnosticsModal() {
    // Close button
    $('#VectFox_diagnostics_close').on('click', function() {
        closeDiagnosticsModal();
    });

    // Click overlay to close
    $('#VectFox_diagnostics_modal .vectfox-modal-overlay').on('click', function() {
        closeDiagnosticsModal();
    });

    // Stop mousedown propagation (ST closes drawers on mousedown/touchstart)
    // Note: This modal is inside the drawer so it doesn't strictly need this,
    // but we include it for consistency with other modals
    $('#VectFox_diagnostics_modal').on('mousedown touchstart', function(e) {
        e.stopPropagation();
    });

    // ESC key to close
    $(document).on('keydown', function(e) {
        if (e.key === 'Escape' && $('#VectFox_diagnostics_modal').is(':visible')) {
            closeDiagnosticsModal();
        }
    });

    // Cancel button
    $('#VectFox_diag_cancel').on('click', function() {
        closeDiagnosticsModal();
    });

    // Done button
    $('#VectFox_diag_done').on('click', function() {
        closeDiagnosticsModal();
    });

    // Back button - go back to selection
    $('#VectFox_diag_back').on('click', function() {
        showDiagnosticsPhase('selection');
        $('#VectFox_diagnostics_title').text('Run Diagnostics');
    });

    // Run button - execute diagnostics
    $('#VectFox_diag_run').on('click', async function() {
        await executeDiagnostics();
    });
}

/**
 * Closes the diagnostics modal and resets to selection phase
 */
function closeDiagnosticsModal() {
    $('#VectFox_diagnostics_modal').fadeOut(200, function() {
        // Reset to selection phase for next open
        showDiagnosticsPhase('selection');
        $('#VectFox_diagnostics_title').text('Run Diagnostics');
    });
}

/**
 * Shows a specific phase of the diagnostics modal
 * @param {string} phase - 'selection', 'running', or 'results'
 */
function showDiagnosticsPhase(phase) {
    $('#VectFox_diagnostics_selection').hide();
    $('#VectFox_diagnostics_running').hide();
    $('#VectFox_diagnostics_results').hide();
    $(`#VectFox_diagnostics_${phase}`).show();
}

// Console error capture for diagnostics
let capturedConsoleLogs = [];
let originalConsoleError = null;
let originalConsoleWarn = null;

/**
 * Starts capturing console errors and warnings
 */
function startConsoleCapture() {
    capturedConsoleLogs = [];

    // Store originals
    originalConsoleError = console.error;
    originalConsoleWarn = console.warn;

    // Override console.error
    console.error = function(...args) {
        capturedConsoleLogs.push({
            type: 'error',
            message: args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' '),
            timestamp: new Date().toISOString(),
            stack: new Error().stack
        });
        originalConsoleError.apply(console, args);
    };

    // Override console.warn
    console.warn = function(...args) {
        capturedConsoleLogs.push({
            type: 'warning',
            message: args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' '),
            timestamp: new Date().toISOString()
        });
        originalConsoleWarn.apply(console, args);
    };
}

/**
 * Stops capturing console errors and returns captured logs
 * @returns {Array} Captured console logs
 */
function stopConsoleCapture() {
    // Restore originals
    if (originalConsoleError) {
        console.error = originalConsoleError;
        originalConsoleError = null;
    }
    if (originalConsoleWarn) {
        console.warn = originalConsoleWarn;
        originalConsoleWarn = null;
    }

    return capturedConsoleLogs;
}

/**
 * Executes diagnostics based on selected categories
 */
async function executeDiagnostics() {
    const settings = extension_settings.vectfox;

    // Get selected categories
    const runInfrastructure = $('#VectFox_diag_infrastructure').prop('checked');
    const runConfiguration = $('#VectFox_diag_configuration').prop('checked');
    const runVisualizer = $('#VectFox_diag_visualizer').prop('checked');
    const runProduction = $('#VectFox_diag_production').prop('checked');

    if (!runInfrastructure && !runConfiguration && !runVisualizer && !runProduction) {
        toastr.warning('Please select at least one category to run');
        return;
    }

    // Show running phase
    showDiagnosticsPhase('running');
    $('#VectFox_diagnostics_title').text('Running Diagnostics...');

    // Start capturing console errors
    startConsoleCapture();

    try {
        // Import and run diagnostics
        const { runDiagnostics } = await import('../diagnostics/index.js');
        const results = await runDiagnostics(settings, runProduction);

        // Stop capturing and get logs
        const consoleLogs = stopConsoleCapture();

        // Filter results based on selected categories
        const filteredResults = {
            version: results.version,
            categories: {},
            checks: [],
            overall: results.overall,
            timestamp: results.timestamp,
            consoleErrors: consoleLogs
        };

        if (runInfrastructure && results.categories.infrastructure) {
            filteredResults.categories.infrastructure = results.categories.infrastructure;
            filteredResults.checks.push(...results.categories.infrastructure);
        }
        if (runConfiguration && results.categories.configuration) {
            filteredResults.categories.configuration = results.categories.configuration;
            filteredResults.checks.push(...results.categories.configuration);
        }
        if (runVisualizer && results.categories.visualizer) {
            filteredResults.categories.visualizer = results.categories.visualizer;
            filteredResults.checks.push(...results.categories.visualizer);
        }
        if (runProduction && results.categories.production) {
            filteredResults.categories.production = results.categories.production;
            filteredResults.checks.push(...results.categories.production);
        }

        // Add console errors as a category if any were captured
        if (consoleLogs.length > 0) {
            filteredResults.categories.console = consoleLogs.map(log => ({
                name: `Console ${log.type}`,
                status: log.type === 'error' ? 'fail' : 'warning',
                message: log.message.substring(0, 200) + (log.message.length > 200 ? '...' : ''),
                category: 'console'
            }));
            filteredResults.checks.push(...filteredResults.categories.console);
        }

        // Recalculate overall status based on filtered results
        const failCount = filteredResults.checks.filter(c => c.status === 'fail').length;
        const warnCount = filteredResults.checks.filter(c => c.status === 'warning').length;
        filteredResults.overall = failCount > 0 ? 'issues' : warnCount > 0 ? 'warnings' : 'healthy';

        // Show results
        showDiagnosticsResults(filteredResults);

    } catch (error) {
        stopConsoleCapture();
        log.error('VectFox Diagnostics error:', error);
        toastr.error('Failed to run diagnostics: ' + error.message);
        showDiagnosticsPhase('selection');
        $('#VectFox_diagnostics_title').text('Run Diagnostics');
    }
}

/** Shows on "Find lorebook entries by meaning" whether a lorebook is active in this chat. */
export async function refreshWIStatus() {
    const $status = $('#VectFox_wi_status');
    if (!$status.length) return;

    const settings = getSettings();
    const $wiCheckbox = $('#VectFox_enabled_world_info');

    // The WI checkbox mirrors the activation state: checked iff at least one own-persona
    // lorebook is active for the current chat. Two helpers to keep the persist/UI sync identical
    // across the three exit paths below.
    const _setWIEnabled = (enabled) => {
        if (getSettings().enabled_world_info !== enabled) {
            setSetting('enabled_world_info', enabled, { immediate: true });
        }
        if ($wiCheckbox.length && $wiCheckbox.prop('checked') !== enabled) {
            $wiCheckbox.prop('checked', enabled);
        }
        refreshSettings();
    };

    // Single source of truth for ownership AND isActive — getCollectionListing
    // encodes the superadmin bypass + creatorHandle check + lock-state check.
    const ownLorebookEntries = getCollectionListing(settings)
        .filter(e => e.isOwn && e.collectionId.startsWith('vf_lorebook_'));

    if (ownLorebookEntries.length === 0) {
        $status.html('<i class="fa-solid fa-circle-exclamation" style="color: var(--warning-color, #f39c12);"></i> No lorebook is saved yet. Use Add content first.');
        _setWIEnabled(false);
        return;
    }

    const activeEntries = ownLorebookEntries.filter(e => e.isActive);

    if (activeEntries.length === 0) {
        $status.html(
            '<i class="fa-solid fa-circle-exclamation" style="color: var(--warning-color, #f39c12);"></i> ' +
            'Your saved lorebooks are off here. In the Archive tab, choose Search and manage, then "Use here".'
        );
        _setWIEnabled(false);
        return;
    }

    const names = activeEntries.map(e => e.meta?.displayName || e.meta?.sourceName || e.collectionId);
    const nameList = names.map(n => `<span style="font-style:italic;">${StringUtils.escapeHtml(n)}</span>`).join(', ');
    $status.html(
        `<i class="fa-solid fa-circle-check" style="color: var(--success-color, #27ae60);"></i> ` +
        `Active for this chat: ${nameList}`
    );
    _setWIEnabled(true);
}

/** Shows the open chat's Auto-Sync state. Call it when the chat changes. */
export async function refreshAutoSyncCheckbox(settings) {
    await showAutoSyncState(settings);
    // The card in the Extensions panel and the VectFox window show the same state.
    document.dispatchEvent(new CustomEvent('vectfox:chat-status'));
}

async function showAutoSyncState(settings) {
    const $checkbox = $('#VectFox_autosync_enabled');
    const $status = $('#VectFox_autosync_status');
    const $hint = $('#VectFox_autosync_hint');

    const { getChatAutoSyncStatus } = await import('../core/eventbase-workflow.js');
    const { isCollectionAutoSyncEnabled, isCollectionLockedToChat } = await import('../core/collection-metadata.js');

    const status = getChatAutoSyncStatus(settings);
    const chatId = getCurrentChatId();

    const LED = {
        white:  '<i class="fa-solid fa-circle" style="color: var(--muted-color, #8a8a8a);"></i>',
        yellow: '<i class="fa-solid fa-circle-exclamation" style="color: var(--warning-color, #f39c12);"></i>',
        green:  '<i class="fa-solid fa-circle-check" style="color: var(--success-color, #27ae60);"></i>',
    };

    // no-chat: no chat open at all
    if (status.state === 'no-chat') {
        $checkbox.prop('checked', false);
        $hint.show();
        $status.html(`${LED.yellow} No chat is open.`);
        return;
    }

    // no-collection: chat is open but no eventbase collection exists yet
    if (status.state === 'no-collection') {
        $checkbox.prop('checked', false);
        $hint.show();
        $status.html(`${LED.yellow} This chat isn't saved yet. Use Add content first.`);
        return;
    }

    // Collection exists. The checkbox reflects the per-collection autoSync flag.
    // The LED reflects whether the chat is fully synced or has a backlog.
    // Metadata is keyed by registry-key form ("backend:id").
    const lookupKey = status.registryKey || status.collectionId;
    const isEnabled = isCollectionAutoSyncEnabled(lookupKey);
    const isLocked = chatId && isCollectionLockedToChat(lookupKey, chatId);
    const checked = Boolean(isEnabled && isLocked);
    $checkbox.prop('checked', checked);
    $hint.hide();

    // Helper to format the "chat: N msgs · vectorization: M msgs" tail.
    // Prefer vectorizationTip (live max(source_window_end)+1 — kept current by
    // the ingestion loop) over markerValue (frozen enable-time stake, lies as
    // new windows extract). Falls back to markerValue when the tip cache is
    // empty AND the probe returned no events (e.g. brand-new collection).
    const vectorizedCount = (typeof status.vectorizationTip === 'number')
        ? status.vectorizationTip
        : (typeof status.markerValue === 'number' ? status.markerValue : null);
    const counts = (typeof status.chatMessageCount === 'number')
        ? `<div style="margin-top:4px;font-size:0.85em;opacity:0.8;">chat: ${status.chatMessageCount} msgs` +
          (vectorizedCount !== null ? ` · vectorization: ${vectorizedCount} msgs` : '') +
          `</div>`
        : '';

    if (!isEnabled || !isLocked) {
        $status.html(`${LED.white} Auto-sync inactive${counts}`);
    } else if (status.state === 'vectorization-ahead') {
        // Distinct state — vectorization marker is past the current chat tail.
        // Common cause: user bound a chat vectorization that ran on a longer
        // version of this chat (or deleted messages after vectorizing). NO
        // auto-sync work will happen until the chat catches up to the marker.
        // Show the gap so the user can tell they probably picked the wrong
        // vectorization to bind to this chat.
        const gap = status.markerValue - status.chatMessageCount;
        $status.html(
            `${LED.yellow} Vectorization is ahead of current chat — no auto-sync needed. ` +
            `<div style="margin-top:4px;font-size:0.85em;opacity:0.9;">` +
            `chat: ${status.chatMessageCount} msgs · vectorization: ${status.markerValue} msgs ` +
            `(${gap} msg${gap === 1 ? '' : 's'} ahead)` +
            `</div>` +
            `<div style="margin-top:4px;font-size:0.82em;opacity:0.75;">` +
            `If this looks wrong, you may have bound a chat vectorization from a different / longer chat. ` +
            `Auto-sync will resume once the chat catches up to ${status.markerValue} messages.` +
            `</div>`
        );
    } else if (status.state === 'fully-vectorized') {
        $status.html(`${LED.green} Ready — fully synced${counts}`);
    } else {
        $status.html(`${LED.yellow} Locked — will sync to latest history on next auto-sync trigger${counts}`);
    }
}

/**
 * Shows a confirmation modal when enabling auto-sync on a chat with existing vectors
 * If multiple collections match, lets user pick which one to use
 * @param {Array} allMatches - Array of matching collections [{collectionId, registryKey, chunkCount, source, backend}]
 * @param {object} settings - VectFox settings for purge operations
 * @returns {Promise<{action: string, selectedCollection?: object}>} User's choice
 */
async function showAutoSyncConfirmModal(allMatches, settings) {
    // Import unified delete function for ghost cleanup
    const { deleteCollection } = await import('../core/collection-loader.js');

    return new Promise((resolve) => {
        const hasMultiple = allMatches.length > 1;
        const hasGhosts = allMatches.some(m => m.chunkCount === 0);

        // Build collection list HTML
        const collectionListHtml = allMatches.map((match, index) => {
            const displayId = match.collectionId.length > 35
                ? match.collectionId.substring(0, 18) + '...' + match.collectionId.substring(match.collectionId.length - 12)
                : match.collectionId;
            const isGhost = match.chunkCount === 0;
            const isRecommended = index === 0 && !isGhost;

            return `
                <div class="vectfox-collection-option ${isGhost ? 'ghost' : ''}" data-index="${index}" style="
                    background: var(--SmartThemeBlurTintColor);
                    padding: 12px;
                    border-radius: 8px;
                    margin-bottom: 10px;
                    cursor: pointer;
                    border: 2px solid ${isRecommended ? 'var(--SmartThemeQuoteColor)' : 'transparent'};
                    opacity: ${isGhost ? '0.6' : '1'};
                    position: relative;
                ">
                    ${isRecommended ? '<span style="position: absolute; top: -8px; right: 10px; background: var(--SmartThemeQuoteColor); color: var(--SmartThemeBodyColor); font-size: 0.7em; padding: 2px 6px; border-radius: 4px;">RECOMMENDED</span>' : ''}
                    ${isGhost ? '<span style="position: absolute; top: -8px; right: 10px; background: var(--SmartThemeFontColorOverrideWarning, #f0ad4e); color: #000; font-size: 0.7em; padding: 2px 6px; border-radius: 4px;">GHOST</span>' : ''}
                    <div style="display: flex; justify-content: space-between; align-items: start;">
                        <div style="flex: 1; min-width: 0;">
                            <div style="font-family: monospace; word-break: break-all; font-size: 0.85em; margin-bottom: 6px;">
                                ${displayId}
                            </div>
                            <div style="font-size: 0.8em; color: var(--SmartThemeQuoteColor);">
                                <i class="fa-solid fa-cube"></i> <strong>${match.chunkCount}</strong> chunks
                                ${match.source ? `<span style="margin-left: 10px;"><i class="fa-solid fa-database"></i> ${match.source}</span>` : ''}
                            </div>
                        </div>
                        ${isGhost ? `
                            <button class="menu_button menu_button_icon vectfox-delete-ghost" data-index="${index}" style="margin-left: 10px; color: var(--SmartThemeFontColorOverrideWarning, #f0ad4e);" title="Delete this ghost collection">
                                <i class="fa-solid fa-trash"></i>
                            </button>
                        ` : ''}
                    </div>
                </div>
            `;
        }).join('');

        const modalHtml = `
            <div id="VectFox_autosync_confirm_modal" class="vectfox-modal" style="display: flex;">
                <div class="vectfox-modal-content" style="max-width: 500px;">
                    <div class="vectfox-modal-header">
                        <h3><i class="fa-solid fa-link"></i> ${hasMultiple ? 'Multiple Collections Found' : 'Existing Collection Found'}</h3>
                        <button class="vectfox-modal-close" data-action="cancel">
                            <i class="fa-solid fa-times"></i>
                        </button>
                    </div>
                    <div class="vectfox-modal-body" style="padding: 20px;">
                        <p style="margin-bottom: 15px;">
                            ${hasMultiple
                                ? `Found <strong>${allMatches.length}</strong> collections matching this chat.${hasGhosts ? ' <span style="color: var(--SmartThemeFontColorOverrideWarning, #f0ad4e);">Ghost collections (0 chunks) can be deleted.</span>' : ''}`
                                : 'This chat already has a vectorized collection:'}
                        </p>
                        <div style="max-height: 300px; overflow-y: auto; margin-bottom: 15px;">
                            ${collectionListHtml}
                        </div>
                        <p style="margin-bottom: 10px; font-size: 0.9em; color: var(--SmartThemeQuoteColor);">
                            ${hasMultiple ? 'Click a collection to select it, then choose an action.' : 'What would you like to do?'}
                        </p>
                    </div>
                    <div class="vectfox-modal-footer" style="display: flex; gap: 10px; padding: 15px 20px; border-top: 1px solid var(--SmartThemeBorderColor);">
                        <button class="menu_button" data-action="reconnect" style="flex: 1;">
                            <i class="fa-solid fa-plug"></i> Connect
                        </button>
                        <button class="menu_button" data-action="revectorize" style="flex: 1;">
                            <i class="fa-solid fa-rotate"></i> Re-vectorize
                        </button>
                        <button class="menu_button menu_button_icon" data-action="cancel">
                            <i class="fa-solid fa-times"></i>
                        </button>
                    </div>
                </div>
            </div>
        `;

        const $modal = $(modalHtml);
        $('body').append($modal);

        // Track selected collection (default to first/best)
        let selectedIndex = 0;
        $modal.find('.vectfox-collection-option').first().css('border-color', 'var(--SmartThemeQuoteColor)');

        // Handle collection selection
        $modal.find('.vectfox-collection-option').on('click', function(e) {
            if ($(e.target).closest('.vectfox-delete-ghost').length) return; // Don't select when clicking delete

            selectedIndex = parseInt($(this).data('index'));
            $modal.find('.vectfox-collection-option').css('border-color', 'transparent');
            $(this).css('border-color', 'var(--SmartThemeQuoteColor)');
        });

        // Handle ghost deletion - uses unified deleteCollection()
        $modal.find('.vectfox-delete-ghost').on('click', async function(e) {
            e.stopPropagation();
            const index = parseInt($(this).data('index'));
            const ghost = allMatches[index];

            if (!await confirmDialog(`Delete ghost collection?\n\n${ghost.collectionId}\n\nThis will remove it from disk.`)) return;

            try {
                // Use unified delete function - handles vectors, registry, AND metadata
                const deleteSettings = {
                    ...settings,
                    source: ghost.source || settings.source,
                };
                const result = await deleteCollection(ghost.collectionId, deleteSettings, ghost.registryKey);

                // Remove from UI
                allMatches.splice(index, 1);
                $(this).closest('.vectfox-collection-option').fadeOut(200, function() {
                    $(this).remove();
                    // Re-index remaining items
                    $modal.find('.vectfox-collection-option').each((i, el) => {
                        $(el).attr('data-index', i);
                        $(el).find('.vectfox-delete-ghost').attr('data-index', i);
                    });
                });

                if (result.success) {
                    toastr.success('Ghost collection deleted', 'VectFox');
                } else {
                    toastr.warning(`Partial deletion: ${result.errors.join(', ')}`, 'VectFox');
                }

                // If no collections left, close modal
                if (allMatches.length === 0) {
                    $modal.remove();
                    resolve({ action: 'revectorize' });
                } else if (selectedIndex >= allMatches.length) {
                    selectedIndex = 0;
                    $modal.find('.vectfox-collection-option').first().css('border-color', 'var(--SmartThemeQuoteColor)');
                }
            } catch (error) {
                log.error('VectFox: Failed to delete ghost', error);
                toastr.error('Failed to delete ghost collection', 'VectFox');
            }
        });

        // Handle action buttons
        $modal.find('[data-action]').on('click', function() {
            const action = $(this).data('action');
            $modal.remove();
            resolve({
                action,
                selectedCollection: action === 'reconnect' ? allMatches[selectedIndex] : null
            });
        });

        // Stop mousedown propagation (ST closes drawers on mousedown/touchstart)
        $modal.on('mousedown touchstart', function(e) {
            e.stopPropagation();
        });

        // Close on background click
        $modal.on('click', function(e) {
            if (e.target === this) {
                $modal.remove();
                resolve({ action: 'cancel' });
            }
        });

        // Handle escape key
        $(document).one('keydown.autosync_modal', function(e) {
            if (e.key === 'Escape') {
                $modal.remove();
                resolve({ action: 'cancel' });
            }
        });
    });
}

/**
 * Binds event handlers to UI elements
 * @param {object} settings - VectFox settings object
 * @param {object} callbacks - Callback functions
 */
function bindSettingsEvents(_initialSettings, callbacks) {
    // Always read/write live extension_settings.vectfox via getSettings() /
    // setSetting() so handlers can never hold a detached snapshot or overwrite
    // unrelated keys (like collections/locks) via Object.assign.
    const settings = getSettings();

    // Shared helper for numeric <input type="number"> controls:
    //   - `input`: persists valid numbers via debounced save; ignores transient
    //     empty/NaN states while the user clears the field to type a new value.
    //   - `change` (blur/commit): clamps & flushes immediately via saveSettings(),
    //     restoring the last valid value if the field was left blank.
    const _bindNumberField = (selector, key, {
        fallback,
        min = -Infinity,
        max = Infinity,
        parse = (raw) => parseInt(raw, 10),
        initialValue = undefined,
    }) => {
        const $el = $(selector);
        const startVal = initialValue !== undefined ? initialValue : (getSettings()[key] ?? fallback);
        $el.val(startVal).on('input change', function(e) {
            const raw = String($(this).val() ?? '').trim();
            const parsed = raw === '' ? NaN : parse(raw);
            const isCommit = e.type === 'change';
            if (isNaN(parsed)) {
                if (isCommit) {
                    const restored = getSettings()[key] ?? fallback;
                    $(this).val(restored);
                    setSetting(key, restored, { immediate: true });
                }
                return;
            }
            const clamped = Math.max(min, Math.min(max, parsed));
            if (isCommit && clamped !== parsed) {
                $(this).val(clamped);
            }
            setSetting(key, clamped, { immediate: isCommit });
        });
        return $el;
    };

    // Forward-declared so the vector-backend change handler can call it; the
    // real implementation is assigned later when the EventBase weight inputs
    // are wired up. The optional-call `?.()` at the call site guards against
    // any backend-change event that fires before assignment.
    let _refreshCosineWeightAvailability = null;

    // Auto-sync enable/disable - now per-collection instead of global
    // Initial state is set by refreshAutoSyncCheckbox() after chat loads
    $('#VectFox_autosync_enabled')
        .on('input', async function() {
            const enabling = $(this).prop('checked');
            const $checkbox = $(this);
            const liveSettings = getSettings();

            const { getChatAutoSyncStatus } = await import('../core/eventbase-workflow.js');
            const { setCollectionAutoSync, setCollectionLock, removeCollectionLock } = await import('../core/collection-metadata.js');
            const status = getChatAutoSyncStatus(liveSettings);
            const chatId = getCurrentChatId();

            if (status.state === 'no-chat') {
                toastr.warning('Open a chat first before enabling auto-sync');
                $checkbox.prop('checked', false);
                await refreshAutoSyncCheckbox(liveSettings);
                return;
            }

            if (enabling) {
                if (status.state === 'no-collection') {
                    // No collection for this chat yet — send the user to vectorize first.
                    $checkbox.prop('checked', false);
                    toastr.info('Vectorize your chat history first');
                    openContentVectorizer('chat');
                    return;
                }
                // Collection exists (partial or fully-vectorized) — lock + enable.
                // Use registry-key form ("backend:id") so metadata writes land in the
                // same bucket as the loader/import path.
                const lockKey = status.registryKey || status.collectionId;
                setCollectionLock(lockKey, chatId);
                setCollectionAutoSync(lockKey, true);

                // Stamp the auto-sync start marker for this chat. Prevents the
                // window-fingerprint dedup cache from triggering a full chat
                // re-extraction when the user changed window_size before enabling
                // auto-sync. See plans/autosync-independent-window-and-last-n-injection.md §9.
                // Smart placement: stamps at max(source_window_end)+1 when events
                // exist (backfills the gap at the new window size), or at current
                // chat length when collection is empty (from-now-on behavior).
                try {
                    const { stampAutoSyncMarker } = await import('../core/eventbase-store.js');
                    const { getChatUUID } = await import('../core/collection-ids.js');
                    const uuid = getChatUUID();
                    if (uuid) await stampAutoSyncMarker(uuid, getSettings());
                } catch (err) {
                    log.warn('[VectFox] Failed to stamp auto-sync marker on enable:', err?.message || err);
                }

                const message = status.state === 'fully-vectorized'
                    ? 'Auto-sync enabled — chat is fully synced'
                    : 'Auto-sync enabled — will catch up on next trigger';
                toastr.success(message);
                log.lifecycle(`VectFox: Chat auto-sync ENABLED for ${lockKey} (state=${status.state})`);
            } else {
                // Uncheck — clear the flag and release the chat lock.
                if (status.state !== 'no-collection') {
                    const lockKey = status.registryKey || status.collectionId;
                    setCollectionAutoSync(lockKey, false);
                    if (chatId) removeCollectionLock(lockKey, chatId);

                    // Clear the marker so re-enabling later re-computes a fresh one
                    // against whatever collection state exists at that time.
                    try {
                        const { clearAutoSyncMarker } = await import('../core/eventbase-store.js');
                        const { getChatUUID } = await import('../core/collection-ids.js');
                        const uuid = getChatUUID();
                        if (uuid) clearAutoSyncMarker(uuid);
                    } catch (err) {
                        log.warn('[VectFox] Failed to clear auto-sync marker on disable:', err?.message || err);
                    }

                    toastr.info('Auto-sync disabled for this chat');
                    log.lifecycle(`VectFox: Chat auto-sync DISABLED for ${lockKey}`);
                }
            }

            await refreshAutoSyncCheckbox(getSettings());
            document.dispatchEvent(new CustomEvent('vectfox:collections-updated'));
        });

        // Collection lock handled inside Database Browser per-collection settings

    // LEGACY CHAT CHUNKING STRATEGIES NOTE:
    // *** will be remove in future version because no longer used by eventbased path ***
    // The old chat chunking strategy selector and related batch/group-batch sliders were
    // removed from the GUI because chat auto-sync now follows EventBase extraction settings.
    // Keep the underlying settings fields for backward compatibility / migration only.

    // Main LLM (settings keys keep their old summarize_ prefix)
    $('#VectFox_summarize_provider')
        .val(settings.summarize_provider || 'openrouter')
        .on('change', function() {
            const val = String($(this).val());
            setSetting('summarize_provider', val, { immediate: true });
        });

    $('#VectFox_summarize_model')
        .val(settings.summarize_model || '')
        .on('input change', function(e) {
            // Bind 'input' too — 'change' alone only fires on blur, so clicking Vectorize
            // immediately after typing would skip the save.
            setSetting('summarize_model', String($(this).val()).trim(), { immediate: e.type === 'change' });
        });

    // "Choose" button — fetches model list from the configured provider and populates a dropdown
    $('#VectFox_summarize_model_choose').on('click', async function() {
        const $btn = $(this);
        const $list = $('#VectFox_summarize_model_list');
        const $input = $('#VectFox_summarize_model');
        const provider = getSettings().summarize_provider || 'openrouter';

        const originalHtml = $btn.html();
        $btn.prop('disabled', true).html('<i class="fa-solid fa-spinner fa-spin"></i> Loading…');

        try {
            let models = [];

            if (provider === 'openrouter') {
                // OpenRouter /models is a public endpoint — no auth required for listing
                const resp = await fetch('https://openrouter.ai/api/v1/models', { method: 'GET' });
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const data = await resp.json();
                models = (data?.data || []).map(m => ({ id: m.id, label: m.name ? `${m.id} — ${m.name}` : m.id }));
            } else if (provider === 'vllm') {
                const baseUrl = (getSettings().summarize_vllm_url || '').replace(/\/$/, '').replace(/\/v1$/, '');
                if (!baseUrl) {
                    toastr.error('Set the vLLM Base URL first.', 'vLLM not configured');
                    return;
                }
                // Route through ST's chat-completions /status endpoint, which
                // fetches ${apiUrl}/models server-side using SECRET_KEYS.CUSTOM.
                // Direct browser fetch with Bearer would 401 here because the
                // key now lives in a masked secret slot (post-2026-05-26
                // migration). Same proxy pattern as _callVLLM.
                const resp = await fetch('/api/backends/chat-completions/status', {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({
                        chat_completion_source: 'custom',
                        custom_url: baseUrl,
                    }),
                });
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const data = await resp.json();
                // ST's /status returns `{ error: true, data: <upstreamBody> }`
                // when the upstream endpoint rejects the request (auth, bad
                // URL, etc.). Surface the upstream detail so the user can act
                // on it — generic "fetch failed" hides which side broke.
                if (data?.error === true) {
                    const detail = data.data
                        ? (typeof data.data === 'string' ? data.data : JSON.stringify(data.data))
                        : '(no detail returned)';
                    log.warn('[VectFox] Upstream rejected model-list request:', data.data);
                    // Common cause is the endpoint not exposing /v1/models at all
                    // (siliconflow, some hosted vLLM-compatible providers do this
                    // even when /v1/chat/completions and /v1/embeddings work fine
                    // with the same key). Extraction still works — type the model
                    // name manually instead of using the Choose button.
                    throw new Error(`Upstream /v1/models rejected the request. Detail: ${detail.slice(0, 200)}. If embedding/extraction works with this URL+key, the endpoint probably just doesn't expose model listing — type the model name manually.`);
                }
                // OpenAI standard: `{ data: [...] }`, Cohere: `{ models: [...] }`,
                // some bare endpoints return an array directly.
                const arr = Array.isArray(data) ? data
                          : Array.isArray(data?.data) ? data.data
                          : Array.isArray(data?.models) ? data.models
                          : null;
                if (!arr) {
                    log.warn('[VectFox] Model list response shape unrecognized:', data);
                    throw new Error(`Unrecognized model-list response shape (top-level keys: ${Object.keys(data || {}).join(',') || 'none'})`);
                }
                models = arr
                    .filter(m => m && (m.id || m.name))
                    .map(m => ({ id: m.id || m.name, label: m.id || m.name }));
            } else {
                toastr.warning(`Choose is not supported for provider "${provider}".`);
                return;
            }

            if (!models.length) {
                toastr.warning('Provider returned no models.');
                return;
            }

            models.sort((a, b) => a.id.localeCompare(b.id));

            const currentValue = String($input.val() || '').trim();
            const options = ['<option value="">— Select a model —</option>']
                .concat(models.map(m => {
                    const selected = m.id === currentValue ? ' selected' : '';
                    return `<option value="${$('<div>').text(m.id).html()}"${selected}>${$('<div>').text(m.label).html()}</option>`;
                }));

            $list.html(options.join('')).show();
            toastr.success(`Loaded ${models.length} models from ${provider}.`);
        } catch (err) {
            log.error('[VectFox] Model list fetch failed:', err);
            toastr.error(`Could not fetch model list: ${err?.message || err}`);
        } finally {
            $btn.prop('disabled', false).html(originalHtml);
        }
    });

    $('#VectFox_summarize_model_list').on('change', function() {
        const value = String($(this).val() || '').trim();
        if (!value) return;
        $('#VectFox_summarize_model').val(value).trigger('change');
        $(this).hide();
    });

    $('#VectFox_summarize_vllm_url')
        .val(settings.summarize_vllm_url || '')
        .on('input change', function(e) {
            setSetting('summarize_vllm_url', String($(this).val()).trim(), { immediate: e.type === 'change' });
        });

    // ─── AgentMode (Agentic Retrieval) ─────────────────────────────────────
    $('#VectFox_agentic_retrieval_enabled')
        .prop('checked', !!settings.agentic_retrieval_enabled)
        .on('change', function() {
            setSetting('agentic_retrieval_enabled', $(this).prop('checked'), { immediate: true });
        });

    $('#VectFox_agentic_provider')
        .val(settings.agentic_retrieval_provider || '')
        .on('change', function() {
            const val = String($(this).val());
            setSetting('agentic_retrieval_provider', val, { immediate: true });
        });

    $('#VectFox_agentic_model')
        .val(settings.agentic_retrieval_model || '')
        .on('input change', function(e) {
            setSetting('agentic_retrieval_model', String($(this).val()).trim(), { immediate: e.type === 'change' });
        });

    $('#VectFox_agentic_vllm_url')
        .val(settings.agentic_retrieval_vllm_url || '')
        .on('input change', function(e) {
            setSetting('agentic_retrieval_vllm_url', String($(this).val()).trim(), { immediate: e.type === 'change' });
        });

    // Sliders — chat depth, candidates, max queries
    const bindAgenticSlider = (inputId, valSpanId, settingKey, defaultVal) => {
        const startVal = Number(settings[settingKey] ?? defaultVal);
        $(inputId).val(startVal);
        $(valSpanId).text(startVal);
        $(inputId).on('input change', function(e) {
            const v = Number($(this).val());
            $(valSpanId).text(v);
            setSetting(settingKey, v, { immediate: e.type === 'change' });
        });
    };
    bindAgenticSlider('#VectFox_agentic_chat_depth', '#VectFox_agentic_chat_depth_val', 'agentic_retrieval_chat_depth', 3);
    bindAgenticSlider('#VectFox_agentic_candidates', '#VectFox_agentic_candidates_val', 'agentic_retrieval_candidates_to_show', 12);
    bindAgenticSlider('#VectFox_agentic_max_queries', '#VectFox_agentic_max_queries_val', 'agentic_retrieval_max_queries', 4);

    _bindNumberField('#VectFox_agentic_timeout', 'agentic_retrieval_timeout_ms', {
        fallback: 30000,
        min: 1000,
        max: 60000,
        initialValue: Number(settings.agentic_retrieval_timeout_ms ?? 30000),
    });

    $('#VectFox_agentic_debug')
        .prop('checked', settings.debug_domain?.agent || false)
        .on('change', function() {
            const checked = $(this).prop('checked');
            mutateSettings((live) => {
                if (!live.debug_domain || typeof live.debug_domain !== 'object') live.debug_domain = {};
                live.debug_domain.agent = checked;
            }, { immediate: true });
        });

    $('#VectFox_agentic_filters_enabled')
        .prop('checked', settings.agentic_filters_enabled !== false)
        .on('change', function() {
            setSetting('agentic_filters_enabled', $(this).prop('checked'), { immediate: true });
        });

    $('#VectFox_agentic_gate_enabled')
        .prop('checked', settings.agentic_gate_enabled !== false)
        .on('change', function() {
            setSetting('agentic_gate_enabled', $(this).prop('checked'), { immediate: true });
        });

    // ─── Auto-Reformat (Document/URL/Wiki/YouTube LLM restructuring) ───────────────
    // Mirrors the AgentMode inherit-from-main-LLM pattern above. No dedicated
    // API-key fields — reuses the same shared OpenRouter/vLLM key slots.
    $('#VectFox_reformat_provider')
        .val(settings.reformat_provider || '')
        .on('change', function() {
            const val = String($(this).val());
            setSetting('reformat_provider', val, { immediate: true });
        });

    $('#VectFox_reformat_model')
        .val(settings.reformat_model || '')
        .on('input change', function(e) {
            setSetting('reformat_model', String($(this).val()).trim(), { immediate: e.type === 'change' });
        });

    $('#VectFox_reformat_vllm_url')
        .val(settings.reformat_vllm_url || '')
        .on('input change', function(e) {
            setSetting('reformat_vllm_url', String($(this).val()).trim(), { immediate: e.type === 'change' });
        });

    const bindReformatSlider = (inputId, valSpanId, settingKey, defaultVal) => {
        const startVal = Number(settings[settingKey] ?? defaultVal);
        $(inputId).val(startVal);
        $(valSpanId).text(startVal);
        $(inputId).on('input change', function(e) {
            const v = Number($(this).val());
            $(valSpanId).text(v);
            setSetting(settingKey, v, { immediate: e.type === 'change' });
        });
    };
    bindReformatSlider('#VectFox_reformat_batch_chars', '#VectFox_reformat_batch_chars_val', 'reformat_batch_chars', 10000);
    bindReformatSlider('#VectFox_reformat_max_output_tokens', '#VectFox_reformat_max_output_tokens_val', 'reformat_max_output_tokens', 16000);
    bindReformatSlider('#VectFox_reformat_max_body_chars', '#VectFox_reformat_max_body_chars_val', 'reformat_max_body_chars', 3500);
    bindReformatSlider('#VectFox_reformat_name_fuzzy_threshold', '#VectFox_reformat_name_fuzzy_threshold_val', 'reformat_name_fuzzy_threshold', 0.8);
    bindReformatSlider('#VectFox_reformat_concurrency', '#VectFox_reformat_concurrency_val', 'reformat_concurrency', 2);

    _bindNumberField('#VectFox_reformat_timeout_ms', 'reformat_timeout_ms', {
        fallback: 90000,
        min: 10000,
        initialValue: Number(settings.reformat_timeout_ms ?? 90000),
    });

    $('#VectFox_reformat_reasoning_effort')
        .val(settings.reformat_reasoning_effort || '')
        .on('change', function () {
            setSetting('reformat_reasoning_effort', String($(this).val()), { immediate: true });
        });

    $('#VectFox_reformat_ledger_detail')
        .val(settings.reformat_ledger_detail === 'names' ? 'names' : 'full')
        .on('change', function () {
            setSetting('reformat_ledger_detail', $(this).val() === 'names' ? 'names' : 'full', { immediate: true });
        });

    $('#VectFox_reformat_enable_planning_pass')
        .prop('checked', settings.reformat_enable_planning_pass !== false)
        .on('change', function() {
            setSetting('reformat_enable_planning_pass', $(this).prop('checked'), { immediate: true });
        });

    $('#VectFox_reformat_enable_polish_pass')
        .prop('checked', settings.reformat_enable_polish_pass !== false)
        .on('change', function() {
            setSetting('reformat_enable_polish_pass', $(this).prop('checked'), { immediate: true });
        });

    $('#VectFox_reformat_enable_repair_pass')
        .prop('checked', settings.reformat_enable_repair_pass !== false)
        .on('change', function() {
            setSetting('reformat_enable_repair_pass', $(this).prop('checked'), { immediate: true });
        });

    $('#VectFox_reformat_custom_prompt')
        .val(settings.reformat_custom_prompt || '')
        .on('input change', function(e) {
            setSetting('reformat_custom_prompt', String($(this).val()), { immediate: e.type === 'change' });
        });

    // Apply backend-specific hybrid defaults when backend changes or on first load.
    // Only rewrites settings that make sense for the new backend — does not touch user-tuned values
    // like rrf_k, vector/text weights, or BM25 k1/b.
    function applyBackendHybridDefaults(backend) {
        const cur = getSettings();
        const isNative = backend === 'qdrant';
        const patch = isNative
            ? {
                hybrid_native_prefer: true,
                hybrid_fusion_method: cur.hybrid_fusion_method || 'rrf',
            }
            : {
                hybrid_native_prefer: false,
                keyword_scoring_method: cur.keyword_scoring_method || 'hybrid',
                hybrid_fusion_method: cur.hybrid_fusion_method || 'rrf',
            };
        const live = patchSettings(patch, { immediate: true });
        // Sync UI controls
        $('#VectFox_keyword_scoring_method').val(live.keyword_scoring_method || 'hybrid');
        $('#VectFox_hybrid_fusion_method').val(live.hybrid_fusion_method || 'rrf');
    }

    // Vector backend selection
    $('#VectFox_vector_backend')
        .val(settings.vector_backend || 'qdrant')
        .on('change', function() {
            const backend = String($(this).val());
            setSetting('vector_backend', backend, { immediate: true });

            if (backend === 'qdrant') {
                // Qdrant hard-requires the Similharity server plugin (no native
                // fallback, unlike standard). If it's not reachable, walk the
                // user through installing it instead of failing later.
                (async () => {
                    const { checkPluginAvailable } = await import('../core/collection-loader.js');
                    if (await checkPluginAvailable()) return;
                    toastr.warning('The Qdrant backend requires the Similharity server plugin, which was not detected.', 'VectFox');
                    const { showPluginSetupGuide } = await import('./plugin-setup-guide.js');
                    await showPluginSetupGuide();
                })().catch(() => { /* guide is best-effort — backend change itself already applied */ });
            }

            // NOTE: standard backend is now safe to use with hedge, parallel-split,
            // and pipelined mode all enabled. The per-collection write queue in
            // backends/standard.js#_vectraWriteQueues serializes concurrent POSTs
            // to the same Vectra collection at the client side, so the plugin only
            // ever sees one in-flight insert per collection. Earlier versions of
            // this handler force-disabled those features on standard backend; that
            // enforcement was removed once the queue shipped (2026-05-30) because
            // users can now keep all three features on. The trade-off is that the
            // queue's serialization caps in-flight inserts to 1 per collection —
            // hedge duplicates queue rather than race, so they help less on standard
            // than on Qdrant. But the run no longer crashes, and total wall time
            // is still much better than the legacy batched-POST behavior under
            // OpenRouter timeouts.
            applyBackendHybridDefaults(backend);
            log.lifecycle(`VectFox: Vector backend changed to ${backend}`);
            // Reset health cache so new backend gets properly initialized
            resetBackendHealth();
            // Refresh Cosine weight availability — backend switch may have
            // moved us into or out of the "no vector scoring" state.
            _refreshCosineWeightAvailability?.();
        });

    // Qdrant cloud toggle (startup visibility is pure DOM — no async re-init or toast spam on page load)
    $('#VectFox_qdrant_use_cloud')
        .prop('checked', settings.qdrant_use_cloud || false)
        .on('change', async function() {
            const useCloud = $(this).prop('checked');
            const live = setSetting('qdrant_use_cloud', useCloud, { immediate: true });

            // Reset backend health to force re-initialization with new config
            log.lifecycle('VectFox: Qdrant mode changed, forcing re-initialization...');
            resetBackendHealth('qdrant');

            // Proactively reinitialize if Qdrant is the current backend
            if (live.vector_backend === 'qdrant') {
                try {
                    const { initializeBackend } = await import('../backends/backend-manager.js');
                    await initializeBackend('qdrant', live, false);
                    toastr.success(
                        `Qdrant re-initialized in ${useCloud ? 'cloud' : 'local'} mode`,
                        'VectFox'
                    );
                } catch (e) {
                    log.error('VectFox: Failed to reinitialize Qdrant:', e);
                    toastr.warning('Failed to reinitialize Qdrant: ' + e.message, 'VectFox');
                }
            }
        });

    // Qdrant settings
    $('#VectFox_qdrant_host')
        .val(settings.qdrant_host || 'localhost')
        .on('input change', function(e) {
            setSetting('qdrant_host', String($(this).val()), { immediate: e.type === 'change' });
        });

    _bindNumberField('#VectFox_qdrant_port', 'qdrant_port', {
        fallback: 6333,
        min: 1,
        max: 65535,
        initialValue: settings.qdrant_port || 6333,
    });

    $('#VectFox_qdrant_url')
        .val(settings.qdrant_url || '')
        .on('input change', function(e) {
            setSetting('qdrant_url', String($(this).val()), { immediate: e.type === 'change' });
        });

    // Qdrant API key — stored in ST's secret_state under custom slot
    // 'api_key_qdrant' (post-2026-05-26 migration). Client-side
    // secret_state filters non-enum slots, so the masked placeholder
    // comes from the plugin's /qdrant/key-status endpoint asynchronously.
    // Pre-migration users still on plaintext see their value masked from
    // settings.qdrant_api_key during the transition window.
    const updateQdrantKeyDisplay = async () => {
        const legacyPlaintext = getQdrantApiKey(getSettings());
        if (legacyPlaintext) {
            const masked = legacyPlaintext.length > 4
                ? '*'.repeat(Math.min(legacyPlaintext.length - 4, 8)) + legacyPlaintext.slice(-4)
                : '*'.repeat(legacyPlaintext.length);
            $('#VectFox_qdrant_api_key').attr('placeholder', `Key saved: ${masked} (legacy plaintext, will migrate on next reload)`);
            return;
        }
        // No plaintext — check server-side presence via plugin endpoint.
        try {
            const presence = await fetchQdrantApiKeyPresence();
            if (presence.set) {
                $('#VectFox_qdrant_api_key').attr('placeholder', `Key saved: ${presence.masked}`);
            } else {
                $('#VectFox_qdrant_api_key').attr('placeholder', 'Your Qdrant Cloud API key');
            }
        } catch (err) {
            $('#VectFox_qdrant_api_key').attr('placeholder', 'Your Qdrant Cloud API key (presence check unavailable)');
        }
    };
    updateQdrantKeyDisplay();
    $('#VectFox_qdrant_api_key').on('change', async function() {
        const value = String($(this).val()).trim();
        if (value) {
            try {
                await writeSecret('api_key_qdrant', value);
                // secret_state.api_key_qdrant won't appear (enum filter), so
                // skip readSecretState — the plugin endpoint is the source of
                // truth for presence now.
                toastr.success('Qdrant API key saved to secret_state');
            } catch (err) {
                log.error('[VectFox] writeSecret(api_key_qdrant) failed:', err);
                toastr.error('Failed to save Qdrant key — see console');
                return;
            }
            $(this).val('');
            updateQdrantKeyDisplay();
        }
    });

    // Qdrant multitenancy toggle
    $('#VectFox_qdrant_multitenancy')
        .prop('checked', settings.qdrant_multitenancy || false)
        .on('change', function() {
            setSetting('qdrant_multitenancy', $(this).prop('checked'), { immediate: true });
        });

    // Embedding provider
    $('#VectFox_source')
        .val(settings.source)
        .on('change', function() {
            const source = String($(this).val());
            setSetting('source', source, { immediate: true });
            log.lifecycle(`VectFox: Embedding provider changed to ${source}`);
            // Reset health cache since provider change may affect backend connectivity
            resetBackendHealth();
        });

    // Score threshold
    const initialScoreThreshold = Number(settings.score_threshold ?? 0.25);
    $('#VectFox_score_threshold')
        .val(isNaN(initialScoreThreshold) ? 0.25 : initialScoreThreshold)
        .on('input change', function(e) {
            const value = parseFloat($(this).val());
            const safeValue = isNaN(value) ? 0.25 : value;
            $('#VectFox_threshold_value').text(safeValue.toFixed(2));
            setSetting('score_threshold', safeValue, { immediate: e.type === 'change' });
        });
    $('#VectFox_threshold_value').text((isNaN(initialScoreThreshold) ? 0.25 : initialScoreThreshold).toFixed(2));

    // "Skip Already-Visible Events" (legacy key name: deduplication_depth).
    // Default 0 = filter disabled. See settings comment in index.js — the assumption
    // that the LLM sees the last N messages in raw form is usually wrong (~3-6 in
    // practice), so this is opt-in only.
    $('#VectFox_deduplication_depth')
        .val(settings.deduplication_depth ?? 0)
        .on('input change', function(e) {
            const value = parseInt($(this).val(), 10);
            const safeValue = isNaN(value) ? 0 : Math.max(0, value);
            $('#VectFox_deduplication_depth_value').text(safeValue);
            setSetting('deduplication_depth', safeValue, { immediate: e.type === 'change' });
        });
    $('#VectFox_deduplication_depth_value').text(settings.deduplication_depth ?? 0);

    // EventBase Dedup Window Gap — temporal proximity threshold for the
    // dedup gate in eventbase-retrieval.js. See settings comment in index.js.
    // 0 = temporal dedup fully disabled.
    $('#VectFox_eventbase_dedup_window_gap')
        .val(settings.eventbase_dedup_window_gap ?? 10)
        .on('input change', function(e) {
            const value = parseInt($(this).val(), 10);
            const safeValue = isNaN(value) ? 10 : Math.max(0, Math.min(200, value));
            $('#VectFox_eventbase_dedup_window_gap_val').text(safeValue);
            setSetting('eventbase_dedup_window_gap', safeValue, { immediate: e.type === 'change' });
        });
    $('#VectFox_eventbase_dedup_window_gap_val').text(settings.eventbase_dedup_window_gap ?? 10);

    // EventBase Anchor Boost — flat additive bonus on keyword-anchored events.
    // See settings comment in index.js and the boost code in
    // eventbase-retrieval.js (around the `_finalScore` formula).
    $('#VectFox_eventbase_anchor_boost')
        .val(settings.eventbase_anchor_boost ?? 0.20)
        .on('input change', function(e) {
            const value = parseFloat($(this).val());
            const safeValue = isNaN(value) ? 0.20 : Math.max(0, Math.min(0.5, value));
            $('#VectFox_eventbase_anchor_boost_val').text(safeValue.toFixed(2));
            setSetting('eventbase_anchor_boost', safeValue, { immediate: e.type === 'change' });
        });
    $('#VectFox_eventbase_anchor_boost_val').text(
        (typeof settings.eventbase_anchor_boost === 'number' ? settings.eventbase_anchor_boost : 0.20).toFixed(2)
    );

    // Keyword scoring method (bm25 = A1 fast re-rank; hybrid = A2 client-side hybrid fusion, ANN-bound ≤100)
    $('#VectFox_keyword_scoring_method')
        .val(settings.keyword_scoring_method || 'hybrid')
        .on('change', function() {
            const method = String($(this).val());
            setSetting('keyword_scoring_method', method, { immediate: true });
            log.lifecycle(`VectFox: Keyword scoring method changed to ${method}`);
        });

    // Hybrid keyword level
    $('#VectFox_hybrid_keyword_level')
        .val(settings.hybrid_keyword_level || 'balance')
        .on('change', function() {
            const level = String($(this).val());
            setSetting('hybrid_keyword_level', level, { immediate: true });
            log.lifecycle(`VectFox: Hybrid keyword level changed to ${level}`);
        });

    // BM25 k1 parameter
    $('#VectFox_bm25_k1')
        .val(settings.bm25_k1 || 1.5)
        .on('input change', function(e) {
            const value = parseFloat($(this).val());
            const safeValue = isNaN(value) ? 1.5 : value;
            $('#VectFox_bm25_k1_value').text(safeValue.toFixed(1));
            setSetting('bm25_k1', safeValue, { immediate: e.type === 'change' });
        });
    $('#VectFox_bm25_k1_value').text((settings.bm25_k1 || 1.5).toFixed(1));

    // BM25 b parameter
    $('#VectFox_bm25_b')
        .val(settings.bm25_b || 0.75)
        .on('input change', function(e) {
            const value = parseFloat($(this).val());
            const safeValue = isNaN(value) ? 0.75 : value;
            $('#VectFox_bm25_b_value').text(safeValue.toFixed(2));
            setSetting('bm25_b', safeValue, { immediate: e.type === 'change' });
        });
    $('#VectFox_bm25_b_value').text((settings.bm25_b || 0.75).toFixed(2));

    // BM25 corpus-IDF A/B toggle (GUI-only stub; consumer wired up in a follow-up change)
    $('#VectFox_bm25_use_corpus_idf')
        .prop('checked', settings.bm25_use_corpus_idf === true)
        .on('change', function() {
            setSetting('bm25_use_corpus_idf', $(this).prop('checked'), { immediate: true });
        });

    // ========== Hybrid Search Settings ==========

    // Fusion method selector
    $('#VectFox_hybrid_fusion_method')
        .val(settings.hybrid_fusion_method || 'rrf')
        .on('change', function() {
            const method = String($(this).val());
            setSetting('hybrid_fusion_method', method, { immediate: true });
            log.lifecycle(`VectFox: Hybrid fusion method changed to ${method}`);
        });
    // Vector weight slider
    $('#VectFox_hybrid_vector_weight')
        .val(settings.hybrid_vector_weight ?? 0.5)
        .on('input change', function(e) {
            const value = parseFloat($(this).val());
            const safeValue = isNaN(value) ? 0.5 : value;
            $('#VectFox_hybrid_vector_weight_value').text(safeValue.toFixed(1));
            setSetting('hybrid_vector_weight', safeValue, { immediate: e.type === 'change' });
        });
    $('#VectFox_hybrid_vector_weight_value').text((settings.hybrid_vector_weight ?? 0.5).toFixed(1));

    // Text weight slider
    $('#VectFox_hybrid_text_weight')
        .val(settings.hybrid_text_weight ?? 0.5)
        .on('input change', function(e) {
            const value = parseFloat($(this).val());
            const safeValue = isNaN(value) ? 0.5 : value;
            $('#VectFox_hybrid_text_weight_value').text(safeValue.toFixed(1));
            setSetting('hybrid_text_weight', safeValue, { immediate: e.type === 'change' });
        });
    $('#VectFox_hybrid_text_weight_value').text((settings.hybrid_text_weight ?? 0.5).toFixed(1));

    // RRF K constant slider
    $('#VectFox_hybrid_rrf_k')
        .val(settings.hybrid_rrf_k || 60)
        .on('input change', function(e) {
            const value = parseInt($(this).val(), 10);
            const safeValue = isNaN(value) ? 60 : value;
            $('#VectFox_hybrid_rrf_k_value').text(safeValue);
            setSetting('hybrid_rrf_k', safeValue, { immediate: e.type === 'change' });
        });
    $('#VectFox_hybrid_rrf_k_value').text(settings.hybrid_rrf_k || 60);


    // Query depth (how many recent messages to include in search query)
    $('#VectFox_query_depth')
        .val(settings.query || 3)
        .on('input change', function(e) {
            const value = parseInt($(this).val(), 10);
            const safeValue = isNaN(value) ? 3 : value;
            $('#VectFox_query_depth_value').text(safeValue);
            setSetting('query', safeValue, { immediate: e.type === 'change' });
        });
    $('#VectFox_query_depth_value').text(settings.query || 3);

    // Top K - number of results retrieved per collection (top-K)
    _bindNumberField('#VectFox_topk', 'top_k', {
        fallback: 6,
        min: 1,
        initialValue: (settings.top_k ?? 6) || 6,
    });

    // Max Injected - overall limit on injected ChunkBase chunks (0 = no limit)
    _bindNumberField('#VectFox_max_injected_chunks', 'max_injected_chunks', {
        fallback: 12,
        min: 0,
        initialValue: settings.max_injected_chunks ?? 12,
    });

    // Auto-Sync independent window turns + Inject Last N Turn Summary
    const _renderAutoSyncWindowLabels = (turns) => {
        $('#VectFox_eventbase_autosync_window_turns_val').text(turns);
    };

    const _applyLastNLock = (enabled) => {
        const $slider = $('#VectFox_eventbase_autosync_window_turns');
        if (enabled) {
            if (getSettings().eventbase_autosync_window_turns !== 1) {
                setSetting('eventbase_autosync_window_turns', 1, { immediate: true });
            }
            $slider.val(1).prop('disabled', true);
            _renderAutoSyncWindowLabels(1);
            $('#VectFox_autosync_window_hint').text('Always 1 while "Always add recent events" is on.');
        } else {
            $slider.prop('disabled', false);
            const turns = Math.max(1, Math.min(20, Number(getSettings().eventbase_autosync_window_turns) || 1));
            $slider.val(turns);
            _renderAutoSyncWindowLabels(turns);
            $('#VectFox_autosync_window_hint').text('A turn is your message and the reply.');
        }
    };

    const _initTurns = Math.max(1, Math.min(20, Number(settings.eventbase_autosync_window_turns) || 1));
    $('#VectFox_eventbase_autosync_window_turns')
        .val(_initTurns)
        .on('input', function() {
            const val = Math.max(1, Math.min(20, parseInt($(this).val(), 10) || 1));
            _renderAutoSyncWindowLabels(val);
        })
        .on('change', async function() {
            const prev = Math.max(1, Math.min(20, Number(getSettings().eventbase_autosync_window_turns) || 1));
            const val = Math.max(1, Math.min(20, parseInt($(this).val(), 10) || 1));
            const live = setSetting('eventbase_autosync_window_turns', val, { immediate: true });
            _renderAutoSyncWindowLabels(val);
            if (prev !== val) {
                try {
                    const { stampAutoSyncMarker } = await import('../core/eventbase-store.js');
                    const { getChatUUID } = await import('../core/collection-ids.js');
                    const uuid = getChatUUID();
                    if (uuid) await stampAutoSyncMarker(uuid, live);
                } catch (err) {
                    log.warn('VectFox: Failed to re-stamp auto-sync marker on window change:', err?.message || err);
                }
            }
        });
    _renderAutoSyncWindowLabels(_initTurns);

    const _initLastNCount = Math.max(1, Math.min(30, Number(settings.eventbase_inject_last_n_count) || 10));
    $('#VectFox_eventbase_inject_last_n_count')
        .val(_initLastNCount)
        .on('input change', function(e) {
            const val = Math.max(1, Math.min(30, parseInt($(this).val(), 10) || 10));
            $('#VectFox_eventbase_inject_last_n_count_val').text(val);
            setSetting('eventbase_inject_last_n_count', val, { immediate: e.type === 'change' });
        });
    $('#VectFox_eventbase_inject_last_n_count_val').text(_initLastNCount);

    $('#VectFox_eventbase_inject_last_n_enabled')
        .prop('checked', settings.eventbase_inject_last_n_enabled === true)
        .on('change', function() {
            const enabled = $(this).prop('checked');
            setSetting('eventbase_inject_last_n_enabled', enabled, { immediate: true });
            _applyLastNLock(enabled);
        });
    _applyLastNLock(settings.eventbase_inject_last_n_enabled === true);

    // Auto-sync popup toggle
    $('#VectFox_autosync_popup')
        .prop('checked', settings.eventbase_autosync_popup !== false)
        .on('change', function() {
            setSetting('eventbase_autosync_popup', $(this).prop('checked'), { immediate: true });
        });

    // Auto-sync progress modal toggle (default: hidden)
    $('#VectFox_autosync_show_progress_modal')
        .prop('checked', settings.autosync_show_progress_modal === true)
        .on('change', function() {
            setSetting('autosync_show_progress_modal', $(this).prop('checked'), { immediate: true });
        });

    // Retrieval popups
    $('#VectFox_retrieval_popup_on_start')
        .prop('checked', settings.retrieval_popup_on_start || false)
        .on('change', function() {
            setSetting('retrieval_popup_on_start', $(this).prop('checked'), { immediate: true });
        });

    $('#VectFox_retrieval_popup_on_result')
        .prop('checked', settings.retrieval_popup_on_result || false)
        .on('change', function() {
            setSetting('retrieval_popup_on_result', $(this).prop('checked'), { immediate: true });
        });

    // World Info Integration settings
    $('#VectFox_enabled_world_info')
        .prop('checked', settings.enabled_world_info || false)
        .on('change', async function() {
            const enabled = $(this).prop('checked');
            const $checkbox = $(this);

            // Single source of truth — getCollectionListing handles superadmin
            // bypass + creatorHandle ownership + isActive lock-state check.
            const ownLorebookEntries = getCollectionListing(getSettings())
                .filter(e => e.isOwn && e.collectionId.startsWith('vf_lorebook_'));

            const chatId = getCurrentChatId();
            const { removeCollectionLock, removeCollectionCharacterLock, getCharacterLockKey } = await import('../core/collection-metadata.js');
            const characterId = getCharacterLockKey(getContext());

            if (enabled) {
                if (ownLorebookEntries.length === 0) {
                    $checkbox.prop('checked', false);
                    toastr.info('Vectorize a lorebook first to use Semantic WI Activation');
                    openContentVectorizer('lorebook');
                    return;
                }

                const hasActive = ownLorebookEntries.some(e => e.isActive);
                if (!hasActive) {
                    $checkbox.prop('checked', false);
                    toastr.info('Activate a lorebook here by clicking "Use here" in Database Browser');
                    openDatabaseBrowser({ typeFilter: 'lorebook' });
                    return;
                }
            } else {
                // Uncheck clears whichever lock(s) (chat or character) are making each
                // active own-persona lorebook active for this context.
                let removed = 0;
                for (const e of ownLorebookEntries) {
                    if (!e.isActive) continue;
                    const lockKey = e.registryKey || e.collectionId;
                    if (chatId) {
                        removeCollectionLock(lockKey, chatId);
                        removed++;
                    }
                    if (characterId) {
                        removeCollectionCharacterLock(lockKey, String(characterId));
                        removed++;
                    }
                }
                if (removed > 0) {
                    document.dispatchEvent(new CustomEvent('vectfox:collections-updated'));
                }
            }

            setSetting('enabled_world_info', enabled, { immediate: true });
        });

    _bindNumberField('#VectFox_world_info_threshold', 'world_info_threshold', {
        fallback: 0.3,
        min: 0,
        max: 1,
        parse: (raw) => parseFloat(raw),
        initialValue: settings.world_info_threshold ?? 0.3,
    });

    _bindNumberField('#VectFox_world_info_top_k', 'world_info_top_k', {
        fallback: 3,
        min: 1,
        max: 20,
        initialValue: settings.world_info_top_k ?? 3,
    });

    _bindNumberField('#VectFox_world_info_query_depth', 'world_info_query_depth', {
        fallback: 3,
        min: 1,
        max: 10,
        initialValue: settings.world_info_query_depth ?? 3,
    });

    _bindNumberField('#VectFox_world_info_max_tokens_inject', 'world_info_max_tokens_inject', {
        fallback: 1500,
        min: 0,
        max: 32000,
        initialValue: settings.world_info_max_tokens_inject ?? 1500,
    });

    $('#VectFox_world_info_respect_entry_disable')
        .prop('checked', settings.world_info_respect_entry_disable !== false)
        .on('change', function() {
            setSetting('world_info_respect_entry_disable', $(this).prop('checked'), { immediate: true });
        });

    $('#VectFox_world_info_retrieval_popup')
        .prop('checked', settings.world_info_retrieval_popup === true)
        .on('change', function() {
            setSetting('world_info_retrieval_popup', $(this).prop('checked'), { immediate: true });
        });

    // Custom stopwords
    $('#VectFox_custom_stopwords')
        .val(settings.custom_stopwords || '')
        .on('input change', function(e) {
            setSetting('custom_stopwords', $(this).val(), { immediate: e.type === 'change' });
        });

    // CJK tokenizer mode selector
    $('#VectFox_cjk_tokenizer_mode')
        .val(settings.cjk_tokenizer_mode || CJK_TOKENIZER_MODES.intl)
        .on('change', async function() {
            const mode = String($(this).val());
            setCjkTokenizerMode(mode);
            setSetting('cjk_tokenizer_mode', mode, { immediate: true });

            if (mode === CJK_TOKENIZER_MODES.jieba) {
                const ok = await ensureJiebaTokenizerLoaded();
                if (!ok) {
                    toastr.warning('Simplified Chinese Jieba tokenizer failed to load. Falling back to Intl.Segmenter.', 'VectFox CJK');
                }
            }

            if (mode === CJK_TOKENIZER_MODES.jieba_tw) {
                toastr.info('Loading Traditional Chinese dictionary (~2–5 MB)...', 'VectFox CJK');
                const ok = await ensureJiebaTwLoaded();
                if (ok) {
                    toastr.success('Traditional Chinese Jieba tokenizer ready.', 'VectFox CJK');
                } else {
                    toastr.warning('Traditional Chinese Jieba tokenizer failed to load. Falling back to Intl.Segmenter.', 'VectFox CJK');
                }
            }
        });

    refreshWIStatus();
    document.addEventListener('vectfox:collections-updated', refreshWIStatus);
    eventSource.on(event_types.CHAT_CHANGED, refreshWIStatus);

    // Chat auto-sync UI also follows the same events: collection list changes
    // (e.g. chat just got vectorized) and chat-changed shift the state.
    const _refreshAutoSync = () => refreshAutoSyncCheckbox(getSettings());
    document.addEventListener('vectfox:collections-updated', _refreshAutoSync);
    document.addEventListener('vectfox:eventbase-synced', _refreshAutoSync);

    // Debug buttons: Test semantic WI and dump registry
    $('#VectFox_wi_test_btn').on('click', async function() {
        try {
            const raw = $('#VectFox_wi_test_input').val() || '';
            const recentMessages = raw.split('\n').map(s => s.trim()).filter(Boolean);
            const activeEntries = [];
            const cfg = extension_settings?.vectfox || settings;

            log.trace('VectFox: Running semantic WI test with messages:', recentMessages);

            // Primary: use initialized hooks if available
            if (window.VectFox_WorldInfo && typeof window.VectFox_WorldInfo.getSemanticEntries === 'function') {
                const entries = await window.VectFox_WorldInfo.getSemanticEntries(recentMessages, activeEntries, cfg);
                log.trace('VectFox: Semantic WI test results (via window hooks):', entries);
                if (cfg.world_info_retrieval_popup) toastr.info(`Semantic WI test completed - ${entries.length} entries (see console)`);

                // If no entries found, provide extended diagnostics to help debug
                if (!entries || entries.length === 0) {
                    try {
                        log.trace('VectFox: No semantic entries — dumping registry and per-collection query info...');
                        const registry = getCollectionRegistry();
                        log.trace('VectFox: Collection registry:', registry);

                        const coreApi = await import('../core/core-vector-api.js');
                        const metaMod = await import('../core/collection-metadata.js');

                        for (const registryKey of registry) {
                            let collKey = registryKey;
                            try {
                                collKey = parseRegistryKey(registryKey).collectionId;
                                if (!collKey.startsWith('vf_lorebook_')) continue; // focus on lorebooks
                                const meta = metaMod.getCollectionMeta(collKey);
                                log.trace(`VectFox: Collection meta for ${collKey}:`, meta);

                                // Check saved hashes (true=include metadata)
                                if (coreApi.getSavedHashes) {
                                    try {
                                        const saved = await coreApi.getSavedHashes(collKey, cfg, true);
                                        log.trace(`VectFox: getSavedHashes for ${collKey}:`, saved && saved.hashes ? saved.hashes.length + ' hashes' : saved);
                                    } catch (hErr) {
                                        log.warn(`VectFox: getSavedHashes failed for ${collKey}:`, hErr.message);
                                    }
                                }

                                // Run a direct vector query against this collection
                                const diagQueryText = recentMessages.join('\n');
                                if (!diagQueryText.trim()) {
                                    log.trace(`VectFox: skipping queryCollection for ${collKey} — no test messages provided`);
                                } else {
                                    try {
                                        const qres = await coreApi.queryCollection(collKey, diagQueryText, cfg.world_info_top_k || 3, cfg);
                                        log.trace(`VectFox: queryCollection result for ${collKey}:`, qres);
                                    } catch (qErr) {
                                        log.warn(`VectFox: queryCollection failed for ${collKey}:`, qErr.message);
                                    }
                                }
                            } catch (inner) {
                                log.warn('VectFox: Error inspecting collection', collKey, inner.message);
                            }
                        }

                        if (cfg.world_info_retrieval_popup) toastr.info('Extended WI diagnostics written to console (registry + per-collection queries)');
                    } catch (diagErr) {
                        log.error('VectFox: Failed to run extended WI diagnostics', diagErr);
                        toastr.error('Failed to run WI diagnostics: ' + (diagErr.message || diagErr));
                    }
                }

                return;
            }

            // Fallback: try dynamic import of module (in case initialization order differed)
            try {
                const mod = await import('../core/world-info-integration.js');
                const fn = mod.getSemanticWorldInfoEntries || mod.getSemanticEntries || mod.default;
                if (!fn || typeof fn !== 'function') {
                    throw new Error('WorldInfo module does not export a usable function');
                }
                const entries = await fn(recentMessages, activeEntries, cfg);
                log.trace('VectFox: Semantic WI test results (via dynamic import):', entries);
                if (cfg.world_info_retrieval_popup) toastr.info(`Semantic WI test completed - ${entries.length} entries (see console)`);
                return;
            } catch (impErr) {
                log.warn('VectFox: Dynamic import fallback failed:', impErr.message);
                toastr.error('VectFox: WorldInfo hooks not initialized and dynamic import failed: ' + impErr.message);
                return;
            }

        } catch (e) {
            log.error('VectFox: Semantic WI test failed', e);
            try { toastr.error('Semantic WI test failed: ' + (e.message || String(e))); } catch (_) {}
        }
    });

    $('#VectFox_wi_dump_registry').on('click', function() {
        try {
            const registry = getCollectionRegistry();
            log.trace('VectFox: Collection registry dump:', registry);
            toastr.info(`Collection registry dumped to console (${registry.length} items)`);
        } catch (e) {
            log.error('VectFox: Failed to dump registry', e);
            toastr.error('Failed to dump registry: ' + e.message);
        }
    });

    // Apply first semantic hit to ST World Info (best-effort)
    $('#VectFox_wi_apply_first').on('click', async function() {
        try {
            const raw = $('#VectFox_wi_test_input').val() || '';
            const recentMessages = raw.split('\n').map(s => s.trim()).filter(Boolean);
            const cfg = extension_settings?.vectfox || settings;

            if (!window.VectFox_WorldInfo || !window.VectFox_WorldInfo.getSemanticEntries) {
                toastr.error('VectFox: WorldInfo hooks not initialized');
                return;
            }

            const entries = await window.VectFox_WorldInfo.getSemanticEntries(recentMessages, [], cfg);
            if (!entries || entries.length === 0) {
                toastr.info('No semantic entries found');
                return;
            }

            const first = entries[0];
            log.trace('VectFox: Applying semantic WI entry:', first);

            // Best-effort: try importing ST's world-info module and invoking common APIs
            let applied = false;
            try {
                const worldInfo = await import('../../../../world-info.js');
                // Try common function names
                const candidates = ['applyWorldInfoEntries', 'activateEntries', 'setActiveEntries', 'activateWorldInfoEntries'];
                for (const name of candidates) {
                    if (worldInfo[name] && typeof worldInfo[name] === 'function') {
                        await worldInfo[name]([first]);
                        applied = true;
                        log.trace(`VectFox: Applied via world-info.${name}`);
                        break;
                    }
                }
            } catch (e) {
                log.trace('VectFox: world-info import failed or method not found', e);
            }

            // Try global window API fallbacks
            if (!applied) {
                const fallbackCandidates = [
                    window.applyWorldInfoEntries,
                    window.activateWorldInfoEntries,
                    window.setActiveWorldInfoEntries
                ];
                for (const fn of fallbackCandidates) {
                    if (fn && typeof fn === 'function') {
                        try {
                            await fn([first]);
                            applied = true;
                            log.trace('VectFox: Applied via global fallback function');
                            break;
                        } catch (e) {
                            log.trace('VectFox: fallback apply failed', e);
                        }
                    }
                }
            }

            if (applied) {
                toastr.success('Semantic WI entry applied (best-effort)');
                return;
            }

            // Final fallback: copy content to clipboard and instruct user
            const text = first.content || (Array.isArray(first.key) ? first.key.join(', ') : String(first.key));
            try {
                await navigator.clipboard.writeText(text);
                toastr.info('Semantic entry copied to clipboard. Paste into World Info editor to activate.');
            } catch (e) {
                log.warn('VectFox: Clipboard write failed, showing content in console');
                log.trace('Semantic entry content:', text);
                toastr.info('Semantic entry logged to console. Paste into World Info editor to activate.');
            }

        } catch (e) {
            log.error('VectFox: Apply semantic WI failed', e);
            toastr.error('Failed to apply semantic WI entry: ' + e.message);
        }
    });

    // Injection position (where chunks appear in prompt)
    $('#VectFox_injection_position')
        .val(settings.position ?? 0)
        .on('change', function() {
            const value = parseInt($(this).val(), 10);
            setSetting('position', value, { immediate: true });
        });
    // Injection depth (for in-chat position)
    $('#VectFox_injection_depth')
        .val(settings.depth ?? 2)
        .on('input change', function(e) {
            const value = parseInt($(this).val(), 10);
            const safeValue = isNaN(value) ? 2 : value;
            $('#VectFox_injection_depth_value').text(safeValue);
            setSetting('depth', safeValue, { immediate: e.type === 'change' });
        });
    $('#VectFox_injection_depth_value').text(settings.depth ?? 2);

    // RAG Context settings
    $('#VectFox_rag_context')
        .val(settings.rag_context || '')
        .on('input change', function(e) {
            setSetting('rag_context', $(this).val(), { immediate: e.type === 'change' });
        });

    $('#VectFox_rag_xml_tag')
        .val(settings.rag_xml_tag || '')
        .on('input change', function(e) {
            // Sanitize: only allow alphanumeric, underscore, hyphen
            const sanitized = $(this).val().replace(/[^a-zA-Z0-9_-]/g, '');
            $(this).val(sanitized);
            setSetting('rag_xml_tag', sanitized, { immediate: e.type === 'change' });
        });

    // Provider-specific settings

    // Ollama alternative endpoint
    $('#VectFox_ollama_use_alt_endpoint')
        .prop('checked', settings.ollama_use_alt_endpoint)
        .on('input change', function() {
            const checked = $(this).prop('checked');
            setSetting('ollama_use_alt_endpoint', checked, { immediate: true });
        });

    $('#VectFox_ollama_alt_endpoint_url')
        .val(settings.ollama_alt_endpoint_url)
        .on('input change', function(e) {
            setSetting('ollama_alt_endpoint_url', String($(this).val()), { immediate: e.type === 'change' });
        });

    // Ollama API key input removed 2026-05-26: ST itself has no SECRET_KEYS.OLLAMA
    // slot and no getOllamaHeaders function in additional-headers.js. Calls to
    // setAdditionalHeadersByType(headers, TEXTGEN_TYPES.OLLAMA, ...) inside
    // ST's ollama-vectors.js are silent no-ops — ST never sends an Authorization
    // header to Ollama. VectFox's old plaintext settings.ollama_api_key was
    // therefore dead code on both sides. Field is dropped entirely; migration
    // deletes any leftover plaintext from settings.json (see api-keys.js).
    // Users who need authed Ollama (rare — Ollama is typically LAN no-auth)
    // should configure auth at their reverse proxy.

    // vLLM alternative endpoint
    $('#VectFox_vllm_use_alt_endpoint')
        .prop('checked', settings.vllm_use_alt_endpoint)
        .on('input change', function() {
            const checked = $(this).prop('checked');
            setSetting('vllm_use_alt_endpoint', checked, { immediate: true });
        });

    $('#VectFox_vllm_alt_endpoint_url')
        .val(settings.vllm_alt_endpoint_url)
        .on('input change', function(e) {
            setSetting('vllm_alt_endpoint_url', String($(this).val()), { immediate: e.type === 'change' });
        });

    // Ollama model
    $('#VectFox_ollama_model')
        .val(settings.ollama_model)
        .on('input change', function(e) {
            setSetting('ollama_model', String($(this).val()), { immediate: e.type === 'change' });
        });

    $('#VectFox_ollama_keep')
        .prop('checked', settings.ollama_keep)
        .on('input change', function() {
            setSetting('ollama_keep', $(this).prop('checked'), { immediate: true });
        });

    // ─── Logging (core/log.js) ──────────────────────────────────────────
    // Verbosity dropdown — single noise floor, drives all gated log.* calls
    // (the 22 Phase-1 sites). Plus the raw_llm domain deep-dive, the one domain
    // whose read site is migrated (eventbase-extractor.js). No backward-compat
    // shim: the old verbosity gate flags are not read (user decision 2026-05-30).
    // The remaining domain deep-dives (qdrant / standard / injection / rerank)
    // ship in Phase 2 when their read sites migrate — until then their old
    // checkboxes below (Injection / Qdrant / Compare re-rank) stay on the old
    // flags so they keep working.
    const _ensureDebugDomain = (target = getSettings()) => {
        if (!target.debug_domain || typeof target.debug_domain !== 'object') {
            target.debug_domain = {};
        }
        return target.debug_domain;
    };

    $('#VectFox_debug_verbosity')
        .val(settings.debug_verbosity || 'off')
        .on('change', function() {
            setSetting('debug_verbosity', $(this).val(), { immediate: true });
        });

    // Raw LLM reply domain deep-dive → settings.debug_domain.raw_llm
    $('#VectFox_debug_domain_raw_llm')
        .prop('checked', _ensureDebugDomain(settings).raw_llm === true)
        .on('change', function() {
            const checked = $(this).prop('checked');
            mutateSettings((live) => {
                _ensureDebugDomain(live).raw_llm = checked;
            }, { immediate: true });
        });

    // Injection debug toggle — drives debug_domain.injection, the unified
    // log.domain('injection') gate for BOTH ChunkBase (chunk-injection.js)
    // and EventBase (eventbase-workflow.js) injection diagnostics.
    $('#VectFox_injection_debug_logging')
        .prop('checked', settings.debug_domain?.injection || false)
        .on('change', function() {
            const checked = $(this).prop('checked');
            mutateSettings((live) => {
                _ensureDebugDomain(live).injection = checked;
            }, { immediate: true });
        });

    // Serial / pipelined toggle. Checkbox CHECKED == disable_pipeline == serial.
    // Default to unchecked when the setting is unset (matches the read-site
    // semantics in eventbase-workflow.js: `... === true` means only explicit
    // true is serial). Fresh installs get pipelined mode (the new default).
    $('#VectFox_eventbase_disable_pipeline')
        .prop('checked', settings.eventbase_disable_pipeline ?? false)
        .on('change', function() {
            setSetting('eventbase_disable_pipeline', $(this).prop('checked'), { immediate: true });
        });

    // Group embedding-call toggle (default unchecked = parallel-split per item).
    // Checked = legacy batched POST. Path-agnostic — affects both EventBase ingestion
    // and document vectorization via the shared insertVectorItems entry point.
    // It is with the embedding model, because that is the setting's actual scope.
    // Skipped automatically for local providers (Ollama uses batch=1 per item;
    // rate-limit forces serial via dynamicRateLimiter).
    $('#VectFox_vector_group_embedding_call')
        .prop('checked', !!settings.vector_group_embedding_call)
        .on('change', function() {
            setSetting('vector_group_embedding_call', $(this).prop('checked'), { immediate: true });
        });

    // Hedge toggle — boolean UI maps to a millisecond threshold so power users can tune
    // via devtools without code changes. Checked → 20000ms (vetted default). Unchecked → 0
    // (off). The actual hedge logic lives in core-vector-api.js callWithHedge(); the gating
    // in insertVectorItems skips local providers regardless of this checkbox.
    const HEDGE_DEFAULT_THRESHOLD_MS = 20000;
    $('#VectFox_vector_hedge_enabled')
        .prop('checked', (Number(settings.vector_hedge_after_ms) || 0) > 0)
        .on('change', function() {
            setSetting('vector_hedge_after_ms', $(this).prop('checked') ? HEDGE_DEFAULT_THRESHOLD_MS : 0, { immediate: true });
        });

    // EventBase native rerank toggle (A3 / Qdrant only).
    $('#VectFox_eventbase_native_rerank')
        .prop('checked', !!settings.eventbase_native_rerank)
        .on('change', function() {
            setSetting('eventbase_native_rerank', $(this).prop('checked'), { immediate: true });
        });

    // ── EventBase settings ──────────────────────────────────────────────────

    // Helper: normalize re-rank weights to sum = 1.0
    const _normalizeRerankWeights = (target = getSettings()) => {
        const keys = ['rerank_w_cosine', 'rerank_w_importance', 'rerank_w_persist', 'rerank_w_recency'];
        const values = keys.map(k => parseFloat(target[`eventbase_${k}`]) || 0);
        const total = values.reduce((a, b) => a + b, 0);
        if (total === 0) return;
        keys.forEach((k, i) => {
            target[`eventbase_${k}`] = Math.round((values[i] / total) * 1000) / 1000;
            $(`#VectFox_eventbase_${k}`).val(target[`eventbase_${k}`]);
        });
    };

    // Range inputs with live label update
    const _bindEventBaseRange = (id, settingKey, labelId) => {
        const $el = $(`#VectFox_eventbase_${id}`);
        $el.val(settings[settingKey] ?? $el.attr('min') ?? 0)
            .on('input change', function(e) {
                const v = parseInt($(this).val(), 10);
                if (labelId) $(`#VectFox_eventbase_${labelId}_val`).text(v);
                setSetting(settingKey, v, { immediate: e.type === 'change' });
            });
        if (labelId) $(`#VectFox_eventbase_${labelId}_val`).text(settings[settingKey] ?? $el.val());
    };

    _bindEventBaseRange('min_importance_store', 'eventbase_min_importance_store', 'min_importance_store');
    _bindEventBaseRange('max_events_per_window', 'eventbase_max_events_per_window', 'max_events_per_window');
    _bindEventBaseRange('retrieval_top_k', 'eventbase_retrieval_top_k', 'retrieval_top_k');
    _bindEventBaseRange('retrieval_min_importance', 'eventbase_retrieval_min_importance', 'retrieval_min_importance');

    // Min similarity (relevance floor): a fraction, so not _bindEventBaseRange (integers).
    // Until the user or a preset sets it, it follows the embedding model ("auto").
    const _showMinSimilarity = () => {
        const s = getSettings();
        const v = resolveMinSimilarity(s);
        $('#VectFox_eventbase_min_similarity').val(v);
        $('#VectFox_eventbase_min_similarity_val')
            .text((v > 0 ? v.toFixed(2) : 'Off') + (s.eventbase_min_similarity == null ? ' (auto)' : ''));
    };
    $('#VectFox_eventbase_min_similarity')
        .on('input change', function(e) {
            const v = Math.max(0, Math.min(0.9, parseFloat($(this).val()) || 0));
            setSetting('eventbase_min_similarity', v, { immediate: e.type === 'change' });
            _showMinSimilarity();
        });
    _showMinSimilarity();
    // Delegated, so it runs after the handlers that save the provider or model.
    $('#VectFox_settings').on('input change', '#VectFox_source, #VectFox_openrouter_model, #VectFox_ollama_model, #VectFox_vllm_model', _showMinSimilarity);

    $('#VectFox_eventbase_injection_format')
        .val(settings.eventbase_injection_format || 'compact')
        .on('change', function() {
            setSetting('eventbase_injection_format', String($(this).val() || 'compact').toLowerCase(), { immediate: true });
        });

    // Number inputs (temperature, max_tokens, timeout_ms)
    const _bindEventBaseNumber = (id, settingKey) => {
        $(`#VectFox_eventbase_${id}`)
            .val(settings[settingKey] ?? '')
            .on('input change', function(e) {
                const raw = String($(this).val() ?? '').trim();
                if (raw === '') return;
                const v = parseFloat(raw);
                if (!isNaN(v)) {
                    setSetting(settingKey, v, { immediate: e.type === 'change' });
                }
            });
    };

    _bindEventBaseNumber('temperature', 'eventbase_temperature');
    _bindEventBaseNumber('max_tokens', 'eventbase_max_tokens');
    _bindEventBaseNumber('timeout_ms', 'eventbase_timeout_ms');

    // Re-rank weight inputs
    ['rerank_w_cosine', 'rerank_w_importance', 'rerank_w_persist', 'rerank_w_recency'].forEach(k => {
        $(`#VectFox_eventbase_${k}`)
            .val(settings[`eventbase_${k}`] ?? '')
            .on('change', function() {
                const v = parseFloat($(this).val());
                if (!isNaN(v) && v >= 0) {
                    mutateSettings((live) => {
                        live[`eventbase_${k}`] = v;
                        _normalizeRerankWeights(live);
                    }, { immediate: true });
                }
            });
    });

    // Grey out the Cosine weight input when vector scoring is unavailable
    // (Standard backend without the Similharity plugin always returns score=0
    // from the native /api/vector/query path — see backends/standard.js:438).
    // The saved value is preserved so it takes effect again when the plugin
    // is installed or the user switches to a backend with real vector scores.
    // The retrieval pipeline coerces cosine→0 in the same condition so the
    // remaining 3 weights renormalize to a full 1.0 — see eventbase-retrieval.js.
    _refreshCosineWeightAvailability = async function() {
        const $input = $('#VectFox_eventbase_rerank_w_cosine');
        const $warn  = $('#VectFox_eventbase_cosine_plugin_warning');
        if ($input.length === 0) return;
        const backend = getSettings().vector_backend || 'standard';
        const pluginUp = await checkPluginAvailable();
        const inactive = backend === 'standard' && !pluginUp;
        $input.prop('disabled', inactive);
        $warn.toggle(inactive);
    };
    _refreshCosineWeightAvailability();

    $('#VectFox_eventbase_reset_weights').on('click', function() {
        const keys = ['cosine', 'importance', 'persist', 'recency'].map(k => `eventbase_rerank_w_${k}`);
        const baseline = getBaseline(getSettings(), callbacks.defaults ?? {});
        const live = patchSettings(Object.fromEntries(keys.map(key => [key, baseline[key]])), { immediate: true });
        ['rerank_w_cosine', 'rerank_w_importance', 'rerank_w_persist', 'rerank_w_recency'].forEach(k => {
            $(`#VectFox_eventbase_${k}`).val(live[`eventbase_${k}`]);
        });
        toastr.success('The four weights are reset');
    });

    // Custom extraction prompt textarea — pre-fill with default if nothing saved.
    // The "default" is now localized via CJK Tokenizer Mode (intl / jieba /
    // jieba_tw / tiny_segmenter / korean / others). When no custom prompt has
    // been saved, we show the localized built-in so the user sees the variant
    // that will actually be sent at extraction time.
    (async () => {
        const { getEventBaseExtractionPrompt } = await import('../core/prompts-i18n.js');
        const live = getSettings();
        const saved = live.eventbase_custom_prompt || '';
        const mode = live.cjk_tokenizer_mode || 'intl';
        $('#VectFox_eventbase_custom_prompt').val(saved || getEventBaseExtractionPrompt(mode));
    })();

    $('#VectFox_eventbase_custom_prompt').on('input change', function(e) {
        setSetting('eventbase_custom_prompt', $(this).val(), { immediate: e.type === 'change' });
    });

    // Reset prompt to built-in default for the current CJK Tokenizer Mode.
    $('#VectFox_eventbase_prompt_reset').on('click', async function() {
        const { getEventBaseExtractionPrompt } = await import('../core/prompts-i18n.js');
        const mode = getSettings().cjk_tokenizer_mode || 'intl';
        setSetting('eventbase_custom_prompt', '', { immediate: true });
        $('#VectFox_eventbase_custom_prompt').val(getEventBaseExtractionPrompt(mode));
        toastr.success(`Extraction prompt reset to ${mode} default`, 'EventBase');
    });

    // When the user changes CJK Tokenizer Mode AND has no custom prompt saved,
    // re-fill the textarea with the new mode's localized default so the
    // displayed text matches what extraction will actually use. If the user
    // has a custom prompt, leave it alone — they explicitly customized it.
    $('#VectFox_cjk_tokenizer_mode').on('change.eventbasePromptSync', async function() {
        const live = getSettings();
        if (live.eventbase_custom_prompt && live.eventbase_custom_prompt.trim()) return;
        const { getEventBaseExtractionPrompt } = await import('../core/prompts-i18n.js');
        const mode = $(this).val() || 'intl';
        $('#VectFox_eventbase_custom_prompt').val(getEventBaseExtractionPrompt(mode));
    });

    // ── End EventBase settings ───────────────────────────────────────────────

    // vLLM model
    $('#VectFox_vllm_model')
        .val(settings.vllm_model)
        .on('input change', function(e) {
            setSetting('vllm_model', String($(this).val()), { immediate: e.type === 'change' });
        });

    // vLLM API key (embedding input) — dual-write to SECRET_KEYS.CUSTOM
    // (chat-side proxy) + SECRET_KEYS.VLLM (embedding-side proxy). Same
    // pattern as the Summarize and AgentMode inputs above. One shared key,
    // both ST slots. See core/api-keys.js header for the full rationale.
    const updateVllmKeyDisplay = () => {
        const savedKey = getCustomApiKey();
        if (savedKey) {
            const masked = savedKey.length > 4
                ? '*'.repeat(Math.min(savedKey.length - 4, 8)) + savedKey.slice(-4)
                : '*'.repeat(savedKey.length);
            $('#VectFox_vllm_api_key').attr('placeholder', `Key saved: ${masked} (shared with Main LLM + AgentMode)`);
        } else {
            $('#VectFox_vllm_api_key').attr('placeholder', 'Leave blank for local / no-auth (shared with Main LLM + AgentMode)');
        }
    };
    updateVllmKeyDisplay();
    $(document).on('vectfox:vllm-key-changed', updateVllmKeyDisplay);
    $('#VectFox_vllm_api_key').on('change', async function() {
        const value = String($(this).val()).trim();
        if (value) {
            const errors = [];
            try {
                await writeSecret(SECRET_KEYS.CUSTOM, value);
            } catch (err) {
                log.error('[VectFox] writeSecret(SECRET_KEYS.CUSTOM) failed:', err);
                errors.push('chat-side (CUSTOM)');
            }
            try {
                await writeSecret(SECRET_KEYS.VLLM, value);
            } catch (err) {
                log.error('[VectFox] writeSecret(SECRET_KEYS.VLLM) failed:', err);
                errors.push('embedding-side (VLLM)');
            }
            await readSecretState();
            if (errors.length === 0) {
                toastr.success('vLLM API key saved (shared across Embedding, Main LLM and AgentMode)');
            } else if (errors.length === 2) {
                toastr.error('Failed to save vLLM key to either slot — see console');
                return;
            } else {
                toastr.warning(`vLLM key partially saved — ${errors.join(', ')} write failed. See console.`);
            }
            $(this).val('');
            $(document).trigger('vectfox:vllm-key-changed');
        }
    });

    // OpenRouter model
    $('#VectFox_openrouter_model')
        .val(settings.openrouter_model)
        .on('input change', function(e) {
            setSetting('openrouter_model', String($(this).val()), { immediate: e.type === 'change' });
        });

    // "Choose" button — fetches OpenRouter model list, filters to embedding-likely models
    // Cached for the session to avoid re-fetching 600+ entries each click
    let _openrouterModelCache = null;
    $('#VectFox_openrouter_model_choose').on('click', async function() {
        const $btn = $(this);
        const $list = $('#VectFox_openrouter_model_list');
        const $input = $('#VectFox_openrouter_model');

        const originalHtml = $btn.html();
        $btn.prop('disabled', true).html('<i class="fa-solid fa-spinner fa-spin"></i> Loading…');

        try {
            if (!_openrouterModelCache) {
                // OpenRouter's /models endpoint is public — auth only personalizes
                // the response. getOpenRouterApiKey() returns a MASKED value
                // (see core/api-keys.js docstring), which would 401 if sent as
                // Bearer. Fetch unauthenticated; the global model list is fine
                // for the picker UI.
                const headers = { 'Content-Type': 'application/json' };
                // Embedding models use output_modalities=embeddings — not in the standard list
                const [embResp, allResp] = await Promise.all([
                    fetch('https://openrouter.ai/api/v1/models?output_modalities=embeddings', { method: 'GET', headers }),
                    fetch('https://openrouter.ai/api/v1/models', { method: 'GET', headers }),
                ]);
                const toEntry = m => ({ id: m.id, label: m.name ? `${m.id} — ${m.name}` : m.id });
                const embModels = embResp.ok ? (await embResp.json()).data?.map(toEntry) || [] : [];
                const allModels = allResp.ok ? (await allResp.json()).data?.map(toEntry) || [] : [];
                _openrouterModelCache = { embeddings: embModels, all: [...embModels, ...allModels] };
            }

            const { embeddings, all } = _openrouterModelCache;

            const renderList = (items, showingAll) => {
                if (!items.length) {
                    toastr.warning('No models matched the filter.');
                    return;
                }
                items.sort((a, b) => a.id.localeCompare(b.id));
                const currentValue = String($input.val() || '').trim();
                const toggleLabel = showingAll ? '— Showing all models · click to filter to embedding-only —' : '— Showing embedding models · click to show all —';
                const options = [`<option value="__toggle__">${toggleLabel}</option>`, '<option value="">— Select a model —</option>']
                    .concat(items.map(m => {
                        const selected = m.id === currentValue ? ' selected' : '';
                        const safeId = $('<div>').text(m.id).html();
                        const safeLabel = $('<div>').text(m.label).html();
                        return `<option value="${safeId}"${selected}>${safeLabel}</option>`;
                    }));
                $list.html(options.join('')).data('showing-all', showingAll).show();
            };

            // Default to embedding-only; if zero matches, fall back to all
            if (embeddings.length > 0) {
                renderList(embeddings, false);
                toastr.success(`Loaded ${embeddings.length} embedding models (${all.length} total available).`);
            } else {
                renderList(all, true);
                toastr.info(`No embedding-tagged models found — showing all ${all.length} models.`);
            }
        } catch (err) {
            log.error('[VectFox] OpenRouter model list fetch failed:', err);
            toastr.error(`Could not fetch model list: ${err?.message || err}`);
        } finally {
            $btn.prop('disabled', false).html(originalHtml);
        }
    });

    $('#VectFox_openrouter_model_list').on('change', function() {
        const $list = $(this);
        const value = String($list.val() || '').trim();

        // "__toggle__" pseudo-option toggles between embedding-only and all
        if (value === '__toggle__') {
            const showingAll = !!$list.data('showing-all');
            const cache = _openrouterModelCache || { embeddings: [], all: [] };
            const items = showingAll ? cache.embeddings : cache.all;
            items.sort((a, b) => a.id.localeCompare(b.id));
            const currentValue = String($('#VectFox_openrouter_model').val() || '').trim();
            const nextShowingAll = !showingAll;
            const toggleLabel = nextShowingAll ? '— Showing all models · click to filter to embedding-only —' : '— Showing embedding models · click to show all —';
            const options = [`<option value="__toggle__">${toggleLabel}</option>`, '<option value="">— Select a model —</option>']
                .concat(items.map(m => {
                    const selected = m.id === currentValue ? ' selected' : '';
                    const safeId = $('<div>').text(m.id).html();
                    const safeLabel = $('<div>').text(m.label).html();
                    return `<option value="${safeId}"${selected}>${safeLabel}</option>`;
                }));
            $list.html(options.join('')).data('showing-all', nextShowingAll);
            return;
        }

        if (!value) return;
        $('#VectFox_openrouter_model').val(value).trigger('input');
        $list.hide();
    });

    // OpenRouter API key (embedding input) — writes to SECRET_KEYS.OPENROUTER,
    // the shared slot used by ST's own Connection Profile and by VectFox's
    // Summarize + AgentMode inputs. See core/api-keys.js for the rationale.
    const updateOpenRouterKeyDisplay = () => {
        const savedKey = getOpenRouterApiKey();
        if (savedKey) {
            const masked = savedKey.length > 4
                ? '*'.repeat(Math.min(savedKey.length - 4, 8)) + savedKey.slice(-4)
                : '*'.repeat(savedKey.length);
            $('#VectFox_openrouter_apikey').attr('placeholder', `Key saved: ${masked} (shared with Main LLM + AgentMode)`);
        } else {
            $('#VectFox_openrouter_apikey').attr('placeholder', 'Paste OpenRouter key (shared with Main LLM + AgentMode)');
        }
    };
    updateOpenRouterKeyDisplay();
    $(document).on('vectfox:openrouter-key-changed', () => {
        updateOpenRouterKeyDisplay();
        _openrouterModelCache = null; // sibling-input save also invalidates the model picker cache
    });

    $('#VectFox_openrouter_apikey')
        .on('change', async function() {
            const value = String($(this).val()).trim();
            if (value) {
                try {
                    await writeSecret(SECRET_KEYS.OPENROUTER, value);
                    await readSecretState(); // refresh masked state for display
                } catch (err) {
                    log.error('[VectFox] writeSecret(SECRET_KEYS.OPENROUTER) failed:', err);
                    toastr.error('Failed to save OpenRouter key — see console');
                    return;
                }
                _openrouterModelCache = null;
                toastr.success('OpenRouter API key saved (shared across Embedding, Main LLM and AgentMode)');
                $(this).val('');
                $(document).trigger('vectfox:openrouter-key-changed');
            }
        });

    // Rate Limiting
    _bindNumberField('#VectFox_rate_limit_calls', 'rate_limit_calls', {
        fallback: 0,
        min: 0,
        initialValue: settings.rate_limit_calls || 0,
    });

    _bindNumberField('#VectFox_rate_limit_interval', 'rate_limit_interval', {
        fallback: 60,
        min: 1,
        initialValue: settings.rate_limit_interval || 60,
    });

    $('#VectFox_eventbase_debug_qdrant_backend')
        .prop('checked', !!(settings.debug_domain?.qdrant || settings.eventbase_debug_qdrant_backend))
        .on('change', function() {
            const checked = !!$(this).prop('checked');
            mutateSettings((live) => {
                if (!live.debug_domain || typeof live.debug_domain !== 'object') {
                    live.debug_domain = {};
                }
                live.debug_domain.qdrant = checked;
                delete live.eventbase_debug_qdrant_backend;
            }, { immediate: true });
        });

    // VEC-6: Insert Batch Size
    $('#VectFox_insert_batch_size')
        .val(settings.insert_batch_size || 32)
        .on('input change', function(e) {
            const value = parseInt($(this).val(), 10);
            const safeValue = isNaN(value) ? 32 : value;
            $('#VectFox_insert_batch_size_value').text(safeValue);
            setSetting('insert_batch_size', safeValue, { immediate: e.type === 'change' });
        });
    $('#VectFox_insert_batch_size_value').text(settings.insert_batch_size || 32);

    // Acronym glossary injection (Documents) — see core/glossary-extractor.js
    $('#VectFox_document_glossary_injection')
        .prop('checked', settings.document_glossary_injection !== false)
        .on('change', function() {
            setSetting('document_glossary_injection', $(this).prop('checked'), { immediate: true });
        });

    // Minimum chat length before injection starts
    _bindNumberField('#VectFox_min_chat_length', 'min_chat_length', {
        fallback: 0,
        min: 0,
        initialValue: settings.min_chat_length ?? 0,
    });

    // Action buttons
    $('#VectFox_vectorize_all').on('click', callbacks.onVectorizeAll);
    $('#VectFox_purge').on('click', callbacks.onPurge);
    $('#VectFox_cleanup_corrupted').on('click', callbacks.onCleanupCorrupted);
    $('#VectFox_run_diagnostics').on('click', callbacks.onRunDiagnostics);
    $('#VectFox_view_results').on('click', () => {
        openQueryTestModal();
    });
    $('#VectFox_search_debug').on('click', openSearchDebugModal);
    $('#VectFox_text_cleaning').on('click', () => {
        openTextCleaningManager();
    });
    $('#VectFox_reopen_progress').on('click', () => {
        if (!progressTracker.reopen()) {
            toastr.info('No active progress to show', 'VectFox');
        }
    });

    // Presets, memory amount and relevance change many settings at once.
    const _syncAdvancedControlsFromSettings = () => {
        const s = getSettings();
        $('#VectFox_eventbase_min_importance_store').val(s.eventbase_min_importance_store ?? 4);
        $('#VectFox_eventbase_min_importance_store_val').text(s.eventbase_min_importance_store ?? 4);
        $('#VectFox_eventbase_retrieval_top_k').val(s.eventbase_retrieval_top_k ?? 8);
        $('#VectFox_eventbase_retrieval_top_k_val').text(s.eventbase_retrieval_top_k ?? 8);
        _showMinSimilarity();
        $('#VectFox_eventbase_injection_format').val(s.eventbase_injection_format || 'compact');
        $('#VectFox_eventbase_rerank_w_cosine').val(s.eventbase_rerank_w_cosine ?? 0.65);
        $('#VectFox_eventbase_rerank_w_importance').val(s.eventbase_rerank_w_importance ?? 0.20);
        $('#VectFox_eventbase_rerank_w_persist').val(s.eventbase_rerank_w_persist ?? 0.00);
        $('#VectFox_eventbase_rerank_w_recency').val(s.eventbase_rerank_w_recency ?? 0.15);
        $('#VectFox_eventbase_anchor_boost').val(s.eventbase_anchor_boost ?? 0.15);
        $('#VectFox_eventbase_anchor_boost_val').text(Number(s.eventbase_anchor_boost ?? 0.15).toFixed(2));
        const dedupDepth = s.deduplication_depth ?? 6;
        $('#VectFox_deduplication_depth').val(dedupDepth);
        $('#VectFox_deduplication_depth_value').text(dedupDepth);
        const queryDepth = s.query ?? 3;
        $('#VectFox_query_depth').val(queryDepth);
        $('#VectFox_query_depth_value').text(queryDepth);
        $('#VectFox_topk').val(s.top_k ?? 6);
        $('#VectFox_max_injected_chunks').val(s.max_injected_chunks ?? 12);
        const scoreThresh = Number(s.score_threshold ?? 0.25);
        $('#VectFox_score_threshold').val(scoreThresh);
        $('#VectFox_threshold_value').text(scoreThresh.toFixed(2));
        $('#VectFox_world_info_top_k').val(s.world_info_top_k ?? 3);
        $('#VectFox_agentic_retrieval_enabled').prop('checked', !!s.agentic_retrieval_enabled);
        $('#VectFox_injection_position').val(s.position ?? 1);
        $('#VectFox_injection_depth').val(s.depth ?? 4);
        $('#VectFox_injection_depth_value').text(s.depth ?? 4);
        $('#VectFox_eventbase_dedup_window_gap').val(s.eventbase_dedup_window_gap ?? 10);
        $('#VectFox_eventbase_dedup_window_gap_val').text(s.eventbase_dedup_window_gap ?? 10);
        $('#VectFox_world_info_max_tokens_inject').val(s.world_info_max_tokens_inject ?? 1500);
        $('#VectFox_agentic_gate_enabled').prop('checked', s.agentic_gate_enabled !== false);
    };
    setControlSync(_syncAdvancedControlsFromSettings);
    refreshSettings();
}

// Store current diagnostic results for copy/filter functionality
let currentDiagnosticResults = null;
let currentDiagnosticFilter = 'all'; // 'all', 'pass', 'warning', 'fail'

/**
 * Shows diagnostics results in the results phase
 * @param {object} results - Diagnostics results object
 */
export function showDiagnosticsResults(results) {
    // Store results globally for copy/filter functionality
    currentDiagnosticResults = results;
    currentDiagnosticFilter = 'all';

    renderDiagnosticsContent(results, 'all');

    // Show results phase
    showDiagnosticsPhase('results');
}

/**
 * Renders diagnostic content with optional status filter
 * @param {object} results - Diagnostics results object
 * @param {string} filter - Filter: 'all', 'pass', 'warning', 'fail'
 */
function renderDiagnosticsContent(results, filter = 'all') {
    const output = $('#VectFox_diagnostics_content');
    output.empty();

    log.lifecycle('VectFox UI: Rendering diagnostics with results:', results);
    log.trace('VectFox UI: Version data received:', results.version);
    log.trace('VectFox UI: Extension version:', results.version?.extension);
    log.trace('VectFox UI: Plugin version:', results.version?.plugin);

    const statusIcons = {
        'pass': '<i class="fa-solid fa-circle-check" style="color: var(--vectfox-success);"></i>',
        'warning': '<i class="fa-solid fa-triangle-exclamation" style="color: var(--vectfox-warning);"></i>',
        'fail': '<i class="fa-solid fa-circle-xmark" style="color: var(--vectfox-danger);"></i>',
        'skipped': '<i class="fa-solid fa-circle-minus" style="color: var(--grey70, #aaa);"></i>'
    };

    const categoryTitles = {
        infrastructure: '<i class="fa-solid fa-server"></i> Infrastructure',
        configuration: '<i class="fa-solid fa-sliders"></i> Configuration',
        visualizer: '<i class="fa-solid fa-eye"></i> Visualizer',
        production: '<i class="fa-solid fa-vial"></i> Production Tests',
        console: '<i class="fa-solid fa-terminal"></i> Console Logs'
    };

    // Count stats
    const passCount = results.checks.filter(c => c.status === 'pass').length;
    const warnCount = results.checks.filter(c => c.status === 'warning').length;
    const failCount = results.checks.filter(c => c.status === 'fail').length;
    const fixableCount = results.checks.filter(c => c.fixable && (c.status === 'fail' || c.status === 'warning')).length;

    // Filter checks if needed
    const filterCheck = (check) => {
        if (filter === 'all') return true;
        return check.status === filter;
    };

    const renderChecks = (checks) => {
        const filteredChecks = checks.filter(filterCheck);
        if (filteredChecks.length === 0) {
            return '<div class="diagnostic-item-empty">No items match current filter</div>';
        }
        return filteredChecks.map(check => `
            <div class="diagnostic-item ${check.status}" data-fix-action="${check.fixAction || ''}" data-status="${check.status}">
                <div class="diagnostic-main">
                    <span class="diagnostic-icon">${statusIcons[check.status]}</span>
                    <span class="diagnostic-label">${check.name}</span>
                    <span class="diagnostic-message">${check.message}</span>
                </div>
                ${check.fixable ? `
                    <button class="diagnostic-fix-btn" data-fix-action="${check.fixAction}">
                        <i class="fa-solid fa-wrench"></i>
                        Fix
                    </button>
                ` : ''}
            </div>
        `).join('');
    };

    const html = `
        <!-- Version Info -->
        <div class="vectfox-diagnostics-version" style="padding: 10px 15px; background: var(--black30alpha, rgba(0, 0, 0, 0.3)); border-radius: 8px; margin-bottom: 15px; font-size: 0.9em; color: var(--grey70, #aaa);">
            <i class="fa-solid fa-info-circle"></i>
            <strong>Extension:</strong> v${results.version?.extension || 'Unknown'}
            <span style="margin: 0 10px;">•</span>
            <strong>Plugin:</strong> v${results.version?.plugin || 'Not installed'}
        </div>

        <!-- Summary Stats Bar (Clickable Filters) -->
        <div class="vectfox-diagnostics-stats">
            <div class="vectfox-diag-stat pass ${filter === 'pass' ? 'active' : ''}" data-filter="pass" title="Click to filter by passed">
                ${statusIcons.pass}
                <span class="vectfox-diag-stat-count">${passCount}</span>
                <span class="vectfox-diag-stat-label">Passed</span>
            </div>
            <div class="vectfox-diag-stat warning ${filter === 'warning' ? 'active' : ''}" data-filter="warning" title="Click to filter by warnings">
                ${statusIcons.warning}
                <span class="vectfox-diag-stat-count">${warnCount}</span>
                <span class="vectfox-diag-stat-label">Warnings</span>
            </div>
            <div class="vectfox-diag-stat fail ${filter === 'fail' ? 'active' : ''}" data-filter="fail" title="Click to filter by failed">
                ${statusIcons.fail}
                <span class="vectfox-diag-stat-count">${failCount}</span>
                <span class="vectfox-diag-stat-label">Failed</span>
            </div>
        </div>

        ${filter !== 'all' ? `
            <div class="vectfox-diag-filter-notice">
                <span>Showing only: <strong>${filter}</strong></span>
                <button class="vectfox-diag-clear-filter" data-filter="all">
                    <i class="fa-solid fa-times"></i> Show All
                </button>
            </div>
        ` : ''}

        ${Object.entries(results.categories).map(([category, checks]) => {
            if (checks.length === 0) return '';

            // Category-level stats
            const catPass = checks.filter(c => c.status === 'pass').length;
            const catWarn = checks.filter(c => c.status === 'warning').length;
            const catFail = checks.filter(c => c.status === 'fail').length;
            const catTotal = checks.length;
            const filteredCount = checks.filter(filterCheck).length;

            // Don't show category if all items filtered out
            if (filter !== 'all' && filteredCount === 0) return '';

            return `
                <div class="diagnostic-category" data-category="${category}">
                    <div class="diagnostic-category-header" data-collapsed="false">
                        <h4 class="diagnostic-category-title">
                            <span class="diagnostic-category-collapse-icon">
                                <i class="fa-solid fa-chevron-down"></i>
                            </span>
                            ${categoryTitles[category] || `<i class="fa-solid fa-folder"></i> ${category}`}
                        </h4>
                        <div class="diagnostic-category-stats">
                            <span class="diag-cat-stat pass" title="Passed">${catPass}</span>
                            <span class="diag-cat-stat warning" title="Warnings">${catWarn}</span>
                            <span class="diag-cat-stat fail" title="Failed">${catFail}</span>
                        </div>
                    </div>
                    <div class="diagnostic-category-content">
                        <div class="vectfox-diagnostics">
                            ${renderChecks(checks)}
                        </div>
                    </div>
                </div>
            `;
        }).join('')}
    `;

    output.html(html);

    // Update title based on results
    const titleText = results.overall === 'healthy'
        ? 'All Checks Passed!'
        : results.overall === 'warnings'
            ? 'Completed with Warnings'
            : 'Issues Found';
    $('#VectFox_diagnostics_title').text(titleText);

    // Show/hide Fix All button based on fixable issues
    if (fixableCount > 0) {
        $('#VectFox_diag_fix_all')
            .show()
            .html(`<i class="fa-solid fa-wand-magic-sparkles"></i> Fix All (${fixableCount})`)
            .off('click')
            .on('click', function() {
                handleFixAll(results.checks);
            });
    } else {
        $('#VectFox_diag_fix_all').hide();
    }

    // Bind filter click handlers on stat boxes
    $('.vectfox-diag-stat').off('click').on('click', function() {
        const clickedFilter = $(this).data('filter');
        // Toggle: if already active, show all; otherwise apply filter
        if (currentDiagnosticFilter === clickedFilter) {
            currentDiagnosticFilter = 'all';
        } else {
            currentDiagnosticFilter = clickedFilter;
        }
        renderDiagnosticsContent(currentDiagnosticResults, currentDiagnosticFilter);
    });

    // Bind clear filter button
    $('.vectfox-diag-clear-filter').off('click').on('click', function() {
        currentDiagnosticFilter = 'all';
        renderDiagnosticsContent(currentDiagnosticResults, 'all');
    });

    // Bind category collapse handlers
    $('.diagnostic-category-header').off('click').on('click', function() {
        const $header = $(this);
        const $content = $header.next('.diagnostic-category-content');
        const isCollapsed = $header.attr('data-collapsed') === 'true';

        if (isCollapsed) {
            $content.slideDown(200);
            $header.attr('data-collapsed', 'false');
            $header.find('.diagnostic-category-collapse-icon i').removeClass('fa-chevron-right').addClass('fa-chevron-down');
        } else {
            $content.slideUp(200);
            $header.attr('data-collapsed', 'true');
            $header.find('.diagnostic-category-collapse-icon i').removeClass('fa-chevron-down').addClass('fa-chevron-right');
        }
    });

    // Bind individual fix button click handlers
    $('.diagnostic-fix-btn').off('click').on('click', function(e) {
        e.stopPropagation();
        const action = $(this).data('fix-action');
        handleDiagnosticFix(action);
        // Mark this item as fixed visually
        $(this).closest('.diagnostic-item')
            .removeClass('fail warning')
            .addClass('pass')
            .find('.diagnostic-icon').html(statusIcons.pass);
        $(this).fadeOut(200);
    });

    // Bind copy button
    $('#VectFox_diag_copy').off('click').on('click', function() {
        copyDiagnosticsReport(currentDiagnosticResults);
    });
}

/**
 * Generates and copies a nicely formatted diagnostics report
 * Respects the current filter selection
 * @param {object} results - Diagnostics results object
 */
function copyDiagnosticsReport(results) {
    if (!results) {
        toastr.warning('No diagnostic results to copy');
        return;
    }

    const filter = currentDiagnosticFilter;
    const isFiltered = filter !== 'all';

    // Filter checks if a specific filter is active
    const filterCheck = (check) => {
        if (!isFiltered) return true;
        return check.status === filter;
    };

    const timestamp = new Date(results.timestamp).toLocaleString();

    // Total counts (always show these for context)
    const totalPass = results.checks.filter(c => c.status === 'pass').length;
    const totalWarn = results.checks.filter(c => c.status === 'warning').length;
    const totalFail = results.checks.filter(c => c.status === 'fail').length;
    const totalCount = totalPass + totalWarn + totalFail;

    // Filtered counts
    const filteredChecks = results.checks.filter(filterCheck);
    const filteredCount = filteredChecks.length;

    const statusSymbols = {
        'pass': '✓',
        'warning': '⚠',
        'fail': '✗',
        'skipped': '○'
    };

    const filterNames = {
        'pass': 'PASSED ONLY',
        'warning': 'WARNINGS ONLY',
        'fail': 'FAILURES ONLY'
    };

    // Get current settings for the report
    const settings = extension_settings.vectfox;
    const backend = settings.vector_backend || 'qdrant';
    const source = settings.source || 'none';
    const modelField = getModelField(source);
    const model = modelField ? (settings[modelField] || 'not set') : 'n/a (provider handles it)';
    const qdrantMode = settings.qdrant_use_cloud ? 'cloud' : 'local';
    const qdrantUrl = backend === 'qdrant'
        ? (settings.qdrant_use_cloud
            ? (settings.qdrant_url || 'not set')
            : `http://${settings.qdrant_host || 'localhost'}:${settings.qdrant_port || 6333}`)
        : null;

    // Build provider URL info
    let providerUrl = 'n/a';
    if (source === 'ollama' || source === 'vllm') {
        // The URL the backends actually send (see getEmbeddingRequestParams).
        providerUrl = getEmbeddingRequestParams(settings).apiUrl || 'not set';
    }

    let report = `╔══════════════════════════════════════════════════════════════╗
║              VectFox DIAGNOSTICS REPORT                      ║
╚══════════════════════════════════════════════════════════════╝

📅 Generated: ${timestamp}
📦 Extension Version: ${results.version?.extension || 'Unknown'}
🔌 Plugin Version: ${results.version?.plugin || 'Not installed'}
${isFiltered ? `🔍 Filter: ${filterNames[filter]} (${filteredCount} of ${totalCount} checks)\n` : ''}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
                      CURRENT SETTINGS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Backend:           ${backend}${backend === 'qdrant' ? ` (${qdrantMode})` : ''}
  Embedding Source:  ${source}
  Model:             ${model}${providerUrl !== 'n/a' ? `\n  Provider URL:      ${providerUrl}` : ''}${qdrantUrl ? `\n  Qdrant URL:        ${qdrantUrl}` : ''}
  ChunkBase Top-K:   ${settings.top_k ?? 6} (max injected: ${settings.max_injected_chunks ?? 12})
  EventBase Top-K:   ${settings.eventbase_retrieval_top_k ?? 8} (min sim: ${resolveMinSimilarity(settings)}${settings.eventbase_min_similarity == null ? ' auto' : ''})
  Score Threshold:   ${settings.score_threshold ?? 0.25}
  Query Depth:       ${settings.query ?? 3}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
                         SUMMARY
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  ✓ Passed:   ${String(totalPass).padStart(3)}${filter === 'pass' ? ' ◀ showing' : ''}
  ⚠ Warnings: ${String(totalWarn).padStart(3)}${filter === 'warning' ? ' ◀ showing' : ''}
  ✗ Failed:   ${String(totalFail).padStart(3)}${filter === 'fail' ? ' ◀ showing' : ''}
  ─────────────────
  Total:      ${String(totalCount).padStart(3)}

`;

    const categoryNames = {
        infrastructure: '🔧 INFRASTRUCTURE',
        configuration: '⚙️  CONFIGURATION',
        visualizer: '👁️  VISUALIZER',
        production: '🧪 PRODUCTION TESTS',
        console: '💻 CONSOLE LOGS'
    };

    for (const [category, checks] of Object.entries(results.categories)) {
        // Filter checks for this category
        const filteredCatChecks = checks.filter(filterCheck);
        if (filteredCatChecks.length === 0) continue;

        // Show filtered counts vs total for this category
        const catTotal = checks.length;
        const catFiltered = filteredCatChecks.length;
        const catStats = isFiltered
            ? `(${catFiltered} of ${catTotal})`
            : `(✓${checks.filter(c => c.status === 'pass').length} ⚠${checks.filter(c => c.status === 'warning').length} ✗${checks.filter(c => c.status === 'fail').length})`;

        report += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${categoryNames[category] || category.toUpperCase()}  ${catStats}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

`;

        for (const check of filteredCatChecks) {
            const symbol = statusSymbols[check.status] || '?';
            const name = check.name.padEnd(28);
            report += `  ${symbol} ${name} ${check.message}\n`;
        }

        report += '\n';
    }

    // Add console errors if present (only when showing all or failures)
    if (results.consoleErrors && results.consoleErrors.length > 0 && (!isFiltered || filter === 'fail')) {
        report += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
💻 CONSOLE ERRORS CAPTURED
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

`;
        for (const error of results.consoleErrors) {
            report += `  [${error.type.toUpperCase()}] ${error.message}\n`;
            if (error.stack) {
                report += `           ${error.stack.split('\n')[0]}\n`;
            }
        }
        report += '\n';
    }

    report += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
                      END OF REPORT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;

    // Copy to clipboard
    const filterMsg = isFiltered ? ` (${filterNames[filter]})` : '';
    navigator.clipboard.writeText(report).then(() => {
        toastr.success(`Diagnostics report${filterMsg} copied to clipboard`, 'VectFox');
    }).catch(err => {
        log.error('Failed to copy:', err);
        toastr.error('Failed to copy report');
    });
}

/**
 * Opens the diagnostics modal (starts at selection phase)
 */
export function openDiagnosticsModal() {
    showDiagnosticsPhase('selection');
    $('#VectFox_diagnostics_title').text('Run Diagnostics');
    $('#VectFox_diagnostics_modal').fadeIn(200);
}

/**
 * Handles fixing all fixable issues
 * @param {Array} checks - Array of diagnostic checks
 */
async function handleFixAll(checks) {
    const fixableChecks = checks.filter(c => c.fixable && (c.status === 'fail' || c.status === 'warning'));

    if (fixableChecks.length === 0) {
        toastr.info('No fixable issues found');
        return;
    }

    let fixedCount = 0;
    const statusIcons = {
        'pass': '<i class="fa-solid fa-circle-check" style="color: var(--vectfox-success);"></i>'
    };

    for (const check of fixableChecks) {
        try {
            await handleDiagnosticFix(check.fixAction, true); // silent mode
            fixedCount++;

            // Update UI for this item
            $(`.diagnostic-item[data-fix-action="${check.fixAction}"]`)
                .removeClass('fail warning')
                .addClass('pass')
                .find('.diagnostic-icon').html(statusIcons.pass);
            $(`.diagnostic-item[data-fix-action="${check.fixAction}"] .diagnostic-fix-btn`).fadeOut(200);
        } catch (e) {
            log.warn(`Failed to fix: ${check.fixAction}`, e);
        }
    }

    // Hide Fix All button after use
    $('#VectFox_diag_fix_all').fadeOut(200);

    toastr.success(`Fixed ${fixedCount} issue${fixedCount !== 1 ? 's' : ''}`);
}

/**
 * Handles diagnostic fix actions
 * @param {string} action - The fix action to perform
 * @param {boolean} silent - If true, suppress toast notifications and don't close modal
 */
async function handleDiagnosticFix(action, silent = false) {
    const settings = getSettings();

    switch (action) {
        case 'enable_chats':
            $('#VectFox_autosync_enabled').prop('checked', true).trigger('input');
            if (!silent) toastr.success('Chat auto-sync enabled');
            break;

        case 'vectorize_all':
            $('#VectFox_vectorize_all').click();
            break;

        case 'configure_provider':
            openSetting('VectFox_source');
            if (!silent) toastr.info('Please select an embedding provider');
            break;

        case 'configure_api_key':
            if (!silent) toastr.info('Go to Settings > API Connections to add your API key');
            break;

        case 'configure_url':
            openSetting('VectFox_source');
            if (!silent) toastr.info('Please configure your API URL in the provider settings');
            break;

        case 'fix_threshold':
            setSetting('score_threshold', 0.25, { immediate: true });
            $('#VectFox_score_threshold').val(0.25).trigger('change');
            if (!silent) toastr.success('Score threshold reset to 0.25');
            break;

        case 'fix_counts':
            if (!(settings.top_k >= 1)) {
                setSetting('top_k', 6, { immediate: true });
                $('#VectFox_topk').val(6).trigger('change');
            }
            if (!(settings.query >= 1)) {
                setSetting('query', 3, { immediate: true });
                $('#VectFox_query_depth').val(3).trigger('change');
            }
            void flushSettings();
            if (!silent) toastr.success('Retrieval / Query counts fixed');
            break;

        case 'configure_qdrant':
            openSetting('VectFox_qdrant_use_cloud');
            if (!silent) toastr.info('Check your Qdrant connection settings');
            break;

        case 'cleanOrphanedMetadata':
        case 'removeDuplicateHashes': {
            // These repair data the check found; the check object carries it.
            const check = currentDiagnosticResults?.checks?.find(c => c.fixAction === action);
            if (!check) break;
            const { executeFixAction } = await import('../diagnostics/index.js');
            const result = await executeFixAction(check, settings);
            if (!silent) (result?.success ? toastr.success : toastr.error)(result?.message || 'Fix failed');
            break;
        }

        case 'fix_qdrant_dimension':
            // This needs a dialog - don't auto-fix, show options
            if (!silent) {
                showQdrantDimensionFixDialog();
            }
            return; // Don't close modal

        default:
            if (!silent) toastr.error(`Unknown fix action: ${action}`);
    }

    // Only close modal for individual fixes (not batch Fix All)
    if (!silent) {
        setTimeout(() => {
            closeDiagnosticsModal();
        }, 500);
    }
}

/**
 * Shows a dialog with options to fix Qdrant dimension mismatch
 */
async function showQdrantDimensionFixDialog() {
    // Get the check data from the current diagnostics results
    const check = currentDiagnosticResults?.checks?.find(c => c.fixAction === 'fix_qdrant_dimension');
    const data = check?.data || {};

    const collectionDim = data.collectionDimension || '?';
    const currentDim = data.currentDimension || '?';
    const sources = data.collectionSources?.join(', ') || 'unknown';
    const models = data.collectionModels?.length > 0 ? data.collectionModels.join(', ') : '(not recorded)';
    const pointsCount = data.pointsCount || 0;

    const dialogHtml = `
        <div class="vectfox-dimension-fix-dialog">
            <h3 style="margin-top: 0; color: var(--vectfox-danger);">
                <i class="fa-solid fa-triangle-exclamation"></i> Vector Dimension Mismatch
            </h3>

            <div class="vectfox-dimension-info" style="background: var(--SmartThemeBlurTintColor); padding: 12px; border-radius: 8px; margin-bottom: 16px;">
                <p style="margin: 0 0 8px 0;"><strong>Your Qdrant collection:</strong></p>
                <ul style="margin: 0; padding-left: 20px;">
                    <li><strong>${collectionDim}</strong> dimensions</li>
                    <li>Source: <strong>${sources}</strong></li>
                    <li>Model: <strong>${models}</strong></li>
                    <li><strong>${pointsCount.toLocaleString()}</strong> vectors stored</li>
                </ul>

                <p style="margin: 12px 0 8px 0;"><strong>Your current embedding model:</strong></p>
                <ul style="margin: 0; padding-left: 20px;">
                    <li><strong>${currentDim}</strong> dimensions</li>
                </ul>
            </div>

            <p style="margin-bottom: 16px;">These dimensions don't match. You have two options:</p>

            <div class="vectfox-dimension-options" style="display: flex; flex-direction: column; gap: 12px;">
                <button id="VectFox_dim_fix_purge" class="vectfox-btn-danger" style="padding: 12px; text-align: left;">
                    <i class="fa-solid fa-trash"></i>
                    <strong>Purge collection and start fresh</strong>
                    <br><small style="opacity: 0.8;">Delete all ${pointsCount.toLocaleString()} vectors and re-vectorize with your current model</small>
                </button>

                <button id="VectFox_dim_fix_switch" class="vectfox-btn-secondary" style="padding: 12px; text-align: left;">
                    <i class="fa-solid fa-rotate-left"></i>
                    <strong>I'll switch my embedding model back</strong>
                    <br><small style="opacity: 0.8;">Keep your vectors; change your embedding settings to match (${sources}${models !== '(not recorded)' ? ': ' + models : ''})</small>
                </button>

                <button id="VectFox_dim_fix_cancel" class="vectfox-btn-secondary" style="padding: 12px; text-align: left;">
                    <i class="fa-solid fa-clock"></i>
                    <strong>Hold off for now</strong>
                    <br><small style="opacity: 0.8;">I'll figure it out later</small>
                </button>
            </div>
        </div>
    `;

    // Use callGenericPopup for the dialog
    const { callGenericPopup, POPUP_TYPE } = await import('../../../../popup.js');

    callGenericPopup(dialogHtml, POPUP_TYPE.TEXT, '', {
        okButton: false,
        cancelButton: false,
        wide: false,
        allowVerticalScrolling: true,
    });

    // Bind button handlers
    $('#VectFox_dim_fix_purge').off('click').on('click', async () => {
        // Close popup
        $('.popup-button-close').click();

        // Show confirmation
        const confirmHtml = `
            <p><strong>Are you sure you want to purge the Qdrant collection?</strong></p>
            <p>This will delete all <strong>${pointsCount.toLocaleString()}</strong> vectors permanently.</p>
            <p>You'll need to re-vectorize all your chats, lorebooks, and documents.</p>
        `;

        const confirmed = await callGenericPopup(confirmHtml, POPUP_TYPE.CONFIRM, '', {
            okButton: 'Yes, purge it',
            cancelButton: 'Cancel',
        });

        if (confirmed) {
            toastr.info('Purging Qdrant collection...');
            try {
                const { getRequestHeaders } = await import('../../../../../script.js');
                const response = await fetch('/api/plugins/similharity/backend/qdrant/purge-collection', {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({ collectionName: 'VectFox_main' })
                });

                if (response.ok) {
                    toastr.success('Qdrant collection purged! You can now re-vectorize your content.');
                    closeDiagnosticsModal();
                } else {
                    const error = await response.text();
                    toastr.error(`Failed to purge: ${error}`);
                }
            } catch (e) {
                toastr.error(`Purge failed: ${e.message}`);
            }
        }
    });

    $('#VectFox_dim_fix_switch').off('click').on('click', () => {
        $('.popup-button-close').click();
        toastr.info(`Switch your embedding provider to "${sources}"${models !== '(not recorded)' ? ` with model "${models}"` : ''} to match your stored vectors.`);
        closeDiagnosticsModal();
        // Scroll to provider settings
        $('#VectFox_provider_settings')[0]?.scrollIntoView({ behavior: 'smooth' });
    });

    $('#VectFox_dim_fix_cancel').off('click').on('click', () => {
        $('.popup-button-close').click();
    });
}
