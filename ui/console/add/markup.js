/** What the Add content tab looks like. What it does is in ui/content-vectorizer.js, which finds the controls by ID. */
import { CHARACTER_FIELDS, getAllContentTypes, hasFeature } from '../../../core/content-types.js';
import StringUtils from '../../../utils/string-utils.js';

const esc = text => StringUtils.escapeHtml(String(text ?? ''));

const CLEANING_PRESETS = [
    ['none', 'None', 'Nothing is removed.'],
    ['html_formatting', 'Strip HTML formatting', 'Removes font, colour, bold and italic tags.'],
    ['metadata_blocks', 'Strip metadata blocks', 'Removes hidden divs and details sections.'],
    ['ai_reasoning', 'Strip AI reasoning tags', 'Removes thinking and tucao tags.'],
    ['comprehensive', 'Comprehensive clean', 'Removes formatting, metadata and reasoning.'],
    ['nuclear', 'Strip all HTML', 'Keeps plain text only.'],
    ['mvu_game_maker', 'MVU Game Maker', 'Removes MVU engine tags (UpdateVariable, combat_calculation, StoryAnalysis, combat_log) and formatting.'],
    ['custom', 'Custom', 'Your own choice of patterns.'],
];
export const cleaningHint = id => CLEANING_PRESETS.find(([preset]) => preset === id)?.[2] ?? '';

const KEYWORD_LEVELS = [
    ['off', 'Off: only your own'],
    ['minimal', 'Minimal: from the start, up to 5'],
    ['balanced', 'Balanced: from the first part, up to 12'],
    ['aggressive', 'Aggressive: from the whole text, up to 15'],
];

const button = (id, label, attributes = '') => `<button type="button" class="vf-btn" id="${id}" ${attributes}>${label}</button>`;
const options = (list, chosen) => list.map(([value, name]) => `<option value="${value}"${value === chosen ? ' selected' : ''}>${name}</option>`).join('');

/** A setting: name and explanation, and its control. See .vf-option in styles/console/components.css. */
const row = ({ id = '', name, note = '', noteId = '', type = '', control, forId = '' }) => `
    <div class="vf-option"${id ? ` id="${id}"` : ''} data-type="${type}">
        <div>${forId ? `<label for="${forId}">${name}</label>` : `<b>${name}</b>`}
            <span class="vf-note"${noteId ? ` id="${noteId}"` : ''}>${note}</span></div>
        <div class="vf-control">${control}</div>
    </div>`;
const slider = ({ id, control, value, min, max, step = 1, ...rest }) => row({
    id, forId: control, type: 'range', ...rest,
    control: `<input type="range" id="${control}" min="${min}" max="${max}" step="${step}" value="${value}"><output id="${rest.out}" for="${control}">${value}</output>`,
});

const STATUS = id => `<p class="vf-note" id="${id}" role="status"></p>`;
/** What was loaded, with its numbers. */
const loaded = (id, titleId, stats, rest = '') => `
    <div class="vf-loaded" id="${id}" style="display:none">
        <b id="${titleId}"></b>
        <span class="vf-note">${stats}</span>
        ${rest}
    </div>`;

/** Numbers about a source. @param {[string|number, string][]} stats value and name */
export const statsMarkup = stats => `<dl class="vf-stats">${stats.map(([value, name]) => `<div><dt>${name}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`;

export const addMarkup = () => `
    <nav class="vf-groups" aria-label="What to add">
        ${getAllContentTypes().map(({ id, name }) => `<button type="button" data-type="${id}">${name}</button>`).join('')}
    </nav>
    <div class="vf-pages" tabindex="-1">
        <section class="vf-panel" id="vectfox_cv_source_section">
            <h2 id="vectfox_cv_title"></h2>
            <p id="vectfox_cv_type_hint"></p>
            <div id="vectfox_cv_source_content"></div>
            ${row({
                id: 'vectfox_cv_startfrom_section', forId: 'vectfox_cv_startfrom', name: 'Start from message', note: '1 is the whole chat.',
                control: '<input type="number" class="vf-field" id="vectfox_cv_startfrom" min="1" step="1" value="1">',
            })}
        </section>
        <section class="vf-panel" id="vectfox_cv_reformat_section">
            <h3>Rewrite with AI first (Auto-Reformat)</h3>
            <div id="vectfox_cv_reformat_content"></div>
        </section>
        <section class="vf-panel" id="vectfox_cv_chunking_section">
            <h3 id="vectfox_cv_chunking_title"></h3>
            <p class="vf-note" id="vectfox_cv_reformat_note" hidden>Auto-Reformat decides this: its entries are stored as you reviewed them.</p>
            ${row({ id: 'vectfox_cv_strategy_select_wrapper', forId: 'vectfox_cv_strategy', name: 'Split', noteId: 'vectfox_cv_strategy_desc', control: '<select class="vf-field" id="vectfox_cv_strategy"></select>' })}
            <div id="vectfox_cv_size_controls">
                ${slider({ id: 'vectfox_cv_chunk_size_row', control: 'vectfox_cv_chunk_size', out: 'vectfox_cv_chunk_size_val', name: 'Entry size', note: 'In characters. Small is precise, large keeps more context.', min: 100, max: 1000, step: 50, value: 400 })}
                ${slider({ id: 'vectfox_cv_batch_size_row', control: 'vectfox_cv_batch_size', out: 'vectfox_cv_batch_size_val', name: 'Messages per entry', min: 1, max: 20, value: 4 })}
            </div>
            ${slider({ id: 'vectfox_cv_window_size_row', control: 'vectfox_cv_window_size', out: 'vectfox_cv_window_size_val', name: 'Messages read at once', note: 'The AI looks for events in this many messages at a time.', min: 2, max: 20, value: 4 })}
            ${slider({ id: 'vectfox_cv_window_overlap_row', control: 'vectfox_cv_window_overlap', out: 'vectfox_cv_window_overlap_val', name: 'Messages read twice', note: 'Each step starts with this many messages of the one before.', min: 0, max: 5, value: 0 })}
            ${slider({ id: 'vectfox_cv_parallel_row', control: 'vectfox_cv_parallel_windows', out: 'vectfox_cv_parallel_val', name: 'Requests at the same time', note: 'More is faster, but your provider may refuse too many.', min: 1, max: 8, value: 3 })}
        </section>
        <section class="vf-panel">
            <h3>Options</h3>
            <div id="vectfox_cv_options_content"></div>
        </section>
        <section class="vf-panel" id="vectfox_cv_preview_section" hidden>
            <h3>Preview</h3>
            <div id="vectfox_cv_preview_content" role="status"></div>
        </section>
    </div>
    <footer>
        ${button('vectfox_cv_preview_btn', 'Preview')}
        ${button('vectfox_cv_continue', 'Continue', 'title="Chats: only messages that were not read yet. Others: finish a run that was stopped."')}
        ${button('vectfox_cv_stop', 'Stop', 'hidden')}
        <button type="button" class="vf-btn vf-btn-main" id="vectfox_cv_vectorize">Vectorize</button>
    </footer>`;

// --- Where the content comes from ---

/** Two ways to give the content, as radio buttons; panels() holds what belongs to each. */
const ways = (list, chosen) => `
    <div class="vf-segment" role="radiogroup" aria-label="Where it comes from">
        ${list.map(([value, name, disabled]) => `<label${disabled ? ' class="vf-off"' : ''}><input type="radio" name="vectfox_cv_way" value="${value}"${value === chosen ? ' checked' : ''}${disabled ? ' disabled' : ''}>${name}</label>`).join('')}
    </div>`;
const panel = (way, chosen, content) => `<div data-way="${way}"${way === chosen ? '' : ' hidden'}>${content}</div>`;

/** @param {string} prefix '', 'doc_' or 'chat_': part of the IDs */
const upload = (prefix, formats, extra = '') => `
    <div class="vf-drop" id="vectfox_cv_${prefix}upload_zone">
        <input type="file" id="vectfox_cv_${prefix}file_input" accept="${formats.join(',')}" aria-label="Choose a file">
        <b>Drop a file here, or click to choose one</b>
        <span class="vf-note">${formats.join(', ')}</span>
    </div>
    <div class="vf-loaded" id="vectfox_cv_${prefix}upload_info" style="display:none">
        <b id="vectfox_cv_${prefix}upload_filename"></b>
        ${button(`vectfox_cv_${prefix}upload_clear`, 'Remove')}
    </div>
    ${extra}`;

const fetchRow = ({ id, label, placeholder, buttonId, buttonLabel }) => `
    <label for="${id}">${label}</label>
    <div class="vf-fetch">
        <input type="text" class="vf-field" id="${id}" placeholder="${esc(placeholder)}" autocomplete="off">
        ${button(buttonId, buttonLabel)}
    </div>`;

const SOURCES = {
    chat({ sourceOptions }, { chat }) {
        const chosen = chat ? 'current' : 'upload';
        return `
            ${ways([['current', chat ? 'This chat' : 'No chat is open', !chat], ['upload', 'A file']], chosen)}
            ${panel('current', chosen, chat ? `${statsMarkup([[chat.messages, 'Messages'], [chat.character, 'Character']])}<p class="vf-note">ID: <code>${esc(chat.id)}</code></p>` : '')}
            ${panel('upload', chosen, upload('chat_', sourceOptions.uploadFormats, `
                <div id="vectfox_cv_chat_upload_stats" style="display:none"></div>
                <p class="vf-note">.jsonl and .json: a chat exported from SillyTavern. .txt: lines such as "Name: message".</p>`))}`;
    },
    select: ({ sourceOptions }) => `
        ${ways([['existing', 'From SillyTavern'], ['upload', 'A file']], 'existing')}
        ${panel('existing', 'existing', `
            <label for="vectfox_cv_source_select">${sourceOptions.selectLabel}</label>
            <select class="vf-field" id="vectfox_cv_source_select"></select>
            <div id="vectfox_cv_source_stats" style="display:none"></div>`)}
        ${panel('upload', 'existing', upload('', sourceOptions.uploadFormats))}`,
    input: ({ sourceOptions }) => `
        ${ways(sourceOptions.methods.map(({ id, name }) => [id, name]), 'paste')}
        ${panel('paste', 'paste', '<textarea class="vf-field" id="vectfox_cv_paste_text" rows="8" placeholder="Paste or type your text" aria-label="Text"></textarea>')}
        ${panel('upload', 'paste', upload('doc_', sourceOptions.methods.find(({ id }) => id === 'upload').formats))}
        <label for="vectfox_cv_doc_name">Name of the collection</label>
        <input type="text" class="vf-field" id="vectfox_cv_doc_name" placeholder="My document">`,
    url: ({ sourceOptions }) => `
        ${fetchRow({ id: 'vectfox_cv_url_input', label: 'Address', placeholder: sourceOptions.placeholder, buttonId: 'vectfox_cv_fetch_url', buttonLabel: 'Fetch' })}
        ${STATUS('vectfox_cv_url_status')}
        ${loaded('vectfox_cv_url_preview', 'vectfox_cv_url_title', '<span id="vectfox_cv_url_chars"></span> characters')}`,
    wiki: ({ sourceOptions }) => `
        ${fetchRow({ id: 'vectfox_cv_wiki_url', label: 'Wiki address', placeholder: sourceOptions.urlPlaceholder, buttonId: 'vectfox_cv_wiki_open_picker', buttonLabel: 'Choose pages' })}
        <p class="vf-note">Any page of a Fandom or MediaWiki wiki, or e621.</p>
        <div class="vf-buttons" id="vectfox_cv_wiki_recent" style="display:none"></div>
        <div class="vf-note" id="vectfox_cv_wiki_status" role="status"></div>
        ${loaded('vectfox_cv_wiki_preview', 'vectfox_cv_wiki_title', '<span id="vectfox_cv_wiki_chars"></span> characters <span id="vectfox_cv_wiki_sources_count"></span>', `
            <p class="vf-note vf-warning" id="vectfox_cv_wiki_legacy_note" style="display:none"></p>
            <div class="vf-buttons">
                ${button('vectfox_cv_wiki_edit_selection', 'Change pages')}
                ${button('vectfox_cv_wiki_refresh_selection', 'Download again')}
                ${button('vectfox_cv_wiki_clear_selection', 'Remove all')}
            </div>
            <details id="vectfox_cv_wiki_pages_details"><summary>Page titles</summary><ul id="vectfox_cv_wiki_page_list"></ul></details>`)}`,
    youtube: ({ sourceOptions }) => `
        ${fetchRow({ id: 'vectfox_cv_youtube_url', label: 'YouTube address or video ID', placeholder: sourceOptions.placeholder, buttonId: 'vectfox_cv_fetch_youtube', buttonLabel: 'Fetch' })}
        ${row({ forId: 'vectfox_cv_youtube_lang', name: 'Language', note: 'A code such as en, es or ja. Empty: automatic.', control: '<input type="text" class="vf-field" id="vectfox_cv_youtube_lang" maxlength="5">' })}
        ${STATUS('vectfox_cv_youtube_status')}
        ${loaded('vectfox_cv_youtube_preview', 'vectfox_cv_youtube_title', '<span id="vectfox_cv_youtube_chars"></span> characters, <span id="vectfox_cv_youtube_duration"></span> minutes')}`,
};

/** @param {object} type @param {{ chat: { messages: number, character: string, id: string }|null }} context */
export const sourceMarkup = (type, context) => SOURCES[type.sourceType](type, context);

// --- Auto-Reformat ---

export const reformatAcceptedMarkup = selectionChanged => `
    ${selectionChanged ? '<p class="vf-warning">You chose other pages since. The entries you accepted no longer match them: run it again, or don\'t use it.</p>' : ''}
    <p>You accepted the rewritten entries. They will be stored as they are.</p>
    <div class="vf-buttons">${button('vectfox_cv_reformat_rerun', 'Run it again')}${button('vectfox_cv_reformat_discard', 'Don\'t use it')}</div>`;

export const reformatMarkup = ({ dedup, autoAccept }) => `
    <p class="vf-note">Optional. The AI turns the text into tidy entries, one per person, place or topic. You review them before they are stored.</p>
    ${row({ forId: 'vectfox_cv_reformat_dedup_enabled', name: 'Merge duplicates', note: 'The AI compares entries that are alike and joins them.', type: 'switch', control: `<input type="checkbox" role="switch" class="vf-switch" id="vectfox_cv_reformat_dedup_enabled"${dedup ? ' checked' : ''}>` })}
    ${row({ id: 'vectfox_cv_reformat_dedup_scope_wrap', name: 'Also compare with', note: 'Collections you already have. New facts go into their entries, after your review.', type: 'area', control: '<div class="vf-checks" id="vectfox_cv_reformat_dedup_collections">Loading…</div>' })}
    ${row({ forId: 'vectfox_cv_reformat_auto_accept', name: 'Skip the review when all is well', note: 'Only without warnings, conflicts or changes to stored entries.', type: 'switch', control: `<input type="checkbox" role="switch" class="vf-switch" id="vectfox_cv_reformat_auto_accept"${autoAccept ? ' checked' : ''}>` })}
    <div class="vf-buttons">${button('vectfox_cv_reformat_run', 'Run Auto-Reformat')}</div>`;

/** @param {{ key: string, name: string, type: string, chosen: boolean }[]} collections */
export const dedupCollectionsMarkup = collections => collections.length === 0
    ? '<span class="vf-note">You have none yet.</span>'
    : collections.map(({ key, name, type, chosen }) => `<label><input type="checkbox" value="${esc(key)}"${chosen ? ' checked' : ''}><span>${esc(name)} <span class="vf-note">${esc(type)}</span></span></label>`).join('');

export const reformatRunningMarkup = `
    <p id="vectfox_cv_reformat_status" role="status">Preparing…</p>
    <div class="vf-buttons">${button('vectfox_cv_reformat_stop', 'Stop and keep what is done')}</div>`;

// --- Options ---

/**
 * @param {object} type
 * @param {object} settings The choices made for this content
 * @param {{ cleaning: string, character: string|null, chat: string|null }} context
 */
export function optionsMarkup(type, settings, { cleaning, character, chat }) {
    const has = feature => hasFeature(type.id, feature);
    const scope = settings.scope ?? 'character';
    const choice = (value, name) => `<label${name ? '' : ' class="vf-off"'}><input type="radio" name="vectfox_cv_scope" value="${value}"${scope === value ? ' checked' : ''}${name ? '' : ' disabled'}>${value === 'character' ? 'This character' : 'This chat'}</label>`;
    return [
        has('scopeControl') && row({
            name: 'Use it with', note: [character && `Character: ${esc(character)}.`, chat && `Chat: ${esc(chat)}.`].filter(Boolean).join(' ') || 'Open a chat first to choose one.',
            control: `<div class="vf-segment" role="radiogroup" aria-label="Use it with">${choice('character', character)}${choice('chat', chat)}</div>`,
        }),
        has('fieldSelection') && row({
            name: 'Parts of the card', type: 'area',
            control: `<div class="vf-checks">${CHARACTER_FIELDS.map(({ id, name }) => `<label><input type="checkbox" name="vectfox_cv_field" value="${id}"${settings.fields?.[id] ? ' checked' : ''}><span>${name}</span></label>`).join('')}</div>`,
        }),
        row({
            forId: 'vectfox_cv_cleaning_preset', name: 'Clean the text', noteId: 'vectfox_cv_cleaning_hint', note: cleaningHint(cleaning),
            control: `<select class="vf-field" id="vectfox_cv_cleaning_preset">${options(CLEANING_PRESETS, cleaning)}</select>${button('vectfox_cv_manage_cleaning', 'Edit patterns')}`,
        }),
        has('keywordExtraction') && row({
            forId: 'vectfox_cv_keyword_level', name: 'Find keywords', note: type.id === 'lorebook' ? 'The trigger keys of each entry are always included.' : 'Words that are used more often weigh more.',
            control: `<select class="vf-field" id="vectfox_cv_keyword_level">${options(KEYWORD_LEVELS, settings.keywordLevel || 'balanced')}</select>`,
        }),
        has('keywordExtraction') && row({
            forId: 'vectfox_cv_keyword_weight', name: 'Keyword weight', note: 'How much a found keyword counts, from 0.01 to 3.',
            control: `<input type="number" class="vf-field" id="vectfox_cv_keyword_weight" min="0.01" max="3" step="0.01" value="${settings.keywordBaseWeight || 1.5}">`,
        }),
        has('respectDisabled') && row({
            forId: 'vectfox_cv_include_disabled', name: 'Include disabled entries', note: 'Also entries that are switched off in the lorebook.', type: 'switch',
            control: `<input type="checkbox" role="switch" class="vf-switch" id="vectfox_cv_include_disabled"${settings.includeDisabled ? ' checked' : ''}>`,
        }),
    ].filter(Boolean).join('');
}

// --- Preview ---

const PREVIEW_ENTRIES = 10;
const PREVIEW_LENGTH = 200;

/** @param {{ text: string, title?: string }[]} entries @param {number} [totalLength] */
export function previewMarkup(entries, totalLength = entries.reduce((sum, { text }) => sum + text.length, 0)) {
    const more = entries.length - PREVIEW_ENTRIES;
    return `
        ${statsMarkup([[entries.length.toLocaleString(), entries.length === 1 ? 'Entry' : 'Entries'], [Math.round(totalLength / entries.length).toLocaleString(), 'Characters each']])}
        <ol class="vf-preview">${entries.slice(0, PREVIEW_ENTRIES).map(({ text, title }) => `
            <li>${title ? `<b>${esc(title)}</b> ` : ''}${esc(text.slice(0, PREVIEW_LENGTH))}${text.length > PREVIEW_LENGTH ? '…' : ''} <span class="vf-note">${text.length.toLocaleString()} characters</span></li>`).join('')}
        </ol>
        ${more > 0 ? `<p class="vf-note">And ${more.toLocaleString()} more.</p>` : ''}`;
}

export const messageMarkup = (text, isError = false) => `<p class="${isError ? 'vf-warning' : 'vf-note'}">${esc(text)}</p>`;
