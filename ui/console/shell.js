/** The frame of every VectFox window that opens on top of the main one: heading, buttons, keys and focus. */
import { applyAppearance, getAppearance } from './appearance.js';
import { esc } from './form.js';

const FOCUSABLE = 'button, input, select, textarea, summary, a[href], [tabindex="0"]';
/** The open windows, the topmost last. @type {{ element: HTMLElement, returnFocusTo: Element, beforeClose?: () => boolean|Promise<boolean>, onClose?: () => void }[]} */
const open = [];

/** Also false for what a closed <details> holds, which still has a size. */
const isVisible = el => el.checkVisibility?.() ?? el.getClientRects().length > 0;
const find = id => open.find(({ element }) => element.id === id);

/** The window that gets the keys, or undefined. */
export const topWindow = () => open.at(-1)?.element;
export const isWindowOpen = id => Boolean(find(id));

/** What every VectFox window does with Tab: the focus stays inside. */
export function keepFocusInside(event, root) {
    const stops = [...root.querySelectorAll(FOCUSABLE)].filter(el => el.tabIndex >= 0 && !el.disabled && !el.closest('[inert]') && isVisible(el));
    const edge = event.shiftKey ? stops[0] : stops.at(-1);
    const current = document.activeElement;
    if (!edge) return;
    // A radio group is one stop: any of its inputs can be the one that has the focus.
    const atEdge = current === edge || (edge.type === 'radio' && current.name === edge.name);
    if (!root.contains(current) || atEdge || (event.shiftKey && current === root)) {
        event.preventDefault();
        (event.shiftKey ? stops.at(-1) : stops[0]).focus();
    }
}

/** Escape empties a search field before it closes anything. @returns {boolean} Whether it did */
export function clearSearchField({ target }) {
    if (target.type !== 'search' || !target.value) return false;
    target.value = '';
    target.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
}

function onKeydown(event) {
    event.stopPropagation(); // The host's shortcuts must not run behind the window.
    if (event.key === 'Tab') keepFocusInside(event, topWindow());
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    if (!clearSearchField(event)) void closeWindow(topWindow().id);
}

/**
 * Opens a window. If it is open already, the new one takes its place.
 * @param {object} options
 * @param {string} options.id
 * @param {string} options.title
 * @param {string} [options.subtitle]
 * @param {string} [options.place] Its colours: see data-vf-place in styles/console/tokens.css
 * @param {'small'|'normal'|'wide'} [options.size]
 * @param {string} options.body Markup
 * @param {string} [options.footer] Markup
 * @param {string} [options.closeId] ID of the Close button
 * @param {Element} [options.opener] What gets the focus afterwards; without it, what has it now
 * @param {() => boolean|Promise<boolean>} [options.beforeClose] Return false to stay open, such as with unsaved changes
 * @param {() => void} [options.onClose]
 * @returns {HTMLElement}
 */
export function openWindow({ id, title, subtitle = '', place = 'settings', size = 'normal', body, footer = '', closeId = `${id}_close`, opener, beforeClose, onClose }) {
    const before = find(id);
    if (before) remove(before);

    const element = document.createElement('div');
    element.id = id;
    element.className = `vf-ui vf-window vf-window-${size}`;
    element.dataset.vfPlace = place;
    element.tabIndex = -1;
    element.setAttribute('role', 'dialog');
    element.setAttribute('aria-modal', 'true');
    element.setAttribute('aria-labelledby', `${id}_title`);
    element.innerHTML = `
        <div class="vf-sheet">
            <header>
                <div><h2 id="${id}_title">${esc(title)}</h2><p id="${id}_subtitle"${subtitle ? '' : ' hidden'}>${esc(subtitle)}</p></div>
                <button type="button" class="vf-btn" id="${closeId}">Close</button>
            </header>
            <div class="vf-window-body">${body}</div>
            ${footer ? `<footer>${footer}</footer>` : ''}
        </div>`;
    // Both hosts close their panels when either of these reaches the page.
    for (const type of ['mousedown', 'touchstart']) element.addEventListener(type, event => event.stopPropagation(), { passive: true });
    element.addEventListener('keydown', onKeydown);
    element.querySelector(`#${CSS.escape(closeId)}`).addEventListener('click', () => closeWindow(id));
    // Pressed and let go outside: dragging out of a text field must not close anything.
    let pressedOutside = false;
    element.addEventListener('pointerdown', event => { pressedOutside = event.target === element; });
    element.addEventListener('click', event => { if (event.target === element && pressedOutside) void closeWindow(id); });

    open.push({ element, returnFocusTo: opener ?? before?.returnFocusTo ?? document.activeElement, beforeClose, onClose });
    document.body.append(element);
    applyAppearance();
    element.focus();
    return element;
}

function remove(entry) {
    open.splice(open.indexOf(entry), 1);
    entry.element.remove();
}

/**
 * @param {string} id
 * @param {boolean} [force] Without asking
 * @returns {Promise<boolean>} Whether it is closed now
 */
export async function closeWindow(id, force = false) {
    const entry = find(id);
    if (!entry) return true;
    if (!force && entry.beforeClose && !entry.asking) {
        entry.asking = true;
        const mayClose = await entry.beforeClose();
        entry.asking = false;
        if (!mayClose || !open.includes(entry)) return !open.includes(entry);
    } else if (!force && entry.asking) return false;

    open.splice(open.indexOf(entry), 1);
    entry.onClose?.();
    entry.element.classList.add('vf-closing');
    // It can be opened again while this one fades out.
    for (const el of [entry.element, ...entry.element.querySelectorAll('[id]')]) el.removeAttribute('id');
    setTimeout(() => entry.element.remove(), getAppearance().motion === 'off' ? 0 : 150);
    focusAgain(entry.returnFocusTo);
    return true;
}

/** Gives the focus back. If the button was drawn again in the meantime, to the one that took its place. */
function focusAgain(el) {
    const { action, key } = el?.dataset ?? {};
    const same = el?.isConnected || !action ? el
        : document.querySelector(`[data-action="${CSS.escape(action)}"]${key ? `[data-key="${CSS.escape(key)}"]` : ''}`);
    (same?.isConnected ? same : topWindow())?.focus?.();
}

/** Changes the line below the title. */
export function setSubtitle(id, text) {
    const line = document.getElementById(`${id}_subtitle`);
    if (!line) return;
    line.textContent = text;
    line.hidden = !text;
}

// The focus is lost when a question closes, or what had it is gone: the window still gets the keys.
document.addEventListener('keydown', event => {
    if (topWindow() && event.target === document.body && !document.querySelector('dialog[open]')) onKeydown(event);
}, true);
