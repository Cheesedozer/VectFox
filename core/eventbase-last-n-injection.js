/**
 * ============================================================================
 * EVENTBASE "INJECT LAST N TURN SUMMARY"
 * ============================================================================
 * Injects the most recent N EventBase turn summaries chronologically into the
 * prompt under a dedicated extension prompt tag (`3_vectfox_eventbase_lastn`),
 * completely separate from semantic EventBase retrieval (`3_vectfox_eventbase`).
 *
 * Uses `getSavedHashes(collectionId, settings, true)` (whose session metadata
 * cache is invalidated on insert/delete/purge) so normal turns with no new
 * insertions hit memory in O(1) without scanning Qdrant every turn.
 * ============================================================================
 */

import { setExtensionPrompt } from '../../../../../script.js';
import { getSavedHashes } from './core-vector-api.js';
import { getChatUUID, getRegistryBackend } from './collection-ids.js';
import { findEventBaseCollectionIdsForChat } from './eventbase-store.js';
import { EXTENSION_PROMPT_TAG } from './constants.js';
import { log } from './log.js';

export const LAST_N_PROMPT_TAG = `${EXTENSION_PROMPT_TAG}_eventbase_lastn`;

function _stripEventTypePrefix(text) {
    const first = String(text || '').split('\n')[0];
    const m = first.match(/^\[[^\]]+\]\s*(.*)$/);
    return m ? m[1] : first;
}

/**
 * Formats the selected recent events in chronological (oldest → newest) order.
 * @param {object[]} eventsDesc - Most recent N events sorted descending by source_window_end
 * @returns {string}
 */
export function formatLastNEvents(eventsDesc) {
    if (!Array.isArray(eventsDesc) || eventsDesc.length === 0) return '';
    const ordered = [...eventsDesc].reverse();
    const lines = ordered.map((evt, idx) => {
        const m = evt.metadata || evt;
        const summary = _stripEventTypePrefix(evt.text || m.text || m.summary || '');
        const order = m.source_window_end ?? '-';
        const dt = m.DateTime ? ` | ${String(m.DateTime).trim()}` : '';
        return `Turn ${idx + 1} (Msg ${order}${dt}): ${summary}`;
    });
    return [
        `[Recent Turn Memory — last ${eventsDesc.length} turn(s), chronological order]`,
        ...lines,
    ].join('\n');
}

/**
 * Fetches and injects the last N EventBase turn summaries for the current chat.
 *
 * @param {object} settings
 * @param {{ chatUUID?: string, isStale?: () => boolean }} [options]
 * @returns {Promise<{ injected: number, text?: string, error?: string }>}
 */
export async function runLastNTurnInjection(settings, { chatUUID = null, isStale = null } = {}) {
    const position = settings?.position ?? 1;
    const depth = settings?.depth ?? 4;

    const clearPrompt = () => {
        if (!isStale?.()) {
            setExtensionPrompt(LAST_N_PROMPT_TAG, '', position, depth, false);
        }
    };

    if (!settings?.eventbase_inject_last_n_enabled) {
        clearPrompt();
        return { injected: 0 };
    }

    const n = Math.max(1, Math.min(30, Number(settings.eventbase_inject_last_n_count) || 10));
    const uuid = chatUUID || getChatUUID();
    if (!uuid) {
        clearPrompt();
        return { injected: 0 };
    }

    const backend = getRegistryBackend(settings?.vector_backend);
    const candidates = findEventBaseCollectionIdsForChat(uuid, backend);
    if (!candidates.length) {
        clearPrompt();
        return { injected: 0 };
    }

    const targetId = candidates[0].registryKey || candidates[0].collectionId;
    let items = [];
    try {
        // Session-cached full metadata lookup — zero Qdrant round-trips when no new events were inserted!
        const saved = await getSavedHashes(targetId, settings, true);
        if (saved && Array.isArray(saved.metadata)) {
            items = saved.metadata.map((meta, i) => ({
                hash: saved.hashes?.[i] ?? meta?.hash,
                text: meta?.text || '',
                metadata: meta || {},
            }));
        }
    } catch (err) {
        log.warn('[LastN] Failed to read EventBase events — skipping injection:', err?.message || err);
        clearPrompt();
        return { injected: 0, error: err?.message || String(err) };
    }

    const events = items
        .filter(it => it?.metadata?.eventbase === true)
        .sort((a, b) => (b.metadata?.source_window_end ?? 0) - (a.metadata?.source_window_end ?? 0))
        .slice(0, n);

    if (!events.length) {
        clearPrompt();
        return { injected: 0 };
    }

    const formatted = formatLastNEvents(events);
    if (!isStale?.()) {
        setExtensionPrompt(LAST_N_PROMPT_TAG, formatted, position, depth, false);
    }
    log.verbose(`[LastN] Injected ${events.length} recent turn summary/summaries for chat ${uuid}`);
    return { injected: events.length, text: formatted };
}
