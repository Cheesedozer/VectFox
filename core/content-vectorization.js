/**
 * ============================================================================
 * VectFox CONTENT VECTORIZATION
 * ============================================================================
 * The run for every content type except chat (that is EventBase): load
 * (content-sources.js), chunk (content-chunks.js), insert, register.
 *
 * @author Kritblade
 * ============================================================================
 */

import { getContentType } from './content-types.js';
import { insertVectorItems, purgeVectorIndex, getSavedHashes } from './core-vector-api.js';
import { getCollectionMeta, setCollectionMeta, setCollectionLock, setCollectionCharacterLock, saveChunkMetadata, getCharacterLockKey } from './collection-metadata.js';
import { registerCollection, getCollectionListing } from './collection-loader.js';
import { getBackend } from '../backends/backend-manager.js';
// Import from collection-ids.js - single source of truth for collection ID operations
import {
    buildLorebookCollectionId,
    buildCharacterCollectionId,
    buildDocumentCollectionId,
    buildRegistryKey,
    getBackendFromCollectionId,
} from './collection-ids.js';
import { resolveSource, prepareContent, getSourceName } from './content-sources.js';
import { chunkContent, addGlossary, enrichChunks, hashChunks } from './content-chunks.js';
import { recordReformatVectorization, invalidateReformatCacheForCollections } from './reformat-store.js';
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

function _throwIfAborted(abortSignal) {
    if (!abortSignal?.aborted) return;
    const err = new Error('Vectorization stopped by user');
    err.name = 'AbortError';
    throw err;
}

function _logChunkSizes(sourceName, chunks) {
    const lengths = chunks.map(c => (typeof c === 'string' ? c : c.text || '').length);
    const average = Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length);
    log.lifecycle(`VectFox: Chunked "${sourceName}" into ${chunks.length} chunks (avg: ${average} chars, max: ${Math.max(...lengths)} chars)`);
}

/** Make the collection active for the current chat or character only. */
function _lockToScope(registryKey, scope) {
    if (scope === 'chat') {
        const chatId = getCurrentChatId();
        if (chatId) setCollectionLock(registryKey, chatId);
    } else if (scope === 'character') {
        const characterId = getCharacterLockKey(getContext());
        if (characterId) setCollectionCharacterLock(registryKey, characterId);
    }
}

/** Continue mode: the chunks the collection doesn't hold yet (all, if it can't be read). */
async function _withoutSavedChunks(chunks, collectionId, settings) {
    progressTracker.updateProgress(3, 'Checking existing chunks...');
    try {
        const saved = new Set((await getSavedHashes(collectionId, settings)).map(String));
        const missing = chunks.filter(c => !saved.has(String(c.hash)));
        const skipped = chunks.length - missing.length;
        log.lifecycle(`VectFox: Continue mode — ${skipped} chunks already in DB, ${missing.length} remaining`);
        progressTracker.updateChunks(missing.length);
        if (missing.length > 0) {
            toastr.info(`Continuing: ${skipped} chunks skipped, ${missing.length} to insert`, 'VectFox');
        }
        return missing;
    } catch (e) {
        log.warn('VectFox: Could not fetch saved hashes for dedup, inserting all:', e.message);
        return chunks;
    }
}

/** Embed and store the chunks. */
async function _insertChunks(chunks, collectionId, settings, abortSignal) {
    let backend = null;
    try {
        backend = await getBackend(settings);
    } catch (e) {
        log.warn('VectFox: Backend initialization failed before insert, will still attempt insert:', e.message);
        progressTracker.addError(`Backend init failed: ${e.message}`);
        toastr.error('Backend initialization failed: ' + e.message, 'VectFox');
    }

    try {
        await insertVectorItems(collectionId, chunks, settings, (embedded, total) => {
            _throwIfAborted(abortSignal);
            log.verbose(`[Content Vectorization] Processing progress callback: ${embedded}/${total}`);
            progressTracker.updateEmbeddingProgress(embedded, total);
            progressTracker.updateCurrentItem(`Processing: ${embedded}/${total} chunks (${total - embedded} remaining)`);
        }, abortSignal);
    } catch (error) {
        // A stopped request fails in several ways, also wrapped in another error.
        _throwIfAborted(abortSignal);
        log.error('VectFox: insertVectorItems failed', error);
        progressTracker.addError(error.message || String(error));
        toastr.error('Failed to write embeddings: ' + (error.message || String(error)), 'VectFox');
        throw error;
    }

    // Only Standard without the plugin needs the keywords in settings.json; the
    // others store them with the vector, and thousands of keys would bloat it.
    const storesMetadata = settings.vector_backend === 'qdrant' || backend?.pluginAvailable;
    if (storesMetadata) return;
    for (const chunk of chunks) {
        if (chunk.keywords?.length > 0) saveChunkMetadata(String(chunk.hash), { keywords: chunk.keywords });
    }
}

/**
 * What Continue needs to finish this run: the choices it was started with, and
 * a hash of all its chunks to notice that the content or a setting has changed.
 */
function _describeRun(allChunks, settings, fromReformat) {
    const { strategy, chunkSize, batchSize, fields, keywordLevel, keywordBaseWeight, scope } = settings;
    return {
        runHash: _hashRun(allChunks),
        settings: {
            strategy, chunkSize, batchSize, fields, keywordLevel, keywordBaseWeight, scope,
            reformat: fromReformat ? { accepted: true, sourceHash: settings.reformat.sourceHash } : null,
        },
    };
}

function _hashRun(allChunks) {
    return getStringHash(allChunks.map(c => c.hash).join());
}

/**
 * The newest collection of this source whose run was stopped or failed.
 * @returns {object|null} Entry of getCollectionListing
 */
export function findUnfinishedCollection(contentType, source, settings) {
    const sourceName = getSourceName(source, contentType);
    const startedAt = entry => new Date(entry.meta.createdAt || 0).getTime();
    return getCollectionListing(settings)
        .filter(({ isOwn, meta }) => isOwn && meta?.unfinished && meta.contentType === contentType && meta.sourceName === sourceName)
        .sort((a, b) => startedAt(b) - startedAt(a))[0] || null;
}

/**
 * Finish a run found by findUnfinishedCollection, with the choices and the
 * backend it was started with.
 */
export function continueVectorization(unfinished, { contentType, source, settings, abortSignal = null }) {
    return vectorizeContent({
        contentType,
        source,
        settings: { ...settings, ...unfinished.meta.unfinished.settings, vector_backend: unfinished.backend === 'qdrant' ? 'qdrant' : 'standard' },
        abortSignal,
        continueMode: true,
        collectionIdOverride: unfinished.collectionId,
    });
}

/** Lorebook entries left out while preparing: empty, or empty after text cleaning. */
function _countSkipped(prepared) {
    const skippedEmpty = Number(prepared?.skippedEmpty) || 0;
    const skippedCleaned = Number(prepared?.skippedCleaned) || 0;
    return { skippedEmpty, skippedCleaned, total: skippedEmpty + skippedCleaned };
}

function _describeSkipped({ skippedEmpty, skippedCleaned }, cleanedLabel) {
    return [
        skippedEmpty > 0 ? `${skippedEmpty} empty` : '',
        skippedCleaned > 0 ? `${skippedCleaned} ${cleanedLabel}` : '',
    ].filter(Boolean).join(', ');
}

/**
 * Main entry point for content vectorization
 * @param {object} params - Vectorization parameters
 * @param {string} params.contentType - Content type ID
 * @param {object} params.source - Source data
 * @param {object} params.settings - Type-specific settings
 * @param {AbortSignal} [params.abortSignal] - Optional abort signal to stop vectorization
 * @param {boolean} [params.continueMode] - Insert only chunks collectionIdOverride doesn't hold yet
 * @param {string|null} [params.collectionIdOverride] - Existing collection to write to
 * @param {object|null} [params.keepMeta] - Metadata of the collection this one replaces; its locks are used instead of locking to what is open now
 * @returns {Promise<{success: boolean, chunkCount: number, collectionId: string, totalEntries?: number, skippedEmpty?: number, skippedCleaned?: number}>}
 */
export async function vectorizeContent({ contentType, source, settings, abortSignal = null, continueMode = false, collectionIdOverride = null, keepMeta = null }) {
    const type = getContentType(contentType);
    if (!type) {
        throw new Error(`Unknown content type: ${contentType}`);
    }

    const sourceName = getSourceName(source, contentType);
    progressTracker.show(`Vectorizing ${type.label || contentType}`, 4, 'Steps');
    progressTracker.updateCurrentItem(sourceName);

    try {
        _throwIfAborted(abortSignal);
        progressTracker.updateProgress(1, 'Loading content...');
        const rawContent = await resolveSource(contentType, source);
        _throwIfAborted(abortSignal);

        progressTracker.updateProgress(2, 'Chunking content...');
        const prepared = await prepareContent(contentType, rawContent, settings);
        _throwIfAborted(abortSignal);
        const { chunks: rawChunks, fromReformat } = await chunkContent(contentType, type, prepared, settings, sourceName);
        _throwIfAborted(abortSignal);
        if (rawChunks.length === 0) {
            throw new Error('Nothing to vectorize: the content is empty, or text cleaning removed all of it');
        }
        const textChunks = addGlossary(rawChunks, contentType, prepared, settings);
        _logChunkSizes(sourceName, textChunks);
        progressTracker.updateChunks(textChunks.length);

        progressTracker.updateProgress(3, 'Processing chunks...');
        const effectiveSettings = resolveEffectiveSettings(settings);
        const collectionId = collectionIdOverride || generateCollectionId(contentType, source, settings);
        // All metadata is stored under the registry key ("backend:id").
        const registryKey = buildRegistryKey(collectionId, settings);
        const scope = settings.scope || 'character';
        const allChunks = hashChunks(enrichChunks(textChunks, contentType, source, settings, prepared, extension_settings.vectfox));
        if (continueMode) {
            const { unfinished } = getCollectionMeta(registryKey);
            if (unfinished && unfinished.runHash !== _hashRun(allChunks)) {
                throw new Error('The content or its settings changed since this run was stopped, so it can\'t be continued. Use Vectorize to start again');
            }
        } else {
            // Before the insert, so a stopped run leaves a collection that has a
            // name and can be continued.
            setCollectionMeta(registryKey, {
                ...keepMeta,
                contentType,
                sourceName,
                sourceType: source.type || null,
                scope,
                createdAt: new Date().toISOString(),
                // Not alwaysActive: the lock decides where it is active.
                settings: {
                    strategy: settings.strategy,
                    chunkSize: settings.chunkSize,
                },
                unfinished: _describeRun(allChunks, settings, fromReformat),
            });
            if (!keepMeta) _lockToScope(registryKey, scope);
            registerCollection(registryKey);
        }
        // Lets deleting the collection drop the cached Auto-Reformat result too.
        if (fromReformat) recordReformatVectorization(settings.reformat.sourceHash, collectionId);

        const finish = () => {
            setCollectionMeta(registryKey, { chunkCount: allChunks.length, unfinished: null });
            // Again: a refresh during the run drops a collection without chunks.
            registerCollection(registryKey);
            log.lifecycle(`VectFox: Registered collection ${registryKey}`);
        };
        const chunks = continueMode ? await _withoutSavedChunks(allChunks, collectionId, effectiveSettings) : allChunks;
        if (chunks.length === 0) {
            finish();
            progressTracker.complete(true, 'Already up to date — no new chunks to insert');
            return { success: true, chunkCount: 0, collectionId };
        }

        progressTracker.updateProgress(4, 'Processing chunks...');
        await _insertChunks(chunks, collectionId, effectiveSettings, abortSignal);

        finish();

        const skipped = _countSkipped(prepared);
        if (skipped.total > 0) {
            log.lifecycle(`VectFox: Skipped ${skipped.total} lorebook entr${skipped.total === 1 ? 'y' : 'ies'} (${_describeSkipped(skipped, 'stripped by text cleaning')}) out of ${prepared.totalEntries ?? chunks.length + skipped.total}`);
        }

        progressTracker.complete(true, `Vectorized ${chunks.length} chunks${skipped.total > 0 ? ` (${skipped.total} skipped: ${_describeSkipped(skipped, 'cleaned')})` : ''}`);
        return {
            success: true,
            chunkCount: chunks.length,
            collectionId,
            ...(skipped.total > 0 ? {
                totalEntries: prepared.totalEntries,
                skippedEmpty: skipped.skippedEmpty,
                skippedCleaned: skipped.skippedCleaned,
            } : {}),
        };
    } catch (error) {
        if (error?.name === 'AbortError') {
            progressTracker.complete(false, 'Stopped by user');
        } else {
            progressTracker.addError(error.message);
            progressTracker.complete(false, 'Vectorization failed');
        }
        throw error;
    }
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

    // Sanitize name for use in ID — Unicode-aware so CJK / Cyrillic / etc. survive.
    // NFC-normalize first so decomposed combining marks survive the \p{L} filter.
    const sanitizedName = sourceName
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
