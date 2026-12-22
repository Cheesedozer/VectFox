/**
 * ============================================================================
 * CONTENT SOURCES
 * ============================================================================
 * Loads what the user picked (pasted text, file, web page, wiki, transcript,
 * lorebook, character) and cleans it into the shape the chunker expects.
 * ============================================================================
 */

import { getContentTypeDefaults } from './content-types.js';
import { cleanContentOrNull, cleanWikiNoise } from './text-cleaning.js';
import { prepareLorebookContent } from './lorebook-content-preparer.js';
import { getContext } from '../../../../extensions.js';
import { log } from './log.js';

/** Display name of a source; web pages only have a title. */
export function getSourceName(source, fallback) {
    return source.name || source.title || source.filename || source.id || fallback;
}

/** The loaded text, which may be empty. */
function _rawText(rawContent) {
    return typeof rawContent === 'string' ? rawContent : rawContent.content ?? '';
}

/**
 * Resolves and prepares content for preview or chunking
 * Exported for use by the preview functionality
 * @param {string} contentType - Content type ID
 * @param {object} source - Source data from getSourceData()
 * @param {object} settings - Type-specific settings
 * @returns {Promise<{text: string, ...}>} Prepared content with text property
 */
export async function resolveAndPrepareContent(contentType, source, settings) {
    const rawContent = await resolveSource(contentType, source);
    const prepared = await prepareContent(contentType, rawContent, settings);

    // Return as-is - text may be string or array depending on strategy
    return prepared;
}

/**
 * Resolves source data to actual content
 */
export async function resolveSource(contentType, source) {
    switch (source.type) {
        case 'paste':
            return { content: source.content, name: source.name };

        case 'file':
            // File uploads may already be parsed by the UI
            // For lorebooks: source.entries contains parsed entries
            // For characters: source.character contains parsed character data
            // For chats: source.messages contains parsed messages
            if (contentType === 'lorebook' && source.entries) {
                return {
                    content: source.entries,
                    name: source.name || source.filename,
                    entries: source.entries,
                };
            }
            if (contentType === 'character' && source.character) {
                return {
                    content: source.character,
                    name: source.name || source.character.name || source.filename,
                    character: source.character,
                };
            }
            if (contentType === 'chat' && source.messages) {
                return {
                    content: source.messages,
                    name: source.name || source.characterName || source.filename,
                    messages: source.messages,
                    metadata: source.metadata,
                };
            }
            // Generic file (plain text)
            return { content: source.content, name: source.filename || source.name };

        case 'url':
            return { content: source.content, name: source.title || source.url, url: source.url };

        case 'wiki':
            // Wiki content already scraped by UI
            return {
                content: source.content,
                name: source.name || 'Wiki',
                wikiType: source.wikiType,
                pages: source.pages,
                pageCount: source.pageCount,
            };

        case 'youtube':
            // YouTube transcript already fetched by UI
            return {
                content: source.content,
                name: source.name || `YouTube-${source.videoId}`,
                videoId: source.videoId,
                url: source.url,
            };

        case 'select':
            return await loadSelectedSource(contentType, source.id);

        case 'current':
            // For chat type - content is passed directly
            return { content: source.content, name: source.name, messages: source.content };

        default:
            if (source.content) {
                return { content: source.content, name: source.name || 'Unknown' };
            }
            throw new Error(`Unknown source type: ${source.type}`);
    }
}

/**
 * Loads content from a selected source (lorebook, character, etc.)
 */
async function loadSelectedSource(contentType, sourceId) {
    const context = getContext();

    switch (contentType) {
        case 'lorebook':
            return await loadLorebookContent(sourceId, context);

        case 'character':
            return await loadCharacterContent(sourceId, context);

        default:
            throw new Error(`Cannot load selected source for type: ${contentType}`);
    }
}

/**
 * Loads lorebook/world info content by name
 */
async function loadLorebookContent(lorebookName, context) {
    try {
        // Import ST's world-info module to load the lorebook
        const worldInfoModule = await import('../../../../world-info.js');
        const loadWorldInfo = worldInfoModule.loadWorldInfo;

        if (!loadWorldInfo) {
            throw new Error('World Info loader not available');
        }

        // Load the lorebook data
        const data = await loadWorldInfo(lorebookName);

        if (!data || !data.entries) {
            throw new Error(`Lorebook "${lorebookName}" has no entries`);
        }

        const entries = Object.values(data.entries);
        const nonEmptyCount = entries.filter(e => e && typeof e.content === 'string' && e.content.trim().length > 0).length;

        log.lifecycle(`VectFox: Loaded lorebook "${lorebookName}" with ${entries.length} entries (${nonEmptyCount} non-empty)`);

        return {
            content: entries,
            name: lorebookName,
            entries: entries,
        };

    } catch (e) {
        log.error('VectFox: Failed to load lorebook:', e);
        throw new Error(`Failed to load lorebook "${lorebookName}": ${e.message}`);
    }
}

/**
 * Loads character card content
 */
async function loadCharacterContent(characterId, context) {
    const characters = context?.characters || [];
    const character = characters.find(c => c.avatar === characterId);

    if (!character) {
        throw new Error(`Character not found: ${characterId}`);
    }

    return {
        content: character,
        name: character.name,
        character: character,
    };
}

/**
 * Prepares content for chunking based on content type
 */
export async function prepareContent(contentType, rawContent, settings) {
    switch (contentType) {
        case 'lorebook':
            return prepareLorebookContent(rawContent, settings);

        case 'character':
            return prepareCharacterContent(rawContent, settings);

        // 'chat' case removed 2026-05-24 — chat history is exclusively
        // processed by EventBase (LLM event extraction), not chunked.
        // The production gates in ui/content-vectorizer.js intercept chat
        // before any code path can reach this dispatcher with that type.
        // The defensive tripwire in generateCollectionId() below still
        // throws if someone bypasses both gates manually.

        case 'url':
            return prepareUrlContent(rawContent, settings);

        case 'document':
            return prepareDocumentContent(rawContent, settings);

        case 'wiki':
            return prepareWikiContent(rawContent, settings);

        case 'youtube':
            return prepareYouTubeContent(rawContent, settings);

        default:
            return rawContent.content || rawContent;
    }
}

// prepareLorebookContent imported from ./lorebook-content-preparer.js

/**
 * Prepares character content
 */
function prepareCharacterContent(rawContent, settings) {
    const character = rawContent.character || rawContent.content;
    const selectedFields = settings.fields || getContentTypeDefaults('character').fields;

    const FIELD_MAP = {
        description: { key: 'description', label: 'Description' },
        personality: { key: 'personality', label: 'Personality' },
        scenario: { key: 'scenario', label: 'Scenario' },
        first_mes: { key: 'first_mes', label: 'First Message' },
        mes_example: { key: 'mes_example', label: 'Example Messages' },
        system_prompt: { key: 'system_prompt', label: 'System Prompt' },
        post_history_instructions: { key: 'post_history_instructions', label: 'Post-History Instructions' },
        creator_notes: { key: 'creator_notes', label: 'Creator Notes' },
    };

    // For per_field strategy
    // Use cleanContentOrNull so a field whose entire content gets stripped
    // by user regex is dropped from `fields` rather than appearing under
    // its label with an empty value. Same bug class as the lorebook
    // empty-after-clean leak.
    if (settings.strategy === 'per_field') {
        const fields = {};
        for (const [fieldId, enabled] of Object.entries(selectedFields)) {
            if (enabled && FIELD_MAP[fieldId] && character[FIELD_MAP[fieldId].key]) {
                const cleaned = cleanContentOrNull(character[FIELD_MAP[fieldId].key]);
                if (cleaned !== null) {
                    fields[FIELD_MAP[fieldId].label] = cleaned;
                }
            }
        }
        return { text: fields, type: 'fields', character: character };
    }

    // Otherwise, concatenate selected fields
    // cleanContentOrNull also covers the combined case — without it a
    // fully-stripped field still produces `## Label\n` as its rendered
    // section, surviving the `.filter(Boolean)` below.
    const combined = Object.entries(selectedFields)
        .filter(([, enabled]) => enabled)
        .map(([fieldId]) => {
            const field = FIELD_MAP[fieldId];
            if (!field || !character[field.key]) return null;
            const cleaned = cleanContentOrNull(character[field.key]);
            return cleaned !== null ? `## ${field.label}\n${cleaned}` : null;
        })
        .filter(Boolean)
        .join('\n\n');

    return { text: combined, type: 'combined', character: character };
}

// prepareChatContent removed 2026-05-24 — chat history is exclusively
// processed by EventBase (see eventbase-workflow.js::runEventBaseIngestion).
// All previous chunking strategies (per_message / conversation_turns /
// message_batch / adaptive) are unreachable from production code paths.
// The dispatcher case above is gone; the defensive tripwire in
// generateCollectionId() further down still throws if anyone bypasses
// both gates by modifying source manually.

/**
 * Prepares URL/webpage content
 */
function prepareUrlContent(rawContent, settings) {
    let text = _rawText(rawContent);

    // Basic text cleaning for web content
    if (typeof text === 'string') {
        // Apply user's cleaning patterns first; bail with empty text if
        // nothing survives (caller can short-circuit instead of inserting
        // a 0-byte chunk). See cleanContentOrNull docstring.
        const cleaned = cleanContentOrNull(text);
        if (cleaned === null) {
            return { text: '', type: 'url', name: rawContent.name, url: rawContent.url };
        }
        text = cleaned;
        // Remove excessive whitespace
        text = text.replace(/\n{3,}/g, '\n\n');
        // Remove common web artifacts
        text = text.replace(/\[edit\]/gi, '');
        text = text.replace(/\[\d+\]/g, ''); // Remove reference numbers like [1], [2]
        // Trim
        text = text.trim();
    }

    return { text, type: 'url', name: rawContent.name, url: rawContent.url };
}

/**
 * Prepares document content
 */
function prepareDocumentContent(rawContent, settings) {
    let text = _rawText(rawContent);

    // Basic text cleaning
    if (typeof text === 'string') {
        // Apply user's cleaning patterns first; bail with empty text if
        // nothing survives. See cleanContentOrNull docstring.
        const cleaned = cleanContentOrNull(text);
        if (cleaned === null) {
            return { text: '', type: 'document', name: rawContent.name };
        }
        text = cleaned;
        // Remove excessive whitespace
        text = text.replace(/\n{3,}/g, '\n\n');
        // Trim
        text = text.trim();
    }

    return { text, type: 'document', name: rawContent.name };
}

/**
 * Prepares wiki content
 */
export function prepareWikiContent(rawContent, settings) {
    let text = _rawText(rawContent);

    // Wiki content is already formatted with headers from scraper
    if (typeof text === 'string') {
        // Strip known wiki/booru site-chrome first — unconditional, not
        // gated by the user's cleaning preset (see cleanWikiNoise docstring)
        // — then apply the user's own cleaning patterns; bail with empty
        // text if nothing survives. See cleanContentOrNull docstring.
        const cleaned = cleanContentOrNull(cleanWikiNoise(text));
        if (cleaned === null) {
            text = '';
        } else {
            text = cleaned;
            // Remove excessive whitespace
            text = text.replace(/\n{3,}/g, '\n\n');
            // Trim
            text = text.trim();
        }
    }

    // For per_page strategy, split back into individual pages
    // Per-page: clean ONLY the page content (not the `# Title` header).
    // Two behaviors in one update:
    //   1. Drop pages whose content goes empty after cleaning — same
    //      bug class as the lorebook empty-header leak.
    //   2. Title is preserved verbatim — it's metadata, not content
    //      the user's regex should touch. Previously the title was
    //      inside the cleanText call alongside the content.
    if (settings.strategy === 'per_page' && rawContent.pages) {
        return {
            text: rawContent.pages
                .map(p => {
                    const cleaned = cleanContentOrNull(cleanWikiNoise(p.content));
                    if (cleaned === null) return null;
                    return {
                        text: `# ${p.title}\n\n${cleaned}`,
                        metadata: {
                            pageTitle: p.title,
                        },
                    };
                })
                .filter(Boolean),
            type: 'pages',
            pages: rawContent.pages,
            name: rawContent.name,
        };
    }

    return {
        text,
        type: 'wiki',
        name: rawContent.name,
        wikiType: rawContent.wikiType,
        pageCount: rawContent.pageCount,
    };
}

/**
 * Prepares YouTube transcript content
 */
function prepareYouTubeContent(rawContent, settings) {
    let text = _rawText(rawContent);

    // Clean up transcript text
    if (typeof text === 'string') {
        // Apply user's cleaning patterns first; bail with empty text if
        // nothing survives. See cleanContentOrNull docstring.
        const cleaned = cleanContentOrNull(text);
        if (cleaned === null) {
            text = '';
        } else {
            text = cleaned;
            // Remove excessive whitespace
            text = text.replace(/\n{3,}/g, '\n\n');
            // Trim
            text = text.trim();
        }
    }

    return {
        text,
        type: 'youtube',
        name: rawContent.name,
        videoId: rawContent.videoId,
        url: rawContent.url,
    };
}
