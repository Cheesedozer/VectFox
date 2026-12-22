/**
 * ============================================================================
 * VECTFOX CHAT VECTORIZATION
 * ============================================================================
 * The three things VectFox does with a chat: Auto-Sync and Vectorize (both via
 * EventBase), and retrieval before a generation (rearrangeChat). The ChunkBase
 * part of retrieval is chunk-retrieval.js (find), chunk-selection.js (choose)
 * and chunk-injection.js (write into the prompt).
 *
 * @author Kritblade
 * ============================================================================
 */

import { getCurrentChatId, is_send_press } from '../../../../../script.js';
import { getContext } from '../../../../extensions.js';
import { extractChatKeywords } from './keyword-boost.js';
import { embedQueryOnce } from './core-vector-api.js';
import { isBackendAvailable } from '../backends/backend-manager.js';
import { getCharacterLockKey } from './collection-metadata.js';
import { trackChunkActivation } from './chunk-conditions.js';
import {
    gatherCollectionsToQuery,
    findActiveCollections,
    buildSearchQuery,
    queryAndMergeCollections,
    mergeAgentChunks,
} from './chunk-retrieval.js';
import { selectChunks } from './chunk-selection.js';
import { clearInjectedPrompts, buildNestedInjectionText, injectChunksIntoPrompt } from './chunk-injection.js';
import { progressTracker } from '../ui/progress-tracker.js';
import { createDebugData, setLastSearchDebug, addTrace } from '../ui/search-debug.js';
import { getActiveLorebookEntries } from './generation-turn.js';
import { getIngestibleMessages } from './eventbase-store.js';
import { EXTENSION_PROMPT_TAG, RETRIEVAL_TIMEOUT_MS } from './constants.js';
import AsyncUtils from '../utils/async-utils.js';
import { log } from './log.js';
import { getChatUUID, parseCollectionId, parseRegistryKey, getRegistryBackend } from './collection-ids.js';

// Counts turns, so that a slow search can't write its result over a newer turn's prompt.
let _currentTurnToken = 0;

export { getChatUUID, parseCollectionId, parseRegistryKey };

/**
 * Synchronizes chat with vector index using simple FIFO queue
 *
 * How it works:
 * 1. Get all messages, get all vectorized hashes from DB
 * 2. Queue = messages not yet in DB (by hash)
 * 3. Process batch: take message, chunk it, insert chunks, remove from queue
 * 4. Repeat until queue empty
 *
 * @param {object} settings VECTFOX settings
 * @param {string|null} [triggerEvent] SillyTavern event that triggered the sync (for logging)
 * @returns {Promise<object>} Progress info
 */
export async function synchronizeChat(settings, triggerEvent = null) {
    log.lifecycle(`[AutoSync] synchronizeChat: invoked (trigger=${triggerEvent || 'unknown'})`);

    const chatId = getCurrentChatId();
    if (!chatId) {
        log.lifecycle('[AutoSync] BAIL: no chatId');
        return { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
    }

    const uuid = getChatUUID();
    if (!uuid) {
        log.lifecycle('[AutoSync] BAIL: no chatUUID');
        return { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
    }

    // Find EventBase collections registered for this chat and check the per-collection auto-sync flag
    const { findEventBaseCollectionIdsForChat } = await import('./eventbase-store.js');
    const { isCollectionAutoSyncEnabled } = await import('./collection-metadata.js');
    const backend = getRegistryBackend(settings?.vector_backend);
    const eventbaseCollections = findEventBaseCollectionIdsForChat(uuid, backend);
    // Metadata is keyed by the registry-key form ("backend:id"), matching the
    // write paths (eventbase-workflow.js, content-vectorization.js, ui-manager.js).
    if (log.enabled('lifecycle')) {
        const flagPerCollection = eventbaseCollections.map(({ registryKey }) => `${registryKey}=${isCollectionAutoSyncEnabled(registryKey)}`);
        log.lifecycle(`[AutoSync] uuid=${uuid}, backend=${backend}, eventbaseCollections=${eventbaseCollections.length}, autoSyncFlags=[${flagPerCollection.join(', ')}]`);
    }
    const autoSyncEnabled = eventbaseCollections.some(({ registryKey }) => isCollectionAutoSyncEnabled(registryKey));

    if (!autoSyncEnabled) {
        log.lifecycle('[AutoSync] BAIL: no collection has autoSync=true');
        return { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
    }

    const context = getContext();
    if (!Array.isArray(context.chat)) {
        log.lifecycle('[AutoSync] BAIL: context.chat is not an array');
        return { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
    }

    const { runEventBaseIngestion } = await import('./eventbase-workflow.js');
    const messages = getIngestibleMessages(context.chat);
    const turns = Math.max(1, Math.min(20, Number(settings.eventbase_autosync_window_turns) || 1));
    log.lifecycle(`[AutoSync] calling runEventBaseIngestion: messages=${messages.length}, turns=${turns} (window=${turns * 2})`);
    let result;
    try {
        result = await runEventBaseIngestion({
            messages,
            chatUUID: uuid,
            settings,
            isAutoSync: true,
            // Suppress the popup when the trigger was the user sending a message —
            // the popup should only appear after the AI's reply, not mid-generation.
            // MESSAGE_RECEIVED (and edits/swipes/deletes) still get the popup.
            suppressAutoSyncPopup: triggerEvent === 'MESSAGE_SENT',
            windowSizeOverride: turns * 2,
            windowOverlapOverride: 0,
        });
    } catch (err) {
        // A retired/unknown model (extraction OR embedding) would otherwise be
        // swallowed by ST's ModuleWorkerWrapper and silently re-fail every message.
        // Warn the user once and pause auto-sync so the loop stops until they fix it.
        const { isInvalidModelConfigError, notifyInvalidModel, pauseAutoSyncForChat } = await import('./model-config-notifier.js');
        if (isInvalidModelConfigError(err)) {
            notifyInvalidModel(err.message);
            await pauseAutoSyncForChat(uuid, backend);
            return { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
        }
        throw err;
    }
    log.lifecycle(`[AutoSync] runEventBaseIngestion result:`, result);

    return {
        remaining: 0,
        messagesProcessed: result.eventsExtracted,
        chunksCreated: result.eventsExtracted,
    };
}

// ============================================================================
// RETRIEVAL AND INJECTION
// ============================================================================

/**
 * Retrieve and inject EventBase memories. Never fails the turn: on an error or
 * a timeout the message is sent without them.
 * @returns {Promise<{extraChunks?: object[]}|null>}
 */
async function _runEventBase({ chat, queryText, queryVector, activeCollections, settings, isCurrent }) {
    const { runEventBaseRetrieval } = await import('./eventbase-workflow.js');
    const timeoutMs = settings.agentic_retrieval_enabled
        ? RETRIEVAL_TIMEOUT_MS + Math.min(15000, settings.agentic_retrieval_timeout_ms || 12000)
        : RETRIEVAL_TIMEOUT_MS;
    let timedOut = false;
    try {
        return await AsyncUtils.timeout(
            runEventBaseRetrieval({
                chat,
                searchText: queryText,
                queryVector,
                activeChunkCollections: activeCollections,
                settings,
                chatUUID: getChatUUID(),
                isStale: () => timedOut || !isCurrent(),
            }),
            timeoutMs,
            'EventBase retrieval timed out',
        );
    } catch (error) {
        timedOut = true;
        log.error('VectFox EventBase: retrieval error (non-fatal, message sends without event memory):', error);
        return null;
    }
}

/** What the conditions on collections and chunks are checked against. */
function _describeTurn(chat, type, { dryRun, testMessage }) {
    const context = getContext();
    const runtimeContext = {
        generationType: type || 'normal',
        isGroupChat: context.groupId != null,
        currentCharacter: context.name2 || null,
        activeLorebookEntries: getActiveLorebookEntries({ nextTurn: dryRun }),
        currentChatId: getCurrentChatId(),
        currentCharacterId: getCharacterLockKey(context),
    };
    // The Query Tester's message is not in the chat, but should trigger too.
    const activationChat = (testMessage && String(testMessage).trim())
        ? [...chat, { mes: String(testMessage), is_user: true, name: context.name1 || 'User' }]
        : chat;
    return { runtimeContext, activationChat };
}

/** Search the ChunkBase collections; an error or timeout gives no chunks. */
async function _runChunkBase({ chat, queryText, queryVector, activeCollections, settings, debugData }) {
    if (activeCollections.length === 0) return [];
    try {
        return await AsyncUtils.timeout(
            queryAndMergeCollections(activeCollections, queryText, settings, chat, debugData, queryVector),
            RETRIEVAL_TIMEOUT_MS,
            'Chunk retrieval timed out',
        );
    } catch (error) {
        log.error('VectFox: chunk retrieval error (non-fatal, message sends without chunk memory):', error);
        return [];
    }
}

function _startDebugData({ queryText, queryKeywords, activeCollections, settings, chat }) {
    const debugData = createDebugData();
    const topK = settings.top_k ?? settings.insert;
    debugData.query = queryText;
    debugData.queryKeywords = queryKeywords;
    debugData.collectionId = activeCollections.length > 0 ? activeCollections.join(', ') : 'world_info_only';
    debugData.collectionsQueried = activeCollections;
    debugData.settings = {
        threshold: settings.score_threshold,
        topK,
        protect: settings.protect,
        chatLength: chat.length,
    };
    addTrace(debugData, 'init', 'Pipeline started', {
        collectionsQueried: activeCollections,
        queryLength: queryText.length,
        threshold: settings.score_threshold,
        topK,
        protect: settings.protect,
    });
    return debugData;
}

/**
 * Save the finished turn for the debug window.
 * @param {{verified: boolean, text: string}|null} injection null when nothing was injected
 */
function _finishDebugData(debugData, { selected, alreadyInChat, injection, settings, dryRun }) {
    debugData.stages.injected = selected;
    debugData.stats.actuallyInjected = selected.length;
    debugData.stats.skippedDuplicates = alreadyInChat.length;
    if (injection) {
        debugData.injection = {
            verified: injection.verified,
            text: injection.text,
            position: settings.position,
            depth: settings.depth,
            promptTag: EXTENSION_PROMPT_TAG,
            charCount: injection.text.length,
            ...(dryRun ? { dryRun: true } : {}),
        };
        if (!dryRun) {
            addTrace(debugData, 'final', 'PIPELINE COMPLETE - SUCCESS', {
                injectedCount: selected.length,
                skippedDuplicates: alreadyInChat.length,
                injectedHashes: selected.map(c => c.hash),
                totalTokens: injection.text.length,
                position: settings.position,
                depth: settings.depth,
                verified: injection.verified,
            });
        }
    } else {
        addTrace(debugData, 'injection', 'PIPELINE COMPLETE - NO INJECTION NEEDED', {
            reason: alreadyInChat.length > 0 ? 'All chunks already in current context' : 'No chunks passed retrieval filters',
            skippedCount: alreadyInChat.length,
        });
    }
    setLastSearchDebug(debugData);
}

/**
 * Before a generation: retrieve from EventBase and from every active ChunkBase
 * collection, and inject what fits this turn into the prompt.
 *
 * @param {object[]} chat Current chat messages
 * @param {object} settings VECTFOX settings
 * @param {string} type Generation type
 * @param {object} [options]
 * @param {boolean} [options.dryRun] Return the ChunkBase text instead of injecting; skips EventBase
 * @param {string|null} [options.testMessage] Search for this instead of the recent messages
 * @returns {Promise<object|undefined>} Only for a dry run
 */
export async function rearrangeChat(chat, settings, type, { dryRun = false, testMessage = null } = {}) {
    log.lifecycle(`🐰 VectFox: rearrangeChat called (type: ${type}, chat length: ${chat?.length || 0}${dryRun ? ', dryRun=true' : ''})`);
    const nothing = (reason = {}) => (dryRun ? { injectionText: null, chunkCount: 0, ...reason } : undefined);

    try {
        if (!dryRun && type === 'quiet') {
            log.trace('VectFox: Skipping quiet prompt');
            return;
        }

        const turnToken = dryRun ? 0 : ++_currentTurnToken;
        const isCurrent = () => dryRun || turnToken === _currentTurnToken;
        if (!dryRun) clearInjectedPrompts(settings);

        if (!getCurrentChatId() || !Array.isArray(chat)) {
            log.trace('VectFox: No chat selected');
            return nothing();
        }
        const minChatLength = settings.min_chat_length ?? 0;
        if (!dryRun && minChatLength > 0 && chat.length < minChatLength) {
            log.warn(`⚠️ VectFox: Not enough messages to inject chunks (${chat.length} < ${minChatLength})`);
            return;
        }
        const queryText = testMessage || buildSearchQuery(chat, settings);
        if (queryText.length === 0) {
            log.trace('VectFox: No text to query');
            return nothing();
        }

        const { runtimeContext, activationChat } = _describeTurn(chat, type, { dryRun, testMessage });
        const collections = gatherCollectionsToQuery(settings);
        const activeCollections = await findActiveCollections(collections, activationChat, settings, runtimeContext);
        // One embedding for EventBase and every ChunkBase collection.
        const queryVector = (!dryRun || activeCollections.length > 0)
            ? await embedQueryOnce(queryText, settings).catch(() => null)
            : null;

        // Started first, so that it runs alongside the ChunkBase search.
        const search = { chat, queryText, queryVector, activeCollections, settings };
        const eventBasePromise = dryRun ? null : _runEventBase({ ...search, isCurrent });
        if (activeCollections.length === 0 && !settings.enabled_world_info) {
            await eventBasePromise;
            log.trace('[VECTFOX ChunkBase] No active ChunkBase collections and World Info disabled — skipping non-chat chunk injection (this is normal if you only use EventBase).');
            return nothing(collections.length === 0 ? { noCollections: true } : { noActive: true });
        }
        log.verbose(`VectFox: ${activeCollections.length} ChunkBase collection(s) active (lorebooks are handled by the Lorebook WI pipeline):`, activeCollections);

        const queryKeywords = extractChatKeywords(queryText, {
            level: settings.keyword_extraction_level || 'balanced',
            baseWeight: settings.keyword_boost_base_weight || 1.5,
            settings,
        }).map(kw => kw.text.toLowerCase());
        const debugData = _startDebugData({ queryText, queryKeywords, activeCollections, settings, chat });

        const showPopups = activeCollections.length > 0 && !dryRun;
        if (showPopups && settings.retrieval_popup_on_start) {
            toastr.info(`Retrieving context from ${activeCollections.length} collection(s)...`, 'VectFox Retrieval');
        }
        const [eventBaseResult, found] = await Promise.all([eventBasePromise, _runChunkBase({ ...search, debugData })]);
        if (!isCurrent()) return;
        const retrieved = mergeAgentChunks(found, eventBaseResult?.extraChunks);
        if (showPopups && settings.retrieval_popup_on_result) {
            toastr.success(`Retrieved ${retrieved.length} result(s) from backend`, 'VectFox Retrieval');
        }
        log.verbose(`VectFox: Retrieved ${retrieved.length} total chunks from ${activeCollections.length} collections`);

        const { selected, alreadyInChat } = await selectChunks(retrieved, {
            chat, activationChat, queryText, queryKeywords, settings, runtimeContext, debugData,
        });
        if (!isCurrent()) return;

        if (selected.length === 0) {
            const allDuplicates = alreadyInChat.length > 0;
            log.lifecycle(allDuplicates
                ? 'ℹ️ VectFox: All retrieved chunks already in context, nothing to inject'
                : 'ℹ️ VectFox: 0 chunks passed retrieval filters, nothing to inject');
            _finishDebugData(debugData, { selected, alreadyInChat, injection: null, settings, dryRun });
            return nothing({ allDuplicates });
        }
        if (dryRun) {
            const injectionText = buildNestedInjectionText(selected, settings);
            _finishDebugData(debugData, { selected, alreadyInChat, injection: { verified: true, text: injectionText }, settings, dryRun });
            return { injectionText, chunkCount: selected.length };
        }

        // Only what is really injected uses up a cooldown or an activation limit.
        for (const chunk of selected) {
            if (chunk.conditions?.enabled) trackChunkActivation(chunk.hash, chat.length);
        }
        const injection = injectChunksIntoPrompt(selected, settings, debugData);
        _finishDebugData(debugData, { selected, alreadyInChat, injection, settings, dryRun });
        log.lifecycle(`VectFox: ${injection.verified ? '✅' : '⚠️ (not verified)'} Injected ${selected.length} chunks, ${injection.text.length} characters (${alreadyInChat.length} skipped - already in context)`);
    } catch (error) {
        toastr.error(`Generation interceptor aborted: ${error.message}`, 'VectFox');
        log.error('VectFox: Failed to rearrange chat', error);
    }
}

/**
 * Vectorizes entire chat
 * @param {object} settings VECTFOX settings
 * @param {AbortSignal|null} [abortSignal]
 */
export async function vectorizeAll(settings, abortSignal = null, {
    startFromMessage = 1,
    parallelWindows = 1,
    progressPlan = null,
    skipTipFallback = false,
    respectCoverageMarker = false,
} = {}) {
    try {
        const chatId = getCurrentChatId();
        if (!chatId) {
            toastr.info('No chat selected', 'Vectorization aborted');
            return;
        }

        // Pre-flight check: verify backend is available before starting
        const backendName = settings.vector_backend || 'standard';
        const backendAvailable = await isBackendAvailable(backendName, settings);
        if (!backendAvailable) {
            toastr.error(
                `Backend "${backendName}" is not available. Check your settings or start the backend service.`,
                'Vectorization aborted'
            );
            log.error(`VectFox: Backend ${backendName} failed health check before vectorization`);
            return;
        }

        if (abortSignal?.aborted) {
            return;
        }
        if (is_send_press) {
            toastr.info('Message generation is in progress.', 'Vectorization aborted');
            throw new Error('Message generation in progress');
        }

        const context = getContext();
        if (!Array.isArray(context.chat)) return;

        const allMessages = getIngestibleMessages(context.chat);
        const indexOffset = startFromMessage > 1 ? Math.min(startFromMessage - 1, allMessages.length) : 0;
        const messages = allMessages.slice(indexOffset);

        const { runEventBaseIngestion } = await import('./eventbase-workflow.js');
        const result = await runEventBaseIngestion({
            messages,
            chatUUID: getChatUUID(),
            settings,
            abortSignal,
            isAutoSync: false,
            parallelWindows,
            progressPlan,
            skipTipFallback,
            respectCoverageMarker,
            indexOffset,
        });

        if (chatId !== getCurrentChatId()) {
            progressTracker.complete(false, 'Chat changed during vectorization');
            throw new Error('Chat changed');
        }

        if (abortSignal?.aborted) {
            progressTracker.complete(false, `Stopped — saved ${result.eventsExtracted} events from ${result.windowsProcessed} windows so far`);
            return;
        }

        progressTracker.complete(true, `EventBase: extracted ${result.eventsExtracted} events from ${result.windowsProcessed} windows`);
        toastr.success(`EventBase: extracted ${result.eventsExtracted} events across ${result.windowsProcessed} windows`, 'VectFox');
        log.lifecycle(`VectFox: ✅ Vectorization complete — ${result.eventsExtracted} events, ${result.windowsProcessed} windows processed, ${result.windowsSkipped} skipped`);
    } catch (error) {
        log.error('VectFox: Failed to vectorize all', error);
        progressTracker.addError(error.message);
        progressTracker.complete(false, 'Vectorization failed');
        const { isInvalidModelConfigError, notifyInvalidModel } = await import('./model-config-notifier.js');
        if (isInvalidModelConfigError(error)) {
            notifyInvalidModel(error.message);
        } else {
            toastr.error(`Vectorization failed: ${error.message}`, 'VectFox');
        }
    }
}

