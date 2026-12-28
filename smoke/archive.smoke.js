/** The Archive tab: everything you can do with collections, against a stand-in for the server plugin. */
import { test, expect } from '@playwright/test';
import { installFakePlugin, sampleCollections } from './fake-plugin.js';
import { openHostFresh, prepare, savedSettings } from './host-page.js';

const VAEL = 'vectra:vf_lorebook_user_Vael_1700000000001';
const LANTERN = 'vectra:vf_document_user_Lantern_Road_1700000000002';

const openVectFox = page => page.evaluate(() => document.getElementById('VectFox_open_console').click());

async function start(page, options) {
    const errors = await prepare(page);
    // SillyBunny greets a new profile over everything.
    const welcome = page.getByRole('dialog', { name: 'Welcome' });
    await page.addLocatorHandler(welcome, () => welcome.getByRole('button', { name: 'Close' }).click());
    const collections = sampleCollections();
    const calls = await installFakePlugin(page, collections, options);
    await openHostFresh(page);
    return { errors, collections, calls };
}

async function openChat(page) {
    await page.evaluate(async () => {
        const { selectCharacterById } = await import('/script.js');
        await selectCharacterById(0);
    });
    await expect.poll(() => page.evaluate(() => Boolean(globalThis.SillyTavern.getContext().chatId))).toBe(true);
}

const names = page => page.locator('.vf-item b').allTextContents();
const row = (page, name) => page.locator('.vf-list li').filter({ has: page.locator('b', { hasText: name }) });
const button = (page, name) => page.locator('#VectFox_panel_archive').getByRole('button', { name, exact: true });
const answer = (page, name) => page.locator('dialog[open]').getByText(name, { exact: true }).click();

test('collections can be found, used, opened and changed', async ({ page }) => {
    const { errors, collections } = await start(page);
    await openChat(page);
    await openVectFox(page);

    await test.step('the list, its filters and its order', async () => {
        await expect.poll(() => names(page)).toEqual(['Lantern Road', 'Vael', 'Winter']);
        await expect(page.locator('.vf-big')).toHaveText('6entries in 3 collections');
        await page.locator('#VectFox_sort').selectOption('entries');
        expect(await names(page)).toEqual(['Lantern Road', 'Vael', 'Winter']);
        await page.locator('#VectFox_type_filter').focus();
        await page.locator('#VectFox_type_filter').selectOption('lorebook');
        await expect(page.locator('#VectFox_type_filter')).toBeFocused();
        expect(await names(page)).toEqual(['Vael']);
        await page.locator('#VectFox_type_filter').selectOption('all');
        await page.locator('#VectFox_sort').selectOption('active');

        await button(page, 'More').click();
        await page.locator('#VectFox_other_personas').check();
        await expect(row(page, 'Secrets')).toContainText('Made by somebodyelse');
        await page.locator('#VectFox_other_personas').uncheck();
        await expect(row(page, 'Secrets')).toHaveCount(0);

        await page.locator('#VectFox_archive_search').fill('winter');
        await expect.poll(() => names(page)).toEqual(['Winter']);
        await page.keyboard.press('Escape'); // Clears the field first.
        await expect.poll(() => names(page)).toHaveLength(3);
        await expect(page.locator('#VectFox_console')).toBeVisible();
    });

    await test.step('use in this chat', async () => {
        const toggle = page.getByRole('switch', { name: 'Use Vael in this chat' });
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-checked', 'true');
        await expect(toggle).toBeFocused();
        await expect(row(page, 'Vael')).toContainText('Locked to this chat');
        expect((await names(page))[0]).toBe('Vael');
        await page.getByText('Used here 1', { exact: true }).click();
        expect(await names(page)).toEqual(['Vael']);
        await page.getByText('All 3', { exact: true }).click();
        await expect.poll(async () => (await savedSettings(page)).collections?.[VAEL]?.lockedToChatIds?.length).toBe(1);
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-checked', 'false');
    });

    await test.step('one collection', async () => {
        await row(page, 'Lantern Road').locator('.vf-item').click();
        await expect(page.locator('#VectFox_console')).toHaveAttribute('data-vf-place', 'collection');
        await expect(page.locator('.vf-entry')).toHaveCount(3);
        await expect(page.locator('.vf-entry').nth(2)).toContainText('<img src=x onerror=alert(1)>');

        await button(page, 'Pause everywhere').click();
        await expect(button(page, 'Use in this chat')).toHaveCount(0);
        await expect.poll(async () => (await savedSettings(page)).collections?.[LANTERN]?.enabled).toBe(false);
        await button(page, 'Turn back on').click();
        await button(page, 'Use in this chat').click();
        await button(page, 'Stop using here').click();

        await button(page, 'Rename').click();
        await page.locator('#vectfox_rename_input').fill('The Lantern Road');
        await page.locator('#vectfox_rename_save').click();
        await expect(page.locator('.vf-list h2')).toHaveText('The Lantern Road');

        await button(page, 'Switch embedding model (2)').click();
        await page.locator('#vectfox_model_switcher_modal [data-model]').click();
        await expect(page.locator('.vf-list > header')).toContainText('1 entry');

        for (const [name, popup] of [['Settings and locks', '#vectfox_activation_editor_modal'], ['Edit entries', '#VectFox_visualizer_modal']]) {
            await button(page, name).click();
            await expect(page.locator(popup)).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(page.locator(popup)).toBeHidden();
            await expect(page.locator('.vf-list h2')).toHaveText('The Lantern Road');
        }

        const [json] = await Promise.all([page.waitForEvent('download'), button(page, 'Export as JSON').click()]);
        expect(json.suggestedFilename()).toContain('.json');
        // Beside the list, so that it doesn't cover the buttons.
        await expect(page.locator('#VectFox_progress_close')).toBeVisible();
        await button(page, 'Export as PNG').click();
        const [png] = await Promise.all([page.waitForEvent('download'), page.locator('dialog[open] .popup-button-ok').click()]);
        expect(png.suggestedFilename()).toContain('.png');

        await button(page, 'Delete').click();
        await answer(page, 'Delete');
        await expect.poll(() => names(page)).toEqual(['Vael', 'Winter']);
        expect(collections).toHaveLength(3);
    });
    expect(errors).toEqual([]);
});

test('collections can be managed several at once, and tidied up', async ({ page }) => {
    const { errors, collections } = await start(page);
    await openVectFox(page);
    await expect.poll(() => names(page)).toHaveLength(3);

    await test.step('several at once', async () => {
        await button(page, 'Select').click();
        await expect(button(page, 'Pause')).toBeDisabled();
        await page.getByLabel('Select Vael').check();
        await expect(page.locator('.vf-list > footer')).toContainText('1 selected');
        await page.getByLabel('All shown').check();
        await button(page, 'Pause').click();
        await expect(page.locator('.vf-list > header')).toContainText('Paused 3');
        await button(page, 'Turn on').click();
        await expect(page.locator('.vf-list > header')).toContainText('Paused 0');
        const files = [];
        page.on('download', download => files.push(download.suggestedFilename()));
        await button(page, 'Export').click();
        await answer(page, 'Export');
        await expect.poll(() => files.length).toBe(3);

        await page.getByLabel('Select Vael').uncheck();
        await button(page, 'Delete').click();
        await page.locator('dialog[open] textarea, dialog[open] input[type="text"]').first().fill('DELETE');
        await answer(page, 'Delete permanently');
        await expect.poll(() => names(page)).toEqual(['Vael']);
    });

    await test.step('tools', async () => {
        await button(page, 'More').click();
        await button(page, 'Check').click();
        await expect(page.locator('#vectfox_size_inspector_modal')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('#vectfox_size_inspector_modal')).toBeHidden();
        await button(page, 'Clear').click();
        await expect(page.locator('.toast').filter({ hasText: 'No saved source copies' })).toBeAttached();
        const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button(page, 'Choose file').click()]);
        await chooser.setFiles({ name: 'wrong.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
        await expect(page.locator('.toast').filter({ hasText: 'Invalid export file' })).toBeAttached();

        collections.push({ ...sampleCollections()[2] });
        await button(page, 'Refresh').click();
        await expect.poll(() => names(page)).toEqual(['Vael', 'Winter']);
    });
    expect(errors).toEqual([]);
});

test('entries can be searched, narrowed down, opened and deleted', async ({ page }) => {
    const { errors, collections } = await start(page);
    await openVectFox(page);
    await expect.poll(() => names(page)).toHaveLength(3);
    const field = page.locator('#VectFox_archive_search');

    await field.fill('keys');
    await page.keyboard.press('Enter');
    await expect(page.locator('#VectFox_console')).toHaveAttribute('data-vf-place', 'search');
    await expect(page.locator('.vf-big')).toHaveText('2 foundin 2 collections');
    await expect(page.locator('.vf-list')).toContainText('Strong (82%)');

    await page.getByText('Exact words', { exact: true }).click();
    await expect(page.locator('.vf-list > header')).toContainText('by exact words');
    await expect(page.locator('.vf-list mark').first()).toHaveText('keys');
    await expect(page.locator('.vf-entry')).toHaveCount(2);

    await button(page, 'Show all of it').click();
    await expect(button(page, 'Show less')).toBeFocused();
    await button(page, /^harbour/).click();
    await expect(page.locator('.vf-entry')).toHaveCount(1);
    await button(page, /^harbour/).click();
    await page.locator('#VectFox_search_group').selectOption('collection');
    await expect(page.locator('.vf-group')).toHaveCount(2);

    await button(page, 'Options').click();
    await page.locator('#VectFox_search_scope').selectOption('lorebooks');
    await expect(page.locator('.vf-entry')).toHaveCount(1);

    await field.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page.locator('#VectFox_visualizer_modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#VectFox_visualizer_modal')).toBeHidden();

    await button(page, 'Delete').click();
    await answer(page, 'Delete entry');
    await expect(page.locator('.vf-list')).toContainText('No entry matches');
    expect(collections[0].entries).toHaveLength(1);

    // Escape goes back one step at a time: results, list, closed.
    await page.locator('.vf-body').focus();
    await page.keyboard.press('Escape');
    await expect.poll(() => names(page)).toHaveLength(3);
    await expect(field).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(page.locator('#VectFox_console')).toBeHidden();
    expect(errors).toEqual([]);
});

test('the window stays closed when closed while the list loads', async ({ page }) => {
    const { errors } = await start(page, { delay: 500 });
    await openVectFox(page);
    await expect(page.locator('.vf-list')).toContainText('Loading your collections');
    await page.locator('#VectFox_console_close').click();
    await page.waitForTimeout(1200);
    await expect(page.locator('#VectFox_console')).toBeHidden();
    await openVectFox(page);
    await expect.poll(() => names(page)).toHaveLength(3);
    expect(errors).toEqual([]);
});

test('without the plugin, the Archive says what is missing and searches by meaning', async ({ page }) => {
    const errors = await prepare(page);
    await page.route('**/api/vector/list', route => route.fulfill({ json: /Vael/.test(route.request().postData()) ? [1, 2] : [] }));
    await page.route('**/api/vector/query', route => route.fulfill({ json: { hashes: [1], metadata: [{ hash: 1, text: 'Maren keeps the key.' }] } }));
    await openHostFresh(page);
    await openVectFox(page);
    await expect(page.locator('.vf-list')).toContainText('Nothing here yet');
    await expect(page.locator('.vf-list')).toContainText('server plugin isn\'t installed');

    await page.evaluate(async key => {
        const { registerCollection } = await import('/scripts/extensions/third-party/VectFox/core/collection-registry.js');
        registerCollection(key);
        document.dispatchEvent(new CustomEvent('vectfox:collections-updated'));
    }, VAEL);
    await expect.poll(() => names(page)).toEqual(['Vael']);
    await page.locator('.vf-item').click();
    await expect(page.locator('.vf-list')).toContainText('needs VectFox\'s server plugin');

    await page.locator('#VectFox_archive_search').fill('key');
    await button(page, 'Search').click();
    await expect(page.locator('.vf-entry')).toContainText('Maren keeps the key.');
    await page.getByText('Exact words', { exact: true }).click();
    await expect(page.locator('.vf-list')).toContainText('Exact words need the server plugin');
    expect(errors).toEqual([]);
});

test('the lock switches say when they can\'t be used, and keep an unsaved choice', async ({ page }) => {
    const { errors } = await start(page);
    const open = async () => {
        await openVectFox(page);
        await row(page, 'Vael').locator('.vf-item').click();
        await button(page, 'Settings and locks').click();
    };
    const chat = page.locator('#vectfox_lock_this_chat');
    await open();
    await expect(chat).toBeDisabled();
    await expect(chat).toHaveCSS('cursor', 'not-allowed');
    await expect(page.locator('#vectfox_lock_this_char')).toBeDisabled();

    await openChat(page);
    await expect(chat).toBeEnabled();
    await chat.click();
    await page.evaluate(async () => {
        const { eventSource, event_types, chatId } = globalThis.SillyTavern.getContext();
        await eventSource.emit(event_types.CHAT_CHANGED, chatId); // The same chat, loaded again.
    });
    await expect(chat).toBeChecked();
    await page.locator('#vectfox_activation_save').click();
    await expect.poll(async () => (await savedSettings(page)).collections?.[VAEL]?.lockedToChatIds?.length).toBe(1);
    expect(errors).toEqual([]);
});
