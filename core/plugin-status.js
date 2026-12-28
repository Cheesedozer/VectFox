/** Whether the Similharity server plugin is installed. */

import { getRequestHeaders } from '../../../../../script.js';
import { log } from './log.js';

let pluginAvailable = null; // null = not checked yet

/**
 * Checks if the Similharity plugin is available.
 * A clear answer is kept until resetPluginAvailability(); a failed request is not,
 * because the server may just be starting. backends/standard.js asks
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
        } else if (response.status === 404) {
            pluginAvailable = false;
        }
    } catch (error) {
        log.warn('VectFox: Could not check for the plugin:', error.message);
    }

    return pluginAvailable === true;
}

/**
 * Drops the cached health-check result so the next checkPluginAvailable()
 * really probes the server. Used by the plugin setup guide's "Check again"
 * button after the user installs the plugin and restarts SillyTavern.
 */
export function resetPluginAvailability() {
    pluginAvailable = null;
}

/** Whether the server said that it doesn't have the plugin. False while that is unknown. */
export const isPluginAbsent = () => pluginAvailable === false;

/** The result of the last check, without starting one. */
export function isPluginDetected() {
    return pluginAvailable === true;
}
