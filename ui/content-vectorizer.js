/**
 * ============================================================================
 * VECTFOX: ADD CONTENT
 * ============================================================================
 * What the Add content tab does: loading a source, Auto-Reformat, previewing
 * and vectorizing. Its markup is ui/console/add/markup.js.
 *
 * @author Kritblade
 * ============================================================================
 */

import {
    getContentType,
    getAllContentTypes,
    getChunkingStrategies,
    getChunkingStrategy,
    getContentTypeDefaults,
} from '../core/content-types.js';
import { extension_settings, getContext } from '../../../../extensions.js';
import { saveSettingsDebounced, getRequestHeaders, chat_metadata } from '../../../../../script.js';
import { Readability } from '../../../../../lib.js';
import { getChatUUID, vectorizeAll } from '../core/chat-vectorization.js';
import { validateLLMConfig } from '../core/llm-config.js';
import { getOpenRouterApiKey } from '../core/api-keys.js';
import StringUtils from '../utils/string-utils.js';
import { getCharacterLockKey } from '../core/collection-metadata.js';
import { resolveEffectiveSettings, findUnfinishedCollection, continueVectorization } from '../core/content-vectorization.js';
import { buildArchiveEventCollectionId, COLLECTION_PREFIXES, parseCollectionId } from '../core/collection-ids.js';
import { callGenericPopup, POPUP_TYPE } from '../../../../popup.js';
import { openTextCleaningManager } from './text-cleaning-manager.js';
import { getCleaningSettings } from '../core/text-cleaning.js';
import { progressTracker } from './progress-tracker.js';
import { confirmDialog } from './popup-dialogs.js';
import {
    addMarkup, cleaningHint, dedupCollectionsMarkup, messageMarkup, optionsMarkup, previewMarkup, reformatAcceptedMarkup,
    reformatMarkup, reformatRunningMarkup, sourceMarkup, statsMarkup,
} from './console/add/markup.js';
import { typeName } from './console/archive/list.js';
import { WikiScrapeError } from '../core/wiki-scraper.js';
import * as wikiLibrary from '../core/wiki-library-service.js';

// ============================================================================
// STATE
// ============================================================================

let panel = null;
/** Opens the tab, and leaves it after a run. The window hands them in. */
let openTab = () => {};
let leaveTab = () => {};
let currentContentType = null;
let currentSettings = {};
let sourceData = null;
let activeVectorizeAbortController = null;
let isVectorizing = false;
let isReformatting = false;
let startFromMessage = 1;

function syncStartFromMessageFromUI() {
    const raw = parseInt($('#vectfox_cv_startfrom').val(), 10);
    startFromMessage = Number.isFinite(raw) && raw >= 1 ? raw : 1;
    $('#vectfox_cv_startfrom').val(startFromMessage);
}

/**
 * Returns true if this chat has any cached extraction state (window fingerprints
 * OR a vectorization tip). Used to decide whether the Vectorize button should
 * confirm before resetting. No state → fresh chat → no prompt needed.
 */
async function _hasPriorExtractionState(chatUUID) {
    if (!chatUUID) return false;
    const arr = extension_settings?.vectfox?.eventbase_extracted_windows?.[chatUUID];
    if (Array.isArray(arr) && arr.length > 0) return true;
    const { getVectorizationTip } = await import('../core/eventbase-store.js');
    return typeof getVectorizationTip(chatUUID) === 'number';
}

const isBusy = () => isVectorizing || isReformatting;

/** While something runs, only what stops it can be used. */
function showBusy() {
    const busy = isBusy();
    panel.querySelector('.vf-groups').inert = busy;
    for (const section of panel.querySelectorAll('.vf-pages > section')) section.inert = busy && !(isReformatting && section.id === 'vectfox_cv_reformat_section');
    for (const id of ['vectfox_cv_preview_btn', 'vectfox_cv_continue', 'vectfox_cv_vectorize']) document.getElementById(id).disabled = busy;
    $('#vectfox_cv_vectorize').text(isVectorizing ? 'Working…' : 'Vectorize');
    $('#vectfox_cv_stop').prop('hidden', !isVectorizing).prop('disabled', false).text('Stop');
}

function stopActiveVectorization() {
    if (activeVectorizeAbortController && !activeVectorizeAbortController.signal.aborted) {
        activeVectorizeAbortController.abort('user-stop');
    }
}

// ============================================================================
// THE TAB
// ============================================================================

/**
 * @param {HTMLElement} element The tab's panel
 * @param {{ open: () => void, leave: () => void }} window open shows the tab, leave goes to the collections if it is shown
 */
export function initAddContent(element, { open, leave }) {
    panel = element;
    openTab = open;
    leaveTab = leave;
    panel.innerHTML = addMarkup();
    bindEvents();
}

/** Starts anew with a kind of content. */
function selectType(id) {
    teardownWikiLibraryEvents();
    currentContentType = id;
    currentSettings = { ...getContentTypeDefaults(id) };
    sourceData = null;
    currentBasketSelectionHash = null;
    $('#vectfox_cv_preview_section').prop('hidden', true);
    updateUIForContentType();
    panel.querySelector('.vf-pages').scrollTop = 0;
}

/** Whether the user has chosen, typed or loaded something that must not be lost. */
function hasInput() {
    if (sourceData || currentSettings.reformat) return true;
    return [...panel.querySelectorAll('#vectfox_cv_source_content :is(input[type="text"], textarea, select)')].some(({ value }) => value.trim());
}

/** Called when the tab shows. What was filled in stays; the rest follows the chat that is open now. */
export function showAddContent() {
    if (isBusy()) return;
    if (!currentContentType) selectType(getContext()?.chatId ? 'chat' : 'document');
    else if (hasInput()) updateOptionsSection(getContentType(currentContentType));
    else updateUIForContentType();
}

/**
 * Opens the Add content tab.
 * @param {string} [type] The kind of content to start with. Without one, the tab stays as it was
 */
export function openContentVectorizer(type = null) {
    if (type && type !== currentContentType) {
        if (isBusy()) toastr.info('Something is still running. Stop it or wait until it is done.', 'VectFox');
        else selectType(type);
    }
    openTab();
}

/** After a run, even a stopped one: the Archive tab counts again, and the lorebook setting switches on if a new one is active here. */
const announceNewContent = () => document.dispatchEvent(new CustomEvent('vectfox:collections-updated', { detail: { contentsChanged: true } }));

/** After a run that worked: an empty form, and the collections. */
function finishRun() {
    selectType(currentContentType);
    leaveTab();
}

// ============================================================================
// UI UPDATES
// ============================================================================

function updateUIForContentType() {
    const type = getContentType(currentContentType);
    for (const button of panel.querySelectorAll('.vf-groups [data-type]')) {
        if (button.dataset.type === type.id) button.setAttribute('aria-current', 'true');
        else button.removeAttribute('aria-current');
    }
    $('#vectfox_cv_title').text(type.name);
    $('#vectfox_cv_type_hint').text(type.description);

    const context = getContext();
    $('#vectfox_cv_source_content').html(sourceMarkup(type, {
        chat: context?.chatId ? { messages: context.chat?.length || 0, character: context.name2 || 'Unknown', id: getChatUUID() || 'unknown' } : null,
    }));
    bindSourceEvents(type);

    // Before updateChunkingSection(), which hides its controls when Auto-Reformat was accepted.
    renderReformatSection();
    updateChunkingSection(type);
    updateOptionsSection(type);

    const isChatType = currentContentType === 'chat';
    $('#vectfox_cv_chunking_title').text(isChatType ? 'How the AI reads it' : 'How to split it');
    $('#vectfox_cv_startfrom_section').toggle(isChatType);
    if (!isChatType) startFromMessage = 1;
}

/** The chosen way to give the content ('current', 'existing', 'paste' or 'upload'), if there is a choice. */
const chosenWay = () => panel.querySelector('[name="vectfox_cv_way"]:checked')?.value;

// ============================================================================
// AUTO-REFORMAT (Document/URL/Wiki/YouTube)
// ============================================================================

const REFORMAT_SUPPORTED_TYPES = ['document', 'url', 'wiki', 'youtube'];

function isReformatSupportedType() {
    return REFORMAT_SUPPORTED_TYPES.includes(currentContentType);
}

/**
 * Renders the Auto-Reformat section based on content type + current
 * currentSettings.reformat state. Safe to call any time content type or
 * reformat state changes (source-load, accept, discard, re-run).
 */
function renderReformatSection() {
    const section = $('#vectfox_cv_reformat_section');
    if (!isReformatSupportedType()) {
        section.hide();
        return;
    }
    section.show();

    const container = $('#vectfox_cv_reformat_content');
    const reformat = currentSettings.reformat;

    if (reformat?.accepted) {
        // A basket-sourced reformat is pinned to the exact page selection it
        // was accepted for; warn instead of silently orphaning it later
        const selectionDrifted = reformat.selectionHash != null
            && currentBasketSelectionHash != null
            && reformat.selectionHash !== currentBasketSelectionHash;
        container.html(reformatAcceptedMarkup(selectionDrifted));
        $('#vectfox_cv_reformat_discard').on('click', () => {
            currentSettings.reformat = null;
            const type = getContentType(currentContentType);
            renderReformatSection();
            updateChunkingSection(type);
        });
        $('#vectfox_cv_reformat_rerun').on('click', () => runAutoReformat());
        return;
    }

    const globalSettings = extension_settings.vectfox || {};
    const dedupEnabled = currentSettings.reformatDedupEnabled ?? (globalSettings.reformat_dedup_enabled !== false);
    const autoAcceptClean = currentSettings.reformatAutoAcceptClean ?? Boolean(globalSettings.reformat_auto_accept_clean);
    const selectedDedupCols = new Set(Array.isArray(currentSettings.reformatDedupCollections) ? currentSettings.reformatDedupCollections : []);

    container.html(reformatMarkup({ dedup: dedupEnabled, autoAccept: autoAcceptClean }));
    $('#vectfox_cv_reformat_dedup_scope_wrap').toggle(dedupEnabled);

    $('#vectfox_cv_reformat_dedup_enabled').on('change', function() {
        const checked = $(this).is(':checked');
        currentSettings.reformatDedupEnabled = checked;
        $('#vectfox_cv_reformat_dedup_scope_wrap').toggle(checked);
    });
    $('#vectfox_cv_reformat_auto_accept').on('change', function() {
        currentSettings.reformatAutoAcceptClean = $(this).is(':checked');
    });
    $('#vectfox_cv_reformat_dedup_collections').on('change', function() {
        currentSettings.reformatDedupCollections = [...this.querySelectorAll(':checked')].map(({ value }) => value);
    });
    $('#vectfox_cv_reformat_run').on('click', () => runAutoReformat());

    // Populate existing non-chat collections asynchronously for cross-source dedup
    (async () => {
        try {
            const { getCollectionDisplayName, getCollectionListing } = await import('../core/collection-loader.js');
            const merged = resolveEffectiveSettings(currentSettings);
            const listing = (getCollectionListing(merged) || []).filter(item =>
                item?.collectionId && item.meta?.contentType !== 'chat'
                // Events are not entries: merging into them would break them.
                && ![COLLECTION_PREFIXES.VECTFOX_EVENTBASE, COLLECTION_PREFIXES.VECTFOX_ARCHIVE_EVENT].some(prefix => item.collectionId.startsWith(prefix))
            );
            $('#vectfox_cv_reformat_dedup_collections').html(dedupCollectionsMarkup(listing.map(({ collectionId, registryKey, meta }) => {
                const parsed = parseCollectionId(collectionId);
                return { key: registryKey, name: getCollectionDisplayName(collectionId, parsed, registryKey), type: typeName(meta?.contentType ?? parsed.type), chosen: selectedDedupCols.has(registryKey) };
            })));
        } catch (err) {
            console.warn('VectFox: Could not populate dedup collection selector:', err);
            $('#vectfox_cv_reformat_dedup_collections').text('Your collections could not be listed.');
        }
    })();
}

/**
 * Resolves the current source into plain text suitable for the reformatter.
 * Forces wiki away from `per_page` (which would return an array of per-page
 * objects, not a single string the batching packer can consume).
 */
async function _resolveReformatSourceText(source) {
    const { resolveAndPrepareContent } = await import('../core/content-sources.js');
    const prepSettings = currentContentType === 'wiki'
        ? { ...currentSettings, strategy: 'adaptive' }
        : currentSettings;
    const prepared = await resolveAndPrepareContent(currentContentType, source, prepSettings);
    if (typeof prepared.text === 'string') return prepared.text;
    if (Array.isArray(prepared.text)) {
        return prepared.text.map(t => (typeof t === 'string' ? t : t.text || '')).join('\n\n---\n\n');
    }
    return String(prepared.text || '');
}

/**
 * Asks the user what to do with an existing Auto-Reformat freeze for the
 * same source content: reuse it (free, instant) or re-run the LLM pass.
 * Escape/Cancel must never trigger a paid LLM run.
 *
 * @param {import('../core/reformat-store.js').ReformatCacheEntry} existing
 * @returns {Promise<'reuse'|'rerun'|'cancel'>}
 */
async function _promptReuseOrRerun(existing) {
    const acceptedDate = existing.acceptedAt ? new Date(existing.acceptedAt).toLocaleString() : 'unknown date';
    const { getCollectionRegistry } = await import('../core/collection-loader.js');
    const registry = getCollectionRegistry();
    // Registry entries may be registry-keyed ("backend:id") — match on the bare ID.
    const liveCollections = (Array.isArray(existing.vectorizedInto) ? existing.vectorizedInto : [])
        .filter(id => registry.some(key => key === id || String(key).endsWith(`:${id}`)));
    const vectorizedLine = liveCollections.length > 0
        ? `Vectorized into ${liveCollections.length} collection(s).`
        : 'Not vectorized into any collection yet.';

    const html = `
        <h3>Already Reformatted</h3>
        <p>This exact content already has a saved Auto-Reformat result:</p>
        <ul style="text-align:left;">
            <li><strong>${StringUtils.escapeHtml(existing.sourceName || 'Unnamed source')}</strong> — ${existing.chunks.length} chunks</li>
            <li>Accepted ${StringUtils.escapeHtml(acceptedDate)}${existing.providerModel ? ` (${StringUtils.escapeHtml(existing.providerModel)})` : ''}</li>
            <li>${vectorizedLine}</li>
        </ul>
        <p><strong>Reuse</strong> is instant and free. <strong>Re-run</strong> invokes the LLM again and
        replaces the saved result when you accept the new one.</p>
    `;

    // Same three-way convention as showTokenizerMismatchModal (core/tokenizer-lock.js):
    // OK/first button → true|1, customButtons → 2+, cancel/Escape → false|null.
    const choice = await callGenericPopup(html, POPUP_TYPE.TEXT, '', {
        okButton: 'Reuse saved result',
        cancelButton: 'Cancel',
        customButtons: ['Re-run fresh (uses LLM)'],
        wide: false,
    });

    if (choice === true || choice === 1) return 'reuse';
    if (choice === 2) return 'rerun';
    return 'cancel';
}

/**
 * Prompts the user when an interrupted Auto-Reformat checkpoint exists for
 * this exact sourceHash: resume from batch X/Y or start fresh.
 * @param {object} cp
 * @returns {Promise<'resume'|'fresh'|'cancel'>}
 */
async function _promptResumeCheckpoint(cp) {
    const done = Number(cp?.nextBatchIndex) || 0;
    const total = Number(cp?.totalBatches) || 0;
    const entries = Array.isArray(cp?.ledger) ? cp.ledger.length : 0;
    const updated = cp?.updatedAt ? new Date(cp.updatedAt).toLocaleString() : 'recently';
    const html = `
        <h3>Resume Interrupted Auto-Reformat?</h3>
        <p>A saved progress checkpoint was found for <strong>${StringUtils.escapeHtml(cp.sourceName || 'this source')}</strong>:</p>
        <ul style="text-align:left;">
            <li>Progress: <strong>batch ${done} of ${total}</strong> (${entries} entries extracted so far)</li>
            <li>Last saved: ${StringUtils.escapeHtml(updated)}</li>
        </ul>
        <p><strong>Resume</strong> picks up at batch ${done + 1} without re-paying for completed batches. <strong>Start Fresh</strong> discards the checkpoint and begins at batch 1.</p>
    `;
    const choice = await callGenericPopup(html, POPUP_TYPE.TEXT, '', {
        okButton: `Resume from batch ${done + 1}/${total}`,
        cancelButton: 'Cancel',
        customButtons: ['Start fresh'],
        wide: false,
    });
    if (choice === true || choice === 1) return 'resume';
    if (choice === 2) return 'fresh';
    return 'cancel';
}

/**
 * Runs the Auto-Reformat LLM pass and opens the review modal. Reused for
 * initial run, re-run, resume from checkpoint, and retrying failed batches.
 * @param {object} [opts]
 * @param {number[]|null} [opts.onlyBatchIndices] - When set, retries only these failed batch indices against the saved checkpoint ledger
 * @param {object|null} [opts.retryCheckpoint] - Existing ledger/checkpoint to merge retried batches into
 */
async function runAutoReformat(options) {
    if (isBusy()) return;
    isReformatting = true;
    showBusy();
    try {
        await _runAutoReformat(options);
    } finally {
        isReformatting = false;
        showBusy();
    }
}

async function _runAutoReformat({ onlyBatchIndices = null, retryCheckpoint = null } = {}) {
    const source = getSourceData();
    if (!source) {
        toastr.warning('Please select or enter content first');
        return;
    }

    const container = $('#vectfox_cv_reformat_content');
    container.html(messageMarkup('Preparing…'));

    const abortController = new AbortController();

    try {
        const text = await _resolveReformatSourceText(source);
        if (!text.trim()) {
            container.html(messageMarkup('Could not load the content. Check what you chose.', true));
            return;
        }

        const { getStringHash } = await import('../../../../utils.js');
        const sourceHash = getStringHash(text);
        const mergedSettings = resolveEffectiveSettings(currentSettings);
        const sourceName = source.name || source.title || source.filename || currentContentType;

        const {
            getReformatCacheAsync,
            getReformatCheckpointAsync,
            saveReformatCheckpoint,
            clearReformatCheckpoint,
        } = await import('../core/reformat-store.js');

        // Only prompt reuse/resume on normal runs (not when explicitly retrying failed batches)
        let resumeCheckpoint = retryCheckpoint || null;
        if (!onlyBatchIndices) {
            const existing = await getReformatCacheAsync(sourceHash);
            if (existing?.chunks?.length) {
                const choice = await _promptReuseOrRerun(existing);
                if (choice === 'reuse') {
                    currentSettings.reformat = { accepted: true, sourceHash };
                    renderReformatSection();
                    updateChunkingSection(getContentType(currentContentType));
                    toastr.info(`Reusing the saved Auto-Reformat result (${existing.chunks.length} chunks).`, 'VectFox');
                    return;
                }
                if (choice === 'cancel') {
                    renderReformatSection();
                    return;
                }
            }

            const savedCp = await getReformatCheckpointAsync(sourceHash);
            if (savedCp && savedCp.nextBatchIndex > 0 && savedCp.nextBatchIndex < savedCp.totalBatches) {
                const cpChoice = await _promptResumeCheckpoint(savedCp);
                if (cpChoice === 'cancel') {
                    renderReformatSection();
                    return;
                }
                if (cpChoice === 'resume') {
                    resumeCheckpoint = savedCp;
                } else {
                    await clearReformatCheckpoint(sourceHash);
                }
            }
        }

        container.html(reformatRunningMarkup);
        $('#vectfox_cv_reformat_stop').on('click', function() {
            $(this).prop('disabled', true).text('Stopping…');
            abortController.abort();
        });

        const { reformatDocument } = await import('../core/reformat-extractor.js');
        let lastCheckpoint = resumeCheckpoint;
        const onProgress = (done, total, phase) => {
            const doing = {
                plan: 'Planning the entries',
                polish: `Tidying up long entries (${done} of ${total})`,
                dedup_embed: `Preparing the comparison (${done} of ${total})`,
                dedup_scan: `Looking for entries that are alike (${done} of ${total})`,
                dedup: `Merging duplicates (${done} of ${total})`,
            }[phase] ?? `Writing entries (part ${done} of ${total})`;
            $('#vectfox_cv_reformat_status').text(`${doing}…`);
        };

        const result = await reformatDocument({
            text,
            contentType: currentContentType,
            settings: mergedSettings,
            sourceName,
            abortSignal: abortController.signal,
            resumeCheckpoint,
            onlyBatchIndices,
            keepPartialOnAbort: true,
            onBatchCheckpoint: async (cp) => {
                lastCheckpoint = { ...cp, sourceHash, sourceName, contentType: currentContentType };
                await saveReformatCheckpoint(sourceHash, lastCheckpoint);
            },
            onProgress,
        });

        // Clear checkpoint only when run finished completely with zero failed batches
        if (!result.aborted && (!result.failedBatchIndices || result.failedBatchIndices.length === 0)) {
            await clearReformatCheckpoint(sourceHash);
        }

        if (result.chunks.length === 0) {
            const extra = result.warnings.length ? ` ${result.warnings.join(' ')}` : '';
            renderReformatSection();
            container.prepend(messageMarkup(`Auto-Reformat wrote no entries.${extra}`, true));
            return;
        }

        // Option D: Vector-gated LLM deduplication (intra-run + optional existing collections)
        let finalChunks = result.chunks;
        let combinedWarnings = [...(result.warnings || [])];
        let dedupResult = null;
        const dedupEnabled = currentSettings.reformatDedupEnabled ?? (mergedSettings.reformat_dedup_enabled !== false);
        const existingCollectionIds = Array.isArray(currentSettings.reformatDedupCollections)
            ? currentSettings.reformatDedupCollections
            : [];

        if (dedupEnabled && !result.aborted && finalChunks.length > 0) {
            try {
                const { deduplicateReformatEntries } = await import('../core/reformat-dedup.js');
                dedupResult = await deduplicateReformatEntries(finalChunks, mergedSettings, {
                    existingCollectionIds,
                    abortSignal: abortController.signal,
                    onProgress,
                });
                finalChunks = dedupResult.toInsert;
                if (dedupResult.warnings?.length) {
                    combinedWarnings.push(...dedupResult.warnings);
                }
            } catch (dedupErr) {
                if (dedupErr?.name === 'AbortError') {
                    combinedWarnings.push('Deduplication pass was stopped by user — keeping extracted entries as-is.');
                } else {
                    console.warn('VectFox: Auto-Reformat deduplication failed (non-fatal):', dedupErr);
                    combinedWarnings.push(`Deduplication check skipped due to error: ${dedupErr?.message || dedupErr}`);
                }
            }
        }

        renderReformatSection();

        const failedBatchIndices = result.failedBatchIndices || [];
        const toUpdateExisting = dedupResult?.toUpdateExisting || [];
        const skippedDuplicates = dedupResult?.skippedDuplicates || [];
        const conflicts = dedupResult?.conflicts || [];
        const dedupStats = dedupResult?.stats || null;

        // Opt-in hands-off Auto-Accept when 0 warnings, 0 conflicts, 0 failed batches, and 0 ungrounded flags
        const autoAcceptClean = currentSettings.reformatAutoAcceptClean ?? Boolean(mergedSettings.reformat_auto_accept_clean);
        const hasFlaggedChunks = finalChunks.some(c =>
            c._nameGrounded === false || (c._ungroundedAliases?.length > 0) || Boolean(c._contradictionNote)
        );
        const isCompletelyClean = combinedWarnings.length === 0
            && failedBatchIndices.length === 0
            && conflicts.length === 0
            && toUpdateExisting.length === 0 // Changes to stored entries are always shown first.
            && !hasFlaggedChunks;

        if (autoAcceptClean && isCompletelyClean && !result.aborted) {
            await _finalizeReformatAccept({
                acceptedRecords: finalChunks,
                toUpdateExisting,
                sourceHash,
                text,
                sourceName,
                mergedSettings,
                selectionDescriptor: source.selectionDescriptor,
            });
            toastr.success(`Auto-Reformat auto-accepted cleanly (${finalChunks.length} entries, 0 warnings/conflicts).`, 'VectFox');
            return;
        }

        const { openReformatReview } = await import('./reformat-review.js');
        openReformatReview({
            chunks: finalChunks,
            warnings: combinedWarnings,
            failedBatchIndices,
            dedupStats,
            toUpdateExisting,
            skippedDuplicates,
            conflicts,
            sourceText: text,
            sourceName,
            contentType: currentContentType,
            onAccept: (acceptedRecords, acceptedUpdates = toUpdateExisting) => _finalizeReformatAccept({
                acceptedRecords,
                toUpdateExisting: acceptedUpdates,
                sourceHash,
                text,
                sourceName,
                mergedSettings,
                selectionDescriptor: source.selectionDescriptor,
            }),
            onDiscard: () => {
                currentSettings.reformat = null;
                renderReformatSection();
            },
            onRerun: () => runAutoReformat(),
            onRetryFailedBatches: (failedBatchIndices.length > 0 && lastCheckpoint)
                ? () => runAutoReformat({
                    onlyBatchIndices: failedBatchIndices,
                    retryCheckpoint: lastCheckpoint,
                })
                : null,
        });
    } catch (e) {
        if (e?.name === 'AbortError') {
            toastr.info('Auto-Reformat stopped. Any completed batches were saved — click Run Auto-Reformat to resume.', 'VectFox');
            renderReformatSection();
            return;
        }
        console.error('VectFox: Auto-Reformat failed:', e);
        renderReformatSection();
        container.prepend(messageMarkup(`Auto-Reformat failed: ${e.message}`, true));
    }
}

/**
 * Persists an accepted Auto-Reformat draft: expands any oversized entity body
 * via the existing adaptive splitter, shapes every physical chunk into the
 * same {text, metadata} form chunkText() itself produces (so nothing
 * downstream needs special-casing), freezes it in reformat-store.js keyed by
 * sourceHash, applies any cross-collection updates, and flips currentSettings.reformat to accepted.
 */
async function _finalizeReformatAccept({ acceptedRecords, toUpdateExisting = [], sourceHash, text, sourceName, mergedSettings, selectionDescriptor }) {
    try {
        const { expandOversizedChunk } = await import('../core/reformat-extractor.js');
        const { saveReformatCache, getReformatCache } = await import('../core/reformat-store.js');
        const { buildStoredText, REFORMAT_SCHEMA_VERSION } = await import('../core/reformat-schema.js');

        const maxBodyChars = mergedSettings.reformat_max_body_chars || 3500;
        const previous = getReformatCache(sourceHash);

        // Facts that belong to entries of other collections go there. What can't be written becomes an entry of its own.
        const records = [...acceptedRecords];
        if (toUpdateExisting.length > 0) {
            const { applyExistingUpdates } = await import('../core/reformat-dedup.js');
            const { updated, failed } = await applyExistingUpdates(toUpdateExisting, mergedSettings);
            records.push(...failed.map(update => update.sourceEntry));
            if (updated > 0) {
                announceNewContent();
                toastr.success(`Added new facts to ${updated} stored ${updated === 1 ? 'entry' : 'entries'}`, 'VectFox');
            }
            if (failed.length > 0) {
                toastr.warning(`${failed.length} stored ${failed.length === 1 ? 'entry' : 'entries'} could not be updated. The new facts become entries of their own instead.`, 'VectFox', { timeOut: 10000 });
            }
        }
        if (records.length === 0) {
            currentSettings.reformat = null;
            renderReformatSection();
            toastr.info('Everything is already in your other collections, so there is nothing left to vectorize.', 'VectFox', { timeOut: 10000 });
            return;
        }

        const shapedChunks = [];
        for (const record of records) {
            const expanded = await expandOversizedChunk(record, maxBodyChars);
            const canReuseVector = expanded.length === 1
                && !record._editedInReview
                && Array.isArray(record._vector)
                && record._vector.length > 0;
            for (const piece of expanded) {
                shapedChunks.push({
                    // The stored text carries the name, the hidden-truth tag and the
                    // relationships as sentences, because only `text` reaches embedding,
                    // search and the injected context. See buildStoredText.
                    text: buildStoredText(piece, { part: piece.subChunkIndex ?? 0, total: piece.subChunkTotal ?? 1 }),
                    ...(canReuseVector ? { vector: record._vector } : {}),
                    metadata: {
                        chunkIndex: shapedChunks.length,
                        totalChunks: 0, // patched below once the final count is known
                        strategy: 'llm_reformat',
                        entry_type: piece.entry_type,
                        name: piece.name,
                        aliases: piece.aliases,
                        affiliation: piece.affiliation,
                        relationships: piece.relationships,
                        keywords: piece.keywords,
                        hidden: Boolean(piece.hidden),
                        subChunkIndex: piece.subChunkIndex,
                        subChunkTotal: piece.subChunkTotal,
                        ...(piece._contradictionNote ? { contradictionNote: piece._contradictionNote } : {}),
                    },
                });
            }
        }
        shapedChunks.forEach(c => { c.metadata.totalChunks = shapedChunks.length; });

        const providerModel = `${mergedSettings.reformat_provider || mergedSettings.summarize_provider || 'openrouter'}:${mergedSettings.reformat_model || mergedSettings.summarize_model || ''}`;

        if (previous?.chunks?.length) {
            // Re-running Auto-Reformat produces a new, non-deterministic generation.
            // Document/URL/Wiki vectorization always mints a brand-new collection per
            // run (there's no "same source → same collection" concept for these types,
            // unlike chat), so re-running can't silently duplicate data inside one
            // collection — but if the PREVIOUS generation was already vectorized into
            // its own collection, that old collection still exists independently.
            // Surface that plainly rather than guessing at which collection to touch.
            toastr.info(
                'This replaces the saved Auto-Reformat draft. If you already vectorized the previous version into a collection, that collection is untouched — delete it in the Archive tab if you don\'t want both.',
                'VectFox',
                { timeOut: 10000 },
            );
        }

        // Stamp this generation's runId onto every chunk so DB-side chunks can
        // be traced back to the freeze that produced them (see reformat-store.js).
        const acceptedAt = Date.now();
        const runId = `${sourceHash}_${acceptedAt}`;
        shapedChunks.forEach(c => { c.metadata.reformatRunId = runId; });

        saveReformatCache(sourceHash, {
            chunks: shapedChunks,
            originalText: text,
            contentType: currentContentType,
            sourceName,
            providerModel,
            schemaVersion: REFORMAT_SCHEMA_VERSION,
            selectionDescriptor: selectionDescriptor || '',
            acceptedAt,
        });

        // Basket sources also pin the exact page selection, so a later basket
        // edit can warn instead of silently orphaning the accepted result
        const { getStringHash: hashString } = await import('../../../../utils.js');
        currentSettings.reformat = {
            accepted: true,
            sourceHash,
            ...(selectionDescriptor ? { selectionHash: hashString(selectionDescriptor) } : {}),
        };
        toastr.success(`Auto-Reformat accepted: ${shapedChunks.length} chunk(s) ready. Click Vectorize to store them.`, 'VectFox');

        renderReformatSection();
        updateChunkingSection(getContentType(currentContentType));
    } catch (e) {
        console.error('VectFox: Failed to finalize Auto-Reformat accept:', e);
        toastr.error('Failed to save Auto-Reformat result: ' + e.message, 'VectFox');
    }
}

function updateChunkingSection(type) {
    const strategies = getChunkingStrategies(type.id);
    const defaults = getContentTypeDefaults(type.id);
    const selectedStrategyId = currentSettings.strategy || type.defaultStrategy;
    const isChatType = type.id === 'chat';

    // Default: ensure section is visible. The chat branch below may hide it for the
    // archive+EventBase route; non-chat types always need it visible.
    $('#vectfox_cv_chunking_section').show();

    const strategySelect = $('#vectfox_cv_strategy');
    strategySelect.empty();

    strategies.forEach(s => {
        const selected = s.id === selectedStrategyId;
        strategySelect.append(`<option value="${s.id}" ${selected ? 'selected' : ''}>${s.name}</option>`);
    });

    // Update description
    const currentStrategy = getChunkingStrategy(strategySelect.val());
    $('#vectfox_cv_strategy_desc').text(currentStrategy?.description || '');

    // Get strategy-specific defaults if available
    const strategyDefaults = currentStrategy || {};
    const chunkSize = currentSettings.chunkSize || strategyDefaults.defaultSize || defaults.chunkSize;

    // Update size controls values
    $('#vectfox_cv_chunk_size').val(chunkSize);
    $('#vectfox_cv_chunk_size_val').text(chunkSize);

    const batchSize = currentSettings.batchSize || defaults.batchSize || 4;

    $('#vectfox_cv_batch_size').val(batchSize);
    $('#vectfox_cv_batch_size_val').text(batchSize);

    // Chat history now follows EventBase extraction settings from the dedicated GUI,
    // so keep the legacy strategy selector populated for internal compatibility but
    // hide the visible controls only for chat. Other content types still use them.
    // Auto-Reformat, once accepted, IS the final chunk set — the strategy
    // dropdown/size sliders below would be inert, so hide them and say so.
    // Checked before isChatType since the two are mutually exclusive (chat
    // never supports Auto-Reformat) but this ordering keeps the precedence
    // explicit if that ever changes.
    const isReformatActive = isReformatSupportedType() && currentSettings.reformat?.accepted === true;

    $('#vectfox_cv_strategy_select_wrapper').toggle(!isChatType && !isReformatActive);
    $('#vectfox_cv_reformat_note').prop('hidden', !isReformatActive);
    if (isReformatActive) {
        $('#vectfox_cv_size_controls').hide();
        $('#vectfox_cv_chunking_section').show();
        $('#vectfox_cv_window_size_row, #vectfox_cv_window_overlap_row, #vectfox_cv_parallel_row').hide();
        return;
    }
    if (isChatType) {
        $('#vectfox_cv_strategy_desc').text('');
        $('#vectfox_cv_size_controls').hide();
        $('#vectfox_cv_chunking_section').show();
        const vfSettings = extension_settings?.vectfox || {};
        const winSize = Math.max(2, Math.min(20, Number(vfSettings.eventbase_window_size) || 4));
        const winOverlap = Math.max(0, Math.min(5, Number(vfSettings.eventbase_window_overlap) || 0));
        $('#vectfox_cv_window_size').val(winSize);
        $('#vectfox_cv_window_size_val').text(winSize);
        $('#vectfox_cv_window_overlap').val(winOverlap);
        $('#vectfox_cv_window_overlap_val').text(winOverlap);
        $('#vectfox_cv_window_size_row, #vectfox_cv_window_overlap_row, #vectfox_cv_parallel_row').show();
        return;
    }

    $('#vectfox_cv_window_size_row, #vectfox_cv_window_overlap_row, #vectfox_cv_parallel_row').hide();

    // Show/hide size controls based on strategy type
    updateSizeControlsVisibility();
}

/**
 * Show/hide size controls based on strategy requirements
 * Unit-based strategies (per_message, per_entry, etc.) don't need a size control
 */
function updateSizeControlsVisibility() {
    const strategyId = $('#vectfox_cv_strategy').val();
    const strategy = getChunkingStrategy(strategyId);

    const needsSize = strategy?.needsSize ?? false;
    const needsMessageBatchControl = strategyId === 'message_batch';

    $('#vectfox_cv_size_controls').toggle(needsSize || needsMessageBatchControl);
    $('#vectfox_cv_chunk_size_row').toggle(needsSize);
    $('#vectfox_cv_batch_size_row').toggle(needsMessageBatchControl);

    // Update description when strategy changes
    $('#vectfox_cv_strategy_desc').text(strategy?.description || '');
}

function updateOptionsSection(type) {
    const context = getContext();
    $('#vectfox_cv_options_content').html(optionsMarkup(type, currentSettings, {
        cleaning: currentSettings.cleaningPreset || getCleaningSettings().selectedPreset || 'custom',
        character: getCharacterLockKey(context) ? context?.name2 || 'Unknown' : null,
        chat: context?.chatId ? chat_metadata?.chat_name || String(context.chatId) : null,
    }));
}

// ============================================================================
// EVENT BINDING
// ============================================================================

/** Binds what stays; bindSourceEvents() binds what each kind of content brings. */
function bindEvents() {
    $(panel).on('click', '.vf-groups [data-type]', function() { selectType(this.dataset.type); });
    $('#vectfox_cv_stop').on('click', function() {
        $(this).prop('disabled', true).text('Stopping…');
        stopActiveVectorization();
    });

    // Start From Message input
    $(panel).on('change input', '#vectfox_cv_startfrom', function() {
        const v = parseInt($(this).val(), 10);
        startFromMessage = Number.isFinite(v) && v >= 1 ? v : 1;
        $(this).val(startFromMessage);
    });

    // Strategy change
    $('#vectfox_cv_strategy').on('change', function() {
        const strategy = $(this).val();
        const type = getContentType(currentContentType);
        const strategies = getChunkingStrategies(currentContentType);
        const selected = strategies.find(s => s.id === strategy);

        $('#vectfox_cv_strategy_desc').text(selected?.description || '');
        currentSettings.strategy = strategy;
        updateSizeControlsVisibility();
    });

    // Size sliders
    $('#vectfox_cv_chunk_size').on('input', function() {
        const val = $(this).val();
        $('#vectfox_cv_chunk_size_val').text(val);
        currentSettings.chunkSize = parseInt(val);
    });

    $('#vectfox_cv_batch_size').on('input', function() {
        const val = parseInt($(this).val());
        $('#vectfox_cv_batch_size_val').text(val);
        currentSettings.batchSize = val;
    });

    $('#vectfox_cv_window_size').on('input', function() {
        const val = Math.max(2, Math.min(20, parseInt($(this).val(), 10) || 4));
        $('#vectfox_cv_window_size_val').text(val);
        if (extension_settings?.vectfox) {
            extension_settings.vectfox.eventbase_window_size = val;
            saveSettingsDebounced();
        }
    });

    $('#vectfox_cv_window_overlap').on('input', function() {
        const val = Math.max(0, Math.min(5, parseInt($(this).val(), 10) || 0));
        $('#vectfox_cv_window_overlap_val').text(val);
        if (extension_settings?.vectfox) {
            extension_settings.vectfox.eventbase_window_overlap = val;
            saveSettingsDebounced();
        }
    });

    $('#vectfox_cv_parallel_windows').on('input', function() {
        const val = parseInt($(this).val());
        $('#vectfox_cv_parallel_val').text(val);
    });

    // Scope selection
    $(panel).on('change', 'input[name="vectfox_cv_scope"]', function() {
        currentSettings.scope = $(this).val();
    });

    // Lorebook: Include Disabled Entries toggle
    $(panel).on('change', '#vectfox_cv_include_disabled', function() {
        currentSettings.includeDisabled = $(this).is(':checked');
    });

    // Character card: Fields to Vectorize checkboxes
    $(panel).on('change', 'input[name="vectfox_cv_field"]', function() {
        const fields = {};
        $('input[name="vectfox_cv_field"]').each(function() {
            fields[$(this).val()] = $(this).is(':checked');
        });
        currentSettings.fields = fields;
    });

    // Keyword level dropdown
    $(panel).on('change', '#vectfox_cv_keyword_level', function() {
        currentSettings.keywordLevel = $(this).val();
    });

    // Keyword base weight
    $(panel).on('change', '#vectfox_cv_keyword_weight', function() {
        const value = parseFloat($(this).val());
        currentSettings.keywordBaseWeight = isNaN(value) ? 1.5 : Math.min(3.0, Math.max(0.01, value));
        $(this).val(currentSettings.keywordBaseWeight);
    });

    // Cleaning preset dropdown
    $(panel).on('change', '#vectfox_cv_cleaning_preset', function() {
        const presetId = $(this).val();
        currentSettings.cleaningPreset = presetId;

        $('#vectfox_cv_cleaning_hint').text(cleaningHint(presetId));

        // Save to extension settings
        saveCleaningPresetToSettings(presetId);
    });

    $(panel).on('click', '#vectfox_cv_manage_cleaning', () => openTextCleaningManager());

    // Preview button
    $('#vectfox_cv_preview_btn').on('click', previewChunks);

    // Continue button (backfill - skips purge, DB dedup handles already-inserted chunks)
    $('#vectfox_cv_continue').on('click', startContinueVectorization);

    // Vectorize button
    $('#vectfox_cv_vectorize').on('click', startVectorization);
}

/**
 * Binds source-specific events
 */
function bindSourceEvents(type) {
    $('[name="vectfox_cv_way"]').on('change', function() {
        for (const part of panel.querySelectorAll('[data-way]')) part.hidden = part.dataset.way !== this.value;
        // EventBase reads uploaded chats with its own settings.
        if (currentContentType === 'chat') $('#vectfox_cv_chunking_section').toggle(this.value !== 'upload');
    });

    // Upload zone drag and drop
    $('#vectfox_cv_upload_zone, #vectfox_cv_doc_upload_zone, #vectfox_cv_chat_upload_zone')
        .on('dragover', function(e) {
            e.preventDefault();
            e.stopPropagation();
            $(this).addClass('vf-over');
        })
        .on('dragleave', function(e) {
            e.preventDefault();
            e.stopPropagation();
            $(this).removeClass('vf-over');
        })
        .on('drop', function(e) {
            e.preventDefault();
            e.stopPropagation();
            $(this).removeClass('vf-over');

            const files = e.originalEvent.dataTransfer.files;
            if (files.length > 0) {
                // Get the file input and set the files
                const input = $(this).find('input[type="file"]')[0];
                // Create a new DataTransfer to set files on the input
                const dataTransfer = new DataTransfer();
                dataTransfer.items.add(files[0]);
                input.files = dataTransfer.files;
                // Trigger change event to process the file
                $(input).trigger('change');
            }
        });

    // File input change
    $('#vectfox_cv_file_input, #vectfox_cv_doc_file_input').on('change', handleFileUpload);

    // Chat file input change (special handler for chat files)
    $('#vectfox_cv_chat_file_input').on('change', handleChatFileUpload);

    // Clear upload
    $('#vectfox_cv_upload_clear, #vectfox_cv_doc_upload_clear').on('click', clearUpload);
    $('#vectfox_cv_chat_upload_clear').on('click', clearChatUpload);

    // Fetch URL
    $('#vectfox_cv_fetch_url').on('click', fetchUrl);

    // YouTube fetch
    $('#vectfox_cv_fetch_youtube').on('click', fetchYouTubeTranscript);

    // Source select change - show stats
    $('#vectfox_cv_source_select').on('change', function() {
        const value = $(this).val();
        if (value) {
            loadSourceStats(type.id, value);
        } else {
            $('#vectfox_cv_source_stats').hide();
        }
    });

    // Populate select if needed
    if (type.sourceType === 'select') {
        populateSourceSelect(type);
    }

    // Initialize unified Wiki source section
    if (type.sourceType === 'wiki') {
        initWikiSourceSection();
    }
}

/**
 * Loads and displays stats for the selected source
 */
async function loadSourceStats(contentType, sourceId) {
    const statsContainer = $('#vectfox_cv_source_stats');
    statsContainer.show().html(messageMarkup('Loading…'));

    try {
        if (contentType === 'lorebook') {
            // Load lorebook info
            const worldInfoModule = await import('../../../../world-info.js');
            const loadWorldInfo = worldInfoModule.loadWorldInfo;

            if (loadWorldInfo) {
                const data = await loadWorldInfo(sourceId);
                const entries = data?.entries ? Object.values(data.entries) : [];
                const enabledEntries = entries.filter(e => !e.disable);
                const emptyEntries = entries.filter(e => !e || typeof e.content !== 'string' || !e.content.trim());
                const totalChars = entries.reduce((sum, e) => sum + (e.content?.length || 0), 0);

                statsContainer.html(statsMarkup([
                    [entries.length, 'Entries'],
                    [enabledEntries.length, 'Enabled'],
                    ...(emptyEntries.length > 0 ? [[emptyEntries.length, 'Empty, left out']] : []),
                    [totalChars.toLocaleString(), 'Characters'],
                ]));
            } else {
                statsContainer.hide();
            }

        } else if (contentType === 'character') {
            // Load character info
            const context = getContext();
            const character = context?.characters?.find(c => c.avatar === sourceId);

            if (character) {
                const fields = ['description', 'personality', 'scenario', 'first_mes', 'mes_example'];
                const filledFields = fields.filter(f => character[f]?.trim());
                const totalChars = fields.reduce((sum, f) => sum + (character[f]?.length || 0), 0);

                statsContainer.html(statsMarkup([
                    [`${filledFields.length} of ${fields.length}`, 'Parts in use'],
                    [totalChars.toLocaleString(), 'Characters'],
                ]));
            } else {
                statsContainer.hide();
            }
        }
    } catch (e) {
        console.error('VectFox: Failed to load source stats:', e);
        statsContainer.hide();
    }
}

/**
 * Populates the source dropdown based on type
 */
async function populateSourceSelect(type) {
    const select = $('#vectfox_cv_source_select');
    select.empty().append('<option value="">Choose one</option>');

    try {
        if (type.id === 'lorebook') {
            // Import world_names from ST's world-info module (same as legacy)
            try {
                const worldInfoModule = await import('../../../../world-info.js');
                const worldNames = worldInfoModule.world_names || [];

                if (worldNames && worldNames.length > 0) {
                    worldNames.forEach(name => {
                        const escaped = StringUtils.escapeHtml(name);
                        select.append(`<option value="${escaped}">${escaped}</option>`);
                    });
                } else {
                    select.append('<option value="" disabled>No lorebooks found</option>');
                }
            } catch (importError) {
                console.warn('VectFox: Could not import world-info module:', importError);
                select.append('<option value="" disabled>Could not load lorebooks</option>');
            }

        } else if (type.id === 'character') {
            // Get available characters from context
            const context = getContext();
            const characters = context?.characters || [];

            if (characters.length > 0) {
                // Add current character at top if available
                // characterId is an array index; match on the avatar it points to.
                const currentAvatar = getCharacterLockKey(context);
                if (currentAvatar) {
                    const currentChar = characters.find(c => c.avatar === currentAvatar);
                    if (currentChar) {
                        select.append(`<option value="${StringUtils.escapeHtml(currentChar.avatar)}" selected>${StringUtils.escapeHtml(currentChar.name)} (current)</option>`);
                    }
                }

                // Add all other characters
                characters.forEach(char => {
                    // Skip if already added as current
                    if (currentAvatar && char.avatar === currentAvatar) return;
                    select.append(`<option value="${StringUtils.escapeHtml(char.avatar)}">${StringUtils.escapeHtml(char.name)}</option>`);
                });
            } else {
                select.append('<option value="" disabled>No characters found</option>');
            }
        }
    } catch (e) {
        console.error('VectFox: Failed to populate source select:', e);
        select.append('<option value="" disabled>Error loading sources</option>');
    }
}

// ============================================================================
// FILE HANDLING
// ============================================================================

/**
 * Handles file upload (lorebook JSON, character PNG/JSON)
 */
function handleFileUpload(e) {
    const file = e.target.files[0];
    if (!file) return;

    const ext = file.name.split('.').pop().toLowerCase();

    // PNG character cards need special handling (embedded JSON in tEXt chunk)
    if (ext === 'png') {
        handleCharacterPngUpload(file);
        return;
    }

    const reader = new FileReader();
    reader.onload = function(event) {
        const content = event.target.result;

        // For lorebook JSON / .lorebook uploads, parse and validate
        if (currentContentType === 'lorebook' && (ext === 'json' || ext === 'lorebook')) {
            try {
                const data = JSON.parse(content);
                // ST lorebook format has entries object (or array)
                if (data.entries) {
                    const allEntries = Array.isArray(data.entries) ? data.entries : Object.values(data.entries);
                    const nonEmptyCount = allEntries.filter(e => e && typeof e.content === 'string' && e.content.trim().length > 0).length;
                    const emptyCount = allEntries.length - nonEmptyCount;
                    sourceData = {
                        type: 'file',
                        filename: file.name,
                        content: allEntries,
                        entries: allEntries,
                        name: file.name.replace(/\.[^/.]+$/, ''),
                    };

                    // Show stats
                    const enabledCount = allEntries.filter(e => e && !e.disable).length;

                    $('#vectfox_cv_upload_zone').hide();
                    $('#vectfox_cv_upload_info').show();
                    $('#vectfox_cv_upload_filename').text(file.name);

                    const emptyNote = emptyCount > 0 ? `, ${emptyCount} empty` : '';
                    toastr.success(`Loaded lorebook: ${allEntries.length} entries (${enabledCount} enabled${emptyNote})`, 'VectFox');
                } else {
                    throw new Error('Invalid lorebook format - missing entries');
                }
            } catch (err) {
                toastr.error(`Failed to parse lorebook: ${err.message}`);
                return;
            }
        } else if (currentContentType === 'character' && ext === 'json') {
            // Character JSON file
            try {
                const data = JSON.parse(content);
                // Look for character data fields
                if (data.name || data.description || data.personality) {
                    sourceData = {
                        type: 'file',
                        filename: file.name,
                        content: data,
                        character: data,
                        name: data.name || file.name.replace(/\.[^/.]+$/, ''),
                    };

                    $('#vectfox_cv_upload_zone').hide();
                    $('#vectfox_cv_upload_info').show();
                    $('#vectfox_cv_upload_filename').text(`${data.name || file.name}`);

                    toastr.success(`Loaded character: ${data.name || 'Unknown'}`, 'VectFox');
                } else {
                    throw new Error('Invalid character format - missing name/description');
                }
            } catch (err) {
                toastr.error(`Failed to parse character: ${err.message}`);
                return;
            }
        } else {
            // Generic / Document file upload
            sourceData = {
                type: 'file',
                filename: file.name,
                content: content,
            };

            $('#vectfox_cv_upload_zone, #vectfox_cv_doc_upload_zone').hide();
            $('#vectfox_cv_upload_info, #vectfox_cv_doc_upload_info').show();
            $('#vectfox_cv_upload_filename, #vectfox_cv_doc_upload_filename').text(file.name);

            // Auto-fill document name
            if (currentContentType === 'document') {
                $('#vectfox_cv_doc_name').val(file.name.replace(/\.[^/.]+$/, ''));
            }

            toastr.success(`Loaded: ${file.name}`, 'VectFox');
        }
    };

    reader.readAsText(file);
}

/**
 * Handles PNG character card upload
 * PNG character cards have JSON data embedded in the tEXt chunk with keyword "chara"
 */
async function handleCharacterPngUpload(file) {
    try {
        // Read PNG as ArrayBuffer
        const arrayBuffer = await file.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);

        // Extract character data from PNG tEXt chunk
        const characterData = extractCharaFromPng(bytes);

        if (!characterData) {
            throw new Error('No character data found in PNG');
        }

        sourceData = {
            type: 'file',
            filename: file.name,
            content: characterData,
            character: characterData,
            name: characterData.name || file.name.replace(/\.[^/.]+$/, ''),
        };

        $('#vectfox_cv_upload_zone').hide();
        $('#vectfox_cv_upload_info').show();
        $('#vectfox_cv_upload_filename').text(`${characterData.name || file.name}`);

        // Show character stats
        const fields = ['description', 'personality', 'scenario', 'first_mes', 'mes_example'];
        const filledFields = fields.filter(f => characterData[f]?.trim());
        const totalChars = fields.reduce((sum, f) => sum + (characterData[f]?.length || 0), 0);

        toastr.success(`Loaded character: ${characterData.name} (${filledFields.length} fields, ${(totalChars/1000).toFixed(1)}k chars)`, 'VectFox');

    } catch (err) {
        console.error('VectFox: PNG parse error:', err);
        toastr.error(`Failed to parse character PNG: ${err.message}`);
    }
}

/**
 * Extracts character data from PNG tEXt chunk
 * Character cards store JSON data base64-encoded in a tEXt chunk with keyword "chara"
 * @param {Uint8Array} bytes - PNG file bytes
 * @returns {object|null} Parsed character data or null
 */
function extractCharaFromPng(bytes) {
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
    for (let i = 0; i < 8; i++) {
        if (bytes[i] !== pngSignature[i]) {
            throw new Error('Not a valid PNG file');
        }
    }

    // Read chunks
    let offset = 8; // Skip signature

    while (offset < bytes.length) {
        // Read chunk length (4 bytes, big endian)
        const length = (bytes[offset] << 24) | (bytes[offset + 1] << 16) |
                       (bytes[offset + 2] << 8) | bytes[offset + 3];
        offset += 4;

        // Read chunk type (4 bytes ASCII)
        const type = String.fromCharCode(bytes[offset], bytes[offset + 1],
                                         bytes[offset + 2], bytes[offset + 3]);
        offset += 4;

        if (type === 'tEXt') {
            // tEXt chunk: keyword (null-terminated) + text data
            const dataStart = offset;
            const dataEnd = offset + length;

            // Find null terminator for keyword
            let nullPos = dataStart;
            while (nullPos < dataEnd && bytes[nullPos] !== 0) {
                nullPos++;
            }

            const keyword = new TextDecoder().decode(bytes.slice(dataStart, nullPos));

            if (keyword === 'chara') {
                // Get the base64 data after the null terminator
                const base64Data = new TextDecoder().decode(bytes.slice(nullPos + 1, dataEnd));

                // Decode base64 to JSON
                try {
                    const jsonStr = atob(base64Data);
                    const charData = JSON.parse(jsonStr);

                    // Handle V2 format (data wrapped in 'data' object)
                    if (charData.spec === 'chara_card_v2' && charData.data) {
                        return charData.data;
                    }

                    return charData;
                } catch (e) {
                    console.error('VectFox: Failed to decode character data:', e);
                    throw new Error('Invalid character data in PNG');
                }
            }
        }

        // Skip chunk data and CRC (4 bytes)
        offset += length + 4;

        // Safety check for IEND
        if (type === 'IEND') break;
    }

    return null;
}

/**
 * Clears uploaded file
 */
function clearUpload() {
    sourceData = null;
    $('#vectfox_cv_upload_zone, #vectfox_cv_doc_upload_zone').show();
    $('#vectfox_cv_upload_info, #vectfox_cv_doc_upload_info').hide();
    $('#vectfox_cv_file_input, #vectfox_cv_doc_file_input').val('');
}

/**
 * Fetches content from URL
 */
async function fetchUrl() {
    const url = $('#vectfox_cv_url_input').val().trim();
    if (!url) {
        toastr.warning('Please enter a URL');
        return;
    }

    // Validate URL format
    try {
        new URL(url);
    } catch {
        toastr.warning('Please enter a valid URL (including http:// or https://)');
        return;
    }

    const status = $('#vectfox_cv_url_status');
    const preview = $('#vectfox_cv_url_preview');
    status.text('Fetching…').removeClass('vf-warning');
    preview.hide();

    try {
        // The server fetches the page (the browser can't, because of CORS)
        // and returns raw HTML; Readability extracts the article text.
        const response = await fetch('/api/search/visit', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ url, html: true }),
        });

        if (!response.ok) {
            throw new Error(response.status === 400
                ? 'The server refused this URL (it must be a public http(s) address without a port)'
                : `HTTP ${response.status}`);
        }

        const html = await response.text();
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const article = new Readability(doc).parse();
        const content = (article?.textContent || doc.body?.innerText || '')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();

        if (!content || content.length < 50) {
            throw new Error('No meaningful content found on page');
        }

        sourceData = {
            type: 'url',
            url: url,
            content: content,
            title: article?.title || doc.title || url,
        };

        status.text('');

        // Show preview
        $('#vectfox_cv_url_title').text(sourceData.title);
        $('#vectfox_cv_url_chars').text(content.length.toLocaleString());
        preview.show();

        toastr.success(`Fetched ${content.length.toLocaleString()} characters`, 'VectFox');

    } catch (e) {
        console.error('VectFox: URL fetch failed:', e);
        status.text(e.message).addClass('vf-warning');
        toastr.error('Failed to fetch URL: ' + e.message);
    }
}

// ============================================================================
// WIKI SOURCE (UNIFIED PICKER WORKFLOW)
// ============================================================================
// Single path: paste URL (or click a recent wiki) -> Wiki Picker modal ->
// picked pages flow directly into sourceData, Auto-Reformat, and Vectorize.
// All remote strings (wiki names, titles, errors) are rendered with .text().

let wikiLibraryUnsubs = [];
let currentBasketSelectionHash = null; // hash of the materialized basket's selectionDescriptor

function teardownWikiLibraryEvents() {
    for (const unsub of wikiLibraryUnsubs) {
        try { unsub(); } catch { /* already gone */ }
    }
    wikiLibraryUnsubs = [];
}

/**
 * Renders the Selected Pages summary card in Step 2.
 */
function showWikiPreview(basket) {
    const pages = basket.pages ?? [];
    const combinedContent = basket.combinedContent ?? "";
    const wikiCount = basket.libraryIds?.length ?? 0;
    const legacyCount = basket.legacyKeys?.length ?? 0;

    $("#vectfox_cv_wiki_title").text(`${pages.length} page${pages.length === 1 ? "" : "s"} ready`);
    $("#vectfox_cv_wiki_chars").text(combinedContent.length.toLocaleString());
    $("#vectfox_cv_wiki_sources_count").text(
        wikiCount > 0 ? `from ${wikiCount} wiki${wikiCount === 1 ? "" : "s"}` : "",
    );

    const legacyNote = $("#vectfox_cv_wiki_legacy_note");
    if (legacyCount > 0) {
        legacyNote.text(`${legacyCount} page${legacyCount === 1 ? "" : "s"} cached with the older parser — use Download again for full infoboxes and tables.`).show();
    } else {
        legacyNote.hide().text("");
    }

    const pageList = $("#vectfox_cv_wiki_page_list").empty();
    for (const page of pages) {
        pageList.append($("<li>").text(String(page.title)));
    }
    $("#vectfox_cv_wiki_pages_details").prop("open", pages.length <= 15);
    $("#vectfox_cv_wiki_preview").show();
}

/**
 * Renders up to 6 clickable "Recent wikis" pills below the URL input.
 */
async function renderRecentWikiPills() {
    const container = $("#vectfox_cv_wiki_recent").empty();
    const libraries = await wikiLibrary.listLibraries();
    if (libraries.length === 0) {
        container.hide();
        return;
    }
    container.append($("<span class=\"vf-note\">").text("Recent:"));
    for (const lib of libraries.slice(0, 6)) {
        container.append(
            $("<button type=\"button\" class=\"vf-btn\">")
                .text(lib.name)
                .attr("title", lib.apiUrl || lib.name)
                .on("click", async () => {
                    const { openWikiPicker } = await import("./wiki-library.js");
                    await openWikiPicker({ libraryId: lib.id, onUse: useBasketAsWikiSource });
                }),
        );
    }
    container.show();
}

/**
 * Connects the pasted URL (if any) and opens the unified Wiki Picker modal.
 */
async function handleOpenWikiPickerFromUrl() {
    const urlInput = $("#vectfox_cv_wiki_url");
    const url = urlInput.val()?.trim() ?? "";
    const status = $("#vectfox_cv_wiki_status").removeClass("vf-warning").empty();

    if (!url) {
        const { openWikiPicker } = await import("./wiki-library.js");
        await openWikiPicker({ onUse: useBasketAsWikiSource });
        return;
    }

    const btn = $("#vectfox_cv_wiki_open_picker");
    btn.prop("disabled", true).text("Connecting…");
    try {
        const { library, suggestedTitle } = await wikiLibrary.connectWiki(url);
        urlInput.val("");
        await renderRecentWikiPills();
        const { openWikiPicker } = await import("./wiki-library.js");
        await openWikiPicker({ libraryId: library.id, suggestedTitle, onUse: useBasketAsWikiSource });
    } catch (err) {
        status.addClass("vf-warning").empty().append($("<span>").text(err?.message || "Could not connect to this wiki."));
        if (err instanceof WikiScrapeError && err.suggestion) {
            status.append(
                $("<button type=\"button\" class=\"vf-btn\">")
                    .text(`Use ${err.suggestion}`)
                    .on("click", () => {
                        urlInput.val(err.suggestion);
                        handleOpenWikiPickerFromUrl();
                    }),
            );
        }
    } finally {
        btn.prop("disabled", false).text("Choose pages");
    }
}

/**
 * Re-downloads all currently selected pages with the latest action=parse converter.
 */
async function handleRefreshSelectedWikiPages() {
    if (wikiLibrary.isBusy()) {
        toastr.warning("A wiki download is already running — stop it first.", "VectFox");
        return;
    }
    const rows = await wikiLibrary.getBasket();
    if (rows.length === 0) return;

    const status = $("#vectfox_cv_wiki_status").removeClass("vf-warning").text("Downloading the pages again…");
    const btn = $("#vectfox_cv_wiki_refresh_selection").prop("disabled", true);
    try {
        const result = await wikiLibrary.fetchContentForKeys(rows.map(r => r.pageKey), { forceRefresh: true });
        status.empty();
        toastr.success(`Refreshed ${result.fetched} page(s)`, "VectFox");
        await applyBasketAsSource({ promptForUnfetched: false, quiet: true });
    } catch (err) {
        status.addClass("vf-warning").text(err?.message || "Refresh failed.");
        toastr.error(`Refresh failed: ${err?.message || err}`, "VectFox");
    } finally {
        btn.prop("disabled", false);
    }
}

/**
 * Wires the unified Wiki source section each time Step 2 renders for wiki.
 */
async function initWikiSourceSection() {
    teardownWikiLibraryEvents();
    await wikiLibrary.isStoreAvailable();

    $("#vectfox_cv_wiki_open_picker").on("click", handleOpenWikiPickerFromUrl);
    $("#vectfox_cv_wiki_url").on("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            handleOpenWikiPickerFromUrl();
        }
    });
    $("#vectfox_cv_wiki_edit_selection").on("click", async () => {
        const { openWikiPicker } = await import("./wiki-library.js");
        await openWikiPicker({ onUse: useBasketAsWikiSource });
    });
    $("#vectfox_cv_wiki_refresh_selection").on("click", handleRefreshSelectedWikiPages);
    $("#vectfox_cv_wiki_clear_selection").on("click", async () => {
        const rows = await wikiLibrary.getBasket();
        if (rows.length === 0) return;
        const confirmed = await confirmDialog(
            `Clear all ${rows.length} selected page(s)?\nCached page text stays in your local wiki cache.`,
            { okButton: "Clear selection", cancelButton: "Keep" },
        );
        if (confirmed) {
            await wikiLibrary.clearBasket();
        }
    });

    wikiLibraryUnsubs.push(wikiLibrary.on("library-updated", () => {
        renderRecentWikiPills().catch(() => {});
    }));
    wikiLibraryUnsubs.push(wikiLibrary.on("basket-changed", () => {
        applyBasketAsSource({ promptForUnfetched: false, quiet: true }).catch(() => {});
    }));
    wikiLibraryUnsubs.push(wikiLibrary.on("pages-fetched", () => {
        applyBasketAsSource({ promptForUnfetched: false, quiet: true }).catch(() => {});
    }));

    await renderRecentWikiPills();
    await applyBasketAsSource({ promptForUnfetched: false, quiet: true });
}

/**
 * Materializes the persistent selection basket into sourceData (so Auto-Reformat
 * and Vectorize need zero special-casing).
 *
 * @param {object} [options]
 * @param {boolean} [options.promptForUnfetched=true]
 * @param {boolean} [options.quiet=false]
 * @returns {Promise<boolean>} True when sourceData was set
 */
async function applyBasketAsSource({ promptForUnfetched = true, quiet = false } = {}) {
    const basket = await wikiLibrary.materializeBasket();

    if (basket.pageCount === 0 && basket.unfetchedKeys.length === 0) {
        if (!quiet) {
            toastr.info("No wiki pages selected yet — use \"Choose pages\" first.", "VectFox");
        }
        sourceData = null;
        currentBasketSelectionHash = null;
        $("#vectfox_cv_wiki_preview").hide();
        renderReformatSection();
        return false;
    }

    if (basket.unfetchedKeys.length > 0 && promptForUnfetched) {
        const confirmed = await confirmDialog(
            `${basket.unfetchedKeys.length} selected page(s) haven't been downloaded yet.\n\nDownload them now?`,
            { okButton: "Download pages", cancelButton: "Use cached pages only" },
        );
        if (confirmed) {
            if (wikiLibrary.isBusy()) {
                toastr.warning("A wiki download is already running — stop it first.");
            } else {
                try {
                    const result = await wikiLibrary.fetchContentForKeys(basket.unfetchedKeys);
                    toastr.success(`Downloaded ${result.fetched} page(s)`, "VectFox");
                } catch (e) {
                    toastr.error("Download failed: " + (e.message ?? e), "VectFox");
                }
            }
            return applyBasketAsSource({ promptForUnfetched: false, quiet });
        }
    }

    if (basket.pageCount === 0) {
        if (!quiet) {
            toastr.warning("None of the selected pages have downloaded content yet.", "VectFox");
        }
        sourceData = null;
        currentBasketSelectionHash = null;
        $("#vectfox_cv_wiki_preview").hide();
        renderReformatSection();
        return false;
    }

    sourceData = {
        type: "wiki",
        wikiType: "library",
        url: "",
        content: basket.combinedContent,
        pages: basket.pages,
        pageCount: basket.pageCount,
        name: basket.name,
        selectionDescriptor: basket.selectionDescriptor,
    };
    const { getStringHash } = await import("../../../../utils.js");
    currentBasketSelectionHash = getStringHash(basket.selectionDescriptor);
    showWikiPreview(basket);
    renderReformatSection();
    return true;
}

/**
 * Entry point called by the Wiki Picker modal's "Continue with N pages" button.
 */
export async function useBasketAsWikiSource() {
    openContentVectorizer("wiki");
    if (currentContentType !== "wiki") return; // Something else is still running.
    await applyBasketAsSource({ promptForUnfetched: false });
}

// ============================================================================
// YOUTUBE TRANSCRIPT
// ============================================================================

/**
 * Fetches YouTube transcript
 */
async function fetchYouTubeTranscript() {
    const url = $('#vectfox_cv_youtube_url').val().trim();
    const lang = $('#vectfox_cv_youtube_lang').val().trim();

    if (!url) {
        toastr.warning('Please enter a YouTube URL or video ID');
        return;
    }

    const videoId = parseYouTubeId(url);
    if (!videoId) {
        toastr.warning('Could not parse YouTube video ID');
        return;
    }

    const status = $('#vectfox_cv_youtube_status');
    const preview = $('#vectfox_cv_youtube_preview');
    const fetchBtn = $('#vectfox_cv_fetch_youtube');

    status.text('Fetching…').removeClass('vf-warning');
    preview.hide();
    fetchBtn.prop('disabled', true);

    try {
        const response = await fetch('/api/search/transcript', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ id: videoId, lang: lang || undefined }),
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(error || `HTTP ${response.status}`);
        }

        const transcript = await response.text();

        if (!transcript || transcript.length < 50) {
            throw new Error('No transcript available for this video');
        }

        sourceData = {
            type: 'youtube',
            videoId: videoId,
            url: `https://youtube.com/watch?v=${videoId}`,
            content: transcript,
            lang: lang || 'auto',
            name: `YouTube-${videoId}`,
        };

        status.text('');
        fetchBtn.prop('disabled', false);

        // Show preview with estimated duration (assuming ~150 words/min speaking rate, ~5 chars/word)
        const estimatedMinutes = Math.round(transcript.length / 750);
        $('#vectfox_cv_youtube_title').text(`Transcript loaded (${videoId})`);
        $('#vectfox_cv_youtube_chars').text(transcript.length.toLocaleString());
        $('#vectfox_cv_youtube_duration').text(`~${estimatedMinutes}`);
        preview.show();

        toastr.success(`Fetched transcript: ${transcript.length.toLocaleString()} characters`, 'VectFox');

    } catch (e) {
        console.error('VectFox: YouTube fetch failed:', e);
        status.text(e.message).addClass('vf-warning');
        fetchBtn.prop('disabled', false);
        toastr.error('Failed to fetch transcript: ' + e.message);
    }
}

/**
 * Parses YouTube video ID from URL or ID string
 */
function parseYouTubeId(url) {
    // If already looks like an ID (11 chars, alphanumeric + _ -)
    if (/^[a-zA-Z0-9_-]{11}$/.test(url)) {
        return url;
    }

    // Parse from various YouTube URL formats
    const regex = /^.*(?:(?:youtu\.be\/|v\/|vi\/|u\/\w\/|embed\/|shorts\/)|(?:(?:watch)?\?v(?:i)?=|&v(?:i)?=))([^#&?]*).*/;
    const match = url.match(regex);
    return (match?.length && match[1]) ? match[1] : null;
}

// ============================================================================
// CHAT FILE HANDLING
// ============================================================================

/**
 * Parse the character name from a SillyTavern export filename.
 * Pattern: "{CharacterName} - YYYY-MM-DD@HHhMMmSSs.{ext}"
 * Falls back to the full stem when the pattern doesn't match.
 * CJK and other Unicode chars survive unchanged.
 */
function extractCharNameFromArchiveFilename(filename) {
    const stem = filename.replace(/\.(jsonl|json|txt)$/i, '');
    const m = stem.match(/^(.*?)\s+-\s+\d{4}-\d{2}-\d{2}@\d{2}h\d{2}m\d{2}s$/);
    return (m ? m[1] : stem).trim();
}

/**
 * Compute a hex SHA-1 digest of text via SubtleCrypto.
 * Used as a stable, content-derived archive UUID when the file lacks chat_metadata.integrity.
 * @param {string} text
 * @returns {Promise<string>}
 */
async function sha1Hex(text) {
    const buf = new TextEncoder().encode(text);
    const hash = await crypto.subtle.digest('SHA-1', buf);
    return Array.from(new Uint8Array(hash))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
}

/**
 * Handles chat file upload (.txt, .jsonl, .json)
 * Supports SillyTavern JSONL backup format (first line = metadata, rest = messages)
 */
async function handleChatFileUpload(e) {
    const file = e.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async function(event) {
        const content = event.target.result;
        const ext = file.name.split('.').pop().toLowerCase();

        let messages = [];
        let metadata = null;
        let parseError = null;

        try {
            if (ext === 'jsonl') {
                // SillyTavern JSONL format:
                // Line 1: metadata object with user_name, character_name, create_date, chat_metadata
                // Lines 2+: message objects with name, is_user, is_system, send_date, mes, extra
                const lines = content.split('\n').filter(l => l.trim());

                for (let i = 0; i < lines.length; i++) {
                    const parsed = JSON.parse(lines[i]);

                    // First line is usually metadata (has chat_metadata or user_name fields)
                    if (i === 0 && (parsed.chat_metadata || parsed.user_name || parsed.character_name)) {
                        metadata = parsed;
                        continue;
                    }

                    // Skip system messages and lines without content
                    if (parsed.is_system) continue;
                    if (!parsed.mes && !parsed.text && !parsed.content) continue;

                    // Normalize message format
                    messages.push({
                        name: parsed.name || (parsed.is_user ? 'User' : 'Assistant'),
                        mes: parsed.mes || parsed.text || parsed.content || '',
                        is_user: parsed.is_user || false,
                        send_date: parsed.send_date,
                    });
                }

            } else if (ext === 'json') {
                // Could be ST chat export or array of messages
                const data = JSON.parse(content);

                if (Array.isArray(data)) {
                    // Array of messages — skip system messages (parity with .jsonl handling)
                    messages = data
                        .filter(m => !m.is_system && (m.mes || m.text || m.content))
                        .map(m => ({
                            name: m.name || (m.is_user ? 'User' : 'Assistant'),
                            mes: m.mes || m.text || m.content || '',
                            is_user: m.is_user || false,
                            send_date: m.send_date,
                        }));
                } else if (data.chat || data.messages) {
                    // Object with chat/messages array — skip system messages
                    const arr = data.chat || data.messages;
                    metadata = { user_name: data.user_name, character_name: data.character_name };
                    messages = arr
                        .filter(m => !m.is_system && (m.mes || m.text || m.content))
                        .map(m => ({
                            name: m.name || (m.is_user ? 'User' : 'Assistant'),
                            mes: m.mes || m.text || m.content || '',
                            is_user: m.is_user || false,
                            send_date: m.send_date,
                        }));
                } else if (data.mes || data.text || data.content) {
                    // Single message object
                    messages = [{
                        name: data.name || 'Message',
                        mes: data.mes || data.text || data.content || '',
                        is_user: data.is_user || false,
                    }];
                }

            } else if (ext === 'txt') {
                // Plain text - try to detect chat format
                // Check for "Name: message" format (common in chat logs)
                const chatPattern = /^(.+?):\s*(.+)$/gm;
                const matches = [...content.matchAll(chatPattern)];

                if (matches.length > 2) {
                    // Looks like a chat log
                    messages = matches.map(m => ({
                        name: m[1].trim(),
                        mes: m[2].trim(),
                        is_user: /^(you|user|me|myself)$/i.test(m[1].trim()),
                    }));
                } else {
                    // Plain text, treat as single content block
                    messages = [{ mes: content, name: 'Document', is_user: false }];
                }
            }
        } catch (err) {
            parseError = err;
            console.error('VectFox: Chat file parse error:', err);
        }

        if (parseError || messages.length === 0) {
            toastr.error(`Failed to parse chat file: ${parseError?.message || 'No messages found'}`);
            return;
        }

        // Determine character name from metadata or first non-user message
        let characterName = metadata?.character_name || 'Unknown';
        if (characterName === 'Unknown') {
            const firstCharMessage = messages.find(m => !m.is_user);
            if (firstCharMessage?.name) characterName = firstCharMessage.name;
        }

        // Derive a stable archive UUID for EventBase ingestion.
        // Priority: chat_metadata.integrity (jsonl only) → SHA-1 of raw file content.
        const integrity = metadata?.chat_metadata?.integrity;
        const archiveUUID = integrity || await sha1Hex(content);
        if (!integrity) {
            console.warn(`[VectFox] Archive "${file.name}" has no chat_metadata.integrity — using SHA-1 hash as UUID`);
        }

        const filenameCharName = extractCharNameFromArchiveFilename(file.name)
            || metadata?.character_name
            || 'archive';

        // Store as sourceData
        sourceData = {
            type: 'file',
            filename: file.name,
            content: messages,
            messages: messages,
            metadata: metadata,
            characterName: characterName,
            archiveUUID,
            filenameCharName,
        };

        // Show upload info
        $('#vectfox_cv_chat_upload_zone').hide();
        $('#vectfox_cv_chat_upload_info').show();
        $('#vectfox_cv_chat_upload_filename').text(file.name);

        // Show stats
        const totalChars = messages.reduce((sum, m) => sum + (m.mes?.length || 0), 0);

        $('#vectfox_cv_chat_upload_stats').show().html(statsMarkup([
            [messages.length.toLocaleString(), 'Messages'], [characterName, 'Character'], [totalChars.toLocaleString(), 'Characters'],
        ]));

        toastr.success(`Loaded ${messages.length} messages from ${file.name}`, 'VectFox');
    };

    reader.readAsText(file);
}

/**
 * Clears chat upload
 */
function clearChatUpload() {
    sourceData = null;
    $('#vectfox_cv_chat_upload_zone').show();
    $('#vectfox_cv_chat_upload_info').hide();
    $('#vectfox_cv_chat_upload_stats').hide();
    $('#vectfox_cv_chat_file_input').val('');
}

// ============================================================================
// PREVIEW & VECTORIZATION
// ============================================================================

/**
 * Previews how content will be chunked
 */
async function previewChunks() {
    const type = getContentType(currentContentType);
    const source = getSourceData();

    if (!source) {
        toastr.warning('Please select or enter content first');
        return;
    }

    // EventBase is the exclusive chat pipeline — chat content is processed
    // by LLM event extraction at vectorize time, not chunked synchronously,
    // so there's nothing meaningful to preview. Mirrors the production gate
    // at startVectorization() so chat never reaches the chunk-prepare path.
    if (currentContentType === 'chat') {
        $('#vectfox_cv_preview_section').prop('hidden', false);
        $('#vectfox_cv_preview_content').html(messageMarkup('A chat has no preview: the AI reads it and writes down what happened. Vectorize starts that.'));
        return;
    }

    // Auto-Reformat, once accepted, already IS the final chunk set — nothing
    // to mechanically re-chunk. Show the frozen result instead of running
    // chunkText(), mirroring the chat/EventBase special case above.
    if (isReformatSupportedType() && currentSettings.reformat?.accepted) {
        $('#vectfox_cv_preview_section').prop('hidden', false);
        const reformatContainer = $('#vectfox_cv_preview_content');
        reformatContainer.html(messageMarkup('Loading…'));
        try {
            const { getReformatCache } = await import('../core/reformat-store.js');
            const frozen = getReformatCache(currentSettings.reformat.sourceHash);
            const chunks = frozen?.chunks || [];
            if (chunks.length === 0) {
                reformatContainer.html(messageMarkup('The accepted entries are gone. Run Auto-Reformat again.', true));
                return;
            }
            reformatContainer.html(previewMarkup(chunks.map(({ text, metadata }) => ({ text, title: metadata?.name }))));
        } catch (e) {
            console.error('VectFox: Auto-Reformat preview failed:', e);
            reformatContainer.html(messageMarkup(`The preview failed: ${e.message}`, true));
        }
        return;
    }

    // Show preview section
    $('#vectfox_cv_preview_section').prop('hidden', false);
    const container = $('#vectfox_cv_preview_content');
    container.html(messageMarkup('Preparing…'));

    try {
        // Import modules for content resolution and chunking
        const { chunkText } = await import('../core/chunking.js');
        const { resolveAndPrepareContent } = await import('../core/content-sources.js');

        // Resolve and prepare content (handles 'select' type sources like lorebooks)
        const prepared = await resolveAndPrepareContent(currentContentType, source, currentSettings);
        const contentText = prepared.text;

        if (!contentText || (Array.isArray(contentText) && contentText.length === 0)) {
            container.html(messageMarkup('Could not load the content. Check what you chose.', true));
            return;
        }

        const chunks = await chunkText(contentText, {
            strategy: currentSettings.strategy || type.defaultStrategy,
            chunkSize: currentSettings.chunkSize || type.defaults.chunkSize,
            batchSize: currentSettings.batchSize || 4,
        });

        // Handle empty or undefined chunks
        if (!chunks || chunks.length === 0) {
            container.html(messageMarkup('This gives no entries. The content may be empty or too short.', true));
            return;
        }

        // Calculate total chars for average
        const totalChars = Array.isArray(contentText)
            ? contentText.reduce((sum, t) => sum + (t?.length || 0), 0)
            : contentText.length;
        container.html(previewMarkup(chunks.map(chunk => ({ text: chunk.text || chunk })), totalChars));

    } catch (e) {
        console.error('VectFox: Preview failed:', e);
        container.html(messageMarkup(`The preview failed: ${e.message}`, true));
    }
}

/**
 * Gets the source data based on current selections
 */
function getSourceData() {
    const type = getContentType(currentContentType);

    // A file, a fetched page or chosen wiki pages. Not a file when the user went back to another way.
    const way = chosenWay();
    if (sourceData && (!way || way === 'upload')) {
        return sourceData;
    }

    switch (type.id) {
        case 'document': {
            const pasteContent = way === 'paste' && $('#vectfox_cv_paste_text').val().trim();
            if (pasteContent) {
                return {
                    type: 'paste',
                    content: pasteContent,
                    name: $('#vectfox_cv_doc_name').val() || 'Pasted Document',
                };
            }
            break;
        }

        case 'lorebook': {
            const selectVal = $('#vectfox_cv_source_select').val();
            if (selectVal && way === 'existing') {
                return {
                    type: 'select',
                    id: selectVal,
                    name: selectVal,
                };
            }
            break;
        }

        case 'character': {
            const selectVal = $('#vectfox_cv_source_select').val();
            if (selectVal && way === 'existing') {
                const context = getContext();
                const char = context?.characters?.find(c => c.avatar === selectVal);
                return {
                    type: 'select',
                    id: selectVal,
                    name: char?.name || selectVal,
                };
            }
            break;
        }

        case 'chat': {
            if (way === 'current') {
                // Use current chat
                const context = getContext();
                if (context?.chatId && context?.chat?.length > 0) {
                    return {
                        type: 'current',
                        id: context.chatId,
                        name: context.name2 || 'Chat',
                        content: context.chat,
                    };
                }
            }
            // If upload tab is active but no file loaded, sourceData will be null
            // and we'll fall through to return null
            break;
        }

        case 'url': {
            // URL type should have sourceData set by fetchUrl()
            // If not, check if URL input has a value (user hasn't clicked fetch yet)
            const urlInput = $('#vectfox_cv_url_input').val()?.trim();
            if (urlInput) {
                toastr.warning('Please click "Fetch" to load the URL content first');
            }
            break;
        }

        case 'wiki': {
            // Wiki type should have sourceData set by scraping/selecting pages
            const wikiUrl = $('#vectfox_cv_wiki_url').val()?.trim();
            if (wikiUrl) {
                toastr.warning('Please use "Choose pages" first');
            }
            break;
        }

        case 'youtube': {
            // YouTube type should have sourceData set by fetchYouTubeTranscript()
            const ytUrl = $('#vectfox_cv_youtube_url').val()?.trim();
            if (ytUrl) {
                toastr.warning('Please click "Fetch" to load the transcript first');
            }
            break;
        }
    }

    return null;
}

/**
 * Chats: extract what is not extracted yet, without resetting.
 * Everything else: insert the chunks that a stopped or failed run left out.
 */
async function startContinueVectorization() {
    if (isBusy()) return;

    syncStartFromMessageFromUI();

    const source = getSourceData();
    if (!source) {
        toastr.warning('Please select or enter content first');
        return;
    }

    // Only chat (EventBase) requires an LLM during vectorization; non-chat
    // sources only need an LLM if the user explicitly clicks "Run Auto-Reformat".
    const mergedSettings = resolveEffectiveSettings(currentSettings);
    if (currentContentType === 'chat') {
        const llmCheck = validateLLMConfig(mergedSettings);
        if (!llmCheck.ok) {
            toastr.error(
                `${llmCheck.reason} Open VectFox → Settings → Connections and fill in the required fields.`,
                'Configuration required',
                { timeOut: 8000 }
            );
            return;
        }
    }

    if (currentContentType === 'chat' && (source.type === 'current' || source.type === 'file')) {
        return _runEventBaseBackfill();
    }

    const unfinished = findUnfinishedCollection(currentContentType, source, mergedSettings);
    if (!unfinished) {
        toastr.info('There is no stopped run of this content to continue. Use Vectorize to start one.', 'VectFox');
        return;
    }

    let finishAfterwards = false;
    isVectorizing = true;
    activeVectorizeAbortController = new AbortController();
    showBusy();
    progressTracker.setCancelHandler(() => stopActiveVectorization());

    try {
        const result = await continueVectorization(unfinished, {
            contentType: currentContentType,
            source: source,
            settings: mergedSettings,
            abortSignal: activeVectorizeAbortController.signal,
        });
        if (result.chunkCount === 0) {
            // Already up to date — message shown by vectorizeContent
        } else {
            toastr.success(`Inserted ${result.chunkCount} new chunks`, 'VectFox');
        }
        finishAfterwards = true;
    } catch (e) {
        const isStopped = e?.name === 'AbortError' || String(e?.message || '').toLowerCase().includes('stopped by user');
        if (isStopped) {
            toastr.info('Vectorization stopped. Use Continue to finish it.', 'VectFox');
            return;
        }
        console.error('VectFox: Continue vectorization failed:', e);
        toastr.error('Vectorization failed: ' + e.message, 'VectFox');
    } finally {
        progressTracker.clearCancelHandler();
        isVectorizing = false;
        activeVectorizeAbortController = null;
        announceNewContent();
        showBusy();
        if (finishAfterwards) finishRun();
    }
}

/**
 * Runs EventBase ingestion for the current chat (live) or an uploaded archive file.
 * Called by startVectorization / continueVectorization for all chat content types.
 */
async function _runEventBaseBackfill({ resetCaches = false } = {}) {
    if (isBusy()) return;

    syncStartFromMessageFromUI();

    console.log(`[EventBase] _runEventBaseBackfill: starting... (resetCaches=${resetCaches})`);

    let finishAfterwards = false;
    isVectorizing = true;
    activeVectorizeAbortController = new AbortController();
    showBusy();
    progressTracker.setCancelHandler(() => stopActiveVectorization());

    try {
        const { runEventBaseIngestion } = await import('../core/eventbase-workflow.js');
        const { chunkText } = await import('../core/chunking.js');
        const context = getContext();
        const settings = extension_settings.vectfox || {};
        const source = getSourceData();

        // Vectorize button = fresh start. Drop BOTH "already-extracted" caches for
        // this chat so ingestion re-runs from the chosen Start-From message instead
        // of fast-forwarding. Clears the stale-tip trap: a tip left over from a
        // previously-deleted collection makes the tip-based fast-forward skip every
        // window → "0 events extracted". Continue passes resetCaches=false to keep
        // the caches and only backfill new messages.
        const maybeResetCaches = async (uuid) => {
            if (!resetCaches || !uuid) return;
            // Routes through prepareForFreshExtraction (single source of truth for
            // "user wants fresh re-extraction"). The returned { skipTipFallback: true }
            // is also threaded into vectorizeAll / runEventBaseIngestion below via the
            // `resetCaches` truthiness — keeping both legs of the dual-mechanism fix
            // (clear caches + bypass Qdrant tip fallback) coordinated through one call.
            const { prepareForFreshExtraction } = await import('../core/eventbase-store.js');
            await prepareForFreshExtraction(uuid);
        };

        let messages, chatUUID, collectionIdOverride = null, archiveIndexOffset = 0; // only used by archive route

        if (source?.type === 'file') {
            // Archive upload route — .jsonl / .json / .txt
            if (!source.messages?.length) {
                toastr.warning('Archive contains no usable messages', 'EventBase');
                return;
            }
            const { getIngestibleMessages } = await import('../core/eventbase-store.js');
            const allMessages = getIngestibleMessages(source.messages);
            archiveIndexOffset = startFromMessage > 1 ? Math.min(startFromMessage - 1, allMessages.length) : 0;
            if (archiveIndexOffset > 0) {
                console.log(`[EventBase] Archive start-from message ${startFromMessage} — skipping first ${archiveIndexOffset} messages, ${allMessages.length - archiveIndexOffset} remaining`);
            }
            messages = allMessages.slice(archiveIndexOffset);
            chatUUID = source.archiveUUID;
            collectionIdOverride = buildArchiveEventCollectionId({
                filenameCharName: source.filenameCharName,
                archiveUUID: source.archiveUUID,
                backend: settings.vector_backend,
            });
            await maybeResetCaches(chatUUID);
            console.log(`[EventBase] Archive upload route — collection: ${collectionIdOverride}, messages: ${messages.length}`);

            const parallelWindows = parseInt($('#vectfox_cv_parallel_windows').val()) || 1;
            const result = await runEventBaseIngestion({
                messages,
                chatUUID,
                settings,
                abortSignal: activeVectorizeAbortController.signal,
                parallelWindows,
                collectionIdOverride,
                indexOffset: archiveIndexOffset,
                // When the caller cleared the caches (Reset & Vectorize popup), also
                // bypass the tip-based fallback in the workflow — otherwise the workflow
                // re-derives the tip from Qdrant contents and silently fast-forwards past
                // everything we wanted re-extracted. See 2026-05-30 bug report.
                skipTipFallback: resetCaches,
            });

            if (activeVectorizeAbortController?.signal?.aborted) {
                progressTracker.complete(false, `Stopped — saved ${result.eventsExtracted} events from ${result.windowsProcessed} windows so far`);
                toastr.info('EventBase ingestion stopped', 'VectFox');
            } else {
                progressTracker.complete(true, `EventBase: extracted ${result.eventsExtracted} events from ${result.windowsProcessed} windows`);
                toastr.success(`EventBase: extracted ${result.eventsExtracted} events across ${result.windowsProcessed} windows`, 'VectFox');
                finishAfterwards = true;
            }
        } else {
            // Live chat route — delegate entirely to vectorizeAll (same path as Sync Chat button)
            console.log('[EventBase] Context chat length:', context.chat?.length);
            if (!Array.isArray(context.chat) || context.chat.length === 0) {
                toastr.warning('No chat messages to process', 'EventBase');
                return;
            }

            chatUUID = getChatUUID();
            await maybeResetCaches(chatUUID);

            // Coverage-marker continuation (C4): instead of warning/blocking when
            // backfill window size differs from prior runs or Auto-Sync runs,
            // stamp the coverage marker from existing events so Continue only
            // extracts uncovered messages past the highest existing event.
            let respectCoverageMarker = false;
            if (!resetCaches && chatUUID) {
                try {
                    const { findEventBaseCollectionIdsForChat, stampAutoSyncMarker } = await import('../core/eventbase-store.js');
                    const { getRegistryBackend } = await import('../core/collection-ids.js');
                    const { getSavedHashes } = await import('../core/core-vector-api.js');
                    const backend = getRegistryBackend(settings.vector_backend);
                    const candidates = findEventBaseCollectionIdsForChat(chatUUID, backend);
                    if (candidates.length > 0) {
                        const targetId = candidates[0].registryKey || candidates[0].collectionId;
                        const saved = await getSavedHashes(targetId, settings, false);
                        const hasHashes = Array.isArray(saved)
                            ? saved.length > 0
                            : (Array.isArray(saved?.hashes) && saved.hashes.length > 0);
                        if (hasHashes) {
                            await stampAutoSyncMarker(chatUUID, settings);
                            respectCoverageMarker = true;
                        }
                    }
                } catch (err) {
                    console.warn('[EventBase] Coverage marker probe failed on Continue — proceeding with standard dedup:', err?.message || err);
                }
            }

            const legacyStrategy = currentSettings.strategy || 'per_message';
            const legacyBatchSize = Number(currentSettings.batchSize) || 4;
            const legacyChunks = await chunkText(context.chat.filter(m => m.mes && m.mes.trim().length > 0), {
                strategy: legacyStrategy,
                chunkSize: currentSettings.chunkSize || 1000,
                batchSize: legacyBatchSize,
            });
            const legacyTotalChunks = Array.isArray(legacyChunks) ? legacyChunks.length : 0;
            const parallelWindows = parseInt($('#vectfox_cv_parallel_windows').val()) || 1;

            await vectorizeAll(settings, activeVectorizeAbortController.signal, {
                startFromMessage,
                parallelWindows,
                respectCoverageMarker,
                progressPlan: {
                    strategy: legacyStrategy,
                    batchSize: legacyBatchSize,
                    totalChunks: legacyTotalChunks,
                },
                skipTipFallback: resetCaches,
            });

            if (!activeVectorizeAbortController?.signal?.aborted) {
                finishAfterwards = true;
            }
        }
    } catch (e) {
        const isStopped = e?.name === 'AbortError' || String(e?.message || '').toLowerCase().includes('stopped by user');
        if (isStopped) {
            toastr.info('EventBase ingestion stopped', 'VectFox');
            console.log('[EventBase] Ingestion stopped by user');
            return;
        }
        // Insert failed after 3 retries — surface the underlying Qdrant error in a
        // popup so the user can see WHY (rate-limit / disk full / collection
        // schema mismatch / etc). A toast is too short for the multi-line errors
        // Qdrant tends to return; a popup gives the user something to copy and
        // share when reporting the problem.
        if (e?.code === 'insert_failed_max_retries') {
            console.error('[EventBase] Insert failed after 3 retries:', e);
            await callGenericPopup(
                `<div style="text-align: left;">
                    <p><strong>Vectorization stopped — database insert failed</strong></p>
                    <p>VectFox tried 3 times to write a batch of events to the vector store and the database rejected every attempt. Your collection is consistent (no partial writes), and the next run will pick up where this one stopped.</p>
                    <p>Underlying error:</p>
                    <pre style="white-space: pre-wrap; word-break: break-word; max-height: 200px; overflow-y: auto;">${StringUtils.escapeHtml(e.message)}</pre>
                </div>`,
                POPUP_TYPE.TEXT,
                '',
                { okButton: 'Close' },
            );
            return;
        }
        // Silent insert loss detected — events made it through the workflow but
        // the count stored in Qdrant is smaller than expected. This is the
        // last-line defense against data-loss bugs in the layers beneath us
        // (hash collisions, plugin-side rejection, etc). Show the user the
        // counts so they know to investigate before relying on the collection.
        if (e?.code === 'insert_verification_failed') {
            console.error('[EventBase] Insert verification failed:', e);
            await callGenericPopup(
                `<div style="text-align: left;">
                    <p><strong>Vectorization stopped — silent data loss detected</strong></p>
                    <p>The number of events stored in the database is smaller than the number VectFox tried to insert. Some events were dropped between the workflow and Qdrant without any error being raised. <strong>Your collection is incomplete</strong> and should not be trusted until this is resolved.</p>
                    <p>This is usually one of: (a) a hash collision (two events colliding to the same point ID, where Qdrant treats the second as an overwrite of the first), (b) the Similharity plugin silently rejecting a payload field, or (c) a Qdrant capacity / network issue under the gateway.</p>
                    <p>Details:</p>
                    <pre style="white-space: pre-wrap; word-break: break-word; max-height: 200px; overflow-y: auto;">${StringUtils.escapeHtml(e.message)}</pre>
                    <p>Suggested next step: delete this collection and re-vectorize after the fix. The console has more details.</p>
                </div>`,
                POPUP_TYPE.TEXT,
                '',
                { okButton: 'Close' },
            );
            return;
        }
        console.error('[EventBase] Backfill failed:', e);
        toastr.error('EventBase ingestion failed: ' + e.message, 'VectFox');
    } finally {
        progressTracker.clearCancelHandler();
        isVectorizing = false;
        activeVectorizeAbortController = null;
        announceNewContent();
        showBusy();
        if (finishAfterwards) finishRun();
    }
}

/**
 * Starts the vectorization process
 */
async function startVectorization() {
    if (isBusy()) return;

    syncStartFromMessageFromUI();

    const type = getContentType(currentContentType);
    const source = getSourceData();

    if (!source) {
        toastr.warning('Please select or enter content first');
        return;
    }

    // Only chat (EventBase) calls an LLM during vectorization; non-chat
    // sources only need an LLM if the user clicks "Run Auto-Reformat".
    const mergedSettings = resolveEffectiveSettings(currentSettings);
    if (currentContentType === 'chat') {
        const llmCheck = validateLLMConfig(mergedSettings);
        if (!llmCheck.ok) {
            toastr.error(
                `${llmCheck.reason} Open VectFox → Settings → Connections and fill in the required fields.`,
                'Configuration required',
                { timeOut: 8000 }
            );
            return;
        }
    }

    // An accepted Auto-Reformat is frozen to a hash of the prepared source
    // text. If the source drifted since accept (a changed basket selection,
    // an edited document), the core pipeline would silently fall back to
    // mechanical chunking — confirm that explicitly instead.
    if (currentSettings.reformat?.accepted && isReformatSupportedType()) {
        try {
            const preparedText = await _resolveReformatSourceText(source);
            const { getStringHash } = await import('../../../../utils.js');
            if (getStringHash(preparedText) !== currentSettings.reformat.sourceHash) {
                const proceed = await callGenericPopup(
                    `<div style="text-align: left;">
                        <p><strong>The content changed since Auto-Reformat was accepted.</strong></p>
                        <p>The accepted entries no longer match this source (for example, the page selection changed), so they cannot be used for this run.</p>
                        <p style="margin-top: 10px;">Proceed with mechanical chunking instead, or cancel and re-run Auto-Reformat.</p>
                    </div>`,
                    POPUP_TYPE.CONFIRM,
                    '',
                    { okButton: 'Chunk mechanically', cancelButton: 'Cancel' },
                );
                if (!proceed) {
                    toastr.info('Vectorize cancelled', 'VectFox');
                    return;
                }
                currentSettings.reformat = null;
                renderReformatSection();
            }
        } catch (e) {
            console.warn('VectFox: Could not verify Auto-Reformat freshness:', e);
        }
    }

    // EventBase is the exclusive path for chat — always redirect through EventBase ingestion pipeline.
    // The Vectorize button is the "fresh start" action: it resets the extraction caches so ingestion
    // re-runs from the chosen Start-From message. Confirm first when prior extraction state exists,
    // since the reset re-extracts (LLM cost) what may already be vectorized — use Continue to backfill
    // without resetting. No prompt on a never-vectorized chat (nothing to reset).
    if (currentContentType === 'chat' && (source.type === 'current' || source.type === 'file')) {
        const resetUUID = source.type === 'file' ? source.archiveUUID : getChatUUID();
        if (await _hasPriorExtractionState(resetUUID)) {
            const proceed = await callGenericPopup(
                `<div style="text-align: left;">
                    <p><strong>Re-vectorize from scratch?</strong></p>
                    <p>This resets the extraction progress for this chat and re-extracts from message ${startFromMessage || 1} onward. Existing events are not deleted, so you may get overlapping-coverage events.</p>
                    <p style="margin-top: 10px;">To add only new messages without re-extracting, use <strong>Continue</strong> instead.</p>
                </div>`,
                POPUP_TYPE.CONFIRM,
                '',
                { okButton: 'Reset & Vectorize', cancelButton: 'Cancel' },
            );
            if (!proceed) {
                toastr.info('Vectorize cancelled', 'VectFox');
                return;
            }
        }
        return _runEventBaseBackfill({ resetCaches: true });
    }

    // Check if vectors already exist for this content (chat specifically)
    if (currentContentType === 'chat' && source.type === 'current') {
        try {
            const { doesChatHaveVectors } = await import('../core/collection-loader.js');
            const existing = await doesChatHaveVectors(currentSettings);

            if (existing.hasVectors && existing.chunkCount > 0) {
                const confirmed = await callGenericPopup(
                    `<div style="text-align: center;">
                        <p>This chat already has <strong>${existing.chunkCount} chunks</strong> vectorized.</p>
                        <p style="margin-top: 10px;">What would you like to do?</p>
                    </div>`,
                    POPUP_TYPE.CONFIRM,
                    '',
                    {
                        okButton: 'Replace All',
                        cancelButton: 'Cancel',
                    }
                );

                if (!confirmed) {
                    return;
                }

                // User wants to replace - purge existing first
                const { purgeVectorIndex } = await import('../core/core-vector-api.js');
                const { unregisterCollection } = await import('../core/collection-loader.js');
                await purgeVectorIndex(existing.collectionId, currentSettings);
                unregisterCollection(existing.collectionId);
                toastr.info('Cleared existing vectors', 'VectFox');
            }
        } catch (e) {
            console.warn('VectFox: Could not check for existing vectors:', e);
            // Continue anyway
        }
    }

    // Check if this lorebook already has a vectorized collection so re-vectorizing
    // doesn't silently pile up duplicate collections.
    if (currentContentType === 'lorebook') {
        try {
            const { getCollectionListing, deleteCollection } = await import('../core/collection-loader.js');
            const { resolveBackendForCollection } = await import('../core/collection-ids.js');
            const lorebookSourceName = source.name || source.filename || source.id;
            const listing = getCollectionListing(mergedSettings) || [];
            const existingLorebooks = listing.filter(entry =>
                entry.isOwn
                && entry.collectionId.startsWith('vf_lorebook_')
                && entry.meta?.sourceName === lorebookSourceName
            );

            if (existingLorebooks.length > 0) {
                const choice = await callGenericPopup(
                    `<div style="text-align: left;">
                        <p><strong>${StringUtils.escapeHtml(lorebookSourceName)}</strong> already has ${existingLorebooks.length} vectorized collection${existingLorebooks.length === 1 ? '' : 's'}.</p>
                        <p style="margin-top: 8px;">Replace the existing collection(s) with a fresh vectorization, or keep both?</p>
                    </div>`,
                    POPUP_TYPE.TEXT,
                    '',
                    {
                        okButton: 'Replace Existing',
                        cancelButton: 'Cancel',
                        customButtons: ['Keep Both'],
                    },
                );
                // callGenericPopup: 1/true = Replace Existing, 2 = Keep Both, 0/false/null = Cancel
                if (!choice) {
                    return;
                }
                if (choice === 1 || choice === true) {
                    for (const oldEntry of existingLorebooks) {
                        const { collectionId: oldId, backend: oldBackend } = resolveBackendForCollection(oldEntry.registryKey);
                        const purgeSettings = oldBackend
                            ? { ...mergedSettings, vector_backend: oldBackend }
                            : mergedSettings;
                        await deleteCollection(oldId, purgeSettings, oldEntry.registryKey);
                    }
                    toastr.info(`Replaced ${existingLorebooks.length} previous collection${existingLorebooks.length === 1 ? '' : 's'}`, 'VectFox');
                }
            }
        } catch (e) {
            console.warn('VectFox: Could not check for existing lorebook collection:', e);
        }
    }

    let finishAfterwards = false;
    isVectorizing = true;
    activeVectorizeAbortController = new AbortController();
    showBusy();
    progressTracker.setCancelHandler(() => stopActiveVectorization());

    try {
        // Import the appropriate handler
        const { vectorizeContent } = await import('../core/content-vectorization.js');

        // Merge global VECTFOX settings (vector_backend, source, model, etc.) into currentSettings.
        const mergedSettings = resolveEffectiveSettings(currentSettings);
        const result = await vectorizeContent({
            contentType: currentContentType,
            source: source,
            settings: mergedSettings,
            abortSignal: activeVectorizeAbortController.signal,
        });

        const skippedEmpty = Number(result.skippedEmpty) || 0;
        const skippedCleaned = Number(result.skippedCleaned) || 0;
        const skippedTotal = skippedEmpty + skippedCleaned;
        if (skippedTotal > 0) {
            const reasons = [
                skippedEmpty > 0 ? `${skippedEmpty} empty` : '',
                skippedCleaned > 0 ? `${skippedCleaned} stripped by text cleaning` : '',
            ].filter(Boolean).join(', ');
            toastr.success(`Vectorized ${result.chunkCount} chunks (${skippedTotal} skipped: ${reasons})`, 'VectFox');
        } else {
            toastr.success(`Vectorized ${result.chunkCount} chunks`, 'VectFox');
        }
        finishAfterwards = true;
    } catch (e) {
        const isStopped = e?.name === 'AbortError' || String(e?.message || '').toLowerCase().includes('stopped by user');

        if (isStopped) {
            toastr.info('Vectorization stopped. Use Continue to finish it.', 'VectFox');
            return;
        }

        console.error('VectFox: Vectorization failed:', e);

        // Check for dimension mismatch error and provide helpful guidance
        if (e.message.includes('dimension mismatch') || e.message.includes('Vector dimension error')) {
            toastr.error(
                'Vector dimension mismatch detected. You likely switched embedding models. ' +
                'Please delete this collection in the Archive tab and try again.',
                'VECTFOX - Dimension Mismatch',
                { timeOut: 10000 }
            );
        } else {
            toastr.error('Vectorization failed: ' + e.message, 'VectFox');
        }

    } finally {
        progressTracker.clearCancelHandler();
        isVectorizing = false;
        activeVectorizeAbortController = null;
        announceNewContent();
        showBusy();
        if (finishAfterwards) finishRun();
    }
}

// ============================================================================
// TEXT CLEANING MANAGEMENT
// ============================================================================

/**
 * Saves the cleaning preset to extension settings
 */
async function saveCleaningPresetToSettings(presetId) {
    const { saveCleaningSettings, getCleaningSettings } = await import('../core/text-cleaning.js');
    const settings = getCleaningSettings();
    settings.selectedPreset = presetId;
    saveCleaningSettings(settings);
    saveSettingsDebounced();
}

// Note: Text cleaning management is now handled by the standalone Text Cleaning Manager
// accessible from the Actions panel. The openTextCleaningManager() function is imported
// from './text-cleaning-manager.js' and used by the gear button in the Content Vectorizer.

