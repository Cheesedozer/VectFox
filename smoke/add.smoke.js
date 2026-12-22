/** The Add content tab: every kind of content shows its form, nothing gets lost, and a run ends in the Archive. */
import { test, expect } from '@playwright/test';
import { installFakePlugin, sampleCollections } from './fake-plugin.js';
import { openHostFresh, prepare } from './host-page.js';

const openAdd = async page => {
    await page.evaluate(() => document.getElementById('VectFox_open_console').click());
    await page.locator('#VectFox_tab_add').click();
};
const kind = (page, name) => page.locator('#VectFox_panel_add .vf-groups').getByRole('button', { name });

async function start(page) {
    const errors = await prepare(page);
    await installFakePlugin(page, sampleCollections());
    await openHostFresh(page);
    const welcome = page.getByRole('dialog', { name: 'Welcome' });
    await page.addLocatorHandler(welcome, () => welcome.getByRole('button', { name: 'Close' }).click());
    await openAdd(page);
    return errors;
}

test('every kind of content has its own form', async ({ page }) => {
    const errors = await start(page);
    const forms = {
        'Chat History': ['#vectfox_cv_startfrom', '#vectfox_cv_chat_upload_zone'],
        'Lorebook / World Info': ['#vectfox_cv_source_select', '#vectfox_cv_strategy', '#vectfox_cv_include_disabled'],
        'Character Card': ['#vectfox_cv_source_select', '[name="vectfox_cv_field"][value="description"]'],
        'URL / Webpage': ['#vectfox_cv_fetch_url', '#vectfox_cv_reformat_run', '#vectfox_cv_chunk_size'],
        'Custom Document': ['#vectfox_cv_paste_text', '#vectfox_cv_doc_name', '#vectfox_cv_reformat_dedup_collections input'],
        'Wiki Page': ['#vectfox_cv_wiki_open_picker', '#vectfox_cv_strategy'],
        'YouTube Transcript': ['#vectfox_cv_fetch_youtube', '#vectfox_cv_youtube_lang'],
    };
    for (const [name, controls] of Object.entries(forms)) {
        await kind(page, name).click();
        await expect(page.locator('#vectfox_cv_title')).toHaveText(name);
        for (const control of controls) await expect(page.locator(control).first(), `${name}: ${control}`).toBeVisible();
        await expect(page.locator('#vectfox_cv_startfrom_section')).toBeVisible({ visible: name === 'Chat History' });
    }
    await kind(page, 'Custom Document').click();
    await expect(page.locator('#vectfox_cv_reformat_dedup_collections label').filter({ hasText: 'Lantern Road' })).toHaveText(/^Lantern Road\s+Document$/);
    expect(errors).toEqual([]);
});

test('text stays while you look elsewhere, can be previewed, and is stored', async ({ page }) => {
    const errors = await start(page);
    await kind(page, 'Custom Document').click();
    await page.locator('#vectfox_cv_paste_text').fill('# Vael\n\nThe harbour gate has three keys.\n\nThe guild asks 3 < 4 coins.');
    await page.locator('#vectfox_cv_doc_name').fill('Notes on Vael');
    await page.locator('#vectfox_cv_strategy').selectOption('paragraph');

    await page.locator('#VectFox_tab_settings').click();
    await page.locator('#VectFox_console_close').click();
    await expect(page.locator('#VectFox_console')).toBeHidden();
    await openAdd(page);
    await expect(page.locator('#vectfox_cv_doc_name')).toHaveValue('Notes on Vael');
    await expect(page.locator('#vectfox_cv_strategy')).toHaveValue('paragraph');

    await page.locator('#vectfox_cv_preview_btn').click();
    await expect(page.locator('.vf-preview li').last()).toContainText('The guild asks 3 < 4 coins.');

    // A file is used only while "Upload File" is chosen.
    const file = { name: 'Other.txt', mimeType: 'text/plain', buffer: Buffer.from('Something else entirely, from a file.') };
    await page.getByText('Upload File', { exact: true }).click();
    await page.locator('#vectfox_cv_doc_file_input').setInputFiles(file);
    await expect(page.locator('#vectfox_cv_doc_upload_filename')).toHaveText('Other.txt');
    await page.locator('#vectfox_cv_preview_btn').click();
    await expect(page.locator('.vf-preview')).toContainText('from a file');
    await page.getByText('Paste Text', { exact: true }).click();
    await page.locator('#vectfox_cv_preview_btn').click();
    await expect(page.locator('.vf-preview')).toContainText('three keys');

    // Nothing can be changed during the run; afterwards the Archive shows.
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route(/\/(chunks\/insert|api\/vector\/insert)$/, async route => { await held; await route.fulfill({ json: { success: true } }); });
    await page.locator('#vectfox_cv_vectorize').click();
    await expect(page.locator('#VectFox_progress_panel section')).toBeVisible();
    await expect(page.locator('#vectfox_cv_vectorize')).toBeDisabled();
    await expect(page.locator('#vectfox_cv_stop')).toBeVisible();
    await expect(page.locator('#vectfox_cv_source_section')).toHaveAttribute('inert', '');
    release();
    await expect(page.locator('#VectFox_panel_archive')).toBeVisible();
    await expect(page.locator('#vectfox_cv_stop')).toBeHidden();
    await page.locator('#VectFox_progress_close').click();
    await expect(page.locator('#VectFox_progress_panel')).toBeHidden();
    await page.locator('#VectFox_tab_add').click();
    await expect(page.locator('#vectfox_cv_paste_text')).toHaveValue('');
    expect(errors).toEqual([]);
});
