/**
 * ============================================================================
 * WIKI HTML -> MARKDOWN CONVERTER
 * ============================================================================
 * Converts MediaWiki/Fandom rendered HTML (from `action=parse&prop=text`)
 * into clean Markdown suitable for Auto-Reformat and vector chunking.
 *
 * Uses the browser's built-in `DOMParser` (zero external dependencies; runs
 * safely without executing scripts or fetching subresources).
 *
 * Key design choices (approved D1.A, D3.A, D7.A):
 *  - Preserves Fandom Portable Infoboxes (`.portable-infobox`) and standard
 *    MediaWiki infoboxes (`.infobox`) as clean `Label: Value` lines.
 *  - Preserves content tables with proper `colspan`/`rowspan` grid expansion
 *    and nested-table flattening.
 *  - Preserves tabbed content (`.tabber`, `.wds-tabber`, `.tabber__panel`)
 *    so tabbed character/quest/stat lore is never lost.
 *  - Surgically strips non-article chrome (navboxes, refs, TOC, galleries,
 *    thumbs, maintenance banners, edit links, catlinks, printfooters).
 *  - Clamps in-page headings to `##`..`######` so `# ` stays exclusive to the
 *    page title in Auto-Reformat's heading hierarchy.
 *  - Strips trailing boilerplate sections (`References`, `See also`, `External
 *    links`, `Gallery`, `Navigation`, `Notes`, etc.) while keeping `Trivia`
 *    and `Quotes`.
 *
 * @module wikiHtmlToMarkdown
 */

const REMOVE_SELECTORS = [
    'script',
    'style',
    'noscript',
    'template',
    'link',
    'meta',
    'svg',
    'audio',
    'video',
    'canvas',
    'iframe',
    '.mw-editsection',
    '.mw-editsection-bracket',
    '#toc',
    '.toc',
    '.mw-toc',
    '.mw-empty-elt',
    '.mw-jump-link',
    '.noprint',
    '.printfooter',
    '.catlinks',
    '.navbox',
    '.vertical-navbox',
    '.navbox-inner',
    '.navbox-subgroup',
    '.navbox-styles',
    '.NavFrame',
    '.navigation-not-searchable',
    '[role="navigation"]',
    'sup.reference',
    '.reference',
    '.reflist',
    '.references',
    '.mw-references-wrap',
    '.refbegin',
    '.gallery',
    '.wikia-gallery',
    '.wikia-gallery-row',
    '.mw-gallery-traditional',
    '.mw-gallery-packed',
    '.thumb',
    'figure:not(.pi-item)',
    '.ambox',
    '.mbox',
    '.mbox-small',
    '.tmbox',
    '.ombox',
    '.cmbox',
    '.imbox',
    '.fmbox',
    '.sistersitebox',
    '.portal',
    '.hatnote',
    '.dablink',
    '.metadata',
    '.pi-image',
    '.pi-image-collection',
    '.pi-navigation',
].join(', ');

/**
 * Boilerplate section headings dropped along with their subsections (D7.A).
 * `Trivia` and `Quotes` are deliberately NOT in this list.
 */
export const BOILERPLATE_SECTION_HEADINGS = /^(?:references|see also|external links|gallery|navigation|notes|footnotes|citations|further reading)$/i;

/** Normalizes inline whitespace (collapses runs of spaces/tabs/nbsp to one space). */
function normInline(text) {
    return String(text ?? '')
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t\r\n]+/g, ' ')
        .trim();
}

/**
 * Extracts clean text from an inline/cell element, joining `<br>` and list items
 * with `"; "` so multi-value infobox/table cells stay readable on one line.
 *
 * @param {Element} el
 * @returns {string}
 */
function extractCellValue(el) {
    if (!el) return '';
    const clone = el.cloneNode(true);
    for (const img of clone.querySelectorAll('img')) {
        img.remove();
    }
    // Nested tables inside a cell: flatten rows cleanly instead of truncating
    for (const nested of clone.querySelectorAll('table')) {
        const flat = [...nested.querySelectorAll('tr')]
            .map(tr => [...tr.children].map(c => normInline(c.textContent)).filter(Boolean).join(': '))
            .filter(Boolean)
            .join('; ');
        nested.replaceWith(clone.ownerDocument.createTextNode(flat ? ` ${flat} ` : ''));
    }
    const items = [];
    const listItems = clone.querySelectorAll(':scope > ul > li, :scope > ol > li, :scope > .plainlist > ul > li, :scope > .hlist > ul > li');
    if (listItems.length > 0 && clone.children.length <= 2) {
        for (const li of listItems) {
            const v = normInline(li.textContent);
            if (v) items.push(v);
        }
        if (items.length > 0) {
            return items.join('; ');
        }
    }
    // Replace <br> and block boundaries with a newline sentinel, then join with '; '
    for (const br of clone.querySelectorAll('br')) {
        br.replaceWith(clone.ownerDocument.createTextNode('\n'));
    }
    for (const blk of clone.querySelectorAll('li, p, div')) {
        blk.appendChild(clone.ownerDocument.createTextNode('\n'));
    }
    return String(clone.textContent ?? '')
        .replace(/\u00a0/g, ' ')
        .split('\n')
        .map(line => line.replace(/[ \t]+/g, ' ').trim())
        .filter(Boolean)
        .join('; ');
}

/**
 * Converts a Fandom Portable Infobox (`aside.portable-infobox`) into `Label: Value` lines.
 *
 * @param {Element} aside
 * @returns {string}
 */
function convertPortableInfobox(aside) {
    const lines = [];
    for (const item of aside.querySelectorAll('.pi-header, .pi-data, .pi-smart-group-head, .pi-smart-group-body')) {
        if (item.classList.contains('pi-header')) {
            const hdr = normInline(item.textContent);
            if (hdr) lines.push(`### ${hdr}`);
            continue;
        }
        if (item.classList.contains('pi-data')) {
            const labelEl = item.querySelector('.pi-data-label');
            const valueEl = item.querySelector('.pi-data-value');
            const label = normInline(labelEl?.textContent);
            const value = extractCellValue(valueEl);
            if (label && value) {
                lines.push(`${label}: ${value}`);
            } else if (value) {
                lines.push(value);
            }
            continue;
        }
        // Horizontal smart groups: pair labels in head with values in body
        if (item.classList.contains('pi-smart-group-head')) {
            const body = item.nextElementSibling;
            if (body?.classList.contains('pi-smart-group-body')) {
                const labels = [...item.querySelectorAll('.pi-smart-data-label')].map(el => normInline(el.textContent));
                const values = [...body.querySelectorAll('.pi-smart-data-value')].map(el => extractCellValue(el));
                const count = Math.max(labels.length, values.length);
                for (let i = 0; i < count; i++) {
                    const l = labels[i];
                    const v = values[i];
                    if (l && v) lines.push(`${l}: ${v}`);
                    else if (v) lines.push(v);
                }
            }
        }
    }
    return lines.length > 0 ? `\n\n${lines.join('\n')}\n\n` : '';
}

/**
 * True if a `<table>` looks like a MediaWiki infobox.
 */
function isInfoboxTable(table) {
    const cls = (table.getAttribute('class') || '').toLowerCase();
    return /\binfobox\b/.test(cls) || /\binfobox_v2\b/.test(cls) || /\bportable-infobox\b/.test(cls);
}

/**
 * True if a `<table>` looks like a navigation box that lacked `.navbox`.
 */
function isNavboxTable(table) {
    const cls = (table.getAttribute('class') || '').toLowerCase();
    if (isInfoboxTable(table)) return false;
    return /\bnavbox\b|\bnav-box\b|\bnavtable\b|\bnav-table\b|\bnavigation\b/.test(cls);
}

/**
 * Converts a standard MediaWiki infobox table into `Label: Value` lines.
 *
 * @param {Element} table
 * @returns {string}
 */
function convertInfoboxTable(table) {
    const lines = [];
    const rows = getDirectTableRows(table);
    for (let idx = 0; idx < rows.length; idx++) {
        const tr = rows[idx];
        const cells = [...tr.children].filter(c => c.tagName === 'TH' || c.tagName === 'TD');
        if (cells.length === 0) continue;

        if (cells.length === 1) {
            // Single-cell header row (skip very first title row if it's just the box header,
            // keep section subheaders inside the infobox)
            if (idx > 0 && cells[0].tagName === 'TH') {
                const text = normInline(cells[0].textContent);
                if (text) lines.push(`### ${text}`);
            }
            continue;
        }

        // Standard Label (th) + Value (td) row
        const first = cells[0];
        const rest = cells.slice(1);
        const label = normInline(first.textContent);
        const value = rest.map(extractCellValue).filter(Boolean).join('; ');
        if (label && value) {
            lines.push(`${label}: ${value}`);
        } else if (value) {
            lines.push(value);
        }
    }
    return lines.length > 0 ? `\n\n${lines.join('\n')}\n\n` : '';
}

/** Returns only the direct `<tr>` rows belonging to `table` (not nested tables). */
function getDirectTableRows(table) {
    const rows = [];
    for (const child of table.children) {
        if (child.tagName === 'TR') {
            rows.push(child);
        } else if (child.tagName === 'THEAD' || child.tagName === 'TBODY' || child.tagName === 'TFOOT') {
            for (const tr of child.children) {
                if (tr.tagName === 'TR') rows.push(tr);
            }
        }
    }
    return rows;
}

/**
 * Converts a data `<table>` into readable lines with full `colspan`/`rowspan` expansion.
 *
 * @param {Element} table
 * @returns {string}
 */
function convertDataTable(table) {
    if (isNavboxTable(table)) {
        return '';
    }
    const rows = getDirectTableRows(table);
    if (rows.length === 0) return '';

    // Layout / presentation table (e.g. quote wrapper): unwrap inner content cleanly
    if (table.getAttribute('role') === 'presentation') {
        return `\n\n${rows.map(r => extractCellValue(r)).filter(Boolean).join('\n')}\n\n`;
    }

    const captionEl = [...table.children].find(c => c.tagName === 'CAPTION');
    const caption = normInline(captionEl?.textContent);

    // Build 2D grid honoring colspan & rowspan
    /** @type {Array<{isHeader: boolean, cells: string[]}>} */
    const grid = [];
    const spanState = []; // spanState[col] = { remaining, text }

    for (const tr of rows) {
        const cellEls = [...tr.children].filter(c => c.tagName === 'TH' || c.tagName === 'TD');
        if (cellEls.length === 0) continue;
        const allTh = cellEls.every(c => c.tagName === 'TH') || tr.parentElement?.tagName === 'THEAD';
        const rowCells = [];
        let col = 0;

        const consumeCarried = () => {
            while (spanState[col]?.remaining > 0) {
                rowCells[col] = spanState[col].text;
                spanState[col].remaining -= 1;
                col++;
            }
        };

        for (const cell of cellEls) {
            consumeCarried();
            const text = extractCellValue(cell);
            const colspan = Math.max(1, Math.min(20, Number.parseInt(cell.getAttribute('colspan') || '1', 10) || 1));
            const rowspan = Math.max(1, Math.min(50, Number.parseInt(cell.getAttribute('rowspan') || '1', 10) || 1));
            for (let c = 0; c < colspan; c++) {
                rowCells[col + c] = text;
                if (rowspan > 1) {
                    spanState[col + c] = { remaining: rowspan - 1, text };
                }
            }
            col += colspan;
        }
        consumeCarried();
        grid.push({ isHeader: allTh, cells: rowCells });
    }

    // Separate leading header row(s) from data rows
    let headers = [];
    let startIdx = 0;
    if (grid.length > 1 && grid[0].isHeader) {
        headers = grid[0].cells;
        startIdx = 1;
        // Skip additional stacked header sub-rows, merging labels when present
        while (startIdx < grid.length - 1 && grid[startIdx].isHeader) {
            const sub = grid[startIdx].cells;
            headers = headers.map((h, i) => (sub[i] && sub[i] !== h ? (h ? `${h} (${sub[i]})` : sub[i]) : h));
            startIdx++;
        }
    }

    const lines = [];
    for (let i = startIdx; i < grid.length; i++) {
        const cells = grid[i].cells;
        if (cells.every(c => !c)) continue;
        if (headers.length > 0 && headers.length === cells.length) {
            const parts = [];
            for (let c = 0; c < cells.length; c++) {
                if (!cells[c]) continue;
                parts.push(headers[c] ? `${headers[c]}: ${cells[c]}` : cells[c]);
            }
            if (parts.length > 0) lines.push(parts.join('; '));
        } else {
            const nonEmpty = cells.filter(Boolean);
            if (nonEmpty.length > 0) lines.push(nonEmpty.join(' | '));
        }
    }

    if (lines.length === 0 && !caption) return '';
    return `\n\n${caption ? `### ${caption}\n` : ''}${lines.join('\n')}\n\n`;
}

/**
 * Converts tabbed content containers (Fandom `.wds-tabber`, TabberNeue `.tabber`,
 * legacy `.tabbertab`) so every tab's title and body survive cleanly.
 *
 * @param {Element} container
 * @returns {string|null} Converted markdown, or null if not a recognized tabber
 */
function convertTabber(container) {
    // Pattern 1: Fandom WDS tabber (`.wds-tabber`)
    if (container.classList.contains('wds-tabber')) {
        const labels = [...container.querySelectorAll(':scope > .wds-tabs__wrapper .wds-tabs__tab-label, :scope > .wds-tabs .wds-tabs__tab-label')]
            .map(el => normInline(el.textContent));
        const panels = [...container.querySelectorAll(':scope > .wds-tab__content')];
        if (panels.length > 0) {
            const chunks = panels.map((panel, i) => {
                const title = labels[i];
                const body = walkChildren(panel, 0).trim();
                if (!body) return '';
                return title ? `### ${title}\n\n${body}` : body;
            }).filter(Boolean);
            return chunks.length > 0 ? `\n\n${chunks.join('\n\n')}\n\n` : '';
        }
    }

    // Pattern 2: TabberNeue (`.tabber` with `article.tabber__panel[data-mw-tabber-title]`)
    const neuePanels = [...container.querySelectorAll(':scope > .tabber__section > .tabber__panel, :scope > .tabber__panel')];
    if (neuePanels.length > 0) {
        const chunks = neuePanels.map(panel => {
            const title = normInline(panel.getAttribute('data-mw-tabber-title') || panel.getAttribute('data-title') || panel.getAttribute('title'));
            const body = walkChildren(panel, 0).trim();
            if (!body) return '';
            return title ? `### ${title}\n\n${body}` : body;
        }).filter(Boolean);
        return chunks.length > 0 ? `\n\n${chunks.join('\n\n')}\n\n` : '';
    }

    // Pattern 3: Classic MediaWiki/Fandom `.tabber` with `.tabbertab[title]`
    const classicPanels = [...container.querySelectorAll(':scope > .tabbertab')];
    if (classicPanels.length > 0) {
        const chunks = classicPanels.map(panel => {
            const title = normInline(panel.getAttribute('title'));
            const body = walkChildren(panel, 0).trim();
            if (!body) return '';
            return title ? `### ${title}\n\n${body}` : body;
        }).filter(Boolean);
        return chunks.length > 0 ? `\n\n${chunks.join('\n\n')}\n\n` : '';
    }

    return null;
}

/**
 * Recursively walks DOM nodes, converting elements to Markdown.
 *
 * @param {Node} node
 * @param {number} listDepth
 * @returns {string}
 */
function walkNode(node, listDepth = 0) {
    if (!node) return '';
    // Text node (3)
    if (node.nodeType === 3) {
        return String(node.nodeValue ?? '').replace(/\u00a0/g, ' ');
    }
    // Only process Element nodes (1)
    if (node.nodeType !== 1) return '';

    const el = /** @type {Element} */ (node);
    const tag = el.tagName;

    if (tag === 'IMG' || tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT') {
        return '';
    }
    if (tag === 'BR') {
        return '\n';
    }
    if (tag === 'HR') {
        return '\n\n---\n\n';
    }

    // Fandom Portable Infobox
    if (el.classList.contains('portable-infobox')) {
        return convertPortableInfobox(el);
    }

    // Tabbers (before generic div/section walking)
    if (el.classList.contains('wds-tabber') || el.classList.contains('tabber')) {
        const converted = convertTabber(el);
        if (converted !== null) return converted;
    }

    // Tables (infobox vs data vs navbox)
    if (tag === 'TABLE') {
        if (isInfoboxTable(el)) return convertInfoboxTable(el);
        return convertDataTable(el);
    }

    // Headings h1..h6 -> clamped to ##..###### so `# ` stays exclusive to page title
    if (/^H[1-6]$/.test(tag)) {
        const rawLevel = Number(tag[1]);
        const level = Math.max(2, Math.min(6, rawLevel));
        const text = normInline(walkChildren(el, listDepth));
        return text ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
    }

    // Lists
    if (tag === 'UL' || tag === 'OL') {
        const lines = [];
        let idx = 1;
        for (const child of el.children) {
            if (child.tagName !== 'LI') continue;
            const nestedParts = [];
            const inlineParts = [];
            for (const sub of child.childNodes) {
                if (sub.nodeType === 1 && (sub.tagName === 'UL' || sub.tagName === 'OL')) {
                    const nested = walkNode(sub, listDepth + 1).trim();
                    if (nested) nestedParts.push(nested);
                } else {
                    inlineParts.push(walkNode(sub, listDepth));
                }
            }
            const text = normInline(inlineParts.join(''));
            const indent = '  '.repeat(listDepth);
            const marker = tag === 'OL' ? `${idx++}. ` : '- ';
            if (text) {
                lines.push(`${indent}${marker}${text}`);
            }
            for (const nested of nestedParts) {
                lines.push(nested);
            }
        }
        return lines.length > 0 ? `\n${lines.join('\n')}\n` : '';
    }

    // Definition lists
    if (tag === 'DL') {
        const lines = [];
        for (const child of el.children) {
            const text = normInline(walkChildren(child, listDepth));
            if (!text) continue;
            if (child.tagName === 'DT') {
                lines.push(`${text}:`);
            } else if (child.tagName === 'DD') {
                lines.push(`- ${text}`);
            }
        }
        return lines.length > 0 ? `\n\n${lines.join('\n')}\n\n` : '';
    }

    // Blockquotes (keep character quotes!)
    if (tag === 'BLOCKQUOTE') {
        const inner = walkChildren(el, listDepth).trim();
        if (!inner) return '';
        const quoted = inner.split('\n').map(l => (l.trim() ? `> ${l.trim()}` : '>')).join('\n');
        return `\n\n${quoted}\n\n`;
    }

    // Preformatted code blocks
    if (tag === 'PRE') {
        const code = String(el.textContent ?? '').replace(/\u00a0/g, ' ').trim();
        return code ? `\n\n${code}\n\n` : '';
    }

    // Paragraphs & block wrappers
    if (tag === 'P') {
        const inner = walkChildren(el, listDepth)
            .split('\n')
            .map(l => l.replace(/[ \t]+/g, ' ').trim())
            .filter(Boolean)
            .join('\n');
        return inner ? `\n\n${inner}\n\n` : '';
    }

    if (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'ASIDE' || tag === 'HEADER' || tag === 'MAIN') {
        const inner = walkChildren(el, listDepth);
        return inner.trim() ? `\n${inner}\n` : '';
    }

    // Inline elements (a, b, i, strong, em, span, code, sub, sup, etc.)
    return walkChildren(el, listDepth);
}

function walkChildren(el, listDepth) {
    let out = '';
    for (const child of el.childNodes) {
        out += walkNode(child, listDepth);
    }
    return out;
}

/**
 * Strips boilerplate sections (and their deeper subsections) by heading name.
 *
 * @param {string} markdown
 * @returns {string}
 */
export function stripBoilerplateSections(markdown) {
    const lines = String(markdown ?? '').split('\n');
    const kept = [];
    let skipBelowLevel = 0;

    for (const line of lines) {
        const m = line.match(/^(#{2,6})\s+(.+?)\s*$/);
        if (m) {
            const level = m[1].length;
            const title = m[2].replace(/\*+/g, '').trim();
            if (skipBelowLevel && level <= skipBelowLevel) {
                skipBelowLevel = 0;
            }
            if (!skipBelowLevel && BOILERPLATE_SECTION_HEADINGS.test(title)) {
                skipBelowLevel = level;
                continue;
            }
        }
        if (!skipBelowLevel) {
            kept.push(line);
        }
    }

    return kept.join('\n');
}

/**
 * Converts MediaWiki/Fandom rendered HTML (from `action=parse&prop=text`)
 * into clean, structured Markdown.
 *
 * @param {string} html - Rendered HTML string
 * @param {object} [options]
 * @param {boolean} [options.stripBoilerplate=true] - Drop References/See also/External links/Gallery/Navigation/Notes
 * @param {typeof DOMParser} [options.DOMParserImpl] - Optional DOMParser override for non-browser test runners
 * @returns {string} Clean Markdown
 */
export function htmlToMarkdown(html, { stripBoilerplate = true, DOMParserImpl } = {}) {
    if (!html || typeof html !== 'string') {
        return '';
    }
    const ParserCtor = DOMParserImpl ?? globalThis.DOMParser;
    if (typeof ParserCtor !== 'function') {
        throw new Error('DOMParser is not available in this environment.');
    }

    const doc = new ParserCtor().parseFromString(html, 'text/html');
    const root = doc.querySelector('.mw-parser-output') || doc.body;
    if (!root) return '';

    // Remove all non-article DOM chrome in one pass
    for (const junk of root.querySelectorAll(REMOVE_SELECTORS)) {
        junk.remove();
    }

    // Remove MediaWiki 1.40+ heading wrapper's sibling edit links if any survived
    let md = walkChildren(root, 0);

    // Clean line whitespace without turning inline spaces into paragraph breaks
    md = md
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map(line => line.replace(/\u00a0/g, ' ').replace(/[ \t]+$/g, ''))
        .join('\n');

    if (stripBoilerplate) {
        md = stripBoilerplateSections(md);
    }

    return md
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
