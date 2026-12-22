/** What the entry editor looks like. What it does is in ui/chunk-visualizer.js, which finds the controls by ID. */
import { button, esc, options, row, slider, switchRow } from './form.js';

const SORTS = [
    ['index', 'In order'], ['index-r', 'In reverse order'], ['length-desc', 'Longest first'], ['length-asc', 'Shortest first'],
    ['keywords', 'Most keywords first'], ['modified', 'Most changed by you first'],
];
const FILTERS = [['all', 'All entries'], ['enabled', 'Only those that are on'], ['disabled', 'Only those that are off'], ['keywords', 'With keywords'], ['conditions', 'With rules']];
const EVENT_FILTERS = [
    ['all', 'All events'], ['imp:7', 'Importance 7 or more'], ['imp:4', 'Importance 4 or more'],
    ...['Decision', 'Conflict', 'Revelation', 'Dialogue', 'Action', 'Relationship', 'World'].map(name => [`type:${name.toUpperCase()}`, name]),
];
const POSITIONS = [['', 'As in the settings'], ['2', 'Before the main prompt'], ['0', 'After the main prompt'], ['1', 'Inside the chat']];

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const length = text => plural(text.length, 'character');

/** The list on the left, and an empty place for the chosen entry. */
export const editorMarkup = ({ isEventBase, sortBy, filterBy, fetchLimit, stored }) => `
    <div class="vf-split" data-show="list">
        <div class="vf-side">
            <div class="vf-side-tools">
                <input type="search" class="vf-field" id="VectFox_chunk_search" placeholder="Find in text, names and keywords" aria-label="Find entries">
                <select class="vf-field" id="VectFox_chunk_filter" aria-label="Show">${options(isEventBase ? EVENT_FILTERS : FILTERS, filterBy)}</select>
                <select class="vf-field" id="VectFox_chunk_sort" aria-label="Order">${options(SORTS, sortBy)}</select>
            </div>
            <div class="vf-picks" id="VectFox_chunk_list"></div>
            <div class="vf-side-foot">
                <p class="vf-note" id="VectFox_list_status" role="status"></p>
                <button type="button" class="vf-btn" id="VectFox_bulk_mode" aria-pressed="false">Select several</button>
                <div class="vf-buttons" id="VectFox_bulk_buttons" hidden>
                    ${isEventBase ? '' : `${button('VectFox_bulk_enable', 'Turn on')}${button('VectFox_bulk_disable', 'Turn off')}`}
                    ${button('VectFox_bulk_delete', 'Delete')}
                </div>
                <details>
                    <summary>Storage</summary>
                    <p class="vf-note" id="VectFox_db_chunk_total">${stored == null ? 'It is not known how many entries are stored.' : `${plural(stored, 'entry', 'entries')} stored.`}</p>
                    ${row({ forId: 'VectFox_fetch_limit', name: 'Load at most', note: '0 loads all of them.', control: `<input type="number" class="vf-field" id="VectFox_fetch_limit" min="0" max="99999" step="100" value="${fetchLimit}">` })}
                    ${button('VectFox_reload_chunks', 'Load them again')}
                    <dl class="vf-facts" id="VectFox_collection_meta_footer" hidden></dl>
                </details>
            </div>
        </div>
        <div class="vf-detail" id="VectFox_detail_panel" tabindex="-1"></div>
    </div>`;

export const editorFooter = `
    <p id="VectFox_unsaved" role="status"></p>
    ${button('VectFox_visualizer_discard', 'Undo all changes', 'hidden')}
    <button type="button" class="vf-btn vf-btn-main" id="VectFox_visualizer_save" disabled>Save</button>`;

/** @param {{ isSelected: boolean, isMarked: boolean|null, isEdited: boolean, isLorebook: boolean }} state isMarked is null unless several can be selected */
export function pickMarkup({ uniqueId, data, metadata, index }, { isSelected, isMarked, isEdited, isLorebook }) {
    const parts = metadata?.totalChunks > 1 ? `part ${(metadata.chunkIndex ?? 0) + 1} of ${metadata.totalChunks}` : '';
    const rules = data.conditions.enabled ? data.conditions.rules.length : 0;
    const facts = [
        isEdited && 'Not saved yet', !data.enabled && 'Off',
        !isLorebook && metadata?.messageId != null && `message ${metadata.messageId}`,
        parts, length(data.text), data.keywords.length > 0 && plural(data.keywords.length, 'keyword'), rules > 0 && plural(rules, 'rule'),
    ].filter(Boolean).join(', ');
    return `
        <div class="vf-pick${data.enabled ? '' : ' vf-dimmed'}" data-uid="${esc(uniqueId)}">
            ${isMarked === null ? '' : `<input type="checkbox" class="vf-bulk" aria-label="Select this entry"${isMarked ? ' checked' : ''}>`}
            <button type="button"${isSelected ? ' aria-current="true"' : ''}>
                <b>${esc(data.name || data.text.replace(/\s+/g, ' ').trim().slice(0, 90) || `Entry ${index}`)}</b>
                <span class="vf-note">${facts[0].toUpperCase()}${esc(facts.slice(1))}</span>
            </button>
        </div>`;
}

export const textStats = text => {
    const words = text.split(/\s+/).filter(Boolean).length;
    return `${plural(words, 'word')}, about ${plural(Math.round(words * 1.3), 'token')}`;
};

const chips = (items, label) => `<div class="vf-chips">${items.map((text, i) => `<span>${esc(text)}<button type="button" data-remove="${label}" data-index="${i}" aria-label="Remove ${esc(text)}">×</button></span>`).join('')}</div>`;
const adder = (id, buttonId, placeholder, buttonLabel = 'Add') => `
    <div class="vf-fetch"><input type="text" class="vf-field" id="${id}" placeholder="${placeholder}" aria-label="${placeholder}">${button(buttonId, buttonLabel)}</div>`;

const keywordText = ({ text, weight }) => `${text}:${weight}x`;

function eventMarkup({ eventType, importance, concepts, eventItems, openThreads }) {
    const facts = [
        ['Kind', eventType], ['Importance', importance != null && `${importance} of 10`],
        ['Concepts', concepts.join(', ')], ['Items', eventItems.join(', ')], ['Open threads', openThreads.join('\n')],
    ].filter(([, value]) => value);
    return facts.length === 0 ? '' : `
        <h3>What the AI noted</h3>
        <dl class="vf-facts">${facts.map(([name, value]) => `<dt>${name}</dt><dd>${esc(value)}</dd>`).join('')}</dl>`;
}

function keywordMarkup(keywords, asText) {
    return `
        <h3>Keywords</h3>
        <p class="vf-note">A message with one of them brings this entry up sooner. 1x does nothing, 2x is strong.</p>
        ${asText ? `
            <textarea class="vf-field" id="VectFox_keywords_plaintext" rows="3" aria-label="Keywords">${esc(keywords.map(keywordText).join(', '))}</textarea>
            <p class="vf-note">With commas between them, such as: gate:2x, harbour. Without a number: 1.5x.</p>`
        : `${chips(keywords.map(({ text, weight }) => `${text} ${weight}x`), 'keyword')}${adder('VectFox_keyword_input', 'VectFox_add_keyword', 'New keyword, such as gate:2x')}`}
        ${button('VectFox_keyword_mode', asText ? 'Show as list' : 'Edit as text')}`;
}

const linkMarkup = (links, targets, nameOf) => `
    <h3>Linked entries</h3>
    <p class="vf-note">What happens to other entries when this one is used.</p>
    <ul class="vf-rows">${links.map(({ targetHash, mode }, i) => `
        <li><span>${mode === 'force' ? 'Also use' : 'Prefer'}: ${esc(nameOf(targetHash))}</span><button type="button" class="vf-btn" data-remove="link" data-index="${i}">Remove</button></li>`).join('')}</ul>
    <div class="vf-fetch">
        <select class="vf-field" id="VectFox_link_mode" aria-label="What to do">${options([['force', 'Also use'], ['soft', 'Prefer']])}</select>
        <select class="vf-field" id="VectFox_link_target" aria-label="Entry">${options([['', 'Choose an entry'], ...targets])}</select>
        ${button('VectFox_add_link', 'Add')}
    </div>`;

/**
 * One entry.
 * @param {object} entry
 * @param {{ showEnabledToggle, showKeywords, showConditions, showChunkLinks, showSummaries, showPositionControls, isLorebook }} parts What this kind of collection uses
 * @param {{ keywordsAsText: boolean, targets: [string, string][], nameOf: (hash: string) => string }} context
 */
export function detailMarkup({ data, hash, index, metadata }, parts, { keywordsAsText, targets, nameOf }) {
    const origin = parts.isLorebook ? `Lorebook entry ${metadata?.entryUid ?? index}` : `Entry ${index}`;
    return `
        <button type="button" class="vf-btn vf-back" id="VectFox_back_to_list">All entries</button>
        <div class="vf-fetch">
            <input type="text" class="vf-field" id="VectFox_chunk_name" placeholder="Name" aria-label="Name" value="${esc(data.name)}">
            ${button('VectFox_delete_chunk', 'Delete')}
        </div>
        <label for="VectFox_chunk_text">Text</label>
        <textarea class="vf-field" id="VectFox_chunk_text" rows="6">${esc(data.text)}</textarea>
        <p class="vf-note"><span id="VectFox_text_stats">${textStats(data.text)}</span>. ${parts.isLorebook ? 'Used for searching. The AI gets the text from the lorebook itself.' : ''}</p>
        ${parts.showEnabledToggle ? switchRow({ control: 'VectFox_detail_enabled', name: 'Use this entry', on: data.enabled }) : ''}
        ${parts.isEventBase ? eventMarkup(data) : ''}
        ${parts.showKeywords ? keywordMarkup(data.keywords, keywordsAsText) : ''}

        <!-- Prompt Context Section: for every kind of collection -->
        <h3>How the AI sees it</h3>
        ${row({
            forId: 'VectFox_chunk_context', name: 'Note before the text', note: '{{user}} and {{char}} work.', type: 'area',
            control: `<textarea class="vf-field" id="VectFox_chunk_context" rows="2" placeholder="A secret {{char}} keeps from {{user}}">${esc(data.context)}</textarea>`,
        })}
        ${row({ forId: 'VectFox_chunk_xmltag', name: 'XML tag', note: 'Put around this entry. Letters, digits, _ and -.', control: `<input type="text" class="vf-field" id="VectFox_chunk_xmltag" placeholder="secret" value="${esc(data.xmlTag)}">` })}
        ${parts.showPositionControls ? `
            ${row({ forId: 'VectFox_chunk_position', name: 'Place in the prompt', control: `<select class="vf-field" id="VectFox_chunk_position">${options(POSITIONS, data.position ?? '')}</select>` })}
            ${slider({ id: 'VectFox_chunk_depth_row', control: 'VectFox_chunk_depth', out: 'VectFox_chunk_depth_value', name: 'Depth', note: 'Messages from the end of the chat.', min: 0, max: 50, value: data.depth ?? 2 })}` : ''}

        ${parts.showConditions ? '<h3>Rules</h3><div id="VectFox_conditions_list"></div>' : ''}
        ${parts.showChunkLinks ? linkMarkup(data.chunkLinks, targets, nameOf) : ''}
        ${parts.showSummaries ? `
            <h3>Other wordings</h3>
            <p class="vf-note">Searching finds this entry by these texts too.</p>
            <ul class="vf-rows">${data.summaries.map((text, i) => `<li><span>${esc(text)}</span><button type="button" class="vf-btn" data-remove="summary" data-index="${i}">Remove</button></li>`).join('')}</ul>
            ${adder('VectFox_summary_input', 'VectFox_add_summary', 'New wording')}` : ''}
        <p class="vf-note">${origin}. ID: <code>${esc(hash)}</code></p>`;
}
