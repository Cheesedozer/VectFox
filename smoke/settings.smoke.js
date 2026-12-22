/**
 * Every settings control must save the right key and show it again after a reload.
 * settings-fields.json lists the controls. A control that moves keeps its ID; one that
 * is added or removed on purpose is added to or removed from that list.
 *
 *   saves  - key in extension_settings.vectfox (dots for nested keys)
 *   set    - value to choose; left out, a checkbox is flipped and a text field gets its own ID
 *   stored - what is saved, when it isn't the control's own value
 *   also   - other keys that the control may change
 */
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { openHost, openHostFresh, prepare, savedSettings } from './host-page.js';

const LIST = JSON.parse(fs.readFileSync(new URL('./settings-fields.json', import.meta.url), 'utf-8'));
const FIELDS = LIST.fields;

const soft = expect.configure({ soft: true });
const at = (settings, key) => key.split('.').reduce((value, part) => value?.[part], settings);

/** Changes one control as a user would, and returns the settings before and after. */
const change = (page, id, set) => page.evaluate(([id, set]) => {
    const live = () => structuredClone(globalThis.SillyTavern.getContext().extensionSettings.vectfox);
    const el = document.getElementById(id);
    const before = live();
    if (el.type === 'checkbox') el.checked = !el.checked;
    else el.value = set ?? id;
    for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
    return { before, after: live(), shown: el.type === 'checkbox' ? el.checked : el.value, type: el.type };
}, [id, set]);

const shownValues = page => page.evaluate(ids => Object.fromEntries(ids.map(id => {
    const el = document.getElementById(id);
    return [id, el.type === 'checkbox' ? el.checked : el.value];
})), Object.keys(FIELDS));

test('the settings hold exactly the listed controls', async ({ page }) => {
    await prepare(page);
    await openHost(page);
    const found = await page.evaluate(() => {
        const ids = selector => [...document.querySelectorAll(`#VectFox_settings :is(${selector})`)]
            .map(el => (el.type === 'radio' ? el.name : el.id));
        const all = [...new Set([...ids('input, select, textarea'), ...ids('button[id]')])];
        return { all, repeated: all.filter(id => document.querySelectorAll(`[id="${id}"]`).length > 1) };
    });
    const listed = [...Object.keys(FIELDS), ...LIST.choices, ...LIST.secrets, ...LIST.needsCollections, ...LIST.notSaved, ...LIST.buttons];
    expect(found.all.sort()).toEqual(listed.sort());
    expect(found.repeated).toEqual([]);
});

test('every slider can show its default', async ({ page }) => {
    await prepare(page);
    await openHostFresh(page);
    const off = await page.evaluate(sliders => {
        const settings = globalThis.SillyTavern.getContext().extensionSettings.vectfox;
        return sliders
            .map(([id, key]) => ({ id, el: document.getElementById(id), stored: settings[key] }))
            .filter(({ el, stored }) => el.type === 'range' && typeof stored === 'number' && Number(el.value) !== stored)
            .map(({ id, el, stored }) => `${id} shows ${el.value}, stored is ${stored}`);
    }, Object.entries(FIELDS).map(([id, field]) => [id, field.saves]));
    expect(off).toEqual([]);
});

test('every control saves its setting and shows it after a reload', async ({ page }) => {
    const errors = await prepare(page);
    await openHostFresh(page);

    for (const [id, field] of Object.entries(FIELDS)) {
        await test.step(id, async () => {
            const { before, after, shown, type } = await change(page, id, field.set);
            const value = at(after, field.saves);
            soft(value, `${id} changes ${field.saves}`).not.toEqual(at(before, field.saves));

            const expected = 'stored' in field ? field.stored
                : type === 'range' || type === 'number' || typeof value === 'number' ? Number(shown) : shown;
            soft(value, `${id} stores what it shows`).toEqual(expected);
            await soft.poll(async () => at(await savedSettings(page), field.saves), { message: `${id} is stored on the server`, intervals: [50, 100, 250] }).toEqual(value);

            // One level down, for debug_domain. The rest is filled in by VectFox at any time.
            const flat = settings => Object.fromEntries(Object.entries(settings).flatMap(([key, v]) =>
                key === 'debug_domain' ? Object.entries(v).map(([k, x]) => [`${key}.${k}`, x]) : [[key, v]]));
            const [a, b] = [flat(before), flat(after)];
            const changed = Object.keys(b).filter(key => key in a && JSON.stringify(a[key]) !== JSON.stringify(b[key]));
            soft(changed.filter(key => key !== field.saves && !field.also?.includes(key)), `${id} changes nothing else`).toEqual([]);
        });
    }

    const settings = () => page.evaluate(() => structuredClone(globalThis.SillyTavern.getContext().extensionSettings.vectfox));
    const [shownBefore, before] = [await shownValues(page), await settings()];
    await openHost(page);
    const after = await settings();
    for (const [id, field] of Object.entries(FIELDS)) {
        soft(at(after, field.saves), `${field.saves} after a reload`).toEqual(at(before, field.saves));
    }
    expect(await shownValues(page)).toEqual(shownBefore);
    expect(errors).toEqual([]);
});

test('presets, memory amount and relevance are saved, and every control shows them', async ({ page }) => {
    const errors = await prepare(page);
    await openHostFresh(page);
    const chosen = () => page.evaluate(() => [...document.querySelectorAll('#VectFox_settings :is([data-preset][aria-pressed="true"], [name="memory_amount"]:checked, [name="relevance"]:checked)')]
        .map(el => el.dataset.preset || el.value));
    /** Controls that show something else than what is stored. */
    const stale = () => page.evaluate(fields => {
        const settings = globalThis.SillyTavern.getContext().extensionSettings.vectfox;
        return fields.filter(([id, key]) => {
            const el = document.getElementById(id);
            const stored = settings[key];
            if (typeof stored === 'number' && el.type !== 'checkbox') return Number(el.value) !== stored;
            return typeof stored === 'boolean' && el.checked !== stored;
        }).map(([id]) => id);
    }, Object.entries(FIELDS).map(([id, field]) => [id, field.saves]));

    for (const choice of ['[data-preset="deep_recall"]', '[data-preset="fast_lean"]', '[data-preset="balanced_rp"]', '[name="memory_amount"][value="high"]', '[name="relevance"][value="strict"]']) {
        const before = JSON.stringify(await savedSettings(page));
        await page.locator(`#VectFox_settings ${choice}`).evaluate(el => el.click());
        await expect.poll(async () => JSON.stringify(await savedSettings(page)), { message: `${choice} is stored` }).not.toBe(before);
        expect(await chosen()).toContain(choice.match(/"([^"]*)"\]$/)[1]);
        expect(await stale(), choice).toEqual([]);
    }
    const before = await chosen();
    await openHost(page);
    expect(await chosen()).toEqual(before);
    expect(errors).toEqual([]);
});
