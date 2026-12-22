/** What the Wiki Picker looks like. What it does is in ui/wiki-library.js. Everything from a wiki goes through esc(). */
import { button, esc } from './form.js';

export const TABS = [['search', 'Search'], ['categories', 'Categories'], ['chosen', 'Chosen'], ['cache', 'Saved pages'], ['advanced', 'All titles']];

const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
export const pages = n => plural(n, 'page', 'pages');

export function formatBytes(n) {
    const value = Number(n) || 0;
    if (value < 1024) return `${value} B`;
    return value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KB` : `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function isSafeHttpUrl(url) {
    try {
        return ['http:', 'https:'].includes(new URL(String(url ?? '')).protocol);
    } catch {
        return false;
    }
}

export const pickerMarkup = ({ tab, query, inMemory }) => `
    <div class="vf-wiki" data-tab="${tab}">
        <div class="vf-wiki-top">
            <div class="vf-fetch">
                <select class="vf-field" id="vectfox_wl_wiki_select" aria-label="Wiki"></select>
                ${button('vectfox_wl_toggle_connect', 'Add a wiki', 'aria-expanded="false" aria-controls="vectfox_wl_connect_row"')}
            </div>
            <form class="vf-fetch" id="vectfox_wl_connect_row" hidden>
                <input type="text" class="vf-field" id="vectfox_wl_connect_url" placeholder="Paste a link to the wiki" autocomplete="off" aria-label="Link to the wiki">
                <button class="vf-btn vf-btn-main" id="vectfox_wl_connect_btn">Connect</button>
            </form>
            <p class="vf-warning" id="vectfox_wl_connect_error" role="alert" hidden></p>
            ${inMemory ? '<p class="vf-note">Your browser doesn\'t let VectFox save pages, so they are gone when you close this browser tab. Everything else works.</p>' : ''}
            <div class="vf-loaded" id="vectfox_wl_task_strip" hidden>
                <b id="vectfox_wl_task_text"></b>
                <div class="vf-buttons">${button('vectfox_wl_stop_keep', 'Stop after this page')}${button('vectfox_wl_cancel', 'Stop now')}</div>
            </div>
            <div class="vf-segment" role="radiogroup" aria-label="Show">
                ${TABS.map(([id, name]) => `<label data-wl-tab="${id}"><input type="radio" name="vectfox_wl_tab" value="${id}"${id === tab ? ' checked' : ''}><span>${name}</span></label>`).join('')}
            </div>
        </div>
        <section data-wl-panel="search">
            <input type="search" class="vf-field" id="vectfox_wl_query" value="${esc(query)}" autocomplete="off" aria-label="Search page titles">
            <div class="vf-wiki-status"><p id="vectfox_wl_search_status" role="status"></p>${button('vectfox_wl_search_select_all', 'Choose all', 'hidden')}</div>
            <div id="vectfox_wl_search_list"></div>
        </section>
        <section data-wl-panel="categories">
            <input type="search" class="vf-field" id="vectfox_wl_cat_prefix" placeholder="How the category starts, such as Characters" autocomplete="off" aria-label="Find categories">
            <div class="vf-wiki-status">${button('vectfox_wl_cat_back', 'All categories', 'hidden')}<p id="vectfox_wl_cat_status" role="status"></p>${button('vectfox_wl_cat_select_all', 'Choose all', 'hidden')}</div>
            <div id="vectfox_wl_cat_list"></div>
        </section>
        <section data-wl-panel="cache" id="vectfox_wl_cache_list"></section>
        <section data-wl-panel="advanced" id="vectfox_wl_advanced_content"></section>
        <section data-wl-panel="chosen">
            <div class="vf-wiki-status"><h3 id="vectfox_wl_selected_title">Chosen</h3>${button('vectfox_wl_basket_clear', 'Clear', 'hidden')}</div>
            <div id="vectfox_wl_selected_list"></div>
        </section>
    </div>`;

export const pickerFooter = '<p id="vectfox_wl_footer_summary" role="status"></p><button type="button" class="vf-btn vf-btn-main" id="vectfox_wl_continue" disabled>Continue</button>';

const isOldFormat = meta => (meta.converterVersion ?? 1) === 1;

/** What is known about a page's text. '' when it must still be downloaded. */
function stateOf(meta) {
    if (meta?.fetchStatus === 'missing') return 'not in the wiki';
    if (!meta?.contentFetched) return '';
    return isOldFormat(meta) ? 'saved, older format' : 'saved';
}

/** Pages with checkboxes. @param {{ key: string, page: object, chosen: boolean }[]} rows */
export const pagesMarkup = rows => `<ul class="vf-rows vf-wiki-pages">${rows.map(({ key, page, chosen }) => {
    const notes = [stateOf(page), page.sizeBytes > 0 ? formatBytes(page.sizeBytes) : ''].filter(Boolean).join(', ');
    return `
        <li><label class="vf-tick"><input type="checkbox" data-page="${esc(key)}"${chosen ? ' checked' : ''}><span>${esc(page.title)}${notes ? ` <span class="vf-note">${notes}</span>` : ''}</span></label>
            ${isSafeHttpUrl(page.url) ? `<a class="vf-link" href="${esc(page.url)}" target="_blank" rel="noopener noreferrer" aria-label="Read ${esc(page.title)} in the wiki">Read</a>` : ''}</li>`;
}).join('')}</ul>`;

export const categoriesMarkup = categories => `<ul class="vf-rows vf-wiki-pages">${categories.map(({ name, pages: count }) => `
    <li><button type="button" data-category="${esc(name)}"><b>${esc(name)}</b> <span class="vf-note">${pages(count)}</span></button></li>`).join('')}</ul>`;

/**
 * The chosen pages, per wiki.
 * @param {{ id: string, name: string, rows: { pageKey: string, title: string }[] }[]} groups
 * @param {Map<string, object>} metas What is known about each page
 */
export const chosenMarkup = (groups, metas) => (groups.length === 0 ? '<p>Tick pages to choose them. They can come from several wikis.</p>' : groups.map(({ id, name, rows }) => `
    <details open>
        <summary>${esc(name)} (${rows.length})</summary>
        <ul class="vf-rows">
            ${rows.map(({ pageKey, title }) => {
        const state = stateOf(metas.get(pageKey));
        return `<li><span>${esc(title)}${state ? ` <span class="vf-note">${state}</span>` : ''}</span><button type="button" class="vf-link" data-remove="${esc(pageKey)}" aria-label="Remove ${esc(title)}">Remove</button></li>`;
    }).join('')}
        </ul>
        ${rows.length > 1 ? `<button type="button" class="vf-btn" data-remove-wiki="${esc(id)}">Remove all of ${esc(name)}</button>` : ''}
    </details>`).join(''));

export const countChosen = (rows, metas) => {
    const all = rows.map(({ pageKey }) => metas.get(pageKey));
    return { toDownload: all.filter(meta => !meta?.contentFetched && meta?.fetchStatus !== 'missing').length, old: all.filter(meta => meta?.contentFetched && isOldFormat(meta)).length };
};

export const savedMarkup = (libraries, { usage, quota }) => `
    ${libraries.length === 0 ? '<p>No pages are saved yet.</p>' : ''}
    ${libraries.map(({ id, name, wikiType, legacyCount = 0, fetchedCount = 0, titleCount = 0, bytesApprox = 0, lastError }) => `
        <div class="vf-loaded">
            <b>${esc(name)}</b>
            <p>${[wikiType, `${pages(fetchedCount)} saved, ${formatBytes(bytesApprox)}`, titleCount > 0 ? plural(titleCount, 'title', 'titles') : '', legacyCount > 0 ? `${legacyCount} in an older format` : ''].filter(Boolean).map(esc).join(' · ')}</p>
            ${lastError ? `<p class="vf-warning">Last error: ${esc(lastError)}</p>` : ''}
            <div class="vf-buttons">
                ${legacyCount > 0 ? `<button type="button" class="vf-btn" data-refresh="${esc(id)}">Download ${pages(legacyCount)} again</button>` : ''}
                <button type="button" class="vf-btn" data-delete="${esc(id)}">Delete saved pages</button>
            </div>
        </div>`).join('')}
    ${usage != null && quota > 0 ? `<p class="vf-note">This browser uses ${formatBytes(usage)} of the ${formatBytes(quota)} it may save.</p>` : ''}`;

/** @param {{ requests: number, estMs: number }} estimate */
export function titlesMarkup(library, estimate, resumable) {
    const { name, wikiType, enumComplete, titleCount = 0, articleCount = 0, apiUrl } = library;
    const seconds = Math.max(1, Math.round(estimate.estMs / 1000));
    const status = enumComplete ? `Done: ${titleCount.toLocaleString()} titles.`
        : resumable ? `Paused at ${titleCount.toLocaleString()} titles.` : 'Not downloaded.';
    const size = estimate.requests > 0 && !enumComplete ? ` About ${estimate.requests.toLocaleString()} requests, ${seconds >= 90 ? `${Math.round(seconds / 60)} minutes` : `${seconds} seconds`}.` : '';
    return `
        <p>You don't need this for a normal search. With all titles of ${esc(name)} in your browser you can search with patterns, such as <code>/^Battle of/</code>.${wikiType === 'e621' ? '' : ' Only titles are downloaded, not the pages.'}</p>
        <div class="vf-loaded"><b>${status}</b>${size}
            ${enumComplete ? '' : `<div class="vf-buttons"><button type="button" class="vf-btn" id="vectfox_wl_index">${resumable ? 'Continue' : articleCount > 0 ? `Download about ${articleCount.toLocaleString()} titles` : 'Download all titles'}</button></div>`}
        </div>
        <p class="vf-note">Address: ${esc(apiUrl)}. If a wiki is not recognised, add it with the full address of its api.php.</p>`;
}
