/** The rules that decide when a collection or an entry is used. core/conditional-activation.js checks them. */
import { loadWorldInfo, world_names } from '../../../../../world-info.js';
import { getExpressionsExtensionStatus, VALID_EMOTIONS, VALID_GENERATION_TYPES } from '../../core/conditional-activation.js';
import { log } from '../../core/log.js';
import { esc, options, row } from './form.js';

const ANY_ALL = [['any', 'Any of them'], ['all', 'All of them']];
const AMOUNTS = [['gte', 'At least'], ['lte', 'At most'], ['eq', 'Exactly']];
const list = (key, name, note) => ({ key, name, note, kind: 'lines' });
const choice = (key, name, choices) => ({ key, name, kind: 'choice', choices });
const number = (key, name, min, max, note) => ({ key, name, note, kind: 'number', min, max });

/** Every kind of rule: the settings it starts with, and its fields. */
const KINDS = {
    pattern: {
        name: 'Words in the chat',
        start: { patterns: [], matchMode: 'any', scanDepth: 10, searchIn: 'all', caseSensitive: false },
        fields: [
            list('patterns', 'Words or phrases', 'One per line. For a regular expression: /dragons?/i'),
            choice('matchMode', 'How many must appear', ANY_ALL),
            number('scanDepth', 'Messages to look at', 1, 100, 'Counted from the newest.'),
            choice('searchIn', 'Written by', [['all', 'Anyone'], ['user', 'You'], ['assistant', 'The AI']]),
            { key: 'caseSensitive', name: 'Capital letters must match', kind: 'switch' },
        ],
    },
    speaker: {
        name: 'Who spoke last', start: { values: [], matchType: 'any' },
        fields: [list('values', 'Names', 'One per line.'), choice('matchType', 'Who must have spoken', [['any', 'One of them, last'], ['all', 'All of them, recently']])],
    },
    characterPresent: {
        name: 'Who spoke recently', start: { values: [], matchType: 'any' },
        fields: [list('values', 'Names', 'One per line.'), choice('matchType', 'How many', ANY_ALL)],
    },
    messageCount: {
        name: 'Length of the chat', start: { operator: 'gte', count: 10 },
        fields: [choice('operator', 'Messages in the chat', [...AMOUNTS, ['>', 'More than'], ['<', 'Fewer than']]), number('count', 'Number', 0)],
    },
    emotion: {
        name: 'Emotion', start: { values: [], detectionMethod: 'auto' },
        fields: [
            { key: 'values', name: 'Emotions', kind: 'checks', choices: VALID_EMOTIONS, status: getExpressionsExtensionStatus },
            choice('detectionMethod', 'Recognised by', [['auto', 'Automatic'], ['expressions', 'Character Expressions'], ['patterns', 'Words in the text'], ['both', 'Both']]),
        ],
    },
    isGroupChat: {
        name: 'Group chat', start: { isGroup: true },
        fields: [choice('isGroup', 'Used in', [['true', 'Group chats'], ['false', 'Chats with one character']])],
    },
    generationType: {
        name: 'Kind of reply', start: { values: ['normal'] },
        fields: [{ key: 'values', name: 'Kinds', kind: 'checks', choices: VALID_GENERATION_TYPES }],
    },
    lorebookActive: {
        name: 'Active lorebook', start: { values: [] },
        fields: [{ key: 'values', name: 'Lorebooks or entries', note: 'One of them was active in the message before.', kind: 'lorebooks' }],
    },
    swipeCount: {
        name: 'Swipes on the last message', start: { operator: 'gte', count: 1 },
        fields: [choice('operator', 'Swipes', AMOUNTS), number('count', 'Number', 0)],
    },
    timeOfDay: {
        name: 'Time of day', start: { startTime: '00:00', endTime: '23:59' },
        fields: [{ key: 'startTime', name: 'From', kind: 'time' }, { key: 'endTime', name: 'Until', kind: 'time' }],
    },
    randomChance: {
        name: 'Chance', start: { probability: 50 },
        fields: [number('probability', 'Percent', 0, 100)],
    },
};

const SAME_OPERATOR = { '>=': 'gte', '<=': 'lte', '==': 'eq' };

/** The rule as this editor shows it. Older versions saved some settings under other names. */
export function readRule(rule) {
    const kind = Object.hasOwn(KINDS, rule.type) ? KINDS[rule.type] : null;
    if (!kind) return rule;
    const old = rule.settings || {};
    const settings = { ...kind.start, ...old };
    const single = old.value ?? rule.value;
    if ('patterns' in kind.start && !old.patterns) settings.patterns = old.values ?? (single ? [String(single)] : []);
    if ('values' in kind.start && !old.values) settings.values = single ? [String(single)] : kind.start.values;
    if ('operator' in kind.start) settings.operator = SAME_OPERATOR[settings.operator] ?? settings.operator;
    if ('count' in kind.start && old.count == null) settings.count = parseInt(single, 10) || 0;
    if ('isGroup' in kind.start) settings.isGroup = (old.isGroup ?? old.expected ?? (single == null || String(single) === 'true')) !== false;
    if (settings.searchIn === 'any') settings.searchIn = 'all';
    if (rule.type === 'randomChance' && old.probability == null) settings.probability = parseInt(old.percent ?? single, 10) || 50;
    return { ...rule, negate: Boolean(rule.negate), settings };
}

/** A copy that can be edited without changing what is stored. */
export const copyConditions = conditions => ({
    enabled: Boolean(conditions?.enabled),
    logic: conditions?.logic || 'AND',
    rules: structuredClone(conditions?.rules || []),
});

const lorebookName = value => {
    const [, book, uid] = /^(.*):(\d+)$/.exec(value) ?? [];
    return book ? `${book}, entry ${uid}` : value;
};

const CONTROLS = {
    lines: (field, value) => `<textarea class="vf-field" rows="3" ${field}>${esc((value || []).join('\n'))}</textarea>`,
    choice: (field, value, { choices }) => `<select class="vf-field" ${field}>${options(choices, value)}</select>`,
    number: (field, value, { min, max }) => `<input type="number" class="vf-field" ${field} min="${min}"${max == null ? '' : ` max="${max}"`} value="${esc(value)}">`,
    switch: (field, value) => `<input type="checkbox" role="switch" class="vf-switch" ${field}${value ? ' checked' : ''}>`,
    time: (field, value) => `<input type="time" class="vf-field" ${field} value="${esc(value)}">`,
    checks: (field, value, { choices }) => `<div class="vf-checks">${choices.map(name => `<label><input type="checkbox" value="${esc(name)}" ${field}${(value || []).includes(name) ? ' checked' : ''}><span>${esc(name)}</span></label>`).join('')}</div>`,
    lorebooks: (field, value) => `
        <div class="vf-chips" ${field}>${(value || []).map((name, i) => `<span>${esc(lorebookName(name))}<button type="button" data-drop="${i}" aria-label="Remove ${esc(lorebookName(name))}">×</button></span>`).join('')}</div>
        <select class="vf-field" data-book aria-label="Lorebook">${options([['', 'Choose a lorebook'], ...(world_names || []).map(name => [name, name])])}</select>
        <select class="vf-field" data-entry aria-label="Entry" disabled><option value="">All of its entries</option></select>
        <button type="button" class="vf-btn" data-do="add-book">Add</button>`,
};

const READ = {
    lines: el => el.value.split('\n').map(line => line.trim()).filter(Boolean),
    choice: el => (el.value === 'true' ? true : el.value === 'false' ? false : el.value),
    number: el => {
        const value = parseInt(el.value, 10) || 0;
        return Math.max(Number(el.min), el.max === '' ? value : Math.min(Number(el.max), value));
    },
    switch: el => el.checked,
    time: el => el.value,
    checks: el => [...el.closest('.vf-checks').querySelectorAll(':checked')].map(({ value }) => value),
};
const WIDE = ['lines', 'checks', 'lorebooks'];

function ruleMarkup(rule, index, kinds) {
    const { type, negate, settings } = readRule(rule);
    const kind = Object.hasOwn(KINDS, type) ? KINDS[type] : null;
    const choices = kinds.map(id => [id, KINDS[id].name]);
    if (kind && !kinds.includes(type)) choices.push([type, kind.name]);
    return `
        <li data-rule="${index}">
            <div class="vf-rule">
                <select class="vf-field" data-do="type" aria-label="Kind of rule ${index + 1}">${options(choices, type)}</select>
                <label class="vf-tick"><input type="checkbox" data-do="negate"${negate ? ' checked' : ''}><span>Not</span></label>
                <button type="button" class="vf-btn" data-do="remove" aria-label="Remove rule ${index + 1}">Remove</button>
            </div>
            ${kind ? kind.fields.map(({ key, name, kind: control, note = '', status, ...rest }) => row({
                name, note: esc(status?.().message ?? note), type: WIDE.includes(control) ? 'area' : control === 'switch' ? 'switch' : '',
                control: CONTROLS[control](`data-key="${key}" aria-label="${name}"`, settings[key], rest),
            })).join('') : '<p class="vf-note">This editor can\'t change this kind of rule. It still works.</p>'}
        </li>`;
}

/**
 * Shows rules and lets the user change them.
 * @param {HTMLElement} container
 * @param {object} options
 * @param {{ enabled: boolean, logic: string, rules: object[] }} options.conditions Changed in place: pass a copy
 * @param {string[]} [options.kinds] The kinds that can be added
 * @param {string} options.note What the rules are for
 * @param {() => void} options.onChange
 */
export function ruleEditor(container, { conditions, kinds = Object.keys(KINDS), note, onChange }) {
    const draw = () => {
        const { enabled, logic, rules } = conditions;
        container.innerHTML = `
            ${row({ name: 'Use rules', note, type: 'switch', control: `<input type="checkbox" role="switch" class="vf-switch" data-do="enabled" aria-label="Use rules"${enabled ? ' checked' : ''}>` })}
            ${rules.length > 1 ? row({ name: 'How many must be true', control: `<select class="vf-field" data-do="logic" aria-label="How many must be true">${options([['AND', 'All of them'], ['OR', 'Any of them']], logic)}</select>` }) : ''}
            <ol class="vf-rules">${rules.map((rule, i) => ruleMarkup(rule, i, kinds)).join('')}</ol>
            <button type="button" class="vf-btn" data-do="add">Add a rule</button>`;
        container.classList.toggle('vf-rules-off', !enabled);
    };
    const indexOf = el => Number(el.closest('[data-rule]').dataset.rule);
    const change = (index, settings) => {
        const shown = readRule(conditions.rules[index]);
        conditions.rules[index] = { type: shown.type, negate: shown.negate, settings: { ...shown.settings, ...settings } };
        onChange();
    };
    const drawAt = (selector, index) => {
        draw();
        (index == null ? container : container.querySelector(`[data-rule="${index}"]`) ?? container).querySelector(selector)?.focus();
    };

    container.onclick = ({ target }) => {
        const action = target.closest('button')?.dataset;
        if (!action) return;
        if (action.do === 'add') {
            conditions.rules.push({ type: 'pattern', negate: false, settings: structuredClone(KINDS.pattern.start) });
            conditions.enabled = true;
            onChange();
            drawAt('textarea', conditions.rules.length - 1);
        } else if (action.do === 'remove') {
            conditions.rules.splice(indexOf(target), 1);
            onChange();
            drawAt('[data-do="add"]');
        } else if (action.do === 'add-book' || action.drop) {
            const index = indexOf(target);
            const values = [...readRule(conditions.rules[index]).settings.values];
            if (action.drop) {
                values.splice(Number(action.drop), 1);
            } else {
                const rule = target.closest('[data-rule]');
                const book = rule.querySelector('[data-book]').value;
                const uid = rule.querySelector('[data-entry]').value;
                if (!book) return;
                const value = uid ? `${book}:${uid}` : book;
                if (!values.includes(value)) values.push(value);
            }
            change(index, { values });
            drawAt('[data-book]', index);
        }
    };
    container.onchange = ({ target }) => {
        const { key, do: action } = target.dataset;
        if (action === 'enabled') {
            conditions.enabled = target.checked;
            container.classList.toggle('vf-rules-off', !target.checked);
            onChange();
        } else if (action === 'logic') {
            conditions.logic = target.value;
            onChange();
        } else if (action === 'negate') {
            conditions.rules[indexOf(target)].negate = target.checked;
            onChange();
        } else if (action === 'type') {
            const index = indexOf(target);
            conditions.rules[index] = { type: target.value, negate: conditions.rules[index].negate, settings: structuredClone(KINDS[target.value].start) };
            onChange();
            drawAt('[data-do="type"]', index);
        } else if (key) {
            const { kind } = KINDS[conditions.rules[indexOf(target)].type].fields.find(field => field.key === key);
            const value = READ[kind](target);
            if (kind === 'number') target.value = value;
            change(indexOf(target), { [key]: value });
        } else if ('book' in target.dataset) {
            void showEntries(target);
        }
    };
    // While typing too: Save must not miss the field that still has the focus.
    container.oninput = ({ target }) => { if (target.matches('textarea[data-key]')) change(indexOf(target), { [target.dataset.key]: READ.lines(target) }); };
    draw();
}

async function showEntries(select) {
    const entries = select.parentElement.querySelector('[data-entry]');
    const book = select.value;
    entries.disabled = true;
    entries.innerHTML = options([['', 'All of its entries']]);
    if (!book) return;
    try {
        const world = await loadWorldInfo(book);
        if (select.value !== book) return;
        entries.innerHTML = options([['', 'All of its entries'], ...Object.values(world?.entries ?? {}).map(({ uid, comment, key }) => [uid, comment || key?.join(', ') || `Entry ${uid}`])]);
        entries.disabled = false;
    } catch (error) {
        log.error('VectFox: Failed to load a lorebook', error);
        toastr.error(`Couldn't load "${book}"`, 'VectFox');
    }
}
