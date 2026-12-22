/** The list of collections, and one collection opened, in the Archive tab. */
import { getCurrentChatId } from '../../../../../../../script.js';
import { getContext } from '../../../../../../extensions.js';
import {
    getCharacterLockDisplayName, getCharacterLockKey, getCollectionActivationSummary, getCollectionCharacterLockCount,
    getCollectionLockCount, isCollectionLockedToCharacter, isCollectionLockedToChat,
} from '../../../core/collection-metadata.js';
import StringUtils from '../../../utils/string-utils.js';
import { getCollectionCardStatus } from '../../db-collection-settings.js';
import { buildHighlightedSnippet } from '../../db-search.js';
import { collectionMark } from '../icons.js';
import { isActiveHere, keyOf, ownerOf, showsAllPersonas, shownCollections, state } from './state.js';

const esc = StringUtils.escapeHtml;
const PREVIEW_LENGTH = 220;

const TYPE_NAMES = {
    chat: 'Chat', event: 'Chat', archive_event: 'Imported chat', lorebook: 'Lorebook', character: 'Character',
    persona: 'Persona', wiki: 'Wiki', url: 'Web page', youtube: 'Video',
};
export const typeName = type => TYPE_NAMES[type] ?? 'Document';

export const count = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
export const entryCount = n => count(n || 0, 'entry', 'entries');

/**
 * What a collection does in the open chat, in the order retrieval decides it.
 * @param {{ enabled: boolean, inChat: boolean, character: string, otherLocks: number, triggers: number, rules: number }} facts
 *   character is the name of the open character when it is locked to them; rules is 0 when they are off
 */
export function describeUse({ enabled, inChat, character, otherLocks, triggers, rules }) {
    if (!enabled) return 'Paused';
    if (inChat && character) return `Locked to this chat and to ${character}`;
    if (inChat) return 'Locked to this chat';
    if (character) return `Locked to ${character}`;
    if (triggers) return `Turns on by ${count(triggers, 'keyword')}`;
    if (rules) return `Turns on by ${count(rules, 'rule')}`;
    if (otherLocks) return `Not used here, but in ${count(otherLocks, 'other chat or character', 'other chats or characters')}`;
    return 'Not used in this chat';
}

/** What the open chat and character are, read once per drawing. */
export function readPlace() {
    const context = getContext();
    const characterId = getCharacterLockKey(context);
    return {
        chatId: getCurrentChatId(),
        characterId,
        characterName: characterId ? getCharacterLockDisplayName(characterId, context?.characters || []) || 'this character' : '',
    };
}

/** @returns {{ on: boolean, text: string, warnings: { label: string, title: string }[], owner: string }} */
function describe(collection, { chatId, characterId, characterName }) {
    const key = keyOf(collection);
    const isActive = isActiveHere(collection);
    const summary = getCollectionActivationSummary(key);
    const owner = ownerOf(collection);
    return {
        on: collection.enabled && isActive,
        text: describeUse({
            enabled: collection.enabled,
            inChat: Boolean(chatId && isCollectionLockedToChat(key, chatId)),
            character: characterId && isCollectionLockedToCharacter(key, characterId) ? characterName : '',
            otherLocks: getCollectionLockCount(key) + getCollectionCharacterLockCount(key),
            triggers: summary.triggerCount,
            rules: summary.conditionsEnabled ? summary.conditionCount : 0,
        }),
        warnings: getCollectionCardStatus(collection, state.settings, { isActive, activationSummary: summary }).warnings
            .filter(({ code }) => code !== 'empty'), // The number of entries says so already.
        owner: owner && !owner.isOwn ? `Made by ${owner.handle || 'another persona'}` : owner && showsAllPersonas() ? 'Made by you' : '',
    };
}

const button = (action, label, { key = '', main = false, attributes = '' } = {}) =>
    `<button type="button" class="vf-btn${main ? ' vf-btn-main' : ''}" data-action="${action}"${key ? ` data-key="${esc(key)}"` : ''} ${attributes}>${label}</button>`;

const warningsMarkup = warnings => warnings.map(({ label, title }) => ` <span class="vf-warning" title="${esc(title)}">${esc(label)}.</span>`).join('');

function row(collection, place, i) {
    const key = esc(keyOf(collection));
    const name = esc(collection.name || collection.id);
    const { on, text, warnings, owner } = describe(collection, place);
    const canUse = collection.enabled && (place.chatId || place.characterId);
    return `
        <li class="${on ? 'vf-on' : ''}" style="--i:${i}">
            ${state.selecting ? `<input type="checkbox" data-select data-key="${key}" aria-label="Select ${name}" ${state.selected.has(keyOf(collection)) ? 'checked' : ''}>` : ''}
            <button type="button" class="vf-item" data-action="open" data-key="${key}">
                ${collectionMark(collection.name || collection.id)}
                <span><b>${name}</b><span class="vf-note">${typeName(collection.type)}, ${entryCount(collection.chunkCount)}. ${esc(text)}.${owner ? ` ${esc(owner)}.` : ''}${warningsMarkup(warnings)}</span></span>
            </button>
            ${canUse && !state.selecting ? `<button type="button" class="vf-switch" role="switch" aria-checked="${on}" aria-label="Use ${name} in this chat" data-action="use" data-key="${key}"><i></i></button>` : ''}
        </li>`;
}

const nothing = (title, text, buttons = '') => `<div class="vf-nothing"><h3>${title}</h3><p>${text}</p>${buttons ? `<div class="vf-buttons">${buttons}</div>` : ''}</div>`;

function emptyList() {
    const { name, status } = state.filters;
    if (state.collections.length === 0) {
        return nothing('Nothing here yet', 'Add a chat, lorebook, document or wiki, and VectFox can remember it. You can also import a collection.',
            button('add', 'Add content', { main: true }) + button('import', 'Import'));
    }
    if (name.trim()) {
        return nothing(`No collection is called “${esc(name.trim())}”`, 'You can also look for it inside your entries.',
            button('search', 'Search entries', { main: true }) + button('clear-filters', 'Show all collections'));
    }
    return nothing('No collection fits these filters',
        status === 'active' ? 'None is used in this chat yet. Turn one on in the full list.' : 'Clear them to see every collection.',
        button('clear-filters', 'Show all collections', { main: true }));
}

/** The rows of the list, or what to do when there are none. */
export function listMarkup() {
    if (state.error) return nothing('Couldn\'t load your collections', esc(state.error.message || String(state.error)), button('refresh', 'Try again', { main: true }));
    if (state.loading && state.allCollections.length === 0) return '<p class="vf-wait">Loading your collections…</p>';
    const shown = shownCollections();
    if (shown.length === 0) return emptyList();

    const place = readPlace();
    const more = shown.length - state.limit;
    const hidden = state.collections.length - shown.length;
    const entries = entryCount(shown.reduce((sum, collection) => sum + (collection.chunkCount || 0), 0));
    return `<ul>${shown.slice(0, state.limit).map((collection, i) => row(collection, place, i)).join('')}</ul>
        ${more > 0 ? `<div class="vf-buttons vf-pad">${button('more', `Show ${more} more`)}</div>` : ''}
        <p class="vf-note vf-pad">${hidden ? `Showing ${shown.length} of ${count(state.collections.length, 'collection')}` : count(shown.length, 'collection')}, ${entries}.</p>`;
}

/** What stands above an opened collection: its name, what it does here, and the things you do most. */
export function collectionHeader(collection) {
    const key = keyOf(collection);
    const place = readPlace();
    const { on, text, warnings, owner } = describe(collection, place);
    const canUse = collection.enabled && (place.chatId || place.characterId);
    return `
        <h2 tabindex="-1">${esc(collection.name || collection.id)}</h2>
        <p>${typeName(collection.type)}, ${entryCount(collection.chunkCount)}. ${esc(text)}.${owner ? ` ${esc(owner)}.` : ''}</p>
        ${warnings.map(({ label, title }) => `<p><b>${esc(label)}.</b> ${esc(title)}</p>`).join('')}
        <div class="vf-buttons">
            ${canUse ? button('use', on ? 'Stop using here' : 'Use in this chat', { key }) : ''}
            ${button('toggle-enabled', collection.enabled ? 'Pause everywhere' : 'Turn back on', { key })}
        </div>`;
}

/** Everything else you can do with an opened collection. */
export const collectionActions = collection => {
    const key = keyOf(collection);
    return `<div class="vf-buttons vf-pad">
        ${button('view-entries', 'Edit entries', { key, main: true })}
        ${button('settings', 'Settings and locks', { key })}
        ${button('rename', 'Rename', { key })}
        ${button('export-json', 'Export as JSON', { key })}
        ${button('export-png', 'Export as PNG', { key })}
        ${collection.models?.length > 1 ? button('switch-model', `Switch embedding model (${collection.models.length})`, { key }) : ''}
        ${collection.backend === 'qdrant' ? button('reembed', 'Re-embed entries', { key }) : ''}
        ${button('delete', 'Delete', { key })}
    </div>`;
};

export function entryTitle(metadata = {}) {
    if (metadata.name || metadata.entryName || metadata.pageTitle) return metadata.name || metadata.entryName || metadata.pageTitle;
    if (!metadata.eventbase) return '';
    const kind = String(metadata.event_type || 'event').replaceAll('_', ' ').toLowerCase();
    return [
        kind[0].toUpperCase() + kind.slice(1), metadata.DateTime,
        metadata.source_window_end != null && `message ${metadata.source_window_end}`,
    ].filter(Boolean).join(', ');
}

/** @param {{ entries?: object[], total?: number, error?: Error }|null} preview null while it loads */
export function previewMarkup(collection, preview) {
    if (!state.pluginAvailable) {
        return `<div class="vf-pad"><p>Reading and editing entries needs VectFox's server plugin.</p><div class="vf-buttons">${button('setup-plugin', 'Set it up')}</div></div>`;
    }
    if (!preview) return '<p class="vf-wait">Loading entries…</p>';
    if (preview.error) return `<p class="vf-pad vf-warning">Couldn't load the entries: ${esc(preview.error.message)}</p>`;
    if (preview.entries.length === 0) return '<p class="vf-pad">This collection has no entries yet.</p>';
    return `<ul>${preview.entries.map((entry, i) => {
        const text = entry.text || entry.metadata?.text || '';
        const title = entryTitle(entry.metadata);
        return `<li style="--i:${i}"><button type="button" class="vf-entry" data-action="view-entries" data-key="${esc(keyOf(collection))}" data-hash="${esc(entry.hash)}">
            ${title ? `<b>${esc(title)}</b>` : ''}<span>${buildHighlightedSnippet(text, [], PREVIEW_LENGTH).snippetHtml}</span></button></li>`;
    }).join('')}</ul>
    ${preview.total > preview.entries.length ? `<p class="vf-note vf-pad">The first ${preview.entries.length} of ${preview.total.toLocaleString()}. Edit entries shows them all.</p>` : ''}`;
}
