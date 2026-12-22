/**
 * The VectFox window: one full-screen place for your collections and settings.
 * Older VectFox windows still open on top of it.
 */
import { setSettingOpener } from '../../core/open-setting.js';
import { initAddContent, showAddContent } from '../content-vectorizer.js';
import { refreshIndicator as refreshStorageStatus } from '../health-dashboard.js';
import { applyAppearance, getAppearance } from './appearance.js';
import { archiveMarkup, initArchive, resetArchive, showArchive, stepBack } from './archive/archive.js';
import { foxIcon } from './icons.js';
import { initSettings, revealSetting, settingsMarkup, showSettings } from './settings/panel.js';

const TABS = { archive: 'Archive', add: 'Add content', settings: 'Settings' };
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
        ${archiveMarkup()}
    </div>
    <div class="vf-settings vf-add" role="tabpanel" id="VectFox_panel_add" aria-labelledby="VectFox_tab_add"></div>
    <div class="vf-settings" role="tabpanel" id="VectFox_panel_settings" aria-labelledby="VectFox_tab_settings">
        ${settingsMarkup()}
    </div>`;

function selectTab(id) {
    for (const tab of root.querySelectorAll('[role="tab"]')) {
        const selected = tab.dataset.tab === id;
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
        document.getElementById(tab.getAttribute('aria-controls')).hidden = !selected;
    }
    // Each place has its own colours; the Archive has more than one.
    if (id === 'archive') {
        showArchive();
    } else if (id === 'add') {
        root.dataset.vfPlace = 'add';
        showAddContent();
    } else {
        root.dataset.vfPlace = 'settings';
        showSettings();
        void refreshStorageStatus();
    }
}

const isShown = tab => isConsoleOpen() && !document.getElementById(`VectFox_panel_${tab}`).hidden;

function onKeydown(event) {
    // An older window on top: it gets the keys, and Tab moves into it.
    const above = [...document.querySelectorAll('.vectfox-modal, .vectfox-visualizer-modal')].filter(isVisible).at(-1);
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
        if (event.target.type === 'search' && event.target.value) {
            event.target.value = '';
            event.target.dispatchEvent(new Event('input', { bubbles: true }));
        } else if (isShown('archive') && stepBack()) {
            return;
        } else {
            closeConsole();
        }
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
    root.querySelector('#VectFox_console_close').addEventListener('click', closeConsole);
    // The focus is lost when an older window closes, or what had it is gone: the window still gets the keys.
    document.addEventListener('keydown', event => {
        if (isConsoleOpen() && event.target === document.body) onKeydown(event);
    }, true);

    initArchive(root.querySelector('#VectFox_panel_archive'));
    initAddContent(root.querySelector('#VectFox_panel_add'), {
        open: () => openAt('add'),
        leave: () => { if (isShown('add')) selectTab('archive'); },
    });
    initSettings(root.querySelector('#VectFox_panel_settings'), defaults);
    setSettingOpener(openSetting);
}

export const isConsoleOpen = () => Boolean(root) && !root.hidden;

function openAt(tab, archiveOptions) {
    clearTimeout(closeTimer);
    root.classList.remove('vf-closing');
    if (!isConsoleOpen()) returnFocusTo = document.activeElement;

    applyAppearance();
    if (root.hidden || tab === 'archive') resetArchive(archiveOptions);
    root.hidden = false;
    selectTab(tab);
    root.focus();
}

export const openConsole = () => openAt('archive');

/** Opens the window at the list of collections. @param {{ typeFilter?: string }} [options] See resetArchive */
export const openArchive = options => openAt('archive', options);

/** Opens the window at one setting. @param {string} id Its element ID */
export function openSetting(id) {
    openAt('settings');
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
