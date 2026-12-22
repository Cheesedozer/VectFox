/**
 * The VectFox window: one full-screen place for your collections and settings.
 * Older VectFox windows still open on top of it.
 */
import { setSettingOpener } from '../../core/open-setting.js';
import { openContentVectorizer } from '../content-vectorizer.js';
import { openDatabaseBrowser } from '../database-browser.js';
import { refreshIndicator as refreshStorageStatus } from '../health-dashboard.js';
import { applyAppearance, getAppearance } from './appearance.js';
import { renderCollectionList } from './collections.js';
import { coreDrawing, foxIcon } from './icons.js';
import { initSettings, revealSetting, settingsMarkup, showSettings } from './settings/panel.js';

const TABS = { archive: 'Archive', settings: 'Settings' };
const FOCUSABLE = 'button, input, select, textarea, a[href], [tabindex="0"]';

let root = null;
let returnFocusTo = null;
let closeTimer = null;

const isVisible = el => el.getClientRects().length > 0;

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
        ${settingsMarkup()}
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
    if (id === 'settings') {
        showSettings();
        void refreshStorageStatus();
    }
    refresh();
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

    if (event.key === 'Escape' && event.target.type === 'search' && event.target.value) return; // The browser clears it.
    if (event.key === 'Escape') {
        event.preventDefault();
        closeConsole();
    } else if (event.key === 'Tab') {
        const stops = [...root.querySelectorAll(FOCUSABLE)].filter(el => el.tabIndex >= 0 && !el.disabled && isVisible(el));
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

/**
 * Builds the window, hidden, so its controls are there for ui/ui-manager.js.
 * @param {object} defaults VectFox's default settings
 */
export function mountConsole(defaults) {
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
    const press = { close: closeConsole, add: () => openContentVectorizer(), browse: () => openDatabaseBrowser() };
    for (const [id, action] of Object.entries(press)) root.querySelector(`#VectFox_console_${id}`).addEventListener('click', action);

    initSettings(root.querySelector('#VectFox_panel_settings'), defaults);
    setSettingOpener(openSetting);
    document.addEventListener('vectfox:collections-updated', refresh);
    document.addEventListener('vectfox:chat-status', refresh);
}

export const isConsoleOpen = () => Boolean(root) && !root.hidden;

export function openConsole() {
    clearTimeout(closeTimer);
    root.classList.remove('vf-closing');
    if (!isConsoleOpen()) returnFocusTo = document.activeElement;

    applyAppearance();
    root.hidden = false;
    selectTab('archive');
    root.focus();
}

/** Opens the window at one setting. @param {string} id Its element ID */
export function openSetting(id) {
    openConsole();
    selectTab('settings');
    revealSetting(id);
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
