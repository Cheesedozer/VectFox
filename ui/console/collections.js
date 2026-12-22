/** The list of your collections in the Archive tab. */
import { getCollectionListing, getCollectionDisplayName } from '../../core/collection-loader.js';
import { parseCollectionId } from '../../core/collection-ids.js';
import { getSettings } from '../../core/settings-store.js';
import StringUtils from '../../utils/string-utils.js';
import { collectionMark } from './icons.js';

const TYPES = { chat: 'Chat', archive_event: 'Imported chat', lorebook: 'Lorebook', character: 'Character', document: 'Document' };

/** What a collection does in the open chat, in the order retrieval decides it. */
export function describeUse({ meta, isActive }) {
    if (meta.enabled === false) return { on: false, text: 'Paused' };
    if (isActive) return { on: true, text: 'On in this chat' };
    if (meta.triggers?.length) return { on: false, text: 'Turns on by keyword' };
    if (meta.conditions?.enabled && meta.conditions.rules?.length) return { on: false, text: 'Turns on by rule' };
    return { on: false, text: 'Off in this chat' };
}

/** @returns {{ total: number, on: number }} How many collections are shown, and how many are on in this chat */
export function renderCollectionList(list) {
    const rows = getCollectionListing(getSettings())
        .filter(entry => entry.isOwn)
        .map(entry => {
            const parsed = parseCollectionId(entry.collectionId);
            return { ...describeUse(entry), type: TYPES[parsed.type], name: getCollectionDisplayName(entry.collectionId, parsed, entry.registryKey) };
        })
        .sort((a, b) => b.on - a.on || a.name.localeCompare(b.name));

    list.innerHTML = rows.map(({ on, text, type, name }, i) => `
        <li class="${on ? 'vf-on' : ''}" style="--i:${i}">${collectionMark(name)}<span><b>${StringUtils.escapeHtml(name)}</b><span class="vf-note">${type ? `${type}. ` : ''}${text}</span></span></li>`).join('');
    return { total: rows.length, on: rows.filter(row => row.on).length };
}
