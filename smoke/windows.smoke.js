/** Every VectFox window must open and close without errors, in a new profile without the server plugin. */
import { test, expect } from '@playwright/test';
import { openHost, openHostFresh, prepare, savedSettings } from './host-page.js';

const press = id => page => page.evaluate(id => document.getElementById(id).click(), id);

/** Calls an exported function of a UI module, for windows that need a collection to open. */
const call = (file, name, args) => page => page.evaluate(async ([file, name, args]) => {
    const module = await import(`/scripts/extensions/third-party/VectFox/ui/${file}`);
    const callbacks = {
        getState: () => ({ collections: [], settings: globalThis.SillyTavern.getContext().extensionSettings.vectfox }),
        findCollectionByKey: () => null,
    };
    for (const key of ['renderCollections', 'refreshCollections', 'onReembed', 'onSwitchModel', 'invalidateSearchCache']) callbacks[key] = () => {};
    // The window is what's under test; a promise may stay pending until it closes.
    void module[name](...args, callbacks);
}, [file, name, args]);

const collection = {
    id: 'vf_document_test', registryKey: 'vectra:vf_document_test', name: 'Test document', type: 'document',
    backend: 'standard', source: 'transformers', chunkCount: 2, enabled: true, models: ['a', 'b'], model: 'a',
};
const chunks = [
    { hash: 1, index: 0, text: 'The guard lives by the gate.', metadata: { keywords: [] } },
    { hash: 2, index: 1, text: 'The gate has three keys.', metadata: { keywords: [] } },
];

const WINDOWS = [
    ['Vectorize Content', press('VectFox_vectorize_content'), '#vectfox_content_vectorizer_modal', '#vectfox_cv_close'],
    ['Database Browser', async page => {
        await press('VectFox_database_browser')(page);
        // It shows before its list has loaded.
        await expect(page.locator('#vectfox_unified_search')).toBeFocused();
    }, '#vectfox_database_browser_modal', '#vectfox_browser_close'],
    ['Diagnostics', press('VectFox_run_diagnostics'), '#VectFox_diagnostics_modal', '#VectFox_diagnostics_close'],
    ['Query Tester', press('VectFox_view_results'), '#VectFox_query_tester_modal', '#VectFox_qtester_close'],
    ['Text Cleaning', press('VectFox_text_cleaning'), '#VectFox_text_cleaning_modal', '#VectFox_tcm_close'],
    ['Backend Health', press('VectFox_health_indicator'), '#VectFox_health_modal', '#VectFox_health_close'],
    ['Wiki Picker', call('wiki-library.js', 'openWikiPicker', [{}]), '#vectfox_wiki_library_modal', '#vectfox_wl_close'],
    ['Entry Size Check', call('size-inspector.js', 'openSizeInspectorModal', [{ collections: [] }]), '#vectfox_size_inspector_modal', '#vectfox_size_modal_close'],
    ['Entry Editor', call('chunk-visualizer.js', 'openVisualizer', [{ chunks }, collection.registryKey, { vector_backend: 'standard' }]), '#VectFox_visualizer_modal', '#VectFox_visualizer_close'],
    ['Settings & Locks', call('db-collection-settings.js', 'openCollectionSettings', [collection]), '#vectfox_activation_editor_modal', '#vectfox_activation_close'],
    ['Rename', call('db-transfer.js', 'openRenameDialog', [collection.registryKey, collection.name]), '#vectfox_rename_modal', '#vectfox_rename_close'],
    ['Switch Model', call('db-transfer.js', 'openModelSwitcher', [collection]), '#vectfox_model_switcher_modal', '#vectfox_model_switcher_close'],
    ['Auto-Reformat Review', call('reformat-review.js', 'openReformatReview', [{ chunks: [{ text: 'The guard lives by the gate.', metadata: {} }], sourceName: 'Test', contentType: 'document' }]), '#vectfox_rr_modal', null],
    ['Progress', page => page.evaluate(async () => {
        const { progressTracker } = await import('/scripts/extensions/third-party/VectFox/ui/progress-tracker.js');
        progressTracker.show('Test', 2);
    }), '#VectFox_progress_panel', '#VectFox_progress_close'],
];

test('every window opens and closes', async ({ page }) => {
    const errors = await prepare(page);
    await openHost(page);
    for (const [name, open, selector, close] of WINDOWS) {
        await test.step(name, async () => {
            const popup = page.locator(selector);
            // Not toBeVisible(): Backend Health sits in the settings drawer, which is closed here.
            // Twice: the second time, most windows reuse what the first one built.
            const display = () => popup.evaluateAll(els => els.map(el => getComputedStyle(el).display).filter(d => d !== 'none').length);
            for (let time = 0; time < 2; time++) {
                await open(page);
                await expect.poll(display, { message: `${name} opens` }).toBe(1);
                if (close) {
                    // Real clicks would land on the welcome dialog of a new profile.
                    await page.locator(close).dispatchEvent('click');
                } else {
                    await page.evaluate(async () => (await import('/scripts/extensions/third-party/VectFox/ui/reformat-review.js')).closeReformatReview());
                }
                await expect.poll(display, { message: `${name} closes` }).toBe(0);
            }
            expect(errors, name).toEqual([]);
        });
    }
});

test('the Database Browser stays closed when closed while it loads', async ({ page }) => {
    await prepare(page);
    await openHost(page);
    const display = await page.evaluate(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        const { openDatabaseBrowser, closeDatabaseBrowser } = await import('/scripts/extensions/third-party/VectFox/ui/database-browser.js');
        const opening = openDatabaseBrowser();
        while (!document.getElementById('vectfox_database_browser_modal')) await sleep(5);
        closeDatabaseBrowser();
        await opening;
        await sleep(600);
        return getComputedStyle(document.getElementById('vectfox_database_browser_modal')).display;
    });
    expect(display).toBe('none');
});

test('the chat window size and overlap are saved', async ({ page }) => {
    const errors = await prepare(page);
    await openHostFresh(page);
    const values = { vectfox_cv_window_size: 8, vectfox_cv_window_overlap: 2 };
    const openChat = call('content-vectorizer.js', 'openContentVectorizer', ['chat']);

    await openChat(page);
    for (const [id, value] of Object.entries(values)) {
        await page.locator(`#${id}`).evaluate((el, value) => { el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); }, value);
    }
    await expect.poll(async () => {
        const { eventbase_window_size, eventbase_window_overlap } = await savedSettings(page);
        return [eventbase_window_size, eventbase_window_overlap];
    }).toEqual([8, 2]);
    await openHost(page);
    await openChat(page);
    for (const [id, value] of Object.entries(values)) await expect(page.locator(`#${id}`)).toHaveValue(String(value));
    expect(errors).toEqual([]);
});
