/** What the "Last Search" window looks like. What it does is in ui/search-debug.js. */
import { explainOutcome, summarizeExclusions } from '../../core/search-debug-data.js';
import { esc, options, statsMarkup } from './form.js';

const isLorebook = data => data.source === 'lorebook-wi';
const shorten = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);
const facts = pairs => `<dl class="vf-facts">${pairs.filter(([, value]) => value !== undefined && value !== '').map(([name, value]) => `<dt>${name}</dt><dd>${esc(value)}</dd>`).join('')}</dl>`;

function timeAgo(timestamp) {
    const seconds = Math.floor((Date.now() - timestamp) / 1000);
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
    return new Date(timestamp).toLocaleString();
}

const FIXES = {
    threshold: 'Lower the relevance threshold if these look useful.',
    conditions: 'Check the rules of these entries in the entry editor.',
};

/** @returns {{ text: string, fix?: string }[]} Why results were not used, most frequent reason first */
function reasons(data) {
    if (data.stages.initial.length === 0) {
        const threshold = data.settings.threshold > 0 ? ` The search itself can also leave out results below the threshold of ${data.settings.threshold}.` : '';
        return [{ text: `No matches in ${data.collectionId || 'any collection'}`, fix: `Check in the Archive tab that the collection has entries and is used in this chat.${threshold}` }];
    }
    return summarizeExclusions(data).map(({ stage, reason, count }) => ({
        text: `${count} × ${reason}`,
        fix: /already in current chat/i.test(reason) ? 'This is normal: the text is still in your recent messages.' : FIXES[stage],
    }));
}

function reasonsMarkup(data) {
    const list = reasons(data);
    if (list.length === 0) return '';
    const items = list.map(({ text, fix }) => `<li>${esc(text)}${fix ? ` <span class="vf-note">${esc(fix)}</span>` : ''}</li>`).join('');
    return data.stages.injected.length === 0
        ? `<div class="vf-loaded" role="alert"><b>Nothing was used</b><ul>${items}</ul></div>`
        : `<h3>Left out</h3><ul class="vf-rows">${items}</ul>`;
}

/** Standard without the plugin reports no scores; linked chunks were not searched for. */
const hasScore = chunk => Boolean(chunk.metadata?.score || chunk.expandedFromSummary);
const isHybrid = chunk => chunk.hybridSearch || (chunk.vectorScore !== undefined && chunk.textScore !== undefined);
const percent = (value, digits = 0) => `${((value || 0) * 100).toFixed(digits)}%`;

/** The final score. RRF scores are ranks, about 0.014, so not a percentage. */
function scoreText(chunk) {
    if (isHybrid(chunk)) return (chunk.fusionMethod || 'rrf') === 'rrf' ? (chunk.score || 0).toFixed(4) : percent(chunk.score, 1);
    return hasScore(chunk) ? chunk.score.toFixed(3) : 'no score';
}

function scoreMath(chunk) {
    if (isHybrid(chunk) || !hasScore(chunk)) return undefined;
    const search = chunk.originalScore ?? chunk.score;
    const bonus = chunk.score - search;
    return bonus > 0.0005
        ? `Search ${search.toFixed(3)} + ${chunk.softLinked ? 'keywords and links' : 'keywords'} ${bonus.toFixed(3)} = ${chunk.score.toFixed(3)}` : undefined;
}

function resultMarkup(data, chunk, i) {
    const { injected, reason } = explainOutcome(data, chunk);
    const matched = chunk.matchedQueryKeywords ?? [];
    return `
        <details class="vf-result">
            <summary><b>${i + 1}</b> <span class="vf-score">${scoreText(chunk)}</span> <span class="${injected ? 'vf-warning' : 'vf-note'}">${injected ? 'Used' : esc(reason)}</span>
                <span class="vf-result-text">${esc(shorten(chunk.text || '(text not found)', 140))}</span></summary>
            <pre>${esc(chunk.text || '(no text)')}</pre>
            ${facts([
        ['Collection', chunk.collection || chunk.collectionId || ''],
        ['Message', chunk.index],
        ['How alike', isHybrid(chunk) ? percent(chunk.vectorScore) : undefined],
        ['Same words', isHybrid(chunk) ? percent(chunk.textScore) : undefined],
        ['Score', scoreMath(chunk)],
        ['Matched keywords', matched.join(', ')],
        ['Keywords', (chunk.metadata?.keywords ?? []).map(k => (typeof k === 'object' ? `${k.text} (${k.weight}×)` : k)).join(', ')],
        ['Rank by meaning', chunk.vectorRank],
        ['Rank by words', chunk.keywordRank === Infinity ? undefined : chunk.keywordRank],
        ['Joined by', chunk.fusionMethod && String(chunk.fusionMethod).toUpperCase()],
        ['ID', chunk.hash],
    ])}
        </details>`;
}

/** @param {'initial'|'afterConditions'|'injected'} stage */
export const resultsMarkup = (data, stage) => data.stages[stage].map((chunk, i) => resultMarkup(data, chunk, i)).join('') || '<p>There are none.</p>';

const POSITIONS = { 0: 'After the main prompt', 1: 'In the chat, at a depth', 2: 'Before the main prompt' };

function promptMarkup({ injection, stages, dryRun }) {
    if (!injection || stages.injected.length === 0) return '';
    const { verified, text = '', position, depth } = injection;
    return `
        ${verified || dryRun ? '' : '<div class="vf-loaded" role="alert"><b>The text did not reach the prompt</b>SillyTavern does not have it. Another extension may have removed it.</div>'}
        <details><summary>${dryRun ? 'The text of this test (it was not sent)' : 'The text in the prompt'} (${text.length.toLocaleString()} characters)</summary>
            ${facts([['Place', POSITIONS[position] ?? position], ['Depth', depth]])}
            <pre>${esc(text)}</pre>
        </details>`;
}

const FATES = { dropped: 'left out', injected: 'used', skipped: 'skipped', passed: 'passed' };

function developerMarkup(data) {
    const trace = data.trace ?? [];
    const lines = trace.map(({ time, stage, action, ...details }) => `+${time - trace[0].time} ms  [${stage}] ${action}${Object.keys(details).length ? `\n${JSON.stringify(details, null, 2)}` : ''}`);
    const fates = Object.values(data.chunkFates ?? {}).map(({ hash, stages, finalReason }) => `${hash}: ${stages.map(s => `${s.stage} ${FATES[s.fate] ?? s.fate}`).join(' → ')}${finalReason ? ` (${finalReason})` : ''}`);
    return `
        <details><summary>For developers</summary>
            ${facts([['Threshold', data.settings.threshold || 'Off'], ['Top K', data.settings.topK], ['Collection', data.collectionId || 'Unknown']])}
            ${fates.length ? `<p class="vf-note">Each result</p><pre>${esc(fates.join('\n'))}</pre>` : ''}
            ${lines.length ? `<p class="vf-note">Steps</p><pre>${esc(lines.join('\n'))}</pre>` : ''}
        </details>`;
}

/**
 * @param {object[]} history Searches, the newest first
 * @param {number} shown Which of them to show
 */
export function lastSearchMarkup(history, shown) {
    const data = history[shown];
    const { initial, afterThreshold, afterConditions, injected } = data.stages;
    // Lorebook entries get their keyword bonus as copies, after the threshold.
    const withKeywords = (isLorebook(data) ? afterConditions : initial).filter(c => c.keywordMatched || c.keywordBoosted || c.keywordBoost > 1).length;
    const name = search => `${isLorebook(search) ? 'Lorebooks' : 'Documents'}${search.dryRun ? ' (test)' : ''}, ${timeAgo(search.timestamp)}, ${search.stages.injected.length} used: ${shorten(search.query, 60)}`;
    const tab = (stage, label) => `<label><input type="radio" name="vectfox_debug_stage" value="${stage}"${stage === 'initial' ? ' checked' : ''}>${label} (${data.stages[stage].length})</label>`;
    return `
        <p class="vf-note">What the search in your lorebooks and documents found, and what happened to it. Chat memories are not shown here.</p>
        <select class="vf-field" id="VectFox_debug_history" aria-label="Search">${options(history.map((search, i) => [i, name(search)]), shown)}</select>
        ${statsMarkup([[initial.length, 'Found'], [withKeywords, 'With your keywords'], [afterThreshold.length, 'Relevant enough'], [afterConditions.length, 'Rules allow it'], [injected.length, 'Used']])}
        ${reasonsMarkup(data)}
        <h3>Results</h3>
        <div class="vf-segment" role="radiogroup" aria-label="Show">${tab('initial', 'Found')}${tab('afterConditions', 'Allowed')}${tab('injected', 'Used')}</div>
        <div id="VectFox_debug_results">${resultsMarkup(data, 'initial')}</div>
        <h3>Details</h3>
        <details><summary>What was searched for</summary><pre>${esc(data.query)}</pre></details>
        ${promptMarkup(data)}
        ${developerMarkup(data)}`;
}
