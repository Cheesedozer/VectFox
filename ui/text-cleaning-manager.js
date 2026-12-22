/** "Text cleaning": the rules that remove formatting and other clutter before text is saved. Nothing changes until Save. */
import {
    BUILTIN_PATTERNS, CLEANING_PRESETS, getCleaningSettings, importPatterns, saveCleaningSettings, testPattern,
} from '../core/text-cleaning.js';
import { flushSettings } from '../core/settings-store.js';
import { button, esc, options, row } from './console/form.js';
import { closeWindow, openWindow } from './console/shell.js';
import { confirmDialog, promptDialog } from './popup-dialogs.js';

const ID = 'VectFox_text_cleaning_modal';
const PRESETS = { ...CLEANING_PRESETS, custom: { name: 'My own choice', description: 'The rules you tick below, and your own rules.' } };

/** Reads /pattern/flags, or a pattern alone. @returns {{ pattern: string, flags: string }} */
function parseRegex(text) {
    const [, pattern = text, flags] = /^\/(.+)\/([a-z]*)$/s.exec(text) ?? [];
    return { pattern, flags: flags === undefined ? 'gi' : flags || 'g' };
}

/** What is wrong with a pattern, or ''. */
function regexError({ pattern, flags }) {
    try {
        new RegExp(pattern, flags);
        return '';
    } catch (error) {
        return error.message;
    }
}

const showRegex = ({ pattern, flags }) => (pattern && !pattern.startsWith('/') && flags ? `/${pattern}/${flags}` : pattern || '');

function builtinsMarkup({ selectedPreset, enabledBuiltins }) {
    // A preset decides for itself; then the boxes only show what it does.
    const isOwn = selectedPreset === 'custom';
    const on = isOwn ? enabledBuiltins : PRESETS[selectedPreset]?.patterns ?? [];
    return Object.values(BUILTIN_PATTERNS).map(({ id, name, pattern }) => `
        <label title="${esc(pattern)}"><input type="checkbox" data-builtin="${id}"${on.includes(id) ? ' checked' : ''}${isOwn ? '' : ' disabled'}><span>${esc(name)}</span></label>`).join('');
}

const rulesMarkup = rules => rules.map((rule, i) => `
    <li data-rule="${i}">
        <div class="vf-rule">
            <input type="text" class="vf-field" data-field="name" value="${esc(rule.name)}" placeholder="Name" aria-label="Name of rule ${i + 1}">
            <input type="checkbox" role="switch" class="vf-switch" data-field="enabled"${rule.enabled !== false ? ' checked' : ''} aria-label="Use rule ${i + 1}">
            <button type="button" class="vf-btn" data-delete="${i}">Delete</button>
        </div>
        <div class="vf-rule">
            <input type="text" class="vf-field" data-field="pattern" value="${esc(showRegex(rule))}" placeholder="/what to find/gi" aria-label="What rule ${i + 1} finds">
            <input type="text" class="vf-field" data-field="replacement" value="${esc(rule.replacement)}" placeholder="Replace with (empty: remove)" aria-label="What rule ${i + 1} puts there">
        </div>
        <p class="vf-warning" role="alert" hidden></p>
    </li>`).join('');

function download(filename, content) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(content, null, 2)], { type: 'application/json' }));
    Object.assign(document.createElement('a'), { href: url, download: filename }).click();
    URL.revokeObjectURL(url);
}

export function openTextCleaningManager() {
    const read = () => {
        const saved = structuredClone(getCleaningSettings());
        return { ...saved, selectedPreset: PRESETS[saved.selectedPreset] ? saved.selectedPreset : 'custom', enabledBuiltins: saved.enabledBuiltins ?? [], customPatterns: saved.customPatterns ?? [] };
    };
    let draft = read();
    let before = JSON.stringify(draft);

    const root = openWindow({
        id: ID,
        title: 'Text cleaning',
        subtitle: 'Removes formatting and clutter before text is saved.',
        closeId: 'VectFox_tcm_close',
        body: `
            ${row({ name: 'What to remove', forId: 'VectFox_tcm_preset', noteId: 'VectFox_tcm_preset_desc', control: '<select class="vf-field" id="VectFox_tcm_preset"></select>' })}
            <div class="vf-checks" id="VectFox_tcm_builtin_patterns"></div>
            <h3>Your own rules</h3>
            <p class="vf-note">They use regular expressions. They run after the ones above, and only with "${PRESETS.custom.name}".</p>
            <ul class="vf-rules" id="VectFox_tcm_custom_patterns"></ul>
            <div class="vf-buttons">
                ${button('VectFox_tcm_add_pattern', 'Add a rule')}
                ${button('VectFox_tcm_import', 'Import')}
                ${button('VectFox_tcm_export', 'Export my rules')}
                ${button('VectFox_tcm_save_template', 'Export everything')}
                <input type="file" id="VectFox_tcm_import_file" accept=".json" hidden>
            </div>
            <h3>Try a rule</h3>
            <div class="vf-fetch">
                <input type="text" class="vf-field" id="VectFox_tcm_test_pattern" placeholder="/what to find/gi" aria-label="What to find">
                <input type="text" class="vf-field" id="VectFox_tcm_test_replacement" placeholder="Replace with" aria-label="Replace with">
            </div>
            <textarea class="vf-field" id="VectFox_tcm_test_input" rows="3" placeholder="Some text to try it on" aria-label="Text to try it on"></textarea>
            <pre id="VectFox_tcm_test_result" role="status" hidden></pre>`,
        footer: '<button type="button" class="vf-btn vf-btn-main" id="VectFox_tcm_save">Save</button>',
        beforeClose: () => JSON.stringify(draft) === before
            || confirmDialog('Close without saving your changes?', { okButton: 'Don\'t save', cancelButton: 'Keep editing' }),
    });
    const el = id => root.querySelector(`#VectFox_tcm_${id}`);

    const drawPreset = () => {
        el('preset').innerHTML = options(Object.entries(PRESETS).map(([id, { name }]) => [id, name]), draft.selectedPreset);
        el('preset_desc').textContent = PRESETS[draft.selectedPreset].description;
        el('builtin_patterns').innerHTML = builtinsMarkup(draft);
    };
    const drawRules = () => { el('custom_patterns').innerHTML = rulesMarkup(draft.customPatterns); };

    const tryRule = () => {
        const [pattern, replacement, text] = ['test_pattern', 'test_replacement', 'test_input'].map(id => el(id).value);
        const result = el('test_result');
        result.hidden = !pattern || !text;
        if (result.hidden) return;
        const parsed = parseRegex(pattern);
        const outcome = testPattern(parsed.pattern, parsed.flags, replacement, text);
        result.textContent = outcome.success ? outcome.result : `This pattern doesn't work: ${outcome.error}`;
        result.classList.toggle('vf-warning', !outcome.success);
    };

    root.addEventListener('input', ({ target }) => {
        const { field, builtin } = target.dataset;
        if (field) {
            const rule = draft.customPatterns[target.closest('[data-rule]').dataset.rule];
            if (field === 'enabled') rule.enabled = target.checked;
            else if (field === 'pattern') Object.assign(rule, target.value ? parseRegex(target.value) : { pattern: '' });
            else rule[field] = target.value;
        } else if (builtin) {
            draft.enabledBuiltins = [...root.querySelectorAll('[data-builtin]:checked')].map(box => box.dataset.builtin);
        } else if (target.id === 'VectFox_tcm_preset') {
            draft.selectedPreset = target.value;
            drawPreset();
        } else if (target.id.startsWith('VectFox_tcm_test_')) tryRule();
    });

    el('add_pattern').addEventListener('click', () => {
        draft.customPatterns.push({ id: crypto.randomUUID?.() ?? `rule_${Date.now()}`, name: '', pattern: '', replacement: '', flags: 'gi', enabled: true, builtin: false });
        drawRules();
        root.querySelector('[data-rule]:last-child input').focus();
    });
    el('custom_patterns').addEventListener('click', ({ target }) => {
        if (!target.dataset.delete) return;
        draft.customPatterns.splice(Number(target.dataset.delete), 1);
        drawRules();
        el('add_pattern').focus();
    });

    el('import').addEventListener('click', () => el('import_file').click());
    el('import_file').addEventListener('change', async ({ target }) => {
        const [file] = target.files;
        if (!file) return;
        const text = await file.text();
        target.value = '';
        // It is saved at once, and added to the changes that are not saved yet.
        const known = new Set(read().customPatterns.map(({ id }) => id));
        const result = importPatterns(text);
        if (!result.success) {
            toastr.error(`The file could not be imported: ${esc(result.error)}`, 'VectFox');
            return;
        }
        void flushSettings();
        const saved = read();
        const hadChanges = JSON.stringify(draft) !== before;
        draft.customPatterns.push(...saved.customPatterns.filter(({ id }) => !known.has(id)));
        if (result.isTemplate) Object.assign(draft, { selectedPreset: saved.selectedPreset, enabledBuiltins: saved.enabledBuiltins });
        before = JSON.stringify(saved);
        if (!hadChanges) draft = saved;
        drawPreset();
        drawRules();
        toastr.success(`Imported ${result.count} ${result.count === 1 ? 'rule' : 'rules'}`, 'VectFox');
        for (const warning of result.warnings ?? []) toastr.warning(esc(warning), 'VectFox: a rule was left out', { timeOut: 8000 });
    });
    el('export').addEventListener('click', () => download('vectfox-cleaning-patterns.json', draft.customPatterns));
    el('save_template').addEventListener('click', async () => {
        const name = await promptDialog('Name of the file:', 'My cleaning');
        if (!name) return;
        const { selectedPreset: preset, enabledBuiltins, customPatterns } = draft;
        download(`vectfox-template-${name.toLowerCase().replace(/\s+/g, '-')}.json`, { name, version: '1.0', createdAt: new Date().toISOString(), preset, enabledBuiltins, customPatterns });
    });

    el('save').addEventListener('click', async () => {
        let firstWrong = null;
        for (const item of root.querySelectorAll('[data-rule]')) {
            const rule = draft.customPatterns[item.dataset.rule];
            const error = rule.enabled !== false && rule.pattern ? regexError(rule) : '';
            const line = item.querySelector('[role="alert"]');
            line.hidden = !error;
            line.textContent = error && `This pattern doesn't work: ${error}`;
            if (error) firstWrong ??= item.querySelector('[data-field="pattern"]');
        }
        if (firstWrong) {
            firstWrong.focus();
            return;
        }
        draft.customPatterns = draft.customPatterns.filter(({ pattern }) => pattern); // An empty one would match everywhere.
        saveCleaningSettings(draft);
        await flushSettings();
        toastr.success('Text cleaning saved', 'VectFox');
        await closeWindow(ID, true);
    });

    drawPreset();
    drawRules();
}
