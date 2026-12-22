/** The 3D map in the Archive tab. The test computers have no graphics card, so it is told to accept that. */
import { test, expect } from '@playwright/test';
import { installFakePlugin, sampleCollections } from './fake-plugin.js';
import { openHostFresh, prepare } from './host-page.js';

const openVectFox = page => page.evaluate(() => document.getElementById('VectFox_open_console').click());
const drawn = page => page.evaluate(() => globalThis.vectfoxDrawn);

async function start(page, { software = true } = {}) {
    const errors = await prepare(page);
    await page.setViewportSize({ width: 1000, height: 600 });
    await page.addInitScript(accept => {
        globalThis.vectfoxDrawn = 0;
        const { getContext } = HTMLCanvasElement.prototype;
        HTMLCanvasElement.prototype.getContext = function (type, options) {
            return type === 'webgl2' && !accept ? null : getContext.call(this, type, { ...options, failIfMajorPerformanceCaveat: false });
        };
        const { blitFramebuffer } = WebGL2RenderingContext.prototype; // Once per picture.
        WebGL2RenderingContext.prototype.blitFramebuffer = function (...args) {
            globalThis.vectfoxDrawn++;
            return blitFramebuffer.apply(this, args);
        };
    }, software);
    await installFakePlugin(page, sampleCollections());
    await openHostFresh(page);
    const welcome = page.getByRole('dialog', { name: 'Welcome' });
    await page.addLocatorHandler(welcome, () => welcome.getByRole('button', { name: 'Close' }).click());
    return errors;
}

/** Whether pictures are still being drawn. */
async function isMoving(page) {
    const before = await drawn(page);
    await page.waitForTimeout(700);
    return await drawn(page) > before + 1;
}

test('the map shows the collections, opens them, and rests when it is not seen', async ({ page }) => {
    const errors = await start(page);
    await openVectFox(page);
    const label = page.locator('.vf-map span', { hasText: 'Vael' });
    await expect(page.locator('.vf-map span')).toHaveCount(3);
    await expect(label).toHaveCSS('opacity', '1', { timeout: 20_000 });
    expect(await isMoving(page)).toBe(true);

    // Reduced: everything comes to rest.
    await page.locator('#VectFox_tab_settings').click();
    await page.locator('[data-group="look"]').click();
    await page.getByRole('radio', { name: 'Reduced' }).check();
    await expect.poll(() => isMoving(page)).toBe(false); // Another tab.
    await page.locator('#VectFox_tab_archive').click();
    await expect.poll(() => isMoving(page), { timeout: 15_000 }).toBe(false);

    // A planet is just above its name.
    const box = await label.boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y - 12);
    await expect(page.locator('.vf-list h2')).toHaveText('Vael');
    await expect(label).toHaveCSS('opacity', '0');
    await page.keyboard.press('Escape');

    await page.locator('#VectFox_archive_search').fill('mainmast');
    await page.getByText('Exact words', { exact: true }).click();
    await page.locator('#VectFox_archive_find').click();
    await expect(page.locator('.vf-map .vf-lit')).toHaveText(['Lantern Road']);

    await page.locator('#VectFox_console_close').click();
    await expect(page.locator('#VectFox_console')).toBeHidden();
    await expect.poll(() => isMoving(page)).toBe(false);
    expect(errors).toEqual([]);
});

test('without WebGL, the drawing stays', async ({ page }) => {
    const errors = await start(page, { software: false });
    await openVectFox(page);
    await expect(page.locator('.vf-item')).toHaveCount(3);
    await expect(page.locator('.vf-core > svg')).toBeVisible();
    await expect(page.locator('.vf-map > *')).toHaveCount(0);
    expect(errors).toEqual([]);
});
