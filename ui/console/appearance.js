/** Look and motion of the VectFox window (settings `ui_theme` and `ui_motion`). */
import { getSettings } from '../../core/settings-store.js';

export const THEMES = { own: 'VectFox', host: 'Match SillyTavern' };
export const MOTIONS = { full: 'Full', reduced: 'Reduced', off: 'Off' };

/**
 * @param {object} settings
 * @param {boolean} deviceReducesMotion The device asks for less motion
 * @returns {{ theme: string, motion: string }} Unset motion follows the device
 */
export function resolveAppearance(settings, deviceReducesMotion) {
    return {
        theme: Object.hasOwn(THEMES, settings?.ui_theme) ? settings.ui_theme : 'own',
        motion: Object.hasOwn(MOTIONS, settings?.ui_motion) ? settings.ui_motion : deviceReducesMotion ? 'off' : 'full',
    };
}

export const getAppearance = () =>
    resolveAppearance(getSettings(), window.matchMedia('(prefers-reduced-motion: reduce)').matches);

/** Gives the window and the card the chosen look. */
export function applyAppearance() {
    const { theme, motion } = getAppearance();
    for (const el of document.querySelectorAll('.vf-ui')) {
        el.dataset.vfTheme = theme;
        el.dataset.vfMotion = motion;
    }
}
