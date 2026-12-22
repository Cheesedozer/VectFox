/** The pieces that forms in VectFox windows are made of. Their styles: styles/console/components.css. */
import StringUtils from '../../utils/string-utils.js';

export const esc = text => StringUtils.escapeHtml(String(text ?? ''));

export const button = (id, label, attributes = '') => `<button type="button" class="vf-btn" id="${id}" ${attributes}>${label}</button>`;
/** <option>s from [value, name] pairs. A chosen value that is not in the list stays, as it is. */
export const options = (list, chosen) => (chosen == null || list.some(([value]) => String(value) === String(chosen)) ? list : [...list, [chosen, chosen]])
    .map(([value, name]) => `<option value="${esc(value)}"${String(value) === String(chosen) ? ' selected' : ''}>${esc(name)}</option>`).join('');

/** A setting: name and explanation, and its control. See .vf-option in styles/console/components.css. */
export const row = ({ id = '', name, note = '', noteId = '', type = '', control, forId = '' }) => `
    <div class="vf-option"${id ? ` id="${id}"` : ''} data-type="${type}">
        <div>${forId ? `<label for="${forId}">${name}</label>` : `<b>${name}</b>`}
            <span class="vf-note"${noteId ? ` id="${noteId}"` : ''}>${note}</span></div>
        <div class="vf-control">${control}</div>
    </div>`;
export const slider = ({ id, control, value, min, max, step = 1, ...rest }) => row({
    id, forId: control, type: 'range', ...rest,
    control: `<input type="range" id="${control}" min="${min}" max="${max}" step="${step}" value="${value}"><output id="${rest.out}" for="${control}">${value}</output>`,
});
/** An on/off setting. @param {{ control: string, name: string, on?: boolean }} options `control` is the ID; the rest as in row() */
export const switchRow = ({ control, on = false, ...rest }) => row({
    forId: control, type: 'switch', ...rest,
    control: `<input type="checkbox" role="switch" class="vf-switch" id="${control}"${on ? ' checked' : ''}>`,
});

/** Numbers about a source. @param {[string|number, string][]} stats value and name */
export const statsMarkup = stats => `<dl class="vf-stats">${stats.map(([value, name]) => `<div><dt>${name}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`;
