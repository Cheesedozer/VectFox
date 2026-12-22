/** Decisions of the VectFox window that need no browser. */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../core/settings-store.js', () => ({ getSettings: () => ({}) }));
vi.mock('../core/collection-loader.js', () => ({ getCollectionListing: () => [], getCollectionDisplayName: () => '' }));
vi.mock('../core/collection-ids.js', () => ({ parseCollectionId: () => ({}) }));

const { resolveAppearance } = await import('../ui/console/appearance.js');
const { describeUse } = await import('../ui/console/collections.js');

describe('resolveAppearance', () => {
    it('follows the device until a motion is chosen', () => {
        expect(resolveAppearance({ ui_motion: null }, false).motion).toBe('full');
        expect(resolveAppearance({ ui_motion: null }, true).motion).toBe('off');
        expect(resolveAppearance({ ui_motion: 'full' }, true).motion).toBe('full');
    });

    it('ignores values it does not know', () => {
        expect(resolveAppearance({ ui_theme: 'toString', ui_motion: 'fast' }, false)).toEqual({ theme: 'own', motion: 'full' });
        expect(resolveAppearance(undefined, false)).toEqual({ theme: 'own', motion: 'full' });
    });
});

describe('describeUse', () => {
    const text = (meta, isActive = false) => describeUse({ meta, isActive }).text;

    it('puts a pause above everything else', () => {
        expect(describeUse({ meta: { enabled: false, triggers: ['x'] }, isActive: true })).toEqual({ on: false, text: 'Paused' });
    });

    it('says what turns a collection on', () => {
        expect(text({}, true)).toBe('On in this chat');
        expect(text({ triggers: ['x'] })).toBe('Turns on by keyword');
        expect(text({ conditions: { enabled: true, rules: [{}] } })).toBe('Turns on by rule');
        expect(text({ conditions: { enabled: false, rules: [{}] } })).toBe('Off in this chat');
    });
});
