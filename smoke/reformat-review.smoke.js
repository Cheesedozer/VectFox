/** The review of Auto-Reformat's entries: edits survive filters and pages, and only what is kept is stored. */
import { test, expect } from '@playwright/test';
import { openHostFresh, prepare } from './host-page.js';

test('new entries can be checked, edited and accepted', async ({ page }) => {
    const errors = await prepare(page);
    await openHostFresh(page);
    const welcome = page.getByRole('dialog', { name: 'Welcome' });
    await page.addLocatorHandler(welcome, () => welcome.getByRole('button', { name: 'Close' }).click());
    await page.evaluate(async () => {
        const { openReformatReview } = await import('/scripts/extensions/third-party/VectFox/ui/reformat-review.js');
        const chunks = Array.from({ length: 60 }, (_, i) => ({ name: `Entry ${i}`, body: `Text ${i}`, entry_type: 'location', aliases: [], keywords: ['k'], relationships: [{ target: 'Orla', type: 'is the friend of' }] }));
        Object.assign(chunks[1], { name: '<b>Ghost</b>', _nameGrounded: false });
        openReformatReview({
            chunks, sourceText: 'The whole source', sourceName: 'Vael', warnings: ['One part failed'],
            toUpdateExisting: [{ existingName: 'Gate', collectionId: 'vf_x', score: .9, updatedEntry: { body: 'Old and new' }, sourceEntry: { name: 'Gate', body: 'New' } }],
            onAccept: (entries, updates) => { window.accepted = { entries, updates }; },
            onDiscard: () => { window.discarded = true; },
        });
    });
    const dialog = page.locator('#vectfox_rr_modal');
    const cards = dialog.locator('.vf-review');
    await expect(cards).toHaveCount(1); // What needs a look comes first.
    await expect(cards).toContainText('"<b>Ghost</b>" is not in the source');
    await cards.getByRole('checkbox', { name: 'Keep' }).uncheck();

    await dialog.getByText(/^Joined/).click();
    await cards.getByRole('checkbox').uncheck();

    await dialog.getByText('All (60)').click();
    await expect(cards).toHaveCount(50);
    await dialog.getByRole('button', { name: 'Show 10 more of 10' }).click();
    await expect(cards).toHaveCount(60);
    await cards.last().locator('textarea').fill('Changed');
    await cards.last().locator('summary').click();
    await cards.last().getByLabel('Other names').fill('Last, Final');
    await dialog.locator('#vectfox_rr_search').fill('final');
    await expect(cards).toHaveCount(1);
    await expect(page.locator('#vectfox_rr_count')).toHaveText('59 of 60 new entries kept');

    await page.keyboard.press('Escape'); // Empties the search first.
    await expect(cards).toHaveCount(50);
    await page.locator('#vectfox_rr_accept').click();
    await expect(dialog).toBeHidden();
    const { entries, updates } = await page.evaluate(() => window.accepted);
    expect(updates).toEqual([]);
    expect(entries).toHaveLength(60); // 59, and the declined change as an entry of its own.
    expect(entries[58]).toMatchObject({ name: 'Entry 59', body: 'Changed', aliases: ['Last', 'Final'], relationships: [{ target: 'Orla', type: 'is the friend of' }], _editedInReview: true });
    expect(entries[59]).toEqual({ name: 'Gate', body: 'New' });
    expect(await page.evaluate(() => window.discarded)).toBeUndefined();
    expect(errors).toEqual([]);
});
