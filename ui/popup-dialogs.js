/**
 * ============================================================================
 * VECTFOX POPUP DIALOG HELPERS
 * ============================================================================
 * Non-blocking async wrappers around SillyTavern / SillyBunny's
 * `callGenericPopup` (falling back to native browser confirm/prompt only when
 * `callGenericPopup` is unavailable, e.g. headless test environments).
 * ============================================================================
 */

import { callGenericPopup, POPUP_TYPE } from '../../../../popup.js';
import StringUtils from '../utils/string-utils.js';

function _formatMessageHtml(message) {
    const escaped = StringUtils.escapeHtml(String(message || ''));
    return `<div style="text-align: left; white-space: pre-wrap; line-height: 1.5;">${escaped}</div>`;
}

/**
 * Shows a non-blocking confirmation popup.
 * @param {string} message - Plain-text message (newlines preserved, HTML escaped)
 * @param {object} [options] - Optional callGenericPopup overrides (okButton, cancelButton, wide, etc.)
 * @returns {Promise<boolean>}
 */
export async function confirmDialog(message, options = {}) {
    if (typeof callGenericPopup === 'function') {
        try {
            const result = await callGenericPopup(
                _formatMessageHtml(message),
                POPUP_TYPE.CONFIRM,
                '',
                {
                    okButton: options.okButton || 'Confirm',
                    cancelButton: options.cancelButton || 'Cancel',
                    ...options,
                },
            );
            return result === true || result === 1;
        } catch (err) {
            console.warn('VectFox: callGenericPopup confirm failed, falling back:', err?.message || err);
        }
    }
    return typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm(message)
        : false;
}

/**
 * Shows a non-blocking text input popup.
 * @param {string} message - Plain-text prompt message
 * @param {string} [defaultValue=''] - Initial input value
 * @param {object} [options] - Optional callGenericPopup overrides
 * @returns {Promise<string|null>} Entered string, or null if cancelled
 */
export async function promptDialog(message, defaultValue = '', options = {}) {
    if (typeof callGenericPopup === 'function') {
        try {
            const result = await callGenericPopup(
                _formatMessageHtml(message),
                POPUP_TYPE.INPUT,
                String(defaultValue ?? ''),
                {
                    okButton: options.okButton || 'OK',
                    cancelButton: options.cancelButton || 'Cancel',
                    ...options,
                },
            );
            if (result === false || result === null || result === undefined) return null;
            return String(result);
        } catch (err) {
            console.warn('VectFox: callGenericPopup input failed, falling back:', err?.message || err);
        }
    }
    if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
        return window.prompt(message, defaultValue);
    }
    return null;
}
