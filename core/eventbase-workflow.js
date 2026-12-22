/**
 * ============================================================================
 * EVENTBASE WORKFLOW
 * ============================================================================
 * Entry points of EventBase:
 *   runEventBaseIngestion   chat messages → events in the vector store
 *                           (eventbase-windows.js picks the windows,
 *                           eventbase-batches.js extracts and stores them)
 *   runEventBaseRetrieval   events → prompt
 *   getChatAutoSyncStatus   state for the Auto-Sync LED
 * ============================================================================
 */

import { setExtensionPrompt, extension_prompts, getCurrentChatId, substituteParams } from '../../../../../script.js';
import { extension_settings, getContext } from '../../../../extensions.js';
import { getChatUUID, parseRegistryKey, COLLECTION_PREFIXES, buildRegistryKey, buildChatSearchPatterns, matchesPatterns } from './collection-ids.js';
import { getCollectionRegistry, getCollectionListing } from './collection-loader.js';
import { EXTENSION_PROMPT_TAG } from './constants.js';
import { buildEventBaseCollectionId, clearExtractionCachesForChat, findFailedWindow, getIngestibleMessages, getVectorizationTip, hasNoEventsYet, isLastWindowExtracted, setLastUsedWindowSize } from './eventbase-store.js';
import { AUTOSYNC_MAX_FAILED_RUNS, isUpToDate, locateFailedWindows, markerPosition, messageHash, planWindows, resolveWindowConfig } from './eventbase-windows.js';
import { runBatches } from './eventbase-batches.js';
import { getSavedHashes } from './core-vector-api.js';
import { retrieveEvents, _runOneLiveQuery, buildEventRerankParams } from './eventbase-retrieval.js';
import { retrieveEventsWithAgent } from './agentic-retrieval.js';
import { formatEventsForInjectionDetailed } from './eventbase-injection.js';
import { isCollectionEnabled, isCollectionLockedToChat, setCollectionLock, setCollectionMeta } from './collection-metadata.js';
import { getBackendForCollection } from '../backends/backend-manager.js';
import { progressTracker } from '../ui/progress-tracker.js';
import { log } from './log.js';

/** Extension prompt tag for EventBase (distinct from legacy chunks tag) */
const EVENTBASE_PROMPT_TAG = `${EXTENSION_PROMPT_TAG}_eventbase`;

/**
 * Session-memoized set of collection IDs confirmed non-empty on the backend.
 * Prevents Auto-Sync from running a remote probe on every single turn when
 * the last window is already extracted.
 */
const _verifiedNonEmptyCollections = new Set();

/**
 * Lightweight count probe for a collection: prefers backend.getStats()
 * (single cheap metadata call) over downloading every hash via getSavedHashes().
 * Returns a non-negative integer count, or null if the probe fails.
 * @param {string} collectionId
 * @param {object} settings
 * @returns {Promise<number|null>}
 */
async function _probeCollectionPointCount(collectionId, settings) {
    if (!collectionId) return null;
    try {
        const backend = await getBackendForCollection(collectionId, settings);
        if (backend && typeof backend.getStats === 'function') {
            const bareId = parseRegistryKey(collectionId).collectionId || collectionId;
            const stats = await backend.getStats(bareId, settings);
            const count = stats?.totalChunks ?? stats?.count ?? stats?.pointsCount ?? stats?.vectorCount ?? stats?.chunkCount;
            if (typeof count === 'number' && Number.isFinite(count)) {
                return count;
            }
        }
    } catch (_) {
        // Fall through to getSavedHashes fallback
    }
    try {
        const hashes = await getSavedHashes(collectionId, settings);
        return Array.isArray(hashes) ? hashes.length : null;
    } catch (_) {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------------

/**
 * Lock the collection to the current chat, so it is active even if this run is
 * interrupted. Archive collections are locked by the user instead.
 *
 * isCollectionActiveForContext() checks scope before locks, so both are set.
 * They are written under the registry key ("backend:id"), like everywhere
 * else; the orphan cleanup deletes entries under a bare ID.
 */
function _lockToCurrentChat(collectionId, settings) {
    const chatId = getCurrentChatId();
    if (!chatId || collectionId.startsWith(COLLECTION_PREFIXES.VECTFOX_ARCHIVE_EVENT)) return;
    const registryKey = buildRegistryKey(collectionId, settings);
    setCollectionLock(registryKey, chatId);
    setCollectionMeta(registryKey, { scope: 'chat' });
}

/** The key under which the collection is paused, if it is. Older versions wrote the bare ID. */
function _findPausedKey(collectionId, settings) {
    return [buildRegistryKey(collectionId, settings), collectionId].find(key => key && !isCollectionEnabled(key));
}

const _hasExtractedWindows = uuid => extension_settings?.vectfox?.eventbase_extracted_windows?.[uuid]?.length > 0;

/**
 * If the caches say windows were extracted but the collection is empty, it was
 * deleted elsewhere: clear them. Auto-Sync checks once per session, a manual
 * run always. A chat without any events yet has an empty collection on purpose.
 */
async function _resetCachesIfCollectionGone({ uuid, collectionId, settings, isAutoSync }) {
    if (!_hasExtractedWindows(uuid) || hasNoEventsYet(uuid) || !collectionId) return;
    if (isAutoSync && _verifiedNonEmptyCollections.has(collectionId)) return;

    const count = await _probeCollectionPointCount(collectionId, settings);
    if (count === 0) {
        _verifiedNonEmptyCollections.delete(collectionId);
        log.lifecycle('[EventBase] Collection is empty but cache has entries — resetting extraction caches');
        clearExtractionCachesForChat(uuid);
    } else if (count > 0) {
        _verifiedNonEmptyCollections.add(collectionId);
    }
}

/**
 * Tell the user that Auto-Sync has work to do. suppressPopup is set when the
 * trigger was the user sending a message: extraction still runs, only the
 * popup is hidden.
 */
function _announceAutoSync(settings, messageCount, suppressPopup) {
    const showPopup = !suppressPopup && settings.eventbase_autosync_popup !== false;
    log.verbose(`[EventBase Popup] auto-sync gate: suppressAutoSyncPopup=${suppressPopup}, eventbase_autosync_popup=${settings.eventbase_autosync_popup} → fire=${showPopup}`);
    if (showPopup) {
        try { toastr.info('Auto-Sync: extracting events...', 'VectFox', { timeOut: 3000 }); } catch (_) { /* toastr missing */ }
    }
    log.lifecycle(`[VectFox AutoSync] running — messages=${messageCount}, popupShown=${showPopup}`);
}

function _startProgress({ windows, settings, isAutoSync, progressPlan }) {
    if (!isAutoSync || settings.autosync_show_progress_modal === true) {
        progressTracker.show('EventBase Extraction', windows.length, 'Windows');
    }
    // The CHUNKS card counts in the units of the Vectorize Content dialog.
    const totalChunks = Number(progressPlan?.totalChunks) || 0;
    if (totalChunks > 0) progressTracker.updateEmbeddingProgress(0, totalChunks);
}

/**
 * Check that Qdrant holds at least as many points as this run inserted.
 *
 * Qdrant treats inserts with the same ID as overwrites, so a hash collision
 * loses events without an error (in May 2026 a 32-bit hash lost ~40% of a
 * backfill that way). insertEvents() catches collisions inside a batch; this
 * catches the ones between batches, and points dropped by the plugin. It costs
 * one request per run, and Auto-Sync skips it because it runs every turn.
 */
async function _verifyStored({ collectionId, settings, isAutoSync, totals }) {
    const inserted = totals.eventsExtracted;
    if (isAutoSync || !collectionId || inserted === 0 || settings?.vector_backend !== 'qdrant') return;

    // Resolves to null when the probe fails: that must not end a finished run.
    const storedCount = await _probeCollectionPointCount(collectionId, settings);
    if (storedCount === null || storedCount >= inserted) {
        log.lifecycle(`[EventBase] Verification: ${inserted} inserted this run, ${storedCount ?? 'unknown'} total stored.`);
        return;
    }

    const lost = inserted - storedCount;
    log.warn(
        `[EventBase] SILENT LOSS DETECTED: this run inserted ${inserted} events, ` +
        `but the collection holds only ${storedCount} total points. At least ` +
        `${lost} events were dropped between the workflow and Qdrant. ` +
        `Investigate the Similharity plugin log for the time range of this run.`,
    );
    progressTracker.complete(false, `Silent loss detected: ${lost} event(s) inserted but not stored. Check console.`);
    throw Object.assign(
        new Error(`EventBase: silent insert loss — sent ${inserted} events, only ${storedCount} stored in collection.`),
        { code: 'insert_verification_failed', name: 'EventBaseFatalError' },
    );
}

/** Tell the user about windows whose LLM call failed, and what happens to them. */
function _warnAboutFailures({ failures, uuid, isAutoSync }) {
    if (failures.windows.length === 0) return;
    const gaveUp = isAutoSync && failures.windows.some(hashes => findFailedWindow(hashes, uuid)?.tries >= AUTOSYNC_MAX_FAILED_RUNS);
    const next = gaveUp
        ? 'Auto-Sync has stopped retrying. Use Continue in Vectorize Content to try again.'
        : isAutoSync ? 'Auto-Sync will try again on its next run.' : 'Use Continue to try again.';
    try {
        toastr.warning(
            `The LLM call failed for ${failures.windows.length} group(s) of messages, so their events are missing. ${next} Last error: ${failures.lastReason.slice(0, 120)}`,
            'VectFox',
            { timeOut: 10000, escapeHtml: true },
        );
    } catch (_) { /* toastr missing */ }
}

/**
 * Extract events from chat messages with the LLM and store them.
 *
 * Messages are cut into windows (eventbase-windows.js), and windows that were
 * extracted before are skipped. The rest are extracted and stored in batches
 * (eventbase-batches.js).
 *
 * @param {object} params
 * @param {object[]} params.messages    - Ingestible chat messages (see getIngestibleMessages), possibly a Start-From slice
 * @param {number}  [params.indexOffset] - Position of messages[0] in the full ingestible list (Start-From slices)
 * @param {string}  [params.chatUUID]   - Override chat UUID
 * @param {object}   params.settings    - VectFox settings
 * @param {AbortSignal|null} [params.abortSignal]
 * @param {{ strategy?: string, batchSize?: number, totalChunks?: number }|null} [params.progressPlan]
 * @param {string|null} [params.collectionIdOverride] - Archive collections
 * @param {number}  [params.parallelWindows] - LLM calls at the same time, 1 to 8
 * @param {boolean} [params.isAutoSync]
 * @param {boolean} [params.suppressAutoSyncPopup]
 * @param {boolean} [params.skipTipFallback] - Set for a fresh start (see prepareForFreshExtraction)
 * @param {number}  [params.windowSizeOverride]    - Used by Auto-Sync instead of the backfill settings
 * @param {number}  [params.windowOverlapOverride] - Used by Auto-Sync instead of the backfill settings
 * @param {boolean} [params.respectCoverageMarker] - Start at the coverage marker, as Auto-Sync always does
 * @returns {Promise<{ eventsExtracted: number, windowsProcessed: number, windowsSkipped: number }>}
 */
export async function runEventBaseIngestion({
    messages,
    chatUUID,
    settings,
    abortSignal = null,
    progressPlan = null,
    collectionIdOverride = null,
    parallelWindows = 3,
    isAutoSync = false,
    suppressAutoSyncPopup = false,
    skipTipFallback = false,
    indexOffset = 0,
    windowSizeOverride = undefined,
    windowOverlapOverride = undefined,
    respectCoverageMarker = false,
}) {
    const uuid = chatUUID || getChatUUID();
    const collectionId = collectionIdOverride || buildEventBaseCollectionId(uuid, settings?.vector_backend);
    const totals = { eventsExtracted: 0, windowsProcessed: 0, windowsSkipped: 0 };

    _lockToCurrentChat(collectionId, settings);
    const pausedKey = _findPausedKey(collectionId, settings);
    if (pausedKey) {
        log.lifecycle(`[EventBase] Collection paused (key="${pausedKey}") — skipping ingestion`);
        return totals;
    }
    if (!messages?.length) return totals;

    const config = resolveWindowConfig(settings, windowSizeOverride, windowOverlapOverride);
    // Starting at the marker means a changed window size neither skips messages
    // nor extracts the whole chat again.
    const startPos = isAutoSync || respectCoverageMarker ? markerPosition(uuid, indexOffset) : 0;

    await _resetCachesIfCollectionGone({ uuid, collectionId, settings, isAutoSync });
    if (isUpToDate({ messages, uuid, config, startPos, isAutoSync })) {
        log.lifecycle('[EventBase] Quick-exit: last window already extracted, nothing new');
        return totals;
    }

    if (isAutoSync) _announceAutoSync(settings, messages.length, suppressAutoSyncPopup);
    if (startPos > 0) log.lifecycle(`[EventBase] Coverage marker: slicing from pos=${startPos} (indexOffset=${indexOffset})`);

    const { windows, firstIdx } = await planWindows({
        messages, uuid, settings, config, startPos, indexOffset, skipTipFallback, hasCollection: !!collectionId,
    });
    totals.windowsSkipped = firstIdx;

    const run = {
        messages, uuid, settings, collectionId, isAutoSync, abortSignal, progressPlan, config, windows, totals,
        concurrency: Math.min(8, Math.max(1, parallelWindows)),
        // "Serial extract→insert" checkbox. Only an explicit true turns the overlap off.
        serial: settings.eventbase_disable_pipeline === true,
        // Still true while no window of this chat has produced an event.
        noEventsYet: hasNoEventsYet(uuid) || !_hasExtractedWindows(uuid),
        onStored: () => _verifiedNonEmptyCollections.add(collectionId),
        nextIdx: firstIdx,
        failures: { windows: [], inARow: 0, lastReason: '' },
    };
    _startProgress(run);
    if (!await runBatches(run)) return totals;
    await _verifyStored(run);

    const { eventsExtracted, windowsProcessed, windowsSkipped } = totals;
    progressTracker.complete(true, `EventBase: extracted ${eventsExtracted} event(s) from ${windowsProcessed} window(s)`);
    log.lifecycle(`[EventBase] Ingestion complete: extracted=${eventsExtracted}, processed=${windowsProcessed}, skipped=${windowsSkipped}`);
    _warnAboutFailures(run);

    // Diagnostic only; runs that skipped everything don't change it.
    if (windowsProcessed > 0) setLastUsedWindowSize(uuid, config.windowSize);

    // Lets the Chat Auto-Sync LED re-read its state.
    if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
        document.dispatchEvent(new CustomEvent('vectfox:eventbase-synced', {
            detail: { collectionId, eventsExtracted, windowsProcessed },
        }));
    }
    return totals;
}

// ---------------------------------------------------------------------------
// Retrieval
// ---------------------------------------------------------------------------

/**
 * Scan the registry for archive event collections (VectFox_archiveevent_*) that are
 * enabled and locked to the current chat. These are included in Phase A retrieval.
 *
 * Uses direct enabled + lock checks (not shouldCollectionActivate) because archive
 * collections have no triggers/conditions and would be BLOCKED by the activation filter.
 *
 * @param {string} currentChatId
 * @returns {{ collectionId: string, registryKey: string }[]}
 */
function _gatherArchiveEventCollections(currentChatId) {
    if (!currentChatId) return [];
    const registry = getCollectionRegistry();
    const results = [];
    for (const registryKey of registry) {
        const parsed = parseRegistryKey(registryKey);
        const colId = parsed.collectionId;
        if (!colId?.startsWith(COLLECTION_PREFIXES.VECTFOX_ARCHIVE_EVENT)) continue;

        // Pause and lock metadata can live under either the registry key (backend:collectionId)
        // or the bare collectionId — the DB Browser pause toggle uses registry key while the
        // "Active for current chat" checkbox uses bare collectionId. Check both for safety.
        const candidateKeys = [registryKey, colId].filter(Boolean);

        const pausedKey = candidateKeys.find(key => !isCollectionEnabled(key));
        if (pausedKey) {
            log.trace(`[EventBase] Archive event collection skipped (paused: "${pausedKey}")`);
            continue;
        }

        const isLocked = candidateKeys.some(key => isCollectionLockedToChat(key, currentChatId));
        if (!isLocked) {
            log.trace(`[EventBase] Archive event collection skipped (not locked to chat): ${colId}`);
            continue;
        }

        results.push({ collectionId: colId, registryKey });
    }
    return results;
}

/**
 * Scan the registry for live EventBase collections (VectFox_eventbase_*) that
 * are enabled and locked to the current chat.
 *
 * The chat UUID embedded in the ID is only used for write-side collision
 * avoidance. For reads, the lock is the activation gate — a user can lock
 * another chat's EventBase to the current chat to share its data (e.g. after
 * branching/duplicating a chat).
 *
 * @param {string} currentChatId
 * @returns {{ collectionId: string, registryKey: string }[]}
 */
function _gatherLockedEventBaseCollections(currentChatId) {
    if (!currentChatId) return [];
    const registry = getCollectionRegistry();
    const results = [];
    const seenIds = new Set();
    for (const registryKey of registry) {
        const parsed = parseRegistryKey(registryKey);
        const colId = parsed.collectionId;
        if (!colId?.startsWith(COLLECTION_PREFIXES.VECTFOX_EVENTBASE)) continue;
        if (seenIds.has(colId)) continue;

        const candidateKeys = [registryKey, colId].filter(Boolean);

        const pausedKey = candidateKeys.find(key => !isCollectionEnabled(key));
        if (pausedKey) {
            log.trace(`[EventBase] Live collection skipped (paused: "${pausedKey}")`);
            continue;
        }

        const isLocked = candidateKeys.some(key => isCollectionLockedToChat(key, currentChatId));
        if (!isLocked) {
            log.trace(`[EventBase] Live collection skipped (not locked to chat): ${colId}`);
            continue;
        }

        seenIds.add(colId);
        results.push({ collectionId: colId, registryKey });
    }
    return results;
}

/**
 * Run the EventBase retrieval pipeline and inject the result into the prompt.
 *
 * @param {object} params
 * @param {object[]} params.chat       - Full ST chat array
 * @param {string}   params.searchText - Query text (from buildSearchQuery)
 * @param {number[]} [params.queryVector] - Embedding of searchText, if already computed this turn
 * @param {object}   params.settings   - VectFox settings
 * @param {string}  [params.chatUUID]  - Override chat UUID
 * @returns {Promise<void>}
 */
export async function runEventBaseRetrieval({ chat, searchText, settings, chatUUID, dryRun = false, testMessage = null, isStale = null, queryVector = null, activeChunkCollections = [] }) {
    const uuid = chatUUID || getChatUUID();
    const currentChatId = getCurrentChatId();

    // Run "Inject Last N Turn Summary" in parallel with semantic retrieval (or clear stale slot when off)
    const lastNPromise = !dryRun
        ? (async () => {
            try {
                const { runLastNTurnInjection } = await import('./eventbase-last-n-injection.js');
                return await runLastNTurnInjection(settings, { chatUUID: uuid, isStale });
            } catch (err) {
                log.warn('[LastN] runLastNTurnInjection failed (non-fatal):', err?.message || err);
                return { injected: 0 };
            }
        })()
        : Promise.resolve({ injected: 0 });

    // --- Gather all live EventBase collections locked to the current chat ---
    const lockedLiveCollections = _gatherLockedEventBaseCollections(currentChatId);
    const queryEventbase = lockedLiveCollections.length > 0;

    log.lifecycle(`[EventBase] Live retrieval: uuid=${uuid}, lockedLiveCollections=${lockedLiveCollections.length}, ids=${JSON.stringify(lockedLiveCollections.map(c => c.collectionId))}`);

    // --- Find archive event collections locked to this chat ---
    const archiveCollections = _gatherArchiveEventCollections(currentChatId);

    if (!queryEventbase && archiveCollections.length === 0) {
        await lastNPromise;
        log.lifecycle('[EventBase] No live collection and no archive collections — skipping Phase A');
        if (dryRun) return { injectionText: null, eventCount: 0, lockedCollectionsCount: lockedLiveCollections.length, archiveCollectionsCount: archiveCollections.length };
        if (!isStale?.()) setExtensionPrompt(EVENTBASE_PROMPT_TAG, '', settings.position, settings.depth, false);
        return { extraChunks: [] };
    }

    log.verbose(`[EventBase] Phase A: live=${queryEventbase}, archiveCollections=${archiveCollections.length}, searchText length=${searchText?.length}`);

    log.verbose(`[EventBase Popup] on-start gate: retrieval_popup_on_start=${settings.retrieval_popup_on_start}, dryRun=${dryRun} → fire=${!dryRun && !!settings.retrieval_popup_on_start}`);
    if (!dryRun && settings.retrieval_popup_on_start) {
        toastr.info('Retrieving context from EventBase...', 'VectFox Retrieval');
    }

    // Extract the user's most recent message for focused keyword extraction.
    // In dryRun / testMessage mode the caller supplies the message directly.
    const lastUserMessage = [...(chat || [])]
        .reverse()
        .find(m => !m.is_system && m.is_user);
    const keywordQuery = testMessage || lastUserMessage?.mes?.trim() || null;
    const effectiveSearchText = testMessage || searchText;

    if (keywordQuery) {
        log.verbose(`[EventBase] Keyword query (user last message, ${keywordQuery.length} chars):`, keywordQuery.slice(0, 120));
    }

    const chatLength = getIngestibleMessages(getContext().chat || chat).length;

    // --- Query archive event collections in parallel (dual-query + native rerank) ---
    // Archive events belong to a different chat's index space, so we disable
    // context dedup filtering and stamp `_isArchive: true` (neutral recency 0.25,
    // never filtered by live chat deduplication_depth).
    const topK = (settings.eventbase_retrieval_top_k || 10) * 2;
    const ebSettings = { ...settings, keyword_scoring_method: settings.eventbase_keyword_scoring_method || 'bm25' };
    const useNativeRerank = (
        settings.vector_backend === 'qdrant'
        && settings.hybrid_native_prefer !== false
        && settings.eventbase_native_rerank === true
    );
    const archiveRerankParams = buildEventRerankParams({
        settings,
        chatLength,
        skipContextDedup: true,
    });
    // queryVector is the embedding of searchText, so it only fits that text.
    const contextVector = effectiveSearchText === searchText ? queryVector : null;
    const archiveQueryTexts = [keywordQuery, effectiveSearchText]
        .filter(q => q && String(q).trim())
        .filter((q, i, arr) => arr.indexOf(q) === i);

    const archiveEventPromises = [];
    for (const { registryKey: archKey, collectionId: archColId } of archiveCollections) {
        for (const qText of archiveQueryTexts) {
            archiveEventPromises.push(
                _runOneLiveQuery({
                    colId: archKey,
                    queryText: qText,
                    queryVector: qText === effectiveSearchText ? contextVector : null,
                    topK,
                    ebSettings,
                    settings,
                    useNativeRerank,
                    rerankParams: archiveRerankParams,
                })
                    .then(hits => hits.map(meta => ({ ...meta, _isArchive: true })))
                    .catch(err => {
                        log.error(`[EventBase] Archive event collection query failed (${archColId}):`, err);
                        return [];
                    })
            );
        }
    }

    const archiveResults = await Promise.all(archiveEventPromises);
    // Dedup archive dual-query hits by event_id / _hash keeping max score
    const archiveMap = new Map();
    for (const ev of archiveResults.flat()) {
        const key = ev.event_id ?? ev._hash ?? JSON.stringify(ev);
        const prev = archiveMap.get(key);
        if (!prev || (ev.score ?? 0) > (prev.score ?? 0)) {
            archiveMap.set(key, ev);
        }
    }
    const additionalCandidates = [...archiveMap.values()];

    if (additionalCandidates.length > 0) {
        log.verbose(`[EventBase] Queried ${archiveCollections.length} archive event collection(s) → ${additionalCandidates.length} unique event(s)`);
    }

    // Cross-chat lock: collection UUID embedded in the ID differs from the current chat UUID.
    const isCrossChat = lockedLiveCollections.some(c => !c.collectionId.includes(uuid));

    const retrieveFn = settings.agentic_retrieval_enabled ? retrieveEventsWithAgent : retrieveEvents;
    const { events, extraChunks = [], debug } = await retrieveFn({
        searchText: effectiveSearchText,
        keywordQuery,
        queryVector: contextVector,
        chatLength,
        settings,
        liveCollectionIds: lockedLiveCollections.map(c => c.registryKey),
        archiveCollectionIds: archiveCollections.map(c => c.registryKey),
        activeChunkCollections,
        additionalCandidates,
        skipLiveQuery: !queryEventbase,
        skipContextDedup: isCrossChat,
    });

    await lastNPromise;

    log.trace('[EventBase] Retrieval debug:', debug);

    if (!dryRun && isStale?.()) {
        log.warn('[EventBase] Retrieval finished after turn timed out or was superseded — skipping stale prompt write');
        return { extraChunks: [] };
    }

    if (!events?.length) {
        log.lifecycle('[EventBase] No events to inject');
        log.verbose(`[EventBase Popup] no-events branch gate: retrieval_popup_on_result=${settings.retrieval_popup_on_result} → fire=${!dryRun && !!settings.retrieval_popup_on_result}`);
        if (!dryRun && settings.retrieval_popup_on_result) {
            const rawCount = debug?.rawCount ?? 0;
            const msg = rawCount > 0
                ? `EventBase: ${rawCount} event(s) already in context`
                : 'EventBase: no events matched';
            toastr.info(msg, 'VectFox Retrieval');
        }
        if (dryRun) return { injectionText: null, eventCount: 0, lockedCollectionsCount: lockedLiveCollections.length, archiveCollectionsCount: archiveCollections.length };
        setExtensionPrompt(EVENTBASE_PROMPT_TAG, '', settings.position, settings.depth, false);
        return { extraChunks };
    }

    const injectionResult = formatEventsForInjectionDetailed(events, settings);
    let injectionText = injectionResult.text;
    const injectedCount = injectionResult.includedCount;
    if (!injectionText) {
        log.verbose('[EventBase] Injection text empty after formatting');
        if (dryRun) return { injectionText: null, eventCount: 0, lockedCollectionsCount: lockedLiveCollections.length, archiveCollectionsCount: archiveCollections.length };
        setExtensionPrompt(EVENTBASE_PROMPT_TAG, '', settings.position, settings.depth, false);
        return { extraChunks };
    }

    log.verbose(`[EventBase Popup] success gate: retrieval_popup_on_result=${settings.retrieval_popup_on_result}, dryRun=${dryRun}, injectedCount=${injectedCount} → fire=${!dryRun && !!settings.retrieval_popup_on_result}`);
    if (!dryRun && settings.retrieval_popup_on_result) {
        toastr.success(`EventBase: ${injectedCount} event(s) injected`, 'VectFox Retrieval');
    }

    // Apply global RAG context if configured (same as legacy chunk path)
    const globalContext = settings.rag_context ? substituteParams(settings.rag_context) : '';
    if (globalContext) {
        injectionText = `${globalContext}\n\n${injectionText}`;
    }

    // Wrap with XML tag if configured (same as legacy path)
    const xmlTag = settings.rag_xml_tag || '';
    if (xmlTag) {
        injectionText = `<${xmlTag}>\n${injectionText}\n</${xmlTag}>`;
    }

    // Dry-run: return text without touching the extension prompt slot
    if (dryRun) {
        return { injectionText, eventCount: injectedCount, lockedCollectionsCount: lockedLiveCollections.length, archiveCollectionsCount: archiveCollections.length };
    }

    if (isStale?.()) {
        log.warn('[EventBase] Turn became stale before prompt write — aborting injection');
        return { extraChunks: [] };
    }

    // Clear any previous EventBase injection
    setExtensionPrompt(EVENTBASE_PROMPT_TAG, '', settings.position, settings.depth, false);

    // Inject using the same slot mechanism as legacy chunks
    setExtensionPrompt(EVENTBASE_PROMPT_TAG, injectionText, settings.position, settings.depth, false);

    if (log.domainEnabled('injection')) {
        log.domain('injection', `[EventBase] Injected ${injectedCount} event(s) (requested ${events.length}), text length: ${injectionText.length}`);
        log.domain('injection', `[EventBase] setExtensionPrompt tag="${EVENTBASE_PROMPT_TAG}" position=${settings.position} depth=${settings.depth}`);
        // Verify the slot is actually populated
        const slotContent = extension_prompts[EVENTBASE_PROMPT_TAG];
        log.domain('injection', `[EventBase] Slot verification — key exists: ${EVENTBASE_PROMPT_TAG in extension_prompts}, value type: ${typeof slotContent?.value}, length: ${slotContent?.value?.length ?? slotContent?.length ?? '?'}`);
        log.domain('injection', '[EventBase] extension_prompts keys:', Object.keys(extension_prompts));
        log.domain('injection', '[EventBase] Injection preview:', injectionText.slice(0, 300));
    }

    return { extraChunks };
}

// ---------------------------------------------------------------------------
// Auto-Sync status
// ---------------------------------------------------------------------------

/**
 * True when Auto-Sync has nothing left to do: every complete window after its
 * marker is extracted, and no failed window is waiting for a retry.
 */
function _isFullyVectorized(messages, settings, uuid) {
    if (locateFailedWindows(messages, uuid).found.length > 0) return false;
    const turns = Math.max(1, Math.min(20, Number(settings?.eventbase_autosync_window_turns) || 1));
    const windowSize = turns * 2; // Auto-Sync windows don't overlap
    const start = markerPosition(uuid);
    const remaining = messages.slice(start);
    if (start > 0 && remaining.length < windowSize) return true;
    return isLastWindowExtracted(remaining, windowSize, windowSize, uuid, messageHash);
}

/**
 * Synchronous in-memory evaluation of chat auto-sync state for the current chat.
 * No backend probes — uses the registry, the eventbase window cache, persisted
 * vectorization tip, and extension_settings only.
 *
 * @param {object} settings - extension_settings.vectfox
 * @returns {object}
 */
export function getChatAutoSyncStatus(settings) {
    const chatId = getCurrentChatId();
    if (!chatId) return { state: 'no-chat' };

    const uuid = getChatUUID();
    if (!uuid) return { state: 'no-chat' };

    const patterns = buildChatSearchPatterns(chatId, uuid);
    const listing = getCollectionListing(settings);
    const match = listing.find(({ collectionId, registryKey, isOwn }) => {
        if (!isOwn) return false;
        const idLower = collectionId.toLowerCase();
        if (!idLower.startsWith('vf_eventbase_') && !idLower.includes('eventbase_')) return false;
        return matchesPatterns(collectionId, patterns) || matchesPatterns(registryKey, patterns);
    });

    if (!match) return { state: 'no-collection' };

    const ctx = getContext();
    const messages = getIngestibleMessages(ctx?.chat);
    const chatMessageCount = messages.length;

    const markerValue = extension_settings?.vectfox?.eventbase_autosync_start_marker?.[uuid];
    if (typeof markerValue === 'number' && markerValue > chatMessageCount) {
        return {
            state: 'vectorization-ahead',
            collectionId: match.collectionId,
            registryKey: match.registryKey,
            chatMessageCount,
            markerValue,
        };
    }

    const vectorizationTip = getVectorizationTip(uuid);

    return {
        state: _isFullyVectorized(messages, settings, uuid) ? 'fully-vectorized' : 'partial',
        collectionId: match.collectionId,
        registryKey: match.registryKey,
        chatMessageCount,
        markerValue: typeof markerValue === 'number' ? markerValue : undefined,
        vectorizationTip: typeof vectorizationTip === 'number' ? vectorizationTip : undefined,
    };
}
