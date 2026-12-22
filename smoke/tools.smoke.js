/** Text cleaning, the Wiki Picker, and the small windows of a collection. */
import { test, expect } from '@playwright/test';
import { installFakePlugin, sampleCollections } from './fake-plugin.js';
import { openHostFresh, prepare, savedSettings } from './host-page.js';

const UI = '/scripts/extensions/third-party/VectFox/ui';

async function start(page) {
    const errors = await prepare(page);
    await installFakePlugin(page, sampleCollections());
    await openHostFresh(page);
    const welcome = page.getByRole('dialog', { name: 'Welcome' });
    await page.addLocatorHandler(welcome, () => welcome.getByRole('button', { name: 'Close' }).click());
    return errors;
}

test('cleaning rules are checked, saved, or left as they were', async ({ page }) => {
    const errors = await start(page);
    const open = () => page.evaluate(() => document.getElementById('VectFox_text_cleaning').click());
    const dialog = page.locator('#VectFox_text_cleaning_modal');
    await open();
    await dialog.getByRole('button', { name: 'Add a rule' }).click();
    await dialog.getByLabel('Name of rule 1').fill('Dice');
    await dialog.getByLabel('What rule 1 finds').fill('/[dice/g');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByRole('alert').filter({ visible: true })).toContainText('doesn\'t work');
    await dialog.getByLabel('What rule 1 finds').fill('/dice/gi');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();
    const { cleaning } = await savedSettings(page);
    expect(cleaning.customPatterns).toMatchObject([{ name: 'Dice', pattern: 'dice', flags: 'gi', enabled: true }]);

    await open();
    await dialog.getByLabel('What to remove').selectOption('nuclear');
    await expect(dialog.locator('[data-builtin]:checked')).toHaveCount(1);
    await dialog.locator('#VectFox_tcm_test_pattern').fill('/a+/g');
    await dialog.locator('#VectFox_tcm_test_input').fill('baab');
    await expect(dialog.locator('#VectFox_tcm_test_result')).toHaveText('bb');
    await page.keyboard.press('Escape');
    await page.getByText('Don\'t save').click();
    await expect(dialog).toBeHidden();
    expect((await savedSettings(page)).cleaning).toEqual(cleaning);
    expect(errors).toEqual([]);
});

test('wiki pages are found, chosen and handed on', async ({ page }) => {
    const errors = await start(page);
    // A small MediaWiki, answered from here.
    await page.route('https://vael.example/**', route => {
        const query = new URL(route.request().url()).searchParams;
        const page = (title, i) => ({ pageid: i + 1, ns: 0, title, index: i });
        const pages = ['Orla <b>Marsh</b>', 'The Gate'].map(page);
        const json = query.get('action') === 'parse'
            ? { parse: { title: query.get('page'), pageid: 1, text: `<p>The guard lives by the gate of ${query.get('page')?.length} keys. It is a long story, told by many.</p>`, categories: [], sections: [] } }
            : { query: { general: { sitename: 'Vael Wiki', generator: 'MediaWiki 1.41', server: 'https://vael.example', scriptpath: '', articlepath: '/wiki/$1' }, statistics: { articles: 2 }, prefixsearch: pages, search: pages, allcategories: [{ category: 'People', pages: 2, size: 2 }], categorymembers: pages, pages }, batchcomplete: true };
        return route.fulfill({ json, headers: { 'access-control-allow-origin': '*' } });
    });
    await page.evaluate(async UI => {
        const { openWikiPicker } = await import(`${UI}/wiki-library.js`);
        await openWikiPicker({ onUse: async () => { window.used = true; } });
    }, UI);
    const dialog = page.locator('#vectfox_wiki_library_modal');
    await dialog.getByLabel('Link to the wiki').fill('https://vael.example/api.php');
    await page.keyboard.press('Enter');
    await dialog.getByLabel('Search page titles').fill('a');
    const orla = dialog.getByRole('checkbox', { name: 'Orla <b>Marsh</b>' });
    await orla.check();
    await expect(orla).toBeFocused();
    await expect(dialog.locator('#vectfox_wl_selected_title')).toHaveText('Chosen (1)');

    await dialog.getByRole('radio', { name: 'Categories' }).check();
    await dialog.getByRole('button', { name: /People/ }).click();
    await dialog.getByRole('button', { name: 'Choose all' }).click();
    await expect(dialog.locator('#vectfox_wl_selected_title')).toHaveText('Chosen (2)');
    await dialog.getByRole('button', { name: 'Remove The Gate' }).click();
    await expect(dialog.locator('#vectfox_wl_footer_summary')).toHaveText('1 page chosen, 1 to download');
    await dialog.getByRole('button', { name: 'Download and continue' }).click();
    await expect(dialog).toBeHidden();
    expect(await page.evaluate(() => window.used)).toBe(true);
    expect(errors).toEqual([]);
});

test('the size check opens the longest entry', async ({ page }) => {
    const errors = await start(page);
    await page.evaluate(async UI => {
        const { openSizeInspectorModal } = await import(`${UI}/size-inspector.js`);
        openSizeInspectorModal({ onJumpToEntry: (key, hash) => { window.jumped = [key, hash]; } });
    }, UI);
    const dialog = page.locator('#vectfox_size_inspector_modal');
    await dialog.locator('[data-collection="0"]').click();
    await dialog.getByRole('button', { name: 'Edit' }).first().click();
    await expect(dialog).toBeHidden();
    expect(await page.evaluate(() => window.jumped.filter(Boolean).length)).toBe(2);
    expect(errors).toEqual([]);
});
