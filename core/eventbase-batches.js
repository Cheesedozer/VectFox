/**
 * EventBase batches: extract windows with the LLM, store their events, and
 * mark the windows as done.
 *
 * One extract batch and one insert run at the same time, with room for one
 * extracted batch to wait in between, so a cycle takes as long as the slower
 * of the two phases instead of their sum (about 35% faster in practice).
 *
 * All functions share the `run` object created by runEventBaseIngestion
 * (eventbase-workflow.js). They change only these parts of it:
 *   run.totals        eventsExtracted / windowsProcessed / windowsSkipped
 *   run.failures      windows that failed in this run
 *   run.nextIdx       first window that has not been handed to the extractor
 */

import { EventBaseFatalError, EventBaseExtractionError } from './eventbase-schema.js';
import { extractEvents } from './eventbase-extractor.js';
import {
    findFailedWindow, insertEvents, isWindowAlreadyExtracted, markWindowExtracted,
    recordFailedWindow, setNoEventsYet, setVectorizationTip,
} from './eventbase-store.js';
import { AUTOSYNC_MAX_FAILED_RUNS, messageHash } from './eventbase-windows.js';
import { progressTracker } from '../ui/progress-tracker.js';
import { log } from './log.js';

/** LLM calls per window and run, and the waits between them. */
const EXTRACT_ATTEMPTS = 3;
const EXTRACT_BACKOFF_MS = [3000, 10000];
const MAX_RETRY_AFTER_MS = 60000;
/** After this many failed windows in a row the provider is down: one call per window is enough. */
const PROVIDER_DOWN_AFTER = 6;
/**
 * Insert attempts per batch, and the waits between them. Qdrant under load
 * answers with truncated JSON; 5-10 s lets it settle.
 */
const INSERT_ATTEMPTS = 3;
const INSERT_BACKOFF_MS = [5000, 10000];

// ---------------------------------------------------------------------------
// Extract
// ---------------------------------------------------------------------------

/** Wait, but return at once when the user presses Stop. */
function _sleep(ms, abortSignal) {
    return new Promise(resolve => {
        if (abortSignal?.aborted) return resolve();
        const done = () => {
            clearTimeout(timer);
            abortSignal?.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        abortSignal?.addEventListener('abort', done);
    });
}

/**
 * extractEvents with retries for failures that may pass: rate limits, server
 * errors, timeouts and unreadable replies. Fatal errors and other 4xx
 * responses are thrown at once.
 */
async function _extractWithRetry(params, { attempts, abortSignal, onRetry }) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await extractEvents(params);
        } catch (err) {
            const refused = err?.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;
            if (err instanceof EventBaseFatalError || refused || attempt >= attempts || abortSignal?.aborted) throw err;
            const waitMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(EXTRACT_BACKOFF_MS[attempt - 1], err?.retryAfterMs || 0));
            log.warn(`[EventBase] Window ${params.windowIndex}: attempt ${attempt}/${attempts} failed, retrying in ${waitMs / 1000}s — ${err?.message || err}`);
            onRetry(attempt, waitMs);
            await _sleep(waitMs, abortSignal);
            if (abortSignal?.aborted) throw err;
        }
    }
}

/**
 * Extract one window.
 * @returns {Promise<{ skipped: true } | { skipped: false, events: object[], sourceHashes?: any[], windowEnd?: number }>}
 *   sourceHashes is missing when extraction failed, so the window isn't marked as done.
 * @throws {EventBaseFatalError}
 */
async function _extractWindow(run, win, windowIndex, batchFirstIdx) {
    const { settings, uuid, abortSignal, isAutoSync, failures } = run;
    if (abortSignal?.aborted) return { skipped: true };

    // Windows after an edited message can be done already.
    const sourceHashes = win.msgs.map(messageHash);
    if (await isWindowAlreadyExtracted(sourceHashes, null, settings, uuid)) return { skipped: true };
    if (isAutoSync && findFailedWindow(sourceHashes, uuid)?.tries >= AUTOSYNC_MAX_FAILED_RUNS) return { skipped: true };

    let rawEvents;
    const startedAt = performance.now();
    try {
        rawEvents = await _extractWithRetry({
            messages: win.msgs,
            windowStart: win.start,
            windowEnd: win.end,
            settings,
            windowIndex,
        }, {
            attempts: failures.inARow < PROVIDER_DOWN_AFTER ? EXTRACT_ATTEMPTS : 1,
            abortSignal,
            onRetry: (attempt, waitMs) => progressTracker.updateProgress(
                batchFirstIdx,
                `LLM call failed, retry ${attempt}/${EXTRACT_ATTEMPTS - 1} in ${waitMs / 1000}s...`,
            ),
        });
        failures.inARow = 0;
        log.verbose(`[EventBase concurrency] Window ${windowIndex}: LLM extract done in ${(performance.now() - startedAt).toFixed(0)}ms`);
    } catch (err) {
        // Cancellation by the user is expected and should not be logged as a failure.
        if (abortSignal?.aborted) {
            log.verbose(`[EventBase] Window ${windowIndex}: request aborted`);
            return { skipped: true };
        }
        // Remember the window: other windows of this batch may move the tip past it.
        if (err instanceof EventBaseFatalError) {
            recordFailedWindow(sourceHashes, uuid, false);
            throw err;
        }
        recordFailedWindow(sourceHashes, uuid);
        failures.windows.push(sourceHashes);
        failures.inARow++;
        failures.lastReason = String(err?.message || err);
        const kind = err instanceof EventBaseExtractionError ? 'extraction' : 'unexpected';
        log.warn(`[EventBase] Window ${windowIndex}: ${kind} error (kept for the next run) — ${failures.lastReason}`);
        return { skipped: false, events: [] };
    }

    const minImportance = settings.eventbase_min_importance_store || 1;
    const events = rawEvents.map(e => ({ ...e, chat_uuid: uuid })).filter(e => e.importance >= minImportance);
    if (events.length < rawEvents.length) {
        log.verbose(`[EventBase] Window ${windowIndex}: dropped ${rawEvents.length - events.length} event(s) below minImportance=${minImportance}`);
    }
    return { skipped: false, events, sourceHashes, windowEnd: win.end };
}

/**
 * Extract a batch of windows in parallel. Doesn't throw: a fatal error of one
 * window stays in `results`, so the finished windows of the batch are still stored.
 */
async function _extractBatch(run, windows, firstIdx) {
    const startedAt = performance.now();
    const lastIdx = firstIdx + windows.length - 1;
    log.verbose(`[EventBase concurrency] Dispatching batch: windows ${firstIdx}-${lastIdx} (size=${windows.length}, concurrency=${run.concurrency})`);

    const results = await Promise.allSettled(windows.map((win, i) => _extractWindow(run, win, firstIdx + i, firstIdx)));
    return { firstIdx, lastIdx, results, startedAt, extractedAt: performance.now() };
}

// ---------------------------------------------------------------------------
// Insert
// ---------------------------------------------------------------------------

/**
 * insertEvents with retries for short Qdrant hiccups. When they run out,
 * throws an EventBaseFatalError with code "insert_failed_max_retries", which
 * the UI shows in a popup with the server's message.
 */
async function _insertWithRetry(run, events, batchFirstIdx) {
    const { settings, abortSignal, collectionId } = run;
    let lastErr;
    for (let attempt = 1; attempt <= INSERT_ATTEMPTS; attempt++) {
        if (abortSignal?.aborted) {
            throw Object.assign(new Error('Aborted before insert attempt'), { name: 'AbortError' });
        }
        try {
            await insertEvents(events, settings, abortSignal, collectionId);
            if (attempt > 1) {
                try { toastr.success(`Insert recovered on attempt ${attempt}/${INSERT_ATTEMPTS}`, 'VectFox', { timeOut: 4000 }); } catch (_) { /* toastr missing */ }
            }
            return;
        } catch (err) {
            if (err?.name === 'AbortError' || abortSignal?.aborted) throw err;
            // The hedged embedding call already spent ~60 s on parallel attempts;
            // repeating it now would fail the same way. The user can Continue later.
            if (err?.isHedgeFatal === true) throw err;
            lastErr = err;
            log.warn(`[EventBase] Insert batch starting at window ${batchFirstIdx} attempt ${attempt}/${INSERT_ATTEMPTS} failed: ${err?.message || err}`);
            if (attempt === INSERT_ATTEMPTS) break;

            // Say that this is a retry, or it looks like a hang and people press Stop.
            const waitMs = INSERT_BACKOFF_MS[attempt - 1];
            try {
                toastr.warning(
                    `Insert failed (attempt ${attempt}/${INSERT_ATTEMPTS}), retrying in ${waitMs / 1000}s. Server said: ${(err?.message || '').slice(0, 120)}`,
                    'VectFox — retrying',
                    { timeOut: waitMs + 500 },
                );
            } catch (_) { /* toastr missing */ }
            progressTracker.updateProgress(run.nextIdx, `Insert retry ${attempt}/${INSERT_ATTEMPTS} — waiting ${waitMs / 1000}s...`);
            await new Promise(resolve => setTimeout(resolve, waitMs));
        }
    }
    throw new EventBaseFatalError(
        `EventBase: insert failed after ${INSERT_ATTEMPTS} retries — ${lastErr?.message || lastErr}`,
        'insert_failed_max_retries',
    );
}

/**
 * Store a batch, then mark its windows and move the tip, IN THAT ORDER: a
 * window is never marked as done before its events are in the store.
 * @returns {Promise<{ fatal?: Error, events: number, processed: number, skipped: number }>}
 *   fatal = a fatal LLM error of one of its windows; the others are stored
 */
async function _storeBatch(run, batch) {
    const { uuid, abortSignal, totals } = run;
    const done = batch.results
        .filter(r => r.status === 'fulfilled' && r.value.sourceHashes)
        .map(r => r.value);
    const events = done.flatMap(w => w.events);

    let didInsert = false;
    if (!abortSignal?.aborted && events.length > 0) {
        await _insertWithRetry(run, events, batch.firstIdx);
        didInsert = true;
        run.onStored();
    }
    // After an insert, mark even if Stop was pressed meanwhile: the events are
    // stored, and extracting them again would duplicate them.
    if (didInsert || (!abortSignal?.aborted && events.length === 0)) {
        for (const { sourceHashes, windowEnd } of done) {
            markWindowExtracted(sourceHashes, uuid);
            setVectorizationTip(uuid, windowEnd + 1);
        }
        if (didInsert) setNoEventsYet(uuid, false);
        else if (done.length > 0 && run.noEventsYet && totals.eventsExtracted === 0) setNoEventsYet(uuid, true);
    }

    const now = performance.now();
    log.lifecycle(`[EventBase concurrency] Batch DONE: total=${(now - batch.startedAt).toFixed(0)}ms (extract=${(batch.extractedAt - batch.startedAt).toFixed(0)}ms parallel, insert=${(now - batch.extractedAt).toFixed(0)}ms — 1 batched POST with ${events.length} event(s))`);

    const tally = { events: events.length, processed: 0, skipped: 0 };
    for (const result of batch.results) {
        if (result.status === 'fulfilled') {
            if (result.value.skipped) tally.skipped++;
            else tally.processed++;
        } else if (result.reason instanceof EventBaseFatalError) {
            tally.fatal ??= result.reason;
        } else {
            log.warn('[EventBase] Batch window error:', result.reason?.message || result.reason);
        }
    }
    return tally;
}

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------

/**
 * Estimate how many legacy chunks the covered messages amount to, so the
 * CHUNKS card matches the units of the Vectorize Content dialog.
 */
function _estimateLegacyChunks({ coveredMessages, totalMessages, totalChunks, strategy, batchSize }) {
    if (totalChunks <= 0 || totalMessages <= 0) return 0;
    const covered = Math.max(0, Math.min(totalMessages, coveredMessages));
    let processed;
    switch (strategy) {
        case 'per_message':
            processed = covered;
            break;
        case 'conversation_turns':
            processed = Math.ceil(covered / 2);
            break;
        case 'message_batch':
            processed = Math.ceil(covered / Math.max(1, batchSize));
            break;
        default:
            // Size-based strategies: proportional estimate.
            processed = Math.round(totalChunks * (covered / totalMessages));
    }
    return Math.max(0, Math.min(totalChunks, processed));
}

/** Progress counts stored windows, not extracted ones. */
function _showProgress(run, doneIdx) {
    const { progressPlan, config, totals } = run;
    const totalMessages = run.messages.length;
    const totalChunks = Number(progressPlan?.totalChunks) || 0;
    if (totalChunks > 0) {
        progressTracker.updateEmbeddingProgress(_estimateLegacyChunks({
            coveredMessages: Math.min(totalMessages, (doneIdx * config.step) + config.windowOverlap),
            totalMessages,
            totalChunks,
            strategy: progressPlan.strategy || 'per_message',
            batchSize: Math.max(1, Number(progressPlan.batchSize) || 1),
        }), totalChunks);
    }
    progressTracker.updateChunks(totals.eventsExtracted);
    progressTracker.updateProgress(doneIdx, `${totals.eventsExtracted} event(s) found, processing windows...`);
}

// ---------------------------------------------------------------------------
// Coordinator
// ---------------------------------------------------------------------------

/**
 * Extract and store all windows from run.nextIdx on.
 * @returns {Promise<boolean>} false when the user stopped the run
 * @throws the fatal extract or insert error that ended the run
 */
export async function runBatches(run) {
    const { windows, concurrency, serial, abortSignal, totals } = run;
    // `extracting` and `storing` never reject: they resolve to a result with
    // `error` set, so the one still running can simply be awaited.
    let extracting = null;
    let storing = null;
    let waiting = null; // extracted batch, not yet handed to the insert

    const stopped = () => {
        progressTracker.complete(false, 'Stopped by user');
        return false;
    };

    while (true) {
        if (abortSignal?.aborted) {
            // Let an insert finish, so what is stored is also marked. Extracted
            // batches that were not stored are dropped and extracted next time.
            await storing;
            await extracting;
            return stopped();
        }

        // Start the insert first: it empties `waiting`, which lets the next
        // extract start alongside it instead of one cycle later.
        if (!storing && waiting) {
            const batch = waiting;
            waiting = null;
            storing = _storeBatch(run, batch).then(
                tally => ({ stage: 'store', batch, tally }),
                error => ({ stage: 'store', error }),
            );
        }

        // Never extract while a batch is waiting: its result would overwrite the
        // waiting one and lose those events. Serial mode also waits for the insert.
        if (!extracting && !waiting && !(serial && storing) && run.nextIdx < windows.length) {
            const firstIdx = run.nextIdx;
            const slice = windows.slice(firstIdx, firstIdx + concurrency);
            run.nextIdx += slice.length;
            extracting = _extractBatch(run, slice, firstIdx).then(
                batch => ({ stage: 'extract', batch }),
                error => ({ stage: 'extract', error }),
            );
        }

        if (!extracting && !storing) return true;

        const { stage, batch, tally, error } = await Promise.race([extracting, storing].filter(Boolean));
        if (stage === 'extract') extracting = null;
        else storing = null;

        const fatal = error ?? tally?.fatal;
        if (fatal) {
            // Let the other stage finish before giving up.
            await storing;
            await extracting;
            if (stage === 'store' && error?.name === 'AbortError') return stopped();
            progressTracker.complete(false, stage === 'store' && error
                ? `Stopped — ${error.message || error}`
                : `EventBase fatal error: ${fatal.message}`);
            throw fatal;
        }

        if (stage === 'extract') {
            waiting = batch;
        } else {
            totals.eventsExtracted += tally.events;
            totals.windowsProcessed += tally.processed;
            totals.windowsSkipped += tally.skipped;
            _showProgress(run, batch.lastIdx + 1);
        }
    }
}
