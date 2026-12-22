/** The Diagnostics window: pick what to check, see what is wrong, repair it, copy a report. The checks are in diagnostics/. */
import { getRequestHeaders } from '../../../../../script.js';
import { getSettings, setSetting, flushSettings } from '../core/settings-store.js';
import { getEmbeddingRequestParams, getModelField } from '../core/providers.js';
import { resolveMinSimilarity } from '../core/presets.js';
import { log } from '../core/log.js';
import { openSetting } from './console/console.js';
import { button, esc, statsMarkup, switchRow } from './console/form.js';
import { closeWindow, isWindowOpen, openWindow, setSubtitle } from './console/shell.js';
import { confirmDialog } from './popup-dialogs.js';

const ID = 'VectFox_diagnostics_modal';

const CATEGORIES = [
    { id: 'infrastructure', name: 'Connections', note: 'The storage, the server plugin and the embedding model.', on: true },
    { id: 'configuration', name: 'Settings', note: 'Values that don\'t fit, and whether this chat is saved.', on: true },
    { id: 'visualizer', name: 'Entries', note: 'Editing and deleting entries.', on: true },
    { id: 'production', name: 'Full test', note: 'Stores and finds test entries. Slower, and uses your embedding model.', on: false },
];
const NAMES = { ...Object.fromEntries(CATEGORIES.map(({ id, name }) => [id, name])), console: 'Messages in the browser\'s console' };
const STATUS = { fail: 'Failed', warning: 'Warning', pass: 'OK', skipped: 'Skipped' };
const ORDER = Object.keys(STATUS);

/** What the button of a check does. `alone`: it repairs without another step, so "Repair all" includes it. */
const FIXES = {
    configure_provider: { label: 'Open setting', run: () => openSetting('VectFox_source') },
    configure_url: { label: 'Open setting', run: () => openSetting('VectFox_source') },
    configure_qdrant: { label: 'Open setting', run: () => openSetting('VectFox_qdrant_use_cloud') },
    configure_api_key: { label: 'What to do', stays: true, run: () => { toastr.info('Add your API key in the host\'s API Connections panel, or next to the model in VectFox\'s settings.', 'VectFox'); } },
    fix_threshold: {
        label: 'Repair', alone: true, run: () => {
            setSetting('score_threshold', 0.25, { immediate: true });
            $('#VectFox_score_threshold').val(0.25).trigger('change');
            return 'The relevance threshold is 0.25 again.';
        },
    },
    fix_counts: {
        label: 'Repair', alone: true, run: () => {
            const settings = getSettings();
            for (const [key, value, control] of [['top_k', 6, 'VectFox_topk'], ['query', 3, 'VectFox_query_depth']]) {
                if (settings[key] >= 1) continue;
                setSetting(key, value, { immediate: true });
                $(`#${control}`).val(value).trigger('change');
            }
            void flushSettings();
            return 'The numbers of results and messages are repaired.';
        },
    },
    cleanOrphanedMetadata: { label: 'Repair', alone: true, run: repairData },
    removeDuplicateHashes: { label: 'Repair', alone: true, run: repairData },
    fix_qdrant_dimension: { label: 'Choose', stays: true, run: check => openDimensionFix(check) },
};

/** These repair data that the check found; the check carries it. */
async function repairData(check) {
    const { executeFixAction } = await import('../diagnostics/index.js');
    const result = await executeFixAction(check, getSettings());
    if (!result?.success) throw new Error(result?.message || 'It could not be repaired.');
    return result.message;
}

/** Keeps what is written to the console as an error or a warning, until the returned function is called. */
function captureConsole() {
    const messages = [];
    const text = value => {
        if (value === null || typeof value !== 'object') return String(value);
        try { return JSON.stringify(value); } catch { return String(value); }
    };
    const originals = { error: console.error, warn: console.warn };
    for (const [method, type] of [['error', 'error'], ['warn', 'warning']]) {
        console[method] = (...args) => {
            messages.push({ type, message: args.map(text).join(' '), stack: type === 'error' ? new Error().stack : undefined });
            originals[method].apply(console, args);
        };
    }
    return () => {
        Object.assign(console, originals);
        return messages;
    };
}

/** @param {string[]} chosen IDs of categories */
async function runChecks(chosen) {
    const stopCapture = captureConsole();
    let consoleErrors = [];
    let results;
    try {
        const { runDiagnostics } = await import('../diagnostics/index.js');
        results = await runDiagnostics(getSettings(), chosen.includes('production'));
    } finally {
        consoleErrors = stopCapture();
    }
    const categories = Object.fromEntries(chosen.map(id => [id, results.categories[id] ?? []]));
    if (consoleErrors.length > 0) {
        categories.console = consoleErrors.map(({ type, message }) => ({
            name: type === 'error' ? 'Error' : 'Warning',
            status: type === 'error' ? 'fail' : 'warning',
            message: message.length > 200 ? `${message.slice(0, 200)}...` : message,
        }));
    }
    return { version: results.version, timestamp: results.timestamp, categories, checks: Object.values(categories).flat(), consoleErrors };
}

const count = (checks, status) => checks.filter(check => check.status === status).length;
const isProblem = ({ status }) => status === 'fail' || status === 'warning';

const choiceMarkup = chosen => `
    <p>Choose what to check.</p>
    ${CATEGORIES.map(({ id, name, note }) => switchRow({ control: `VectFox_diag_${id}`, name, note, on: chosen.includes(id) })).join('')}`;

/** @param {string} filter 'all', or a status */
function resultsMarkup({ version, categories, checks }, filter) {
    const tab = (value, name, number) => `<label><input type="radio" name="vectfox_diag_filter" value="${value}"${value === filter ? ' checked' : ''}>${name} (${number})</label>`;
    const checkMarkup = check => `
        <li data-status="${check.status}">
            <span><b class="${isProblem(check) ? 'vf-warning' : ''}">${STATUS[check.status] ?? esc(check.status)}: ${esc(check.name)}</b> <span class="vf-note">${esc(check.message)}</span></span>
            ${check.fixable && isProblem(check) && FIXES[check.fixAction] ? `<button type="button" class="vf-btn" data-check="${checks.indexOf(check)}">${FIXES[check.fixAction].label}</button>` : ''}
        </li>`;
    const groups = Object.entries(categories).map(([id, all]) => {
        const shown = all.filter(({ status }) => filter === 'all' || status === filter).sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
        const problems = shown.filter(isProblem).length;
        return shown.length === 0 ? '' : `
            <details${problems > 0 || filter !== 'all' ? ' open' : ''}>
                <summary>${NAMES[id] ?? esc(id)} <span class="vf-note">${problems > 0 ? `${problems} to look at` : `${shown.length} checked`}</span></summary>
                <ul class="vf-rows vf-results">${shown.map(checkMarkup).join('')}</ul>
            </details>`;
    });
    return `
        ${statsMarkup([[version?.extension || 'Unknown', 'VectFox'], [version?.plugin || 'Not installed', 'Server plugin']])}
        <div class="vf-segment" role="radiogroup" aria-label="Show">
            ${tab('all', 'All', checks.length)}${tab('fail', 'Failed', count(checks, 'fail'))}${tab('warning', 'Warnings', count(checks, 'warning'))}${tab('pass', 'OK', count(checks, 'pass'))}
        </div>
        ${groups.join('') || '<p>There are none.</p>'}`;
}

function verdict(checks) {
    if (count(checks, 'fail') > 0) return 'Something is wrong.';
    return count(checks, 'warning') > 0 ? 'It works, with warnings.' : 'Everything is fine.';
}

export function openDiagnosticsModal() {
    let chosen = CATEGORIES.filter(({ on }) => on).map(({ id }) => id);
    let results = null;
    let filter = 'all';

    const root = openWindow({ id: ID, title: 'Diagnostics', closeId: 'VectFox_diagnostics_close', body: ' ', footer: ' ' });
    const [body, footer] = ['.vf-window-body', 'footer'].map(selector => root.querySelector(selector));

    const showChoice = () => {
        results = null;
        setSubtitle(ID, '');
        body.innerHTML = choiceMarkup(chosen);
        footer.innerHTML = '<button type="button" class="vf-btn vf-btn-main" id="VectFox_diag_run">Run the checks</button>';
    };
    const showResults = () => {
        const repairable = results.checks.filter(check => isProblem(check) && check.fixable && FIXES[check.fixAction]?.alone).length;
        setSubtitle(ID, verdict(results.checks));
        body.innerHTML = resultsMarkup(results, filter);
        footer.innerHTML = `
            ${button('VectFox_diag_back', 'Check again')}
            ${button('VectFox_diag_copy', 'Copy report')}
            ${repairable > 0 ? `<button type="button" class="vf-btn vf-btn-main" id="VectFox_diag_fix_all">Repair ${repairable}</button>` : ''}`;
    };

    const run = async () => {
        chosen = CATEGORIES.map(({ id }) => id).filter(id => root.querySelector(`#VectFox_diag_${id}`).checked);
        if (chosen.length === 0) {
            toastr.warning('Choose at least one.', 'VectFox');
            return;
        }
        body.innerHTML = '<p role="status">Checking…</p>';
        footer.innerHTML = '';
        root.focus();
        try {
            results = await runChecks(chosen);
            filter = 'all';
            showResults();
        } catch (error) {
            log.error('VectFox Diagnostics error:', error);
            toastr.error(`The checks failed: ${error.message}`, 'VectFox');
            showChoice();
        }
    };

    /** @returns {Promise<boolean>} Whether it worked */
    const repair = async check => {
        const { run: fix, alone, stays } = FIXES[check.fixAction];
        try {
            const message = await fix(check);
            if (!alone) {
                if (!stays) await closeWindow(ID, true);
                return true;
            }
            Object.assign(check, { status: 'pass', message: message || 'Repaired.', fixable: false });
            return true;
        } catch (error) {
            log.warn(`VectFox: Repair failed (${check.fixAction})`, error);
            toastr.error(`${check.name}: ${error.message}`, 'VectFox');
            return false;
        }
    };

    root.addEventListener('click', async ({ target }) => {
        const pressed = target.closest('button');
        if (!pressed) return;
        const { id, dataset: { check } } = pressed;
        if (id === 'VectFox_diag_run') await run();
        else if (id === 'VectFox_diag_back') {
            showChoice();
            root.querySelector('#VectFox_diag_run').focus();
        } else if (id === 'VectFox_diag_copy') await copyReport(results, filter);
        else if (check || id === 'VectFox_diag_fix_all') {
            pressed.disabled = true;
            const checks = check ? [results.checks[check]] : results.checks.filter(c => isProblem(c) && c.fixable && FIXES[c.fixAction]?.alone);
            let repaired = 0;
            for (const one of checks) if (await repair(one) && FIXES[one.fixAction].alone) repaired++;
            if (repaired > 0) toastr.success(repaired === 1 ? 'Repaired' : `Repaired ${repaired} problems`, 'VectFox');
            if (!isWindowOpen(ID) || !results) return;
            showResults();
            root.focus();
        }
    });
    root.addEventListener('change', ({ target }) => {
        if (target.name !== 'vectfox_diag_filter') return;
        filter = target.value;
        showResults();
        root.querySelector(`[name="vectfox_diag_filter"][value="${filter}"]`).focus();
    });
    showChoice();
}

/** The stored vectors have another length than the ones the current model makes. */
function openDimensionFix({ data = {} }) {
    const { collectionDimension = '?', currentDimension = '?', collectionSources, collectionModels, pointsCount = 0 } = data;
    const model = [collectionSources?.join(', '), collectionModels?.join(', ')].filter(Boolean).join(': ') || 'unknown';
    const id = 'VectFox_dimension_fix';
    const root = openWindow({
        id,
        title: 'Your model doesn\'t fit the stored entries',
        size: 'small',
        closeId: 'VectFox_dim_fix_cancel',
        body: `
            <dl class="vf-facts">
                <dt>Stored entries</dt><dd>${pointsCount.toLocaleString()}, made with ${esc(model)} (${esc(collectionDimension)} numbers each)</dd>
                <dt>Model now</dt><dd>${esc(currentDimension)} numbers each</dd>
            </dl>
            <p>Go back to the old model to keep the entries, or delete them and add everything again.</p>`,
        footer: `${button('VectFox_dim_fix_purge', 'Delete all entries')}
            <button type="button" class="vf-btn vf-btn-main" id="VectFox_dim_fix_switch">Choose the old model</button>`,
    });
    root.querySelector('#VectFox_dim_fix_switch').addEventListener('click', async () => {
        await closeWindow(id);
        await closeWindow(ID, true);
        openSetting('VectFox_source');
        toastr.info(`Your entries were made with ${esc(model)}.`, 'VectFox');
    });
    root.querySelector('#VectFox_dim_fix_purge').addEventListener('click', async () => {
        const question = `Delete all ${pointsCount.toLocaleString()} entries in Qdrant?\n\nThis can't be undone. You have to add all chats, lorebooks and documents again.`;
        if (!await confirmDialog(question, { okButton: 'Delete all', cancelButton: 'Cancel' })) return;
        try {
            const response = await fetch('/api/plugins/similharity/backend/qdrant/purge-collection', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ collectionName: 'VectFox_main' }),
            });
            if (!response.ok) throw new Error(await response.text());
            toastr.success('All entries are deleted. You can add your content again.', 'VectFox');
            document.dispatchEvent(new CustomEvent('vectfox:collections-updated', { detail: { contentsChanged: true } }));
            await closeWindow(id);
            await closeWindow(ID, true);
        } catch (error) {
            toastr.error(`They could not be deleted: ${error.message}`, 'VectFox');
        }
    });
}

const SYMBOLS = { pass: '✓', warning: '⚠', fail: '✗', skipped: '○' };

/** @param {string} filter 'all', or the only status to include */
function reportText({ version, timestamp, categories, checks, consoleErrors }, filter) {
    const settings = getSettings();
    const backend = settings.vector_backend || 'qdrant';
    const source = settings.source || 'none';
    const modelField = getModelField(source);
    const isShown = ({ status }) => filter === 'all' || status === filter;
    const heading = text => `\n${text}\n${'-'.repeat(text.length)}`;
    const lines = [
        'VectFox DIAGNOSTICS REPORT', '='.repeat(26),
        `Generated: ${new Date(timestamp).toLocaleString()}`,
        `Extension: ${version?.extension || 'Unknown'}`,
        `Plugin:    ${version?.plugin || 'Not installed'}`,
        ...(filter === 'all' ? [] : [`Only:      ${STATUS[filter]}`]),
        heading('SETTINGS'),
        `Backend:         ${backend}${backend === 'qdrant' ? ` (${settings.qdrant_use_cloud ? 'cloud' : 'local'})` : ''}`,
        ...(backend === 'qdrant' ? [`Qdrant URL:      ${settings.qdrant_use_cloud ? (settings.qdrant_url || 'not set') : `http://${settings.qdrant_host || 'localhost'}:${settings.qdrant_port || 6333}`}`] : []),
        `Embedding:       ${source}`,
        `Model:           ${modelField ? (settings[modelField] || 'not set') : 'n/a (provider handles it)'}`,
        // The URL the backends actually send.
        ...(['ollama', 'vllm'].includes(source) ? [`Provider URL:    ${getEmbeddingRequestParams(settings).apiUrl || 'not set'}`] : []),
        `ChunkBase Top-K: ${settings.top_k ?? 6} (max injected: ${settings.max_injected_chunks ?? 12})`,
        `EventBase Top-K: ${settings.eventbase_retrieval_top_k ?? 8} (min sim: ${resolveMinSimilarity(settings)}${settings.eventbase_min_similarity == null ? ' auto' : ''})`,
        `Score threshold: ${settings.score_threshold ?? 0.25}`,
        `Query depth:     ${settings.query ?? 3}`,
        heading('SUMMARY'),
        ...['pass', 'warning', 'fail'].map(status => `${SYMBOLS[status]} ${STATUS[status].padEnd(8)} ${count(checks, status)}`),
    ];
    for (const [id, all] of Object.entries(categories)) {
        const shown = all.filter(isShown);
        if (shown.length > 0) lines.push(heading((NAMES[id] ?? id).toUpperCase()), ...shown.map(check => `${SYMBOLS[check.status] ?? '?'} ${check.name.padEnd(28)} ${check.message}`));
    }
    if (consoleErrors.length > 0 && isShown({ status: 'fail' })) {
        lines.push(heading('CONSOLE, IN FULL'), ...consoleErrors.map(({ type, message }) => `[${type.toUpperCase()}] ${message}`));
    }
    return lines.join('\n');
}

async function copyReport(results, filter) {
    try {
        await navigator.clipboard.writeText(reportText(results, filter));
        toastr.success('Report copied', 'VectFox');
    } catch (error) {
        log.error('Failed to copy:', error);
        toastr.error('The report could not be copied.', 'VectFox');
    }
}
