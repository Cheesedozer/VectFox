/**
 * ============================================================================
 * VECTFOX DATABASE BROWSER — TRANSFER & MAINTENANCE DIALOGS
 * ============================================================================
 * Import (JSON/PNG), Export (JSON/PNG with real Cancel), Rename dialog,
 * Switch Embedding Model dialog, Qdrant Re-embed, and Clear Saved Source Copies.
 * ============================================================================
 */

import { esc } from "./console/form.js";
import { closeWindow, openWindow } from "./console/shell.js";
import { confirmDialog } from "./popup-dialogs.js";
import { setCollectionMeta } from "../core/collection-metadata.js";
import {
  exportCollection,
  importCollection,
  downloadExport,
  readImportFile,
  validateImportData,
  getExportInfo,
  MAX_IMPORT_FILE_BYTES,
  revectorizeCollection,
} from "../core/collection-export.js";
import { getModelFromSettings } from "../core/providers.js";
import {
  embedDataInPNG,
  extractDataFromPNG,
  downloadPNG,
  readPNGFile,
  convertToPNG,
} from "../core/png-export.js";

function _formatBytes(bytes) {
  if (!bytes) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

// ============================================================================
// IMPORT / EXPORT
// ============================================================================

export async function handleImportFile(file, { getState, refreshCollections }) {
  if (!file) return;

  if (file.size > MAX_IMPORT_FILE_BYTES) {
    const mb = (file.size / 1024 / 1024).toFixed(1);
    toastr.error(
      `File too large: ${mb} MB (max ${MAX_IMPORT_FILE_BYTES / 1024 / 1024} MB).`,
      "VectFox Import",
    );
    return;
  }

  const state = getState();
  try {
    toastr.info("Reading import file…", "VectFox");

    let data;
    if (file.type === "image/png" || file.name.toLowerCase().endsWith(".png")) {
      const pngData = await readPNGFile(file);
      data = await extractDataFromPNG(pngData);
      if (!data) {
        toastr.error("This PNG does not contain VectFox collection data.", "VectFox Import");
        return;
      }
      toastr.info("Found VectFox data in PNG!", "VectFox");
    } else {
      data = await readImportFile(file);
    }

    const info = getExportInfo(data);
    const validation = validateImportData(data, state.settings);

    if (!validation.valid) {
      toastr.error(`Invalid export file:\n${validation.errors.join("\n")}`, "VectFox Import");
      return;
    }

    let message = `Import "${info.collections[0]?.name || "collection"}"?\n\n`;
    message += `• ${info.totalChunks} entries\n`;
    message += `• ${info.totalChunksWithVectors} with saved search vectors\n`;

    if (info.embedding) {
      message += `\nEmbedding model: ${info.embedding.source} / ${info.embedding.model || "default"}\n`;
      if (info.embedding.dimension) {
        message += `Vector size: ${info.embedding.dimension}\n`;
      }
      const normBackend = (b) =>
        String(b || "standard").toLowerCase() === "vectra"
          ? "local"
          : String(b || "standard").toLowerCase();
      const srcBackend = normBackend(info.embedding.backend);
      const destBackend = normBackend(state.settings.vector_backend);
      message += `Storage: ${srcBackend} → ${destBackend}${srcBackend !== destBackend ? " (migrating)" : ""}\n`;
    }

    if (validation.warnings.length > 0) {
      message += `\nWarnings:\n`;
      validation.warnings.forEach((w) => {
        message += `• ${w}\n`;
      });
    }

    if (!validation.compatible && info.totalChunksWithVectors > 0) {
      message += `\nYour current embedding settings differ from this file.\n`;
      message += `To reuse saved vectors without re-embedding, switch your embedding settings to:\n`;
      message += `  Provider: ${info.embedding?.source || "unknown"}\n`;
      message += `  Model: ${info.embedding?.model || "default"}\n`;
      message += `\nOr click Import to re-embed all entries using your current settings.`;
    }

    const confirmed = await confirmDialog(message, {
      okButton: "Import",
      cancelButton: "Cancel",
    });
    if (!confirmed) return;

    const result = await importCollection(data, state.settings, { overwrite: true });
    if (result.success) {
      const vectorMsg = result.usedVectors ? "(reused saved vectors)" : "(re-embedded)";
      toastr.success(`Imported ${result.chunkCount} entries ${vectorMsg}`, "VectFox Import");
      await refreshCollections(true);
    }
  } catch (error) {
    const isStopped =
      error?.name === "AbortError" ||
      String(error?.message || "").toLowerCase().includes("stopped by user");
    if (isStopped) {
      toastr.info("Import stopped", "VectFox");
      await refreshCollections(false);
      return;
    }
    console.error("VectFox: Import failed", error);
    toastr.error(`Import failed: ${error.message}`, "VectFox");
  }
}

export async function exportCollectionAsJson(collection, settings) {
  try {
    toastr.info(`Exporting "${collection.name}"…`, "VectFox");
    const exportData = await exportCollection(collection.id, settings, {
      backend: collection.backend,
      source: collection.source || "transformers",
      model: collection.model || "",
    });
    downloadExport(exportData, collection.name || collection.id);
    toastr.success(
      `Exported ${exportData.stats.chunkCount} entries (${exportData.stats.chunksWithVectors} with vectors)`,
      "VectFox Export",
    );
  } catch (error) {
    console.error("VectFox: Export failed", error);
    toastr.error(`Export failed: ${error.message}`, "VectFox");
  }
}

/**
 * Starts PNG export with a proper 3-button choice so Cancel genuinely aborts (fixes DB-09).
 */
export async function startPngExport(collection, { getState, triggerImagePicker }) {
  const state = getState();
  state.pendingPngExport = {
    collectionKey: collection.registryKey || collection.id,
    collectionId: collection.id,
    backend: collection.backend,
    source: collection.source || "transformers",
    model: collection.model || "",
    collection,
  };

  let choice = null;
  try {
    const { callGenericPopup, POPUP_TYPE } = await import("../../../../popup.js");
    if (typeof callGenericPopup === "function") {
      choice = await callGenericPopup(
        `<div style="text-align:left; line-height:1.5;">
          <p><strong>Export "${esc(collection.name)}" as a shareable PNG?</strong></p>
          <p>Choose whether to embed the collection inside the default VectFox card image or pick your own image file.</p>
        </div>`,
        POPUP_TYPE.CONFIRM,
        "",
        {
          okButton: "Use Default Image",
          cancelButton: "Cancel",
          customButtons: ["Choose Custom Image"],
        },
      );
    }
  } catch {
    const ok = await confirmDialog(
      `Export "${collection.name}" as PNG using the default VectFox image?`,
      { okButton: "Use Default Image", cancelButton: "Cancel" },
    );
    choice = ok ? 1 : 0;
  }

  // 2 = Choose Custom Image, 1/true = Use Default Image, false/0/null = Cancel
  if (choice === 2) {
    triggerImagePicker();
  } else if (choice === 1 || choice === true) {
    await performPngExport(null, { getState });
  } else {
    state.pendingPngExport = null;
  }
}

export async function performPngExport(imageFile, { getState }) {
  const state = getState();
  const pending = state.pendingPngExport;
  if (!pending) {
    toastr.error("No PNG export pending", "VectFox");
    return;
  }
  state.pendingPngExport = null;

  try {
    toastr.info("Preparing PNG export…", "VectFox");
    const exportData = await exportCollection(pending.collectionId, state.settings, {
      backend: pending.backend,
      source: pending.source,
      model: pending.model,
    });

    let pngData = null;
    if (imageFile) {
      toastr.info("Converting image…", "VectFox");
      pngData = await convertToPNG(imageFile);
    }

    toastr.info("Embedding collection data into PNG…", "VectFox");
    const pngWithData = await embedDataInPNG(exportData, pngData);

    const filename = `${pending.collection.name || pending.collectionId}.vectfox`;
    downloadPNG(pngWithData, filename);

    const jsonSize = JSON.stringify(exportData).length;
    const pngSize = pngWithData.length;
    const ratio = Math.round((pngSize / jsonSize) * 100);

    toastr.success(
      `PNG export complete (${exportData.stats.chunkCount} entries, ${_formatBytes(pngSize)}, ${ratio}% of JSON)`,
      "VectFox Export",
    );
  } catch (error) {
    console.error("VectFox: PNG export failed", error);
    toastr.error(`PNG export failed: ${error.message}`, "VectFox");
  }
}

// ============================================================================
// RENAME, SWITCH MODEL
// ============================================================================

export function openRenameDialog(
  collectionKey,
  currentName,
  { findCollectionByKey, refreshCollections, openerEl = null },
) {
  const id = "vectfox_rename_modal";
  const root = openWindow({
    id,
    title: "Rename",
    subtitle: currentName || "",
    place: "collection",
    size: "small",
    closeId: "vectfox_rename_close",
    opener: openerEl ?? undefined,
    body: `<form id="vectfox_rename_form">
      <label for="vectfox_rename_input"><b>New name</b></label>
      <input type="text" class="vf-field" id="vectfox_rename_input" value="${esc(currentName)}" autocomplete="off">
      <p class="vf-note">Leave it empty to go back to the first name.</p>
    </form>`,
    footer: '<button class="vf-btn vf-btn-main" id="vectfox_rename_save" form="vectfox_rename_form">Save</button>',
  });
  const input = root.querySelector("#vectfox_rename_input");
  input.focus();
  input.select();

  root.querySelector("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const newName = input.value.trim();
    setCollectionMeta(collectionKey, { displayName: newName || null });
    const collection = findCollectionByKey(collectionKey);
    if (collection && newName) collection.name = newName;

    await closeWindow(id);
    await refreshCollections(false);
    toastr.success(newName ? `Renamed to "${esc(newName)}"` : "It has its first name again", "VectFox");
  });
}

/** For a Standard collection that was saved with several embedding models: which of the versions to use. */
export function openModelSwitcher(collection, { renderCollections, invalidateSearchCache, openerEl = null }) {
  const id = "vectfox_model_switcher_modal";
  const models = collection.models || [];
  const root = openWindow({
    id,
    title: "Choose a version",
    subtitle: collection.name || collection.id,
    place: "collection",
    size: "small",
    closeId: "vectfox_model_switcher_close",
    opener: openerEl ?? undefined,
    body: `<p>This collection was saved with several embedding models. Choose the one that your settings use now.</p>
      <ul class="vf-rows">${models.map((model, i) => `
        <li><span><b>${esc(model.name || "(default)")}</b> <span class="vf-note">${model.chunkCount} ${model.chunkCount === 1 ? "entry" : "entries"}</span></span>
          ${model.path === collection.model ? '<span class="vf-warning">In use</span>' : `<button type="button" class="vf-btn" data-model="${i}">Use this</button>`}</li>`).join("")}</ul>`,
  });

  root.addEventListener("click", async ({ target }) => {
    const model = models[target.dataset.model];
    if (!model) return;
    collection.model = model.path;
    collection.chunkCount = model.chunkCount;
    const key = collection.registryKey || collection.id;
    setCollectionMeta(key, { preferredModel: model.path });
    if (invalidateSearchCache) invalidateSearchCache(key);

    toastr.success(`Now using ${esc(model.name || "(default)")}`, "VectFox");
    await closeWindow(id);
    renderCollections();
  });
}

// ============================================================================
// RE-EMBED (QDRANT) & CLEAR SAVED SOURCE COPIES
// ============================================================================

export async function revectorizeCollectionWithConfirm(
  collection,
  { getState, foreignWarning = "", refreshCollections, invalidateSearchCache },
) {
  const state = getState();
  const settings = state.settings;
  const targetModel = getModelFromSettings(settings);
  const target = `${settings.source || "transformers"}${targetModel ? ` / ${targetModel}` : ""}`;

  const confirmed = await confirmDialog(
    (foreignWarning ? `${foreignWarning}\n\n` : "") +
      `Re-embed all ${collection.chunkCount} entries in "${collection.name}"?\n\n` +
      `Target embedding model: ${target}\n\n` +
      `Your entry text, locks, triggers, and settings stay untouched. If embedding fails, the old vectors are restored automatically.`,
    { okButton: "Re-embed Entries", cancelButton: "Cancel" },
  );
  if (!confirmed) return false;

  try {
    const result = await revectorizeCollection(collection.id, settings, {
      backend: collection.backend,
    });
    if (invalidateSearchCache) invalidateSearchCache(collection.registryKey || collection.id);
    toastr.success(`Re-embedded "${collection.name}" (${result.chunkCount} entries)`, "VectFox");
    await refreshCollections(true);
    return true;
  } catch (error) {
    console.error("VectFox: Re-embed failed", error);
    toastr.error(`Re-embed failed: ${error.message}`, "VectFox", { timeOut: 15000 });
    return false;
  }
}

export async function clearReformatOriginalsWithConfirm() {
  try {
    const { listReformatCacheEntries, clearAllReformatOriginals } = await import(
      "../core/reformat-store.js"
    );
    const entries = listReformatCacheEntries();
    const totalBytes = entries.reduce((sum, entry) => sum + entry.originalTextBytes, 0);

    if (totalBytes === 0) {
      toastr.info("No saved source copies to clear.", "VectFox");
      return;
    }

    const kb = Math.max(1, Math.round(totalBytes / 1024));
    const confirmed = await confirmDialog(
      `Clear saved pre-reformat source copies?\n\n` +
        `• ${entries.length} source(s), ~${kb} KB\n\n` +
        `This only frees browser/settings space by removing the backup copy of your original raw text. All of your accepted entries remain completely untouched.`,
      { okButton: "Clear Copies", cancelButton: "Cancel" },
    );
    if (!confirmed) return;

    const cleared = clearAllReformatOriginals();
    toastr.success(
      `Cleared saved source copies for ${cleared} item${cleared === 1 ? "" : "s"}.`,
      "VectFox",
    );
  } catch (err) {
    toastr.error(`Failed to clear saved source copies: ${err.message}`, "VectFox");
  }
}
