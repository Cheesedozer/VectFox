/** What "Changed" compares with: the preset that was last picked, and VectFox's defaults for the rest. */
import { buildPresetPatch, detectActivePreset, resolveMinSimilarity } from '../../../core/presets.js';

/** Reads a setting; dots go one level down (debug_domain.agent). */
export const read = (settings, key) => key.split('.').reduce((value, part) => value?.[part], settings);

/**
 * @param {object} settings
 * @param {object} defaults VectFox's default settings
 * @returns {object} The values that don't count as changed
 */
export const getBaseline = (settings, defaults) => ({ ...defaults, ...buildPresetPatch(settings.ui_preset ?? detectActivePreset(settings), settings) });

/** Whether a setting differs from the baseline. */
export function isChanged(key, settings, baseline) {
    // null means "the right value for the embedding model".
    const value = source => (key === 'eventbase_min_similarity' ? resolveMinSimilarity({ ...settings, [key]: source[key] }) : read(source, key));
    return (value(settings) ?? '') !== (value(baseline) ?? '');
}
