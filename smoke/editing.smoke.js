/** The entry editor and Settings and locks: what is typed there is saved, undone and asked about. */
import { test, expect } from '@playwright/test';
import { openHostFresh, prepare, savedSettings } from './host-page.js';
import { installFakePlugin, sampleCollections } from './fake-plugin.js';

const id = 'vf_document_user_Lantern_Road_1700000000002';

async function openCollection(page) {
    const errors = await prepare(page);
    const calls = await installFakePlugin(page, sampleCollections());
    await openHostFresh(page);
    const welcome = page.getByRole('dialog', { name: 'Welcome' });
    await page.addLocatorHandler(welcome, () => welcome.getByRole('button', { name: 'Close' }).click());
    await page.evaluate(() => document.getElementById('VectFox_open_console').click());
    await page.locator('.vf-item').filter({ hasText: 'Lantern Road' }).click();
    return { errors, calls };
}

const press = (page, name) => page.getByRole('button', { name, exact: true });
const answer = (page, name) => page.locator('dialog.popup[open]').getByText(name, { exact: true }).click();

test('entries are edited together, saved, and undone', async ({ page }) => {
    const { errors, calls } = await openCollection(page);
    await press(page, 'Edit entries').click();
    const editor = page.locator('#VectFox_visualizer_modal');
    const entry = name => editor.locator('.vf-pick > button').filter({ hasText: name });
    const save = page.locator('#VectFox_visualizer_save');
    await expect(entry('Odd')).toContainText('<b>Odd</b> name');
    await expect(save).toBeDisabled();

    // Tab stays inside, also past the closed "Storage", which holds fields.
    await editor.locator('summary').last().focus();
    await page.keyboard.press('Tab');
    await expect(editor.getByRole('button', { name: 'Close' })).toBeFocused();

    await entry('The inn').click();
    await page.locator('#VectFox_chunk_context').fill('A promise');
    await page.locator('#VectFox_keyword_input').fill('road:1x');
    await page.keyboard.press('Enter');
    await expect(editor.locator('.vf-chips')).toContainText('road 1x');
    await press(page, 'Edit as text').click();
    await expect(page.locator('#VectFox_keywords_plaintext')).toHaveValue('road:1x');

    // Other entries can be looked at in between.
    await entry('Storm').click();
    await press(page, 'Add a rule').click();
    await editor.locator('.vf-rules textarea').fill('storm\nrain');
    await expect(entry('The inn')).toContainText('Not saved yet');
    await expect(page.locator('#VectFox_unsaved')).toContainText('2 entries changed');

    await save.click();
    await expect(save).toBeDisabled();
    await expect(page.locator('#VectFox_unsaved')).toBeEmpty();
    const saved = calls.filter(({ path }) => /metadata/.test(path) && !/collection/.test(path)).map(call => JSON.stringify(call));
    expect(saved.find(call => call.includes('A promise'))).toContain('"road"');
    expect(saved.find(call => call.includes('"rain"'))).toContain('"enabled":true');

    await editor.locator('.vf-rules textarea').fill('snow');
    await page.keyboard.press('Escape');
    await answer(page, 'Keep editing');
    await expect(editor).toBeVisible();
    await press(page, 'Undo all changes').click();
    await answer(page, 'Undo');
    await expect(editor.locator('.vf-rules textarea')).toHaveValue('storm\nrain');

    await press(page, 'Select several').click();
    await editor.locator('.vf-bulk').first().check();
    await editor.locator('#VectFox_bulk_disable').click();
    await expect(editor.locator('.vf-pick').first()).toContainText('Off');
    await page.locator('#VectFox_visualizer_close').click();
    await answer(page, 'Don\'t save');
    await expect(editor).toBeHidden();
    await expect(press(page, 'Edit entries')).toBeFocused();
    expect(errors).toEqual([]);
});

test('settings and locks are saved, or not', async ({ page }) => {
    const { errors } = await openCollection(page);
    const stored = async () => (await savedSettings(page)).collections?.[`vectra:${id}`];
    const open = press(page, 'Settings and locks');
    const dialog = page.locator('#vectfox_activation_editor_modal');
    await open.click();
    await expect(page.locator('#vectfox_settings_status_check')).toContainText('It has 3 entries.');
    await page.locator('#vectfox_triggers_input').fill('road, lantern\n/inn/i');
    await page.locator('#vectfox_collection_position').selectOption('1');
    await expect(page.locator('#vectfox_collection_depth_row')).toBeVisible();
    await press(page, 'Add a rule').click();
    await dialog.locator('.vf-rules select[data-do="type"]').selectOption('messageCount');
    await dialog.locator('.vf-rules [data-key="count"]').fill('12');
    await page.locator('#vectfox_activation_save').click();
    await expect(dialog).toBeHidden();
    await expect.poll(async () => (await stored())?.triggers).toEqual(['road', 'lantern', '/inn/i']);
    expect(await stored()).toMatchObject({
        position: 1, depth: 2,
        conditions: { enabled: true, logic: 'AND', rules: [{ type: 'messageCount', negate: false, settings: { operator: 'gte', count: 12 } }] },
    });

    await open.click();
    await dialog.getByRole('button', { name: 'Remove rule 1' }).click();
    await page.locator('#vectfox_activation_cancel').click();
    await answer(page, 'Don\'t save');
    await expect(dialog).toBeHidden();
    await open.click();
    await expect(dialog.locator('.vf-rules [data-key="count"]')).toHaveValue('12');
    await page.keyboard.press('Escape'); // Nothing changed: nothing to ask.
    await expect(dialog).toBeHidden();
    expect(errors).toEqual([]);
});
