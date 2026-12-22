/** Decisions of the VectFox window that need no browser. */
import { describe, it, expect, vi } from 'vitest';

const settings = vi.hoisted(() => ({ vectfox: {} }));
// Files that don't exist here are matched by the path as written, so once for core/ and once for ui/console/archive/.
const { extensions, script } = vi.hoisted(() => ({
    extensions: () => ({ extension_settings: settings, getContext: () => ({}) }),
    script: () => ({ getCurrentChatId: () => null, getRequestHeaders: () => ({}), saveSettingsDebounced: () => {}, saveSettings: () => {} }),
}));
vi.mock('../../../../extensions.js', extensions);
vi.mock('../../../../../script.js', script);
vi.mock('../../../../../../extensions.js', extensions);
vi.mock('../../../../../../../script.js', script);
vi.mock('../ui/db-collection-settings.js', () => ({ getCollectionCardStatus: vi.fn() }));
vi.mock('../ui/chunk-visualizer.js', () => ({ openVisualizer: vi.fn() }));
vi.mock('../core/collection-loader.js', () => ({ checkPluginAvailable: vi.fn(), getCollectionListing: () => [], getCollectionRegistry: () => [], loadAllCollections: vi.fn() }));
vi.mock('../ui/db-search.js', () => ({ buildHighlightedSnippet: vi.fn() }));

const { resolveAppearance } = await import('../ui/console/appearance.js');
const { describeUse, entryTitle } = await import('../ui/console/archive/list.js');
const { placeNodes } = await import('../ui/console/archive/scene.js');
const { filterCollections, pickForMap } = await import('../ui/console/archive/state.js');
const { applyDeletion, applyEdit } = await import('../ui/console/archive/entries.js');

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
    const facts = { enabled: true, inChat: false, character: '', otherLocks: 0, triggers: 0, rules: 0 };

    it('puts a pause above everything else', () => {
        expect(describeUse({ ...facts, enabled: false, inChat: true, triggers: 2 })).toBe('Paused');
    });

    it('says what turns a collection on', () => {
        expect(describeUse({ ...facts, inChat: true, triggers: 2 })).toBe('Locked to this chat');
        expect(describeUse({ ...facts, character: 'Maren' })).toBe('Locked to Maren');
        expect(describeUse({ ...facts, inChat: true, character: 'Maren' })).toBe('Locked to this chat and to Maren');
        expect(describeUse({ ...facts, triggers: 1, otherLocks: 3 })).toBe('Turns on by 1 keyword');
        expect(describeUse({ ...facts, rules: 2 })).toBe('Turns on by 2 rules');
        expect(describeUse({ ...facts, otherLocks: 1 })).toBe('Not used here, but in 1 other chat or character');
        expect(describeUse(facts)).toBe('Not used in this chat');
    });
});

describe('entryTitle', () => {
    it('names an event by its kind, time and message', () => {
        expect(entryTitle({ eventbase: true, event_type: 'PLOT_TWIST', DateTime: 'Day 3', source_window_end: 0 })).toBe('Plot twist, Day 3, message 0');
        expect(entryTitle({ eventbase: true })).toBe('Event');
        expect(entryTitle({ entryName: 'Harbour', eventbase: true })).toBe('Harbour');
        expect(entryTitle(undefined)).toBe('');
    });
});

describe('the 3D map', () => {
    const nodes = count => Array.from({ length: count }, (_, i) => ({ key: `k${i}`, size: (i * 37) % 101 }));

    it('shows the collections that matter first, then the largest', () => {
        const collections = [{ id: 'small', chunkCount: 1 }, { id: 'big', chunkCount: 90 }, { id: 'used' }, { id: 'medium', chunkCount: 50 }];
        expect(pickForMap(collections, 3, ({ id }) => id === 'used').map(({ id }) => id)).toEqual(['used', 'big', 'medium']);
    });

    it.each([1, 3, 12, 24])('keeps %i planets apart, and in place whatever their order', count => {
        const places = placeNodes(nodes(count));
        expect(places).toEqual(placeNodes(nodes(count).reverse()));
        const all = [...places.values()];
        all.forEach((a, i) => all.slice(i + 1).forEach(b => {
            expect(Math.hypot(a.position[0] - b.position[0], a.position[2] - b.position[2])).toBeGreaterThan(a.radius + b.radius);
        }));
    });

    it('copes with no collections', () => expect(placeNodes([]).size).toBe(0));
});

describe('filterCollections', () => {
    const collections = [
        { id: 'c', name: 'Cove', type: 'wiki', enabled: true, chunkCount: 5 },
        { id: 'p', name: 'Abbey', type: 'lorebook', enabled: false, chunkCount: 9 },
        { id: 'a', name: 'Zenith', type: 'chat', enabled: true, chunkCount: 1 },
        { id: 'b', name: 'Bay', type: 'lorebook', enabled: true },
    ];
    const all = { status: 'all', type: 'all', sort: 'active', name: '' };
    const names = filters => filterCollections(collections, { ...all, ...filters }, ({ id }) => id === 'a' || id === 'p').map(({ name }) => name);

    it('lists those used here first, and paused ones last even when locked here', () => {
        expect(names({})).toEqual(['Zenith', 'Bay', 'Cove', 'Abbey']);
        expect(names({ sort: 'name' })).toEqual(['Abbey', 'Bay', 'Cove', 'Zenith']);
        expect(names({ sort: 'entries' })).toEqual(['Abbey', 'Cove', 'Zenith', 'Bay']);
    });

    it('combines status, type and name', () => {
        expect(names({ status: 'active' })).toEqual(['Zenith']);
        expect(names({ status: 'paused' })).toEqual(['Abbey']);
        expect(names({ type: 'document' })).toEqual(['Cove']);
        expect(names({ type: 'lorebook', name: ' BAY ' })).toEqual(['Bay']);
    });
});

describe('search results after a change in the entry editor', () => {
    const results = () => ({
        'vectra:one': { hashes: [1, 2], metadata: [{ text: 'a' }, { text: 'b' }], collection: { id: 'one' } },
        'vectra:two': { hashes: [1], metadata: [{ text: 'c' }], collection: { id: 'two' } },
    });

    it('takes over an edit, whose hash is a new one', () => {
        const found = results();
        expect(applyEdit(found, { collectionId: 'one', oldHash: '2', newHash: 9, text: 'new', metadata: { name: 'N' } })).toBe(true);
        expect(found['vectra:one']).toMatchObject({ hashes: [1, 9], metadata: [{ text: 'a' }, { text: 'new', name: 'N' }] });
        expect(applyEdit(found, { collectionId: 'three', oldHash: 1 })).toBe(false);
    });

    it('drops deleted entries in their own collection only', () => {
        const found = results();
        expect(applyDeletion(found, { collectionId: 'one', hashes: ['1'] })).toBe(true);
        expect(found['vectra:one']).toMatchObject({ hashes: [2], metadata: [{ text: 'b' }] });
        applyDeletion(found, { collectionId: 'one', hash: 2 });
        expect(Object.keys(found)).toEqual(['vectra:two']);
        expect(applyDeletion(found, { collectionId: 'one', hash: 2 })).toBe(false);
    });
});
