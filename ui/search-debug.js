/**
 * ============================================================================
 * VectFox SEARCH DEBUG MODAL
 * ============================================================================
 * Shows what the last lorebook and document (ChunkBase) searches found, and why
 * each result was or wasn't injected. EventBase is not included.
 *
 * Everything from a chunk or a collection must go through esc(): it can come
 * from a downloaded page or an imported file.
 *
 * @author Kritblade
 * ============================================================================
 */

import StringUtils from '../utils/string-utils.js';
import { explainOutcome, getLastSearchDebug, getQueryHistory, summarizeExclusions } from '../core/search-debug-data.js';

// The entry the window shows: the last search, or one picked from the history.
let shownDebugData = null;

const esc = value => StringUtils.escapeHtml(String(value ?? ''));

// ============================================================================
// MODAL UI
// ============================================================================

/**
 * Opens the search debug modal
 */
export function openSearchDebugModal() {
    shownDebugData = getLastSearchDebug();
    if (!shownDebugData) {
        toastr.info('No lorebook or document search yet. Send a message first. Chat memories (EventBase) are not shown here.', 'VectFox');
        return;
    }

    // Remove existing modal
    $('#VectFox_search_debug_modal').remove();

    const html = createModalHtml(shownDebugData);
    $('body').append(html);

    bindEvents();
    $('#VectFox_search_debug_modal').fadeIn(200);
}

/**
 * Closes the search debug modal
 */
export function closeSearchDebugModal() {
    $('#VectFox_search_debug_modal').fadeOut(200, function() {
        $(this).remove();
    });
}

/**
 * Creates the modal HTML
 * @param {SearchDebugData} data
 * @param {number} historyIndex - Which history entry to show (0 = most recent)
 * @returns {string}
 */
function createModalHtml(data, historyIndex = 0) {
    const timeAgo = getTimeAgo(data.timestamp);
    const queryPreview = data.query.length > 100
        ? data.query.substring(0, 100) + '...'
        : data.query;

    // Build history tabs
    const sourceLabel = (source) => source === 'lorebook-wi' ? 'Lorebook WI' : 'ChunkBase';
    const sourceAbbrev = (source) => source === 'lorebook-wi' ? 'WI' : 'CB';
    const historyTabs = getQueryHistory().length > 1 ? `
        <div class="vectfox-debug-history-tabs">
            ${getQueryHistory().map((q, idx) => {
                const isActive = idx === historyIndex;
                const injectedCount = q.stages.injected?.length || 0;
                const statusClass = injectedCount > 0 ? 'tab-success' : 'tab-empty';
                return `
                    <button class="vectfox-debug-history-tab ${isActive ? 'active' : ''} ${statusClass}"
                            data-history-index="${idx}"
                            title="[${sourceLabel(q.source)}, ${getTimeAgo(q.timestamp)}] ${StringUtils.escapeHtml(q.query.substring(0, 100))}">
                        <span class="tab-source" title="${sourceLabel(q.source)}">${sourceAbbrev(q.source)}</span>
                        <span class="tab-num">#${idx + 1}</span>
                        <span class="tab-injected">${injectedCount}</span>
                    </button>
                `;
            }).join('')}
        </div>
    ` : '';

    return `
        <div id="VectFox_search_debug_modal" class="vectfox-modal" style="display: none;">
            <div class="vectfox-modal-overlay"></div>
            <div class="vectfox-modal-content vectfox-search-debug-content">
                <!-- Header -->
                <div class="vectfox-modal-header">
                    <h3><i class="fa-solid fa-magnifying-glass-chart"></i> Last Search</h3>
                    <button class="vectfox-debug-copy-btn" id="VectFox_copy_diagnostic" title="Copy diagnostic dump">
                        <i class="fa-solid fa-copy"></i> Copy Debug
                    </button>
                    <button class="vectfox-modal-close" id="VectFox_search_debug_close">✕</button>
                </div>

                <!-- History Tabs -->
                ${historyTabs}

                <!-- Body -->
                <div class="vectfox-modal-body vectfox-search-debug-body">
                    <small>Why lorebook entries and document chunks were or weren't injected. Chat memories (EventBase) are not shown here.</small>

                    <!-- Query Info Card (Clickable to expand) -->
                    <div class="vectfox-debug-card vectfox-debug-query-card" id="VectFox_query_card">
                        <div class="vectfox-debug-card-header vectfox-debug-clickable" id="VectFox_query_header">
                            <i class="fa-solid fa-magnifying-glass"></i>
                            <span>Query</span>
                            <span class="vectfox-debug-pipeline-source" title="Which VectFox pipeline produced this">${sourceLabel(data.source)}${data.dryRun ? ' · Query Tester' : ''}</span>
                            <span class="vectfox-debug-timestamp">${timeAgo}</span>
                            <i class="fa-solid fa-chevron-down vectfox-debug-expand-icon"></i>
                        </div>
                        <div class="vectfox-debug-card-body">
                            <div class="vectfox-debug-query-preview">${StringUtils.escapeHtml(queryPreview)}</div>
                            <div class="vectfox-debug-query-full" style="display: none;">
                                <pre>${StringUtils.escapeHtml(data.query)}</pre>
                            </div>
                        </div>
                    </div>

                    <!-- Pipeline Overview -->
                    <div class="vectfox-debug-pipeline">
                        <div class="vectfox-debug-pipeline-title">
                            <i class="fa-solid fa-diagram-project"></i>
                            Steps
                        </div>
                        <div class="vectfox-debug-pipeline-stages">
                            ${createPipelineStage('Vector Search', data.stages.initial.length, data.stages.initial.length, 'fa-database', 'primary', false)}
                            <div class="vectfox-debug-pipeline-arrow">→</div>
                            ${createKeywordBoostStage(data)}
                            <div class="vectfox-debug-pipeline-arrow">→</div>
                            ${createPipelineStage('Threshold', data.stages.afterThreshold.length, data.stages.initial.length, 'fa-filter', 'info', false)}
                            <div class="vectfox-debug-pipeline-arrow">→</div>
                            ${createPipelineStage('Conditions', data.stages.afterConditions.length, data.stages.afterThreshold.length, 'fa-code-branch', 'secondary', false)}
                            <div class="vectfox-debug-pipeline-arrow">→</div>
                            ${createPipelineStage('Injected', data.stages.injected.length, data.stages.afterConditions.length, 'fa-syringe', 'success', false)}
                        </div>
                    </div>

                    <!-- Settings Used -->
                    <div class="vectfox-debug-card vectfox-debug-settings">
                        <div class="vectfox-debug-card-header">
                            <i class="fa-solid fa-gear"></i>
                            <span>Settings Used</span>
                        </div>
                        <div class="vectfox-debug-card-body">
                            <div class="vectfox-debug-settings-grid">
                                <div class="vectfox-debug-setting">
                                    <span class="vectfox-debug-setting-label">Threshold</span>
                                    <span class="vectfox-debug-setting-value">${data.settings.threshold || 'Off'}</span>
                                </div>
                                <div class="vectfox-debug-setting">
                                    <span class="vectfox-debug-setting-label">Top K</span>
                                    <span class="vectfox-debug-setting-value">${data.settings.topK ?? 'N/A'}</span>
                                </div>
                                <div class="vectfox-debug-setting">
                                    <span class="vectfox-debug-setting-label">Collection</span>
                                    <span class="vectfox-debug-setting-value vectfox-debug-setting-mono">${esc(data.collectionId || 'Unknown')}</span>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- Chunks by Stage -->
                    <div class="vectfox-debug-card">
                        <div class="vectfox-debug-card-header">
                            <i class="fa-solid fa-layer-group"></i>
                            <span>Chunks by Stage</span>
                        </div>
                        <div class="vectfox-debug-card-body">
                            <!-- Stage Tabs -->
                            <div class="vectfox-debug-stage-tabs">
                                <button class="vectfox-debug-stage-tab active" data-stage="initial">
                                    Initial (${data.stages.initial.length})
                                </button>
                                <button class="vectfox-debug-stage-tab" data-stage="afterConditions">
                                    After Conditions (${data.stages.afterConditions.length})
                                </button>
                                <button class="vectfox-debug-stage-tab" data-stage="injected">
                                    Injected (${data.stages.injected.length})
                                </button>
                            </div>

                            <!-- Stage Content -->
                            <div class="vectfox-debug-stage-content" id="VectFox_debug_stage_content">
                                ${renderStageChunks(data.stages.initial, 'initial', data)}
                            </div>
                        </div>
                    </div>

                    <!-- Critical Failure Alert (0 injected) -->
                    ${renderCriticalFailure(data)}

                    <!-- Injection Verification (proof it actually happened) -->
                    ${renderInjectionVerification(data)}

                    <!-- Excluded Chunks Analysis -->
                    ${renderExcludedAnalysis(data)}

                    <!-- Developer Trace Log -->
                    ${renderTraceLog(data)}

                    <!-- Per-Chunk Fate Tracking -->
                    ${renderChunkFates(data)}

                </div>
            </div>
        </div>
    `;
}

/**
 * Creates a pipeline stage box
 * @param {string} label - Stage name
 * @param {number} count - Chunks remaining after this stage
 * @param {number} fromCount - Chunks that entered this stage
 * @param {string} icon - FontAwesome icon class
 * @param {string} colorClass - CSS color class
 * @param {boolean} disabled - Whether this stage is disabled/inactive
 */
function createPipelineStage(label, count, fromCount, icon, colorClass, disabled = false) {
    // Only show loss if this stage actually received chunks AND lost some
    const lost = (fromCount > 0 && count < fromCount) ? fromCount - count : 0;
    const disabledClass = disabled ? 'vectfox-debug-stage-disabled' : '';

    return `
        <div class="vectfox-debug-pipeline-stage vectfox-debug-stage-${colorClass} ${disabledClass}">
            <div class="vectfox-debug-stage-icon">
                <i class="fa-solid ${icon}"></i>
            </div>
            <div class="vectfox-debug-stage-count">${count}</div>
            <div class="vectfox-debug-stage-label">${label}${disabled ? ' (off)' : ''}</div>
            ${lost > 0 ? `<div class="vectfox-debug-stage-lost">-${lost}</div>` : ''}
        </div>
    `;
}

/**
 * Creates the keyword boost pipeline stage
 * Shows how many chunks had keywords matched
 */
function createKeywordBoostStage(data) {
    // Lorebook entries are boosted as copies, after the threshold.
    const chunks = data.source === 'lorebook-wi' ? data.stages.afterConditions : data.stages.initial;
    const boostedCount = chunks.filter(c => c.keywordMatched || c.keywordBoosted || (c.keywordBoost && c.keywordBoost > 1)).length;

    // Count total matched query keywords across all chunks
    const totalMatchedQueryKeywords = chunks.reduce((sum, c) => {
        return sum + (c.matchedQueryKeywords?.length || 0);
    }, 0);

    // Show total matched keywords as the badge
    const badge = totalMatchedQueryKeywords > 0
        ? `<div class="vectfox-debug-stage-boost">🔑${totalMatchedQueryKeywords}</div>`
        : '';

    return `
        <div class="vectfox-debug-pipeline-stage vectfox-debug-stage-keyword">
            <div class="vectfox-debug-stage-icon">
                <i class="fa-solid fa-tags"></i>
            </div>
            <div class="vectfox-debug-stage-count">${boostedCount}</div>
            <div class="vectfox-debug-stage-label">Keywords</div>
            ${badge}
        </div>
    `;
}

/**
 * Renders chunks for a specific stage
 */
function renderStageChunks(chunks, stageName, data) {
    if (!chunks || chunks.length === 0) {
        return `
            <div class="vectfox-debug-empty">
                <i class="fa-solid fa-inbox"></i>
                <p>No chunks at this stage</p>
            </div>
        `;
    }

    let html = '<div class="vectfox-debug-chunks-list">';

    chunks.forEach((chunk, idx) => {
        const textPreview = chunk.text
            ? (chunk.text.length > 80 ? chunk.text.substring(0, 80) + '...' : chunk.text)
            : '(text not found)';

        const hasMoreText = chunk.text && chunk.text.length > 80;

        const scoreClass = getScoreClass(chunk.score);

        // Show matched query keywords badge
        const keywordMatchInfo = chunk.matchedQueryKeywords && chunk.matchedQueryKeywords.length > 0
            ? `<span class="vectfox-debug-keyword-match-badge" title="Matched query keywords: ${esc(chunk.matchedQueryKeywords.join(', '))}">
                   🔑 ${chunk.matchedQueryKeywords.length} keyword${chunk.matchedQueryKeywords.length > 1 ? 's' : ''}
               </span>`
            : '';

        // Build score breakdown showing the math
        const scoreBreakdown = buildScoreBreakdown(chunk);

        // Check if this chunk was excluded in later stages
        const outcome = explainOutcome(data, chunk);
        const wasExcluded = outcome.injected ? '' : esc(outcome.reason);

        // Build score display - hybrid vs standard
        const isHybrid = chunk.hybridSearch || (chunk.vectorScore !== undefined && chunk.textScore !== undefined);
        let scoreDisplay;
        if (isHybrid) {
            const isRRF = chunk.fusionMethod === 'rrf';

            // RRF scores are small (0.014), but original vector/text scores are still percentages
            if (isRRF) {
                // Final RRF score is raw decimal, but vector/text are still percentages
                const finalScore = (chunk.score || 0).toFixed(4);
                const vectorPct = ((chunk.vectorScore || 0) * 100).toFixed(0);
                const textPct = ((chunk.textScore || 0) * 100).toFixed(0);
                scoreDisplay = `
                    <span class="vectfox-debug-chunk-score-hybrid">
                        <span class="vectfox-score-main ${scoreClass}">${finalScore}</span>
                        <span class="vectfox-score-mini">
                            <span class="vectfox-mini-vector" title="Semantic similarity (Qdrant cosine)">🔷${vectorPct}%</span>
                            <span class="vectfox-mini-text" title="Keyword match score">📝${textPct}%</span>
                        </span>
                    </span>`;
            } else {
                // Show as percentages for weighted fusion
                const finalPct = ((chunk.score || 0) * 100).toFixed(1);
                const vectorPct = ((chunk.vectorScore || 0) * 100).toFixed(0);
                const textPct = ((chunk.textScore || 0) * 100).toFixed(0);
                scoreDisplay = `
                    <span class="vectfox-debug-chunk-score-hybrid">
                        <span class="vectfox-score-main ${scoreClass}">${finalPct}%</span>
                        <span class="vectfox-score-mini">
                            <span class="vectfox-mini-vector" title="Semantic similarity">🔷${vectorPct}%</span>
                            <span class="vectfox-mini-text" title="Keyword match">📝${textPct}%</span>
                        </span>
                    </span>`;
            }
        } else if (!hasScore(chunk)) {
            scoreDisplay = '<span class="vectfox-debug-chunk-score" title="Not searched for, or the backend reports no scores">no score</span>';
        } else {
            scoreDisplay = `<span class="vectfox-debug-chunk-score ${scoreClass}">${chunk.score.toFixed(3)}</span>`;
        }

        html += `
            <div class="vectfox-debug-chunk vectfox-debug-chunk-expandable ${wasExcluded ? 'vectfox-debug-chunk-excluded' : ''}" data-chunk-idx="${idx}">
                <div class="vectfox-debug-chunk-header">
                    <span class="vectfox-debug-chunk-rank">#${idx + 1}</span>
                    ${scoreDisplay}
                    ${keywordMatchInfo}
                    ${wasExcluded ? `<span class="vectfox-debug-excluded-badge">${wasExcluded}</span>` : ''}
                    <i class="fa-solid fa-chevron-down vectfox-debug-chunk-expand-icon"></i>
                </div>
                ${scoreBreakdown}
                <div class="vectfox-debug-chunk-text-preview">${StringUtils.escapeHtml(textPreview)}</div>

                <!-- Expanded content (hidden by default) -->
                <div class="vectfox-debug-chunk-expanded" style="display: none;">
                    <div class="vectfox-debug-chunk-fulltext">
                        <div class="vectfox-debug-chunk-fulltext-label">Full Text:</div>
                        <pre>${StringUtils.escapeHtml(chunk.text || '(no text)')}</pre>
                    </div>
                    <div class="vectfox-debug-chunk-meta-full">
                        <div class="vectfox-debug-meta-grid">
                            <div class="vectfox-debug-meta-item">
                                <span class="meta-label">Hash</span>
                                <span class="meta-value">${esc(chunk.hash)}</span>
                            </div>
                            ${chunk.index !== undefined ? `
                            <div class="vectfox-debug-meta-item">
                                <span class="meta-label">Message #</span>
                                <span class="meta-value">${esc(chunk.index)}</span>
                            </div>` : ''}
                            ${chunk.collection || chunk.collectionId ? `
                            <div class="vectfox-debug-meta-item">
                                <span class="meta-label">Collection</span>
                                <span class="meta-value">${esc(chunk.collection || chunk.collectionId)}</span>
                            </div>` : ''}
                            ${chunk.metadata?.keywords?.length ? `
                            <div class="vectfox-debug-meta-item">
                                <span class="meta-label">Keywords</span>
                                <span class="meta-value">${esc(chunk.metadata.keywords.map(k => typeof k === 'object' ? `${k.text}(${k.weight}x)` : k).join(', '))}</span>
                            </div>` : ''}
                            ${chunk.matchedQueryKeywords?.length ? `
                            <div class="vectfox-debug-meta-item">
                                <span class="meta-label">Matched Query Keywords</span>
                                <span class="meta-value vectfox-matched-keywords">${esc(chunk.matchedQueryKeywords.join(', '))}</span>
                            </div>` : ''}
                            ${chunk.vectorRank !== undefined ? `
                            <div class="vectfox-debug-meta-item">
                                <span class="meta-label">Vector Rank</span>
                                <span class="meta-value">#${chunk.vectorRank}</span>
                            </div>` : ''}
                            ${chunk.keywordRank !== undefined && chunk.keywordRank !== Infinity ? `
                            <div class="vectfox-debug-meta-item">
                                <span class="meta-label">Keyword Rank</span>
                                <span class="meta-value">#${chunk.keywordRank}</span>
                            </div>` : ''}
                            ${Number.isFinite(chunk.matchedKeywords) ? `
                            <div class="vectfox-debug-meta-item">
                                <span class="meta-label">Keywords Matched</span>
                                <span class="meta-value">${chunk.matchedKeywords} keyword${chunk.matchedKeywords !== 1 ? 's' : ''}</span>
                            </div>` : ''}
                            ${chunk.fusionMethod ? `
                            <div class="vectfox-debug-meta-item">
                                <span class="meta-label">Fusion Method</span>
                                <span class="meta-value">${esc(chunk.fusionMethod).toUpperCase()}</span>
                            </div>` : ''}
                        </div>
                    </div>
                </div>

                <!-- Collapsed meta (shown when collapsed) -->
                <div class="vectfox-debug-chunk-meta">
                    <span>Hash: ${esc(String(chunk.hash).substring(0, 12))}</span>
                    ${chunk.index ? `<span>Msg #${esc(chunk.index)}</span>` : ''}
                    ${hasMoreText ? `<span class="vectfox-debug-click-hint">Click to expand</span>` : ''}
                </div>
            </div>
        `;
    });

    html += '</div>';
    return html;
}

/** Standard without the plugin reports no scores; linked chunks were not searched for. */
function hasScore(chunk) {
    return Boolean(chunk.metadata?.score || chunk.expandedFromSummary);
}

/**
 * Builds a score breakdown showing the math behind the final score
 * For hybrid search: shows vector and text scores separately
 */
function buildScoreBreakdown(chunk) {
    // Check if this is a hybrid search result
    const isHybridSearch = chunk.hybridSearch || (chunk.vectorScore !== undefined && chunk.textScore !== undefined);

    if (isHybridSearch) {
        // Hybrid search breakdown - show vector and text scores
        const fusionMethod = chunk.fusionMethod || 'rrf';
        const isRRF = fusionMethod === 'rrf';
        const hasTextMatch = (chunk.textScore || 0) > 0.01;

        const matchIndicator = hasTextMatch
            ? '<span class="vectfox-score-good" title="Both semantic and keyword match">✓</span>'
            : '<span class="vectfox-score-warning" title="No keyword match - semantic only">⚠️</span>';

        // RRF final score is raw, but vector/text scores are still percentages (from Qdrant)
        let vectorDisplay, textDisplay, finalDisplay;
        if (isRRF) {
            vectorDisplay = ((chunk.vectorScore || 0) * 100).toFixed(0) + '%';  // Qdrant cosine
            textDisplay = ((chunk.textScore || 0) * 100).toFixed(0) + '%';     // Keyword match
            finalDisplay = (chunk.score || 0).toFixed(4);                      // RRF fusion
        } else {
            vectorDisplay = ((chunk.vectorScore || 0) * 100).toFixed(0) + '%';
            textDisplay = ((chunk.textScore || 0) * 100).toFixed(0) + '%';
            finalDisplay = ((chunk.score || 0) * 100).toFixed(1) + '%';
        }

        return `<div class="vectfox-debug-score-breakdown vectfox-hybrid-breakdown">
            <div class="vectfox-hybrid-scores">
                <span class="vectfox-score-vector-badge" title="Semantic similarity">🔷 Vector: ${vectorDisplay}</span>
                <span class="vectfox-score-text-badge" title="Keyword/BM25 match">📝 Text: ${textDisplay}</span>
                ${matchIndicator}
            </div>
            <div class="vectfox-score-math">
                <span class="vectfox-score-fusion">${esc(fusionMethod).toUpperCase()}</span>
                <span class="vectfox-score-operator">→</span>
                <span class="vectfox-score-final">${finalDisplay}</span>
            </div>
        </div>`;
    }

    if (!hasScore(chunk)) return '';
    const searchScore = chunk.originalScore ?? chunk.score;
    const bonus = chunk.score - searchScore;
    const math = bonus > 0.0005
        ? `Search ${searchScore.toFixed(3)} + ${chunk.softLinked ? 'keywords and links' : 'keywords'} ${bonus.toFixed(3)} = ${chunk.score.toFixed(3)}`
        : `Search: ${chunk.score.toFixed(3)}`;
    return `<div class="vectfox-debug-score-breakdown"><span class="vectfox-score-math">${math}</span></div>`;
}

/**
 * Renders injection verification card - proof that injection actually happened
 */
function renderInjectionVerification(data) {
    // Only show if there were injected chunks
    if (!data.injection || data.stages.injected.length === 0) {
        return '';
    }

    const { verified, text, position, depth, charCount } = data.injection;
    const { dryRun } = data;
    const statusClass = verified ? 'vectfox-verification-success' : 'vectfox-verification-failed';
    const statusIcon = verified ? 'fa-circle-check' : 'fa-circle-xmark';
    const statusText = dryRun ? 'TEST ONLY, NOT INJECTED' : verified ? 'VERIFIED' : 'VERIFICATION FAILED';

    // Position label
    const positionLabels = {
        0: 'After Main Prompt',
        1: 'In-chat @ Depth',
        2: 'Before Main Prompt',
    };
    const positionLabel = positionLabels[position] || `Position ${position}`;

    return `
        <div class="vectfox-debug-card vectfox-debug-verification ${statusClass}">
            <div class="vectfox-debug-card-header vectfox-debug-clickable" id="VectFox_verification_header">
                <i class="fa-solid ${statusIcon}"></i>
                <span>Injection Verification</span>
                <span class="vectfox-verification-badge ${statusClass}">${statusText}</span>
                <i class="fa-solid fa-chevron-down vectfox-debug-expand-icon"></i>
            </div>
            <div class="vectfox-debug-card-body">
                <div class="vectfox-verification-summary">
                    <div class="vectfox-verification-stat">
                        <span class="stat-label">Position</span>
                        <span class="stat-value">${positionLabel}</span>
                    </div>
                    <div class="vectfox-verification-stat">
                        <span class="stat-label">Depth</span>
                        <span class="stat-value">${depth}</span>
                    </div>
                    <div class="vectfox-verification-stat">
                        <span class="stat-label">Characters</span>
                        <span class="stat-value">${charCount.toLocaleString()}</span>
                    </div>
                </div>
                <div class="vectfox-verification-text-wrapper" style="display: none;">
                    <div class="vectfox-verification-text-label">${dryRun ? 'Text that would be injected:' : 'Actual Injected Text:'}</div>
                    <pre class="vectfox-verification-text">${StringUtils.escapeHtml(text)}</pre>
                </div>
            </div>
        </div>
    `;
}

/** Shown when nothing was injected: what stopped each result, and what to change. */
function renderCriticalFailure(data) {
    if (data.stages.injected.length > 0) return '';

    const found = data.stages.initial.length;
    const steps = diagnosePipeline(data);
    return `
        <div class="vectfox-debug-critical-failure">
            <div class="vectfox-debug-critical-header">
                <div class="vectfox-debug-critical-icon">
                    <i class="fa-solid fa-triangle-exclamation"></i>
                </div>
                <div>
                    <div class="vectfox-debug-critical-title">Nothing Injected</div>
                    <div class="vectfox-debug-critical-subtitle">${found === 0 ? 'The search returned no results' : `${found} found, none injected`}</div>
                </div>
            </div>
            <div class="vectfox-debug-diagnosis">
                ${steps.map(({ detail, fix }, idx) => `
                    <div class="vectfox-debug-diagnosis-item is-cause">
                        <div class="vectfox-debug-diagnosis-number">${idx + 1}</div>
                        <div class="vectfox-debug-diagnosis-content">
                            <div class="vectfox-debug-diagnosis-label">${esc(detail)}</div>
                            ${fix ? `<div class="vectfox-debug-diagnosis-fix">${esc(fix)}</div>` : ''}
                        </div>
                    </div>
                `).join('')}
            </div>
        </div>
    `;
}

const FIXES = {
    threshold: 'Lower the relevance threshold if these results look useful.',
    conditions: 'Check the activation conditions on these entries in the Entry Viewer.',
};

/** @returns {Array<{detail: string, fix?: string}>} Why nothing was injected, most frequent reason first */
function diagnosePipeline(data) {
    if (data.stages.initial.length === 0) {
        const threshold = data.settings.threshold > 0
            ? ` The search itself can also leave out results below the threshold of ${data.settings.threshold}.` : '';
        return [{
            detail: `No matches in ${data.collectionId || 'any collection'}`,
            fix: `Check in the Database Browser that the collection has content and is active for this chat.${threshold}`,
        }];
    }
    return summarizeExclusions(data).map(({ stage, reason, count }) => ({
        detail: `${count} × ${reason}`,
        fix: /already in current chat/i.test(reason)
            ? 'This is normal: the text is still in your recent messages.'
            : FIXES[stage],
    }));
}

/**
 * Truncates text to specified length with ellipsis
 */
function truncateText(text, maxLength) {
    if (!text) return '(no text)';
    if (text.length <= maxLength) return text;
    return text.substring(0, maxLength) + '...';
}

/**
 * Lists why results were left out, when others were injected
 */
function renderExcludedAnalysis(data) {
    const reasons = summarizeExclusions(data);
    if (reasons.length === 0 || data.stages.injected.length === 0) return '';

    return `
        <div class="vectfox-debug-card vectfox-debug-exclusions">
            <div class="vectfox-debug-card-header">
                <i class="fa-solid fa-filter-circle-xmark"></i>
                <span>Left Out</span>
                <span class="vectfox-debug-exclusion-count">${reasons.reduce((sum, r) => sum + r.count, 0)}</span>
            </div>
            <div class="vectfox-debug-card-body">
                <div class="vectfox-debug-exclusion-categories">
                    ${reasons.map(({ reason, count }) => `
                        <div class="vectfox-debug-exclusion-category">
                            <div class="vectfox-debug-exclusion-info"><strong>${count}</strong> ${esc(reason)}</div>
                        </div>
                    `).join('')}
                </div>
            </div>
        </div>
    `;
}

/**
 * Gets CSS class for score value
 */
function getScoreClass(score) {
    if (score >= 0.7) return 'vectfox-debug-score-high';
    if (score >= 0.4) return 'vectfox-debug-score-medium';
    return 'vectfox-debug-score-low';
}

/**
 * Gets human-readable time ago string
 */
function getTimeAgo(timestamp) {
    const seconds = Math.floor((Date.now() - timestamp) / 1000);

    if (seconds < 60) return 'Just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    return new Date(timestamp).toLocaleString();
}

// ============================================================================
// DEVELOPER TRACE LOG
// ============================================================================

/**
 * Renders the full trace log for debugging
 */
function renderTraceLog(data) {
    if (!data.trace || data.trace.length === 0) {
        return '';
    }

    const startTime = data.trace[0]?.time || data.timestamp;

    return `
        <div class="vectfox-debug-card vectfox-debug-trace">
            <div class="vectfox-debug-card-header">
                <i class="fa-solid fa-terminal"></i>
                <span>Pipeline Trace Log</span>
                <button class="vectfox-debug-toggle-btn" id="VectFox_toggle_trace">
                    <i class="fa-solid fa-chevron-down"></i>
                </button>
            </div>
            <div class="vectfox-debug-card-body vectfox-debug-trace-body" id="VectFox_trace_body" style="display: none;">
                <div class="vectfox-debug-trace-list">
                    ${data.trace.map(entry => {
                        const relTime = entry.time - startTime;
                        const stageClass = getStageClass(entry.stage);
                        const detailsJson = JSON.stringify(
                            Object.fromEntries(
                                Object.entries(entry).filter(([k]) => !['time', 'stage', 'action'].includes(k))
                            ),
                            null, 2
                        );

                        return `
                            <div class="vectfox-debug-trace-entry ${stageClass}">
                                <div class="vectfox-debug-trace-time">+${relTime}ms</div>
                                <div class="vectfox-debug-trace-stage">${entry.stage}</div>
                                <div class="vectfox-debug-trace-action">${StringUtils.escapeHtml(entry.action)}</div>
                                ${detailsJson !== '{}' ? `
                                    <pre class="vectfox-debug-trace-details">${StringUtils.escapeHtml(detailsJson)}</pre>
                                ` : ''}
                            </div>
                        `;
                    }).join('')}
                </div>
            </div>
        </div>
    `;
}

/**
 * Renders per-chunk fate tracking
 */
function renderChunkFates(data) {
    if (!data.chunkFates || Object.keys(data.chunkFates).length === 0) {
        return '';
    }

    const fates = Object.values(data.chunkFates);
    const dropped = fates.filter(f => f.finalFate === 'dropped');
    const injected = fates.filter(f => f.finalFate === 'injected');

    return `
        <div class="vectfox-debug-card vectfox-debug-fates">
            <div class="vectfox-debug-card-header">
                <i class="fa-solid fa-route"></i>
                <span>Chunk Fate Tracker</span>
                <span class="vectfox-debug-fate-summary">
                    <span class="vectfox-fate-injected">${injected.length} injected</span>
                    <span class="vectfox-fate-dropped">${dropped.length} dropped</span>
                </span>
                <button class="vectfox-debug-toggle-btn" id="VectFox_toggle_fates">
                    <i class="fa-solid fa-chevron-down"></i>
                </button>
            </div>
            <div class="vectfox-debug-card-body vectfox-debug-fates-body" id="VectFox_fates_body" style="display: none;">
                <div class="vectfox-debug-fates-list">
                    ${fates.map(fate => {
                        const isDropped = fate.finalFate === 'dropped';
                        const hashShort = truncateText(String(fate.hash), 40);
                        // Chunks already in the chat are 'skipped', which is not a final fate.
                        const isInjected = fate.finalFate === 'injected';

                        return `
                            <div class="vectfox-debug-fate-entry ${isInjected ? 'fate-injected' : 'fate-dropped'}">
                                <div class="vectfox-debug-fate-header">
                                    <span class="vectfox-debug-fate-hash" title="${esc(fate.hash)}">${esc(hashShort)}</span>
                                    <span class="vectfox-debug-fate-result ${isInjected ? 'result-injected' : 'result-dropped'}">
                                        ${isInjected ? '✓ Injected' : isDropped ? `✗ Dropped at ${esc(fate.droppedAt)}` : 'Not injected'}
                                    </span>
                                </div>
                                ${isDropped && fate.finalReason ? `
                                    <div class="vectfox-debug-fate-reason">${StringUtils.escapeHtml(fate.finalReason)}</div>
                                ` : ''}
                                <div class="vectfox-debug-fate-journey">
                                    ${fate.stages.map(s => `
                                        <span class="vectfox-fate-stage ${s.fate === 'dropped' ? 'stage-dropped' : s.fate === 'injected' ? 'stage-injected' : 'stage-passed'}">
                                            ${s.stage}${s.fate === 'dropped' ? ' ✗' : s.fate === 'injected' ? ' ✓' : ''}
                                        </span>
                                    `).join('<span class="vectfox-fate-arrow">→</span>')}
                                </div>
                            </div>
                        `;
                    }).join('')}
                </div>
            </div>
        </div>
    `;
}

/**
 * Gets CSS class for trace stage
 */
function getStageClass(stage) {
    const stageClasses = {
        'init': 'trace-init',
        'vector_search': 'trace-search',
        'threshold': 'trace-threshold',
        'conditions': 'trace-conditions',
        'injection': 'trace-injection',
        'final': 'trace-final'
    };
    return stageClasses[stage] || 'trace-default';
}

/**
 * Generates diagnostic dump for debugging
 */
function generateDiagnosticDump(data) {
    const d = data;
    const s = d.settings;
    const st = d.stages;

    // Chunk fates - readable format
    const fates = Object.values(d.chunkFates || {});
    const fatesSummary = fates.map(f => {
        const journey = f.stages.map(s => {
            const status = s.fate === 'passed' ? '✓' : s.fate === 'dropped' ? '✗' : '→';
            return `${s.stage}${status}`;
        }).join(' → ');
        const result = f.finalFate === 'dropped'
            ? `DROPPED at ${f.droppedAt}: ${f.finalReason || 'unknown'}`
            : f.finalFate === 'injected' ? 'INJECTED' : 'unknown';
        return `  [${String(f.hash).slice(0,10)}] ${journey}\n    Result: ${result}`;
    });

    // Trace - readable
    const startTime = d.trace?.[0]?.time || d.timestamp;
    const traceLines = (d.trace || []).map(t => {
        const ms = t.time - startTime;
        const details = Object.entries(t)
            .filter(([k]) => !['time', 'stage', 'action'].includes(k))
            .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
            .join(', ');
        return `  +${String(ms).padStart(4)}ms [${t.stage.padEnd(12)}] ${t.action}${details ? '\n           ' + details : ''}`;
    });

    // Injection info - skipped duplicates (chunks already in context)
    const skippedCount = d.stats?.skippedDuplicates || 0;
    const injectionInfo = skippedCount > 0
        ? `  ${skippedCount} chunks skipped (already in current chat context)`
        : '  No chunks skipped';

    // Build human-readable dump
    const dump = `VectFox DEBUG DUMP
${'='.repeat(50)}
Time: ${new Date(d.timestamp).toLocaleString()}
Collection: ${d.collectionId}

SETTINGS
  Threshold: ${s.threshold}
  Top K: ${s.topK}
  Chat Length: ${s.chatLength ?? 'unknown'} messages

PIPELINE RESULTS
  Vector Search: ${st.initial?.length || 0} chunks retrieved
  After Threshold: ${st.afterThreshold?.length || 0} passed (threshold: ${s.threshold})
  After Conditions: ${st.afterConditions?.length || 0} passed
  Final Injected: ${st.injected?.length || 0}

INITIAL SCORES (top 10)
  ${st.initial?.slice(0, 10).map((c, i) => {
      const parts = [`#${i+1}: ${c.score?.toFixed(3)}`];
      if (c.originalScore !== undefined && c.originalScore !== c.score) {
          parts.push(`(vector: ${c.originalScore?.toFixed(3)}`);
          if (c.keywordBoost && c.keywordBoost !== 1.0) {
              parts.push(`× ${c.keywordBoost?.toFixed(2)}x boost`);
          }
          parts.push(')');
      }
      if (c.matchedKeywordsWithWeights?.length > 0) {
          const kwStr = c.matchedKeywordsWithWeights.map(k =>
              k.weight !== 1.5 ? `${k.text}(${k.weight}x)` : k.text
          ).join(', ');
          parts.push(`[keywords: ${kwStr}]`);
      } else if (c.matchedKeywords?.length > 0) {
          parts.push(`[keywords: ${c.matchedKeywords.join(', ')}]`);
      }
      parts.push(`[${String(c.hash).slice(0,8)}]`);
      return parts.join(' ');
  }).join('\n  ') || 'none'}

INJECTION STATUS
${injectionInfo}
  Skipped: ${skippedCount} chunks (already in context)
  Injected: ${st.injected?.length || 0} chunks

CHUNK FATES
${fatesSummary.join('\n\n') || '  none'}

TRACE LOG
${traceLines.join('\n') || '  none'}

QUERY (full)
  ${d.query?.replace(/\n/g, '\n  ') || 'empty'}
${'='.repeat(50)}`;

    return dump;
}

/**
 * Copies diagnostic dump to clipboard
 */
async function copyDiagnosticDump() {
    if (!shownDebugData) {
        toastr.warning('No debug data available');
        return;
    }

    try {
        const dump = generateDiagnosticDump(shownDebugData);
        await navigator.clipboard.writeText(dump);
        toastr.success('Diagnostic dump copied to clipboard');
    } catch (err) {
        console.error('Failed to copy diagnostic:', err);
        toastr.error('Failed to copy to clipboard');
    }
}

// ============================================================================
// EVENT BINDING
// ============================================================================

function bindEvents() {
    // Close button
    $('#VectFox_search_debug_close').on('click', closeSearchDebugModal);

    // Copy diagnostic dump
    $('#VectFox_copy_diagnostic').on('click', copyDiagnosticDump);

    // Stop mousedown propagation (ST closes drawers on mousedown/touchstart)
    $('#VectFox_search_debug_modal').on('mousedown touchstart', function(e) {
        e.stopPropagation();
    });

    // Close on background click
    $('#VectFox_search_debug_modal').on('click', function(e) {
        if (e.target === this || $(e.target).hasClass('vectfox-modal-overlay')) {
            closeSearchDebugModal();
        }
    });

    // History tabs - switch between past queries
    $('.vectfox-debug-history-tab').on('click', function() {
        const historyIndex = parseInt($(this).data('history-index'));
        if (getQueryHistory()[historyIndex]) {
            shownDebugData = getQueryHistory()[historyIndex];
            // Refresh the modal content
            const newHtml = createModalHtml(shownDebugData, historyIndex);
            $('#VectFox_search_debug_modal').replaceWith(newHtml);
            $('#VectFox_search_debug_modal').show();
            bindEvents();
        }
    });

    // Query card expand/collapse
    $('#VectFox_query_header').on('click', function() {
        const $card = $(this).closest('.vectfox-debug-query-card');
        const $preview = $card.find('.vectfox-debug-query-preview');
        const $full = $card.find('.vectfox-debug-query-full');
        const $icon = $(this).find('.vectfox-debug-expand-icon');

        $preview.slideToggle(200);
        $full.slideToggle(200);
        $icon.toggleClass('fa-chevron-down fa-chevron-up');
    });

    // Verification card expand/collapse (shows actual injected text)
    $('#VectFox_verification_header').on('click', function() {
        const $card = $(this).closest('.vectfox-debug-verification');
        const $textWrapper = $card.find('.vectfox-verification-text-wrapper');
        const $icon = $(this).find('.vectfox-debug-expand-icon');

        $textWrapper.slideToggle(200);
        $icon.toggleClass('fa-chevron-down fa-chevron-up');
    });

    // Expandable chunks
    $(document).off('click.chunkExpand').on('click.chunkExpand', '.vectfox-debug-chunk-expandable', function(e) {
        // Don't trigger if clicking on a link or button inside
        if ($(e.target).is('a, button')) return;

        const $chunk = $(this);
        const $expanded = $chunk.find('.vectfox-debug-chunk-expanded');
        const $preview = $chunk.find('.vectfox-debug-chunk-text-preview');
        const $meta = $chunk.find('.vectfox-debug-chunk-meta');
        const $icon = $chunk.find('.vectfox-debug-chunk-expand-icon');

        $expanded.slideToggle(200);
        $preview.slideToggle(200);
        $meta.slideToggle(200);
        $icon.toggleClass('fa-chevron-down fa-chevron-up');
        $chunk.toggleClass('expanded');
    });

    // Stage tabs
    $('.vectfox-debug-stage-tab').on('click', function() {
        const stage = $(this).data('stage');
        $('.vectfox-debug-stage-tab').removeClass('active');
        $(this).addClass('active');

        const data = shownDebugData;
        if (data && data.stages[stage]) {
            $('#VectFox_debug_stage_content').html(
                renderStageChunks(data.stages[stage], stage, data)
            );
        }
    });

    // Toggle trace log
    $('#VectFox_toggle_trace').on('click', function() {
        $('#VectFox_trace_body').slideToggle();
        $(this).find('i').toggleClass('fa-chevron-down fa-chevron-up');
    });

    // Toggle chunk fates
    $('#VectFox_toggle_fates').on('click', function() {
        $('#VectFox_fates_body').slideToggle();
        $(this).find('i').toggleClass('fa-chevron-down fa-chevron-up');
    });
}

// ============================================================================
// EVENTBASE QUERY TESTER
// ============================================================================

/**
 * Opens the EventBase Query Tester modal.
 * The user types a test message, clicks Run, and sees the exact
 * <VectFoxMemory> block that would be injected for that message —
 * using all current settings (agentic mode, filters, locked collections).
 */
export function openQueryTestModal() {
    $('#VectFox_query_tester_modal').remove();

    const sectionStyle = 'display:flex; flex-direction:column; gap:4px; border-left:3px solid; padding-left:8px;';

    const html = `
        <div id="VectFox_query_tester_modal" class="vectfox-modal" style="display:none;">
            <div class="vectfox-modal-overlay"></div>
            <div class="vectfox-modal-content" style="max-width:700px; max-height:92vh; display:flex; flex-direction:column;">
                <div class="vectfox-modal-header">
                    <h3><i class="fa-solid fa-flask"></i> VectFox Query Tester</h3>
                    <button class="vectfox-modal-close" id="VectFox_qtester_close">✕</button>
                </div>
                <div class="vectfox-modal-body" style="padding:16px; display:flex; flex-direction:column; gap:10px; overflow-y:auto; flex:1 1 auto;">
                    <small style="color:var(--SmartThemeQuoteColor,#999);">
                        Dry-run all three pipelines (EventBase, ChunkBase, Lorebook WI) against a test message.
                        Uses your current settings and locked collections. Prompt injection is <b>not</b> affected.
                    </small>
                    <textarea id="VectFox_qtester_input"
                        class="text_pole"
                        placeholder="e.g. Do you remember how I rescued you?"
                        rows="3"
                        style="resize:vertical; width:100%; box-sizing:border-box;"></textarea>
                    <button id="VectFox_qtester_run" class="menu_button" style="align-self:flex-start;">
                        <i class="fa-solid fa-play"></i>&nbsp;Run All Pipelines
                    </button>
                    <div id="VectFox_qtester_status" style="display:none; color:var(--SmartThemeQuoteColor,#999); font-size:0.85em;">
                        <i class="fa-solid fa-spinner fa-spin"></i>&nbsp;Running retrieval…
                    </div>
                    <div id="VectFox_qtester_result" style="display:none; flex-direction:column; gap:14px;">
                        <div style="${sectionStyle} border-color:#4a9eff;">
                            <small style="font-weight:bold; color:#4a9eff;">EventBase <span id="VectFox_qtester_meta_eb" style="font-weight:normal; color:var(--SmartThemeQuoteColor,#999);"></span></small>
                            <textarea id="VectFox_qtester_output_eb" readonly rows="8"
                                style="width:100%; box-sizing:border-box; font-family:monospace; font-size:0.78em; resize:vertical; white-space:pre-wrap; overflow-wrap:break-word;"></textarea>
                        </div>
                        <div style="${sectionStyle} border-color:#4dbb6e;">
                            <small style="font-weight:bold; color:#4dbb6e;">ChunkBase <span id="VectFox_qtester_meta_cb" style="font-weight:normal; color:var(--SmartThemeQuoteColor,#999);"></span></small>
                            <textarea id="VectFox_qtester_output_cb" readonly rows="8"
                                style="width:100%; box-sizing:border-box; font-family:monospace; font-size:0.78em; resize:vertical; white-space:pre-wrap; overflow-wrap:break-word;"></textarea>
                        </div>
                        <div style="${sectionStyle} border-color:#b06fff;">
                            <small style="font-weight:bold; color:#b06fff;">Lorebook WI <span id="VectFox_qtester_meta_lb" style="font-weight:normal; color:var(--SmartThemeQuoteColor,#999);"></span></small>
                            <textarea id="VectFox_qtester_output_lb" readonly rows="8"
                                style="width:100%; box-sizing:border-box; font-family:monospace; font-size:0.78em; resize:vertical; white-space:pre-wrap; overflow-wrap:break-word;"></textarea>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;

    $('body').append(html);

    $('#VectFox_query_tester_modal').on('mousedown touchstart', e => e.stopPropagation());
    $('#VectFox_qtester_close').on('click', _closeQueryTester);
    $('#VectFox_query_tester_modal').on('click', function (e) {
        if (e.target === this) _closeQueryTester();
    });

    $('#VectFox_qtester_run').on('click', async function () {
        const testMessage = $('#VectFox_qtester_input').val().trim();
        if (!testMessage) {
            toastr.warning('Enter a test message first.', 'VectFox');
            return;
        }

        $('#VectFox_qtester_run').prop('disabled', true);
        $('#VectFox_qtester_status').show();
        $('#VectFox_qtester_result').hide().css('display', 'none');

        try {
            const [
                { extension_settings, getContext },
                { runEventBaseRetrieval },
                { rearrangeChat },
                { runLorebookWIDryRun },
            ] = await Promise.all([
                import('../../../../extensions.js'),
                import('../core/eventbase-workflow.js'),
                import('../core/chat-vectorization.js'),
                import('../core/world-info-integration.js'),
            ]);

            const settings = extension_settings.vectfox;
            const { chat } = getContext();

            const [ebResult, cbResult, lbResult] = await Promise.all([
                runEventBaseRetrieval({ chat, searchText: testMessage, settings, dryRun: true, testMessage }),
                rearrangeChat(chat, settings, 'normal', { dryRun: true, testMessage }),
                runLorebookWIDryRun({ chat, testMessage, settings }),
            ]);

            $('#VectFox_qtester_status').hide();

            // --- EventBase ---
            if (ebResult?.injectionText) {
                $('#VectFox_qtester_meta_eb').text(`— ${ebResult.eventCount ?? '?'} event(s) retrieved`);
                $('#VectFox_qtester_output_eb').val(ebResult.injectionText);
            } else {
                const locked = (ebResult?.lockedCollectionsCount ?? 0) + (ebResult?.archiveCollectionsCount ?? 0);
                $('#VectFox_qtester_meta_eb').text('— no results');
                $('#VectFox_qtester_output_eb').val(
                    locked === 0
                        ? '(no EventBase collections are locked to this chat)'
                        : `(searched ${locked} collection(s) — 0 events matched. Try a more specific query or lower the score threshold.)`
                );
            }

            // --- ChunkBase ---
            if (cbResult?.injectionText) {
                $('#VectFox_qtester_meta_cb').text(`— ${cbResult.chunkCount ?? '?'} chunk(s) retrieved`);
                $('#VectFox_qtester_output_cb').val(cbResult.injectionText);
            } else {
                const reason = cbResult?.noCollections ? 'no ChunkBase collections are enabled'
                    : cbResult?.noActive ? 'no collections passed activation filters'
                    : cbResult?.allDuplicates ? 'all chunks already in context (dedup)'
                    : '0 chunks matched the query';
                $('#VectFox_qtester_meta_cb').text('— no results');
                $('#VectFox_qtester_output_cb').val(`(${reason})`);
            }

            // --- Lorebook WI ---
            if (lbResult?.injectionText) {
                $('#VectFox_qtester_meta_lb').text(`— ${lbResult.entryCount ?? '?'} entry/entries retrieved`);
                $('#VectFox_qtester_output_lb').val(lbResult.injectionText);
            } else {
                const reason = lbResult?.disabled ? 'Lorebook WI is disabled in settings'
                    : lbResult?.noCollections ? 'no vectorized lorebook collections found'
                    : '0 entries matched the query';
                $('#VectFox_qtester_meta_lb').text('— no results');
                $('#VectFox_qtester_output_lb').val(`(${reason})`);
            }

            $('#VectFox_qtester_result').css('display', 'flex').show();
        } catch (err) {
            $('#VectFox_qtester_status').hide();
            console.error('[VectFox Query Tester]', err);
            toastr.error(`Retrieval failed: ${err.message}`, 'VectFox');
        } finally {
            $('#VectFox_qtester_run').prop('disabled', false);
        }
    });

    $('#VectFox_query_tester_modal').fadeIn(200);
    setTimeout(() => $('#VectFox_qtester_input').focus(), 250);
}

function _closeQueryTester() {
    $('#VectFox_query_tester_modal').fadeOut(200, function () { $(this).remove(); });
}
