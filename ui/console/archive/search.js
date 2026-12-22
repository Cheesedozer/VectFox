/** Searching inside your entries, in the Archive tab: running a search and drawing what it found. */
import { deleteVectorItems } from '../../../core/core-vector-api.js';
import { log } from '../../../core/log.js';
import StringUtils from '../../../utils/string-utils.js';
import {
    buildHighlightedSnippet, collectionsInScope, extractResultTags, formatMatchScore, highlightEscapedText,
    matchesKeywordFilters, resolveSearchFloor, searchEntries,
} from '../../db-search.js';
import { confirmDialog } from '../../popup-dialogs.js';
import { applyDeletion, readEntries } from './entries.js';
import { count, entryCount, entryTitle } from './list.js';
import { findCollection, isActiveHere, keyOf, state } from './state.js';

const esc = StringUtils.escapeHtml;
const SNIPPET_LENGTH = 260;
const TAGS_SHOWN = 5;

export const search = {
    query: '',
    mode: 'semantic', // 'semantic' (by meaning) or 'exact'
    scope: 'enabled',
    topK: 10,
    strictness: '', // Empty: what suits the embedding model
    group: 'relevance', // or 'collection'
    /** Collection key -> { hashes, metadata, collection, mode } */
    results: {},
    failed: [],
    searched: 0, // Collections looked in
    done: 0,
    running: false,
    error: null,
    activeTags: [],
    /** Entries shown in full, as 'key hash'. */
    expanded: new Set(),
};

let runs = 0;

/** Forgets the search, and drops what a running one still finds. */
export function clearSearch() {
    runs++;
    Object.assign(search, { query: '', results: {}, failed: [], searched: 0, running: false, error: null, activeTags: [] });
}

/** @param {() => void} draw Called when it starts, moves on and ends */
export async function runSearch(draw) {
    const run = ++runs;
    const collections = collectionsInScope(state.collections, search.scope, isActiveHere);
    Object.assign(search, {
        results: {}, failed: [], searched: collections.length, done: 0, error: null, activeTags: [], expanded: new Set(), running: collections.length > 0,
    });
    draw();
    if (!search.running) return;
    try {
        const { results, failed } = await searchEntries({
            mode: search.mode,
            query: search.query,
            collections,
            topK: search.topK,
            floor: search.mode === 'semantic' ? resolveSearchFloor(search.strictness, state.settings) : 0,
            settings: state.settings,
            listEntries: async collection => (await readEntries(collection)).entries,
            onProgress: done => {
                if (run !== runs) return;
                search.done = done;
                const progress = document.getElementById('VectFox_search_progress');
                if (progress) progress.textContent = `${done} of ${collections.length}`;
            },
        });
        if (run !== runs) return; // A newer search, or none any more.
        Object.assign(search, { results, failed });
    } catch (error) {
        if (run !== runs) return;
        log.error('VectFox: Search failed', error);
        search.error = error;
    }
    search.running = false;
    draw();
}

/** Every result, best first, without those that the chosen tags leave out. */
function listResults() {
    return Object.entries(search.results).flatMap(([key, { hashes, metadata, collection, mode }]) =>
        hashes.map((hash, i) => ({
            key, hash, mode, metadata: metadata[i] || {}, rank: i, name: collection.name || collection.id,
            score: mode === 'exact' ? metadata[i]?.matchScore ?? 0 : metadata[i]?.vectorScore || metadata[i]?.score || 1 / (i + 2),
        })))
        .filter(({ metadata }) => matchesKeywordFilters(metadata, search.activeTags))
        .sort((a, b) => b.score - a.score || a.rank - b.rank);
}

/** @returns {{ found: number, collections: number }} */
export function countResults() {
    const results = listResults();
    return { found: results.length, collections: new Set(results.map(({ key }) => key)).size };
}

const button = (action, label, main = false) => `<button type="button" class="vf-btn${main ? ' vf-btn-main' : ''}" data-action="${action}">${label}</button>`;

export function resultsHeader() {
    const { found } = countResults();
    return `
        <h2>${search.running ? 'Searching' : found ? `${entryCount(found)} found` : 'Nothing found'}</h2>
        <p>For “${esc(search.query)}”, by ${search.mode === 'exact' ? 'exact words' : 'meaning'}.</p>
        <div class="vf-buttons">
            ${button('back', 'All collections')}
            <select class="vf-field" id="VectFox_search_group" aria-label="Order of the results">
                <option value="relevance">Best match first</option>
                <option value="collection"${search.group === 'collection' ? ' selected' : ''}>By collection</option>
            </select>
        </div>`;
}

function resultMarkup({ key, hash, mode, metadata, name }, rank, showCollection) {
    const terms = search.query.toLowerCase().split(/\s+/).filter(Boolean);
    const expanded = search.expanded.has(`${key} ${hash}`);
    const { snippetHtml, fullHtml, needsExpand } = buildHighlightedSnippet(metadata.text || `[Entry ${hash}]`, terms, SNIPPET_LENGTH);
    const title = entryTitle(metadata);
    const match = formatMatchScore(metadata, rank, mode);
    const tags = (metadata.keywords || []).map(keyword => (typeof keyword === 'object' ? keyword?.text : keyword)).filter(Boolean);
    const at = `data-key="${esc(key)}" data-hash="${esc(hash)}"`;
    return `
        <li style="--i:${rank}" ${at}>
            <button type="button" class="vf-entry" data-action="open-result" ${at} title="Open this entry to read or edit it">
                <b>${title ? highlightEscapedText(title, terms) : 'Untitled entry'}</b>
                <span>${expanded ? fullHtml : snippetHtml}</span>
            </button>
            <p class="vf-note" title="${esc(match.title)}">${match.strength === null ? '' : `<span class="vf-meter"><i style="width:${match.strength}%"></i></span>`}${esc(match.label)}${showCollection ? `, ${esc(name)}` : ''}</p>
            ${tags.length ? `<p class="vf-note">Tags: ${esc(tags.slice(0, TAGS_SHOWN).join(', '))}${tags.length > TAGS_SHOWN ? ` and ${tags.length - TAGS_SHOWN} more` : ''}</p>` : ''}
            <div class="vf-links">
                ${needsExpand ? `<button type="button" class="vf-link" data-action="expand" ${at}>${expanded ? 'Show less' : 'Show all of it'}</button>` : ''}
                <button type="button" class="vf-link" data-action="open-result" ${at}>Edit</button>
                <button type="button" class="vf-link" data-action="delete-result" ${at}>Delete</button>
            </div>
        </li>`;
}

function nothingFound() {
    if (search.searched === 0) {
        return ['There is no collection to look in', 'Choose another place to search in, under Options.', button('search-all', 'Search all collections', true)];
    }
    if (search.activeTags.length) return ['No result has these tags', '', button('clear-tags', 'Clear the tags', true)];
    const exact = search.mode === 'exact';
    if (exact && !state.pluginAvailable) {
        return ['Exact words need the server plugin', 'Without it, VectFox can only search by meaning.', button('by-meaning', 'Search by meaning', true) + button('setup-plugin', 'Set up the plugin')];
    }
    return [
        'No entry matches',
        exact ? 'If you only remember roughly what it said, search by meaning.' : 'Try simpler words, or a lower strictness under Options.',
        (exact ? button('by-meaning', 'Search by meaning', true) : button('by-words', 'Search for exact words', true))
        + (search.scope === 'all' ? '' : button('search-all', 'Include paused collections')),
    ];
}

export function resultsMarkup() {
    if (search.running) return `<p class="vf-wait">Looking in your collections: <span id="VectFox_search_progress">${search.done} of ${search.searched}</span></p>`;
    if (search.error) {
        return `<div class="vf-nothing"><h3>The search failed</h3><p>${esc(search.error.message || String(search.error))}</p><div class="vf-buttons">${button('search', 'Try again', true)}</div></div>`;
    }
    const results = listResults();
    const tags = extractResultTags(search.results, 15);
    const tagBar = tags.length ? `
        <div class="vf-tags" role="group" aria-label="Only show results with these tags">
            ${tags.map(({ text, count }) => `<button type="button" data-action="tag" data-tag="${esc(text)}" aria-pressed="${search.activeTags.includes(text)}">${esc(text)} <small>${count}</small></button>`).join('')}
        </div>` : '';
    const failed = search.failed.length && !(search.mode === 'exact' && !state.pluginAvailable)
        ? `<p class="vf-pad vf-warning">Couldn't search ${count(search.failed.length, 'collection')}: ${esc(search.failed.map(({ name, id }) => name || id).join(', '))}.</p>` : '';

    if (results.length === 0) {
        const [title, text, buttons] = nothingFound();
        return `${tagBar}${failed}<div class="vf-nothing"><h3>${title}</h3>${text ? `<p>${text}</p>` : ''}<div class="vf-buttons">${buttons}</div></div>`;
    }
    if (search.group !== 'collection') return `${tagBar}${failed}<ul>${results.map((result, i) => resultMarkup(result, i, true)).join('')}</ul>`;
    return tagBar + failed + [...new Set(results.map(({ key }) => key))].map(key => {
        const own = results.filter(result => result.key === key);
        return `<h3 class="vf-group">${esc(own[0].name)} <span class="vf-note">${entryCount(own.length)}</span></h3><ul>${own.map((result, i) => resultMarkup(result, i, false)).join('')}</ul>`;
    }).join('');
}

/** The choices of "Search in", with every collection by name. */
export function scopeOptions() {
    if (search.scope.startsWith('collection:') && !findCollection(search.scope.slice('collection:'.length))) search.scope = 'enabled'; // It was deleted.
    return [
        ['enabled', 'All collections that aren\'t paused'], ['all', 'All, paused ones too'], ['active_chat', 'Used in this chat'],
        ['wikis_docs', 'Documents and wikis'], ['lorebooks', 'Lorebooks'], ['chats', 'Chats'],
        ...state.collections.map(collection => [`collection:${keyOf(collection)}`, `Only ${collection.name || collection.id}`]),
    ].map(([value, label]) => `<option value="${esc(value)}"${value === search.scope ? ' selected' : ''}>${esc(label)}</option>`).join('');
}

/** Asks, then deletes one found entry. @returns {Promise<boolean>} Whether it is gone */
export async function deleteResult(key, hash) {
    const collection = findCollection(key);
    if (!collection || !await confirmDialog(
        `Delete this entry from "${collection.name || collection.id}"?\n\nThis cannot be undone.`,
        { okButton: 'Delete entry', cancelButton: 'Cancel' },
    )) return false;
    // As stored: a hash read from the page is always text.
    const stored = search.results[key]?.hashes.find(h => String(h) === hash) ?? hash;
    try {
        await deleteVectorItems(collection.id, [stored], { ...state.settings, vector_backend: collection.backend || state.settings.vector_backend });
    } catch (error) {
        log.error('VectFox: Failed to delete the entry', error);
        toastr.error(`Couldn't delete it: ${error.message || error}`, 'VectFox');
        return false;
    }
    applyDeletion(search.results, { collectionId: collection.id, hash });
    collection.chunkCount = Math.max(0, (collection.chunkCount || 0) - 1);
    toastr.success('Entry deleted', 'VectFox');
    return true;
}
