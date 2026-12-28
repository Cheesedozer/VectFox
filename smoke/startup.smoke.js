/** Loading the page right after the server started: the plugin has forgotten Qdrant, or Qdrant itself isn't running yet. */
import { test, expect } from '@playwright/test';
import { installFakePlugin, sampleCollections } from './fake-plugin.js';
import { openHost, openHostFresh, prepare } from './host-page.js';

const VAEL = 'qdrant:vf_lorebook_user_Vael_1700000000001';

const openChat = page => page.evaluate(async () => {
    const { selectCharacterById } = await import('/script.js');
    await selectCharacterById(0);
});
const known = page => page.evaluate(() => {
    const { vectfox_collection_registry: registry, enabled_world_info: lorebooks } = globalThis.SillyTavern.getContext().extensionSettings.vectfox;
    return { count: registry.length, lorebooks };
});

test('Qdrant collections stay usable when the server or Qdrant has just started', async ({ page }) => {
    const errors = await prepare(page);
    const welcome = page.getByRole('dialog', { name: 'Welcome' });
    await page.addLocatorHandler(welcome, () => welcome.getByRole('button', { name: 'Close' }).click());
    const qdrant = { running: true, connected: false };
    await installFakePlugin(page, sampleCollections().map(own => ({ ...own, backend: 'qdrant' })), { qdrant });
    await openHostFresh(page);
    await openChat(page);
    await page.evaluate(async key => {
        const context = globalThis.SillyTavern.getContext();
        const settings = context.extensionSettings.vectfox;
        settings.vector_backend = 'qdrant';
        settings.collections[key] = { enabled: true, creatorHandle: 'user', lockedToChatIds: [context.chatId] };
        await (await import('/script.js')).saveSettings();
    }, VAEL);

    // The first load ever: found although nothing had connected the plugin to Qdrant.
    qdrant.connected = false;
    await openHost(page);
    await openChat(page);
    await expect.poll(() => known(page)).toEqual({ count: 4, lorebooks: true });

    // Qdrant starts after the page.
    Object.assign(qdrant, { running: false, connected: false });
    await openHost(page);
    await openChat(page);
    await expect.poll(() => known(page)).toEqual({ count: 4, lorebooks: true });
    await page.evaluate(() => document.getElementById('VectFox_open_console').click());
    const archive = page.locator('#VectFox_panel_archive');
    await expect(archive).toContainText('Qdrant isn\'t answering');
    await archive.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => known(page)).toEqual({ count: 4, lorebooks: true });
    expect(await page.evaluate(key => globalThis.SillyTavern.getContext().extensionSettings.vectfox.collections[key].lockedToChatIds.length, VAEL)).toBe(1);

    qdrant.running = true;
    await expect(archive).not.toContainText('Qdrant isn\'t answering', { timeout: 30_000 }); // By itself.
    await expect(page.getByRole('switch', { name: 'Use Vael in this chat' })).toHaveAttribute('aria-checked', 'true');
    expect(errors).toEqual([]);
});
