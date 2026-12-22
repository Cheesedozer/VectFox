/** Asks, before a message is sent, what to do when a saved lorebook was renamed or deleted in the host. */
import { openArchive } from './console/console.js';
import { button, esc } from './console/form.js';
import { closeWindow, openWindow } from './console/shell.js';

/**
 * @param {Array<{id: string, sourceName: string}>} mismatches
 * @returns {Promise<boolean>} True when the generation must stop, because the user wants to fix it first
 */
export function askAboutRenamedLorebooks(mismatches) {
    const id = 'vectfox_lorebook_rename_modal';
    return new Promise(resolve => {
        let stops = false;
        const root = openWindow({
            id,
            title: 'A lorebook is gone',
            size: 'small',
            body: `
                <p>VectFox still uses a saved copy of ${mismatches.length === 1 ? 'this lorebook, which was' : 'these lorebooks, which were'} renamed or deleted:</p>
                <ul class="vf-rows">${mismatches.map(({ sourceName }) => `<li><b>${esc(sourceName)}</b></li>`).join('')}</ul>
                <p>To fix it, delete the copy in the Archive and add the lorebook again.</p>`,
            footer: `${button('vectfox_lorebook_rename_continue', 'Send anyway')}
                <button type="button" class="vf-btn vf-btn-main" id="vectfox_lorebook_rename_open">Stop and open Archive</button>`,
            onClose: () => {
                resolve(stops);
                if (stops) setTimeout(() => openArchive({ typeFilter: 'lorebook' })); // After the generation has stopped.
            },
        });
        root.querySelector('#vectfox_lorebook_rename_continue').addEventListener('click', () => closeWindow(id));
        root.querySelector('#vectfox_lorebook_rename_open').addEventListener('click', () => {
            stops = true;
            void closeWindow(id);
        });
    });
}
