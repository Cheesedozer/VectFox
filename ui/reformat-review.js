/**
 * ============================================================================
 * AUTO-REFORMAT REVIEW MODAL (Hands-Off, Flagged-First, Paginated)
 * ============================================================================
 * Before/after review for Auto-Reformat output. Designed to stay instant even
 * on 300-page wikis (500+ entries):
 *   - Summary bar reports clean, merged, skipped duplicates, and warnings/conflicts.
 *   - Filter pills default to Flagged & Conflicts when any exist, or a compact
 *     clean-run confirmation banner when 0 flags exist (never rendering 500
 *     heavy cards eagerly).
 *   - Paginates rendered cards 50 at a time ("Load 50 more") and syncs edits
 *     directly into the backing `_records` array so off-page entries are always
 *     preserved on Accept & Continue.
 *   - Lazy-loads the Original Source panel only when expanded.
 *   - Surfaces contradiction badges and a "Retry N failed batch(es)" action.
 * ============================================================================
 */

import StringUtils from '../utils/string-utils.js';

const PAGE_SIZE = 50;

let _onAccept = null;
let _onDiscard = null;
let _onRerun = null;
let _onRetryFailedBatches = null;
let _records = []; // working copy: validated reformatted chunks + _id/_accepted/_editedInReview
let _updates = []; // cross-collection updates from Option D dedup
let _skippedDuplicates = [];
let _conflicts = [];
let _dedupStats = null;
let _failedBatchIndices = [];
let _sourceText = '';
let _sourceRendered = false;
let _activeFilter = 'flagged'; // 'flagged' | 'merged' | 'all' | 'clean_summary'
let _searchQuery = '';
let _pageLimit = PAGE_SIZE;

function _escapeHtml(text) {
    return StringUtils.escapeHtml(String(text ?? ''));
}

function _csv(arr) {
    return Array.isArray(arr) ? arr.join(', ') : '';
}

function _parseCsv(text) {
    return String(text || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
}

/**
 * Renders {target, type}[] relationships as a comma-separated string for the
 * editable text field — "Solaris (is the mentor of), Ironclad Agency".
 * @param {Array<{target: string, type: string}|string>} relationships
 * @returns {string}
 */
function _relationshipsToCsv(relationships) {
    if (!Array.isArray(relationships)) return '';
    return relationships
        .map(r => {
            if (typeof r === 'string') return r.trim();
            const target = typeof r?.target === 'string' ? r.target.trim() : '';
            const type = typeof r?.type === 'string' ? r.type.trim() : '';
            if (!target) return '';
            return type ? `${target} (${type})` : target;
        })
        .filter(Boolean)
        .join(', ');
}

/**
 * Re-parses the edited relationships CSV field back into {target, type}[].
 * @param {string} text
 * @returns {Array<{target: string, type: string}>}
 */
function _parseRelationshipsCsv(text) {
    return _parseCsv(text).map(item => {
        const m = item.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
        if (m && m[1].trim()) {
            return { target: m[1].trim(), type: m[2].trim() };
        }
        return { target: item, type: '' };
    });
}

function _isRecordFlagged(record) {
    return record._nameGrounded === false
        || (record._ungroundedAliases?.length > 0)
        || Boolean(record._contradictionNote);
}

function _isRecordMerged(record) {
    return Boolean(record._dedupMerged);
}

/**
 * Opens the Auto-Reformat review modal.
 */
export function openReformatReview({
    chunks,
    warnings = [],
    failedBatchIndices = [],
    dedupStats = null,
    toUpdateExisting = [],
    skippedDuplicates = [],
    conflicts = [],
    sourceText = '',
    sourceName = '',
    contentType = '',
    onAccept,
    onDiscard,
    onRerun,
    onRetryFailedBatches = null,
}) {
    _onAccept = onAccept;
    _onDiscard = onDiscard;
    _onRerun = onRerun;
    _onRetryFailedBatches = onRetryFailedBatches;
    _records = (chunks || []).map((c, i) => ({
        ...c,
        _id: i,
        _accepted: true,
        _editedInReview: false,
    }));
    _updates = (toUpdateExisting || []).map((u, i) => ({
        ...u,
        _updateId: i,
        _accepted: true,
    }));
    _skippedDuplicates = Array.isArray(skippedDuplicates) ? skippedDuplicates : [];
    _conflicts = Array.isArray(conflicts) ? conflicts : [];
    _dedupStats = dedupStats || null;
    _failedBatchIndices = Array.isArray(failedBatchIndices) ? failedBatchIndices : [];
    _sourceText = String(sourceText || '');
    _sourceRendered = false;
    _searchQuery = '';
    _pageLimit = PAGE_SIZE;

    const flaggedCount = _countFlagged();
    _activeFilter = flaggedCount > 0 ? 'flagged' : (_records.length > 20 ? 'clean_summary' : 'all');

    _createModal({ warnings, sourceName, contentType });
    _renderRecords();
    _bindEvents();

    $('#vectfox_rr_modal').fadeIn(200);
}

export function closeReformatReview() {
    $('#vectfox_rr_modal').fadeOut(200, function () { $(this).remove(); });
}

function _countFlagged() {
    const recFlagged = _records.filter(_isRecordFlagged).length;
    const updFlagged = _updates.filter(u => Boolean(u.contradictionNote)).length;
    return recFlagged + updFlagged;
}

function _countMerged() {
    return _records.filter(_isRecordMerged).length + _updates.length;
}

function _createModal({ warnings, sourceName, contentType }) {
    $('#vectfox_rr_modal').remove();

    const warningsHtml = warnings.length
        ? `<div class="vectfox-rr-run-warnings">
             <i class="fa-solid fa-triangle-exclamation"></i>
             <div>${warnings.map(w => `<div>${_escapeHtml(w)}</div>`).join('')}</div>
           </div>`
        : '';

    const flaggedCount = _countFlagged();
    const mergedCount = _countMerged();
    const skippedCount = _skippedDuplicates.length;
    const cleanCount = Math.max(0, _records.length - _records.filter(_isRecordFlagged).length);
    const totalWarningsAndConflicts = warnings.length + _conflicts.length + _records.filter(r => r._nameGrounded === false || r._ungroundedAliases?.length > 0).length;

    const summaryStatsHtml = `
        <div class="vectfox-rr-stats-bar">
            <span class="vectfox-rr-stat-chip vectfox-rr-stat-clean"><i class="fa-solid fa-circle-check"></i> <strong>${cleanCount}</strong> clean</span>
            ${mergedCount > 0 ? `<span class="vectfox-rr-stat-chip vectfox-rr-stat-merged"><i class="fa-solid fa-code-merge"></i> <strong>${mergedCount}</strong> merged/updated</span>` : ''}
            ${skippedCount > 0 ? `<span class="vectfox-rr-stat-chip vectfox-rr-stat-skipped"><i class="fa-solid fa-filter"></i> <strong>${skippedCount}</strong> skipped duplicates</span>` : ''}
            ${totalWarningsAndConflicts > 0 ? `<span class="vectfox-rr-stat-chip vectfox-rr-stat-warn"><i class="fa-solid fa-triangle-exclamation"></i> <strong>${totalWarningsAndConflicts}</strong> warnings/conflicts</span>` : `<span class="vectfox-rr-stat-chip vectfox-rr-stat-clean">0 warnings/conflicts</span>`}
            ${_dedupStats?.vectorsReused ? `<span class="vectfox-rr-stat-chip" title="Embeddings computed for dedup are reused on save"><i class="fa-solid fa-bolt"></i> ${_dedupStats.vectorsReused} vectors cached</span>` : ''}
        </div>
    `;

    const retryBtnHtml = (_failedBatchIndices.length > 0 && _onRetryFailedBatches)
        ? `<button class="vectfox-btn vectfox-btn-secondary vectfox-rr-retry-failed" id="vectfox_rr_retry_failed">
               <i class="fa-solid fa-rotate-right"></i> Retry ${_failedBatchIndices.length} failed batch${_failedBatchIndices.length === 1 ? '' : 'es'}
           </button>`
        : '';

    const html = `
        <div id="vectfox_rr_modal" class="vectfox-modal">
            <div class="vectfox-modal-overlay"></div>
            <div class="vectfox-modal-content vectfox-rr-modal">
                <div class="vectfox-modal-header">
                    <h3><i class="fa-solid fa-wand-magic-sparkles"></i> Review Auto-Reformat — ${_escapeHtml(sourceName)}</h3>
                    <button class="vectfox-modal-close" id="vectfox_rr_close"><i class="fa-solid fa-times"></i></button>
                </div>
                <div class="vectfox-rr-body">
                    ${warningsHtml}
                    <div class="vectfox-rr-summary">
                        <span><strong id="vectfox_rr_count">${_records.length}</strong> entries ready from <strong>${_escapeHtml(sourceName)}</strong> (${_escapeHtml(contentType)})</span>
                        <button type="button" class="vectfox-btn vectfox-btn-secondary vectfox-rr-source-toggle" id="vectfox_rr_toggle_source">
                            <i class="fa-solid fa-file-lines"></i> View Original Source (${Math.round(_sourceText.length / 1024)} KB)
                        </button>
                    </div>
                    ${summaryStatsHtml}
                    <div class="vectfox-rr-toolbar">
                        <div class="vectfox-rr-pills">
                            <button type="button" class="vectfox-rr-pill ${_activeFilter === 'flagged' || _activeFilter === 'clean_summary' ? 'active' : ''}" data-filter="flagged">
                                Flagged &amp; Conflicts (${flaggedCount})
                            </button>
                            <button type="button" class="vectfox-rr-pill ${_activeFilter === 'merged' ? 'active' : ''}" data-filter="merged">
                                Merged &amp; Updates (${mergedCount})
                            </button>
                            <button type="button" class="vectfox-rr-pill ${_activeFilter === 'all' ? 'active' : ''}" data-filter="all">
                                All Entries (${_records.length})
                            </button>
                        </div>
                        <input type="search" id="vectfox_rr_search" class="vectfox-rr-search" placeholder="Search entries by name, alias, keyword, or body..." />
                    </div>
                    <div class="vectfox-rr-source-drawer" id="vectfox_rr_source_drawer" style="display:none;">
                        <div class="vectfox-rr-panel-title">Original source (read-only)</div>
                        <pre class="vectfox-rr-source-text" id="vectfox_rr_source_pre"></pre>
                    </div>
                    <div class="vectfox-rr-records-panel" id="vectfox_rr_records"></div>
                </div>
                <div class="vectfox-rr-footer">
                    <button class="vectfox-btn vectfox-btn-secondary" id="vectfox_rr_discard">
                        <i class="fa-solid fa-rotate-left"></i> Discard &amp; Chunk Manually
                    </button>
                    ${retryBtnHtml}
                    <button class="vectfox-btn vectfox-btn-secondary" id="vectfox_rr_rerun">
                        <i class="fa-solid fa-arrows-rotate"></i> Re-run Auto-Reformat
                    </button>
                    <button class="vectfox-btn vectfox-btn-primary" id="vectfox_rr_accept">
                        <i class="fa-solid fa-check"></i> Accept &amp; Continue
                    </button>
                </div>
            </div>
        </div>
    `;
    $('body').append(html);

    $('#vectfox_rr_modal').on('mousedown touchstart', function (e) { e.stopPropagation(); });
}

function _recordCardHtml(record) {
    const ungrounded = record._nameGrounded === false || (record._ungroundedAliases?.length > 0);
    const hasConflict = Boolean(record._contradictionNote);
    const isMerged = Boolean(record._dedupMerged);

    const conflictHtml = hasConflict
        ? `<div class="vectfox-rr-conflict-badge">
             <i class="fa-solid fa-scale-unbalanced"></i>
             <div><strong>Source Conflict:</strong> ${_escapeHtml(record._contradictionNote)}</div>
           </div>`
        : '';

    const mergedHtml = isMerged
        ? `<div class="vectfox-rr-merged-badge">
             <i class="fa-solid fa-code-merge"></i> Merged overlapping facts automatically during deduplication.
           </div>`
        : '';

    const warningHtml = ungrounded
        ? `<div class="vectfox-rr-hallucination-warning">
             <i class="fa-solid fa-triangle-exclamation"></i>
             ${record._nameGrounded === false ? `"${_escapeHtml(record.name)}" wasn't found in the source text — verify this wasn't invented.` : ''}
             ${record._ungroundedAliases?.length ? `Alias(es) not found in source: ${_escapeHtml(record._ungroundedAliases.join(', '))}.` : ''}
           </div>`
        : '';

    const keywordAdvisoryHtml = record._ungroundedKeywords?.length
        ? `<div class="vectfox-rr-keyword-advisory">
             <i class="fa-solid fa-circle-info"></i>
             Keyword(s) not closely matched in the source text (normal for inferred/thematic terms): ${_escapeHtml(record._ungroundedKeywords.join(', '))}.
           </div>`
        : '';

    return `
        <div class="vectfox-rr-card ${ungrounded || hasConflict ? 'vectfox-rr-card-flagged' : ''} ${record._editedInReview ? 'vectfox-rr-card-dirty' : ''}" data-id="${record._id}">
            <div class="vectfox-rr-card-header">
                <label class="checkbox_label">
                    <input type="checkbox" class="vectfox-rr-accept-toggle" ${record._accepted ? 'checked' : ''} />
                    <span>Keep this entry</span>
                </label>
                <select class="vectfox-rr-field vectfox-rr-entry-type" data-field="entry_type">
                    ${['character', 'organization', 'concept', 'location', 'item', 'event', 'other'].map(t =>
                        `<option value="${t}" ${t === record.entry_type ? 'selected' : ''}>${t}</option>`).join('')}
                </select>
            </div>
            ${conflictHtml}
            ${mergedHtml}
            ${warningHtml}
            ${keywordAdvisoryHtml}
            <div class="vectfox-rr-field-row">
                <label>Name</label>
                <input type="text" class="vectfox-rr-field" data-field="name" value="${_escapeHtml(record.name)}" />
            </div>
            <div class="vectfox-rr-field-row">
                <label>Aliases</label>
                <input type="text" class="vectfox-rr-field" data-field="aliases" value="${_escapeHtml(_csv(record.aliases))}" placeholder="comma-separated" />
            </div>
            <div class="vectfox-rr-field-row">
                <label>Affiliation</label>
                <input type="text" class="vectfox-rr-field" data-field="affiliation" value="${_escapeHtml(record.affiliation)}" />
            </div>
            <div class="vectfox-rr-field-row">
                <label>Relationships</label>
                <input type="text" class="vectfox-rr-field" data-field="relationships" value="${_escapeHtml(_relationshipsToCsv(record.relationships))}" placeholder="comma-separated, e.g. Solaris (is the mentor of)" />
            </div>
            <div class="vectfox-rr-field-row">
                <label>Keywords</label>
                <input type="text" class="vectfox-rr-field" data-field="keywords" value="${_escapeHtml(_csv(record.keywords))}" placeholder="comma-separated" />
            </div>
            <div class="vectfox-rr-field-row">
                <label class="checkbox_label" title="Stored with a [Hidden truth, not public knowledge] tag so the roleplay model knows characters don't know it">
                    <input type="checkbox" class="vectfox-rr-hidden-toggle" ${record.hidden ? 'checked' : ''} />
                    <span>Hidden truth (spoiler / secret)</span>
                </label>
            </div>
            <div class="vectfox-rr-field-row vectfox-rr-field-row-body">
                <label>Body</label>
                <textarea class="vectfox-rr-field" data-field="body" rows="4">${_escapeHtml(record.body)}</textarea>
            </div>
        </div>
    `;
}

function _existingUpdateCardHtml(upd) {
    const hasConflict = Boolean(upd.contradictionNote);
    return `
        <div class="vectfox-rr-card vectfox-rr-card-update ${hasConflict ? 'vectfox-rr-card-flagged' : ''}" data-update-id="${upd._updateId}">
            <div class="vectfox-rr-card-header">
                <label class="checkbox_label">
                    <input type="checkbox" class="vectfox-rr-update-toggle" ${upd._accepted ? 'checked' : ''} />
                    <span>Add to the stored entry in ${_escapeHtml(upd.collectionId)}. Off: keep as a new entry</span>
                </label>
                <span class="vectfox-rr-entry-type">${_escapeHtml(upd.action === 'update_existing' ? 'supersede' : 'merge')}</span>
            </div>
            ${hasConflict ? `<div class="vectfox-rr-conflict-badge"><i class="fa-solid fa-scale-unbalanced"></i> <div><strong>Source Conflict:</strong> ${_escapeHtml(upd.contradictionNote)}</div></div>` : ''}
            <div class="vectfox-rr-merged-badge">
                <i class="fa-solid fa-database"></i> Existing entry <strong>${_escapeHtml(upd.existingName)}</strong> ← new entry <strong>${_escapeHtml(upd.sourceEntryName || '')}</strong> (similarity ${(Number(upd.score || 0) * 100).toFixed(0)}%)
            </div>
            <div class="vectfox-rr-field-row vectfox-rr-field-row-body">
                <label>Updated Body</label>
                <textarea class="vectfox-rr-field vectfox-rr-update-body" rows="4">${_escapeHtml(upd.updatedEntry?.body || '')}</textarea>
            </div>
        </div>
    `;
}

function _matchesSearch(record, q) {
    if (!q) return true;
    const hay = [
        record.name,
        record.entry_type,
        record.affiliation,
        ...(Array.isArray(record.aliases) ? record.aliases : []),
        ...(Array.isArray(record.keywords) ? record.keywords : []),
        record.body,
        record._contradictionNote,
    ].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
}

function _renderRecords() {
    const container = $('#vectfox_rr_records');
    const q = _searchQuery.trim().toLowerCase();
    const acceptedCount = _records.filter(r => r._accepted).length;
    $('#vectfox_rr_count').text(`${acceptedCount}/${_records.length}`);

    // Clean-run banner when 0 flags exist and user hasn't typed a search or clicked All/Merged
    if (_activeFilter === 'clean_summary' && !q) {
        container.html(`
            <div class="vectfox-rr-clean-banner">
                <i class="fa-solid fa-circle-check"></i>
                <div>
                    <h4>All ${_records.length} entries look clean!</h4>
                    <p>Zero hallucination warnings, zero contradictions, and zero failed batches${_skippedDuplicates.length ? ` (${_skippedDuplicates.length} duplicate(s) automatically skipped)` : ''}.</p>
                    <p>Click <strong>Accept &amp; Continue</strong> below to finish immediately, or click <strong>All Entries (${_records.length})</strong> above to browse or edit individual cards.</p>
                </div>
            </div>
        `);
        return;
    }

    let filteredRecords = _records;
    let filteredUpdates = [];

    if (_activeFilter === 'flagged') {
        filteredRecords = _records.filter(_isRecordFlagged);
        filteredUpdates = _updates.filter(u => Boolean(u.contradictionNote));
    } else if (_activeFilter === 'merged') {
        filteredRecords = _records.filter(_isRecordMerged);
        filteredUpdates = _updates;
    }

    if (q) {
        filteredRecords = filteredRecords.filter(r => _matchesSearch(r, q));
        filteredUpdates = filteredUpdates.filter(u =>
            String(u.existingName || '').toLowerCase().includes(q)
            || String(u.updatedEntry?.body || '').toLowerCase().includes(q)
            || String(u.contradictionNote || '').toLowerCase().includes(q)
        );
    }

    if (filteredRecords.length === 0 && filteredUpdates.length === 0) {
        container.html(`
            <div class="vectfox-rr-empty">
                No entries match this filter${q ? ` for "${_escapeHtml(_searchQuery)}"` : ''}.
            </div>
        `);
        return;
    }

    const visibleRecords = filteredRecords.slice(0, _pageLimit);
    const remaining = filteredRecords.length - visibleRecords.length;

    const htmlParts = [];
    if (filteredUpdates.length > 0) {
        htmlParts.push(...filteredUpdates.map(_existingUpdateCardHtml));
    }
    htmlParts.push(...visibleRecords.map(_recordCardHtml));

    if (remaining > 0) {
        const nextBatch = Math.min(PAGE_SIZE, remaining);
        htmlParts.push(`
            <button type="button" class="vectfox-btn vectfox-btn-secondary vectfox-rr-load-more" id="vectfox_rr_load_more">
                Load ${nextBatch} more (${remaining} remaining)
            </button>
        `);
    }

    container.html(htmlParts.join(''));
    _bindCardHandlers();
}

/**
 * Syncs live edits from visible cards directly back into `_records` and `_updates`
 * so off-page cards (when paginated or filtered) are always preserved faithfully.
 */
function _bindCardHandlers() {
    $('#vectfox_rr_records .vectfox-rr-card[data-id]').each(function () {
        const card = $(this);
        const id = Number(card.data('id'));
        const rec = _records.find(r => r._id === id);
        if (!rec) return;

        card.find('.vectfox-rr-accept-toggle').on('change', function () {
            rec._accepted = $(this).prop('checked');
            const acceptedCount = _records.filter(r => r._accepted).length;
            $('#vectfox_rr_count').text(`${acceptedCount}/${_records.length}`);
        });

        card.find('.vectfox-rr-hidden-toggle').on('change', function () {
            rec.hidden = $(this).prop('checked');
            rec._editedInReview = true;
            card.addClass('vectfox-rr-card-dirty');
        });

        card.find('.vectfox-rr-field').on('input change', function () {
            const field = $(this).data('field');
            const val = $(this).val();
            if (field === 'entry_type') rec.entry_type = val;
            else if (field === 'name') rec.name = String(val || '').trim();
            else if (field === 'aliases') rec.aliases = _parseCsv(val);
            else if (field === 'affiliation') rec.affiliation = String(val || '').trim();
            else if (field === 'relationships') rec.relationships = _parseRelationshipsCsv(val);
            else if (field === 'keywords') rec.keywords = _parseCsv(val);
            else if (field === 'body') rec.body = String(val || '').trim();

            rec._editedInReview = true;
            card.addClass('vectfox-rr-card-dirty');
        });
    });

    $('#vectfox_rr_records .vectfox-rr-card-update[data-update-id]').each(function () {
        const card = $(this);
        const uid = Number(card.data('update-id'));
        const upd = _updates.find(u => u._updateId === uid);
        if (!upd) return;

        card.find('.vectfox-rr-update-toggle').on('change', function () {
            upd._accepted = $(this).prop('checked');
        });
        card.find('.vectfox-rr-update-body').on('input change', function () {
            if (upd.updatedEntry) upd.updatedEntry.body = String($(this).val() || '').trim();
            card.addClass('vectfox-rr-card-dirty');
        });
    });

    $('#vectfox_rr_load_more').off('click').on('click', () => {
        _pageLimit += PAGE_SIZE;
        _renderRecords();
    });
}

function _bindEvents() {
    $('#vectfox_rr_close, #vectfox_rr_discard').off('click').on('click', () => {
        closeReformatReview();
        _onDiscard?.();
    });

    $('#vectfox_rr_rerun').off('click').on('click', () => {
        closeReformatReview();
        _onRerun?.();
    });

    $('#vectfox_rr_retry_failed').off('click').on('click', () => {
        closeReformatReview();
        _onRetryFailedBatches?.();
    });

    $('#vectfox_rr_toggle_source').off('click').on('click', () => {
        const drawer = $('#vectfox_rr_source_drawer');
        const opening = !drawer.is(':visible');
        if (opening && !_sourceRendered) {
            $('#vectfox_rr_source_pre').text(_sourceText);
            _sourceRendered = true;
        }
        drawer.slideToggle(150);
    });

    $('.vectfox-rr-pill').off('click').on('click', function () {
        const filter = $(this).data('filter');
        $('.vectfox-rr-pill').removeClass('active');
        $(this).addClass('active');
        _activeFilter = filter === 'flagged' && _countFlagged() === 0 && _records.length > 20 ? 'clean_summary' : filter;
        _pageLimit = PAGE_SIZE;
        _renderRecords();
    });

    $('#vectfox_rr_search').off('input').on('input', function () {
        _searchQuery = String($(this).val() || '');
        if (_searchQuery.trim() && _activeFilter === 'clean_summary') {
            _activeFilter = 'all';
            $('.vectfox-rr-pill').removeClass('active');
            $('.vectfox-rr-pill[data-filter="all"]').addClass('active');
        }
        _pageLimit = PAGE_SIZE;
        _renderRecords();
    });

    $('#vectfox_rr_accept').off('click').on('click', () => {
        const accepted = _records.filter(r => r._accepted && r.name && r.body);
        const acceptedUpdates = _updates.filter(u => u._accepted && u.updatedEntry?.body);
        accepted.push(..._updates.filter(u => !acceptedUpdates.includes(u)).map(u => u.sourceEntry));

        if (accepted.length === 0 && acceptedUpdates.length === 0) {
            toastr.warning('No entries were kept — nothing to accept. Check at least one entry, or use Discard.', 'VectFox');
            return;
        }

        closeReformatReview();
        _onAccept?.(accepted, acceptedUpdates);
    });
}
