/**
 * ============================================================================
 * CONTENT CHUNKS
 * ============================================================================
 * Turns prepared content (content-sources.js) into chunks ready to insert:
 * split, add glossary lines, add keywords and metadata, hash.
 * ============================================================================
 */

import { chunkText } from './chunking.js';
import {
    extractLorebookKeywords,
    extractTextKeywords,
    extractBM25Keywords,
    buildCorpusDocumentFrequencies,
    extractCorpusKeywords,
    dedupeKeywordsByStem,
} from './keyword-boost.js';
import { stripLeadingEntryTitle } from './lorebook-content-preparer.js';
import { extractGlossary, injectGlossary } from './glossary-extractor.js';
import { getSourceName } from './content-sources.js';
import { getReformatCache } from './reformat-store.js';
import { getStringHash } from '../../../../utils.js';
import { log } from './log.js';

const REFORMAT_SUPPORTED_TYPES = ['document', 'url', 'wiki', 'youtube'];

/** The text Auto-Reformat hashed when the user accepted its result. */
function _reformatSourceText(prepared) {
    if (typeof prepared.text === 'string') return prepared.text;
    if (Array.isArray(prepared.text)) {
        return prepared.text.map(t => (typeof t === 'string' ? t : t.text || '')).join('\n\n---\n\n');
    }
    return String(prepared.text ?? prepared ?? '');
}

/**
 * The chunks of an accepted Auto-Reformat run, or null when there is none for
 * exactly this content.
 */
function _acceptedReformatChunks(contentType, prepared, settings, sourceName) {
    const { accepted, sourceHash } = settings.reformat || {};
    if (!REFORMAT_SUPPORTED_TYPES.includes(contentType) || !accepted || !sourceHash) return null;

    if (getStringHash(_reformatSourceText(prepared)) !== sourceHash) {
        log.warn('VectFox: Auto-Reformat was accepted for different content than what\'s loaded now (hash mismatch) — falling back to mechanical chunking. Re-run Auto-Reformat if you want it applied to the current content.');
        return null;
    }
    const chunks = getReformatCache(sourceHash)?.chunks;
    if (!chunks?.length) {
        log.warn(`VectFox: Auto-Reformat marked accepted but no frozen cache found for hash ${sourceHash} — falling back to mechanical chunking`);
        return null;
    }
    log.lifecycle(`VectFox: Using frozen Auto-Reformat chunks for "${sourceName}" (${chunks.length} chunks) — LLM not re-invoked`);
    return chunks;
}

/**
 * Chunk each lorebook entry on its own, so chunks never span two entries and
 * each keeps the entryIndex that leads to its name, UID and trigger keys.
 */
async function _chunkLorebookEntries(entries, options) {
    const chunks = [];
    for (const [entryIndex, entry] of entries.entries()) {
        const header = entry.comment || entry.name || entry.key?.[0] || '';
        const parts = await chunkText(stripLeadingEntryTitle(entry.content, header), options);
        parts.forEach((part, partIndex) => chunks.push({
            text: part.text,
            metadata: {
                ...(part.metadata || {}),
                entryIndex,
                ...(parts.length > 1 ? { subChunkIndex: partIndex, subChunkTotal: parts.length } : {}),
            },
        }));
    }
    chunks.forEach((chunk, chunkIndex) => Object.assign(chunk.metadata, { chunkIndex, totalChunks: chunks.length }));
    return chunks;
}

/**
 * Split prepared content into chunks, or use the accepted Auto-Reformat result.
 * @param {object} type - Entry of CONTENT_TYPES for contentType
 * @returns {Promise<{chunks: Array, fromReformat: boolean}>}
 */
export async function chunkContent(contentType, type, prepared, settings, sourceName) {
    const reformatted = _acceptedReformatChunks(contentType, prepared, settings, sourceName);
    if (reformatted) return { chunks: reformatted, fromReformat: true };

    const options = {
        strategy: settings.strategy || type.defaultStrategy,
        chunkSize: settings.chunkSize || type.defaults.chunkSize,
        batchSize: settings.batchSize || 4,
    };
    const perEntry = contentType === 'lorebook' && prepared.type === 'combined'
        && Array.isArray(prepared.entries) && prepared.entries.length > 0;
    const chunks = perEntry
        ? await _chunkLorebookEntries(prepared.entries, options)
        : await chunkText(prepared.text ?? prepared, options);
    return { chunks, fromReformat: false };
}

/** Documents only: spell out acronyms in chunks that use them without the definition. */
export function addGlossary(chunks, contentType, prepared, settings) {
    if (contentType !== 'document' || settings.document_glossary_injection === false) return chunks;
    const glossary = extractGlossary(prepared.text || '');
    if (glossary.length === 0) return chunks;
    log.verbose(`VectFox: Glossary injection found ${glossary.length} acronym(s): ${glossary.map(g => g.acronym).join(', ')}`);
    return injectGlossary(chunks, glossary);
}

/**
 * Add a hash to every chunk: that of its text, so Continue recognises it.
 * A repeated text gets a different one, or the backend would keep only one of
 * two entries that read the same.
 */
export function hashChunks(chunks) {
    const seen = new Set();
    return chunks.map((chunk, index) => {
        let hash = getStringHash(chunk.text);
        const uid = chunk.metadata?.entryUid ?? index;
        for (let attempt = 0; seen.has(hash); attempt++) {
            hash = getStringHash(`${chunk.text}\0uid:${uid}:${index}:${attempt}`);
        }
        seen.add(hash);
        return { ...chunk, hash };
    });
}

/**
 * Enriches chunks with metadata and keywords
 * @param {Array} chunks - Array of chunk strings or objects
 * @param {string} contentType - Type of content
 * @param {object} source - Source info
 * @param {object} settings - Vectorization settings including keyword options
 * @param {object} preparedContent - Prepared content data
 * @param {object} VectFoxSettings - Full VectFox extension settings (includes custom_stopwords)
 */
export function enrichChunks(chunks, contentType, source, settings, preparedContent, VectFoxSettings) {
    // Get keyword extraction settings
    const keywordLevel = settings.keywordLevel || 'balanced';
    const keywordBaseWeight = settings.keywordBaseWeight || 1.5;

    // Precompute book-wide document frequencies once across all lorebook entries
    // so setting-wide boilerplate words are down-weighted and entry-specific terms
    // + multi-word proper-noun/heading phrases rise to the top.
    const lorebookCorpusStats = (
        contentType === 'lorebook'
        && keywordLevel !== 'off'
        && Array.isArray(preparedContent?.entries)
        && preparedContent.entries.length > 0
    )
        ? buildCorpusDocumentFrequencies(preparedContent.entries, VectFoxSettings)
        : null;

    return chunks.map((chunk, index) => {
        const chunkText = typeof chunk === 'string' ? chunk : chunk.text;
        let keywords = []; // Will hold {text, weight} objects
        let entryName = null;
        let entryUid = null;
        let entryDisabled = undefined;

        // For lorebooks, resolve the source entry via chunk.metadata.entryIndex
        // (survives >6k-char oversize splits and paragraph/adaptive per-entry chunking)
        // before falling back to raw chunk index.
        const lorebookEntryIdx = chunk.metadata?.entryIndex ?? index;
        if (contentType === 'lorebook' && preparedContent.entries?.[lorebookEntryIdx]) {
            const entry = preparedContent.entries[lorebookEntryIdx];
            entryName = entry.comment || entry.name || entry.key?.[0] || 'Entry';
            entryUid = entry.uid;
            entryDisabled = Boolean(entry.disable);

            // Explicit WI trigger keys are author-curated — give them the same +0.5
            // priority bonus as Auto-Reformat terms and character names so Qdrant
            // sparse encoding weights them above generic body words.
            const triggerKeys = extractLorebookKeywords(entry, VectFoxSettings);
            keywords = triggerKeys.map(k => ({ text: k, weight: keywordBaseWeight + 0.5 }));

            // Book-wide TF-IDF + multi-word entity/heading/bold phrase extraction +
            // card template-label stripping (`Appearance:`, `Personality:`, etc.).
            if (keywordLevel !== 'off') {
                const autoKeywords = extractCorpusKeywords(chunkText || entry.content, {
                    level: keywordLevel,
                    baseWeight: keywordBaseWeight,
                    settings: VectFoxSettings,
                    corpusStats: lorebookCorpusStats,
                    title: entryName,
                });
                keywords = keywords.concat(autoKeywords);
            }
        } else if (contentType === 'chat') {
            // For chat, use BM25/TF-IDF to find most distinctive words
            if (keywordLevel !== 'off') {
                keywords = extractBM25Keywords(chunkText, {
                    level: keywordLevel,
                    baseWeight: keywordBaseWeight,
                    settings: VectFoxSettings,
                });
            }
        } else if (!chunk.metadata?.entry_type) {
            // For other content (url, wiki, document, youtube), use frequency-based extraction.
            // Skipped for Auto-Reformat records (entry_type set) — those chunks already carry
            // an LLM-curated, importance-scored keyword list (see below), and re-running blind
            // frequency stats on that short, already-distilled body just adds generic-noun noise
            // (e.g. "power") on top of it rather than replacing it.
            if (keywordLevel !== 'off') {
                keywords = extractTextKeywords(chunkText, {
                    level: keywordLevel,
                    baseWeight: keywordBaseWeight,
                    settings: VectFoxSettings,
                });
            }
        }

        // Auto-Reformat: LLM-extracted entity/topic records carry rich fields
        // (name/aliases/keywords) that the frequency-based extraction above
        // doesn't know about. Boost them in as high-weight keywords and set
        // entryName so the Database Browser shows a sensible per-chunk title —
        // same pattern as the lorebook/character special-cases in this function.
        // entryName also feeds the BM25 title-boost signal in hybrid-search.js.
        if (chunk.metadata?.entry_type) {
            entryName = chunk.metadata.name || entryName;

            // Name, aliases and keywords all get the same flat bonus. Keywords
            // in caches accepted before schema v3 are {text, importance}
            // objects; only their text is used.
            const reformatTerms = [
                chunk.metadata.name,
                ...(Array.isArray(chunk.metadata.aliases) ? chunk.metadata.aliases : []),
                ...(Array.isArray(chunk.metadata.keywords) ? chunk.metadata.keywords : [])
                    .map(kw => (typeof kw === 'string' ? kw : kw?.text)),
            ].filter(Boolean);
            for (const text of reformatTerms) {
                keywords.push({ text: text.toLowerCase(), weight: keywordBaseWeight + 0.5 });
            }
        }

        // Wiki per_page chunks carry the page title in chunk-level metadata
        // (prepareWikiContent) but historically never surfaced it as entryName,
        // so the Database Browser showed untitled chunks and hybrid-search's
        // title boost never fired for wiki content.
        if (!entryName && chunk.metadata?.pageTitle) {
            entryName = chunk.metadata.pageTitle;
        }

        // Add character name as keyword with higher weight (it's the main subject)
        if (contentType === 'character' && preparedContent.character?.name) {
            keywords.push({
                text: preparedContent.character.name.toLowerCase(),
                weight: keywordBaseWeight + 0.5, // Character name gets bonus weight
            });
        }

        // Add speaker name as keyword for chat messages
        if (contentType === 'chat' && chunk.metadata?.speakerName) {
            keywords.push({
                text: chunk.metadata.speakerName.toLowerCase(),
                weight: keywordBaseWeight,
            });
        }

        // Deduplicate keywords by stem (keep highest weight for duplicates) so an
        // LLM-authored real word (e.g. "abilities") and a heuristically stemmed
        // near-duplicate (e.g. "abiliti") collapse into one chip instead of both
        // surviving as separate near-duplicate tags.
        const dedupedKeywords = dedupeKeywordsByStem(keywords);
        const resolvedName = chunk.metadata?.name || entryName || undefined;

        return {
            text: chunkText,
            index: index,
            keywords: dedupedKeywords,
            ...(Array.isArray(chunk?.vector) && chunk.vector.length > 0 ? { vector: chunk.vector } : {}),
            metadata: {
                // Chunk-level metadata first (chunkIndex/totalChunks/strategy/etc.)
                // so the explicit fields below win on conflict. The per_entry strategy
                // writes `entryName: undefined` for string inputs, which would otherwise
                // clobber the real entryName resolved from preparedContent.entries.
                ...(chunk.metadata || {}),
                contentType,
                sourceName: getSourceName(source, 'Unknown'),
                ...(resolvedName ? { name: resolvedName } : {}),
                entryName,
                entryUid,
                ...(entryDisabled !== undefined ? { entryDisabled } : {}),
                keywordLevel,
                keywordBaseWeight,
            },
        };
    });
}
