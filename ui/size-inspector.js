/** "Entry sizes": finds unusually long entries, which take up much of the prompt. Reads every collection. */
import { extension_settings } from '../../../../extensions.js';
import { buildRegistryKey } from '../core/collection-ids.js';
import { loadAllCollections } from '../core/collection-loader.js';
import { listChunks } from '../core/core-vector-api.js';
import { esc } from './console/form.js';
import { closeWindow, isWindowOpen, openWindow } from './console/shell.js';

const ID = 'vectfox_size_inspector_modal';
const MAX_SHOWN = 200;

const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
/** Everything that is stored with an entry counts, not just its text. */
const sizeOf = item => JSON.stringify(item.metadata || {}).length;
const textOf = item => String(item.metadata?.text || item.metadata?.summary || item.text || '(no text)');
const preview = (item, max) => esc(textOf(item).slice(0, max));

/** The entries of a collection, longest first. */
async function measure(collection, settings) {
    const backend = collection.backend || 'qdrant';
    const base = {
        key: collection.registryKey || buildRegistryKey(collection.id, backend),
        name: collection.name || collection.id,
        storage: backend === 'qdrant' ? 'Qdrant' : 'Standard',
        entries: [],
    };
    try {
        const { items = [] } = await listChunks(collection.id, { ...settings, vector_backend: backend, source: collection.source || 'transformers' }, { limit: 5000 });
        const entries = items.map(item => ({ item, size: sizeOf(item) })).sort((a, b) => b.size - a.size);
        return { ...base, entries, total: entries.reduce((sum, { size }) => sum + size, 0) };
    } catch (error) {
        return { ...base, error: error.message };
    }
}

const collectionMarkup = ({ name, storage, entries, total, error }, i) => {
    if (error) return `<li><span><b>${esc(name)}</b> <span class="vf-warning">Could not be read: ${esc(error)}</span></span></li>`;
    if (entries.length === 0) return `<li><span><b>${esc(name)}</b> <span class="vf-note">${storage}, empty</span></span></li>`;
    return `
        <li><button type="button" data-collection="${i}">
            <b>${esc(name)}</b> <span class="vf-note">${storage}, ${plural(entries.length, 'entry', 'entries')}, ${Math.max(1, Math.round(total / 1024)).toLocaleString()} KB</span>
            <span class="vf-note">Longest: <strong>${entries[0].size.toLocaleString()}</strong> characters. Average: ${Math.round(total / entries.length).toLocaleString()}.</span>
        </button></li>`;
};

const entryMarkup = ({ item, size }, canOpen) => `
    <li><span><b>${size.toLocaleString()} characters</b> <span class="vf-note">${preview(item, 160)}</span></span>
        ${canOpen ? `<button type="button" class="vf-btn" data-entry="${esc(item.hash ?? item.id ?? '')}">Edit</button>` : ''}</li>`;

/**
 * @param {{ onJumpToEntry?: (registryKey: string, hash: string) => void, openerEl?: Element|null }} [options] onJumpToEntry opens an entry in the editor
 */
export function openSizeInspectorModal({ onJumpToEntry = null, openerEl = null } = {}) {
    let collections = [];
    let shown = null;

    const root = openWindow({
        id: ID,
        title: 'Entry sizes',
        subtitle: 'Long entries take up much of the prompt.',
        place: 'archive',
        closeId: 'vectfox_size_modal_close',
        opener: openerEl ?? undefined,
        body: '<p id="vectfox_size_status" role="status">Looking for collections…</p><div id="vectfox_size_results"></div>',
    });
    const status = root.querySelector('#vectfox_size_status');
    const results = root.querySelector('#vectfox_size_results');

    const drawCollections = () => {
        status.textContent = collections.length === 0 ? 'There are no collections yet.' : 'The collection with the longest entry is first. Open one to see its entries.';
        results.innerHTML = `<ul class="vf-rows vf-wiki-pages">${collections.map(collectionMarkup).join('')}</ul>`;
    };
    const drawEntries = () => {
        const { name, entries } = shown;
        status.textContent = `${name}: ${entries.length > MAX_SHOWN ? `the ${MAX_SHOWN} longest of ${entries.length.toLocaleString()} entries` : plural(entries.length, 'entry', 'entries')}`;
        results.innerHTML = `<button type="button" class="vf-btn" id="vectfox_size_back_btn">All collections</button>
            <ul class="vf-rows">${entries.slice(0, MAX_SHOWN).map(entry => entryMarkup(entry, Boolean(onJumpToEntry))).join('')}</ul>`;
        root.querySelector('.vf-window-body').scrollTop = 0;
        root.querySelector('#vectfox_size_back_btn').focus();
    };

    results.addEventListener('click', async ({ target }) => {
        const { collection, entry } = target.closest('button')?.dataset ?? {};
        if (collection) {
            shown = collections[collection];
            drawEntries();
        } else if (entry) {
            await closeWindow(ID);
            onJumpToEntry(shown.key, entry);
        } else if (target.id === 'vectfox_size_back_btn') {
            const i = collections.indexOf(shown);
            drawCollections();
            results.querySelector(`[data-collection="${i}"]`)?.focus();
        }
    });

    void (async () => {
        try {
            const settings = extension_settings.vectfox;
            const found = (await loadAllCollections(settings, false)).filter(({ id }) => id);
            const measured = [];
            for (const collection of found) {
                if (!root.isConnected || !isWindowOpen(ID)) return;
                status.textContent = `Reading ${measured.length + 1} of ${found.length}…`;
                measured.push(await measure(collection, settings));
            }
            collections = measured.sort((a, b) => (b.entries[0]?.size ?? 0) - (a.entries[0]?.size ?? 0));
            drawCollections();
        } catch (error) {
            console.error('VectFox: Could not check the entry sizes', error);
            status.className = 'vf-warning';
            status.textContent = `The collections could not be read: ${error.message}`;
        }
    })();
}
