/** The VectFox window and its card in the Extensions panel. */
import { test, expect } from '@playwright/test';
import { openHost, openHostFresh, prepare, savedSettings } from './host-page.js';

/** Opens VectFox in the Extensions panel and presses Open VectFox, with real clicks. */
async function openFromCard(page) {
    // SillyBunny greets a new profile over everything.
    const welcome = page.getByRole('dialog', { name: 'Welcome' });
    await page.addLocatorHandler(welcome, () => welcome.getByRole('button', { name: 'Close' }).click());

    const bunny = page.locator('[title="Quick Access: Extensions"]');
    if (await bunny.count()) {
        await bunny.click();
        await page.getByRole('button', { name: /VectFox/ }).first().click();
    } else {
        await page.locator('#extensions-settings-button > .drawer-toggle').click();
    }
    await page.locator('#VectFox_open_console').click();
    await expect(page.locator('#VectFox_console')).toBeVisible();
}

/** Whether an element is what the user sees and clicks at its middle. */
const isOnTop = locator => locator.evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
});

test('the window opens from the card, takes the keys and gives the focus back', async ({ page }) => {
    const errors = await prepare(page);
    await openHostFresh(page);
    await openFromCard(page);
    // On a phone too: SillyTavern lays its page out differently there.
    for (const size of [page.viewportSize(), { width: 390, height: 844 }]) {
        await page.setViewportSize(size);
        await expect.poll(() => page.locator('#VectFox_console').boundingBox()).toEqual({ x: 0, y: 0, ...size });
        expect(await page.locator('#VectFox_console').evaluate(el => el.scrollWidth)).toBe(size.width);
        await expect.poll(() => isOnTop(page.locator('#VectFox_console_close'))).toBe(true); // After the opening animation.
    }
    await page.setViewportSize({ width: 1280, height: 720 });

    await page.locator('#VectFox_tab_archive').click();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#VectFox_panel_add')).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#VectFox_panel_settings')).toBeVisible();
    await expect(page.locator('#VectFox_panel_archive')).toBeHidden();
    await expect(page.locator('#VectFox_tab_settings')).toBeFocused();

    for (const key of ['Tab', 'Shift+Tab']) for (let i = 0; i < 9; i++) {
        await page.keyboard.press(key);
        expect(await page.evaluate(() => document.getElementById('VectFox_console').contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(page.locator('#VectFox_console')).toBeHidden();
    await expect(page.locator('#VectFox_open_console')).toBeVisible(); // The panel behind it stayed open.
    await expect(page.locator('#VectFox_open_console')).toBeFocused();
    expect(errors).toEqual([]);
});

test('older windows and questions open on top of the window', async ({ page }) => {
    const errors = await prepare(page);
    await openHost(page);
    await openFromCard(page);

    await page.locator('#VectFox_panel_archive').getByRole('button', { name: 'Add content' }).first().click();
    await expect(page.locator('#VectFox_panel_add')).toBeVisible();
    await page.locator('#vectfox_cv_manage_cleaning').click();
    const closeContent = page.locator('#VectFox_tcm_close');
    await expect.poll(() => isOnTop(closeContent)).toBe(true);
    await closeContent.click();
    await expect(closeContent).toBeHidden();
    await expect(page.locator('#VectFox_console')).toBeVisible();

    await page.evaluate(async () => {
        const { confirmDialog } = await import('/scripts/extensions/third-party/VectFox/ui/popup-dialogs.js');
        void confirmDialog('Sure?');
    });
    const ok = page.locator('dialog[open] .popup-button-ok');
    await expect(ok).toBeVisible();
    await expect.poll(() => isOnTop(ok)).toBe(true);
    await ok.click();
    expect(errors).toEqual([]);
});

test('look and motion apply at once and survive a reload', async ({ page }) => {
    const errors = await prepare(page);
    await openHostFresh(page);
    await openFromCard(page);
    const look = () => page.locator('#VectFox_card').evaluate(el => [el.dataset.vfTheme, el.dataset.vfMotion]);
    const colour = () => page.locator('#VectFox_console').evaluate(el => getComputedStyle(el).backgroundColor);
    expect(await look()).toEqual(['own', 'full']);
    const own = await colour();

    await page.locator('#VectFox_tab_settings').click();
    await page.locator('[data-group="look"]').click();
    await page.getByRole('radio', { name: 'Match SillyTavern' }).check();
    await page.getByRole('radio', { name: 'Reduced' }).check();
    expect(await look()).toEqual(['host', 'reduced']);
    expect(await colour()).not.toBe(own);
    expect(await colour()).toMatch(/^(rgb|color)\((?!.*\/)/); // Solid: the chat must not show through.
    await expect.poll(async () => {
        const { ui_theme, ui_motion } = await savedSettings(page);
        return [ui_theme, ui_motion];
    }).toEqual(['host', 'reduced']);

    await openHost(page);
    expect(await look()).toEqual(['host', 'reduced']);
    expect(errors).toEqual([]);
});

test('motion starts off when the device asks for less', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await prepare(page);
    await openHostFresh(page);
    await openFromCard(page);
    await expect(page.locator('#VectFox_console')).toHaveAttribute('data-vf-motion', 'off');
    expect(await page.evaluate(() => document.getElementById('VectFox_console').getAnimations({ subtree: true }).length)).toBe(0);
});

test('Auto-Sync on the card follows the real control', async ({ page }) => {
    await prepare(page);
    await openHostFresh(page);
    const toggle = page.locator('#VectFox_card [role="switch"]');
    const real = page.locator('#VectFox_autosync_enabled');
    // No chat with memories is open, so it can't turn on.
    await toggle.dispatchEvent('click');
    await expect(page.locator('.toast').filter({ hasText: /chat/i }).first()).toBeAttached();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(real).not.toBeChecked();
    await expect(page.locator('#VectFox_card p')).not.toBeEmpty();
});

test('settings can be found, undone and opened from elsewhere', async ({ page }) => {
    const errors = await prepare(page);
    await openHostFresh(page);
    await openFromCard(page);
    await page.locator('#VectFox_tab_settings').click();
    const row = id => page.locator(`[data-row="${id}"]`);

    // Essentials leaves the rest out, and says so.
    await page.locator('[data-group="search"]').click();
    await expect(row('VectFox_query_depth')).toBeVisible();
    await expect(row('VectFox_min_chat_length')).toBeHidden();
    await page.getByRole('button', { name: 'Show them' }).click();
    await expect(row('VectFox_min_chat_length')).toBeVisible();

    // Only what applies to the choices made is there.
    await expect(row('VectFox_agentic_max_queries')).toBeHidden();
    await page.locator('#VectFox_agentic_retrieval_enabled').check();
    await expect(row('VectFox_agentic_max_queries')).toBeVisible();

    // Search looks in every group, at old names too.
    const find = page.locator('#VectFox_find_setting');
    await find.fill('main llm model');
    await expect(row('VectFox_summarize_model')).toBeVisible();
    await expect(row('VectFox_query_depth')).toBeHidden();
    await find.fill('qdrant host');
    await expect(page.getByText('1 matching setting doesn\'t apply')).toBeVisible();
    await find.fill('nothing is called this');
    await expect(page.getByText('No setting matches')).toBeVisible();
    await find.press('Escape');
    await expect(find).toHaveValue('');

    // Changed lists what differs, and Undo puts it back.
    await page.getByRole('radio', { name: 'Changed' }).check();
    await expect(page.locator('[data-row]:visible')).toHaveCount(1);
    await page.getByRole('button', { name: 'Undo: Let an AI plan the search' }).click();
    await expect(page.locator('#VectFox_agentic_retrieval_enabled')).not.toBeChecked();
    await page.locator('#VectFox_console_close').click();

    // Another part of VectFox can open one setting.
    await page.evaluate(async () => (await import('/scripts/extensions/third-party/VectFox/core/open-setting.js')).openSetting('VectFox_cjk_tokenizer_mode'));
    await expect(page.locator('#VectFox_cjk_tokenizer_mode')).toBeFocused();
    expect(errors).toEqual([]);
});
