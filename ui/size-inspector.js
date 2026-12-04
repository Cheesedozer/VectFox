/**
 * ============================================================================
 * VECTFOX ENTRY SIZE CHECK (SIZE INSPECTOR)
 * ============================================================================
 * Diagnostic tool: surveys every collection on local storage + Qdrant and
 * reports per-collection entry-size distribution. Click a row to drill into
 * the largest entries, or click an entry to jump straight into the editor.
 * ============================================================================
 */

import { extension_settings } from "../../../../extensions.js";
import { loadAllCollections } from "../core/collection-loader.js";
import { buildRegistryKey } from "../core/collection-ids.js";
import { listChunks } from "../core/core-vector-api.js";
import StringUtils from "../utils/string-utils.js";

const _cache = {
  summaries: [],
  itemsByKey: new Map(),
  collectionsByKey: new Map(),
};

let _onJumpToEntry = null;
let _openerEl = null;

/**
 * Opens Entry Size Check inside a modal overlay (invoked from Tools menu).
 * @param {{ collections?: object[], onJumpToEntry?: (registryKey: string, hash: string) => void, openerEl?: HTMLElement|null }} [opts]
 */
export function openSizeInspectorModal({ collections = [], onJumpToEntry = null, openerEl = null } = {}) {
  _onJumpToEntry = onJumpToEntry;
  _openerEl = openerEl || document.activeElement;

  for (const c of collections || []) {
    if (c?.registryKey) _cache.collectionsByKey.set(c.registryKey, c);
  }

  if ($("#vectfox_size_inspector_modal").length === 0) {
    const html = `
      <div id="vectfox_size_inspector_modal" class="vectfox-modal vectfox-modal-tier-sub" role="dialog" aria-modal="true" aria-labelledby="vectfox_size_modal_title">
        <div class="vectfox-modal-content vectfox-size-modal-content">
          <div class="vectfox-modal-header">
            <h3 id="vectfox_size_modal_title"><i class="fa-solid fa-layer-group"></i> Entry Size Check</h3>
            <button type="button" class="vectfox-btn-icon" id="vectfox_size_modal_close" aria-label="Close Entry Size Check">
              <i class="fa-solid fa-xmark"></i>
            </button>
          </div>
          <div id="vectfox_size_modal_body" class="vectfox-modal-body" style="padding: 0; display: flex; flex-direction: column;"></div>
        </div>
      </div>
    `;
    $("body").append(html);

    $("#vectfox_size_modal_close").on("click", closeSizeInspectorModal);
    $("#vectfox_size_inspector_modal").on("mousedown touchstart", (e) => e.stopPropagation());
    $("#vectfox_size_inspector_modal").on("click", function (e) {
      if (e.target === this) closeSizeInspectorModal();
    });
  }

  renderSizeInspectorTab(document.getElementById("vectfox_size_modal_body"));
  $("#vectfox_size_inspector_modal").fadeIn(150);
}

export function closeSizeInspectorModal() {
  $("#vectfox_size_inspector_modal").fadeOut(150);
  if (_openerEl && typeof _openerEl.focus === "function") {
    try {
      _openerEl.focus();
    } catch {}
  }
  _openerEl = null;
}

export function isSizeInspectorOpen() {
  return $("#vectfox_size_inspector_modal").is(":visible");
}

/**
 * Renders the Entry Size Check UI into the given container. Idempotent.
 * @param {jQuery|HTMLElement} container
 */
export function renderSizeInspectorTab(container) {
  const $c = window.jQuery ? window.jQuery(container) : null;
  if (!$c || !$c.length) return;

  if ($c.find(".vectfox-size-inspector").length) {
    bindEvents();
    return;
  }

  $c.html(`
    <div class="vectfox-size-inspector">
      <div class="vectfox-size-toolbar">
        <button type="button" id="vectfox_size_scan_btn" class="vectfox-db-btn vectfox-db-btn-primary">
          <i class="fa-solid fa-magnifying-glass-chart"></i> Scan All Collections
        </button>
        <span class="vectfox-size-hint">
          Checks every collection in local and Qdrant storage to find unusually large entries that could bloat your prompt.
        </span>
      </div>

      <div id="vectfox_size_status" class="vectfox-size-status"></div>

      <div id="vectfox_size_summary_wrap" class="vectfox-size-summary-wrap" style="display:none;">
        <h4>Collections <span class="vectfox-size-sort-hint">(largest entry first — click a row to inspect)</span></h4>
        <div class="vectfox-size-table-scroll">
          <table class="vectfox-size-table" id="vectfox_size_summary_table">
            <thead>
              <tr>
                <th>Collection</th>
                <th>Storage</th>
                <th class="num">Entries</th>
                <th class="num">Max chars</th>
                <th class="num">Avg chars</th>
                <th class="num">Total KB</th>
                <th>Largest entry preview</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
      </div>

      <div id="vectfox_size_detail_wrap" class="vectfox-size-detail-wrap" style="display:none;">
        <div class="vectfox-size-detail-header">
          <button type="button" id="vectfox_size_back_btn" class="vectfox-db-btn vectfox-db-btn-sm">
            <i class="fa-solid fa-arrow-left"></i> Back to summary
          </button>
          <h4 id="vectfox_size_detail_title">Collection detail</h4>
        </div>
        <div class="vectfox-size-table-scroll">
          <table class="vectfox-size-table" id="vectfox_size_detail_table">
            <thead>
              <tr>
                <th class="num">#</th>
                <th class="num">Chars</th>
                <th>Preview</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
      </div>
    </div>
  `);

  bindEvents();
}

function bindEvents() {
  const $ = window.jQuery;
  if (!$) return;

  $("#vectfox_size_scan_btn")
    .off("click")
    .on("click", async function (e) {
      e.stopPropagation();
      e.preventDefault();
      await runScan();
    });

  $("#vectfox_size_back_btn")
    .off("click")
    .on("click", function (e) {
      e.stopPropagation();
      e.preventDefault();
      $("#vectfox_size_detail_wrap").hide();
      $("#vectfox_size_summary_wrap").show();
    });

  $("#vectfox_size_summary_table tbody")
    .off("click", "tr.clickable")
    .on("click", "tr.clickable", function () {
      const key = $(this).attr("data-key");
      if (key) showCollectionDetail(key);
    });

  $("#vectfox_size_detail_table tbody")
    .off("click", ".vectfox-size-jump-btn")
    .on("click", ".vectfox-size-jump-btn", function (e) {
      e.stopPropagation();
      const key = $(this).attr("data-key");
      const hash = $(this).attr("data-hash");
      if (_onJumpToEntry && key) {
        closeSizeInspectorModal();
        _onJumpToEntry(key, hash);
      }
    });
}

async function runScan() {
  const $ = window.jQuery;
  const $btn = $("#vectfox_size_scan_btn");
  const $status = $("#vectfox_size_status");
  const $wrap = $("#vectfox_size_summary_wrap");
  const $tbody = $("#vectfox_size_summary_table tbody");

  $btn.prop("disabled", true);
  $status.removeClass("error").text("Listing collections…");
  $wrap.hide();
  $("#vectfox_size_detail_wrap").hide();
  $tbody.empty();
  _cache.summaries = [];
  _cache.itemsByKey.clear();

  try {
    const settings = extension_settings?.vectfox;
    if (!settings) throw new Error("VectFox settings not initialized");

    const collections = await loadAllCollections(settings, false);
    $status.text(`Found ${collections.length} collection${collections.length === 1 ? "" : "s"}. Scanning entries…`);

    if (!collections.length) {
      $status.text("No collections found to scan.");
      return;
    }

    const summaries = [];
    let done = 0;

    for (const entry of collections) {
      const collectionId = entry.id;
      const backend = entry.backend || "qdrant";
      const source = entry.source || "transformers";
      const registryKey = entry.registryKey || buildRegistryKey(collectionId, backend);
      const displayName = entry.name || _cache.collectionsByKey.get(registryKey)?.name || collectionId;

      if (!collectionId) {
        done++;
        continue;
      }

      _cache.collectionsByKey.set(registryKey, entry);

      try {
        const entrySettings = { ...settings, vector_backend: backend, source };
        const data = await listChunks(collectionId, entrySettings, { limit: 5000 });
        const items = data.items || [];
        summaries.push(summarize(collectionId, displayName, backend, items, registryKey));
        _cache.itemsByKey.set(registryKey, items);
      } catch (err) {
        summaries.push({
          key: registryKey,
          collectionId,
          displayName,
          backend,
          count: 0,
          maxChars: 0,
          avgChars: 0,
          totalKB: 0,
          worstPreview: `(error: ${err.message})`,
          error: true,
        });
      }

      done++;
      $status.text(`Scanning entries… (${done}/${collections.length})`);
    }

    summaries.sort((a, b) => b.maxChars - a.maxChars);
    _cache.summaries = summaries;

    renderSummaryRows(summaries);
    $wrap.show();
    $status.text(`Done. ${summaries.length} collection${summaries.length === 1 ? "" : "s"} scanned. Click any row to see its largest entries.`);
  } catch (err) {
    console.error("[VectFox SizeInspector] scan failed", err);
    $status.addClass("error").text(`Scan failed: ${err.message}`);
  } finally {
    $btn.prop("disabled", false);
  }
}

function summarize(collectionId, displayName, backend, items, registryKey) {
  const key = registryKey || buildRegistryKey(collectionId, backend);
  const backendLabel = backend === "qdrant" ? "Qdrant" : "Local";
  if (!items.length) {
    return {
      key,
      collectionId,
      displayName,
      backend: backendLabel,
      count: 0,
      maxChars: 0,
      avgChars: 0,
      totalKB: 0,
      worstPreview: "(empty)",
    };
  }
  const sizes = items.map((it) => JSON.stringify(it.metadata || {}).length);
  const total = sizes.reduce((a, b) => a + b, 0);
  const max = Math.max(...sizes);
  const maxIdx = sizes.indexOf(max);
  const worstMeta = items[maxIdx]?.metadata || {};
  const previewSrc = worstMeta.text || worstMeta.summary || JSON.stringify(worstMeta);
  return {
    key,
    collectionId,
    displayName,
    backend: backendLabel,
    count: items.length,
    maxChars: max,
    avgChars: Math.round(total / items.length),
    totalKB: Math.round(total / 1024),
    worstPreview: String(previewSrc).slice(0, 120),
  };
}

function renderSummaryRows(rows) {
  const $tbody = window.jQuery("#vectfox_size_summary_table tbody");
  $tbody.empty();
  for (const r of rows) {
    const cls = r.error ? "error" : r.count > 0 ? "clickable" : "";
    $tbody.append(`
      <tr class="${cls}" data-key="${StringUtils.escapeHtml(r.key)}">
        <td class="collection-cell" title="${StringUtils.escapeHtml(r.displayName)} (${StringUtils.escapeHtml(r.collectionId)})">
          ${StringUtils.escapeHtml(truncateMid(r.displayName, 54))}
        </td>
        <td>${StringUtils.escapeHtml(r.backend)}</td>
        <td class="num">${r.count}</td>
        <td class="num">${r.maxChars.toLocaleString()}</td>
        <td class="num">${r.avgChars.toLocaleString()}</td>
        <td class="num">${r.totalKB.toLocaleString()}</td>
        <td class="preview-cell" title="${StringUtils.escapeHtml(r.worstPreview)}">${StringUtils.escapeHtml(r.worstPreview.slice(0, 60))}</td>
      </tr>
    `);
  }
}

function showCollectionDetail(key) {
  const $ = window.jQuery;
  const items = _cache.itemsByKey.get(key) || [];
  const summary = _cache.summaries.find((s) => s.key === key);

  $("#vectfox_size_detail_title").text(
    summary ? `${summary.displayName} — ${items.length} entries` : "Collection detail",
  );

  const $tbody = $("#vectfox_size_detail_table tbody");
  $tbody.empty();

  const rows = items.map((it, idx) => {
    const metaStr = JSON.stringify(it.metadata || {});
    const text = it.metadata?.text || it.metadata?.summary || metaStr;
    return {
      origIdx: idx,
      chars: metaStr.length,
      hash: it.hash ?? it.id ?? "",
      preview: String(text).slice(0, 200),
    };
  });
  rows.sort((a, b) => b.chars - a.chars);

  const safeKey = StringUtils.escapeHtml(key);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const safeHash = StringUtils.escapeHtml(String(r.hash));
    $tbody.append(`
      <tr>
        <td class="num">${i + 1}</td>
        <td class="num">${r.chars.toLocaleString()}</td>
        <td class="preview-cell" title="${StringUtils.escapeHtml(r.preview)}">${StringUtils.escapeHtml(r.preview.slice(0, 120))}</td>
        <td>
          ${
            _onJumpToEntry
              ? `<button type="button" class="vectfox-db-btn vectfox-db-btn-sm vectfox-size-jump-btn" data-key="${safeKey}" data-hash="${safeHash}">
                   <i class="fa-solid fa-pen-to-square"></i> Open
                 </button>`
              : `<span class="hash-cell">${safeHash}</span>`
          }
        </td>
      </tr>
    `);
  }

  $("#vectfox_size_summary_wrap").hide();
  $("#vectfox_size_detail_wrap").show();
}

function truncateMid(s, max) {
  s = String(s);
  if (s.length <= max) return s;
  const head = Math.ceil(max / 2) - 1;
  const tail = Math.floor(max / 2) - 2;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}
