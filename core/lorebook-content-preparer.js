/**
 * Pure lorebook content preparation — no ST dependencies.
 * Extracted from content-vectorization.js so it can be unit-tested
 * without mocking SillyTavern globals.
 */

import { cleanContentOrNull } from './text-cleaning.js';

/**
 * Strip a redundant leading title line from a lorebook entry's body when it
 * matches the entry's resolved title (`comment || name || key[0]`), so the
 * title lives cleanly in `metadata.name` / `metadata.entryName` instead of
 * repeating at the top of the Entry text box.
 *
 * Matches standalone first lines such as:
 *   `# Title\n...`, `## Title\n\n...`, `**Title**\n...`, `[Title]\n...`,
 *   `Title:\n...`, or `Title\n...` (case-insensitive).
 *
 * Safety guards:
 * - Never strips when the remaining body would be empty (single-line entries).
 * - Never strips a heading that does not match `title` (e.g. `# Overview`).
 * - Never strips inline prose on the first line (e.g. `Title: A fearsome ruler.`).
 *
 * @param {string} content
 * @param {string} title
 * @returns {string}
 */
export function stripLeadingEntryTitle(content, title) {
    if (!content || typeof content !== 'string') return content || '';
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) return content;

    const nlIdx = content.search(/\r?\n/);
    if (nlIdx === -1) return content;

    const firstLineRaw = content.slice(0, nlIdx).trim();
    const rest = content.slice(nlIdx).replace(/^(?:\r?\n)+/, '').trim();
    if (!rest) return content;

    const normalizedLine = firstLineRaw
        .replace(/^#{1,6}\s+/, '')
        .replace(/^\*{1,2}(.+?)\*{1,2}$/, '$1')
        .replace(/^_{1,2}(.+?)_{1,2}$/, '$1')
        .replace(/^\[(.+?)\]$/, '$1')
        .replace(/:\s*$/, '')
        .trim()
        .toLowerCase();
    const normalizedTitle = cleanTitle
        .replace(/^#{1,6}\s+/, '')
        .replace(/:\s*$/, '')
        .trim()
        .toLowerCase();

    if (normalizedLine && normalizedLine === normalizedTitle) {
        return rest;
    }
    return content;
}

/**
 * Prepare lorebook entries for chunking.
 *
 * per_entry  — each entry becomes its own chunk string containing clean body
 *              text only (no `# <title>` prefix, and any redundant leading
 *              title line matching the entry title is stripped). The title
 *              is stored in chunk `metadata.name` / `metadata.entryName`.
 * combined   — all entries concatenated with `\n\n---\n\n` separators, with
 *              a `# <title>` header per entry to delimit sections.
 *
 * @param {{ entries?: object[], content?: object[]|object }} rawContent
 * @param {{ strategy?: string }} settings
 * @returns {{ text: string|string[], type: string, entries?: object[], entryCount?: number }}
 */
export function prepareLorebookContent(rawContent, settings) {
    let entries = rawContent.entries || rawContent.content;

    if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
        entries = Object.values(entries);
    }

    if (!entries || !Array.isArray(entries) || entries.length === 0) {
        return { text: '', type: 'empty' };
    }

    const totalEntries = entries.length;

    // Two-pass filter — pre-clean drops entries that never had content
    // to begin with (no point running cleanText on null/undefined),
    // post-clean drops entries whose content was entirely stripped by
    // user regex. The post-clean drop is load-bearing: without it the
    // entry's `comment` header + auto-appended `[KEYWORDS: ...]` survives
    // as a "valid-looking" chunk with no real payload. See cleanContentOrNull
    // docstring for the 2026-05-24 regression that motivated this.
    const withRawContent = entries.filter(e => e && typeof e.content === 'string' && e.content.trim().length > 0);
    const skippedEmpty = totalEntries - withRawContent.length;

    const validEntries = withRawContent
        .map(e => ({ ...e, content: cleanContentOrNull(e.content) }))
        .filter(e => e.content !== null);
    const skippedCleaned = withRawContent.length - validEntries.length;

    const getHeader = (e) => e.comment || e.name || e.key?.[0] || '';

    if (settings.strategy === 'per_entry') {
        return {
            text: validEntries.map(e => stripLeadingEntryTitle(e.content, getHeader(e))),
            type: 'per_entry',
            entries: validEntries,
            entryCount: validEntries.length,
            totalEntries,
            skippedEmpty,
            skippedCleaned,
        };
    }

    const combined = validEntries.map(e => {
        const header = getHeader(e);
        const body = stripLeadingEntryTitle(e.content, header);
        return header ? `# ${header}\n${body}` : body;
    }).join('\n\n---\n\n');

    return {
        text: combined,
        type: 'combined',
        entries: validEntries,
        entryCount: validEntries.length,
        totalEntries,
        skippedEmpty,
        skippedCleaned,
    };
}
