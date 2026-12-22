/**
 * Searching the entries of your collections, by exact words or by meaning: which collections,
 * what they return, how it ranks and how a match reads. ui/console/archive/ shows it.
 */

import { queryCollection, embedQueryOnce } from "../core/core-vector-api.js";
import { stripKeywordTail } from "../core/chunk-assembly.js";
import {
  recommendedMinSimilarityForModel,
  getActiveEmbeddingModel,
} from "../core/presets.js";
import { log } from "../core/log.js";
import { DEFAULT_STOP_WORD_SET } from "../core/stop-words.js";
import StringUtils from "../utils/string-utils.js";

// ============================================================================
// PURE HELPERS (unit-testable, zero DOM dependencies)
// ============================================================================

/**
 * Runs async `worker(item, index)` over `items` with at most `concurrency`
 * tasks in flight at once, preserving result order.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function runWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  const cap = Math.max(1, Number(concurrency) || 1);
  const results = new Array(list.length);
  let nextIndex = 0;

  async function runner() {
    while (nextIndex < list.length) {
      const idx = nextIndex++;
      results[idx] = await worker(list[idx], idx);
    }
  }

  const workers = [];
  const count = Math.min(cap, list.length);
  for (let i = 0; i < count; i++) {
    workers.push(runner());
  }
  await Promise.all(workers);
  return results;
}

/**
 * Extracts normalized searchable fields from a chunk item.
 * @param {object} item
 */
function _extractItemFields(item) {
  const m = item?.metadata || {};
  const title = String(
    m.name ||
      m.entryName ||
      m.pageTitle ||
      (m.eventbase
        ? `[${m.event_type || "EVENT"}]${m.DateTime ? ` ${m.DateTime}` : ""}${m.source_window_end != null ? ` (Msg ${m.source_window_end})` : ""}`
        : ""),
  ).trim();

  const body = stripKeywordTail(String(item?.text || m.text || ""));
  const tags = [
    ...(m.keywords || []).map((k) => (typeof k === "object" ? k?.text : k)),
    ...(m.aliases || []),
    ...(m.characters || []),
    ...(m.locations || []),
    ...(m.concepts || []),
    ...(m.open_threads || []),
  ]
    .map((s) => String(s || "").trim())
    .filter(Boolean);

  const metaExtra = [
    m.event_type || "",
    m.DateTime || "",
    String(item?.hash ?? ""),
    m.source_window_end != null ? String(m.source_window_end) : "",
  ]
    .filter(Boolean)
    .join(" ");

  return { title, body, tags, metaExtra };
}

/**
 * Scores an item for Exact Text relevance. Returns 0 if not all `terms` match.
 * Higher score = better match:
 *   - Exact title match > Title contains all terms > Tag/character/alias hit > Phrase in body > Body hit
 * @param {object} item
 * @param {string[]} terms - lowercased query tokens
 * @param {string} [fullQueryLower]
 * @returns {{ score: number, matchField: 'title'|'tag'|'body'|'all' }}
 */
export function scoreExactMatch(item, terms, fullQueryLower = "") {
  if (!terms || terms.length === 0) {
    return { score: 1, matchField: "all" };
  }

  const { title, body, tags, metaExtra } = _extractItemFields(item);
  const titleLower = title.toLowerCase();
  const bodyLower = body.toLowerCase();
  const tagsLower = tags.map((t) => t.toLowerCase());
  const tagsJoined = tagsLower.join(" ");
  const extraLower = metaExtra.toLowerCase();
  const combined = `${titleLower} ${tagsJoined} ${extraLower} ${bodyLower}`;

  for (const t of terms) {
    if (!combined.includes(t)) {
      return { score: 0, matchField: "body" };
    }
  }

  let score = 0;
  let titleHits = 0;
  let tagHits = 0;
  const full = (fullQueryLower || terms.join(" ")).trim();

  if (full && titleLower === full) {
    score += 120;
  } else if (full && titleLower.includes(full)) {
    score += 75;
  }

  for (const t of terms) {
    if (titleLower.includes(t)) {
      titleHits++;
      score += 22;
    }
    if (tagsLower.some((tag) => tag === t)) {
      tagHits++;
      score += 30;
    } else if (tagsJoined.includes(t)) {
      tagHits++;
      score += 16;
    }
    if (extraLower.includes(t)) {
      score += 10;
    }
    if (bodyLower.includes(t)) {
      score += 6;
    }
  }

  if (titleHits === terms.length && titleLower) {
    score += 25;
  }
  if (full && terms.length > 1 && bodyLower.includes(full)) {
    score += 18;
  }

  const matchField =
    titleHits === terms.length && titleLower
      ? "title"
      : tagHits > 0
        ? "tag"
        : "body";

  return { score, matchField };
}

/**
 * Checks whether a chunk item matches any of the active keyword/tag filters.
 * @param {object} itemOrMeta
 * @param {string[]} filterKeywords - lowercased non-empty filter strings
 * @returns {boolean}
 */
export function matchesKeywordFilters(itemOrMeta, filterKeywords) {
  if (!filterKeywords || filterKeywords.length === 0) return true;
  const m = itemOrMeta?.metadata ? itemOrMeta.metadata : itemOrMeta || {};
  const bag = [
    ...(m.keywords || []).map((kw) => (typeof kw === "object" ? kw?.text : kw)),
    ...(m.aliases || []),
    ...(m.characters || []),
    ...(m.locations || []),
    ...(m.concepts || []),
    m.name || "",
    m.entryName || "",
    m.pageTitle || "",
  ]
    .map((s) => String(s || "").toLowerCase())
    .filter(Boolean);

  return filterKeywords.some((fk) => bag.some((entry) => entry.includes(fk)));
}

/**
 * Filters, ranks, and caps Exact Text search items for a single collection.
 * Keyword filters are applied BEFORE the topK slice so deep matches are never
 * dropped by storage order (fixes DB-05).
 * @param {object[]} items
 * @param {string} query
 * @param {string[]} filterKeywords
 * @param {number} topK
 * @returns {{ matches: Array<{ item: object, score: number, matchField: string }>, totalMatches: number }}
 */
export function filterAndRankExactItems(items, query, filterKeywords = [], topK = 10) {
  const qLower = String(query || "").trim().toLowerCase();
  const terms = qLower
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const kwList = (filterKeywords || [])
    .map((k) => String(k || "").trim().toLowerCase())
    .filter(Boolean);

  const scored = [];
  for (let i = 0; i < (items || []).length; i++) {
    const item = items[i];
    if (kwList.length > 0 && !matchesKeywordFilters(item, kwList)) {
      continue;
    }
    const { score, matchField } = scoreExactMatch(item, terms, qLower);
    if (score <= 0) continue;
    scored.push({ item, score, matchField, order: i });
  }

  scored.sort((a, b) => b.score - a.score || a.order - b.order);

  const limit = Math.max(1, Number(topK) || 10);
  return {
    matches: scored.slice(0, limit).map(({ item, score, matchField }) => ({
      item,
      score,
      matchField,
    })),
    totalMatches: scored.length,
  };
}

/**
 * Escapes regex special characters in a literal string.
 * @param {string} s
 */
function _escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The words of a query to mark in the results. A search by meaning is often a whole sentence, so
 * punctuation and words such as "the" don't count there.
 * @param {string} query
 * @param {'semantic'|'exact'} mode
 * @returns {string[]}
 */
export function wordsToHighlight(query, mode) {
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (mode === "exact") return words;
  return words.map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter((word) => word && !DEFAULT_STOP_WORD_SET.has(word));
}

/**
 * Highlights query terms inside already-escaped HTML text.
 * Escapes first so raw HTML in chunk text can never inject markup.
 * @param {string} plainText
 * @param {string[]} terms
 * @returns {string}
 */
export function highlightEscapedText(plainText, terms = []) {
  const cleanTerms = [...new Set((terms || []).map((t) => String(t || "").trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const text = String(plainText || "");
  if (cleanTerms.length === 0 || !text) {
    return StringUtils.escapeHtml(text);
  }

  const pattern = new RegExp(`(${cleanTerms.map(_escapeRegex).join("|")})`, "gi");
  let out = "";
  let lastIdx = 0;
  let m;
  while ((m = pattern.exec(text)) !== null) {
    if (m.index > lastIdx) {
      out += StringUtils.escapeHtml(text.slice(lastIdx, m.index));
    }
    out += `<mark>${StringUtils.escapeHtml(m[0])}</mark>`;
    lastIdx = m.index + m[0].length;
    if (m[0].length === 0) pattern.lastIndex++;
  }
  if (lastIdx < text.length) {
    out += StringUtils.escapeHtml(text.slice(lastIdx));
  }
  return out;
}

/**
 * Builds a clean, match-centered preview snippet with `<mark>` highlights.
 * @param {string} rawText
 * @param {string[]} terms
 * @param {number} [maxLen=260]
 * @returns {{ snippetHtml: string, fullHtml: string, cleanBody: string, needsExpand: boolean }}
 */
export function buildHighlightedSnippet(rawText, terms = [], maxLen = 260) {
  const cleanBody = stripKeywordTail(String(rawText || ""));
  const cleanTerms = (terms || []).map((t) => String(t || "").trim().toLowerCase()).filter(Boolean);
  const needsExpand = cleanBody.length > maxLen;

  let slice = cleanBody;
  if (needsExpand) {
    const lower = cleanBody.toLowerCase();
    let firstIdx = -1;
    for (const t of cleanTerms) {
      const idx = lower.indexOf(t);
      if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
        firstIdx = idx;
      }
    }

    if (firstIdx > maxLen - 60) {
      const start = Math.max(0, firstIdx - 70);
      const end = Math.min(cleanBody.length, start + maxLen);
      slice = (start > 0 ? "…" : "") + cleanBody.slice(start, end) + (end < cleanBody.length ? "…" : "");
    } else {
      slice = cleanBody.slice(0, maxLen) + "…";
    }
  }

  return {
    snippetHtml: highlightEscapedText(slice, cleanTerms),
    fullHtml: highlightEscapedText(cleanBody, cleanTerms),
    cleanBody,
    needsExpand,
  };
}

/**
 * Auto-extracts top clickable tags/keywords/characters from current search results.
 * Eliminates the manual "Scan" button workflow.
 * @param {Record<string, { metadata?: object[] }>} results
 * @param {number} [limit=15]
 * @returns {Array<{ text: string, count: number }>}
 */
export function extractResultTags(results, limit = 15) {
  const counts = new Map();
  for (const colRes of Object.values(results || {})) {
    for (const m of colRes?.metadata || []) {
      const seenInChunk = new Set();
      const candidates = [
        ...(m.keywords || []).map((k) => (typeof k === "object" ? k?.text : k)),
        ...(m.characters || []),
        ...(m.locations || []),
      ];
      for (const raw of candidates) {
        const text = String(raw || "").trim().toLowerCase();
        if (!text || text.length > 40 || seenInChunk.has(text)) continue;
        seenInChunk.add(text);
        counts.set(text, (counts.get(text) || 0) + 1);
      }
    }
  }

  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([text, count]) => ({ text, count }));
}

/**
 * How well an entry matches, in words. The raw score goes into the tooltip only.
 * @param {object} metadata
 * @param {number} rankIndex
 * @param {'exact'|'semantic'} mode
 * @returns {{ label: string, title: string, strength: number|null }} strength is 0 to 100, or null for exact matches
 */
export function formatMatchScore(metadata = {}, rankIndex = 0, mode = "exact") {
  if (mode === "exact" || metadata.exactMatch) {
    const [label, title] = {
      title: ["Title match", "Matched in entry title"],
      tag: ["Tag match", "Matched in entry keywords, characters, or aliases"],
    }[metadata.matchField] ?? ["Text match", "Matched in entry text"];
    return { label, title, strength: null };
  }

  const rank = rankIndex + 1;
  const { score, vectorScore, textScore } = metadata;
  // 0 or none: Standard without the plugin reports no scores.
  const similarity = vectorScore || score;
  // Fused rank scores (native hybrid, or a tiny one) say nothing about similarity.
  if (metadata.nativeHybrid || (similarity > 0 && similarity < 0.08)) {
    return {
      label: rank <= 2 ? "Strong match" : rank <= 5 ? "Good match" : `Match #${rank}`,
      title: `Ranked #${rank} by hybrid meaning + keyword search (RRF ${typeof score === "number" ? score.toFixed(3) : "?"})`,
      strength: rank <= 2 ? 90 : rank <= 5 ? 65 : 40,
    };
  }

  if (!similarity) return { label: `Match #${rank}`, title: "Matched by meaning", strength: null };
  const pct = Math.max(0, Math.min(100, Math.round(similarity * 100)));
  return {
    label: `${pct >= 75 ? "Strong" : pct >= 55 ? "Good" : "Match"} (${pct}%)`,
    title: `Meaning similarity: ${pct}%${textScore ? ` · Keyword ${Math.round(textScore * 100)}%` : ""}`,
    strength: pct,
  };
}

// ============================================================================
// SEARCHING
// ============================================================================

const FETCH_CONCURRENCY = 4;

const TYPES_IN_SCOPE = {
  wikis_docs: ["wiki", "url", "document", "doc", "file", "paste", "youtube", "select", "current"],
  lorebooks: ["lorebook"],
  chats: ["chat", "event", "archive_event"],
};

/**
 * The collections a search looks in.
 * @param {object[]} collections
 * @param {string} scope 'enabled', 'all', 'active_chat', 'wikis_docs', 'lorebooks', 'chats' or 'collection:<key>'
 * @param {(collection: object) => boolean} isActiveHere
 */
export function collectionsInScope(collections, scope, isActiveHere) {
  if (scope.startsWith("collection:")) {
    const key = scope.slice("collection:".length);
    return collections.filter((c) => (c.registryKey || c.id) === key || c.id === key);
  }
  if (scope === "enabled") return collections.filter((c) => c.enabled);
  if (scope === "active_chat") return collections.filter(isActiveHere);
  const types = TYPES_IN_SCOPE[scope];
  return types ? collections.filter((c) => types.includes(c.type)) : [...collections];
}

/** @param {string} strictness What the user typed: 0 to 1, or nothing for the embedding model's own floor */
export function resolveSearchFloor(strictness, settings) {
  const raw = String(strictness ?? "").trim();
  if (raw === "" || raw.toLowerCase() === "auto") {
    // A slightly gentler floor than retrieval has, for looking around.
    const floor = recommendedMinSimilarityForModel(getActiveEmbeddingModel(settings || {}));
    return floor > 0 ? Math.max(0.25, Math.round((floor - 0.08) * 100) / 100) : 0;
  }
  const num = parseFloat(raw);
  return Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 0;
}

/** Whether a result is close enough. The floor goes out with the query too, but some backends ignore it. */
function _passesFloor({ vectorScore, cosineFloorApplied }, floor) {
  // Nothing to check without a similarity: no scores were reported, or only fused ranks (tiny).
  return cosineFloorApplied === true || !vectorScore || vectorScore <= 0.05 || vectorScore >= floor;
}

/**
 * Searches the entries of some collections.
 * @param {object} options
 * @param {'exact'|'semantic'} options.mode
 * @param {string} options.query
 * @param {object[]} options.collections
 * @param {number} options.topK Most results per collection
 * @param {number} options.floor Lowest similarity, for 'semantic'
 * @param {object} options.settings
 * @param {(collection: object) => Promise<object[]>} options.listEntries Every entry of a collection, for 'exact'
 * @param {(done: number) => void} [options.onProgress]
 * @returns {Promise<{ results: Record<string, object>, failed: object[] }>} Results by collection, and the collections that could not be searched
 */
export async function searchEntries({ mode, query, collections, topK, floor, settings, listEntries, onProgress }) {
  const results = {};
  const failed = [];
  let done = 0;
  const queryVector = mode === "semantic" ? await embedQueryOnce(query, settings) : null;

  const searchOne = async (collection) => {
    if (mode === "exact") {
      const { matches, totalMatches } = filterAndRankExactItems(await listEntries(collection), query, [], topK);
      return {
        totalMatches,
        hashes: matches.map(({ item }) => item.hash),
        metadata: matches.map(({ item, score, matchField }) => ({
          ...(item.metadata || {}),
          text: item.text || item.metadata?.text || "",
          exactMatch: true,
          matchScore: score,
          matchField,
        })),
      };
    }
    const res = await queryCollection(collection.registryKey || collection.id, query, topK, settings, {
      ...(queryVector ? { queryVector } : {}),
      minSimilarity: floor,
    });
    const found = (res?.hashes || [])
      .map((hash, i) => ({ hash, metadata: res.metadata?.[i] || {} }))
      .filter(({ metadata }) => _passesFloor(metadata, floor));
    return {
      totalMatches: found.length,
      hashes: found.map(({ hash }) => hash),
      metadata: found.map(({ metadata }) => metadata),
    };
  };

  await runWithConcurrency(collections, FETCH_CONCURRENCY, async (collection) => {
    try {
      const found = await searchOne(collection);
      if (found.hashes.length > 0) {
        results[collection.registryKey || collection.id] = { ...found, collection, mode };
      }
    } catch (err) {
      failed.push(collection);
      log.warn(`VectFox: Search failed on ${collection.id}:`, err?.message || err);
    } finally {
      onProgress?.(++done);
    }
  });
  return { results, failed };
}
