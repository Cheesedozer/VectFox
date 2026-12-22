/**
 * EventBase windows: how a chat is cut into extraction windows, and which of
 * them still need work. No LLM or vector store calls happen here.
 */

import {
    findFailedWindow, forgetFailedWindow, getAutoSyncMarker, getFailedWindows, getVectorizationTip,
    isLastWindowExtracted, isWindowAlreadyExtracted, markWindowExtracted, shouldUseTipFallback,
} from './eventbase-store.js';
import { log } from './log.js';

/** Auto-Sync gives up on a window after this many failed runs; Continue still retries it. */
export const AUTOSYNC_MAX_FAILED_RUNS = 3;

/** djb2, identical to _simpleHash in eventbase-extractor.js. */
function _djb2(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) {
        h = ((h << 5) + h) ^ str.charCodeAt(i);
        h >>>= 0;
    }
    return h;
}

/** The hash that identifies a message in window fingerprints. */
export const messageHash = m => m.hash ?? _djb2(`${m.name || ''}:${(m.mes || '').trim()}`);

/**
 * Window size (at least 2), overlap (below the size) and step. Auto-Sync
 * passes overrides, so it never reads the backfill settings.
 */
export function resolveWindowConfig(settings, sizeOverride, overlapOverride) {
    const windowSize = Math.max(2, sizeOverride ?? (settings.eventbase_window_size || 4));
    const windowOverlap = Math.max(0, Math.min(windowSize - 1, overlapOverride ?? settings.eventbase_window_overlap ?? 0));
    return { windowSize, windowOverlap, step: windowSize - windowOverlap };
}

/** Position in `messages` where windows start: the coverage marker, if it lies inside them. */
export function markerPosition(uuid, indexOffset = 0) {
    const marker = getAutoSyncMarker(uuid);
    return typeof marker === 'number' && marker > indexOffset ? marker - indexOffset : 0;
}

/**
 * Find the chat's failed windows in the current messages.
 * @returns {{ found: { pos: number, record: object }[], missing: object[] }} missing = edited or deleted since
 */
export function locateFailedWindows(messages, uuid) {
    const records = getFailedWindows(uuid);
    if (records.length === 0) return { found: [], missing: [] };
    const hashes = messages.map(m => String(messageHash(m)));
    const found = [], missing = [];
    for (const record of records) {
        const pos = hashes.findIndex((_, i) => record.hashes.every((h, j) => hashes[i + j] === h));
        if (pos >= 0) found.push({ pos, record });
        else missing.push(record);
    }
    return { found, missing };
}

/**
 * True when there is nothing to extract. Only the last complete window is
 * checked: windows are processed in order, so if it is done the earlier ones
 * are too, except the failed ones, which are remembered separately.
 */
export function isUpToDate({ messages, uuid, config, startPos, isAutoSync }) {
    const { windowSize, step } = config;
    const remaining = messages.slice(startPos);
    const noneNew = (isAutoSync && remaining.length < windowSize)
        || isLastWindowExtracted(remaining, windowSize, step, uuid, messageHash);
    return noneNew && !locateFailedWindows(messages, uuid).found
        .some(({ record }) => !isAutoSync || record.tries < AUTOSYNC_MAX_FAILED_RUNS);
}

/**
 * Cut messages into complete windows. start/end are positions in the full
 * ingestible-message list (getIngestibleMessages): when the caller passed a
 * Start-From slice, indexOffset is where that slice begins, so stored indices
 * stay comparable with the chat length used for recency.
 */
function _sliceWindows(messages, { windowSize, step }, startPos, indexOffset) {
    const windows = [];
    // An incomplete tail waits for more messages.
    for (let pos = startPos; pos + windowSize <= messages.length; pos += step) {
        const start = pos + indexOffset;
        windows.push({ start, end: start + windowSize - 1, msgs: messages.slice(pos, pos + windowSize) });
    }
    return windows;
}

/** Number of windows at the front that the fingerprint cache already covers. */
async function _countExtracted(windows, settings, uuid) {
    let count = 0;
    while (count < windows.length
        && await isWindowAlreadyExtracted(windows[count].msgs.map(messageHash), null, settings, uuid)) count++;
    return count;
}

/**
 * Number of windows at the front that lie before the vectorization tip. Used
 * when the fingerprint cache matches nothing (empty, or another window size).
 * Marks them as extracted, except windows known to have failed.
 */
function _skipToTip(windows, uuid) {
    let count = 0;
    try {
        const tip = getVectorizationTip(uuid);
        if (typeof tip !== 'number' || tip <= 0) return 0;
        while (count < windows.length && windows[count].end < tip) {
            const hashes = windows[count].msgs.map(messageHash);
            if (!findFailedWindow(hashes, uuid)) markWindowExtracted(hashes, uuid);
            count++;
        }
        if (count > 0) {
            log.lifecycle(`[EventBase] Tip-based fast-forward: skipped ${count} window(s) already in collection (tip=${tip}), starting at window ${count}`);
        }
        return count;
    } catch (e) {
        log.warn('[EventBase] Tip-based fast-forward failed, will re-extract from start:', e?.message || e);
        return 0;
    }
}

/** Failed windows from earlier runs that the remaining windows don't cover. */
function _collectRetryWindows(windows, firstIdx, { messages, uuid, indexOffset }) {
    const { found, missing } = locateFailedWindows(messages, uuid);
    if (indexOffset === 0) {
        // The whole chat is here, so these were edited or deleted since.
        for (const record of missing) forgetFailedWindow(record.hashes, uuid);
    }
    const firstRemaining = windows[firstIdx]?.start ?? Infinity;
    const lastRemaining = windows.at(-1)?.end ?? -1;
    const retryWindows = [];
    for (const { pos, record } of found) {
        const start = pos + indexOffset;
        const end = start + record.hashes.length - 1;
        if (start >= firstRemaining && end <= lastRemaining) {
            // The remaining windows cover it, possibly at another window size.
            if (!windows.some(w => w.start === start && w.end === end)) forgetFailedWindow(record.hashes, uuid);
            continue;
        }
        retryWindows.push({ start, end, msgs: messages.slice(pos, pos + record.hashes.length) });
    }
    return retryWindows;
}

/**
 * Decide what this run extracts.
 * @returns {Promise<{ windows: object[], firstIdx: number }>} windows before firstIdx are already done
 */
export async function planWindows({ messages, uuid, settings, config, startPos, indexOffset, hasCollection, skipTipFallback }) {
    const windows = _sliceWindows(messages, config, startPos, indexOffset);
    log.lifecycle(`[EventBase] Ingestion: ${messages.length} messages → ${windows.length} windows (size=${config.windowSize}, overlap=${config.windowOverlap})`);

    let firstIdx = await _countExtracted(windows, settings, uuid);
    if (shouldUseTipFallback({ skipTipFallback, fastForwardSkipped: firstIdx, hasCollection })) {
        firstIdx = _skipToTip(windows, uuid);
    } else if (skipTipFallback) {
        log.lifecycle('[EventBase] shouldUseTipFallback=false — caller explicitly opted out (skipTipFallback=true)');
    }
    if (firstIdx > 0) {
        log.lifecycle(`[EventBase] Fast-forward: skipped ${firstIdx} already-extracted window(s), starting at window ${firstIdx}`);
    }

    const retryWindows = _collectRetryWindows(windows, firstIdx, { messages, uuid, indexOffset });
    if (retryWindows.length > 0) {
        windows.splice(firstIdx, 0, ...retryWindows);
        log.lifecycle(`[EventBase] Retrying ${retryWindows.length} window(s) that failed in an earlier run`);
    }
    return { windows, firstIdx };
}
