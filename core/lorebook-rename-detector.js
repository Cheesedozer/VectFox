/**
 * ============================================================================
 * VectFox LOREBOOK RENAME DETECTOR
 * ============================================================================
 * Detects when a vectorized lorebook collection references a sourceName that
 * no longer matches any lorebook in ST (renamed or deleted). The warning about
 * it is ui/lorebook-rename-popup.js.
 * ============================================================================
 */

// ============================================================================
// INTERNALS
// ============================================================================

async function getWorldNames() {
    try {
        const mod = await import('../../../../world-info.js');
        return Array.isArray(mod.world_names) ? mod.world_names : [];
    } catch {
        return [];
    }
}

// ============================================================================
// PUBLIC API
// ============================================================================

/**
 * Check which lorebook collections reference a sourceName not in ST's world_names.
 * Skips collections with no sourceName (pre-metadata collections or fallback IDs).
 *
 * @param {Array<{id: string, name: string, sourceName: string|null}>} collections
 * @returns {Promise<Array<{id: string, name: string, sourceName: string}>>}
 */
export async function detectLorebookRenames(collections) {
    const worldNames = await getWorldNames();
    // If world_names is empty we can't distinguish "renamed" from "module not loaded yet" — skip.
    if (!worldNames.length) return [];

    // Standalone uploaded files (sourceType === 'file') were never in ST's world_names;
    // don't flag them as renamed/deleted on every generation.
    return collections.filter(c => c.sourceName && c.sourceType !== 'file' && !worldNames.includes(c.sourceName));
}
