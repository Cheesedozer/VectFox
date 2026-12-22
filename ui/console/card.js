/** VectFox's card in the Extensions panel: status of the open chat, Auto-Sync, and the way into the window. */
import { getChatAutoSyncStatus } from '../../core/eventbase-workflow.js';
import { getSettings } from '../../core/settings-store.js';
import { openConsole } from './console.js';

const STATUS = {
    'no-chat': 'Open a chat to use its memories.',
    'no-collection': 'This chat has no memories yet.',
    'vectorization-ahead': 'The saved memories go further than this chat.',
    'fully-vectorized': 'This chat is fully saved.',
    partial: 'New messages in this chat aren\'t saved yet.',
};

function refresh(card) {
    card.querySelector('p').textContent = STATUS[getChatAutoSyncStatus(getSettings()).state] ?? '';
    // The real control holds the state; refreshAutoSyncCheckbox keeps it right.
    const on = document.getElementById('VectFox_autosync_enabled').checked;
    card.querySelector('[role="switch"]').setAttribute('aria-checked', String(on));
}

/**
 * Puts the card in the Extensions panel. It is an inline drawer that never closes, because SillyBunny
 * takes the names in its list of extensions from their drawers.
 */
export function mountCard() {
    const card = document.createElement('div');
    card.id = 'VectFox_card';
    card.className = 'inline-drawer vf-ui vf-card';
    card.dataset.vfPlace = 'card';
    card.innerHTML = `
        <div class="inline-drawer-header"><b role="heading" aria-level="2">VectFox</b></div>
        <p role="status"></p>
        <div class="vf-row"><span id="VectFox_card_autosync_label">Auto-Sync this chat</span><button type="button" class="vf-switch" role="switch" aria-checked="false" aria-labelledby="VectFox_card_autosync_label"><i></i></button></div>
        <button type="button" class="vf-btn" id="VectFox_open_console">Open VectFox</button>`;
    document.getElementById('extensions_settings2').append(card);

    card.querySelector('[role="switch"]').addEventListener('click', () => {
        const real = document.getElementById('VectFox_autosync_enabled');
        real.checked = !real.checked;
        $(real).trigger('input');
    });
    card.querySelector('#VectFox_open_console').addEventListener('click', () => openConsole());
    refresh(card);
    document.addEventListener('vectfox:chat-status', () => refresh(card));
}
