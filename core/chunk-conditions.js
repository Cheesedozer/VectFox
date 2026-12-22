/**
 * ============================================================================
 * VectFox CHUNK CONDITIONS
 * ============================================================================
 * Applies the activation rules authored in the Entry Editor to retrieved
 * chunks. Shared by the ChunkBase pipeline (chat-vectorization.js) and the
 * Lorebook WI pipeline (world-info-integration.js) so both honor the same rules.
 * ============================================================================
 */

import { getContext } from '../../../../extensions.js';
import { getCurrentChatId } from '../../../../../script.js';
import { buildSearchContext, filterChunksByConditions } from './conditional-activation.js';
import { getChunkMetadata, getCharacterLockKey } from './collection-metadata.js';
import { log } from './log.js';

/**
 * Applies chunk-level conditions to filter results
 * @param {object[]} chunks Chunks with metadata
 * @param {object[]} chat Chat messages for context
 * @param {object} settings VECTFOX settings
 * @param {object} [runtimeContext] Runtime generation metadata (generationType, isGroupChat, currentCharacter, activeLorebookEntries)
 * @returns {Promise<object[]>} Filtered chunks
 */
export async function applyChunkConditions(chunks, chat, settings, runtimeContext = {}) {
    let filtered = chunks;

    // Check if any chunks have conditions (from chunk metadata)
    const chunksWithConditions = filtered.map(chunk => {
        // Backend payload is source of truth; ext_settings is the legacy fallback.
        const conditions = chunk.metadata?.conditions || getChunkMetadata(chunk.hash)?.conditions;
        if (conditions?.enabled) {
            return { ...chunk, conditions };
        }
        return chunk;
    });

    // If no chunks have conditions, return filtered
    const hasAnyConditions = chunksWithConditions.some(c => c.conditions?.enabled);
    if (!hasAnyConditions) {
        return filtered;
    }

    const stContext = getContext();
    const contextWindow = Math.max(settings.query || 3, 10);

    // Build search context for condition evaluation using live runtime metadata
    const context = buildSearchContext(chat, contextWindow, chunksWithConditions, {
        generationType: runtimeContext.generationType || 'normal',
        isGroupChat: runtimeContext.isGroupChat ?? (stContext.groupId != null),
        currentCharacter: runtimeContext.currentCharacter ?? (stContext.name2 || null),
        activeLorebookEntries: runtimeContext.activeLorebookEntries || [],
        currentChatId: runtimeContext.currentChatId ?? getCurrentChatId(),
        currentCharacterId: runtimeContext.currentCharacterId ?? getCharacterLockKey(stContext),
        activationHistory: window.VectFox_ActivationHistory || {}
    });

    // Filter chunks by their conditions (activation history is tracked after
    // limitInjectedChunks so dropped chunks do not consume cooldowns)
    const conditionFilteredChunks = filterChunksByConditions(chunksWithConditions, context);

    log.verbose(`VectFox: Chunk conditions filtered ${filtered.length} → ${conditionFilteredChunks.length}`);
    return conditionFilteredChunks;
}

/**
 * Tracks chunk activation for frequency/cooldown conditions
 * @param {number} hash Chunk hash
 * @param {number} messageCount Current message count
 */
export function trackChunkActivation(hash, messageCount) {
    if (!window.VectFox_ActivationHistory) {
        window.VectFox_ActivationHistory = {};
    }

    const history = window.VectFox_ActivationHistory[hash] || { count: 0, lastActivation: null };
    window.VectFox_ActivationHistory[hash] = {
        count: history.count + 1,
        lastActivation: messageCount
    };
}
