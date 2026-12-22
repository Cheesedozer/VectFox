/** What you can do with collections in the Archive tab, one at a time or several at once. */
import { getCurrentChatId } from '../../../../../../../script.js';
import { getContext } from '../../../../../../extensions.js';
import { exportCollection, downloadExport } from '../../../core/collection-export.js';
import { deleteCollection, setCollectionEnabled } from '../../../core/collection-loader.js';
import {
    getCharacterLockKey, isCollectionLockedToCharacter, isCollectionLockedToChat, removeCollectionCharacterLock,
    removeCollectionLock, setCollectionCharacterLock, setCollectionLock,
} from '../../../core/collection-metadata.js';
import { log } from '../../../core/log.js';
import { openCollectionSettings } from '../../db-collection-settings.js';
import {
    exportCollectionAsJson, openModelSwitcher, openRenameDialog, revectorizeCollectionWithConfirm, startPngExport,
} from '../../db-transfer.js';
import { confirmDialog, promptDialog } from '../../popup-dialogs.js';
import { clearEntryCache, openEntryEditor } from './entries.js';
import { announceChange, findCollection, foreignWarning, forgetCollection, isActiveHere, keyOf, loadCollections, state } from './state.js';

const getState = () => state;
const invalidateSearchCache = clearEntryCache;
const refreshCollections = scan => loadCollections(scan === true);

function useHere(collection) {
    const key = keyOf(collection);
    const chatId = getCurrentChatId();
    const characterId = getCharacterLockKey(getContext());
    if (chatId) {
        setCollectionLock(key, chatId);
        toastr.success(`"${collection.name}" is now used in this chat`, 'VectFox');
    } else if (characterId) {
        setCollectionCharacterLock(key, String(characterId));
        toastr.success(`"${collection.name}" is now used for this character`, 'VectFox');
    } else {
        toastr.warning('Open a chat first to use a collection in it', 'VectFox');
        return;
    }
    announceChange();
}

async function stopUsingHere(collection) {
    const key = keyOf(collection);
    const chatId = getCurrentChatId();
    const characterId = getCharacterLockKey(getContext());
    const byCharacter = Boolean(characterId && isCollectionLockedToCharacter(key, String(characterId)));
    const byChat = Boolean(chatId && isCollectionLockedToChat(key, chatId));
    if (byCharacter && !byChat && !await confirmDialog(
        `"${collection.name}" is locked to this character, so every chat with them uses it.\n\nRemove the character lock?`,
        { okButton: 'Remove lock', cancelButton: 'Cancel' },
    )) return;

    if (byChat) removeCollectionLock(key, chatId);
    if (byCharacter) removeCollectionCharacterLock(key, String(characterId));
    toastr.info(`"${collection.name}" is no longer used in this chat`, 'VectFox');
    announceChange();
}

async function toggleEnabled(collection) {
    const enabled = !collection.enabled;
    const warning = foreignWarning(collection);
    if (warning && !await confirmDialog(`${warning}\n\n${enabled ? 'Turn it back on' : 'Pause it'} anyway?`)) return;
    setCollectionEnabled(keyOf(collection), enabled);
    collection.enabled = enabled;
    toastr.success(enabled ? `"${collection.name}" is on again` : `"${collection.name}" is paused everywhere`, 'VectFox');
    announceChange();
}

const deleteStored = collection => deleteCollection(collection.id, {
    ...state.settings,
    vector_backend: collection.backend,
    source: collection.source,
    _discoveredModels: collection.models,
}, collection.registryKey);

async function deleteOne(collection) {
    const warning = foreignWarning(collection);
    if (!await confirmDialog(
        `${warning ? `${warning}\n\n` : ''}Delete collection "${collection.name}"?\n\n` +
        `This permanently removes ${collection.chunkCount || 0} entries from the vector database.\nThis action cannot be undone.`,
        { okButton: 'Delete', cancelButton: 'Cancel' },
    )) return;
    try {
        const { success, errors } = await deleteStored(collection);
        clearEntryCache(keyOf(collection));
        forgetCollection(keyOf(collection));
        if (success) toastr.success(`Deleted "${collection.name}"`, 'VectFox');
        else toastr.warning(`Partial deletion: ${errors.join(', ')}`, 'VectFox');
        announceChange();
    } catch (error) {
        log.error('VectFox: Failed to delete collection', error);
        toastr.error(`Failed to delete collection: ${error.message}`, 'VectFox');
    }
}

const reembed = collection => revectorizeCollectionWithConfirm(collection, {
    getState, refreshCollections, invalidateSearchCache, foreignWarning: foreignWarning(collection),
});

/** Opens the entry editor, or says what it needs. */
export async function editEntries(collection, targetHash = null) {
    if (!state.pluginAvailable) {
        toastr.warning('Reading or editing entries needs VectFox\'s server plugin (Similharity).', 'VectFox', { timeOut: 6000 });
    } else if (!collection.backend) {
        toastr.error('This collection has no storage backend. Refresh the list and try again.', 'VectFox');
    } else {
        await openEntryEditor(collection, state.settings, targetHash);
    }
}

/** What each button of a collection does. */
export const COLLECTION_ACTIONS = {
    use: collection => (isActiveHere(collection) ? stopUsingHere(collection) : useHere(collection)),
    'toggle-enabled': toggleEnabled,
    'view-entries': (collection, opener) => editEntries(collection, opener.dataset.hash),
    settings: (collection, openerEl) => openCollectionSettings(collection, {
        getState,
        openerEl,
        renderCollections: announceChange,
        onReembed: reembed,
        onSwitchModel: other => openModelSwitcher(other, { renderCollections: announceChange, invalidateSearchCache }),
    }),
    rename: (collection, openerEl) => openRenameDialog(keyOf(collection), collection.name, { findCollectionByKey: findCollection, refreshCollections, openerEl }),
    'export-json': collection => exportCollectionAsJson(collection, state.settings),
    'export-png': collection => startPngExport(collection, { getState, triggerImagePicker: () => document.getElementById('VectFox_archive_png').click() }),
    'switch-model': (collection, openerEl) => openModelSwitcher(collection, { renderCollections: announceChange, invalidateSearchCache, openerEl }),
    reembed,
    delete: deleteOne,
};

const selectedCollections = () => [...state.selected].map(findCollection).filter(Boolean);
const collections = n => `${n} collection${n === 1 ? '' : 's'}`;

async function setSelectedEnabled(enabled) {
    const chosen = selectedCollections();
    const foreign = chosen.filter(foreignWarning).length;
    if (foreign && !await confirmDialog(
        `${foreign} of the selected collections belong to another persona.\n\n${enabled ? 'Turn on' : 'Pause'} all ${chosen.length} anyway?`,
    )) return;
    for (const collection of chosen) {
        setCollectionEnabled(keyOf(collection), enabled);
        collection.enabled = enabled;
    }
    toastr.success(`${enabled ? 'Turned on' : 'Paused'} ${collections(chosen.length)}`, 'VectFox');
    announceChange();
}

async function exportSelected() {
    const chosen = selectedCollections();
    if (!await confirmDialog(
        `Export ${collections(chosen.length)}?\n\nEach one downloads as its own .vectfox.json file.`,
        { okButton: 'Export', cancelButton: 'Cancel' },
    )) return;
    toastr.info(`Exporting ${collections(chosen.length)}…`, 'VectFox');
    const failed = [];
    for (const collection of chosen) {
        try {
            const data = await exportCollection(collection.id, state.settings, {
                backend: collection.backend, source: collection.source || 'transformers', model: collection.model || '',
            });
            downloadExport(data, collection.name || collection.id);
        } catch (error) {
            log.error(`VectFox: Failed to export ${collection.id}`, error);
            failed.push(collection.name);
        }
    }
    if (failed.length) toastr.warning(`Couldn't export ${failed.join(', ')}. Exported ${chosen.length - failed.length}.`, 'VectFox');
    else toastr.success(`Exported ${collections(chosen.length)}`, 'VectFox');
}

async function deleteSelected() {
    const chosen = selectedCollections();
    const foreign = chosen.filter(foreignWarning).length;
    const answer = await promptDialog(
        `Permanently delete ${collections(chosen.length)}?\n\n` +
        chosen.slice(0, 6).map(({ name }) => `• ${name}`).join('\n') +
        (chosen.length > 6 ? `\n• …and ${chosen.length - 6} more` : '') +
        (foreign ? `\n\nNote: ${foreign} belong to another persona.` : '') +
        '\n\nThis removes all entries and cannot be undone.\nType DELETE to confirm:',
        '',
        { okButton: 'Delete permanently', cancelButton: 'Cancel' },
    );
    if (answer !== 'DELETE') {
        if (answer !== null) toastr.info('Nothing was deleted: type DELETE to confirm', 'VectFox');
        return;
    }
    toastr.info(`Deleting ${collections(chosen.length)}…`, 'VectFox');
    let failed = 0;
    for (const collection of chosen) {
        try {
            if (!(await deleteStored(collection)).success) failed++;
        } catch (error) {
            log.error(`VectFox: Failed to delete ${collection.id}`, error);
            failed++;
        }
        clearEntryCache(keyOf(collection));
    }
    state.selected.clear();
    state.selecting = false;
    await loadCollections(false);
    announceChange();
    if (failed) toastr.warning(`Deleted ${chosen.length - failed}, partly or not at all: ${failed}`, 'VectFox');
    else toastr.success(`Deleted ${collections(chosen.length)}`, 'VectFox');
}

/** What each button for the selected collections does. */
export const BULK_ACTIONS = {
    'bulk-enable': () => setSelectedEnabled(true),
    'bulk-pause': () => setSelectedEnabled(false),
    'bulk-export': exportSelected,
    'bulk-delete': deleteSelected,
};
