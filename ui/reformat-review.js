/**
 * The review of the entries that Auto-Reformat wrote, before they are stored. Shows what needs a look first,
 * and 50 entries at a time: a wiki can give hundreds. Edits go into the entries at once, so they stay when
 * another filter or search hides them. The markup is in ui/console/reformat-review.js.
 */
import { recordMarkup, reviewFooter, reviewMarkup, updateMarkup } from './console/reformat-review.js';
import { closeWindow, openWindow } from './console/shell.js';
import { confirmDialog } from './popup-dialogs.js';

const ID = 'vectfox_rr_modal';
const PAGE = 50;

let records = []; // Copies of the entries, with _id, _accepted and _editedInReview
let updates = []; // Changes to stored entries, with _updateId and _accepted
let skipped = 0;
let filter = 'flagged';
let query = '';
let limit = PAGE;

const byId = id => document.getElementById(id);
const parseList = text => text.split(',').map(item => item.trim()).filter(Boolean);
const parseRelationships = text => parseList(text).map(item => {
    const [, target, type] = /^(.*?\S)\s*\(([^)]*)\)$/.exec(item) ?? [null, item, ''];
    return { target, type: type.trim() };
});
const READ = { aliases: parseList, keywords: parseList, relationships: parseRelationships, entry_type: value => value };

const FILTERS = {
    flagged: ['To check', record => record._nameGrounded === false || record._ungroundedAliases?.length > 0 || Boolean(record._contradictionNote), update => Boolean(update.contradictionNote)],
    merged: ['Joined', record => Boolean(record._dedupMerged), () => true],
    all: ['All', () => true, () => false],
};
/** The entries and changes that a filter shows. */
const pick = id => [records.filter(FILTERS[id][1]), updates.filter(FILTERS[id][2])];
const count = id => pick(id).flat().length;

/**
 * @param {object} options
 * @param {object[]} options.chunks The entries
 * @param {(entries: object[], updates: object[]) => void} options.onAccept
 * @param {() => void} options.onDiscard
 * @param {() => void} options.onRerun
 * @param {(() => void)|null} [options.onRetryFailedBatches]
 */
export function openReformatReview({
    chunks, warnings = [], failedBatchIndices = [], toUpdateExisting = [], skippedDuplicates = [], sourceText = '', sourceName = '',
    onAccept, onDiscard, onRerun, onRetryFailedBatches = null,
}) {
    records = (chunks || []).map((chunk, i) => ({ ...chunk, _id: i, _accepted: true, _editedInReview: false }));
    updates = (toUpdateExisting || []).map((update, i) => ({ ...update, _updateId: i, _accepted: true }));
    skipped = skippedDuplicates?.length ?? 0;
    query = '';
    limit = PAGE;
    filter = count('flagged') > 0 || records.length > 20 ? 'flagged' : 'all';

    // What closes it decides what happens next; the Close button and Escape mean "don't use it".
    let next = onDiscard;
    const leave = async (action, question) => {
        if (question && !await confirmDialog(question, { okButton: 'Go on', cancelButton: 'Keep reviewing' })) return;
        next = action;
        await closeWindow(ID, true);
    };
    const edited = () => (records.some(({ _editedInReview }) => _editedInReview) ? ' Your edits here are lost.' : '');

    const root = openWindow({
        id: ID,
        title: 'Review the new entries',
        subtitle: sourceName,
        place: 'add',
        size: 'wide',
        closeId: 'vectfox_rr_close',
        body: reviewMarkup({
            filter,
            filters: Object.entries(FILTERS).map(([id, [name]]) => [id, name, count(id)]),
            stats: [
                [records.length, 'New'], [updates.length, 'Changes to stored entries'], [skipped, 'Left out: you have them already'], [count('flagged'), 'To check'],
            ].filter(([value, name]) => value > 0 || name === 'To check'),
            warnings,
            sourceText: String(sourceText || ''),
        }),
        footer: reviewFooter(onRetryFailedBatches ? failedBatchIndices.length : 0),
        beforeClose: () => confirmDialog('Close without using these entries?', { okButton: 'Don\'t use them', cancelButton: 'Keep reviewing' }),
        onClose: () => next?.(),
    });

    byId('vectfox_rr_source').addEventListener('toggle', () => { byId('vectfox_rr_source_pre').textContent ||= sourceText; });
    byId('vectfox_rr_search').addEventListener('input', ({ target }) => {
        query = target.value.trim().toLowerCase();
        // Nothing to check: search in all of them.
        if (query && count(filter) === 0) root.querySelector('[value="all"]').click();
        limit = PAGE;
        draw();
    });
    root.addEventListener('change', ({ target }) => {
        if (target.name !== 'vectfox_rr_filter') return;
        filter = target.value;
        limit = PAGE;
        draw();
    });
    const list = byId('vectfox_rr_records');
    list.addEventListener('input', onEdit);
    list.addEventListener('change', onEdit);
    list.addEventListener('click', ({ target }) => {
        if (target.id !== 'vectfox_rr_load_more') return;
        const shown = list.querySelectorAll('[data-id]').length;
        limit += PAGE;
        draw();
        list.querySelectorAll('[data-id]')[shown]?.querySelector('input').focus();
    });
    byId('vectfox_rr_discard').addEventListener('click', () => closeWindow(ID));
    byId('vectfox_rr_rerun').addEventListener('click', () => leave(onRerun, `Run Auto-Reformat again?${edited()}`));
    byId('vectfox_rr_retry_failed')?.addEventListener('click', () => leave(onRetryFailedBatches, edited() && `Retry the failed parts?${edited()}`));
    byId('vectfox_rr_accept').addEventListener('click', () => accept(leave, onAccept));
    draw();
}

export const closeReformatReview = () => closeWindow(ID, true);

const contains = (...parts) => parts.flat().filter(Boolean).join(' ').toLowerCase().includes(query);

function draw() {
    let [shown, changes] = pick(filter);
    if (query) {
        shown = shown.filter(r => contains(r.name, r.entry_type, r.affiliation, r.aliases, r.keywords, r.body, r._contradictionNote));
        changes = changes.filter(u => contains(u.existingName, u.updatedEntry?.body, u.contradictionNote));
    }
    const rest = shown.length - limit;
    const nothing = query ? 'No entry matches.' : filter === 'flagged' ? 'Nothing stands out: every name is in the source, and nothing contradicts. Accept them, or look at all of them first.' : 'There are none.';
    byId('vectfox_rr_records').innerHTML = changes.map(updateMarkup).join('')
        + shown.slice(0, limit).map(record => recordMarkup(record, false)).join('')
        + (rest > 0 ? `<button type="button" class="vf-btn" id="vectfox_rr_load_more">Show ${Math.min(PAGE, rest)} more of ${rest.toLocaleString()}</button>` : '')
        + (shown.length + changes.length === 0 ? `<p>${nothing}</p>` : '');
    showCount();
}

const isKept = ({ _accepted, name, body }) => _accepted && Boolean(name && body);

function showCount() {
    const kept = records.filter(isKept).length;
    byId('vectfox_rr_count').textContent = `${kept.toLocaleString()} of ${records.length.toLocaleString()} new ${records.length === 1 ? 'entry' : 'entries'} kept`;
}

function onEdit({ target }) {
    const card = target.closest('.vf-review');
    if (!card) return;
    const record = card.dataset.id && records[card.dataset.id];
    const update = card.dataset.updateId && updates[card.dataset.updateId];
    const { field, do: action } = target.dataset;
    if (action === 'accept') {
        (record || update)._accepted = target.checked;
        card.classList.toggle('vf-dimmed', !target.checked);
    } else if (update) {
        if (update.updatedEntry) update.updatedEntry.body = target.value.trim();
    } else if (target.id.endsWith('_hidden')) {
        record.hidden = target.checked;
        record._editedInReview = true;
    } else if (field) {
        const value = (READ[field] ?? (text => text.trim()))(target.value);
        if (JSON.stringify(value) === JSON.stringify(record[field])) return;
        record[field] = value;
        record._editedInReview = true;
    }
    showCount();
}

async function accept(leave, onAccept) {
    const changes = updates.filter(update => update._accepted && update.updatedEntry?.body);
    // New facts whose change is declined become an entry of their own.
    const entries = [...records.filter(isKept), ...updates.filter(update => !changes.includes(update)).map(update => update.sourceEntry)];
    if (entries.length === 0 && changes.length === 0) {
        toastr.warning('Keep at least one entry, or choose "Don\'t use it".', 'VectFox');
        return;
    }
    const incomplete = records.filter(record => record._accepted && !isKept(record)).length;
    await leave(() => onAccept?.(entries, changes), incomplete > 0 && `${incomplete} of the entries you keep have no name or no text. They are left out. Go on?`);
}
