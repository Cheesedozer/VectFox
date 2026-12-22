import { test, expect } from '@playwright/test';

test('VectFox loads, renders its settings and handles a generation', async ({ page }) => {
    const failures = [];
    let initialized = false;
    page.on('pageerror', error => {
        if (/VectFox/i.test(error.stack || error.message)) failures.push(error.stack || error.message);
    });
    page.on('console', message => {
        const text = message.text();
        if (text.includes('VectFox: ✅ Initialized successfully')) initialized = true;
        if (message.type() === 'error' && /VectFox/i.test(text)) failures.push(text);
    });
    page.on('response', response => {
        if (response.status() >= 400 && response.url().includes('/third-party/VectFox/')) {
            failures.push(`${response.status()} ${response.url()}`);
        }
    });

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect.poll(() => initialized || failures.length > 0, { timeout: 60_000 }).toBe(true);
    expect(failures).toEqual([]);

    await expect(page.locator('#VectFox_settings')).toBeAttached();

    const state = await page.evaluate(async () => {
        await globalThis.vectfox_rearrangeChat([{ mes: 'Hello there', is_user: true, name: 'User' }], 8000, () => {}, 'normal');
        return {
            backend: globalThis.SillyTavern.getContext().extensionSettings.vectfox.vector_backend,
            emotionApi: typeof window.VectFoxEmotionClassifier,
        };
    });
    // A new profile must work without the Similharity plugin or a Qdrant server.
    expect(state).toEqual({ backend: 'standard', emotionApi: 'object' });
    expect(failures).toEqual([]);
});
