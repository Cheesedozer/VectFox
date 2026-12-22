/**
 * The VectFox window: one full-screen place for your collections and settings.
 * Older VectFox windows still open on top of it.
 */
import { setSetting } from '../../core/settings-store.js';
import { openContentVectorizer } from '../content-vectorizer.js';
import { openDatabaseBrowser } from '../database-browser.js';
import { applyAppearance, getAppearance, MOTIONS, THEMES } from './appearance.js';
import { renderCollectionList } from './collections.js';
import { coreDrawing, foxIcon } from './icons.js';

const TABS = { archive: 'Archive', settings: 'Settings' };
const FOCUSABLE = 'button, input, select, textarea, a[href], [tabindex="0"]';

let root = null;
let returnFocusTo = null;
let closeTimer = null;

const isVisible = el => el.getClientRects().length > 0;

const choices = (name, label, options) => `
    <div class="vf-segment" role="radiogroup" aria-label="${label}">
        ${Object.entries(options).map(([value, text]) => `<label><input type="radio" name="${name}" value="${value}">${text}</label>`).join('')}
    </div>`;

const markup = () => `
    <header>
        <h1 id="VectFox_console_title">${foxIcon()}VectFox</h1>
        <div role="tablist" aria-label="VectFox">
            ${Object.entries(TABS).map(([id, name]) => `<button type="button" role="tab" id="VectFox_tab_${id}" data-tab="${id}" aria-controls="VectFox_panel_${id}">${name}</button>`).join('')}
        </div>
        <button type="button" class="vf-btn" id="VectFox_console_close">Close</button>
    </header>
    <div class="vf-archive" role="tabpanel" id="VectFox_panel_archive" aria-labelledby="VectFox_tab_archive">
        <div class="vf-core">${coreDrawing()}<p class="vf-big"><b></b><span></span></p></div>
        <section class="vf-list">
            <header>
                <h2>Your collections</h2>
                <div>
                    <button type="button" class="vf-btn" id="VectFox_console_add">Add content</button>
                    <button type="button" class="vf-btn" id="VectFox_console_browse">Search and manage</button>
                </div>
            </header>
            <p class="vf-empty">Nothing here yet. Add a chat, lorebook or document, and VectFox can remember it.</p>
            <ul></ul>
        </section>
    </div>
    <div class="vf-settings" role="tabpanel" id="VectFox_panel_settings" aria-labelledby="VectFox_tab_settings">
        <section class="vf-panel">
            <h2>Appearance</h2>
            <div class="vf-option"><div><b>Look</b><span class="vf-note">Match SillyTavern uses the colours and font of your theme.</span></div>${choices('ui_theme', 'Look', THEMES)}</div>
            <div class="vf-option"><div><b>Motion</b><span class="vf-note">Reduced keeps short fades. Off keeps everything still.</span></div>${choices('ui_motion', 'Motion', MOTIONS)}</div>
        </section>
        <section class="vf-panel">
            <h2>Memory settings</h2>
            <div class="vf-option"><div><b>Everything else</b><span class="vf-note">Models, search, injection and the rest are in the Extensions panel, below the VectFox card.</span></div><button type="button" class="vf-btn" id="VectFox_console_old_settings">Go to them</button></div>
        </section>
    </div>`;

function refresh() {
    if (!isConsoleOpen()) return;
    const { total, on } = renderCollectionList(root.querySelector('.vf-list ul'));
    root.querySelector('.vf-empty').hidden = total > 0;
    root.querySelector('.vf-big b').textContent = total;
    root.querySelector('.vf-big span').textContent = `${total === 1 ? 'collection' : 'collections'}, ${on} on in this chat`;
}

function selectTab(id) {
    root.dataset.vfPlace = id; // Each place has its own colours.
    for (const tab of root.querySelectorAll('[role="tab"]')) {
        const selected = tab.dataset.tab === id;
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
        document.getElementById(tab.getAttribute('aria-controls')).hidden = !selected;
    }
    refresh();
}

/** Shows VectFox's old settings in the Extensions panel. */
function showOldSettings() {
    closeConsole();
    const settings = document.getElementById('VectFox_settings');
    if (!isVisible(settings.querySelector('.inline-drawer-content'))) settings.querySelector('.inline-drawer-toggle').click();
    settings.scrollIntoView({ block: 'start' });
}

function onKeydown(event) {
    // An older window on top: it gets the keys, and Tab moves into it.
    const above = [...document.querySelectorAll('.vectfox-modal')].filter(isVisible).at(-1);
    if (above) {
        if (event.key !== 'Tab') return;
        event.preventDefault();
        [...above.querySelectorAll(FOCUSABLE)].find(isVisible)?.focus();
        return;
    }

    // The host's shortcuts (swipe, edit, stop generating) must not run behind the window.
    event.stopPropagation();

    if (event.key === 'Escape') {
        event.preventDefault();
        closeConsole();
    } else if (event.key === 'Tab') {
        const stops = [...root.querySelectorAll(FOCUSABLE)].filter(el => el.tabIndex >= 0 && isVisible(el));
        const edge = event.shiftKey ? stops[0] : stops.at(-1);
        // A radio group is one stop: any of its inputs can be the one that has the focus.
        const atEdge = document.activeElement === edge || document.activeElement === root
            || (edge.type === 'radio' && document.activeElement.name === edge.name);
        if (atEdge && (event.shiftKey || document.activeElement !== root)) {
            event.preventDefault();
            (event.shiftKey ? stops.at(-1) : stops[0]).focus();
        }
    } else if (event.target.matches('[role="tab"]') && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
        const tabs = [...root.querySelectorAll('[role="tab"]')];
        const next = tabs.at((tabs.indexOf(event.target) + (event.key === 'ArrowRight' ? 1 : -1)) % tabs.length);
        next.focus();
        selectTab(next.dataset.tab);
    }
}

function build() {
    root = document.createElement('div');
    root.id = 'VectFox_console';
    root.className = 'vf-ui vf-console';
    root.tabIndex = -1;
    root.hidden = true;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-labelledby', 'VectFox_console_title');
    root.innerHTML = markup();
    // On body, or the Extensions panel clips it.
    document.body.append(root);

    // Both hosts close their panels when either of these reaches the page.
    for (const type of ['mousedown', 'touchstart']) root.addEventListener(type, event => event.stopPropagation(), { passive: true });
    root.addEventListener('keydown', onKeydown);
    root.querySelector('[role="tablist"]').addEventListener('click', event => {
        const tab = event.target.closest('[role="tab"]');
        if (tab) selectTab(tab.dataset.tab);
    });
    root.addEventListener('change', event => {
        if (!['ui_theme', 'ui_motion'].includes(event.target.name)) return;
        setSetting(event.target.name, event.target.value, { immediate: true });
        applyAppearance();
    });
    const press = { close: closeConsole, add: () => openContentVectorizer(), browse: () => openDatabaseBrowser(), old_settings: showOldSettings };
    for (const [id, action] of Object.entries(press)) root.querySelector(`#VectFox_console_${id}`).addEventListener('click', action);

    document.addEventListener('vectfox:collections-updated', refresh);
    document.addEventListener('vectfox:chat-status', refresh);
}

export const isConsoleOpen = () => Boolean(root) && !root.hidden;

export function openConsole() {
    if (!root) build();
    clearTimeout(closeTimer);
    root.classList.remove('vf-closing');
    if (!isConsoleOpen()) returnFocusTo = document.activeElement;

    applyAppearance();
    const { theme, motion } = getAppearance();
    root.querySelector(`[name="ui_theme"][value="${theme}"]`).checked = true;
    root.querySelector(`[name="ui_motion"][value="${motion}"]`).checked = true;

    root.hidden = false;
    selectTab('archive');
    root.focus();
}

export function closeConsole() {
    if (!isConsoleOpen()) return;
    root.classList.add('vf-closing');
    closeTimer = setTimeout(() => {
        root.hidden = true;
        root.classList.remove('vf-closing');
    }, getAppearance().motion === 'off' ? 0 : 150);
    returnFocusTo?.focus?.();
}
