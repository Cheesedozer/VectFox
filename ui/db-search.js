/**
 * ============================================================================
 * VECTFOX DATABASE BROWSER — UNIFIED SEARCH MODULE
 * ============================================================================
 * Ranked Exact Text (instant, free) + Semantic AI (embedQueryOnce) search,
 * match-centered highlighting, concurrency-limited caching, auto-populated
 * result tag filters, and live sync with Chunk Visualizer edits.
 * ============================================================================
 */

import { getRequestHeaders } from "../../../../../script.js";
import {
  queryCollection,
  embedQueryOnce,
  deleteVectorItems,
} from "../core/core-vector-api.js";
import { stripKeywordTail } from "../core/chunk-assembly.js";
import { getCollectionListing } from "../core/collection-loader.js";
import {
  recommendedMinSimilarityForModel,
  getActiveEmbeddingModel,
} from "../core/presets.js";
import { log } from "../core/log.js";
import { confirmDialog } from "./popup-dialogs.js";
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
    out += `<mark class="vectfox-db-mark">${StringUtils.escapeHtml(m[0])}</mark>`;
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
 * Formats a plain-English match badge (keeping raw math in hover tooltip only).
 * @param {object} metadata
 * @param {number} rankIndex
 * @param {'exact'|'semantic'} mode
 * @returns {{ label: string, title: string, cssClass: string }}
 */
export function formatMatchScore(metadata = {}, rankIndex = 0, mode = "exact") {
  if (mode === "exact" || metadata.exactMatch) {
    if (metadata.matchField === "title") {
      return {
        label: "Title match",
        title: "Matched in entry title",
        cssClass: "vectfox-db-score-strong",
      };
    }
    if (metadata.matchField === "tag") {
      return {
        label: "Tag match",
        title: "Matched in entry keywords, characters, or aliases",
        cssClass: "vectfox-db-score-good",
      };
    }
    return {
      label: "Text match",
      title: "Matched in entry text",
      cssClass: "vectfox-db-score-normal",
    };
  }

  const rawScore = typeof metadata.score === "number" ? metadata.score : null;
  const vecScore = typeof metadata.vectorScore === "number" ? metadata.vectorScore : null;
  const txtScore = typeof metadata.textScore === "number" ? metadata.textScore : null;

  if (vecScore !== null && txtScore !== null) {
    const pct = Math.round((rawScore !== null ? rawScore : vecScore) * 100);
    const label = pct >= 75 ? `Strong (${pct}%)` : pct >= 55 ? `Good (${pct}%)` : `Match (${pct}%)`;
    return {
      label,
      title: `AI similarity ${Math.round(vecScore * 100)}% · Keyword ${Math.round(txtScore * 100)}%`,
      cssClass: pct >= 75 ? "vectfox-db-score-strong" : pct >= 55 ? "vectfox-db-score-good" : "vectfox-db-score-normal",
    };
  }

  if (metadata.nativeHybrid || (rawScore !== null && rawScore > 0 && rawScore < 0.08)) {
    const rank = rankIndex + 1;
    const label = rank <= 2 ? "Strong match" : rank <= 5 ? "Good match" : `Match #${rank}`;
    const rrfStr = rawScore !== null ? rawScore.toFixed(3) : "?";
    return {
      label,
      title: `Ranked #${rank} by hybrid meaning + keyword search (RRF ${rrfStr})`,
      cssClass: rank <= 2 ? "vectfox-db-score-strong" : rank <= 5 ? "vectfox-db-score-good" : "vectfox-db-score-normal",
    };
  }

  if (rawScore !== null) {
    const pct = Math.round(rawScore * 100);
    const label = pct >= 75 ? `Strong (${pct}%)` : pct >= 55 ? `Good (${pct}%)` : `Match (${pct}%)`;
    return {
      label,
      title: `Meaning similarity: ${pct}%`,
      cssClass: pct >= 75 ? "vectfox-db-score-strong" : pct >= 55 ? "vectfox-db-score-good" : "vectfox-db-score-normal",
    };
  }

  return {
    label: `Match #${rankIndex + 1}`,
    title: "Matched entry",
    cssClass: "vectfox-db-score-normal",
  };
}

// ============================================================================
// SEARCH CONTROLLER (UI + Cache + Live Sync)
// ============================================================================

const FETCH_CONCURRENCY = 4;

/**
 * Creates the Search controller attached to the Database Browser modal.
 */
export function createSearchController({
  getState,
  findCollectionByKey,
  openChunkVisualizer,
  onEnterSearchView,
  onExitSearchView,
}) {
  let activeResultIndex = -1;
  let eventsBound = false;

  /**
   * Fetches & caches all chunks for a collection. Cache persists across browser
   * reopens and is only invalidated per-collection on edit/delete or globally on Refresh.
   */
  async function fetchCollectionChunksCached(collection) {
    const state = getState();
    const key = collection.registryKey || collection.id;
    if (state.exactSearchCache.has(key)) {
      return state.exactSearchCache.get(key);
    }

    const response = await fetch("/api/plugins/similharity/chunks/list", {
      method: "POST",
      headers: getRequestHeaders(),
      body: JSON.stringify({
        backend: collection.backend || "vectra",
        collectionId: collection.id,
        source: collection.source || "transformers",
        model: collection.model || "",
      }),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} listing ${collection.id}`);
    }

    const data = await response.json();
    const items = data.items || data.chunks || data.results || [];
    state.exactSearchCache.set(key, items);
    return items;
  }

  function invalidateCache(collectionKey = null) {
    const state = getState();
    if (!collectionKey) {
      state.exactSearchCache.clear();
    } else {
      state.exactSearchCache.delete(collectionKey);
    }
  }

  function populateScopeDropdown() {
    const state = getState();
    const $select = $("#vectfox_search_scope");
    if (!$select.length) return;
    const prev = $select.val() || state.searchScope || "enabled";

    $select.find('optgroup[data-dynamic="collections"]').remove();
    if (state.collections.length > 0) {
      const opts = state.collections
        .map((c) => {
          const key = c.registryKey || c.id;
          const label = `${c.name || c.id} (${c.chunkCount ?? 0})`;
          return `<option value="collection:${StringUtils.escapeHtml(key)}">${StringUtils.escapeHtml(label)}</option>`;
        })
        .join("");
      $select.append(
        `<optgroup data-dynamic="collections" label="Specific Collection">${opts}</optgroup>`,
      );
    }

    const escapedPrev =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(prev)
        : prev.replace(/"/g, '\\"');
    if ($select.find(`option[value="${escapedPrev}"]`).length) {
      $select.val(prev);
    } else {
      $select.val("enabled");
      state.searchScope = "enabled";
    }
  }

  /**
   * Single source of truth for scoped search targets — uses `state.collections`
   * directly (already persona-filtered by `_applyPersonaVisibility()`).
   */
  function getTargetCollections(scopeOverride = null) {
    const state = getState();
    const scope =
      scopeOverride ||
      $("#vectfox_search_scope").val() ||
      state.searchScope ||
      "enabled";
    const list = [...(state.collections || [])];

    if (scope.startsWith("collection:")) {
      const targetKey = scope.slice("collection:".length);
      return list.filter(
        (c) => (c.registryKey || c.id) === targetKey || c.id === targetKey,
      );
    }
    if (scope === "enabled") {
      return list.filter((c) => c.enabled);
    }
    if (scope === "active_chat") {
      const listing = getCollectionListing(state.settings || {});
      const activeKeys = new Set(
        listing.filter((e) => e.isActive).map((e) => e.registryKey || e.collectionId),
      );
      return list.filter(
        (c) => activeKeys.has(c.registryKey || c.id) || activeKeys.has(c.id),
      );
    }
    if (scope === "wikis_docs") {
      const types = new Set([
        "wiki",
        "url",
        "document",
        "doc",
        "file",
        "paste",
        "youtube",
        "select",
        "current",
      ]);
      return list.filter((c) => types.has(c.type));
    }
    if (scope === "lorebooks") {
      return list.filter((c) => c.type === "lorebook");
    }
    if (scope === "chats") {
      const types = new Set(["chat", "event", "archive_event"]);
      return list.filter((c) => types.has(c.type));
    }
    return list; // 'all'
  }

  function _resolveSemanticThreshold() {
    const state = getState();
    const raw = ($("#vectfox_search_threshold").val() ?? "").toString().trim();
    if (raw === "" || raw.toLowerCase() === "auto") {
      const model = getActiveEmbeddingModel(state.settings || {});
      // Use a slightly gentler floor for exploratory search (-0.08 from retrieval floor)
      const rec = recommendedMinSimilarityForModel(model);
      return rec > 0 ? Math.max(0.25, Math.round((rec - 0.08) * 100) / 100) : 0;
    }
    const num = parseFloat(raw);
    return Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 0;
  }

  async function performSearch(modeOverride = null, { scopeOverride = null } = {}) {
    const state = getState();
    const mode = modeOverride || state.searchMode || "exact";
    state.searchMode = mode;

    const query = ($("#vectfox_unified_search").val() || "").trim();
    const activeTags = [...(state.activeResultTags || [])];

    if (!query && !(mode === "exact" && activeTags.length > 0)) {
      toastr.info("Type a name, character, or phrase to search entries", "VectFox");
      $("#vectfox_unified_search").focus();
      return;
    }

    if (scopeOverride) {
      state.searchScope = scopeOverride;
      $("#vectfox_search_scope").val(scopeOverride);
    }

    onEnterSearchView();

    const topK = Math.max(
      1,
      Math.min(100, parseInt($("#vectfox_search_topk").val(), 10) || 10),
    );
    const threshold = mode === "semantic" ? _resolveSemanticThreshold() : 0;
    const targetCollections = getTargetCollections();

    if (targetCollections.length === 0) {
      state.searchResults = {};
      state.lastSearchQuery = query;
      $("#vectfox_search_results").html(`
        <div class="vectfox-db-empty">
          <i class="fa-solid fa-magnifying-glass vectfox-db-empty-icon"></i>
          <p>No collections match the current search scope.</p>
          <div class="vectfox-db-empty-actions">
            <button type="button" class="vectfox-db-btn" data-search-action="search-all-scope">
              <i class="fa-solid fa-layer-group"></i> Search all collections (including paused)
            </button>
          </div>
        </div>
      `);
      _bindEmptyActionHandlers();
      return;
    }

    state.isSearching = true;
    state.lastSearchQuery = query;
    state.activeResultTags = [];
    activeResultIndex = -1;

    const $exactBtn = $("#vectfox_search_exact_btn");
    const $aiBtn = $("#vectfox_search_ai_btn");
    $exactBtn.prop("disabled", true);
    $aiBtn.prop("disabled", true);

    const $results = $("#vectfox_search_results");
    $results.html(`
      <div class="vectfox-db-loading">
        <i class="fa-solid fa-spinner fa-spin"></i>
        <span id="vectfox_search_progress_text">
          ${mode === "exact" ? "Searching" : "Searching by meaning across"} ${targetCollections.length} collection${targetCollections.length === 1 ? "" : "s"}…
        </span>
      </div>
    `);

    try {
      const results = {};
      let completed = 0;

      if (mode === "exact") {
        await runWithConcurrency(targetCollections, FETCH_CONCURRENCY, async (collection) => {
          try {
            const items = await fetchCollectionChunksCached(collection);
            const { matches, totalMatches } = filterAndRankExactItems(
              items,
              query,
              activeTags,
              topK,
            );
            if (matches.length > 0) {
              const key = collection.registryKey || collection.id;
              results[key] = {
                hashes: matches.map((m) => m.item.hash),
                metadata: matches.map((m) => ({
                  ...(m.item.metadata || {}),
                  text: m.item.text || m.item.metadata?.text || "",
                  exactMatch: true,
                  matchScore: m.score,
                  matchField: m.matchField,
                })),
                totalMatches,
                collection,
                mode: "exact",
              };
            }
          } catch (err) {
            log.warn(`VectFox: Exact search failed on ${collection.id}:`, err?.message || err);
          } finally {
            completed++;
            $("#vectfox_search_progress_text").text(
              `Searching collections… (${completed}/${targetCollections.length})`,
            );
          }
        });
      } else {
        const sharedQueryVector = await embedQueryOnce(query, state.settings);

        await runWithConcurrency(targetCollections, FETCH_CONCURRENCY, async (collection) => {
          try {
            const key = collection.registryKey || collection.id;
            const queryOpts = {
              ...(sharedQueryVector ? { queryVector: sharedQueryVector } : {}),
              ...(threshold > 0 ? { minSimilarity: threshold } : {}),
            };
            const res = await queryCollection(key, query, topK, state.settings, queryOpts);
            const items = res?.items || [];
            const hashes = [];
            const metas = [];
            for (const item of items) {
              const score = Number(item.score ?? 0);
              const cosineApplied =
                item.cosineFloorApplied === true ||
                item.metadata?.cosineFloorApplied === true;
              const isNativeRrf = Boolean(
                item.nativeHybrid || item.metadata?.nativeHybrid || item.hybridSearch,
              );
              if (threshold > 0 && !cosineApplied) {
                const comparable =
                  typeof item.vectorScore === "number" ? item.vectorScore : score;
                if (
                  !(isNativeRrf && comparable <= 0.05 && threshold > 0.1) &&
                  comparable < threshold
                ) {
                  continue;
                }
              }
              hashes.push(item.hash);
              metas.push({
                ...(item.metadata || {}),
                text: item.text || item.metadata?.text || "",
                score: item.score,
                vectorScore: item.vectorScore,
                textScore: item.textScore,
                hybridSearch: item.hybridSearch || item.metadata?.hybridSearch,
                nativeHybrid: item.nativeHybrid || item.metadata?.nativeHybrid,
                cosineFloorApplied: cosineApplied,
              });
            }
            if (hashes.length > 0) {
              results[key] = {
                hashes,
                metadata: metas,
                totalMatches: hashes.length,
                collection,
                mode: "semantic",
              };
            }
          } catch (err) {
            log.warn(`VectFox: Semantic search failed on ${collection.id}:`, err?.message || err);
          } finally {
            completed++;
            $("#vectfox_search_progress_text").text(
              `Searching by meaning… (${completed}/${targetCollections.length})`,
            );
          }
        });
      }

      state.searchResults = results;
      state.availableResultTags = extractResultTags(results, 15);
      renderResults();
    } catch (error) {
      console.error("VectFox: Search failed", error);
      $results.html(`
        <div class="vectfox-db-error">
          <i class="fa-solid fa-circle-exclamation"></i>
          <div>
            <strong>Search failed</strong>
            <p>${StringUtils.escapeHtml(error.message || String(error))}</p>
            <button type="button" class="vectfox-db-btn" data-search-action="retry">
              <i class="fa-solid fa-rotate-right"></i> Retry
            </button>
          </div>
        </div>
      `);
      _bindEmptyActionHandlers();
    } finally {
      state.isSearching = false;
      $exactBtn.prop("disabled", false);
      $aiBtn.prop("disabled", false);
    }
  }

  function _filterResultsByActiveTags(results) {
    const state = getState();
    const activeTags = state.activeResultTags || [];
    if (activeTags.length === 0) return results;

    const filtered = {};
    for (const [key, colRes] of Object.entries(results || {})) {
      const hashes = [];
      const metadata = [];
      for (let i = 0; i < (colRes.hashes || []).length; i++) {
        const m = colRes.metadata?.[i] || {};
        if (matchesKeywordFilters(m, activeTags)) {
          hashes.push(colRes.hashes[i]);
          metadata.push(m);
        }
      }
      if (hashes.length > 0) {
        filtered[key] = { ...colRes, hashes, metadata };
      }
    }
    return filtered;
  }

  function _renderResultCard(entry, queryTerms, showCollectionBadge) {
    const { collectionKey, collectionName, hash, metadata, rankIndex, mode } = entry;
    const rawText = metadata.text || `[Entry #${hash}]`;
    const { snippetHtml, fullHtml, needsExpand } = buildHighlightedSnippet(
      rawText,
      queryTerms,
      260,
    );

    const rawTitle =
      metadata.name ||
      metadata.entryName ||
      metadata.pageTitle ||
      (metadata.eventbase
        ? `[${metadata.event_type || "EVENT"}]${metadata.DateTime ? ` ${metadata.DateTime}` : ""}${metadata.source_window_end != null ? ` (Msg ${metadata.source_window_end})` : ""}`
        : "");
    const titleHtml = rawTitle ? highlightEscapedText(rawTitle, queryTerms) : "";

    const badge = formatMatchScore(metadata, rankIndex, mode);
    const safeKey = StringUtils.escapeHtml(collectionKey);
    const safeHash = StringUtils.escapeHtml(String(hash));

    const chunkKeywords = (metadata.keywords || []).slice(0, 5);
    const keywordsHtml = chunkKeywords.length
      ? `<div class="vectfox-db-result-tags">${chunkKeywords
          .map((kw) => {
            const text = typeof kw === "object" ? kw?.text : kw;
            return `<span class="vectfox-db-result-tag">${StringUtils.escapeHtml(text || "")}</span>`;
          })
          .join("")}${
          (metadata.keywords || []).length > 5
            ? `<span class="vectfox-db-result-tag-more">+${metadata.keywords.length - 5}</span>`
            : ""
        }</div>`
      : "";

    return `
      <div class="vectfox-db-result-card" tabindex="0" data-collection-key="${safeKey}" data-hash="${safeHash}">
        <div class="vectfox-db-result-top">
          <button type="button" class="vectfox-db-result-title-btn vectfox-search-jump-entry"
                  data-collection-key="${safeKey}" data-hash="${safeHash}"
                  title="Open this entry to read or edit">
            ${titleHtml || `<span class="vectfox-db-result-untitled">Untitled entry</span>`}
          </button>
          <div class="vectfox-db-result-badges">
            ${
              showCollectionBadge
                ? `<span class="vectfox-db-pill vectfox-db-pill-neutral" title="${StringUtils.escapeHtml(collectionName)}"><i class="fa-solid fa-folder"></i> ${StringUtils.escapeHtml(collectionName)}</span>`
                : ""
            }
            <span class="vectfox-db-pill ${badge.cssClass}" title="${StringUtils.escapeHtml(badge.title)}">${StringUtils.escapeHtml(badge.label)}</span>
          </div>
        </div>
        <div class="vectfox-db-result-text vectfox-search-preview">${snippetHtml}</div>
        ${
          needsExpand
            ? `<div class="vectfox-db-result-text vectfox-search-full" style="display:none;">${fullHtml}</div>`
            : ""
        }
        ${keywordsHtml}
        <div class="vectfox-db-result-actions">
          ${
            needsExpand
              ? `<button type="button" class="vectfox-db-btn vectfox-db-btn-sm vectfox-search-toggle-expand">
                   <i class="fa-solid fa-chevron-down"></i> Show full
                 </button>`
              : ""
          }
          <button type="button" class="vectfox-db-btn vectfox-db-btn-sm vectfox-db-btn-primary vectfox-search-jump-entry"
                  data-collection-key="${safeKey}" data-hash="${safeHash}">
            <i class="fa-solid fa-pen-to-square"></i> Open &amp; Edit
          </button>
          <button type="button" class="vectfox-db-btn vectfox-db-btn-sm vectfox-db-btn-danger-ghost vectfox-search-delete-entry"
                  data-collection-key="${safeKey}" data-hash="${safeHash}"
                  title="Delete this entry permanently">
            <i class="fa-solid fa-trash"></i> Delete
          </button>
        </div>
      </div>
    `;
  }

  function renderResults() {
    const state = getState();
    const originalResults = state.searchResults || {};
    const filteredResults = _filterResultsByActiveTags(originalResults);
    const query = state.lastSearchQuery || "";
    const mode = state.searchMode || "exact";
    const groupMode = state.searchGroupMode || "relevance"; // 'relevance' | 'collection'
    const queryTerms = query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);

    const collectionKeys = Object.keys(filteredResults);
    const totalResults = collectionKeys.reduce(
      (sum, key) => sum + (filteredResults[key]?.hashes?.length || 0),
      0,
    );
    const originalTotal = Object.keys(originalResults).reduce(
      (sum, key) => sum + (originalResults[key]?.hashes?.length || 0),
      0,
    );
    const hasTagFilter = (state.activeResultTags || []).length > 0;

    // Header bar
    const modePill =
      mode === "exact"
        ? `<span class="vectfox-db-pill vectfox-db-pill-neutral"><i class="fa-solid fa-font"></i> Exact Text</span>`
        : `<span class="vectfox-db-pill vectfox-db-pill-accent"><i class="fa-solid fa-wand-magic-sparkles"></i> AI Meaning</span>`;

    const switchModeBtn =
      mode === "exact"
        ? `<button type="button" class="vectfox-db-btn vectfox-db-btn-sm vectfox-db-btn-accent" data-search-action="switch-semantic">
             <i class="fa-solid fa-wand-magic-sparkles"></i> Try AI meaning search
           </button>`
        : `<button type="button" class="vectfox-db-btn vectfox-db-btn-sm" data-search-action="switch-exact">
             <i class="fa-solid fa-font"></i> Switch to Exact Text
           </button>`;

    const summaryText =
      totalResults > 0
        ? `Found <strong>${totalResults}</strong> entr${totalResults === 1 ? "y" : "ies"} for "${StringUtils.escapeHtml(query)}"${hasTagFilter ? ` (filtered from ${originalTotal})` : ""}`
        : `No entries found for "${StringUtils.escapeHtml(query)}"`;

    const tags = state.availableResultTags || [];
    const tagBarHtml =
      tags.length > 0
        ? `
          <div class="vectfox-db-tag-strip">
            <span class="vectfox-db-tag-strip-label"><i class="fa-solid fa-filter"></i> Refine:</span>
            ${tags
              .map((t) => {
                const active = (state.activeResultTags || []).includes(t.text);
                return `<button type="button" class="vectfox-db-tag-chip ${active ? "active" : ""}" data-tag="${StringUtils.escapeHtml(t.text)}">
                  ${StringUtils.escapeHtml(t.text)} <small>(${t.count})</small>
                </button>`;
              })
              .join("")}
            ${
              hasTagFilter
                ? `<button type="button" class="vectfox-db-tag-clear" data-search-action="clear-tags">
                     <i class="fa-solid fa-xmark"></i> Clear
                   </button>`
                : ""
            }
          </div>
        `
        : "";

    const headerHtml = `
      <div class="vectfox-db-results-bar">
        <div class="vectfox-db-results-bar-left">
          <button type="button" class="vectfox-db-btn vectfox-db-btn-sm" data-search-action="back">
            <i class="fa-solid fa-arrow-left"></i> Collections
          </button>
          <span class="vectfox-db-results-summary">${summaryText}</span>
          ${modePill}
        </div>
        <div class="vectfox-db-results-bar-right">
          ${switchModeBtn}
          <select id="vectfox_search_group_mode" class="vectfox-db-select vectfox-db-select-sm" aria-label="Result grouping">
            <option value="relevance" ${groupMode === "relevance" ? "selected" : ""}>Sort: Best match</option>
            <option value="collection" ${groupMode === "collection" ? "selected" : ""}>Group by collection</option>
          </select>
          <button type="button" class="vectfox-db-btn vectfox-db-btn-sm" id="vectfox_search_options_toggle" aria-expanded="${state.searchOptionsOpen ? "true" : "false"}">
            <i class="fa-solid fa-sliders"></i> Options
          </button>
        </div>
      </div>
      ${tagBarHtml}
    `;

    let bodyHtml = "";

    if (totalResults === 0) {
      if (hasTagFilter) {
        bodyHtml = `
          <div class="vectfox-db-empty">
            <i class="fa-solid fa-filter-circle-xmark vectfox-db-empty-icon"></i>
            <p>No results match the selected tag filter (${originalTotal} found before filtering).</p>
            <div class="vectfox-db-empty-actions">
              <button type="button" class="vectfox-db-btn vectfox-db-btn-primary" data-search-action="clear-tags">
                <i class="fa-solid fa-xmark"></i> Clear tag filter
              </button>
            </div>
          </div>
        `;
      } else {
        bodyHtml = `
          <div class="vectfox-db-empty">
            <i class="fa-solid fa-magnifying-glass vectfox-db-empty-icon"></i>
            <p>No ${mode === "exact" ? "exact text" : "AI meaning"} matches for "${StringUtils.escapeHtml(query)}".</p>
            <small>${
              mode === "exact"
                ? "If you only remember roughly what it said, try AI meaning search — or include paused collections."
                : "Try simpler wording, lower Strictness in Options, or include paused collections."
            }</small>
            <div class="vectfox-db-empty-actions">
              ${
                mode === "exact"
                  ? `<button type="button" class="vectfox-db-btn vectfox-db-btn-primary" data-search-action="switch-semantic">
                       <i class="fa-solid fa-wand-magic-sparkles"></i> Search by meaning (AI)
                     </button>`
                  : `<button type="button" class="vectfox-db-btn vectfox-db-btn-primary" data-search-action="switch-exact">
                       <i class="fa-solid fa-font"></i> Try Exact Text
                     </button>`
              }
              ${
                state.searchScope !== "all"
                  ? `<button type="button" class="vectfox-db-btn" data-search-action="search-all-scope">
                       <i class="fa-solid fa-layer-group"></i> Include paused collections
                     </button>`
                  : ""
              }
            </div>
          </div>
        `;
      }
    } else if (groupMode === "collection") {
      for (const collectionKey of collectionKeys) {
        const colRes = filteredResults[collectionKey];
        if (!colRes?.hashes?.length) continue;
        const collection = colRes.collection || findCollectionByKey(collectionKey);
        const collectionName = collection?.name || collectionKey;
        const uniqueKey = collection?.registryKey || collection?.id || collectionKey;

        bodyHtml += `
          <div class="vectfox-db-result-group">
            <div class="vectfox-db-result-group-header">
              <i class="fa-solid fa-folder-open"></i>
              <span>${StringUtils.escapeHtml(collectionName)}</span>
              <span class="vectfox-db-result-group-count">${colRes.hashes.length} entr${colRes.hashes.length === 1 ? "y" : "ies"}</span>
            </div>
            <div class="vectfox-db-result-group-list">
              ${colRes.hashes
                .map((hash, i) =>
                  _renderResultCard(
                    {
                      collectionKey: uniqueKey,
                      collectionName,
                      hash,
                      metadata: colRes.metadata?.[i] || {},
                      rankIndex: i,
                      mode: colRes.mode,
                    },
                    queryTerms,
                    false,
                  ),
                )
                .join("")}
            </div>
          </div>
        `;
      }
    } else {
      // Flat list sorted by relevance across all collections
      const flat = [];
      for (const collectionKey of collectionKeys) {
        const colRes = filteredResults[collectionKey];
        if (!colRes?.hashes?.length) continue;
        const collection = colRes.collection || findCollectionByKey(collectionKey);
        const collectionName = collection?.name || collectionKey;
        const uniqueKey = collection?.registryKey || collection?.id || collectionKey;

        for (let i = 0; i < colRes.hashes.length; i++) {
          const meta = colRes.metadata?.[i] || {};
          const sortScore =
            colRes.mode === "exact"
              ? Number(meta.matchScore ?? 0)
              : Number(meta.vectorScore ?? meta.score ?? 1 / (i + 1));
          flat.push({
            collectionKey: uniqueKey,
            collectionName,
            hash: colRes.hashes[i],
            metadata: meta,
            rankIndex: i,
            mode: colRes.mode,
            sortScore,
          });
        }
      }
      flat.sort((a, b) => b.sortScore - a.sortScore || a.rankIndex - b.rankIndex);

      bodyHtml = `<div class="vectfox-db-result-flat-list">${flat
        .map((entry, idx) => _renderResultCard({ ...entry, rankIndex: idx }, queryTerms, true))
        .join("")}</div>`;
    }

    const $results = $("#vectfox_search_results");
    $results.html(headerHtml + `<div class="vectfox-db-results-scroll">${bodyHtml}</div>`);
    activeResultIndex = -1;
    _bindResultsInteractions();
  }

  function _bindEmptyActionHandlers() {
    const $results = $("#vectfox_search_results");
    $results.off("click.searchEmpty");
    $results.on("click.searchEmpty", "[data-search-action]", function (e) {
      e.stopPropagation();
      const action = $(this).attr("data-search-action");
      if (action === "search-all-scope") {
        performSearch(null, { scopeOverride: "all" });
      } else if (action === "retry") {
        performSearch();
      }
    });
  }

  function _bindResultsInteractions() {
    const state = getState();
    const $results = $("#vectfox_search_results");
    $results.off("click.searchResults change.searchResults");

    $results.on("click.searchResults", "[data-search-action]", function (e) {
      e.stopPropagation();
      const action = $(this).attr("data-search-action");
      if (action === "back") {
        onExitSearchView();
      } else if (action === "switch-semantic") {
        performSearch("semantic");
      } else if (action === "switch-exact") {
        performSearch("exact");
      } else if (action === "search-all-scope") {
        performSearch(null, { scopeOverride: "all" });
      } else if (action === "clear-tags") {
        state.activeResultTags = [];
        renderResults();
      }
    });

    $results.on("click.searchResults", "#vectfox_search_options_toggle", function (e) {
      e.stopPropagation();
      state.searchOptionsOpen = !state.searchOptionsOpen;
      $("#vectfox_search_options_popover").toggle(state.searchOptionsOpen);
      $(this).attr("aria-expanded", String(state.searchOptionsOpen));
    });

    $results.on("change.searchResults", "#vectfox_search_group_mode", function (e) {
      e.stopPropagation();
      state.searchGroupMode = String($(this).val() || "relevance");
      renderResults();
    });

    $results.on("click.searchResults", ".vectfox-db-tag-chip", function (e) {
      e.stopPropagation();
      const tag = String($(this).attr("data-tag") || "").toLowerCase();
      if (!tag) return;
      const list = state.activeResultTags || [];
      const idx = list.indexOf(tag);
      if (idx >= 0) list.splice(idx, 1);
      else list.push(tag);
      state.activeResultTags = list;
      renderResults();
    });

    $results.on("click.searchResults", ".vectfox-search-toggle-expand", function (e) {
      e.stopPropagation();
      const $card = $(this).closest(".vectfox-db-result-card");
      const $full = $card.find(".vectfox-search-full");
      const $prev = $card.find(".vectfox-search-preview");
      const expanded = $full.is(":visible");
      $full.toggle(!expanded);
      $prev.toggle(expanded);
      $(this).html(
        expanded
          ? '<i class="fa-solid fa-chevron-down"></i> Show full'
          : '<i class="fa-solid fa-chevron-up"></i> Collapse',
      );
    });

    $results.on("click.searchResults", ".vectfox-search-jump-entry", async function (e) {
      e.stopPropagation();
      const collectionKey = $(this).attr("data-collection-key");
      const targetHash = $(this).attr("data-hash");
      const collection = findCollectionByKey(collectionKey);
      if (!collection) {
        toastr.warning("Collection not found", "VectFox");
        return;
      }
      const cachedItems = state.exactSearchCache.get(collection.registryKey || collection.id) || null;
      await openChunkVisualizer(collection, { targetHash, cachedItems });
    });

    $results.on("click.searchResults", ".vectfox-search-delete-entry", async function (e) {
      e.stopPropagation();
      const collectionKey = $(this).attr("data-collection-key");
      const targetHash = $(this).attr("data-hash");
      const collection = findCollectionByKey(collectionKey);
      if (!collection) return;

      const ok = await confirmDialog(
        `Delete this entry from "${collection.name || collection.id}"?\n\nThis cannot be undone.`,
        { okButton: "Delete Entry", cancelButton: "Cancel" },
      );
      if (!ok) return;

      try {
        const colSettings = {
          ...state.settings,
          vector_backend: collection.backend || state.settings?.vector_backend,
        };
        await deleteVectorItems(collection.id, [targetHash], colSettings);
        handleChunkDeleted({ collectionId: collection.id, hash: targetHash });
        toastr.success("Entry deleted", "VectFox");
      } catch (err) {
        console.error("VectFox: Failed to delete search entry:", err);
        toastr.error(`Delete failed: ${err.message || err}`, "VectFox");
      }
    });
  }

  /**
   * Keeps exactSearchCache and visible Search results fresh when a chunk is
   * edited inside Chunk Visualizer (fixes DB-11 stale results bug).
   */
  function handleChunkUpdated({ collectionId, oldHash, newHash, text, metadata } = {}) {
    const state = getState();
    const targetOld = String(oldHash ?? "");
    const finalHash = newHash != null ? newHash : oldHash;

    // Update cached items in exactSearchCache
    for (const [key, items] of state.exactSearchCache.entries()) {
      const col = findCollectionByKey(key);
      if (col?.id !== collectionId && key !== collectionId) continue;
      for (const item of items) {
        if (String(item.hash) === targetOld) {
          item.hash = finalHash;
          if (typeof text === "string") item.text = text;
          item.metadata = { ...(item.metadata || {}), ...(metadata || {}), ...(typeof text === "string" ? { text } : {}) };
        }
      }
    }

    // Update live search results
    let changed = false;
    for (const [key, colRes] of Object.entries(state.searchResults || {})) {
      const col = colRes.collection || findCollectionByKey(key);
      if (col?.id !== collectionId && key !== collectionId) continue;
      const idx = (colRes.hashes || []).findIndex((h) => String(h) === targetOld);
      if (idx !== -1) {
        colRes.hashes[idx] = finalHash;
        colRes.metadata[idx] = {
          ...(colRes.metadata[idx] || {}),
          ...(metadata || {}),
          ...(typeof text === "string" ? { text } : {}),
        };
        changed = true;
      }
    }

    if (changed && state.viewMode === "search") {
      renderResults();
    }
  }

  /**
   * Removes deleted chunks from exactSearchCache and live Search results.
   */
  function handleChunkDeleted({ collectionId, hash, hashes } = {}) {
    const state = getState();
    const toRemove = new Set(
      (Array.isArray(hashes) ? hashes : [hash]).filter((h) => h != null).map(String),
    );
    if (toRemove.size === 0) return;

    for (const [key, items] of state.exactSearchCache.entries()) {
      const col = findCollectionByKey(key);
      if (col?.id !== collectionId && key !== collectionId) continue;
      const next = items.filter((it) => !toRemove.has(String(it.hash)));
      state.exactSearchCache.set(key, next);
    }

    let changed = false;
    for (const [key, colRes] of Object.entries(state.searchResults || {})) {
      const col = colRes.collection || findCollectionByKey(key);
      if (col?.id !== collectionId && key !== collectionId) continue;
      const nextHashes = [];
      const nextMeta = [];
      for (let i = 0; i < (colRes.hashes || []).length; i++) {
        if (toRemove.has(String(colRes.hashes[i]))) {
          changed = true;
          continue;
        }
        nextHashes.push(colRes.hashes[i]);
        nextMeta.push(colRes.metadata?.[i]);
      }
      if (nextHashes.length === 0) {
        delete state.searchResults[key];
      } else {
        colRes.hashes = nextHashes;
        colRes.metadata = nextMeta;
      }
    }

    if (changed && state.viewMode === "search") {
      state.availableResultTags = extractResultTags(state.searchResults, 15);
      renderResults();
    }
  }

  /**
   * Handles Up/Down/Enter keyboard navigation inside Search results.
   */
  function handleResultKeydown(e) {
    const state = getState();
    if (state.viewMode !== "search") return false;
    const $cards = $("#vectfox_search_results .vectfox-db-result-card");
    if ($cards.length === 0) return false;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      activeResultIndex = Math.min($cards.length - 1, activeResultIndex + 1);
      $cards.removeClass("vectfox-db-result-focused");
      const $target = $cards.eq(activeResultIndex).addClass("vectfox-db-result-focused");
      $target.focus();
      $target[0]?.scrollIntoView({ block: "nearest" });
      return true;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      activeResultIndex = Math.max(0, activeResultIndex - 1);
      $cards.removeClass("vectfox-db-result-focused");
      const $target = $cards.eq(activeResultIndex).addClass("vectfox-db-result-focused");
      $target.focus();
      $target[0]?.scrollIntoView({ block: "nearest" });
      return true;
    }
    if (e.key === "Enter" && $(document.activeElement).hasClass("vectfox-db-result-card")) {
      e.preventDefault();
      $(document.activeElement).find(".vectfox-search-jump-entry").first().click();
      return true;
    }
    return false;
  }

  function bindSearchEvents() {
    populateScopeDropdown();
    if (eventsBound) return;
    eventsBound = true;

    const state = getState();

    $("#vectfox_search_exact_btn")
      .off("click.dbSearch")
      .on("click.dbSearch", function (e) {
        e.stopPropagation();
        performSearch("exact");
      });

    $("#vectfox_search_ai_btn")
      .off("click.dbSearch")
      .on("click.dbSearch", function (e) {
        e.stopPropagation();
        performSearch("semantic");
      });

    $("#vectfox_search_scope")
      .off("change.dbSearch")
      .on("change.dbSearch", function () {
        state.searchScope = String($(this).val() || "enabled");
        if (state.viewMode === "search" && state.lastSearchQuery) {
          performSearch();
        }
      });

    $("#vectfox_search_topk, #vectfox_search_threshold")
      .off("change.dbSearch")
      .on("change.dbSearch", function () {
        if (state.viewMode === "search" && state.lastSearchQuery) {
          performSearch();
        }
      });

    // Listen for edits/deletes made in Chunk Visualizer
    $(document)
      .off("vectfox:chunk-updated.dbSearch vectfox:chunk-deleted.dbSearch")
      .on("vectfox:chunk-updated.dbSearch", (e) => {
        handleChunkUpdated(e.originalEvent?.detail || e.detail);
      })
      .on("vectfox:chunk-deleted.dbSearch", (e) => {
        handleChunkDeleted(e.originalEvent?.detail || e.detail);
      });
  }

  function resetEventBinding() {
    eventsBound = false;
  }

  return {
    fetchCollectionChunksCached,
    invalidateCache,
    populateScopeDropdown,
    performSearch,
    renderResults,
    bindSearchEvents,
    resetEventBinding,
    handleChunkUpdated,
    handleChunkDeleted,
    handleResultKeydown,
  };
}
