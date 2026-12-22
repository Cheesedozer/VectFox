/** The 3D map beside the list: which collections it shows, and what makes it move. scene.js draws it. */
import { log } from '../../../core/log.js';
import { getAppearance } from '../appearance.js';
import { search } from './search.js';
import { isActiveHere, keyOf, pickForMap, shownCollections, state } from './state.js';

const LIMIT = { wide: 24, narrow: 12 }; // Planets; the list shows every collection.
const KINDS = { chat: 0, event: 0, archive_event: 0, lorebook: 1, character: 3, persona: 3 }; // Others are documents.
const DOCUMENT = 2;
const COLORS = {
    base: '--vf-planet', lines: '--vf-art-2', line: '--vf-line', shade: '--vf-shade', field: '--vf-field', art: '--vf-art', eyes: '--vf-eye',
};

let panel = null;
let scene = null;
let loading = null;
let motions = null;
let working = false;
let openFromMap = null;
let wasSearching = false;
const labels = new Map(); // Collection key -> its name on the map

/** Colours as numbers. The browser works them out, whatever way they are written. */
const readColors = (() => {
    let brush = null;
    const known = new Map();
    return () => Object.fromEntries(Object.entries(COLORS).map(([name, variable]) => {
        const probe = panel.querySelector('.vf-map i');
        probe.style.color = `var(${variable})`;
        const { color } = getComputedStyle(probe);
        if (!known.has(color)) {
            brush ??= Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
            brush.fillStyle = color;
            brush.fillRect(0, 0, 1, 1);
            known.set(color, [...brush.getImageData(0, 0, 1, 1).data].slice(0, 3).map(part => part / 255));
        }
        return [name, known.get(color)];
    }));
})();

/** Which collections stand out: those with results, or those that pass the filters. null: no choice was made. */
function litKeys() {
    if (state.view === 'search') return new Set(search.running ? [] : Object.keys(search.results));
    const { status, type, name } = state.filters;
    return status === 'all' && type === 'all' && !name ? null : new Set(shownCollections().map(keyOf));
}

function labelFor(collection) {
    const key = keyOf(collection);
    if (!labels.has(key)) {
        labels.set(key, document.createElement('span'));
        panel.querySelector('.vf-map').append(labels.get(key));
    }
    const label = labels.get(key);
    label.textContent = collection.name || collection.id;
    return label;
}

function removeMap() {
    scene = null;
    labels.clear();
    panel.querySelector('.vf-map').replaceChildren();
    panel.classList.remove('vf-has-map');
}

async function loadScene() {
    const map = panel.querySelector('.vf-map');
    map.innerHTML = '<canvas></canvas><i></i>';
    const canvas = map.querySelector('canvas');
    try {
        const { createScene, MOTION } = await import('./scene.js');
        motions = MOTION;
        scene = createScene(canvas, {
            stage: panel.querySelector('.vf-core'),
            onPick: openFromMap,
            onHover: key => markRow(key),
            onLost: removeMap, // The drawing takes its place until the page is reloaded.
        });
    } catch (error) {
        log.warn('VectFox: The 3D map could not be drawn, a drawing takes its place:', error);
    }
    if (!scene) return removeMap();
    panel.classList.add('vf-has-map');
    scene.setWorking(working);
    drawMap();
}

function markRow(key) {
    panel.querySelector('li.vf-pointed')?.classList.remove('vf-pointed');
    if (key) [...panel.querySelectorAll('.vf-item')].find(({ dataset }) => dataset.key === key)?.closest('li').classList.add('vf-pointed');
}

/** Brings the map in line with the tab. */
export function drawMap() {
    if (!scene) return;
    const lit = litKeys();
    const opened = state.view === 'collection' ? state.openKey : null;
    const limit = LIMIT[window.matchMedia('(max-width: 960px)').matches ? 'narrow' : 'wide'];
    const isActive = collection => collection.enabled && isActiveHere(collection);
    const collections = pickForMap(state.collections, limit, collection =>
        keyOf(collection) === opened || Boolean(lit?.has(keyOf(collection))) || isActive(collection));

    const nodes = collections.map(collection => ({
        key: keyOf(collection),
        kind: KINDS[collection.type] ?? DOCUMENT,
        size: collection.chunkCount || 0,
        active: isActive(collection),
        paused: !collection.enabled,
        element: labelFor(collection),
    }));
    for (const [key, label] of labels) if (!nodes.some(node => node.key === key)) { label.remove(); labels.delete(key); }
    for (const { key, element } of nodes) element.classList.toggle('vf-lit', Boolean(lit?.has(key)));

    if (wasSearching && !search.running && state.view === 'search' && (search.error || search.failed.length)) scene.fail();
    wasSearching = search.running;
    scene.show({
        nodes, lit, focus: opened, searching: search.running, colors: readColors(),
        motion: motions[getAppearance().motion], headline: panel.querySelector('.vf-big'),
    });
}

/** The window was opened: the map builds itself up. Its code is loaded the first time. */
export function startMap() {
    loading ??= loadScene();
    scene?.restart();
}

/**
 * @param {HTMLElement} element The Archive's panel
 * @param {(key: string) => void} open Opens a collection
 */
export function initMap(element, open) {
    panel = element;
    // Pointing at a row points at its planet, and the other way round.
    for (const type of ['pointerover', 'focusin']) panel.querySelector('.vf-list').addEventListener(type, ({ target }) =>
        scene?.point(target.closest('li')?.querySelector('.vf-item')?.dataset.key ?? null));
    panel.querySelector('.vf-list').addEventListener('pointerleave', () => scene?.point(null));

    document.addEventListener('vectfox:progress', ({ detail: { running, success } }) => {
        working = running;
        scene?.setWorking(running);
        if (!running) scene?.[success ? 'pulse' : 'fail']();
    });
    openFromMap = open;
}
