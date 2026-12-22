import { test, expect } from '@playwright/test';

test('the Last Search window shows what a search found, without running HTML from it', async ({ page }) => {
    const errors = [];
    page.on('pageerror', error => { if (/VectFox/i.test(error.stack)) errors.push(error.stack); });
    const initialized = page.waitForEvent('console', { predicate: m => m.text().includes('VectFox: ✅ Initialized successfully') });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await initialized;

    const press = () => page.evaluate(() => document.getElementById('VectFox_search_debug').click());
    await press();
    await expect(page.locator('.toast', { hasText: 'No lorebook or document search yet' })).toBeVisible();

    await page.evaluate(async () => {
        const url = '/scripts/extensions/third-party/VectFox/core/search-debug-data.js';
        const { createDebugData, addTrace, recordChunkFate, setLastSearchDebug } = await import(url);
        const evil = '<img src=x onerror="window.hacked = true">';
        const chunk = (hash, score, text) => ({
            hash, score, text, index: 0, collectionId: `vf_document_${evil}`, matchedQueryKeywords: [`a" onmouseover="${evil}`],
            metadata: { score, keywords: [{ text: evil, weight: 1.5 }] },
        });
        const search = (chunks, injected) => {
            const data = createDebugData();
            Object.assign(data, { query: `Where is the guard? ${evil}`, collectionId: evil, settings: { threshold: 0.4, topK: 5 } });
            Object.assign(data.stages, { initial: chunks, afterThreshold: chunks.slice(0, 2), afterConditions: chunks.slice(0, 2), injected });
            addTrace(data, 'init', evil, { evil });
            for (const c of chunks) recordChunkFate(data, c.hash, 'vector_search', 'passed');
            recordChunkFate(data, 2, 'injection', 'skipped', 'Already in current chat context - no injection needed');
            recordChunkFate(data, 3, 'threshold', 'dropped', 'Score 0.200 < threshold 0.4');
            for (const c of injected) recordChunkFate(data, c.hash, 'final', 'injected');
            if (injected.length) data.injection = { verified: true, text: evil, position: 0, depth: 2, charCount: 40 };
            setLastSearchDebug(data);
        };
        const chunks = [
            { ...chunk(1, 0.82, `The guard lives by the gate. ${evil}`), originalScore: 0.72 },
            chunk(2, 0.6, 'The guard waves.'),
            chunk(3, 0.2, 'A recipe for soup.'),
        ];
        search(chunks, []);
        search(chunks, [chunks[0]]);
    });
    await press();

    // Real clicks would land on the welcome dialog of a new profile.
    const click = locator => locator.dispatchEvent('click');
    const popup = page.locator('#VectFox_search_debug_modal');
    await expect(popup).toBeVisible();
    const results = popup.locator('.vf-result');
    await expect(results.locator('summary')).toHaveText([/Used/, /Already in current chat/, /Score 0.200/]);
    await expect(popup).toContainText('Search 0.720 + keywords 0.100 = 0.820');
    await expect(popup.locator('.vf-rows')).toContainText('Below the relevance threshold of 0.4');
    // Closed until they are wanted.
    for (const details of await popup.locator('details').all()) {
        await expect(details.locator('pre').first()).toBeHidden();
        await details.evaluate(el => { el.open = true; });
        await expect(details.locator('pre').first()).toBeVisible();
    }
    await popup.locator('[name="vectfox_debug_stage"][value="injected"]').evaluate(el => el.click());
    await expect(results).toHaveCount(1);

    // The older search, where nothing was used.
    await popup.locator('#VectFox_debug_history').selectOption('1');
    await expect(popup.getByRole('alert')).toContainText('Nothing was used');
    await expect(popup).toContainText('This is normal');
    await expect(results).toHaveCount(3);

    expect(await popup.locator('img').count()).toBe(0);
    expect(await page.evaluate(() => window.hacked)).toBeUndefined();
    await click(popup.locator('#VectFox_search_debug_close'));
    await expect(popup).toHaveCount(0);
    expect(errors).toEqual([]);
});
