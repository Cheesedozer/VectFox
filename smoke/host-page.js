import { expect } from '@playwright/test';

const LOCAL = /^(127\.0\.0\.1|localhost)$/;

/**
 * Blocks every request that leaves this machine, skips the welcome of a new profile (the host
 * saves nothing until it is answered), and collects VectFox's uncaught errors.
 */
export async function prepare(page) {
    const errors = [];
    page.on('pageerror', error => { if (/VectFox/i.test(error.stack || error.message)) errors.push(error.stack || error.message); });
    await page.route(url => !LOCAL.test(url.hostname), route => route.abort());
    await page.route('**/api/settings/get', async route => {
        const response = await route.fetch();
        const body = await response.json();
        body.settings = JSON.stringify({ ...JSON.parse(body.settings), firstRun: false });
        await route.fulfill({ response, json: body });
    });
    return errors;
}

/** Opens the host, or reloads it, and waits until VectFox has started and settings can be saved. */
export async function openHost(page) {
    const initialized = page.waitForEvent('console', {
        predicate: message => message.text().includes('VectFox: ✅ Initialized successfully'),
        timeout: 60_000,
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await initialized;
    await expect.poll(() => page.evaluate(async () => (await import('/script.js')).settingsReady), { timeout: 30_000 }).toBe(true);
    // The host's loading screen is a dialog, so it holds the focus until it goes.
    await expect(page.locator('#loader')).toHaveCount(0, { timeout: 30_000 });
}

/** Opens the host with VectFox's default settings, whatever earlier tests saved. */
export async function openHostFresh(page) {
    await openHost(page);
    await page.evaluate(async () => {
        // Hidden from saving, not deleted: background work could write an empty record before the
        // reload, and VectFox takes that for a profile from before 'standard' was the default.
        const all = globalThis.SillyTavern.getContext().extensionSettings;
        Object.defineProperty(all, 'vectfox', { value: { ...all.vectfox }, enumerable: false, writable: true });
        await (await import('/script.js')).saveSettings();
    });
    await openHost(page);
}

/** VectFox's settings as stored on the server. */
export const savedSettings = page => page.evaluate(async () => {
    const { getRequestHeaders } = await import('/script.js');
    const response = await fetch('/api/settings/get', { method: 'POST', headers: getRequestHeaders(), body: '{}' });
    return JSON.parse((await response.json()).settings).extension_settings.vectfox ?? {};
});
