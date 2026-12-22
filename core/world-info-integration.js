/**
 * ============================================================================
 * VectFox WORLD INFO INTEGRATION
 * ============================================================================
 * Enhanced integration between vectorized lorebooks and ST's world info system
 * Provides semantic activation of WI entries based on vector similarity
 *
 * @author VectFox Team
 * @version 1.0.0
 * ============================================================================
 */

import { extension_settings, getContext } from '../../../../extensions.js';
import { queryCollection, embedQueryOnce } from './core-vector-api.js';
import { resolveBackendForCollection } from './collection-ids.js';
import { getCollectionListing, getCollectionRegistry } from './collection-loader.js';
import { getCollectionMeta, isCollectionEnabled, shouldCollectionActivate, getCharacterLockKey } from './collection-metadata.js';
import { LOREBOOK_PROMPT_TAG, RETRIEVAL_TIMEOUT_MS } from './constants.js';
import { stripKeywordTail } from './chunk-assembly.js';
import { applyChunkConditions, trackChunkActivation } from './chunk-conditions.js';
import { extractChatKeywords, matchChunkKeywords } from './keyword-boost.js';
import { detectLorebookRenames, showLorebookRenameModal, openDatabaseBrowserForRename } from './lorebook-rename-detector.js';
// Lorebook collection ID lookup uses registry scan (see _findLorebookRegistryEntry below);
// the builder is intentionally not imported here because lookups can't reconstruct the
// exact ID (backend + handle + timestamp segments are not known at lookup time).
import { eventSource, event_types, setExtensionPrompt, substituteParams, getCurrentChatId } from '../../../../../script.js';
import { log } from './log.js';
import AsyncUtils from '../utils/async-utils.js';
import { createDebugData, addTrace, setLastSearchDebug } from '../ui/search-debug.js';

// ============================================================================
// WORLD INFO ACTIVATION HOOKS
// ============================================================================

/**
 * Resolve a display title for a semantic-activated lorebook entry.
 * Prefers user-edited name, then stored entryName; falls back to entry.key.
 * `key` may carry either lorebook trigger strings (legacy ST shape) or VectFox
 * keyword objects (`{text, weight}` from the extractor) — handle both rather
 * than letting `[object Object], [object Object]` leak into the injected prompt.
 */
function _resolveEntryTitle(entry) {
    if (entry.metadata?.name) return entry.metadata.name;
    if (entry.metadata?.entryName) return entry.metadata.entryName;
    if (!Array.isArray(entry.key)) return String(entry.key || '');
    return entry.key
        .slice(0, 3)
        .map(k => (typeof k === 'object' ? (k?.text || k?.keyword || '') : k))
        .filter(Boolean)
        .join(', ');
}

/**
 * Apply bounded additive keyword tag boost to semantic lorebook entries
 * (matching ChunkBase's applyQueryKeywordBoost formula, plus whole-word matching
 * so curated lowercase single-word lorebook trigger keys boost reliably).
 * @param {object[]} entries
 * @param {string} queryText
 * @param {object} settings
 * @returns {number} Number of boosted entries
 */
function _applyLorebookKeywordBoost(entries, queryText, settings) {
    if (!entries?.length || !queryText?.trim()) return 0;

    const queryKeywordObjs = extractChatKeywords(queryText, {
        baseWeight: settings?.keyword_boost_base_weight || 1.5,
        settings,
    });
    const queryKeywordTexts = queryKeywordObjs.map(kw => kw.text.toLowerCase());

    let boosted = 0;
    for (const entry of entries) {
        const rawKeywords = Array.isArray(entry.metadata?.keywords) && entry.metadata.keywords.length > 0
            ? entry.metadata.keywords
            : (Array.isArray(entry.key) ? entry.key : []);
        if (!rawKeywords.length) continue;

        const weightByText = new Map();
        const chunkKeywords = [];
        for (const kw of rawKeywords) {
            const text = (typeof kw === 'object' ? (kw?.text || kw?.keyword) : kw)?.toLowerCase?.();
            if (!text) continue;
            chunkKeywords.push(text);
            const w = typeof kw === 'object' && Number.isFinite(kw?.weight) ? kw.weight : 1.5;
            weightByText.set(text, Math.max(weightByText.get(text) ?? 0, w));
        }

        const matched = matchChunkKeywords(chunkKeywords, queryKeywordTexts, queryText, { matchWholeWords: true });
        if (matched.length > 0) {
            const oldScore = entry.score ?? 0;
            let maxWeight = 1.5;
            for (const mk of matched) {
                const w = weightByText.get(mk);
                if (w && w > maxWeight) maxWeight = w;
            }
            const weightFactor = Math.max(0.85, Math.min(1.25, maxWeight / 1.5));
            const bonus = Math.min(0.20, (0.10 + 0.03 * (matched.length - 1)) * weightFactor);
            entry.originalScore = entry.originalScore ?? oldScore;
            entry.score = Math.min(0.99, Math.max(oldScore, oldScore + bonus));
            entry.keywordMatched = true;
            entry.matchedQueryKeywords = matched;
            boosted++;
        }
    }
    return boosted;
}

/**
 * Cap live-resolved lorebook entries to `topK` per collection (used after
 * overfetching + resolveLiveEntries so dropped disabled/deleted entries are
 * backfilled without exceeding the user's Top-K per Lorebook setting).
 */
function _capPerCollection(entries, topK) {
    if (!Array.isArray(entries) || !(topK > 0)) return entries || [];
    const counts = new Map();
    const kept = [];
    for (const entry of entries) {
        const key = entry.registryKey || entry.collectionId || entry.lorebookName || '';
        const count = counts.get(key) || 0;
        if (count >= topK) continue;
        counts.set(key, count + 1);
        kept.push(entry);
    }
    return kept;
}

/**
 * Get vectorized lorebook entries that should be activated based on semantic similarity
 * This function is called by ST's world info system to get additional entries to activate
 *
 * @param {string[]} recentMessages - Recent chat messages to use as query
 * @param {object[]} activeEntries - Currently active WI entries (from keyword matching)
 * @param {object} settings - VectFox settings
 * @param {string|null} keywordQuery - Focused last-user-message query for dual-query mode
 * @param {Array|null} preloadedCollections - Pre-fetched lorebook collections, if already fetched by the caller
 * @param {object|null} debugData - Optional SearchDebugData (ui/search-debug.js) to populate for the Search Debug modal
 * @param {object} [options] - Optional retrieval controls
 * @param {boolean} [options.overfetchForLiveFilter] - Fetch 2x topK so disabled entries don't use up the budget
 * @param {object[]} [options.conditionChat] - Messages that entry conditions are checked against (default: the open chat)
 * @param {string} [options.generationType] - Generation type for entry conditions (default: 'normal')
 * @returns {Promise<object[]>} Array of WI entries to activate { uid, key, content, score }
 */
export async function getSemanticWorldInfoEntries(recentMessages, activeEntries, settings, keywordQuery = null, preloadedCollections = null, debugData = null, options = {}) {
    if (!settings.enabled_world_info) {
        return [];
    }

    // Build search query from recent messages (oldest-first array: slice from newest end)
    const queryDepth = Math.max(1, Number(settings.world_info_query_depth) || 3);
    const query = recentMessages.slice(-queryDepth).join('\n');
    if (!query.trim()) {
        return [];
    }

    // Dual-query mode: user's last message (precision) + full context (breadth).
    const kq = keywordQuery?.trim();
    const dualQuery = kq && kq !== query;
    const queryTexts = dualQuery ? [kq, query] : [query];

    log.verbose(`VectFox: Querying vectorized lorebooks for semantic WI activation${dualQuery ? ' (dual query)' : ''}...`);

    const semanticEntries = [];
    // Lower threshold for hybrid retrieval since RRF/weighted fusion produces lower absolute scores
    const baseThreshold = settings.world_info_threshold || 0.3;
    const supportsNativeHybrid = settings.vector_backend === 'qdrant';
    const preferNative = settings.hybrid_native_prefer !== false;
    const hybridActive = (supportsNativeHybrid && preferNative) || settings.keyword_scoring_method === 'hybrid';
    const threshold = hybridActive ? baseThreshold * 0.8 : baseThreshold;
    const topK = settings.world_info_top_k || 3;
    const respectDisable = settings.world_info_respect_entry_disable !== false;
    // When live-resolution will drop disabled/deleted entries afterward, overfetch 2x
    // so disabled entries don't starve the user's Top-K budget (caller trims back to topK).
    const queryTopK = (options?.overfetchForLiveFilter && respectDisable)
        ? Math.min(topK * 2, 40)
        : topK;

    // Use pre-fetched collections if provided (avoids double call from injectSemanticLorebook)
    const lorebookCollections = preloadedCollections ?? await getEnabledLorebookCollections(settings, recentMessages);

    if (debugData) {
        debugData.query = dualQuery ? `${kq}\n---\n${query}` : query;
        debugData.collectionId = lorebookCollections.map(c => c.name).join(', ') || null;
        debugData.settings = { threshold, topK };
        addTrace(debugData, 'vector_search', 'Querying lorebook collections', {
            collections: lorebookCollections.length,
            dualQuery,
        });
    }

    // Embed the 1-2 query strings ONCE so querying N lorebook collections reuses them
    const queryVectors = await Promise.all(
        queryTexts.map(qt => embedQueryOnce(qt, settings).catch(() => null))
    );

    const perCollectionEntries = await Promise.all(lorebookCollections.map(async (collection) => {
        const hits = [];
        try {
            const lookupKey = collection.id || collection.registryKey;
            const { collectionId: rawCollectionId } = resolveBackendForCollection(lookupKey);

            const queryResults = await Promise.all(
                queryTexts.map((qt, qi) => queryCollection(lookupKey, qt, queryTopK, settings, {
                    ...(Array.isArray(queryVectors[qi]) && queryVectors[qi].length > 0 ? { queryVector: queryVectors[qi] } : {}),
                    ...(baseThreshold > 0 ? { minSimilarity: baseThreshold } : {}),
                }).catch(() => null))
            );

            const bestByUid = new Map();
            for (const result of queryResults) {
                if (!result?.metadata) continue;
                for (const meta of result.metadata) {
                    // Respect Entry Editor chunk-level disable toggle
                    if (meta.enabled === false) continue;
                    const uid = meta.entryUid ?? meta.uid ?? meta.hash;
                    if (uid == null || uid === '') continue;
                    const prev = bestByUid.get(uid);
                    if (!prev || (meta.score || 0) > (prev.score || 0)) {
                        bestByUid.set(uid, meta);
                    }
                }
            }

            for (const meta of bestByUid.values()) {
                const score = meta.score || 0;
                const resolvedUid = meta.entryUid ?? meta.uid ?? meta.hash;
                // When Qdrant enforced dense cosine floor server-side (or on older
                // Similharity <3.4.0 returning rank-only nativeSparse RRF scores),
                // don't drop valid RRF hits against a cosine-scale threshold.
                // On client-side hybrid, compare against max(score, vectorScore)
                // so RRF's 0.55x compression doesn't drop passing cosine matches.
                const isUnfilteredNativeRrf = Boolean(meta.hybridSearch && meta.nativeSparse)
                    && typeof meta.vectorScore !== 'number'
                    && score > 0;
                const effectiveScore = (meta.hybridSearch && typeof meta.vectorScore === 'number' && meta.vectorScore > 0)
                    ? Math.max(score, meta.vectorScore)
                    : score;
                const passesThreshold = Boolean(meta.cosineFloorApplied) || isUnfilteredNativeRrf || effectiveScore >= threshold;

                if (debugData) {
                    const debugChunk = {
                        hash: resolvedUid,
                        text: meta.text || '',
                        score,
                        vectorScore: meta.vectorScore,
                        textScore: meta.textScore,
                        fusionMethod: meta.fusionMethod,
                        hybridSearch: meta.hybridSearch,
                        cosineFloorApplied: Boolean(meta.cosineFloorApplied),
                        collection: collection.name,
                        metadata: meta,
                    };
                    debugData.stages.initial.push(debugChunk);
                    if (passesThreshold) debugData.stages.afterThreshold.push(debugChunk);
                }

                if (passesThreshold) {
                    const entry = {
                        uid: resolvedUid,
                        hash: meta.hash ?? resolvedUid,
                        key: meta.keywords || meta.name || meta.entryName || [],
                        content: stripKeywordTail(meta.text) || '',
                        score,
                        lorebookName: collection.name,
                        collectionId: rawCollectionId,
                        registryKey: collection.id, // preserve registry key for metadata lookups
                        vectorActivated: true,
                        metadata: meta
                    };
                    hits.push(entry);
                    const keyDisplay = Array.isArray(entry.key)
                        ? entry.key.map(k => typeof k === 'object' ? (k.text || k.keyword || JSON.stringify(k)) : k).join(', ')
                        : (entry.key || 'unknown');
                    log.trace(`VectFox: Semantic WI activation: "${keyDisplay}" (score: ${score.toFixed(3)})`);
                }
            }
        } catch (error) {
            log.warn(`VectFox: Failed to query lorebook collection ${collection.id}:`, error);
        }
        return hits;
    }));

    for (const hits of perCollectionEntries) {
        semanticEntries.push(...hits);
    }

    // Apply bounded additive keyword tag boost (matches ChunkBase + whole-word WI trigger tags)
    const boostQueryText = dualQuery ? `${kq}\n${query}` : query;
    const boostedCount = _applyLorebookKeywordBoost(semanticEntries, boostQueryText, settings);
    if (boostedCount > 0) {
        log.verbose(`VectFox WI: Boosted ${boostedCount}/${semanticEntries.length} lorebook entry/entries via keyword tag matches`);
    }

    // Sort by score descending (tie-break by originalScore)
    semanticEntries.sort((a, b) => (b.score - a.score) || ((b.originalScore ?? b.score) - (a.originalScore ?? a.score)));

    // Deduplicate by (sourceName, entryUid) — multiple collections from the same lorebook
    // (different vectorization runs) can return the same entry. Keep the highest-scoring hit.
    const seenEntryKeys = new Set();
    let uniqueEntries = semanticEntries.filter(e => {
        const k = `${e.metadata?.sourceName ?? ''}\x00${e.metadata?.entryUid ?? e.uid}`;
        if (seenEntryKeys.has(k)) return false;
        seenEntryKeys.add(k);
        return true;
    });

    // Respect chunk-level conditional activation rules authored in Entry Editor
    if (uniqueEntries.length > 0) {
        try {
            const openChat = options?.conditionChat ?? getContext()?.chat;
            const conditionChat = Array.isArray(openChat) && openChat.length > 0
                ? openChat
                : recentMessages.map(m => ({ mes: m }));
            uniqueEntries = await applyChunkConditions(uniqueEntries, conditionChat, settings, {
                generationType: options?.generationType,
            });
        } catch (err) {
            log.warn('VectFox WI: Chunk condition evaluation failed, continuing unfiltered:', err?.message || err);
        }
    }

    // Deduplicate with already active entries (avoid duplicates from keyword matching)
    const deduplicatedEntries = deduplicateWithActiveEntries(uniqueEntries, activeEntries);

    log.verbose(`VectFox: Found ${deduplicatedEntries.length} semantic WI entries to activate`);

    if (debugData) {
        debugData.stages.afterConditions = deduplicatedEntries.map(e => ({
            hash: e.uid,
            text: e.content,
            score: e.score,
            vectorScore: e.metadata?.vectorScore,
            textScore: e.metadata?.textScore,
            fusionMethod: e.metadata?.fusionMethod,
            hybridSearch: e.metadata?.hybridSearch,
            collection: e.lorebookName,
            metadata: e.metadata,
        }));
        debugData.stats.totalInCollection = lorebookCollections.length;
        debugData.stats.retrievedFromVector = debugData.stages.initial.length;
        debugData.stats.passedThreshold = debugData.stages.afterThreshold.length;
        debugData.stats.afterConditions = deduplicatedEntries.length;
        addTrace(debugData, 'conditions', 'Deduplicated against active entries and self', {
            beforeDedup: semanticEntries.length,
            afterDedup: deduplicatedEntries.length,
        });
    }

    if (settings.world_info_retrieval_popup && deduplicatedEntries.length > 0) {
        try { toastr.info(`Semantic WI: retrieved ${deduplicatedEntries.length} lorebook entry/entries`, 'VectFox'); } catch (_) {}
    }

    return deduplicatedEntries;
}

/**
 * Get all enabled lorebook collections for semantic WI search.
 * @param {object} settings - VectFox settings
 * @param {string[]} [recentMessages] - Recent chat messages (oldest-first) for trigger/condition checks
 * @returns {Promise<Array<{id: string, name: string, sourceName: string|null, sourceType: string|null}>>}
 */
async function getEnabledLorebookCollections(settings, recentMessages = []) {
    const listing = getCollectionListing(settings);
    const collections = [];

    const currentChatId = getCurrentChatId() ? String(getCurrentChatId()) : null;
    const currentCharacterId = getCharacterLockKey(getContext());
    const context = { currentChatId, currentCharacterId, recentMessages };

    for (const entry of listing) {
        if (!entry.collectionId.startsWith('vf_lorebook_')) continue;
        if (entry.meta.enabled === false) continue;
        if (!entry.isOwn) continue;
        if (!(await shouldCollectionActivate(entry.registryKey, context))) continue;

        const sourceName = entry.meta?.sourceName || null;
        const sourceType = entry.meta?.sourceType || null;
        const name = sourceName || entry.collectionId;
        collections.push({ id: entry.registryKey, name, sourceName, sourceType });
    }

    log.verbose(`VectFox WI: ${collections.length} lorebook collection(s) available for semantic search`);
    return collections;
}

/**
 * Resolves semantic hits against the LIVE lorebook before injection.
 *
 * The vector store snapshots entry text at vectorization time; injecting that
 * snapshot serves stale content once the lorebook changes (dynamic lorebooks
 * written by extensions can change every few turns). This pass:
 *   1. replaces each hit's content with the entry's current lorebook content,
 *   2. drops hits whose entry no longer exists (deleted),
 *   3. drops hits whose entry is disabled (setting-gated, default on).
 *
 * Entries without sourceName/entryUid metadata (pre-per_entry vectorizations)
 * and books that fail to load fall back to the vector-stored text, so this is
 * strictly additive — it can correct or drop, never error out a generation.
 *
 * One loadWorldInfo per distinct book per call (the per-generation cache):
 * semantic hits cluster in 1–3 books, so latency stays negligible.
 *
 * @param {object[]} semanticEntries - Hits from getSemanticWorldInfoEntries
 * @param {object} settings - VectFox settings
 * @returns {Promise<object[]>}
 */
export async function resolveLiveEntries(semanticEntries, settings) {
    if (!semanticEntries?.length) return semanticEntries || [];
    const respectDisable = settings?.world_info_respect_entry_disable !== false;

    let loadWorldInfo = null;
    try {
        ({ loadWorldInfo } = await import('../../../../world-info.js'));
    } catch (_) { /* host module unavailable (tests/headless) — fall through */ }
    if (typeof loadWorldInfo !== 'function') return semanticEntries;

    /** @type {Map<string, object|null>} sourceName → live entries object (null = load failed) */
    const bookCache = new Map();
    const resolved = [];

    for (const e of semanticEntries) {
        const sourceName = e.metadata?.sourceName;
        const entryUid = e.metadata?.entryUid;
        if (!sourceName || entryUid === null || entryUid === undefined) {
            resolved.push(e); // no identity metadata — keep vector text
            continue;
        }

        if (!bookCache.has(sourceName)) {
            try {
                const book = await loadWorldInfo(sourceName);
                bookCache.set(sourceName, book?.entries || null);
            } catch (_) {
                bookCache.set(sourceName, null);
            }
        }
        const liveEntries = bookCache.get(sourceName);
        if (!liveEntries) {
            resolved.push(e); // book failed to load — keep vector text (offline-safe)
            continue;
        }

        const live = liveEntries[entryUid];
        if (!live) {
            log.trace(`VectFox WI: dropping semantic hit for deleted entry ${sourceName}::${entryUid}`);
            continue;
        }

        if (respectDisable && live.disable === true) {
            log.trace(`VectFox WI: dropping semantic hit for disabled entry ${sourceName}::${entryUid}`);
            continue;
        }

        const liveContent = typeof live.content === 'string' ? live.content : '';
        resolved.push(liveContent.trim() ? { ...e, content: liveContent } : e);
    }

    return resolved;
}

/**
 * Strip an optional leading `# <title>\n` heading from a vector-snapshot entry
 * so content comparisons against ST's live entries (which lack `# Title`) match.
 */
function _stripLeadingHeading(text) {
    return String(text || '').trim().replace(/^#{1,6}\s+[^\n]+\n+/, '').trim().toLowerCase();
}

/**
 * Deduplicate semantic entries with already active entries.
 * Scopes UID dedup by lorebook/world name when available so entry `uid: 0`
 * from Lorebook A never drops semantic hit `uid: 0` from Lorebook B.
 * @param {object[]} semanticEntries - Entries from vector search
 * @param {object[]} activeEntries - Currently active WI entries (from keyword matching)
 * @returns {object[]} Deduplicated entries
 */
function deduplicateWithActiveEntries(semanticEntries, activeEntries) {
    const activeWorldUids = new Set();
    const activeBareUids = new Set();
    const activeAllUids = new Set();
    const activeContents = new Set();

    for (const e of activeEntries || []) {
        if (e.uid !== undefined && e.uid !== null) {
            activeAllUids.add(e.uid);
            const world = e.world || e.lorebookName || e.sourceName || e.metadata?.sourceName;
            if (world) {
                activeWorldUids.add(`${world}\x00${e.uid}`);
            } else {
                activeBareUids.add(e.uid);
            }
        }
        const normContent = _stripLeadingHeading(e.content);
        if (normContent) activeContents.add(normContent);
    }

    return semanticEntries.filter(entry => {
        const entryWorld = entry.metadata?.sourceName || entry.lorebookName;
        if (entryWorld) {
            if (activeWorldUids.has(`${entryWorld}\x00${entry.uid}`)) return false;
            if (activeBareUids.has(entry.uid)) return false;
        } else if (activeAllUids.has(entry.uid)) {
            return false;
        }

        // Skip if content already active (strip optional `# Title` header before compare)
        const content = _stripLeadingHeading(entry.content);
        if (content && activeContents.has(content)) {
            return false;
        }

        return true;
    });
}

// ============================================================================
// LOREBOOK VECTORIZATION HELPERS
// ============================================================================

/**
 * Sanitize a lorebook name the same way the builder does, for registry-scan matching.
 */
function _sanitizeLorebookName(name) {
    return String(name || '')
        .normalize('NFC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '_')
        .substring(0, 50);
}

/**
 * Find the registry key for a lorebook by name. Prefers an exact
 * `meta.sourceName === lorebookName` match (newest first), then falls back to
 * boundary-anchored ID matching (`_<sanitizedName>_(t)?<timestamp>$`) so short
 * lorebook names like "World" don't false-match "My_World_2".
 *
 * @param {string} lorebookName
 * @param {object} settings
 * @returns {string|null} Full registry key (may include "backend:" prefix), or null if not found.
 */
function _findLorebookRegistryEntry(lorebookName, settings) {
    const sanitizedName = _sanitizeLorebookName(lorebookName);
    if (!sanitizedName) return null;
    const lorebookPrefix = 'vf_lorebook_';

    // Honor caller-supplied registry (used by tests / synthetic snapshots);
    // otherwise read the module-global via getCollectionRegistry() like production.
    const registry = settings?.vectfox_collection_registry || getCollectionRegistry();
    const lorebookKeys = [];
    for (const key of registry) {
        const id = String(key).includes(':') ? String(key).split(':').slice(1).join(':') : String(key);
        const idLower = id.toLowerCase();
        if (idLower.startsWith(lorebookPrefix)) {
            lorebookKeys.push({ key, id, idLower });
        }
    }

    // Pass 1: exact meta.sourceName match (newest createdAt wins if duplicates exist)
    const exactMetaMatches = lorebookKeys.filter(({ key, id }) => {
        const meta = getCollectionMeta(key) || getCollectionMeta(id);
        return meta?.sourceName && meta.sourceName === lorebookName;
    });
    if (exactMetaMatches.length > 0) {
        exactMetaMatches.sort((a, b) => {
            const ma = getCollectionMeta(a.key) || getCollectionMeta(a.id) || {};
            const mb = getCollectionMeta(b.key) || getCollectionMeta(b.id) || {};
            return new Date(mb.createdAt || 0).getTime() - new Date(ma.createdAt || 0).getTime();
        });
        return exactMetaMatches[0].key;
    }

    // Pass 2: boundary-anchored match before trailing timestamp
    const escaped = sanitizedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const timestampedRe = /_(?:t)?\d+$/;
    const boundaryRe = new RegExp(`_${escaped}_(?:t)?\\d+$`);
    for (const { key, idLower } of lorebookKeys) {
        if (boundaryRe.test(idLower)) return key;
    }

    // Pass 3: legacy fallback ONLY for non-timestamped IDs (prevents "World" matching "My_World_2_1700...")
    const nameNeedle = `_${sanitizedName}`;
    for (const { key, idLower } of lorebookKeys) {
        if (!timestampedRe.test(idLower) && (idLower.endsWith(nameNeedle) || idLower.includes(`${nameNeedle}_`))) {
            return key;
        }
    }
    return null;
}

/**
 * Check if a lorebook is already vectorized
 * @param {string} lorebookName - Name of the lorebook
 * @param {object} settings - VectFox settings
 * @returns {boolean}
 */
export function isLorebookVectorized(lorebookName, settings) {
    return _findLorebookRegistryEntry(lorebookName, settings) !== null;
}

/**
 * Get vectorization status for all lorebooks
 * @param {string[]} lorebookNames - Array of lorebook names
 * @param {object} settings - VectFox settings
 * @returns {Map<string, boolean>} Map of lorebook name -> is vectorized
 */
export function getLorebooksVectorizationStatus(lorebookNames, settings) {
    const statusMap = new Map();

    for (const name of lorebookNames) {
        statusMap.set(name, isLorebookVectorized(name, settings));
    }

    return statusMap;
}

/**
 * Get statistics for vectorized lorebook
 * @param {string} lorebookName - Name of the lorebook
 * @param {object} settings - VectFox settings
 * @returns {Promise<object|null>} Stats object or null if not vectorized
 */
export async function getLorebookVectorStats(lorebookName, settings) {
    const registryKey = _findLorebookRegistryEntry(lorebookName, settings);
    if (!registryKey) return null;

    // Try metadata on the registry key first (preferred), fall back to bare id.
    const collectionId = String(registryKey).includes(':')
        ? String(registryKey).split(':').slice(1).join(':')
        : String(registryKey);
    const meta = getCollectionMeta(registryKey) || getCollectionMeta(collectionId);
    if (!meta) return null;

    return {
        collectionId,
        sourceName: meta.sourceName,
        chunkCount: meta.chunkCount || 0,
        createdAt: meta.createdAt,
        enabled: isCollectionEnabled(collectionId, settings),
        strategy: meta.settings?.strategy || 'per_entry',
        scope: meta.scope || 'character',
    };
}

// ============================================================================
// WORLD INFO UI INTEGRATION
// ============================================================================

/**
 * Add vector status indicators to world info entries in the UI
 * This function can be called to enhance the WI editor UI
 *
 * @param {string} lorebookName - Name of the current lorebook
 * @param {object[]} entries - World info entries
 * @param {object} settings - VectFox settings
 * @returns {object[]} Enhanced entries with vector status
 */
export function enhanceWorldInfoEntriesUI(lorebookName, entries, settings) {
    const isVectorized = isLorebookVectorized(lorebookName, settings);

    if (!isVectorized) {
        return entries;
    }

    // Add vector status to each entry
    return entries.map(entry => ({
        ...entry,
        vectorized: true,
        vectorStatus: {
            isVectorized: true,
            canUseSemanticActivation: true,
            lorebookVectorized: isVectorized
        }
    }));
}

// ============================================================================
// EXPORT FOR ST INTEGRATION
// ============================================================================

// Staged semantic WI entries for the current generation so WORLD_INFO_ACTIVATED
// can deduplicate them against ST's live keyword-activated World Info entries
// before final prompt assembly.
let _stagedSemanticWI = null;

/**
 * Format a single lorebook entry without duplicating an existing `# Title` header,
 * and honor optional per-chunk `context` and `xmlTag` authored in Entry Editor.
 */
function _renderSingleLorebookEntry(e) {
    const title = _resolveEntryTitle(e);
    const content = e.content.trim();
    // Avoid duplicating `# Title` when falling back to a legacy vector snapshot
    // or an entry whose own content already begins with `# Title`.
    const headingMatch = content.match(/^#{1,6}\s+([^\n]+)/);
    const alreadyHasTitle = Boolean(
        title && headingMatch && headingMatch[1].trim().toLowerCase() === title.trim().toLowerCase()
    );
    let rendered = (title && !alreadyHasTitle) ? `# ${title}\n${content}` : content;

    const chunkContext = typeof e.metadata?.context === 'string' ? e.metadata.context.trim() : '';
    if (chunkContext) {
        rendered = `[${substituteParams(chunkContext)}]\n${rendered}`;
    }
    const chunkTag = typeof e.metadata?.xmlTag === 'string'
        ? e.metadata.xmlTag.trim().replace(/[^a-zA-Z0-9_-]/g, '')
        : '';
    if (chunkTag) {
        rendered = `<${chunkTag}>\n${rendered}\n</${chunkTag}>`;
    }
    return rendered;
}

/**
 * Format lorebook entries with soft token-budget enforcement. Shared by live
 * injection (_formatAndSetLorebookPrompt) and the Query Tester (runLorebookWIDryRun)
 * so both paths produce identical prompt output.
 */
function _formatLorebookEntries(entries, settings) {
    const valid = (entries || []).filter(e => e.content?.trim());
    const renderedPairs = valid.map(e => ({ entry: e, text: _renderSingleLorebookEntry(e) }));

    const maxTokens = Number(settings?.world_info_max_tokens_inject) || 0;
    let keptPairs = renderedPairs;
    if (maxTokens > 0 && renderedPairs.length > 1) {
        const kept = [];
        let used = 0;
        for (const pair of renderedPairs) {
            const cost = Math.ceil(pair.text.length / 4);
            if (kept.length > 0 && used + cost > maxTokens) break;
            kept.push(pair);
            used += cost;
        }
        keptPairs = kept;
    }

    if (!keptPairs.length) {
        return { injectionText: '', count: 0, keptEntries: [] };
    }

    const xmlTag = settings?.lorebook_xml_tag || 'VectFoxLorebook';
    const injectionContent = keptPairs.map(p => p.text).join('\n\n');
    const injectionText = `<${xmlTag}>\n${injectionContent}\n</${xmlTag}>`;
    return {
        injectionText,
        count: keptPairs.length,
        keptEntries: keptPairs.map(p => p.entry),
    };
}

function _formatAndSetLorebookPrompt(entries, settings) {
    const { injectionText, count, keptEntries } = _formatLorebookEntries(entries, settings);
    if (!count) {
        setExtensionPrompt(LOREBOOK_PROMPT_TAG, '', settings.position, settings.depth, false);
        return { injectionText: '', count: 0, keptEntries: [] };
    }
    setExtensionPrompt(LOREBOOK_PROMPT_TAG, injectionText, settings.position, settings.depth, false);
    return { injectionText, count, keptEntries };
}

/**
 * WORLD_INFO_ACTIVATED listener: when ST finishes its keyword scan for this
 * generation, deduplicate any staged semantic lorebook entries against the
 * entries ST just activated so the same lorebook entry is never injected twice.
 */
function handleWorldInfoActivated(activeEntries) {
    if (!_stagedSemanticWI || !Array.isArray(activeEntries) || activeEntries.length === 0) return;
    const { entries, settings } = _stagedSemanticWI;
    _stagedSemanticWI = null;
    if (!settings?.enabled_world_info || !entries?.length) return;

    const deduped = deduplicateWithActiveEntries(entries, activeEntries);
    if (deduped.length !== entries.length) {
        log.verbose(`VectFox WI: Removed ${entries.length - deduped.length} semantic lorebook duplicate(s) already keyword-activated by ST`);
        _formatAndSetLorebookPrompt(deduped, settings);
    }
}

/**
 * Retrieve lorebook entries for this turn and stage them in the prompt.
 *
 * Must run from the generate interceptor. Earlier events (GENERATION_STARTED,
 * GENERATION_AFTER_COMMANDS in SillyTavern) fire before the message being sent
 * is in the chat, which makes retrieval lag one message behind.
 *
 * @param {string} type - Generation type ('normal', 'swipe', ...)
 * @returns {Promise<boolean>} True when the user chose to stop the generation
 */
export async function injectSemanticLorebook(type) {
    const settings = extension_settings.vectfox;
    if (!settings?.enabled_world_info) return false;

    _stagedSemanticWI = null;
    // Always clear the previous lorebook injection first
    setExtensionPrompt(LOREBOOK_PROMPT_TAG, '', settings.position, settings.depth, false);

    try {
        const context = getContext();
        const chat = context.chat || [];
        const depth = Math.max(1, Number(settings.world_info_query_depth || settings.query) || 3);

        // Chronological oldest-first slice of the newest `depth` non-system messages
        const recentMessages = chat
            .filter(m => !m.is_system)
            .slice(-depth)
            .map(m => substituteParams((m.mes || '').toString()));

        if (!recentMessages.length) return false;

        // Dual query: focused user-message query for precision (with macros substituted)
        const lastUserMessage = [...chat].reverse().find(m => !m.is_system && m.is_user);
        const keywordQuery = lastUserMessage?.mes ? substituteParams(lastUserMessage.mes.toString()).trim() : null;

        // Fetch collections once — pass recentMessages so collection triggers work
        const lorebookCollections = await getEnabledLorebookCollections(settings, recentMessages);

        // Rename detection: if a lorebook was renamed after vectorization, its
        // sourceName won't match any entry in world_names. Show a blocking popup.
        const mismatches = await detectLorebookRenames(lorebookCollections);
        if (mismatches.length) {
            log.warn(`VectFox: Lorebook rename detected — ${mismatches.map(m => m.sourceName).join(', ')}`);
            const choice = await showLorebookRenameModal(mismatches);
            if (choice === 'open_browser') {
                openDatabaseBrowserForRename(); // async fade-wait + open; don't await here
                return true;
            }
            // 'continue' — user acknowledged stale content, proceed
        }

        const debugData = createDebugData();
        debugData.source = 'lorebook-wi';
        const topK = settings.world_info_top_k || 3;

        let semanticEntries;
        try {
            semanticEntries = await AsyncUtils.timeout(
                getSemanticWorldInfoEntries(recentMessages, [], settings, keywordQuery, lorebookCollections, debugData, {
                    overfetchForLiveFilter: true,
                    conditionChat: chat,
                    generationType: type,
                }),
                RETRIEVAL_TIMEOUT_MS,
                'Lorebook WI retrieval timed out',
            );
        } catch (error) {
            log.error('VectFox: Lorebook WI retrieval error (non-fatal, message sends without lorebook memory):', error.message || error);
            addTrace(debugData, 'vector_search', 'Retrieval failed or timed out', { error: error.message || String(error) });
            setLastSearchDebug(debugData);
            return false;
        }

        if (!semanticEntries.length) {
            setLastSearchDebug(debugData);
            return false;
        }

        // Swap vector-snapshot text for live lorebook content; drop deleted/disabled entries,
        // then trim each collection back to topK (backfilling any dropped disabled entries).
        const resolvedLive = await resolveLiveEntries(semanticEntries, settings);
        const liveEntries = _capPerCollection(resolvedLive, topK);
        if (!liveEntries.length) {
            setLastSearchDebug(debugData);
            return false;
        }

        // Stage for same-turn deduplication if ST fires WORLD_INFO_ACTIVATED
        _stagedSemanticWI = { entries: liveEntries, settings };

        const { injectionText, count, keptEntries } = _formatAndSetLorebookPrompt(liveEntries, settings);
        if (!count) {
            _stagedSemanticWI = null;
            setLastSearchDebug(debugData);
            return false;
        }

        // Count activations only for entries that were really injected (same rule as ChunkBase)
        for (const entry of keptEntries) {
            if (entry.conditions?.enabled) trackChunkActivation(entry.hash, chat.length);
        }

        const xmlTag = settings.lorebook_xml_tag || 'VectFoxLorebook';
        log.verbose(`VectFox: Injected ${count} lorebook entries to <${xmlTag}>`);

        debugData.stages.injected = keptEntries.map(e => ({
            hash: e.uid,
            text: e.content,
            score: e.score,
            vectorScore: e.metadata?.vectorScore,
            textScore: e.metadata?.textScore,
            fusionMethod: e.metadata?.fusionMethod,
            hybridSearch: e.metadata?.hybridSearch,
            collection: e.lorebookName,
            metadata: e.metadata,
        }));
        debugData.stats.actuallyInjected = debugData.stages.injected.length;
        debugData.injection = {
            verified: true,
            text: injectionText,
            position: settings.position,
            depth: settings.depth,
            charCount: injectionText.length,
        };
        addTrace(debugData, 'injection', 'Injected into <VectFoxLorebook> prompt', {
            entries: count,
            charCount: injectionText.length,
        });
        setLastSearchDebug(debugData);
    } catch (err) {
        log.warn('VectFox: Lorebook WI injection failed', err.message || err);
    }
    return false;
}

/**
 * Dry-run the Lorebook WI pipeline for the query tester.
 * Reuses getEnabledLorebookCollections + getSemanticWorldInfoEntries — same path as
 * injectSemanticLorebook, but skips rename detection and setExtensionPrompt.
 *
 * @param {{ chat: object[], testMessage: string|null, settings: object }} opts
 * @returns {Promise<{ injectionText: string|null, entryCount: number, disabled?: boolean, noCollections?: boolean }>}
 */
export async function runLorebookWIDryRun({ chat, testMessage, settings }) {
    if (!settings?.enabled_world_info) return { injectionText: null, entryCount: 0, disabled: true };

    const depth = Math.max(1, Number(settings.world_info_query_depth || settings.query) || 3);
    const recentMessages = (chat || [])
        .filter(m => !m.is_system)
        .slice(-depth)
        .map(m => substituteParams((m.mes || '').toString()));

    const trimmedTest = testMessage ? substituteParams(String(testMessage)).trim() : '';
    if (!recentMessages.length && !trimmedTest) return { injectionText: null, entryCount: 0 };

    const triggerMessages = trimmedTest ? [...recentMessages, trimmedTest] : recentMessages;
    const queryMessages = recentMessages.length ? recentMessages : [trimmedTest];

    const lorebookCollections = await getEnabledLorebookCollections(settings, triggerMessages);
    if (!lorebookCollections.length) return { injectionText: null, entryCount: 0, noCollections: true };

    const topK = settings.world_info_top_k || 3;
    let semanticEntries;
    try {
        semanticEntries = await AsyncUtils.timeout(
            getSemanticWorldInfoEntries(queryMessages, [], settings, trimmedTest || null, lorebookCollections, null, {
                overfetchForLiveFilter: true,
                conditionChat: trimmedTest
                    ? [...(chat || []), { mes: trimmedTest, is_user: true, name: getContext()?.name1 || 'User' }]
                    : chat,
            }),
            RETRIEVAL_TIMEOUT_MS,
            'Lorebook WI retrieval timed out',
        );
    } catch (error) {
        log.error('VectFox: Lorebook WI dry-run retrieval error:', error.message || error);
        return { injectionText: null, entryCount: 0 };
    }
    if (!semanticEntries.length) return { injectionText: null, entryCount: 0 };

    // Same live-resolution + per-collection cap + token-budget formatting as live injection.
    const resolvedLive = await resolveLiveEntries(semanticEntries, settings);
    const liveEntries = _capPerCollection(resolvedLive, topK);
    if (!liveEntries.length) return { injectionText: null, entryCount: 0 };

    const { injectionText, count } = _formatLorebookEntries(liveEntries, settings);
    if (!count) return { injectionText: null, entryCount: 0 };

    return {
        injectionText,
        entryCount: count,
    };
}

/**
 * Initialize world info integration hooks
 * This should be called when VectFox loads
 */
export function initializeWorldInfoIntegration() {
    // Make functions available globally for ST to call
    window.VectFox_WorldInfo = {
        getSemanticEntries: getSemanticWorldInfoEntries,
        isLorebookVectorized: isLorebookVectorized,
        getVectorizationStatus: getLorebooksVectorizationStatus,
        getVectorStats: getLorebookVectorStats,
        enhanceEntriesUI: enhanceWorldInfoEntriesUI
    };

    if (event_types?.WORLD_INFO_ACTIVATED) {
        eventSource.on(event_types.WORLD_INFO_ACTIVATED, handleWorldInfoActivated);
    }
    log.lifecycle('VectFox: World Info integration hooks initialized');
}
