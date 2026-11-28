/**
 * ============================================================================
 * EVENTBASE INJECTION
 * ============================================================================
 * Formats retrieved EventRecord objects into a prompt block for injection.
 * Supports:
 *   - `compact` (default): chronological order, lean prose-friendly lines,
 *     omitting empty `-` fields and search-only metadata (`keywords`,
 *     `should_persist`, `importance`, `event_type`) to cut ~45% prompt tokens.
 *   - `densetext`, `summaryonly`, `json`/`jsonarray`: preserved for Advanced users.
 * Optional soft token budget (`eventbase_max_tokens_inject`): fills highest-scoring
 * events up to budget first, then renders (chronologically for `compact`).
 * ============================================================================
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Extract the summary line from an event's stored embed text.
 * The text is built by buildEmbedText() and starts with "[event_type] summary"
 * on its first line. Strips the bracketed event_type prefix.
 * @param {string} text
 * @returns {string}
 */
function _summaryFromText(text) {
    if (!text) return '';
    const firstLine = String(text).split('\n')[0];
    const match = firstLine.match(/^\[[^\]]+\]\s*(.*)$/);
    return match ? match[1] : firstLine;
}

/**
 * Strip internal scoring/ingestion fields that should not be injected.
 * Returns only the canonical EventRecord fields.
 * @param {object} event
 * @returns {object}
 */
function _cleanEventForInjection(event) {
    return {
        event_type: event.event_type,
        importance: event.importance,
        message_order: event.source_window_end ?? null,
        summary: _summaryFromText(event.text),
        DateTime: event.DateTime || null,
        cause: event.cause || '',
        result: event.result || '',
        characters: event.characters || [],
        locations: event.locations || [],
        factions: event.factions || [],
        items: event.items || [],
        concepts: event.concepts || [],
        keywords: event.keywords || [],
        open_threads: event.open_threads || [],
        should_persist: event.should_persist === true,
    };
}

/** Approximate token estimator (~4 chars per token). */
function _estimateTokens(text) {
    return Math.ceil(String(text || '').length / 4);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function _stringifyList(value) {
    if (!Array.isArray(value) || value.length === 0) return '-';
    return value.map(v => String(v)).join(', ');
}

function _nonEmptyList(value) {
    if (!Array.isArray(value) || value.length === 0) return '';
    return value.map(v => String(v).trim()).filter(Boolean).join(', ');
}

// ---------------------------------------------------------------------------
// Compact chronological format (default)
// ---------------------------------------------------------------------------

function _formatOneCompact(rawEvent) {
    const event = _cleanEventForInjection(rawEvent);
    const metaParts = [];
    if (event.message_order !== null && event.message_order !== undefined) {
        metaParts.push(`Msg ${event.message_order}`);
    }
    if (event.DateTime) {
        metaParts.push(String(event.DateTime).trim());
    }
    const prefix = metaParts.length > 0 ? `[${metaParts.join(' | ')}] ` : '';
    const lines = [`${prefix}${event.summary || '-'}`];

    const cause = String(event.cause || '').replace(/\s+/g, ' ').trim();
    const result = String(event.result || '').replace(/\s+/g, ' ').trim();
    const cast = _nonEmptyList(event.characters);
    const where = _nonEmptyList(event.locations);
    const factions = _nonEmptyList(event.factions);
    const items = _nonEmptyList(event.items);
    const open = _nonEmptyList(event.open_threads);

    if (cause) lines.push(`Cause: ${cause}`);
    if (result) lines.push(`Result: ${result}`);
    if (cast) lines.push(`Cast: ${cast}`);
    if (where) lines.push(`Where: ${where}`);
    if (factions) lines.push(`Factions: ${factions}`);
    if (items) lines.push(`Items: ${items}`);
    if (open) lines.push(`Open: ${open}`);

    return lines.join('\n');
}

function _sortChronologically(events) {
    return [...events].sort((a, b) => {
        const aEnd = a?.source_window_end;
        const bEnd = b?.source_window_end;
        const aNum = typeof aEnd === 'number' && Number.isFinite(aEnd) ? aEnd : Number.POSITIVE_INFINITY;
        const bNum = typeof bEnd === 'number' && Number.isFinite(bEnd) ? bEnd : Number.POSITIVE_INFINITY;
        return aNum - bNum;
    });
}

function _formatAsCompact(events) {
    return _sortChronologically(events).map(_formatOneCompact).join('\n\n');
}

// ---------------------------------------------------------------------------
// JSON format
// ---------------------------------------------------------------------------

/**
 * Format events as a JSON array string (canonical format).
 * @param {object[]} events
 * @returns {string}
 */
function _formatAsJson(events) {
    return JSON.stringify(events.map(_cleanEventForInjection), null, 2);
}

// ---------------------------------------------------------------------------
// Dense text format
// ---------------------------------------------------------------------------

function _formatOneDenseText(rawEvent, idx) {
    const event = _cleanEventForInjection(rawEvent);
    return [
        `# Event ${idx + 1}`,
        `event_type: ${event.event_type || '-'}`,
        `importance: ${event.importance ?? '-'}`,
        `message_order: ${event.message_order ?? '-'}`,
        `summary: ${event.summary || '-'}`,
        `DateTime: ${event.DateTime || '-'}`,
        `cause: ${event.cause || '-'}`,
        `result: ${event.result || '-'}`,
        `characters: ${_stringifyList(event.characters)}`,
        `locations: ${_stringifyList(event.locations)}`,
        `factions: ${_stringifyList(event.factions)}`,
        `items: ${_stringifyList(event.items)}`,
        `concepts: ${_stringifyList(event.concepts)}`,
        `keywords: ${_stringifyList(event.keywords)}`,
        `open_threads: ${_stringifyList(event.open_threads)}`,
        `should_persist: ${event.should_persist ? 'true' : 'false'}`,
    ].join('\n');
}

/**
 * Format events as compact dense text blocks.
 * @param {object[]} events
 * @returns {string}
 */
function _formatAsDenseText(events) {
    return events.map(_formatOneDenseText).join('\n\n');
}

function _formatOneSummaryOnly(rawEvent, idx) {
    const event = _cleanEventForInjection(rawEvent);
    return [
        `# Event ${idx + 1}`,
        `message_order: ${event.message_order ?? '-'}`,
        `summary: ${event.summary || '-'}`,
        `DateTime: ${event.DateTime || '-'}`,
    ].join('\n');
}

/**
 * Format events as summary + DateTime only — minimal prompt footprint.
 * @param {object[]} events
 * @returns {string}
 */
function _formatAsSummaryOnly(events) {
    return events.map(_formatOneSummaryOnly).join('\n\n');
}

/**
 * Applies optional soft token budget in input (score) priority order,
 * always keeping at least the top-1 event so injection never goes completely empty.
 *
 * @param {object[]} events
 * @param {string} format
 * @param {number} maxTokens
 * @returns {object[]}
 */
function _trimToTokenBudget(events, format, maxTokens) {
    if (!maxTokens || maxTokens <= 0 || events.length <= 1) return events;
    const selected = [];
    let usedTokens = 0;
    for (let i = 0; i < events.length; i++) {
        const piece = format === 'compact'
            ? _formatOneCompact(events[i])
            : format === 'densetext'
                ? _formatOneDenseText(events[i], i)
                : format === 'summaryonly'
                    ? _formatOneSummaryOnly(events[i], i)
                    : JSON.stringify(_cleanEventForInjection(events[i]));
        const cost = _estimateTokens(piece) + (selected.length > 0 ? 1 : 0);
        if (selected.length > 0 && usedTokens + cost > maxTokens) {
            break;
        }
        selected.push(events[i]);
        usedTokens += cost;
    }
    return selected;
}

// ---------------------------------------------------------------------------
// Main formatter
// ---------------------------------------------------------------------------

/**
 * Format retrieved events into a prompt injection string.
 *
 * @param {object[]} events   - Re-ranked EventRecord objects (highest score first)
 * @param {object}   settings - VectFox settings
 * @returns {{ text: string, includedCount: number, requestedCount: number }}
 */
export function formatEventsForInjectionDetailed(events, _settings) {
    if (!events?.length) {
        return { text: '', includedCount: 0, requestedCount: 0 };
    }

    const format = String(_settings?.eventbase_injection_format || 'compact').toLowerCase();
    const maxTokens = Number(_settings?.eventbase_max_tokens_inject) || 0;
    const selected = maxTokens > 0 ? _trimToTokenBudget(events, format, maxTokens) : events;

    const text = format === 'compact'
        ? _formatAsCompact(selected)
        : format === 'densetext'
            ? _formatAsDenseText(selected)
            : format === 'summaryonly'
                ? _formatAsSummaryOnly(selected)
                : _formatAsJson(selected);

    return {
        text,
        includedCount: selected.length,
        requestedCount: events.length,
    };
}
