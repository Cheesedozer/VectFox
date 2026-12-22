/**
 * What VectFox has to know about the order of generations: which one is the
 * newest, and which lorebook entries the last one activated.
 */

import { getCurrentChatId } from '../../../../../script.js';

let currentTurn = 0;
let inQuietTurn = false;

/**
 * Entries of the last lorebook scan. The host scans after its generate
 * interceptors, so a turn can only see what the turn before it activated. A
 * scan of our own would be current, but it uses up entries that other
 * extensions have force-activated and fires their scan events.
 */
let scanned = null; // { chatId, entries }: not seen by a turn yet
let previous = null; // what the running turn sees

const entriesOf = scan => (scan && scan.chatId === getCurrentChatId() ? scan.entries : []);

/**
 * Call first in the generate interceptor. Quiet generations (made by other
 * extensions in the background) don't count as a turn.
 * @returns {() => boolean} Whether this is still the newest turn
 */
export function startTurn(type) {
    inQuietTurn = type === 'quiet';
    if (inQuietTurn) return () => true;
    // Taken, not copied: the host reports nothing when a scan activates nothing.
    previous = scanned;
    scanned = null;
    const turn = ++currentTurn;
    return () => turn === currentTurn;
}

/** WORLD_INFO_ACTIVATED: the host's scan for the running generation. */
export function recordActivatedEntries(entries) {
    if (inQuietTurn || !Array.isArray(entries)) return;
    scanned = { chatId: getCurrentChatId(), entries };
}

/**
 * Lorebook entries that were active in the previous message of this chat.
 * @param {object} [options]
 * @param {boolean} [options.nextTurn] As the next message will see it (Query Tester)
 * @returns {object[]} The host's entries, with `world` and `uid`
 */
export function getActiveLorebookEntries({ nextTurn = false } = {}) {
    return entriesOf(nextTurn ? scanned : previous);
}
