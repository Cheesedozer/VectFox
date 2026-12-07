import { porterStemmer, extractCJKTokens, getCjkTokenizerMode, CJK_TOKENIZER_MODES } from './bm25-scorer.js';
import { substituteParams } from '../../../../../script.js';
import { buildStopSet } from './stop-words.js';
import { stopLocalesForMode } from './language-modes.js';
import { log } from './log.js';

/**
 * ============================================================================
 * VectFox KEYWORD SYSTEM
 * ============================================================================
 * Keyword extraction and boosting for vector search.
 *
 * EXTRACTION LEVELS:
 *   - off: No auto-extraction, only manual/WI trigger keys
 *   - minimal: Title only (first line), max 3 keywords
 *   - balanced: Header area (first 300 chars), max 8 keywords
 *   - aggressive: Full text scan, max 15 keywords
 *
 * FREQUENCY-BASED WEIGHTING:
 *   Words that appear more often get higher weights.
 *   Formula: baseWeight + (frequency - minFreq) * 0.1
 *   Example: base 1.5x, word appears 5x (min 2) → 1.5 + (5-2)*0.1 = 1.8x
 *
 * BOOST MATH (Additive):
 *   Each keyword has a weight (e.g., 1.5x, 2.0x, 3.0x).
 *   The boost above 1.0 is added together:
 *     - "magic" (1.5x) + "divine" (2.0x) = 1 + 0.5 + 1.0 = 2.5x total boost
 *
 * @version 4.0.0
 * ============================================================================
 */

/** Extraction level configurations */
export const EXTRACTION_LEVELS = {
    off: {
        label: 'Off',
        description: 'No auto-extraction, only WI trigger keys',
        enabled: false,
    },
    minimal: {
        label: 'Minimal',
        description: 'First 1500 chars, max 5 keywords',
        enabled: true,
        headerSize: 1500,
        minFrequency: 1,
        maxKeywords: 5,
    },
    balanced: {
        label: 'Balanced',
        description: 'First 5000 chars, max 12 keywords',
        enabled: true,
        headerSize: 5000,
        minFrequency: 1,
        maxKeywords: 12,
    },
    aggressive: {
        label: 'Aggressive',
        description: 'Full text scan, max 15 keywords',
        enabled: true,
        headerSize: null, // null = full text
        minFrequency: 1,
        maxKeywords: 15,
    },
};

/** Default extraction level */
export const DEFAULT_EXTRACTION_LEVEL = 'balanced';

/** Default base weight for keywords */
export const DEFAULT_BASE_WEIGHT = 1.5;

/** Weight increment per frequency count above minimum */
const FREQUENCY_WEIGHT_INCREMENT = 0.1;

/** Maximum weight cap (prevent runaway weights) */
const MAX_KEYWORD_WEIGHT = 3.0;

/**
 * Balanced scan cap when summarization is enabled.
 * Derived from a typical English summarized chunk (~1328 chars) + 20% buffer.
 */
// for some reason, bigger value speed up retrival
const SUMMARY_BALANCED_HEADER_SIZE = 5000;

const CJK_CHAR_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u3040-\u309F\u30A0-\u30FF]/;

// Structural markup tags whose content is purely non-CJK ([User], [OOC], …).
// Brackets holding CJK (e.g. [勇者之劍]) are preserved for extractBracketTerms.
const NON_CJK_BRACKET_RE = /\[[^\]\u4E00-\u9FFF\u3040-\u30FF\u3400-\u4DBF\uF900-\uFAFF]{1,30}\]/g;

// In Japanese mode, allow a small set of high-signal 1-char tokens (mostly RPG terms)
// plus frequency-based survival to avoid losing recurring key concepts.
// In Japanese mode, allow a small set of high-signal 1-char tokens 
// (RPG, School, and Slice-of-Life terms)
// plus frequency-based survival to avoid losing recurring key concepts.
const JAPANESE_SINGLE_CHAR_ALLOWLIST = new Set([
    // RPG Original
    '剣', '刀', '弓', '槍', '盾', '魔', '王', '神', '龍', '竜', '炎', '氷', '闇', '光', '聖',
    // RPG Magic & Combat
    '雷', '水', '風', '土', '毒', '幻', '魂', '気', '斧', '杖', '鞭', '鎧', '血', '傷', '罠',
    // RPG Locations & Entities
    '城', '塔', '森', '牢', '街', '村', '扉', '橋', '鬼', '獣', '霊', '姫', '帝', '敵', '賊',
    // RPG Items
    '鍵', '薬', '宝', '本', '鏡',
    
    // School & Academics
    '寮', '塾', '席', '部', '組', '噂', '罰',
    // Romance & Drama
    '恋', '愛', '涙', '嘘', '絆',
    // SoL Locations & Events
    '駅', '家', '店', '海', '祭',
    // SoL Items, Weather & Animals
    '傘', '雨', '雪', '桜', '猫', '犬', '茶', '酒',
    // Relationships
    '友', '親', '兄', '弟', '姉', '妹'
]);

// In Traditional Chinese mode, allow a focused set of high-signal 1-char tokens
// (RPG + school + slice-of-life), plus frequency-based survival.
const TRADITIONAL_CHINESE_SINGLE_CHAR_ALLOWLIST = new Set([
    // RPG Core
    '劍', '刀', '弓', '槍', '盾', '魔', '王', '神', '龍', '炎', '冰', '闇', '光', '聖',
    // RPG Combat & Elements
    '雷', '水', '風', '土', '毒', '幻', '魂', '氣', '斧', '杖', '鞭', '鎧', '血', '傷', '陣',
    // RPG Places & Entities
    '城', '塔', '森', '牢', '街', '村', '門', '橋', '鬼', '獸', '靈', '姬', '帝', '敵', '賊',
    // RPG Items
    '鑰', '藥', '寶', '書', '鏡',

    // School & Academics
    '班', '組', '課', '部', '社', '室', '寮', '罰',
    // Romance & Drama
    '戀', '愛', '淚', '謊', '絆',
    // SoL Locations & Events
    '家', '店', '海', '祭', '站',
    // SoL Items, Weather & Animals
    '傘', '雨', '雪', '櫻', '貓', '狗', '茶', '酒',
    // Relationships
    '友', '親', '兄', '弟', '姊', '妹',
]);

// In Simplified Chinese mode, allow a focused set of high-signal 1-char tokens
// (RPG + school + slice-of-life), plus frequency-based survival.
const SIMPLIFIED_CHINESE_SINGLE_CHAR_ALLOWLIST = new Set([
    // RPG Core
    '剑', '刀', '弓', '枪', '盾', '魔', '王', '神', '龙', '炎', '冰', '暗', '光', '圣',
    // RPG Combat & Elements
    '雷', '水', '风', '土', '毒', '幻', '魂', '气', '斧', '杖', '鞭', '铠', '血', '伤', '阵',
    // RPG Places & Entities
    '城', '塔', '森', '牢', '街', '村', '门', '桥', '鬼', '兽', '灵', '姬', '帝', '敌', '贼',
    // RPG Items
    '钥', '药', '宝', '书', '镜',

    // School & Academics
    '班', '组', '课', '部', '社', '室', '宿', '罚',
    // Romance & Drama
    '恋', '爱', '泪', '谎', '绊',
    // SoL Locations & Events
    '家', '店', '海', '祭', '站',
    // SoL Items, Weather & Animals
    '伞', '雨', '雪', '樱', '猫', '狗', '茶', '酒',
    // Relationships
    '友', '亲', '兄', '弟', '姐', '妹',
]);

function isCjkToken(token) {
    return typeof token === 'string' && CJK_CHAR_RE.test(token);
}

function shouldKeepCjkKeyword(token, frequency, isJapaneseMode, isTraditionalChineseMode, isSimplifiedChineseMode) {
    if (!isCjkToken(token)) return true;
    if (token.length >= 2) return true;
    if (isJapaneseMode) {
        if (frequency >= 2) return true;
        return JAPANESE_SINGLE_CHAR_ALLOWLIST.has(token);
    }
    if (isTraditionalChineseMode) {
        if (frequency >= 2) return true;
        return TRADITIONAL_CHINESE_SINGLE_CHAR_ALLOWLIST.has(token);
    }
    if (isSimplifiedChineseMode) {
        if (frequency >= 2) return true;
        return SIMPLIFIED_CHINESE_SINGLE_CHAR_ALLOWLIST.has(token);
    }
    return false;
}

// stem -> Map<originalWord, count> — remembers which real surface forms
// collapsed onto a stem, so the most common one can be shown instead of
// the stem itself.
function recordSurfaceForm(surfaceForms, stem, originalWord) {
    const forms = surfaceForms.get(stem);
    if (!forms) surfaceForms.set(stem, new Map([[originalWord, 1]]));
    else forms.set(originalWord, (forms.get(originalWord) || 0) + 1);
}

function resolveDisplayText(stem, surfaceForms) {
    const forms = surfaceForms.get(stem);
    if (!forms) return stem; // proper nouns / CJK / not tracked
    let bestForm = stem, bestCount = 0;
    for (const [form, count] of forms) {
        if (count > bestCount) { bestForm = form; bestCount = count; }
    }
    return bestForm;
}

function isSummarizationEnabled(settings) {
    return ['openrouter', 'vllm'].includes(String(settings?.summarize_provider || 'openrouter'));
}

function getEffectiveHeaderSize(config, level, settings) {
    if (!config?.headerSize) return null;

    // Keep existing behavior for non-summarized content.
    if (!isSummarizationEnabled(settings)) return config.headerSize;

    // Summarized text is denser and shorter; cap balanced scan to reduce noise/over-scan.
    if (level === 'balanced') {
        return Math.min(config.headerSize, SUMMARY_BALANCED_HEADER_SIZE);
    }

    return config.headerSize;
}

// Locale-union stop-word Set (allowlist deletions applied), memoized per CJK
// tokenizer mode. This part never depends on per-call settings — only `mode`
// selects it — so it's safe to build once and reuse. Extracted from
// getCombinedStopwords because that function runs PER CHUNK during bulk
// content vectorization (enrichChunks maps every chunk through it), and
// rebuilding this union from scratch each time was the actual hot-path cost:
// buildStopSet copies every locale's stop-word array (hundreds–thousands of
// entries for CJK modes) into a fresh Set on every call.
const _baseStopSetCache = new Map(); // mode -> Set

function _getBaseStopSet(mode) {
    let base = _baseStopSetCache.get(mode);
    if (base) return base;

    base = buildStopSet(stopLocalesForMode(mode));
    // Allowlists take precedence over stop words: a character explicitly kept
    // by a language allowlist must not be filtered as a stop word, regardless
    // of what the general stop-word lists say. Mode-independent, so baked
    // into the cached base rather than re-applied on every call.
    for (const c of JAPANESE_SINGLE_CHAR_ALLOWLIST) base.delete(c);
    for (const c of TRADITIONAL_CHINESE_SINGLE_CHAR_ALLOWLIST) base.delete(c);
    for (const c of SIMPLIFIED_CHINESE_SINGLE_CHAR_ALLOWLIST) base.delete(c);

    _baseStopSetCache.set(mode, base);
    return base;
}

/**
 * Get combined stopwords (default + custom from settings)
 * Processes ST macros like {{char}}, {{user}} in custom stopwords
 *
 * The returned Set MUST be treated as read-only by callers: when there are no
 * custom stopwords, this returns the shared cached base Set directly (not a
 * copy) to avoid an allocation per call — mutating it would corrupt every
 * other caller's result. Custom-stopword expansion (settings/macro-dependent,
 * so never cached) always gets a fresh cloned Set before mutating.
 *
 * @param {object} settings - VectFox settings (optional)
 * @returns {Set<string>} Combined stopwords set
 */
function getCombinedStopwords(settings = null) {
    const mode = settings?.cjk_tokenizer_mode || getCjkTokenizerMode();
    const base = _getBaseStopSet(mode);

    const customStopwordsRaw = settings?.custom_stopwords;
    if (!customStopwordsRaw || typeof customStopwordsRaw !== 'string' || !customStopwordsRaw.trim()) {
        return base;
    }

    // Custom words are settings/macro-dependent (substituteParams resolves
    // {{char}}/{{user}} against the CURRENTLY active character) — never
    // cached, and applied to a clone so the shared base stays pristine.
    const combined = new Set(base);
    const processedString = substituteParams(customStopwordsRaw).toLowerCase();
    const customWords = processedString
        .split(',')
        .map(w => w.trim())
        .filter(w => w.length > 0);

    for (const word of customWords) {
        combined.add(word);
    }

    return combined;
}

/**
 * Extract keywords from a lorebook entry
 * @param {object} entry - Lorebook entry with key array
 * @param {object} settings - VectFox settings (optional)
 * @returns {string[]} Array of keywords
 */
/**
 * Expand a single SillyTavern lorebook trigger key into clean keyword strings.
 * Handles ST regex keys like `/dragon|wyrm/i` or `/\b(fire|flame)\b/gi` by
 * extracting literal word/phrase alternatives instead of storing raw regex syntax.
 * @param {string} rawKey
 * @returns {string[]}
 */
function _normalizeLorebookKey(rawKey) {
    if (!rawKey || typeof rawKey !== 'string') return [];
    const trimmed = rawKey.trim();
    if (!trimmed) return [];

    // ST regex trigger key: /pattern/flags
    const regexMatch = trimmed.match(/^\/(.+)\/([gimsuydv]*)$/);
    if (!regexMatch) {
        return [trimmed.toLowerCase()];
    }

    const pattern = regexMatch[1]
        // Strip group openers (?:, (?=, (?!, (?<=, (?<!, (?<name> before splitting on |
        .replace(/\(\?(?:[:=!]|<[=!]|<[^>]+>)/g, '(');
    // Split alternatives and strip regex metacharacters/anchors/quantifiers/char-classes.
    return pattern
        .split('|')
        .map(part => part
            .replace(/\\[bBdDsSwW]/g, ' ')
            .replace(/\\(.)/g, '$1')
            .replace(/\[[^\]]*\]/g, ' ')
            .replace(/\{[^}]*\}/g, '')
            .replace(/[()^$*+?.]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase()
        )
        .filter(s => s.length >= 2 && /[\p{L}\p{N}]/u.test(s));
}

export function extractLorebookKeywords(entry, settings = null) {
    if (!entry) return [];

    const stopwords = getCombinedStopwords(settings);
    const keywords = [];

    const addKeys = (list) => {
        if (!Array.isArray(list)) return;
        for (const k of list) {
            for (const normalized of _normalizeLorebookKey(k)) {
                // Filter out stop words - they're too common to be useful as keywords
                // Don't stem: keys are often names/titles that should match exactly
                if (!stopwords.has(normalized) && normalized.length >= 2) {
                    keywords.push(normalized);
                }
            }
        }
    };

    // Primary keys (trigger words) and secondary keys
    addKeys(entry.key);
    addKeys(entry.keysecondary);

    return [...new Set(keywords)]; // Dedupe
}

/**
 * Extract keywords from plain text with configurable extraction level
 *
 * Returns keywords with frequency-based weights.
 * Higher frequency = higher weight (capped at MAX_KEYWORD_WEIGHT)
 *
 * @param {string} text - Text to extract from
 * @param {object} options - Extraction options
 * @param {string} options.level - Extraction level: 'off', 'minimal', 'balanced', 'aggressive'
 * @param {number} options.baseWeight - Base weight for keywords (default 1.5)
 * @returns {Array<{text: string, weight: number}>} Array of weighted keywords
 */

/**
 * Extract terms enclosed in CJK bracket markers: 【】「」『』
 * These are structural markers in Chinese/Japanese text that explicitly signal
 * named concepts — game systems, skills, titles, item names, etc.
 * Bracket-enclosed terms are treated as high-priority keywords regardless of
 * their frequency in the surrounding text.
 *
 * To extend for other bracket styles, add to the bracket character class below.
 * @param {string} text
 * @returns {string[]} Unique bracket-enclosed terms containing at least one CJK char
 */
function extractBracketTerms(text) {
    const results = [];
    // 【...】 — CJK concept/system marker (game skills, item names, system panels)
    // [...] with CJK content — ASCII square bracket concept markers (e.g. [勇者之劍])
    // 「」 and 『』 are dialogue SPEECH QUOTES — intentionally excluded.
    const bracketRe = /(?:\u3010([^\u3011\n]{2,20})\u3011|\[([^\]\n]{2,20})\])/g;
    let m;
    while ((m = bracketRe.exec(text)) !== null) {
        const inner = (m[1] ?? m[2]).trim();
        // Only include if the term contains at least one CJK character
        if (CJK_CHAR_RE.test(inner)) {
            results.push(inner);
        }
    }
    return [...new Set(results)];
}

export function extractTextKeywords(text, options = {}) {
    if (!text || typeof text !== 'string') return [];

    // Strip appended [KEYWORDS: ...] / [KEYWORD ...] tags (any case, colon optional)
    // to prevent bleed-through when the stored Qdrant text is re-processed.
    text = text.replace(/\s*\[keywords?[:\s][^\]]*\]/gi, '').trimEnd();
    // Strip structural markup tags: [User], [Character], [OOC], [location], [tag: content], etc.
    // Only strips brackets whose content is purely non-CJK (ASCII labels/formatting markers).
    // Brackets containing CJK characters (e.g. [勇者之劍]) are preserved for extractBracketTerms.
    text = text.replace(NON_CJK_BRACKET_RE, ' ').replace(/\s+/g, ' ').trim();

    const level = options.level || DEFAULT_EXTRACTION_LEVEL;
    const baseWeight = options.baseWeight || DEFAULT_BASE_WEIGHT;
    const config = EXTRACTION_LEVELS[level];
    const effectiveHeaderSize = getEffectiveHeaderSize(config, level, options.settings);

    // If extraction is disabled, return empty
    if (!config || !config.enabled) {
        return [];
    }

    const stopwords = getCombinedStopwords(options.settings);
    const cjkTokenizerMode = getCjkTokenizerMode();
    const isJapaneseMode = cjkTokenizerMode === CJK_TOKENIZER_MODES.tiny_segmenter;
    const isTraditionalChineseMode = cjkTokenizerMode === CJK_TOKENIZER_MODES.jieba_tw;
    const isSimplifiedChineseMode = cjkTokenizerMode === CJK_TOKENIZER_MODES.jieba;

    // Step 1: Clean text - remove example citations and italics
    let cleanedText = text.replace(/\([^)]+\)/g, ' '); // Remove (parenthetical citations)
    cleanedText = cleanedText.replace(/\*[^*]+\*/g, ' '); // Remove *italicized examples*
    // Strip possessive 's before tokenization (e.g., "Strovolos's" → "Strovolos")
    cleanedText = cleanedText.replace(/'s\b/g, '');

    // Step 2: Determine scan area based on level
    const scanArea = effectiveHeaderSize
        ? cleanedText.substring(0, effectiveHeaderSize)
        : cleanedText;

    // Step 2.5: Detect capitalized words (likely proper nouns/names) and ALL-CAPS acronyms
    // Match 3+ letter capitalized words (e.g. Elf, Orc, Fae, Gandalf) and 2+ letter acronyms (e.g. AI, NPC, GAMA)
    const properNouns = new Set();
    const shortProperOrAcronymTokens = [];
    const capitalizedPattern = /\b[A-Z][a-z]{2,}\b/g;
    let match;
    while ((match = capitalizedPattern.exec(scanArea)) !== null) {
        const lower = match[0].toLowerCase();
        properNouns.add(lower);
        if (lower.length === 3) shortProperOrAcronymTokens.push(lower);
    }
    const acronymPattern = /\b[A-Z][A-Z0-9]{1,11}\b/g;
    while ((match = acronymPattern.exec(scanArea)) !== null) {
        const lower = match[0].toLowerCase();
        properNouns.add(lower);
        if (lower.length < 4) shortProperOrAcronymTokens.push(lower);
    }

    // Step 3: Extract and count words (Latin + CJK words; supports Simplified + Traditional)
    const topicWords = (scanArea.toLowerCase().match(/\b[a-z]{4,}\b/g) || [])
        .concat(shortProperOrAcronymTokens)
        .concat(extractCJKTokens(scanArea));
    const wordCounts = new Map();
    const surfaceForms = new Map();

    for (const word of topicWords) {
        if (stopwords.has(word)) continue;
        // Don't stem proper nouns/names - they should match exactly
        const stemmed = properNouns.has(word) ? word : porterStemmer(word);
        wordCounts.set(stemmed, (wordCounts.get(stemmed) || 0) + 1);
        recordSurfaceForm(surfaceForms, stemmed, word);
    }

    // Step 4: Filter by minimum frequency and build weighted keywords
    const weightedKeywords = [];

    for (const [word, count] of wordCounts) {
        if (count >= config.minFrequency) {
            if (!shouldKeepCjkKeyword(word, count, isJapaneseMode, isTraditionalChineseMode, isSimplifiedChineseMode)) continue;
            // Calculate weight based on frequency
            // More occurrences = higher weight
            const frequencyBonus = (count - config.minFrequency) * FREQUENCY_WEIGHT_INCREMENT;
            const weight = Math.min(MAX_KEYWORD_WEIGHT, baseWeight + frequencyBonus);

            weightedKeywords.push({ text: resolveDisplayText(word, surfaceForms), weight, frequency: count });
        }
    }

    // Step 5: Extract compound terms (e.g., "divine/time", "time_god")
    const compoundMatches = scanArea.match(/\b\w+[/_]\w+\b/gi) || [];
    for (const compound of compoundMatches) {
        const normalized = compound.toLowerCase().replace(/[/_]/g, '_');
        if (normalized.length >= 4) {
            // Compound terms get a slight weight bonus
            weightedKeywords.push({
                text: normalized,
                weight: Math.min(MAX_KEYWORD_WEIGHT, baseWeight + 0.2),
                frequency: 1,
            });
        }
    }

    // Step 5.5: Inject bracket-enclosed terms (【...】「...」『...』) as max-priority keywords.
    // These are explicit concept markers in CJK text — game systems, skills, titles, item names.
    // They bypass minFrequency: appearing once inside brackets is an intentional author signal.
    for (const term of extractBracketTerms(scanArea)) {
        if (!stopwords.has(term)) {
            weightedKeywords.push({ text: term, weight: MAX_KEYWORD_WEIGHT, frequency: 1 });
        }
    }

    // Step 6: Sort by weight (highest first), dedupe, and limit
    const seen = new Set();
    const result = [];

    weightedKeywords.sort((a, b) => b.weight - a.weight);

    for (const kw of weightedKeywords) {
        if (!seen.has(kw.text)) {
            seen.add(kw.text);
            result.push(kw);
            if (result.length >= config.maxKeywords) break;
        }
    }

    if (result.length > 0) {
        log.trace(`[VectFox Keyword Extraction] Extracted text keywords (${level} level): [${result.map(k => `${k.text}(${k.weight.toFixed(2)}x, freq:${k.frequency})`).join(', ')}] from: "${text.substring(0, 80)}${text.length > 80 ? '...' : ''}"`);
    }

    return result;
}

/**
 * Simple string array version for backwards compatibility
 * @param {string} text - Text to extract from
 * @param {object} options - Extraction options
 * @returns {string[]} Array of keyword strings
 */
export function extractTextKeywordsSimple(text, options = {}) {
    return extractTextKeywords(text, options).map(kw => kw.text);
}

/**
 * Extract keywords from chat messages using proper noun detection
 * Finds capitalized words mid-sentence (names, places, etc.)
 *
 * @param {string} text - Chat message text
 * @param {object} options - Extraction options
 * @param {number} options.baseWeight - Base weight for keywords (default 1.5)
 * @param {number} options.maxKeywords - Maximum keywords to return (default 8)
 * @returns {Array<{text: string, weight: number}>} Array of weighted keywords
 */
export function extractChatKeywords(text, options = {}) {
    if (!text || typeof text !== 'string') return [];

    const baseWeight = options.baseWeight || DEFAULT_BASE_WEIGHT;
    const maxKeywords = options.maxKeywords || 8;
    const stopwords = getCombinedStopwords(options.settings);

    const keywords = [];
    const seen = new Set();

    // Find capitalized words that aren't at sentence start
    // Looks for capital letter followed by lowercase, not preceded by sentence-ending punctuation
    const properNounRegex = /(?<![.!?]\s*)(?<=\s|^"|^'|^\*|"|'|\*)\b([A-Z][a-z]{2,})\b/g;
    let match;

    while ((match = properNounRegex.exec(text)) !== null) {
        const word = match[1].toLowerCase();

        // Skip common words that happen to be capitalized
        if (stopwords.has(word)) continue;

        // Don't stem proper nouns - preserve names/titles exactly
        // Skip if already seen
        if (seen.has(word)) continue;
        seen.add(word);

        keywords.push({ text: word, weight: baseWeight });

        if (keywords.length >= maxKeywords) break;
    }

    // Also extract CJK words (Simplified + Traditional)
    if (keywords.length < maxKeywords) {
        for (const word of extractCJKTokens(text)) {
            if (stopwords.has(word)) continue;
            if (seen.has(word)) continue;
            seen.add(word);
            keywords.push({ text: word, weight: baseWeight });
            if (keywords.length >= maxKeywords) break;
        }
    }

    if (keywords.length > 0) {
        log.trace(`[VectFox Keyword Extraction] Extracted chat keywords: [${keywords.map(k => `${k.text}(${k.weight.toFixed(2)}x)`).join(', ')}] from text: "${text.substring(0, 80)}${text.length > 80 ? '...' : ''}"`);
    }

    return keywords;
}

/** Lowercases and reduces text to words separated by single spaces, padded with a space at each end. */
function _phraseNormalize(text) {
    const words = String(text || '')
        .toLowerCase()
        .replace(/['’]s\b/g, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
    return words ? ` ${words} ` : '';
}

/**
 * Which of a chunk's keyword tags does the query hit?
 *
 * - A one-word tag matches when it is one of the query keywords
 *   (extractChatKeywords: names written with a capital) or an acronym written
 *   in capitals in the query ("GAMA"), which extractChatKeywords does not pick up.
 * - A tag of several words ("new york", "minerva program") matches when the
 *   query contains it as a whole phrase. Comparing such a tag with the
 *   one-word query keywords could never match, which left most
 *   Auto-Reformat tags (names, aliases and multi-word keywords) unused.
 *
 * @param {string[]} chunkKeywords - The chunk's tags, lowercased
 * @param {string[]} queryKeywordTexts - Lowercased keywords extracted from the query
 * @param {string} [queryText] - The raw query; without it only one-word tags can match
 * @returns {string[]} The tags that matched, in the chunk's order, without repeats
 */
export function matchChunkKeywords(chunkKeywords, queryKeywordTexts, queryText = '', options = {}) {
    if (!Array.isArray(chunkKeywords) || chunkKeywords.length === 0) return [];
    const { matchWholeWords = false } = options || {};
    const singles = new Set(Array.isArray(queryKeywordTexts) ? queryKeywordTexts : []);
    for (const m of String(queryText || '').matchAll(/(?<![\p{L}\p{N}])\p{Lu}[\p{Lu}\p{N}]{1,11}(?![\p{L}\p{N}])/gu)) {
        singles.add(m[0].toLowerCase());
    }
    const haystack = _phraseNormalize(queryText);

    const matched = [];
    for (const raw of chunkKeywords) {
        const tag = typeof raw === 'string' ? raw.trim() : '';
        if (!tag || matched.includes(tag)) continue;
        if (singles.has(tag)) {
            matched.push(tag);
            continue;
        }
        const phrase = _phraseNormalize(tag);
        if (!haystack || !phrase) continue;
        // phrase is " a b ": more than one word means a space inside the padding.
        // When matchWholeWords is enabled (lorebook WI), single-word curated tags
        // also match as whole words in the normalized query.
        if ((phrase.trim().includes(' ') || matchWholeWords) && haystack.includes(phrase)) {
            matched.push(tag);
        }
    }
    return matched;
}

/**
 * Extract keywords using BM25/TF-IDF scoring
 * Finds the most distinctive and important words in a text by:
 * 1. Splitting text into sentences (mini-corpus)
 * 2. Calculating TF-IDF for each word
 * 3. Returning top-scoring words as keywords
 *
 * This is better than proper noun extraction because it finds
 * contextually important words, not just capitalized names.
 *
 * Respects extraction levels:
 * - minimal: First 100 chars, max 3 keywords, min freq 1
 * - balanced: First 300 chars, max 8 keywords, min freq 2
 * - aggressive: Full text, max 15 keywords, min freq 3
 *
 * @param {string} text - Text to extract keywords from
 * @param {object} options - Extraction options
 * @param {string} options.level - Extraction level: 'minimal', 'balanced', 'aggressive' (default: 'balanced')
 * @param {number} options.baseWeight - Base weight for keywords (default 1.5)
 * @param {number} options.maxKeywords - Override max keywords (uses level default if not set)
 * @param {number} options.minWordLength - Minimum word length (default 3)
 * @returns {Array<{text: string, weight: number, tfidf: number}>} Weighted keywords
 */
export function extractBM25Keywords(text, options = {}) {
    if (!text || typeof text !== 'string' || text.trim().length === 0) return [];

    // Strip appended [KEYWORDS: ...] / [KEYWORD ...] tags (any case, colon optional)
    // to prevent bleed-through when the stored Qdrant text is re-processed.
    text = text.replace(/\s*\[keywords?[:\s][^\]]*\]/gi, '').trimEnd();
    // Strip structural markup tags: [User], [Character], [OOC], [location], [tag: content], etc.
    // Only strips brackets whose content is purely non-CJK (ASCII labels/formatting markers).
    // Brackets containing CJK characters (e.g. [勇者之劍]) are preserved for extractBracketTerms.
    text = text.replace(NON_CJK_BRACKET_RE, ' ').replace(/\s+/g, ' ').trim();

    // Get extraction level config
    const level = options.level || DEFAULT_EXTRACTION_LEVEL;
    const config = EXTRACTION_LEVELS[level];
    const effectiveHeaderSize = getEffectiveHeaderSize(config, level, options.settings);

    // If extraction is disabled, return empty
    if (!config || !config.enabled) return [];

    const baseWeight = options.baseWeight || DEFAULT_BASE_WEIGHT;
    const maxKeywords = options.maxKeywords || config.maxKeywords || 8;
    const minFrequency = config.minFrequency || 1;
    const minWordLength = options.minWordLength || 3;
    const stopwords = getCombinedStopwords(options.settings);
    const cjkTokenizerMode = getCjkTokenizerMode();
    const isJapaneseMode = cjkTokenizerMode === CJK_TOKENIZER_MODES.tiny_segmenter;
    const isTraditionalChineseMode = cjkTokenizerMode === CJK_TOKENIZER_MODES.jieba_tw;
    const isSimplifiedChineseMode = cjkTokenizerMode === CJK_TOKENIZER_MODES.jieba;

    // Apply header size limit (scan area)
    let scanText = text;
    if (effectiveHeaderSize && text.length > effectiveHeaderSize) {
        // For minimal/balanced, focus on the beginning of the text
        scanText = text.substring(0, effectiveHeaderSize);
        // Try to end at a word boundary
        const lastSpace = scanText.lastIndexOf(' ');
        if (lastSpace > effectiveHeaderSize * 0.8) {
            scanText = scanText.substring(0, lastSpace);
        }
    }

    // Strip possessive 's before tokenization
    scanText = scanText.replace(/'s\b/g, '');

    // Detect capitalized words (proper nouns/names) before lowercasing
    const properNouns = new Set();
    const capitalizedPattern = /\b[A-Z][a-z]{3,}\b/g;
    let match;
    while ((match = capitalizedPattern.exec(scanText)) !== null) {
        properNouns.add(match[0].toLowerCase());
    }

    // Split into sentences (mini-corpus for IDF calculation)
    // Includes Chinese sentence-ending punctuation 。！？
    const sentences = scanText
        .split(/[.!?。！？\n]+/)
        .map(s => s.trim())
        .filter(s => s.length > 2); // Skip very short fragments (CJK sentences can be short)

    if (sentences.length === 0) {
        // Fallback: treat whole text as one sentence
        sentences.push(scanText);
    }

    // Tokenize each sentence (Latin words + CJK words; Simplified + Traditional)
    const _cjkStripReBM25 = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]/g;
    const surfaceForms = new Map();
    const tokenizeSentence = (s) => {
        const cjkTokens = extractCJKTokens(s).filter(t => !stopwords.has(t));
        const latinTokens = s
            .replace(_cjkStripReBM25, ' ')
            .toLowerCase()
            .replace(/[^\w\s'-]/g, ' ')
            .split(/\s+/)
            .filter(t => t.length >= minWordLength && !stopwords.has(t))
            .map(t => {
                // Don't stem proper nouns (names) - preserve them exactly
                if (properNouns.has(t)) return t;
                const stemmed = t.length > 3 ? porterStemmer(t) : t;
                recordSurfaceForm(surfaceForms, stemmed, t);
                return stemmed;
            });
        return [...latinTokens, ...cjkTokens];
    };

    const sentenceTokens = sentences.map(tokenizeSentence);

    // Calculate document frequency (how many sentences contain each word)
    const docFreq = new Map();
    for (const tokens of sentenceTokens) {
        const uniqueTokens = new Set(tokens);
        for (const token of uniqueTokens) {
            docFreq.set(token, (docFreq.get(token) || 0) + 1);
        }
    }

    // Calculate term frequency across entire scan area
    const allTokens = sentenceTokens.flat();
    const termFreq = new Map();
    for (const token of allTokens) {
        termFreq.set(token, (termFreq.get(token) || 0) + 1);
    }

    // Calculate TF-IDF for each unique word
    const numSentences = sentences.length;
    const tfidfScores = [];

    for (const [word, tf] of termFreq.entries()) {
        // Skip words below minimum frequency threshold
        if (tf < minFrequency) continue;
        if (!shouldKeepCjkKeyword(word, tf, isJapaneseMode, isTraditionalChineseMode, isSimplifiedChineseMode)) continue;

        const df = docFreq.get(word) || 1;

        // IDF: log((N + 1) / (df + 1)) + 1 (smoothed to avoid log(0))
        const idf = Math.log((numSentences + 1) / (df + 1)) + 1;

        // TF-IDF score
        const tfidf = tf * idf;

        // Boost for capitalized words (likely proper nouns/names)
        // Check in original text to preserve case info
        const isCapitalized = text.includes(word.charAt(0).toUpperCase() + word.slice(1));
        const capitalBoost = isCapitalized ? 1.3 : 1.0;

        tfidfScores.push({
            text: word,
            tf: tf,
            idf: idf,
            tfidf: tfidf * capitalBoost,
            isCapitalized
        });
    }

    // Inject bracket-enclosed terms (【...】「...」『...』) that aren't already scored.
    // Assign a synthetic TF-IDF score above the current maximum so they survive the
    // top-N cut even when their natural frequency is 1.
    const scoredTerms = new Set(tfidfScores.map(s => s.text));
    const currentMax = tfidfScores.reduce((max, s) => Math.max(max, s.tfidf), 0);
    const bracketBoost = currentMax * 1.5 + 10;
    for (const term of extractBracketTerms(scanText)) {
        if (!stopwords.has(term) && !scoredTerms.has(term)) {
            tfidfScores.push({ text: term, tf: 1, idf: bracketBoost, tfidf: bracketBoost, isCapitalized: false });
        }
    }

    // Sort by TF-IDF score (highest first)
    tfidfScores.sort((a, b) => b.tfidf - a.tfidf);

    // Take top N and assign weights based on relative TF-IDF
    const topWords = tfidfScores.slice(0, maxKeywords);

    if (topWords.length === 0) return [];

    const maxTfidf = topWords[0].tfidf;
    const keywords = topWords.map(w => ({
        text: resolveDisplayText(w.text, surfaceForms),
        // Weight scales from baseWeight to baseWeight + 0.5 based on TF-IDF rank
        weight: baseWeight + (w.tfidf / maxTfidf) * 0.5,
        tfidf: w.tfidf
    }));

    if (keywords.length > 0) {
        log.trace(`[VectFox BM25 Keywords] Level=${level}, scanned ${scanText.length}/${text.length} chars, ${sentences.length} sentences → [${keywords.map(k => `${k.text}(${k.weight.toFixed(2)}x)`).join(', ')}]`);
    }

    return keywords;
}

/**
 * Normalize a keyword's display text into a stem-based dedup key. Stems each
 * whitespace-separated token independently (mirrors extractBM25Keywords'
 * tokenizeSentence threshold: only stem tokens >3 chars) so multi-word
 * keywords (character names, Auto-Reformat aliases, lorebook trigger
 * phrases) aren't corrupted by treating the whole phrase as one "word".
 * CJK passes through unchanged (porterStemmer no-ops on CJK codepoints).
 * @param {string} text
 * @returns {string}
 */
export function keywordStemKey(text) {
    if (!text || typeof text !== 'string') return '';
    const trimmed = text.trim().toLowerCase();
    if (!trimmed) return '';
    return trimmed.split(/\s+/)
        .map(token => (token.length > 3 ? porterStemmer(token) : token))
        .join(' ');
}

/**
 * Dedupe a keyword list by stem, keeping the highest-weight entry per stem.
 * This lets e.g. an LLM-authored "abilities" and a heuristically stemmed
 * "abiliti" (same underlying word) collapse into one chip instead of
 * surviving as separate near-duplicates.
 * @param {Array<{text: string, weight: number}>} keywords
 * @returns {Array<{text: string, weight: number}>}
 */
export function dedupeKeywordsByStem(keywords) {
    const keywordMap = new Map();
    for (const kw of keywords) {
        const key = keywordStemKey(kw.text);
        const existing = keywordMap.get(key);
        if (!existing || kw.weight > existing.weight) keywordMap.set(key, kw);
    }
    return Array.from(keywordMap.values());
}

/**
 * Calculate overfetch amount for keyword boosting
 * We fetch more results than requested so boosted items can surface
 * @param {number} topK - Requested number of results
 * @returns {number} Amount to actually fetch
 */
export function getOverfetchAmount(topK) {
    // Fetch 2x the requested amount (min 10, max 100)
    return Math.min(100, Math.max(10, topK * 2));
}

// ============================================================================
// LOREBOOK CORPUS TF-IDF + MULTI-WORD PHRASE EXTRACTION
// ============================================================================

/**
 * Common SillyTavern lorebook / character-card boilerplate field headers.
 * Only line-leading `Label:` prefixes matching this set are stripped (keeping
 * the actual field value intact) so legitimate `Entity Name: description` lines
 * are never damaged.
 */
const TEMPLATE_FIELD_LABELS = new Set([
    // English card / worldbook template headers
    'name', 'full name', 'title', 'alias', 'aliases', 'nickname', 'nicknames',
    'age', 'gender', 'sex', 'pronouns', 'race', 'species', 'class', 'role',
    'occupation', 'job', 'rank', 'faction', 'affiliation', 'affiliations',
    'location', 'home', 'origin', 'birthplace', 'residence',
    'appearance', 'looks', 'physical description', 'visuals', 'clothing',
    'outfit', 'attire', 'height', 'build', 'eyes', 'hair',
    'personality', 'traits', 'temperament', 'demeanor', 'alignment', 'mannerisms',
    'backstory', 'background', 'history', 'lore', 'biography', 'bio',
    'description', 'overview', 'summary', 'details', 'key facts', 'info',
    'relationships', 'allies', 'enemies', 'family', 'friends', 'rivals',
    'likes', 'dislikes', 'hobbies', 'interests', 'goals', 'goal',
    'motivation', 'motivations', 'fears', 'secrets', 'secret',
    'skills', 'abilities', 'powers', 'magic', 'equipment', 'gear',
    'weapons', 'items', 'inventory', 'strengths', 'weaknesses', 'flaws',
    'quirks', 'habits', 'speech', 'voice', 'dialogue', 'quotes',
    'notes', 'trivia', 'status', 'stats', 'attributes', 'tags', 'keywords',
    'category', 'type', 'era', 'region', 'climate', 'population',
    'government', 'economy', 'culture', 'religion', 'military', 'rumors',
    'hooks', 'plot hooks',
    // CJK card template headers (Traditional / Simplified / Japanese)
    '外貌', '外觀', '外观', '性格', '背景', '簡介', '简介', '關係', '关系',
    '能力', '技能', '裝備', '装备', '弱點', '弱点', '備註', '备注',
    '設定', '设定', '年齡', '年龄', '性別', '性别', '種族', '种族',
    '職業', '职业', '外見', 'プロフィール', '概要', '特徴', '関係性',
]);

/** Leading grammar / sentence-starter words trimmed from capitalized phrase matches. */
const PHRASE_LEADING_STARTERS = new Set([
    'the', 'a', 'an', 'this', 'that', 'these', 'those',
    'when', 'while', 'where', 'whereas', 'whether', 'after', 'before', 'during',
    'since', 'although', 'though', 'however', 'once', 'here', 'there',
    'some', 'many', 'most', 'each', 'every', 'both', 'neither', 'either',
    'with', 'from', 'into', 'onto', 'over', 'under', 'because', 'despite',
    'within', 'without', 'across', 'through', 'between', 'among', 'beside',
    'behind', 'beyond', 'inside', 'outside', 'around', 'against', 'toward',
    'towards', 'upon', 'until', 'unless', 'still', 'even', 'only', 'just',
    'very', 'much', 'more', 'also', 'then', 'thus', 'therefore', 'meanwhile',
    'furthermore', 'moreover', 'instead', 'otherwise', 'perhaps', 'maybe',
    'always', 'never', 'often', 'sometimes', 'usually', 'rarely',
    'he', 'she', 'they', 'his', 'her', 'their', 'its', 'our', 'your', 'my',
    'who', 'whom', 'whose', 'what', 'which', 'why', 'how',
    'but', 'and', 'nor', 'yet', 'for', 'all', 'any', 'few', 'no', 'not',
    'one', 'two', 'three', 'first', 'second', 'third', 'last', 'next',
]);

const PHRASE_CONNECTORS = new Set(['of', 'the', 'de', 'la', 'del', 'von', 'van', 'in', 'on', 'at', 'and', '&']);

/**
 * Strip boilerplate card field labels (e.g. `Appearance:`, `- **Personality**:`,
 * `## Backstory`) while keeping all actual values intact.
 * @param {string} text
 * @returns {string}
 */
export function stripTemplateFieldLabels(text) {
    if (!text || typeof text !== 'string') return '';
    return text
        .split('\n')
        .map(line => {
            // Strip pure template markdown headings like "## Appearance" or "### Backstory"
            const headingMatch = line.match(/^\s*#{1,6}\s+(.+?)\s*$/);
            if (headingMatch) {
                const normHeading = headingMatch[1].replace(/\*+|_+/g, '').trim().toLowerCase();
                if (TEMPLATE_FIELD_LABELS.has(normHeading)) {
                    return '';
                }
                return line;
            }
            // Strip line-leading `Label:` or `- **Label**:` when Label is a known template field
            const labelMatch = line.match(/^(\s*(?:[-*•]\s+)?)(?:\*\*|__)?([^:\n：]{1,28}?)(?:\*\*|__)?\s*[:：]\s*(.*)$/);
            if (labelMatch) {
                const normLabel = labelMatch[2].replace(/\*+|_+/g, '').trim().toLowerCase();
                if (TEMPLATE_FIELD_LABELS.has(normLabel)) {
                    return labelMatch[3];
                }
            }
            return line;
        })
        .join('\n');
}

function _cleanPhraseCandidate(raw, stopwords) {
    if (!raw || typeof raw !== 'string') return null;
    let phrase = raw
        .replace(/\s*\(part\s+\d+\/\d+\)\s*$/i, '')
        .replace(/['’]s\b/g, '')
        .replace(/[^\p{L}\p{N}\s&'-]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!phrase || phrase.length < 2 || phrase.length > 48) return null;

    const lower = phrase.toLowerCase();
    if (TEMPLATE_FIELD_LABELS.has(lower)) return null;

    // CJK phrase: keep concise 2–20 char terms that aren't stopwords
    if (CJK_CHAR_RE.test(phrase)) {
        if (phrase.length < 2 || phrase.length > 20 || stopwords.has(phrase)) return null;
        return phrase;
    }

    // Latin phrase: trim leading sentence-starter words (e.g. "The Silver Spire" → "silver spire")
    const words = lower.split(/\s+/).filter(Boolean);
    while (words.length > 0 && (PHRASE_LEADING_STARTERS.has(words[0]) || PHRASE_CONNECTORS.has(words[0]))) {
        words.shift();
    }
    while (words.length > 0 && PHRASE_CONNECTORS.has(words[words.length - 1])) {
        words.pop();
    }
    if (words.length < 2 || words.length > 5) return null;

    // Require at least 2 non-stopword content tokens (excluding connectors)
    const contentWords = words.filter(w => !PHRASE_CONNECTORS.has(w) && !stopwords.has(w) && w.length >= 2);
    if (contentWords.length < 2) return null;

    const cleaned = words.join(' ');
    if (TEMPLATE_FIELD_LABELS.has(cleaned)) return null;
    return cleaned;
}

/**
 * Extract high-signal multi-word phrases and heading/bold concepts from an entry:
 *  - Markdown headings (`# Title`, `## Subheading`)
 *  - Concise bold phrases (`**Blood Moon**`, `**Aetherium Core**`)
 *  - Capitalized multi-word proper-noun entities (`Silver Spire`, `Order of Ash`, `High Inquisitor Vane`)
 *
 * @param {string} text - Raw (pre-lowercased) entry text
 * @param {Set<string>} stopwords
 * @returns {{ phrases: Map<string, { count: number, sourceBoost: number }>, headingTokens: Set<string> }}
 */
export function extractKeyPhrases(text, stopwords) {
    const phrases = new Map();
    const headingTokens = new Set();
    if (!text || typeof text !== 'string') return { phrases, headingTokens };

    const recordPhrase = (phrase, sourceBoost) => {
        if (!phrase) return;
        const prev = phrases.get(phrase);
        if (prev) {
            prev.count += 1;
            if (sourceBoost > prev.sourceBoost) prev.sourceBoost = sourceBoost;
        } else {
            phrases.set(phrase, { count: 1, sourceBoost });
        }
    };

    // 1. Markdown headings (# Title, ## Section)
    const headingRe = /^\s*#{1,6}\s+([^\n]+)$/gm;
    let m;
    while ((m = headingRe.exec(text)) !== null) {
        const rawHeading = m[1].replace(/\*+|_+/g, '').replace(/\s*\(part\s+\d+\/\d+\)\s*$/i, '').trim();
        if (!rawHeading || TEMPLATE_FIELD_LABELS.has(rawHeading.toLowerCase())) continue;

        // Collect single tokens from headings so TF-IDF gives them a title boost
        for (const tok of (rawHeading.toLowerCase().match(/\b[a-z]{3,}\b/g) || [])) {
            if (!stopwords.has(tok)) headingTokens.add(tok);
        }
        for (const tok of extractCJKTokens(rawHeading)) {
            if (!stopwords.has(tok)) headingTokens.add(tok);
        }

        const cleaned = _cleanPhraseCandidate(rawHeading, stopwords);
        if (cleaned) recordPhrase(cleaned, 1.8);
    }

    // 2. Concise bold phrases (**...** / __...__)
    const boldRe = /(?:\*\*([^*\n]{2,48})\*\*|__([^_\n]{2,48})__)/g;
    while ((m = boldRe.exec(text)) !== null) {
        const inner = (m[1] ?? m[2]).trim();
        if (!inner || /[:：.!?。！？]$/.test(inner)) continue;
        if (TEMPLATE_FIELD_LABELS.has(inner.toLowerCase())) continue;

        const cleaned = _cleanPhraseCandidate(inner, stopwords);
        if (cleaned) recordPhrase(cleaned, 1.5);
    }

    // 3. Capitalized multi-word proper-noun phrases (e.g. "Silver Spire", "Order of Ash", "High Inquisitor Vane")
    // Strip markdown bold/italic markers and parentheticals before scanning so formatting doesn't split names.
    const entityScan = stripTemplateFieldLabels(text)
        .replace(/^\s*#{1,6}\s+/gm, '')
        .replace(/\([^)]*\)/g, ' ')
        .replace(/\*+/g, '');
    const properPhraseRe = /\b([A-Z][a-z'’-]{1,}(?:(?:[ \t]+(?:of|the|de|la|del|von|van|in|on|at|and|&))*[ \t]+[A-Z][a-z'’-]{1,}){1,3})\b/g;
    while ((m = properPhraseRe.exec(entityScan)) !== null) {
        const cleaned = _cleanPhraseCandidate(m[1], stopwords);
        if (cleaned) recordPhrase(cleaned, 1.4);
    }

    return { phrases, headingTokens };
}

/**
 * Shared pre-tokenization cleaner for corpus DF and per-entry TF-IDF so both
 * passes produce identical normalized stems.
 */
function _tokenizeEntryForCorpus(rawText, stopwords, effectiveHeaderSize = null) {
    let text = String(rawText || '');
    text = text.replace(/\s*\[keywords?[:\s][^\]]*\]/gi, '').trimEnd();
    text = text.replace(NON_CJK_BRACKET_RE, ' ');
    text = stripTemplateFieldLabels(text);

    // Strip parenthetical citations and italicized examples (consistent with extractTextKeywords)
    let cleanedText = text.replace(/\([^)]+\)/g, ' ');
    cleanedText = cleanedText.replace(/\*[^*]+\*/g, ' ');
    cleanedText = cleanedText.replace(/'s\b/g, '');

    const scanArea = effectiveHeaderSize ? cleanedText.substring(0, effectiveHeaderSize) : cleanedText;

    const properNouns = new Set();
    const shortProperOrAcronymTokens = [];
    const capitalizedPattern = /\b[A-Z][a-z]{2,}\b/g;
    let match;
    while ((match = capitalizedPattern.exec(scanArea)) !== null) {
        const lower = match[0].toLowerCase();
        properNouns.add(lower);
        if (lower.length === 3) shortProperOrAcronymTokens.push(lower);
    }
    const acronymPattern = /\b[A-Z][A-Z0-9]{1,11}\b/g;
    while ((match = acronymPattern.exec(scanArea)) !== null) {
        const lower = match[0].toLowerCase();
        properNouns.add(lower);
        if (lower.length < 4) shortProperOrAcronymTokens.push(lower);
    }

    const topicWords = (scanArea.toLowerCase().match(/\b[a-z]{4,}\b/g) || [])
        .concat(shortProperOrAcronymTokens)
        .concat(extractCJKTokens(scanArea));

    const wordCounts = new Map();
    const surfaceForms = new Map();
    for (const word of topicWords) {
        if (stopwords.has(word)) continue;
        const stemmed = properNouns.has(word) ? word : porterStemmer(word);
        wordCounts.set(stemmed, (wordCounts.get(stemmed) || 0) + 1);
        recordSurfaceForm(surfaceForms, stemmed, word);
    }

    return { scanArea, wordCounts, surfaceForms, properNouns };
}

/**
 * Build book-wide / corpus-wide document frequencies across all entries of a
 * lorebook so `extractCorpusKeywords` can down-weight setting-wide terms
 * (e.g. "magic", "empire", "kingdom") and elevate entry-specific terms.
 *
 * @param {Array<string|{text?: string, content?: string, comment?: string, name?: string}>} documents
 * @param {object} [settings]
 * @returns {{ totalDocs: number, df: Map<string, number>, phraseDf: Map<string, number> }}
 */
export function buildCorpusDocumentFrequencies(documents, settings = null) {
    const df = new Map();
    const phraseDf = new Map();
    if (!Array.isArray(documents) || documents.length === 0) {
        return { totalDocs: 0, df, phraseDf };
    }

    const stopwords = getCombinedStopwords(settings);
    let totalDocs = 0;

    for (const doc of documents) {
        let raw = '';
        if (typeof doc === 'string') {
            raw = doc;
        } else if (doc && typeof doc === 'object') {
            const header = doc.comment || doc.name || doc.key?.[0] || '';
            const body = doc.text || doc.content || '';
            raw = header && !String(body).startsWith('#') ? `# ${header}\n${body}` : String(body);
        }
        if (!raw.trim()) continue;
        totalDocs++;

        const { wordCounts } = _tokenizeEntryForCorpus(raw, stopwords, null);
        for (const term of wordCounts.keys()) {
            df.set(term, (df.get(term) || 0) + 1);
        }

        const { phrases } = extractKeyPhrases(raw, stopwords);
        for (const phrase of phrases.keys()) {
            phraseDf.set(phrase, (phraseDf.get(phrase) || 0) + 1);
        }
    }

    return { totalDocs, df, phraseDf };
}

/**
 * Extract high-signal keywords from a lorebook entry using:
 *  1. Book-wide TF-IDF (suppresses setting-global words appearing across many entries)
 *  2. Multi-word proper-noun, markdown heading, and bold phrase extraction
 *  3. Boilerplate card template-label stripping (`Appearance:`, `Personality:`, etc.)
 *
 * Falls back cleanly to single-document scoring when `corpusStats` is omitted
 * or has fewer than 2 documents.
 *
 * @param {string} text - Entry text (may include leading `# Title\n`)
 * @param {object} [options]
 * @param {string} [options.level='balanced']
 * @param {number} [options.baseWeight=1.5]
 * @param {object} [options.settings]
 * @param {{ totalDocs: number, df: Map<string, number>, phraseDf?: Map<string, number> }} [options.corpusStats]
 * @param {string} [options.title]
 * @returns {Array<{text: string, weight: number, frequency?: number, tfidf?: number, isPhrase?: boolean}>}
 */
export function extractCorpusKeywords(text, options = {}) {
    if (!text || typeof text !== 'string' || !text.trim()) return [];

    const level = options.level || DEFAULT_EXTRACTION_LEVEL;
    const baseWeight = options.baseWeight || DEFAULT_BASE_WEIGHT;
    const config = EXTRACTION_LEVELS[level];
    if (!config || !config.enabled) return [];

    const effectiveHeaderSize = getEffectiveHeaderSize(config, level, options.settings);
    const stopwords = getCombinedStopwords(options.settings);
    const cjkTokenizerMode = getCjkTokenizerMode();
    const isJapaneseMode = cjkTokenizerMode === CJK_TOKENIZER_MODES.tiny_segmenter;
    const isTraditionalChineseMode = cjkTokenizerMode === CJK_TOKENIZER_MODES.jieba_tw;
    const isSimplifiedChineseMode = cjkTokenizerMode === CJK_TOKENIZER_MODES.jieba;

    const corpusStats = options.corpusStats || null;
    const totalDocs = corpusStats?.totalDocs || 0;
    const useCorpusIdf = totalDocs >= 2 && corpusStats?.df instanceof Map;

    const computeIdf = (docFreq) => {
        if (!useCorpusIdf) return 1.0;
        const safeDf = Math.max(1, docFreq || 1);
        let idf = Math.log((totalDocs + 1) / (safeDf + 1)) + 0.5;
        // Heavily suppress world-global words appearing in >50% of entries
        if (totalDocs >= 5 && (safeDf / totalDocs) > 0.5) {
            idf *= 0.25;
        }
        return idf;
    };

    // 1. Extract multi-word phrases (headings, bold concepts, capitalized entities) from raw text
    const phraseInput = effectiveHeaderSize ? text.substring(0, effectiveHeaderSize) : text;
    const { phrases, headingTokens } = extractKeyPhrases(phraseInput, stopwords);
    const titleSeedTokens = [];
    if (options.title && typeof options.title === 'string') {
        const cleanTitle = options.title.replace(/\s*\(part\s+\d+\/\d+\)\s*$/i, '').trim();
        for (const tok of (cleanTitle.toLowerCase().match(/\b[a-z]{3,}\b/g) || [])) {
            if (!stopwords.has(tok) && !TEMPLATE_FIELD_LABELS.has(tok)) {
                headingTokens.add(tok);
                titleSeedTokens.push(tok);
            }
        }
        for (const tok of extractCJKTokens(cleanTitle)) {
            if (!stopwords.has(tok) && !TEMPLATE_FIELD_LABELS.has(tok)) {
                headingTokens.add(tok);
                titleSeedTokens.push(tok);
            }
        }
        const cleanedTitlePhrase = _cleanPhraseCandidate(cleanTitle, stopwords);
        if (cleanedTitlePhrase && !phrases.has(cleanedTitlePhrase)) {
            phrases.set(cleanedTitlePhrase, { count: 1, sourceBoost: 1.8 });
        }
    }

    const phraseCandidates = [];
    for (const [phrase, info] of phrases.entries()) {
        const phraseDocFreq = corpusStats?.phraseDf?.get(phrase) ?? 1;
        const idf = computeIdf(phraseDocFreq);
        const tf = 1 + Math.log(info.count);
        phraseCandidates.push({
            text: phrase,
            score: tf * idf * info.sourceBoost,
            frequency: info.count,
            isPhrase: true,
        });
    }
    phraseCandidates.sort((a, b) => b.score - a.score);

    // 2. Single-word & CJK TF-IDF scoring
    const { scanArea, wordCounts, surfaceForms, properNouns } = _tokenizeEntryForCorpus(text, stopwords, effectiveHeaderSize);
    // When the entry title is a single word (not a multi-word phrase) and was
    // stripped from chunk text, seed it so it can still surface as a keyword tag.
    if (titleSeedTokens.length === 1) {
        const tok = titleSeedTokens[0];
        const stem = CJK_CHAR_RE.test(tok) ? tok : porterStemmer(tok);
        if (!wordCounts.has(tok) && !wordCounts.has(stem)) {
            wordCounts.set(tok, Math.max(1, config.minFrequency));
            recordSurfaceForm(surfaceForms, tok, tok);
            properNouns.add(tok);
        }
    }
    const termCandidates = [];

    for (const [stem, count] of wordCounts.entries()) {
        if (count < config.minFrequency) continue;
        if (!shouldKeepCjkKeyword(stem, count, isJapaneseMode, isTraditionalChineseMode, isSimplifiedChineseMode)) continue;

        const display = resolveDisplayText(stem, surfaceForms);
        const idf = computeIdf(corpusStats?.df?.get(stem) ?? 1);
        const tf = 1 + Math.log(count);
        const properBoost = properNouns.has(stem) || properNouns.has(display) ? 1.35 : 1.0;
        const titleBoost = (headingTokens.has(stem) || headingTokens.has(display)) ? 1.5 : 1.0;

        termCandidates.push({
            text: display,
            score: tf * idf * properBoost * titleBoost,
            frequency: count,
            isPhrase: false,
        });
    }

    // Compound terms (e.g. "divine/time", "time_flow")
    const compoundMatches = scanArea.match(/\b\w+[/_]\w+\b/gi) || [];
    for (const compound of compoundMatches) {
        const normalized = compound.toLowerCase().replace(/[/_]/g, '_');
        if (normalized.length >= 4 && !stopwords.has(normalized)) {
            termCandidates.push({
                text: normalized,
                score: computeIdf(1) * 1.2,
                frequency: 1,
                isPhrase: false,
            });
        }
    }

    termCandidates.sort((a, b) => b.score - a.score);

    // 3. CJK bracket-enclosed explicit concept markers (【...】 / [CJK]) — highest priority
    const bracketTerms = extractBracketTerms(scanArea).filter(t => !stopwords.has(t));

    // 4. Merge: bracket terms + capped multi-word phrases + top distinctive single/CJK terms
    const maxPhrases = Math.max(2, Math.floor(config.maxKeywords * 0.45));
    const selected = [];
    const seen = new Set();

    for (const term of bracketTerms) {
        if (seen.has(term)) continue;
        seen.add(term);
        selected.push({ text: term, weight: MAX_KEYWORD_WEIGHT, frequency: 1, isPhrase: false, _pinned: true });
        if (selected.length >= config.maxKeywords) break;
    }

    let phraseCount = 0;
    for (const p of phraseCandidates) {
        if (selected.length >= config.maxKeywords || phraseCount >= maxPhrases) break;
        if (seen.has(p.text)) continue;
        seen.add(p.text);
        selected.push(p);
        phraseCount++;
    }

    for (const t of termCandidates) {
        if (selected.length >= config.maxKeywords) break;
        if (seen.has(t.text)) continue;
        seen.add(t.text);
        selected.push(t);
    }

    // Normalize non-pinned scores cleanly into [baseWeight, Math.min(MAX_KEYWORD_WEIGHT, baseWeight + 0.7)]
    const unpinned = selected.filter(s => !s._pinned);
    const maxScore = unpinned.reduce((max, s) => Math.max(max, s.score || 0), 0) || 1;
    const weightSpan = Math.min(MAX_KEYWORD_WEIGHT - baseWeight, 0.7);

    const finalResults = selected.map(item => {
        if (item._pinned) {
            return { text: item.text, weight: item.weight, frequency: item.frequency };
        }
        const ratio = Math.max(0, Math.min(1, (item.score || 0) / maxScore));
        const weight = Math.min(MAX_KEYWORD_WEIGHT, Number((baseWeight + ratio * weightSpan).toFixed(2)));
        return {
            text: item.text,
            weight,
            frequency: item.frequency,
            tfidf: item.score,
            ...(item.isPhrase ? { isPhrase: true } : {}),
        };
    });

    finalResults.sort((a, b) => b.weight - a.weight);

    if (finalResults.length > 0) {
        log.trace(`[VectFox Corpus Keywords] Level=${level}, corpusN=${totalDocs} → [${finalResults.map(k => `${k.text}(${k.weight.toFixed(2)}x)`).join(', ')}]`);
    }

    return finalResults;
}


