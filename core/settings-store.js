/**
 * ============================================================================
 * VECTFOX CENTRALIZED SETTINGS STORE
 * ============================================================================
 * Single source of truth for reading, mutating, and persisting VectFox's
 * `extension_settings.vectfox` state across SillyTavern and SillyBunny.
 *
 * Why this exists:
 * Previously, UI handlers closed over a startup `settings` object and ran
 * `Object.assign(extension_settings.vectfox, settings); saveSettingsDebounced();`
 * across ~95 sites. That architecture had two systemic failure modes:
 *   1. If `extension_settings.vectfox` was ever replaced/reloaded after startup
 *      (or a handler held a cloned snapshot), `Object.assign` overwrote live
 *      keys (collections, locks, recently changed settings) with stale data.
 *   2. `saveSettingsDebounced()` waits 1,000 ms (`debounce_timeout.relaxed`)
 *      before POSTing `/api/settings/save`, so edits committed right before a
 *      reload/navigation — or via `change`/blur without `input` — were dropped.
 *
 * All reads and writes now go directly against live `extension_settings.vectfox`,
 * discrete commits (`change` / pill clicks / toggles) flush immediately via
 * `saveSettings()`, live typing (`input`) uses `saveSettingsDebounced()`, and
 * pending debounced writes flush automatically on `pagehide` / tab hide.
 * ============================================================================
 */

import { extension_settings } from '../../../../extensions.js';
import {
    saveSettings,
    saveSettingsDebounced,
    eventSource,
    event_types,
} from '../../../../../script.js';
import { log } from './log.js';

let _hasPendingSave = false;
let _unloadFlushInstalled = false;

/**
 * Returns the live `extension_settings.vectfox` object, creating it if absent.
 * Never returns a detached clone — callers always see the current state.
 * @returns {Record<string, any>}
 */
export function getSettings() {
    if (!extension_settings.vectfox || typeof extension_settings.vectfox !== 'object') {
        extension_settings.vectfox = {};
    }
    return extension_settings.vectfox;
}

/**
 * Returns whether a debounced settings save is currently waiting to flush.
 * @returns {boolean}
 */
export function hasPendingSettingsSave() {
    return _hasPendingSave;
}

/**
 * Schedules a debounced save of `extension_settings` (for high-frequency
 * events like typing or dragging a range slider).
 */
export function scheduleSaveSettings() {
    _hasPendingSave = true;
    if (typeof saveSettingsDebounced === 'function') {
        saveSettingsDebounced();
    }
}

/**
 * Persists `extension_settings` immediately via `saveSettings()` (falling back
 * to `saveSettingsDebounced()` if `saveSettings` is unavailable in a mock/host).
 * Never throws into UI event handlers.
 * @returns {Promise<void>}
 */
export async function flushSettings() {
    _hasPendingSave = false;
    if (typeof saveSettings === 'function') {
        try {
            await saveSettings();
        } catch (err) {
            log.warn('[VectFox] Immediate saveSettings() failed, falling back to debounced save:', err?.message || err);
            scheduleSaveSettings();
        }
        return;
    }
    if (typeof saveSettingsDebounced === 'function') {
        saveSettingsDebounced();
    }
}

/**
 * Sets a single key directly on live `extension_settings.vectfox` and persists.
 * @param {string} key
 * @param {any} value
 * @param {{ immediate?: boolean }} [options]
 * @returns {Record<string, any>} The live settings object.
 */
export function setSetting(key, value, { immediate = false } = {}) {
    const live = getSettings();
    live[key] = value;
    if (immediate) {
        void flushSettings();
    } else {
        scheduleSaveSettings();
    }
    return live;
}

/**
 * Applies a shallow patch object directly onto live `extension_settings.vectfox`
 * and persists. Only keys present in `patch` are touched — unrelated keys
 * (such as `collections` or `vectfox_collection_registry`) are never overwritten.
 * @param {Record<string, any>} patch
 * @param {{ immediate?: boolean }} [options]
 * @returns {Record<string, any>} The live settings object.
 */
export function patchSettings(patch, { immediate = false } = {}) {
    const live = getSettings();
    if (patch && typeof patch === 'object') {
        Object.assign(live, patch);
    }
    if (immediate) {
        void flushSettings();
    } else {
        scheduleSaveSettings();
    }
    return live;
}

/**
 * Runs an arbitrary in-place mutation against live `extension_settings.vectfox`
 * (e.g., nested `debug_domain` toggles or key deletions) and persists.
 * @param {(liveSettings: Record<string, any>) => void} mutator
 * @param {{ immediate?: boolean }} [options]
 * @returns {Record<string, any>} The live settings object.
 */
export function mutateSettings(mutator, { immediate = false } = {}) {
    const live = getSettings();
    if (typeof mutator === 'function') {
        mutator(live);
    }
    if (immediate) {
        void flushSettings();
    } else {
        scheduleSaveSettings();
    }
    return live;
}

/**
 * Installs idempotent lifecycle hooks so any pending debounced settings write
 * is flushed immediately before page unload/hide, and the pending flag clears
 * whenever the host finishes saving.
 */
export function installSettingsUnloadFlush() {
    if (_unloadFlushInstalled) return;
    _unloadFlushInstalled = true;

    try {
        if (eventSource && typeof eventSource.on === 'function' && event_types?.SETTINGS_UPDATED) {
            eventSource.on(event_types.SETTINGS_UPDATED, () => {
                _hasPendingSave = false;
            });
        }
    } catch { /* tolerate test environments */ }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('pagehide', () => {
            if (_hasPendingSave) {
                void flushSettings();
            }
        });
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden' && _hasPendingSave) {
                void flushSettings();
            }
        });
    }
}

/**
 * Test-only helper to reset internal module state between unit tests.
 */
export function _resetSettingsStoreForTest() {
    _hasPendingSave = false;
    _unloadFlushInstalled = false;
}
