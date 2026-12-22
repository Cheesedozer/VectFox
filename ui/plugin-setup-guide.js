/**
 * How to install the Similharity server plugin, which Qdrant and editing entries need.
 * An extension can't install a server plugin or change config.yaml, so it can only show the steps and check again.
 */
import { checkPluginAvailable, resetPluginAvailability } from '../core/collection-loader.js';
import { closeWindow, openWindow } from './console/shell.js';

const ID = 'vectfox_plugin_guide_modal';

/** @returns {Promise<void>} Resolves when the window closes */
export function showPluginSetupGuide() {
    return new Promise(resolve => {
        const root = openWindow({
            id: ID,
            title: 'Set up the server plugin',
            subtitle: 'Needed for Qdrant, and to edit single entries.',
            body: `
                <p>Do this once, on the computer that runs SillyTavern or SillyBunny.</p>
                <ol class="vf-steps">
                    <li>Open a terminal in the <b>plugins</b> folder and run:
                        <pre>git clone -b Similharity-Plugin https://github.com/Cheesedozer/VectFox.git similharity</pre></li>
                    <li>In <b>config.yaml</b>, set:<pre>enableServerPlugins: true</pre></li>
                    <li>Restart SillyTavern or SillyBunny.</li>
                </ol>`,
            footer: `<p id="vectfox_plugin_check_result" role="status"></p>
                <button type="button" class="vf-btn vf-btn-main" id="vectfox_plugin_check">Check again</button>`,
            onClose: resolve,
        });
        const check = root.querySelector('#vectfox_plugin_check');
        const result = root.querySelector('#vectfox_plugin_check_result');
        check.addEventListener('click', async () => {
            check.disabled = true;
            result.textContent = 'Checking…';
            resetPluginAvailability();
            const isThere = await checkPluginAvailable();
            check.disabled = false;
            result.textContent = 'Not found yet. Did you restart after installing it?';
            if (!isThere) return;
            toastr.success('The server plugin works.', 'VectFox');
            await closeWindow(ID);
        });
    });
}
