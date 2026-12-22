/** Whether the Similharity server plugin is installed. */

import { getRequestHeaders } from '../../../../../script.js';
import { log } from './log.js';

let pluginAvailable = null; // null = not checked yet

/**
 * Checks if the Similharity plugin is available.
 * The answer is kept until resetPluginAvailability(). backends/standard.js asks
 * the same endpoint itself each time it is initialized; keep the two in step.
 *
 * @returns {Promise<boolean>} True if plugin is available
 */
export async function checkPluginAvailable() {
    if (pluginAvailable !== null) {
        return pluginAvailable;
    }

    try {
        const response = await fetch('/api/plugins/similharity/health', {
            method: 'GET',
            headers: getRequestHeaders()
        });

        if (response.ok) {
            const data = await response.json();
            pluginAvailable = data.status === 'ok';
            log.lifecycle(`VectFox: Plugin ${pluginAvailable ? 'detected' : 'not found'} (v${data.version || 'unknown'})`);
        } else {
            pluginAvailable = false;
        }
    } catch (error) {
        pluginAvailable = false;
    }

    return pluginAvailable;
}

/**
 * Drops the cached health-check result so the next checkPluginAvailable()
 * really probes the server. Used by the plugin setup guide's "Check again"
 * button after the user installs the plugin and restarts SillyTavern.
 */
export function resetPluginAvailability() {
    pluginAvailable = null;
}

/** The result of the last check, without starting one. */
export function isPluginDetected() {
    return pluginAvailable === true;
}
