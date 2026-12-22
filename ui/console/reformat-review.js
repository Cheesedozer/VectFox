/** What the review of Auto-Reformat's entries looks like. What it does is in ui/reformat-review.js. */
import { button, esc, options, row, statsMarkup, switchRow } from './form.js';

const KINDS = ['character', 'organization', 'concept', 'location', 'item', 'event', 'other'].map(kind => [kind, kind[0].toUpperCase() + kind.slice(1)]);
const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const warning = text => `<p class="vf-warning">${esc(text)}</p>`;

/** "Solaris (is the mentor of), Ironclad Agency" from {target, type}[]; parseRelationships reads it back. */
export const relationshipText = relationships => (Array.isArray(relationships) ? relationships : [])
    .map(item => {
        const [target, type] = typeof item === 'string' ? [item, ''] : [item?.target, item?.type];
        return target?.trim() ? `${target.trim()}${type?.trim() ? ` (${type.trim()})` : ''}` : '';
    })
    .filter(Boolean).join(', ');

/**
 * @param {{ filter: string, filters: [string, string, number][], stats: [string|number, string][], warnings: string[], sourceText: string }} view filters: ID, name and number of entries
 */
export const reviewMarkup = ({ filter, filters, stats, warnings, sourceText }) => `
    ${warnings.length === 0 ? '' : `<div class="vf-loaded" role="alert"><b>Check these first</b><ul>${warnings.map(text => `<li>${esc(text)}</li>`).join('')}</ul></div>`}
    ${statsMarkup(stats)}
    <details id="vectfox_rr_source"><summary>Compare with the original (${Math.ceil(sourceText.length / 1024).toLocaleString()} KB)</summary><pre id="vectfox_rr_source_pre" tabindex="0"></pre></details>
    <div class="vf-review-tools">
        <div class="vf-segment" role="radiogroup" aria-label="Show">
            ${filters.map(([id, name, count]) => `<label><input type="radio" name="vectfox_rr_filter" value="${id}"${id === filter ? ' checked' : ''}>${name} (${count.toLocaleString()})</label>`).join('')}
        </div>
        <input type="search" class="vf-field" id="vectfox_rr_search" placeholder="Find in names, keywords and text" aria-label="Find entries">
    </div>
    <div id="vectfox_rr_records"></div>`;

/** @param {number} failed Number of parts that failed and can be tried again */
export const reviewFooter = failed => `
    <p id="vectfox_rr_count" role="status"></p>
    ${button('vectfox_rr_discard', 'Don\'t use it')}
    ${button('vectfox_rr_rerun', 'Run it again')}
    ${failed > 0 ? button('vectfox_rr_retry_failed', `Retry ${plural(failed, 'failed part', 'failed parts')}`) : ''}
    <button type="button" class="vf-btn vf-btn-main" id="vectfox_rr_accept">Accept</button>`;

const text = (id, key, name, value, note = '') => row({
    forId: `${id}_${key}`, name, note, control: `<input type="text" class="vf-field" id="${id}_${key}" data-field="${key}" value="${esc(value)}">`,
});
const list = values => (Array.isArray(values) ? values.join(', ') : '');

/** A new entry. @param {boolean} isOpen Shows the details too */
export function recordMarkup(record, isOpen) {
    const id = `vectfox_rr_${record._id}`;
    const { _ungroundedAliases: aliases = [], _ungroundedKeywords: keywords = [] } = record;
    return `
        <section class="vf-review" data-id="${record._id}" aria-label="${esc(record.name)}">
            <div class="vf-fetch">
                <input type="text" class="vf-field" data-field="name" value="${esc(record.name)}" aria-label="Name">
                <select class="vf-field" data-field="entry_type" aria-label="Kind">${options(KINDS, record.entry_type)}</select>
                <label class="vf-tick"><input type="checkbox" data-do="accept"${record._accepted ? ' checked' : ''}><span>Keep</span></label>
            </div>
            ${record._contradictionNote ? warning(`The source contradicts itself: ${record._contradictionNote}`) : ''}
            ${record._nameGrounded === false ? warning(`"${record.name}" is not in the source. The AI may have made it up.`) : ''}
            ${aliases.length ? warning(`Not in the source: the other ${aliases.length === 1 ? 'name' : 'names'} ${list(aliases)}.`) : ''}
            <textarea class="vf-field" rows="4" data-field="body" aria-label="Text">${esc(record.body)}</textarea>
            ${record._dedupMerged ? '<p class="vf-note">Joined from several entries about the same thing.</p>' : ''}
            <details${isOpen || aliases.length ? ' open' : ''}><summary>Keywords and details</summary>
                ${text(id, 'keywords', 'Keywords', list(record.keywords), keywords.length ? `Not word for word in the source, which is normal for themes: ${esc(list(keywords))}.` : 'With commas between them.')}
                ${text(id, 'aliases', 'Other names', list(record.aliases), 'With commas between them.')}
                ${text(id, 'affiliation', 'Belongs to', record.affiliation)}
                ${text(id, 'relationships', 'Relationships', relationshipText(record.relationships), 'Such as: Solaris (is the mentor of), Orla')}
                ${switchRow({ control: `${id}_hidden`, name: 'Secret', note: 'The AI is told that the characters don\'t know this.', on: record.hidden })}
            </details>
        </section>`;
}

/** New facts for an entry that is already stored. */
export const updateMarkup = ({ _updateId, _accepted, action, collectionId, collectionName, existingName, sourceEntryName, score, contradictionNote, updatedEntry }) => `
    <section class="vf-review" data-update-id="${_updateId}" aria-label="${esc(existingName)}">
        <div class="vf-fetch">
            <p><b>${esc(existingName)}</b> <span class="vf-note">Already in ${esc(collectionName || collectionId)}. ${action === 'update_existing' ? 'Replaced' : 'Joined'} with "${esc(sourceEntryName)}" (${Math.round(Number(score || 0) * 100)}% alike).</span></p>
            <label class="vf-tick"><input type="checkbox" data-do="accept"${_accepted ? ' checked' : ''}><span>Change it</span></label>
        </div>
        ${contradictionNote ? warning(`They contradict each other: ${contradictionNote}`) : ''}
        <textarea class="vf-field" rows="4" data-field="body" aria-label="New text">${esc(updatedEntry?.body)}</textarea>
        <p class="vf-note">Off: the stored entry stays as it is, and the new facts become an entry of their own.</p>
    </section>`;
