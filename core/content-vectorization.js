/**
 * ============================================================================
 * VectFox CONTENT VECTORIZATION
 * ============================================================================
 * Unified vectorization handler for all content types.
 * Uses the same pipeline infrastructure, just with type-appropriate settings.
 *
 * @author Kritblade
 * @version 3.3.1
 * ============================================================================
 */

import { getContentType, getContentTypeDefaults } from './content-types.js';
import { chunkText } from './chunking.js';
import { insertVectorItems, purgeVectorIndex, getSavedHashes } from './core-vector-api.js';
import { setCollectionMeta, setCollectionLock, setCollectionCharacterLock, saveChunkMetadata, getCharacterLockKey } from './collection-metadata.js';
import { registerCollection } from './collection-loader.js';
import { getBackend } from '../backends/backend-manager.js';
// Import from collection-ids.js - single source of truth for collection ID operations
import {
    buildLorebookCollectionId,
    buildCharacterCollectionId,
    buildDocumentCollectionId,
    buildRegistryKey,
    getBackendFromCollectionId,
} from './collection-ids.js';
import {
    extractLorebookKeywords,
    extractTextKeywords,
    extractBM25Keywords,
    buildCorpusDocumentFrequencies,
    extractCorpusKeywords,
    dedupeKeywordsByStem,
} from './keyword-boost.js';
import { cleanContentOrNull, cleanWikiNoise } from './text-cleaning.js';
import { prepareLorebookContent, stripLeadingEntryTitle } from './lorebook-content-preparer.js';
import { extractGlossary, injectGlossary } from './glossary-extractor.js';
import { getReformatCache, recordReformatVectorization, invalidateReformatCacheForCollections } from './reformat-store.js';
import { progressTracker } from '../ui/progress-tracker.js';
import { extension_settings, getContext } from '../../../../extensions.js';
import { getCurrentChatId } from '../../../../../script.js';
import { getStringHash } from '../../../../utils.js';
import { log } from './log.js';

/**
 * Merge per-call settings on top of the user's global VectFox settings.
 * Single source of truth for "effective settings": callers pass only the keys
 * they want to override (vector_backend, source, model, content-type defaults),
 * and globals supply the rest (qdrant_url, custom_stopwords, summarize_*, etc.).
 *
 * Without this merge, code paths that read globals directly would silently
 * ignore per-call overrides — leading to mismatches like "registry key says
 * qdrant but data lives in vectra".
 *
 * @param {object} [callerSettings] - per-call overrides (may be undefined)
 * @returns {object} merged settings — globals first, overrides win
 */
export function resolveEffectiveSettings(callerSettings) {
    return { ...(extension_settings.vectfox || {}), ...(callerSettings || {}) };
}

/**
 * Main entry point for content vectorization
 * @param {object} params - Vectorization parameters
 * @param {string} params.contentType - Content type ID
 * @param {object} params.source - Source data
 * @param {object} params.settings - Type-specific settings
 * @param {AbortSignal} [params.abortSignal] - Optional abort signal to stop vectorization
 * @returns {Promise<{success: boolean, chunkCount: number, collectionId: string}>}
 */
export async function vectorizeContent({ contentType, source, settings, abortSignal = null, continueMode = false, startFromMessage = 1, collectionIdOverride = null }) {
    // EventBase workflow only handles chat messages; non-chat content vectorization
    // continues with the legacy path regardless of eventbase_enabled.
    // (Future phases may add EventBase handling for lorebooks/characters here.)

    const throwIfAborted = () => {
        if (abortSignal?.aborted) {
            const err = new Error('Vectorization stopped by user');
            err.name = 'AbortError';
            throw err;
        }
    };

    const type = getContentType(contentType);
    if (!type) {
        throw new Error(`Unknown content type: ${contentType}`);
    }

    const sourceName = source.name || source.filename || source.id || contentType;
    progressTracker.show(`Vectorizing ${type.label || contentType}`, 4, 'Steps');
    progressTracker.updateCurrentItem(sourceName);

    try {
        throwIfAborted();

        // Step 1: Resolve source
        progressTracker.updateProgress(1, 'Loading content...');
        const rawContent = await resolveSource(contentType, source);
        throwIfAborted();

        // Step 2: Prepare and chunk
        progressTracker.updateProgress(2, 'Chunking content...');
        const preparedContent = await prepareContent(contentType, rawContent, settings, startFromMessage);
        throwIfAborted();

        const REFORMAT_SUPPORTED_TYPES = ['document', 'url', 'wiki', 'youtube'];
        let chunks;
        let usedFrozenReformat = false;
        if (REFORMAT_SUPPORTED_TYPES.includes(contentType) && settings.reformat?.accepted && settings.reformat?.sourceHash) {
            const normalizedText = typeof preparedContent.text === 'string'
                ? preparedContent.text
                : Array.isArray(preparedContent.text)
                    ? preparedContent.text.map(t => (typeof t === 'string' ? t : t.text || '')).join('\n\n---\n\n')
                    : String(preparedContent.text ?? preparedContent ?? '');
            const currentHash = getStringHash(normalizedText);

            if (currentHash !== settings.reformat.sourceHash) {
                log.warn(`VectFox: Auto-Reformat was accepted for different content than what's loaded now (hash mismatch) — falling back to mechanical chunking. Re-run Auto-Reformat if you want it applied to the current content.`);
            } else {
                const frozen = getReformatCache(settings.reformat.sourceHash);
                if (frozen?.chunks?.length) {
                    chunks = frozen.chunks;
                    usedFrozenReformat = true;
                    log.lifecycle(`VectFox: Using frozen Auto-Reformat chunks for "${sourceName}" (${chunks.length} chunks) — LLM not re-invoked`);
                } else {
                    log.warn(`VectFox: Auto-Reformat marked accepted but no frozen cache found for hash ${settings.reformat.sourceHash} — falling back to mechanical chunking`);
                }
            }
        }
        if (!chunks) {
            const effectiveStrategy = settings.strategy || type.defaultStrategy;
            const effectiveChunkSize = settings.chunkSize || type.defaults.chunkSize;
            const effectiveBatchSize = settings.batchSize || 4;

            if (contentType === 'lorebook' && preparedContent.type === 'combined' && Array.isArray(preparedContent.entries) && preparedContent.entries.length > 0) {
                // Chunk each lorebook entry with the chosen text strategy (paragraph/adaptive)
                // so chunks never bleed across unrelated entries and every chunk retains its
                // entryIndex -> entryName, entryUid, and WI trigger keys.
                const perEntryChunks = [];
                for (let entryIndex = 0; entryIndex < preparedContent.entries.length; entryIndex++) {
                    const entry = preparedContent.entries[entryIndex];
                    const header = entry.comment || entry.name || entry.key?.[0] || '';
                    const entryText = stripLeadingEntryTitle(entry.content, header);
                    const entryParts = await chunkText(entryText, {
                        strategy: effectiveStrategy,
                        chunkSize: effectiveChunkSize,
                        batchSize: effectiveBatchSize,
                    });
                    for (let partIdx = 0; partIdx < entryParts.length; partIdx++) {
                        const part = entryParts[partIdx];
                        perEntryChunks.push({
                            text: part.text,
                            metadata: {
                                ...(part.metadata || {}),
                                entryIndex,
                                ...(entryParts.length > 1 ? { subChunkIndex: partIdx, subChunkTotal: entryParts.length } : {}),
                            },
                        });
                    }
                }
                const total = perEntryChunks.length;
                chunks = perEntryChunks.map((c, idx) => ({
                    ...c,
                    metadata: { ...c.metadata, chunkIndex: idx, totalChunks: total },
                }));
            } else {
                chunks = await chunkText(preparedContent.text || preparedContent, {
                    strategy: effectiveStrategy,
                    chunkSize: effectiveChunkSize,
                    batchSize: effectiveBatchSize,
                });
            }
        }
        throwIfAborted();

        if (chunks.length === 0) {
            throw new Error('No chunks generated from content');
        }

        if (contentType === 'document' && settings.document_glossary_injection !== false) {
            const glossary = extractGlossary(preparedContent.text || '');
            if (glossary.length > 0) {
                chunks = injectGlossary(chunks, glossary);
                log.verbose(`VectFox: Glossary injection found ${glossary.length} acronym(s): ${glossary.map(g => g.acronym).join(', ')}`);
            }
        }

        // Log chunking results for debugging
        const chunkLengths = chunks.map(c => (typeof c === 'string' ? c : c.text || '').length);
        const maxChunkLen = Math.max(...chunkLengths);
        const avgChunkLen = Math.round(chunkLengths.reduce((a, b) => a + b, 0) / chunkLengths.length);
        log.lifecycle(`VectFox: Chunked "${sourceName}" into ${chunks.length} chunks (avg: ${avgChunkLen} chars, max: ${maxChunkLen} chars)`);

        progressTracker.updateChunks(chunks.length);

        // Step 3: Enrich and hash
        progressTracker.updateProgress(3, 'Processing chunks...');
        const collectionId = collectionIdOverride || generateCollectionId(contentType, source, settings);
        // Storage key for all metadata writes — must match the registry-key form
        // ("backend:id") used by import, loader, and cleanupOrphanedMeta.
        const registryKey = buildRegistryKey(collectionId, settings);

        // Set the appropriate lock based on scope. Registered before embedding starts so the
        // index entry exists even if vectorization is interrupted partway through.
        const scope = settings.scope || 'character';
        if (scope === 'chat') {
            const currentChatId = getCurrentChatId();
            if (currentChatId) setCollectionLock(registryKey, currentChatId);
        } else if (scope === 'character') {
            const currentCharacterId = getCharacterLockKey(getContext());
            if (currentCharacterId) setCollectionCharacterLock(registryKey, currentCharacterId);
        }

        // Get full extension settings for keyword extraction (includes custom_stopwords)
        const VectFoxSettings = extension_settings.vectfox;

        // Per-call overrides merged on top of globals (see resolveEffectiveSettings).
        const effectiveSettings = resolveEffectiveSettings(settings);
        
        const enrichedChunks = enrichChunks(chunks, contentType, source, settings, preparedContent, VectFoxSettings);
        // Deterministic hash per chunk; if two entries render to identical text,
        // disambiguate by entryUid/index so Qdrant/Vectra upserts never silently
        // overwrite one entry with another.
        const seenHashes = new Set();
        const hashedChunks = enrichedChunks.map((chunk, idx) => {
            let hash = getStringHash(chunk.text);
            if (seenHashes.has(hash)) {
                let attempt = 0;
                const uidPart = chunk.metadata?.entryUid ?? idx;
                while (seenHashes.has(hash)) {
                    hash = getStringHash(`${chunk.text}\0uid:${uidPart}:${idx}:${attempt++}`);
                }
            }
            seenHashes.add(hash);
            return {
                ...chunk,
                hash,
            };
        });

        // Continue mode: skip chunks already present in the collection
        let finalChunks;
        if (continueMode) {
            try {
                progressTracker.updateProgress(3, 'Checking existing chunks...');
                const savedHashes = await getSavedHashes(collectionId, effectiveSettings);
                const savedSet = new Set(savedHashes);
                const before = hashedChunks.length;
                finalChunks = hashedChunks.filter(c => !savedSet.has(c.hash));
                const skipped = before - finalChunks.length;
                log.lifecycle(`VectFox: Continue mode — ${skipped} chunks already in DB, ${finalChunks.length} remaining`);
                progressTracker.updateChunks(finalChunks.length);
                if (finalChunks.length === 0) {
                    if (usedFrozenReformat) {
                        recordReformatVectorization(settings.reformat.sourceHash, collectionId);
                    }
                    progressTracker.complete(true, 'Already up to date — no new chunks to insert');
                    return { success: true, chunkCount: 0, collectionId };
                }
                toastr.info(`Continuing: ${skipped} chunks skipped, ${finalChunks.length} to insert`, 'VectFox');
            } catch (e) {
                log.warn('VectFox: Could not fetch saved hashes for dedup, inserting all:', e.message);
                finalChunks = hashedChunks;
            }
        } else {
            finalChunks = hashedChunks;
        }

        // Non-chat content (lorebook, character card, document, URL, wiki, YouTube) goes
        // straight into the vector store without LLM summarization — those sources are
        // typically short enough that the embedding model can index them directly.
        // Chat content never reaches this function (EventBase intercepts it upstream).
        //
        // The summarize-before-store pipeline below is intentionally preserved (commented out)
        // in case we want to re-enable per-chunk LLM summarization later.
        /* ----- BEGIN: summarize-before-store pipeline (DISABLED, kept for future use) -----
        if (contentType === 'chat') {
            progressTracker.updateProgress(3, `Summarizing and inserting ${finalChunks.length} chunks...`);
            log.lifecycle(`[VectFox Summarizer] Pipelining ${finalChunks.length} chat chunks via ${VectFoxSettings.summarize_provider}...`);

            // Pre-init backend once before pipeline starts
            try {
                await getBackend(VectFoxSettings);
            } catch (e) {
                log.warn('VectFox: Backend init failed before pipeline insert, will still attempt:', e.message);
            }

            let pipelined = 0;
            const keywordLevel = VectFoxSettings?.keywordLevel || 'balanced';

            {
                for (const chunk of finalChunks) {
                    throwIfAborted();

                    let summaryText;
                    try {
                        summaryText = await summarizeText(chunk.text, VectFoxSettings);
                    } catch (err) {
                        if (isSummarizationFatalError(err)) {
                            const providerLabel = (VectFoxSettings?.summarize_provider || 'summarizer').toUpperCase();
                            const msg = `Summarization is enabled but misconfigured: ${err.message}`;
                            try { toastr.error(msg, `${providerLabel} configuration error`); } catch (_) {}
                            throw new Error(msg);
                        }
                        throw err;
                    }
                    const summaryKeywords = keywordLevel !== 'off'
                        ? extractBM25Keywords(summaryText, {
                            level: keywordLevel,
                            baseWeight: VectFoxSettings?.keywordBaseWeight || 1.5,
                            settings: VectFoxSettings,
                        })
                        : [];
                    const summarizedChunk = { ...chunk, text: summaryText, keywords: summaryKeywords };

                    try {
                        throwIfAborted();
                        await insertVectorItems(collectionId, [summarizedChunk], VectFoxSettings, null, abortSignal);
                    } catch (insertErr) {
                        if (insertErr?.name === 'AbortError') throw insertErr;
                        log.error('VectFox: Pipeline insert failed for chunk, skipping:', insertErr.message);
                        progressTracker.addError(`Chunk ${pipelined + 1}: ${insertErr.message}`);
                    }

                    pipelined++;
                    progressTracker.updateProgress(3, `Summarizing + inserting... ${pipelined}/${finalChunks.length}`);
                    progressTracker.updateEmbeddingProgress(pipelined, finalChunks.length);
                }
            }

            log.lifecycle(`[VectFox Summarizer] Pipeline complete: ${pipelined} chunks processed`);

        }
        ----- END: summarize-before-store pipeline ----- */

        {
            // Direct insert path — embed and store chunks as-is.
            progressTracker.updateProgress(4, 'Processing chunks...');

            let activeBackend = null;
            try {
                activeBackend = await getBackend(effectiveSettings);
            } catch (e) {
                log.warn('VectFox: Backend initialization failed before insert, will still attempt insert:', e.message);
                try { progressTracker.addError(`Backend init failed: ${e.message}`); } catch (_) {}
                try { toastr.error('Backend initialization failed: ' + e.message, 'VectFox'); } catch (_) {}
            }

            try {
                await insertVectorItems(collectionId, finalChunks, effectiveSettings, (embedded, total) => {
                    throwIfAborted();
                    log.verbose(`[Content Vectorization] Processing progress callback: ${embedded}/${total}`);
                    progressTracker.updateEmbeddingProgress(embedded, total);
                    progressTracker.updateCurrentItem(`Processing: ${embedded}/${total} chunks (${total - embedded} remaining)`);
                }, abortSignal);
            } catch (error) {
                log.error('VectFox: insertVectorItems failed', error);
                try { progressTracker.addError(error.message || String(error)); } catch (_) {}
                try { toastr.error('Failed to write embeddings: ' + (error.message || String(error)), 'VectFox'); } catch (_) {}
                throw error;
            }

            // Persist chunk keywords to extension_settings ONLY for no-plugin
            // Standard (native ST /api/vector/insert) users. Qdrant and the
            // Similharity plugin store full metadata on the vector point itself,
            // so writing here would bloat settings.json with thousands of keys.
            const isQdrant = (effectiveSettings.vector_backend || 'standard') === 'qdrant';
            const pluginAvailable = Boolean(activeBackend?.pluginAvailable);
            if (!isQdrant && !pluginAvailable) {
                for (const chunk of finalChunks) {
                    if (chunk.keywords?.length > 0) {
                        saveChunkMetadata(String(chunk.hash), { keywords: chunk.keywords });
                    }
                }
            }
        }

        // Save collection metadata
        setCollectionMeta(registryKey, {
            contentType,
            sourceName,
            sourceType: source.type || null,
            scope: settings.scope || 'character',
            chunkCount: finalChunks.length,
            createdAt: new Date().toISOString(),
            // Do NOT set alwaysActive here — we use a character lock instead
            // so this collection only activates when the same character is active.
            settings: {
                strategy: settings.strategy,
                chunkSize: settings.chunkSize,
            },
        });

        // Register collection in the registry so it's discoverable
        registerCollection(registryKey);
        log.lifecycle(`VectFox: Registered collection ${registryKey}`);

        // Link the frozen Auto-Reformat result to this collection so deleting
        // the collection later invalidates the cache (see reformat-store.js).
        if (usedFrozenReformat) {
            recordReformatVectorization(settings.reformat.sourceHash, collectionId);
        }

        const skippedEmpty = Number(preparedContent?.skippedEmpty) || 0;
        const skippedCleaned = Number(preparedContent?.skippedCleaned) || 0;
        const skippedTotal = skippedEmpty + skippedCleaned;
        if (skippedTotal > 0) {
            const parts = [];
            if (skippedEmpty > 0) parts.push(`${skippedEmpty} empty`);
            if (skippedCleaned > 0) parts.push(`${skippedCleaned} stripped by text cleaning`);
            log.lifecycle(`VectFox: Skipped ${skippedTotal} lorebook entr${skippedTotal === 1 ? 'y' : 'ies'} (${parts.join(', ')}) out of ${preparedContent?.totalEntries ?? finalChunks.length + skippedTotal}`);
        }

        throwIfAborted();
        const doneSummary = skippedTotal > 0
            ? `Vectorized ${finalChunks.length} chunks (${skippedTotal} skipped: ${[skippedEmpty > 0 ? `${skippedEmpty} empty` : '', skippedCleaned > 0 ? `${skippedCleaned} cleaned` : ''].filter(Boolean).join(', ')})`
            : `Vectorized ${finalChunks.length} chunks`;
        progressTracker.complete(true, doneSummary);

        return {
            success: true,
            chunkCount: finalChunks.length,
            collectionId,
            ...(skippedTotal > 0 ? {
                totalEntries: preparedContent?.totalEntries,
                skippedEmpty,
                skippedCleaned,
            } : {}),
        };
    } catch (error) {
        if (error?.name === 'AbortError') {
            progressTracker.complete(false, 'Stopped by user');
            throw error;
        }

        progressTracker.addError(error.message);
        progressTracker.complete(false, 'Vectorization failed');
        throw error;
    }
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
async function resolveSource(contentType, source) {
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
async function prepareContent(contentType, rawContent, settings, startFromMessage = 1) {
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
    let text = rawContent.content || rawContent;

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
    let text = rawContent.content || rawContent;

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
    let text = rawContent.content || rawContent;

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
    let text = rawContent.content || rawContent;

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

/**
 * Generates a collection ID for the content
 * Uses the unified builders from collection-ids.js
 */
function generateCollectionId(contentType, source, settings) {
    const sourceName = source.name || source.id || source.filename || contentType;
    const timestamp = Date.now();

    switch (contentType) {
        case 'chat':
            throw new Error(
                'VectFox: generateCollectionId(contentType="chat") is disabled. ' +
                'Chat history must go through eventbase-workflow.js, not the chunk content pipeline.'
            );

        case 'lorebook':
            return buildLorebookCollectionId(sourceName, settings.vector_backend, timestamp);

        case 'character':
            return buildCharacterCollectionId(sourceName, settings.vector_backend, timestamp);

        case 'document':
            return buildDocumentCollectionId(sourceName, settings.vector_backend, timestamp);

        case 'url':
            // Use domain from URL or title
            let urlName = sourceName;
            try {
                const url = new URL(source.url || '');
                urlName = source.title || url.hostname || 'webpage';
            } catch {
                urlName = source.title || source.name || 'webpage';
            }
            return buildDocumentCollectionId(urlName, settings.vector_backend, timestamp);

        case 'wiki':
            return buildDocumentCollectionId(source.name || 'wiki', settings.vector_backend, timestamp);

        case 'youtube':
            return buildDocumentCollectionId(source.name || source.videoId || 'youtube', settings.vector_backend, timestamp);
    }

    // Fallback for unknown types or chat fallback
    const scope = settings.scope || 'character';
    const context = getContext();
    const baseName = sourceName;

    // Sanitize name for use in ID — Unicode-aware so CJK / Cyrillic / etc. survive.
    // NFC-normalize first so decomposed combining marks survive the \p{L} filter.
    const sanitizedName = baseName
        .normalize('NFC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '_')
        .substring(0, 50);

    // Add scope prefix
    let scopePrefix = '';
    if (scope === 'character' && context?.characterId) {
        scopePrefix = `char_${context.characterId}_`;
    } else if (scope === 'chat' && context?.chatId) {
        scopePrefix = `chat_${context.chatId}_`;
    }

    return `VectFox_${contentType}_${scopePrefix}${sanitizedName}_${timestamp}`;
}

/**
 * Enriches chunks with metadata and keywords
 * @param {Array} chunks - Array of chunk strings or objects
 * @param {string} contentType - Type of content
 * @param {object} source - Source info
 * @param {object} settings - Vectorization settings including keyword options
 * @param {object} preparedContent - Prepared content data
 * @param {object} VectFoxSettings - Full VectFox extension settings (includes custom_stopwords)
 *
 * Exported for tests (tests/enrich-chunks.test.js) — production callers stay
 * inside this module, same convention as reformat-extractor.js's
 * mergeDuplicateEntities.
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
                sourceName: source.name || source.filename || 'Unknown',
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

/**
 * Deletes a content collection
 */
/**
 * Delete the underlying vector data for a content collection.
 *
 * The backend the data physically lives in is encoded in the collection ID
 * itself (e.g. `vf_lorebook_qdrant_…` vs `vf_lorebook_standard_…`). The
 * helper auto-detects this from the ID when the caller doesn't pass a
 * `vector_backend` override, so cleanup ALWAYS targets the backend that
 * actually holds the data — never the user's currently-selected global.
 *
 * Without this auto-detection, the previous code routed every cleanup
 * through `extension_settings.vectfox.vector_backend`. If the user's global
 * was `standard` while the data lived in qdrant (e.g. tests overriding
 * `vector_backend: 'qdrant'` for one call), the purge silently no-op'd
 * against vectra and the qdrant folder leaked on disk. Accumulated orphans
 * eventually stalled Qdrant startup → plugin timeout → "Plugin shutting
 * down" crash. Surfaced 2026-05-23 via 31 qdrant orphans on the NAS.
 *
 * @param {string} collectionId - bare collection ID (no `backend:` prefix)
 * @param {object} [callerSettings] - per-call overrides; if omitted, the
 *   backend is detected from the collection ID format.
 */
export async function deleteContentCollection(collectionId, callerSettings = null) {
    let baseSettings = callerSettings;
    if (!baseSettings) {
        const detected = getBackendFromCollectionId(collectionId);
        if (detected) baseSettings = { vector_backend: detected };
    }
    const effectiveSettings = resolveEffectiveSettings(baseSettings);
    await purgeVectorIndex(collectionId, effectiveSettings);
    // The collection's vectors are gone — drop any Auto-Reformat freeze whose
    // last vectorized copy lived here, so the next reformat is a real run.
    invalidateReformatCacheForCollections([collectionId]);
    log.lifecycle(`VectFox: Deleted collection: ${collectionId} (routed via ${effectiveSettings.vector_backend})`);
}
