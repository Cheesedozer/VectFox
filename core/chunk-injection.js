/**
 * ============================================================================
 * CHUNK INJECTION
 * ============================================================================
 * Writes the selected ChunkBase chunks into the prompt, at the position set on
 * the chunk, its collection or globally.
 * ============================================================================
 */

import { setExtensionPrompt, substituteParams, extension_prompts } from '../../../../../script.js';
import { getChunkMetadata, getCollectionMeta } from './collection-metadata.js';
import { recordChunkFate } from './search-debug-data.js';
import { EXTENSION_PROMPT_TAG } from './constants.js';
import { log } from './log.js';

const POSITION_TAG_PREFIX = `${EXTENSION_PROMPT_TAG}_pos`;

// Position tags written since the last clear. The host's list is checked too,
// in case it is not the one this module wrote to.
const writtenPositionTags = new Set();

/** Remove what the previous turn injected, EventBase events included. */
export function clearInjectedPrompts(settings) {
    setExtensionPrompt(EXTENSION_PROMPT_TAG, '', settings.position, settings.depth, false);
    setExtensionPrompt(`${EXTENSION_PROMPT_TAG}_eventbase`, '', settings.position, settings.depth, false);
    const known = Object.keys(extension_prompts || {}).filter(key => key.startsWith(POSITION_TAG_PREFIX));
    for (const tag of new Set([...writtenPositionTags, ...known])) {
        setExtensionPrompt(tag, '', 0, 0, false);
    }
    writtenPositionTags.clear();
}

/**
 * Builds the nested prompt structure with context and XML tags at each level.
 * Groups chunks by collection and applies wrapping in this order:
 * 1. Global wrapper (outermost)
 * 2. Collection wrapper (groups chunks from same collection)
 * 3. Chunk wrapper (innermost, per-chunk)
 *
 * @param {object[]} chunks Chunks to inject
 * @param {object} settings VECTFOX settings
 * @returns {string} Formatted injection text
 */
export function buildNestedInjectionText(chunks, settings) {
    // Group chunks by collection
    const byCollection = new Map();
    for (const chunk of chunks) {
        const collId = chunk.collectionId || 'unknown';
        if (!byCollection.has(collId)) {
            byCollection.set(collId, []);
        }
        byCollection.get(collId).push(chunk);
    }

    // Build collection blocks
    const collectionBlocks = [];

    for (const [collectionId, collChunks] of byCollection) {
        // Get collection metadata for context/xmlTag
        const collMeta = getCollectionMeta(collectionId) || {};
        const collContext = collMeta.context ? substituteParams(collMeta.context) : '';
        const collXmlTag = collMeta.xmlTag || '';

        // Build chunk texts with per-chunk wrapping
        const chunkTexts = collChunks.map(chunk => {
            const chunkMeta = getChunkMetadata(chunk.hash) || {};
            const dbMeta = chunk.metadata || {};
            // Backend payload is source of truth; ext_settings is the legacy fallback.
            const rawContext = dbMeta.context || chunkMeta.context;
            const chunkContext = rawContext ? substituteParams(rawContext) : '';
            const chunkXmlTag = dbMeta.xmlTag || chunkMeta.xmlTag || '';
            const text = chunk.text || '(text not available)';

            // Build chunk with optional wrapping
            let chunkBlock = '';

            if (chunkContext) {
                chunkBlock += chunkContext + '\n';
            }

            if (chunkXmlTag) {
                chunkBlock += `<${chunkXmlTag}>\n${text}\n</${chunkXmlTag}>`;
            } else {
                chunkBlock += text;
            }

            return chunkBlock;
        });

        // Join chunks within this collection
        let collectionBlock = chunkTexts.join('\n\n');

        // Apply collection-level wrapping
        if (collContext) {
            collectionBlock = collContext + '\n\n' + collectionBlock;
        }

        if (collXmlTag) {
            collectionBlock = `<${collXmlTag}>\n${collectionBlock}\n</${collXmlTag}>`;
        }

        collectionBlocks.push(collectionBlock);
    }

    // Join all collection blocks
    let fullText = collectionBlocks.join('\n\n');

    // Apply global-level wrapping
    const globalContext = settings.rag_context ? substituteParams(settings.rag_context) : '';
    const globalXmlTag = settings.rag_xml_tag || '';

    if (globalContext) {
        fullText = globalContext + '\n\n' + fullText;
    }

    if (globalXmlTag) {
        fullText = `<${globalXmlTag}>\n${fullText}\n</${globalXmlTag}>`;
    }

    return fullText;
}

/**
 * Resolves the effective injection position for a chunk using cascade:
 * chunk → collection → global
 * @param {object} chunk Chunk with collectionId
 * @param {object} settings VECTFOX settings
 * @returns {{position: number, depth: number}} Resolved position and depth
 */
function resolveChunkInjectionPosition(chunk, settings) {
    const chunkMeta = getChunkMetadata(chunk.hash) || {};
    const dbMeta = chunk.metadata || {};
    const collMeta = getCollectionMeta(chunk.collectionId) || {};

    // Cascade: chunk (backend payload → ext_settings fallback) → collection → global
    const position = dbMeta.position ?? chunkMeta.position ?? collMeta.position ?? settings.position ?? 0;
    const depth = dbMeta.depth ?? chunkMeta.depth ?? collMeta.depth ?? settings.depth ?? 2;

    return { position, depth };
}

/**
 * Write one group of chunks into the prompt slot `tag`.
 * @returns {{verified: boolean, text: string}} verified: the host holds the text now
 */
function _writePrompt(tag, { position, depth, chunks }, settings) {
    const text = buildNestedInjectionText(chunks, settings);
    setExtensionPrompt(tag, text, position, depth, false);

    const written = extension_prompts[tag];
    const verified = Boolean(written && written.value === text);
    if (!verified) {
        log.warn(`VectFox: ⚠️ Injection verification failed for ${tag}`, {
            expected: text.substring(0, 100) + '...',
            actual: written?.value?.substring(0, 100) + '...',
        });
    }
    if (log.domainEnabled('injection')) {
        log.domain('injection', `[VECTFOX Injection Control] ${tag}: position=${position}, depth=${depth}, chunks=${chunks.length}, textLength=${text.length}, ${verified ? '✓ verified' : '✗ NOT VERIFIED'}`);
        log.domain('injection', `[VECTFOX Injection Control] Text preview: "${text.substring(0, 200)}${text.length > 200 ? '...' : ''}"`);
    }
    return { verified, text };
}

function _logQueuedChunks(chunks) {
    if (!log.domainEnabled('injection')) return;
    const isEmpty = chunk => !chunk.text || chunk.text === '(text not found)' || chunk.text === '(text not available)';
    log.domain('injection', `[VECTFOX Injection Control] Preparing to inject ${chunks.length} chunks`);
    chunks.forEach((chunk, i) => {
        log.domain('injection', `  [${i + 1}/${chunks.length}] ${isEmpty(chunk) ? '⚠️ EMPTY/INVALID TEXT ' : ''}Hash: ${chunk.hash}, Score: ${chunk.score?.toFixed(4)}, Collection: ${chunk.collectionId}, ${chunk.text?.length || 0} chars: "${chunk.text?.substring(0, 120)}"`);
    });
    const emptyCount = chunks.filter(isEmpty).length;
    if (emptyCount > 0) {
        log.warn(`[VECTFOX Injection Control] ⚠️ WARNING: ${emptyCount}/${chunks.length} chunks have empty or placeholder text!`);
    }
}

/**
 * Write the chunks into the prompt, one slot per position and depth.
 *
 * @param {object[]} chunksToInject At least one chunk
 * @param {object} settings VECTFOX settings
 * @param {object} debugData Debug tracking object
 * @returns {{verified: boolean, text: string}} Injection result
 */
export function injectChunksIntoPrompt(chunksToInject, settings, debugData) {
    _logQueuedChunks(chunksToInject);

    const groups = new Map(); // "position:depth" → group
    for (const chunk of chunksToInject) {
        const { position, depth } = resolveChunkInjectionPosition(chunk, settings);
        const key = `${position}:${depth}`;
        if (!groups.has(key)) groups.set(key, { position, depth, chunks: [] });
        groups.get(key).chunks.push(chunk);
    }

    const single = groups.size === 1;
    if (!single) setExtensionPrompt(EXTENSION_PROMPT_TAG, '', settings.position, settings.depth, false);

    const written = [...groups.values()].map((group, i) => {
        const tag = single ? EXTENSION_PROMPT_TAG : `${POSITION_TAG_PREFIX}${i}`;
        if (!single) writtenPositionTags.add(tag);
        const result = _writePrompt(tag, group, settings);
        for (const chunk of group.chunks) {
            recordChunkFate(debugData, chunk.hash, 'final', 'injected', null, {
                score: chunk.score,
                collectionId: chunk.collectionId,
                ...(single ? {} : { position: group.position, depth: group.depth }),
            });
        }
        return result;
    });

    return {
        verified: written.every(result => result.verified),
        text: written.map(result => result.text).join('\n\n---\n\n'), // Combined for debug output
    };
}
