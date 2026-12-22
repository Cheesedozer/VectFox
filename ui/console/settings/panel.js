/**
 * The Settings tab: builds the rows of groups.js once, and then only shows and hides them, so the
 * controls keep the handlers that ui/ui-manager.js gives them at startup.
 */
import { applyMemoryAmount, applyPreset, applyRelevanceStrictness, detectActivePreset, detectMemoryAmount, detectRelevanceStrictness, PRESET_DEFINITIONS } from '../../../core/presets.js';
import { flushSettings, getSettings, setSetting } from '../../../core/settings-store.js';
import StringUtils from '../../../utils/string-utils.js';
import { applyAppearance, getAppearance } from '../appearance.js';
import { getBaseline, isChanged, read } from './baseline.js';
import { GROUPS } from './groups.js';

const VIEWS = { basic: 'Essentials', all: 'Everything', changed: 'Changed' };
const VIEW_KEY = 'vectfox_settings_view';
const esc = StringUtils.escapeHtml;

/** Every row with where it is, its element and the text that "Find any setting" looks in. */
const rows = GROUPS.flatMap(group => group.sections.flatMap(section => section.rows.map(row => ({
    ...row,
    group: group.id,
    text: [row.label, row.hint, row.was, group.name, section.name, ...Object.values(row.options ?? {}), row.key].join(' ').toLowerCase(),
}))));

let root = null;
let defaults = {};
let syncControls = () => {};
let openGroup = GROUPS[0].id;
let view = 'basic';
/** Rows in "Changed" stay until the view changes, or a slider would vanish while it is dragged. */
let listed = new Set();

const attributes = row => ['min', 'max', 'step', 'rows', 'placeholder'].filter(name => name in row).map(name => ` ${name}="${esc(String(row[name]))}"`).join('');

function control(row) {
    const { id } = row;
    const button = ([buttonId, text]) => `<button type="button" class="vf-btn" id="${buttonId}">${text}</button>`;
    switch (row.type) {
        case 'switch': return `<input type="checkbox" role="switch" class="vf-switch" id="${id}">`;
        case 'range': return `<input type="range" id="${id}"${attributes(row)}><output id="${row.out}" for="${id}"></output>`;
        case 'select': return `<select class="vf-field" id="${id}">${(row.order ?? Object.keys(row.options)).map(value => `<option value="${value}">${row.options[value]}</option>`).join('')}</select>`;
        case 'choice': return `<div class="vf-segment" role="radiogroup" aria-label="${row.label}">${Object.entries(row.options).map(([value, text]) => `<label><input type="radio" name="${id}" value="${value}">${text}</label>`).join('')}</div>`;
        case 'area': return `<textarea class="vf-field" id="${id}"${attributes(row)}></textarea>${row.buttons ? `<div class="vf-buttons">${row.buttons.map(button).join('')}</div>` : ''}`;
        case 'action': return button([id, row.button]);
        case 'note': return '';
        case 'model': return `<input type="text" class="vf-field" id="${id}"${attributes(row)}>${button([`${id}_choose`, 'Choose'])}<select class="vf-field" id="${id}_list" aria-label="Models" style="display:none"></select>`;
        default: return `<input type="${row.type === 'key' ? 'password' : row.type}" class="vf-field" id="${id}"${attributes(row)}${row.type === 'key' ? ' autocomplete="off"' : ''}>`;
    }
}

function rowMarkup(row) {
    const hint = row.hint ? `<span class="vf-note"${row.hintId ? ` id="${row.hintId}"` : ''}>${esc(row.hint)}</span>` : '';
    const label = !row.label ? '' : ['choice', 'action'].includes(row.type) ? `<b>${row.label}</b>` : `<label for="${row.id}">${row.label}</label>`;
    return `
        <div class="vf-option" data-type="${row.type}" data-row="${row.id}">
            <div>${label}${hint}
                ${row.status ? `<div class="vf-note" id="${row.status}"></div>` : ''}
                ${row.warning ? `<div class="vf-note vf-warning" id="${row.warning[0]}" style="display:none">${row.warning[1]}</div>` : ''}
                <span class="vf-changed" hidden>Changed${row.noReset ? '' : ` <button type="button" class="vf-link" data-undo="${row.id}" aria-label="Undo: ${row.label}">Undo</button>`}</span>
            </div>
            <div class="vf-control">${control(row)}</div>
        </div>`;
}

const presetsMarkup = () => `
    <div class="vf-presets" role="group" aria-label="Preset">
        ${Object.values(PRESET_DEFINITIONS).map(({ id, label, description }) => `<button type="button" data-preset="${id}" aria-pressed="false"><b>${esc(label)}</b><span>${esc(description)}</span></button>`).join('')}
    </div>
    <p class="vf-note" data-own-mix>You have your own mix of settings. Pick a preset to go back to recommended values.</p>`;

export const settingsMarkup = () => `
    <div class="vf-toolbar">
        <input type="search" class="vf-field" id="VectFox_find_setting" placeholder="Find any setting" aria-label="Find any setting" autocomplete="off">
        <div class="vf-segment" role="radiogroup" aria-label="Settings to show">
            ${Object.entries(VIEWS).map(([id, name]) => `<label><input type="radio" name="settings_view" value="${id}">${name}</label>`).join('')}
        </div>
    </div>
    <nav class="vf-groups" aria-label="Settings groups">
        ${GROUPS.map(({ id, name }) => `<button type="button" data-group="${id}"><span>${name}</span><small></small></button>`).join('')}
    </nav>
    <div class="vf-pages" id="VectFox_settings">
        ${GROUPS.map(group => `
            <section class="vf-panel" data-page="${group.id}">
                <h2>${group.name}</h2>
                <p>${esc(group.about)}</p>
                ${group.presets ? presetsMarkup() : ''}
                ${group.sections.map(section => `
                    <div data-section>
                        ${section.name ? `<h3>${section.name}</h3>` : ''}
                        ${section.about ? `<p class="vf-note">${esc(section.about)}</p>` : ''}
                        ${section.rows.map(rowMarkup).join('')}
                    </div>`).join('')}
                <p class="vf-more"><span></span> <button type="button" class="vf-btn" data-show-all>Show them</button></p>
            </section>`).join('')}
        <p class="vf-panel vf-nothing" role="status"></p>
    </div>`;

const searchWords = () => root.querySelector('#VectFox_find_setting').value.trim().toLowerCase().split(/\s+/).filter(Boolean);

/** Shows the rows that fit the settings, the view and the search, and marks changed ones. */
export function refreshSettings() {
    if (!root) return;
    const settings = getSettings();
    const baseline = getBaseline(settings, defaults);
    const words = searchWords();
    const searching = words.length > 0;
    const counts = {};
    let notNow = 0;

    for (const row of rows) {
        const applies = !row.when || Boolean(row.when(settings));
        const changed = Boolean(row.key) && isChanged(row.key, settings, baseline);
        const wanted = searching ? words.every(word => row.text.includes(word))
            : view === 'all' || (view === 'basic' ? row.basic : listed.has(row.id));
        const visible = applies && Boolean(wanted);
        const count = counts[row.group] ??= { shown: 0, more: 0 };
        if (row.type !== 'note') {
            count.shown += visible;
            count.more += applies && !visible;
            notNow += searching && wanted && !applies;
        }
        row.element.hidden = !visible;
        row.element.querySelector('.vf-changed').hidden = !changed;
    }

    const everyGroup = searching || view === 'changed'; // These look across the groups.
    let total = 0;
    for (const { id } of GROUPS) {
        const { shown, more } = counts[id];
        total += shown;
        const page = root.querySelector(`[data-page="${id}"]`);
        page.hidden = everyGroup ? shown === 0 : id !== openGroup;
        for (const section of page.querySelectorAll('[data-section]')) section.hidden = !section.querySelector('[data-row]:not([hidden])');
        const moreNote = page.querySelector('.vf-more');
        moreNote.hidden = everyGroup || view !== 'basic' || more === 0;
        moreNote.firstElementChild.textContent = `${more} more for fine-tuning.`;

        const tab = root.querySelector(`[data-group="${id}"]`);
        tab.querySelector('small').textContent = shown;
        tab.disabled = everyGroup && shown === 0;
        if (!everyGroup && id === openGroup) tab.setAttribute('aria-current', 'true');
        else tab.removeAttribute('aria-current');
    }

    const nothing = root.querySelector('.vf-nothing');
    const hiddenOnes = notNow ? `${notNow} matching ${notNow === 1 ? 'setting doesn\'t' : 'settings don\'t'} apply to your current choices, such as your storage or provider.` : '';
    nothing.textContent = !everyGroup ? '' : total ? hiddenOnes : !searching ? 'Nothing is changed.' : hiddenOnes || 'No setting matches. Try another word.';
    nothing.hidden = !nothing.textContent;

    const preset = detectActivePreset(settings);
    for (const card of root.querySelectorAll('[data-preset]')) card.setAttribute('aria-pressed', String(card.dataset.preset === preset));
    root.querySelector('[data-own-mix]').hidden = preset !== 'custom';
    for (const el of root.querySelectorAll('.vf-presets')) el.hidden = everyGroup;
    if (everyGroup) root.querySelector('[data-own-mix]').hidden = true;

    const { theme, motion } = getAppearance();
    const chosen = { memory_amount: detectMemoryAmount(settings), relevance: detectRelevanceStrictness(settings), ui_theme: theme, ui_motion: motion, settings_view: view };
    for (const [name, value] of Object.entries(chosen)) for (const input of root.querySelectorAll(`[name="${name}"]`)) input.checked = input.value === value;
}

/** Puts every control right after settings changed by something else than the control. */
export function showSettings() {
    syncControls();
    showView(view);
}

function showView(next) {
    view = next;
    const settings = getSettings();
    const baseline = getBaseline(settings, defaults);
    listed = new Set(rows.filter(row => row.key && isChanged(row.key, settings, baseline)).map(row => row.id));
    try { localStorage.setItem(VIEW_KEY, view); } catch { /* Only forgets the view. */ }
    refreshSettings();
}

/** Applies what isn't one saved setting: presets, memory amount and relevance. */
function applyMany(change) {
    change(getSettings());
    void flushSettings();
    syncControls();
    refreshSettings();
}

function undo(row) {
    const value = read(getBaseline(getSettings(), defaults), row.key);
    if (row.type === 'choice') {
        setSetting(row.key, value, { immediate: true });
        applyAppearance();
    } else if (value === null) {
        setSetting(row.key, null, { immediate: true });
        syncControls();
    } else {
        const el = document.getElementById(row.id);
        if (el.type === 'checkbox') el.checked = Boolean(value);
        else el.value = value ?? '';
        for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
    }
    refreshSettings();
    row.element.querySelector('.vf-control :is(input, select, textarea)').focus();
}

function onChange({ target }) {
    const choices = {
        settings_view: value => { root.querySelector('#VectFox_find_setting').value = ''; showView(value); },
        memory_amount: value => applyMany(settings => applyMemoryAmount(value, settings)),
        relevance: value => applyMany(settings => applyRelevanceStrictness(value, settings)),
        ui_theme: value => { setSetting('ui_theme', value, { immediate: true }); applyAppearance(); },
        ui_motion: value => { setSetting('ui_motion', value, { immediate: true }); applyAppearance(); },
    };
    if (Object.hasOwn(choices, target.name)) choices[target.name](target.value);
    refreshSettings();
}

function onClick(event) {
    const button = event.target.closest('button');
    if (!button) return;
    const { group, preset, undo: undoId } = button.dataset;
    if (group) goToGroup(group);
    else if ('showAll' in button.dataset) showView('all');
    else if (undoId) undo(rows.find(row => row.id === undoId));
    else if (preset) {
        applyMany(settings => {
            applyPreset(preset, settings);
            settings.ui_preset = preset;
        });
        toastr.success(`"${PRESET_DEFINITIONS[preset].label}" is on`, 'VectFox');
    } else refreshSettings(); // A button of ui-manager may have changed settings.
}

function goToGroup(id) {
    const pages = root.querySelector('.vf-pages');
    if (searchWords().length || view === 'changed') {
        root.querySelector(`[data-page="${id}"]`).scrollIntoView();
        return;
    }
    openGroup = id;
    refreshSettings();
    pages.scrollTop = 0;
}

/** Shows one setting, whatever is shown now, and puts the focus on it. */
export function revealSetting(id) {
    const row = rows.find(candidate => candidate.id === id);
    root.querySelector('#VectFox_find_setting').value = '';
    openGroup = row.group;
    showView(row.basic && view !== 'changed' ? view : 'all');
    row.element.scrollIntoView({ block: 'center' });
    row.element.querySelector('.vf-control :is(input, select, textarea, button)')?.focus();
}

/**
 * @param {HTMLElement} element Holds settingsMarkup()
 * @param {object} defaultSettings VectFox's default settings
 */
export function initSettings(element, defaultSettings) {
    root = element;
    defaults = defaultSettings;
    for (const row of rows) row.element = root.querySelector(`[data-row="${row.id}"]`);
    try {
        const saved = localStorage.getItem(VIEW_KEY);
        if (Object.hasOwn(VIEWS, saved)) view = saved;
    } catch { /* Starts with Essentials. */ }

    // On the panel, so these run after the handlers on the controls themselves.
    root.addEventListener('input', refreshSettings);
    root.addEventListener('change', onChange);
    root.addEventListener('click', onClick);
    document.addEventListener('vectfox:chat-status', refreshSettings);
}

/** @param {() => void} sync Makes every control show the saved settings (ui/ui-manager.js) */
export function setControlSync(sync) {
    syncControls = sync;
}
