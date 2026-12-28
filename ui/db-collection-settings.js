/**
 * "Settings and locks" of one collection: whether it is used here and why not, its locks, keywords,
 * rules, how its entries are shown to the AI, and where it is stored. Nothing is saved before Save,
 * except removing a lock on another chat or character.
 */

import { getCurrentChatId, eventSource, event_types } from "../../../../../script.js";
import { getContext } from "../../../../extensions.js";
import {
  getCollectionConditions,
  setCollectionConditions,
  getCollectionTriggers,
  getCollectionMeta,
  setCollectionMeta,
  getCollectionActivationSummary,
  getCollectionLocks,
  setCollectionLock,
  removeCollectionLock,
  isCollectionLockedToChat,
  getCollectionCharacterLocks,
  setCollectionCharacterLock,
  removeCollectionCharacterLock,
  isCollectionLockedToCharacter,
  getCharacterLockKey,
  getCharacterLockDisplayName,
} from "../core/collection-metadata.js";
import { getModelFromSettings } from "../core/providers.js";
import { button, esc, options, row, slider, switchRow } from "./console/form.js";
import { copyConditions, ruleEditor } from "./console/rules.js";
import { closeWindow, isWindowOpen, openWindow } from "./console/shell.js";
import { confirmDialog } from "./popup-dialogs.js";

// ============================================================================
// PURE STATUS / MISMATCH HELPERS (unit-testable)
// ============================================================================

/**
 * Checks whether a collection's stored embedding source or model conflicts with
 * the user's currently configured embedding settings.
 * Conservative: returns null when either side lacks concrete info so we never
 * raise false alarms on unknown metadata.
 *
 * @param {object} collection
 * @param {object} settings
 * @returns {{ reason: string, stored: string, current: string } | null}
 */
export function detectCollectionModelMismatch(collection, settings) {
  if (!collection || !settings) return null;

  const colSource = String(collection.source || "").trim().toLowerCase();
  const curSource = String(settings.source || "").trim().toLowerCase();

  // Unknown or unset source cannot be reliably compared
  if (!colSource || colSource === "unknown" || !curSource) {
    return null;
  }

  const colModel = String(collection.model || "").trim();
  const curModel = String(getModelFromSettings(settings) || "").trim();

  if (colSource !== curSource) {
    return {
      reason: `Stored with ${colSource}, current provider is ${curSource}`,
      stored: `${colSource}${colModel ? ` / ${colModel}` : ""}`,
      current: `${curSource}${curModel ? ` / ${curModel}` : ""}`,
    };
  }

  // Compare model names only when both are non-empty and not "(default)"
  const norm = (m) => m.toLowerCase().replace(/[^a-z0-9._/-]/g, "");
  const colNorm = norm(colModel);
  const curNorm = norm(curModel);
  if (
    colNorm &&
    curNorm &&
    colNorm !== "default" &&
    curNorm !== "default" &&
    colNorm !== curNorm &&
    !colNorm.endsWith(`/${curNorm}`) &&
    !curNorm.endsWith(`/${colNorm}`)
  ) {
    return {
      reason: `Stored model differs from current setting`,
      stored: colModel,
      current: curModel,
    };
  }

  return null;
}

/**
 * Computes plain-English status summary for a collection card & Settings Status Check.
 * @param {object} collection
 * @param {object} settings
 * @param {{ isActive: boolean, activationSummary?: object, chatLockCount?: number, charLockCount?: number, isLockedToCurrentChat?: boolean, isLockedToCurrentChar?: boolean }} ctx
 */
export function getCollectionCardStatus(collection, settings, ctx = {}) {
  const chunkCount = Number(collection?.chunkCount || 0);
  const enabled = collection?.enabled !== false;
  const isActive = Boolean(ctx.isActive);
  const summary = ctx.activationSummary || { triggerCount: 0, conditionsEnabled: false, conditionCount: 0 };
  const hasRules = summary.triggerCount > 0 || summary.conditionsEnabled;
  const mismatch = detectCollectionModelMismatch(collection, settings);

  let statusKind = "ready"; // 'active' | 'triggered' | 'ready' | 'paused'
  let statusLabel = "Not in this chat";
  if (!enabled) {
    statusKind = "paused";
    statusLabel = "Paused";
  } else if (isActive && chunkCount > 0) {
    statusKind = "active";
    statusLabel = "Active here";
  } else if (hasRules && chunkCount > 0) {
    statusKind = "triggered";
    statusLabel = summary.triggerCount > 0 ? `Triggers (${summary.triggerCount})` : `Rules (${summary.conditionCount})`;
  } else if (isActive && chunkCount === 0) {
    statusKind = "ready";
    statusLabel = "Empty";
  }

  const warnings = [];
  if (chunkCount === 0) {
    warnings.push({ code: "empty", label: "Empty (0 entries)", title: "This collection has no stored entries yet." });
  }
  if (mismatch) {
    warnings.push({
      code: "model_mismatch",
      label: "Model mismatch",
      title: `Stored: ${mismatch.stored} · Current: ${mismatch.current}`,
    });
  }

  return {
    statusKind,
    statusLabel,
    warnings,
    mismatch,
    isActive,
    hasRules,
  };
}

// ============================================================================
// THE WINDOW
// ============================================================================

const ID = "vectfox_activation_editor_modal";
const POSITIONS = [["", "As in the settings"], ["2", "Before the main prompt"], ["0", "After the main prompt"], ["1", "Inside the chat"]];

let collection = null;
let collectionId = null;
let conditions = null;
let callbacks = {};
let isDirty = false;
let listensToChat = false;
let drawnPlace = ""; // The chat and character that the two lock switches are about.

const byId = (id) => document.getElementById(id);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function markDirty() {
  isDirty = true;
  byId("vectfox_activation_dirty_pill").hidden = false;
}

function currentPlace() {
  const context = getContext();
  const characterId = getCharacterLockKey(context);
  return {
    chatId: getCurrentChatId(),
    characterId: characterId ? String(characterId) : null,
    nameOf: (id) => getCharacterLockDisplayName(id, context?.characters || []),
  };
}

/** Why the collection is, or isn't, used now. */
function statusChecks() {
  const { chatId, characterId } = currentPlace();
  const byChat = Boolean(chatId && isCollectionLockedToChat(collectionId, chatId));
  const byCharacter = Boolean(characterId && isCollectionLockedToCharacter(collectionId, characterId));
  const { triggerCount, conditionsEnabled } = getCollectionActivationSummary(collectionId);
  const mismatch = detectCollectionModelMismatch(collection, callbacks.getState?.()?.settings || {});
  const count = collection.chunkCount || 0;

  return [
    collection.enabled ? { ok: true, text: "It is on." } : { ok: false, text: "It is paused everywhere. Turn it on in the Archive." },
    count > 0 ? { ok: true, text: `It has ${plural(count, "entry", "entries")}.` } : { ok: false, text: "It has no entries." },
    byChat || byCharacter
      ? { ok: true, text: `It is locked to ${[byChat && "this chat", byCharacter && "this character"].filter(Boolean).join(" and ")}.` }
      : triggerCount > 0 || conditionsEnabled
        ? { ok: true, text: "It turns on by keywords or rules." }
        : { ok: false, text: "Nothing turns it on in this chat. Use a lock, keywords or rules below." },
    mismatch
      ? { ok: false, text: `It was made with another embedding model (${mismatch.stored}) than you use now (${mismatch.current}).`, canReembed: collection.backend === "qdrant" }
      : collection.source && collection.source !== "unknown" && { ok: true, text: `Its embedding model fits your settings (${[collection.source, collection.model].filter(Boolean).join(", ")}).` },
  ].filter(Boolean);
}

function drawStatus() {
  const checks = statusChecks();
  const isReady = checks.every(({ ok }) => ok);
  byId("vectfox_settings_status_check").innerHTML = `
    <b>${isReady ? "Ready to be used in this chat" : "Why it may not be used in this chat"}</b>
    <ul>${checks.map(({ ok, text, canReembed }) => `
      <li${ok ? "" : ' class="vf-warning"'}>${esc(text)}
        ${canReembed ? button("vectfox_status_reembed_btn", "Embed it again") : ""}</li>`).join("")}
    </ul>`;
  byId("vectfox_status_reembed_btn")?.addEventListener("click", async () => {
    if (await callbacks.onReembed?.(collection)) await closeCollectionSettings(true);
  });
}

function drawLocks() {
  const { chatId, characterId, nameOf } = currentPlace();
  drawnPlace = JSON.stringify([chatId, characterId]);
  const chat = byId("vectfox_lock_this_chat");
  chat.disabled = !chatId;
  chat.checked = Boolean(chatId && isCollectionLockedToChat(collectionId, chatId));
  byId("vectfox_lock_this_chat_detail").textContent = chatId || "Open a chat first.";

  const character = byId("vectfox_lock_this_char");
  character.disabled = !characterId;
  character.checked = Boolean(characterId && isCollectionLockedToCharacter(collectionId, characterId));
  byId("vectfox_lock_this_char_detail").textContent = characterId ? `Every chat with ${nameOf(characterId)}.` : "Open a chat with one character first.";
  drawOtherLocks();
}

function drawOtherLocks() {
  const { chatId, characterId, nameOf } = currentPlace();
  const chats = getCollectionLocks(collectionId).filter((id) => String(id) !== String(chatId ?? ""));
  const characters = getCollectionCharacterLocks(collectionId).filter((id) => String(id) !== String(characterId ?? ""));
  const item = (kind, id, name) => `
    <li><span>${esc(name)}</span><button type="button" class="vf-btn" data-unlock="${kind}" data-id="${esc(id)}" aria-label="Remove the lock on ${esc(name)}">Remove</button></li>`;
  const total = chats.length + characters.length;
  byId("vectfox_other_locks_wrap").innerHTML = total === 0 ? "" : `
    <details><summary>Also locked to ${plural(total, "other chat or character", "other chats or characters")}</summary>
      <ul class="vf-rows">${chats.map((id) => item("chat", id, id)).join("")}${characters.map((id) => item("character", id, nameOf(id))).join("")}</ul>
    </details>`;
}

function removeOtherLock({ target }) {
  const { unlock, id } = target.dataset;
  if (!unlock) return;
  if (unlock === "chat") removeCollectionLock(collectionId, id);
  else removeCollectionCharacterLock(collectionId, id);
  toastr.info("Lock removed", "VectFox");
  drawOtherLocks();
  const details = byId("vectfox_other_locks_wrap").querySelector("details");
  if (details) details.open = true;
  callbacks.renderCollections?.();
}

const STORAGE = { qdrant: "Qdrant", vectra: "Local (Vectra)", standard: "Local (Vectra)" };

function bodyMarkup(meta, triggers) {
  const position = meta.position ?? "";
  return `
    <div class="vf-loaded" id="vectfox_settings_status_check"></div>

    <h3>Where it is used</h3>
    ${switchRow({ control: "vectfox_lock_this_chat", name: "In this chat", noteId: "vectfox_lock_this_chat_detail" })}
    ${switchRow({ control: "vectfox_lock_this_char", name: "With this character", noteId: "vectfox_lock_this_char_detail" })}
    <div id="vectfox_other_locks_wrap"></div>

    <h3>Turn on by keywords</h3>
    ${row({
      forId: "vectfox_triggers_input", name: "Keywords", note: "Used when recent messages contain them, even without a lock. One per line or with commas. For a regular expression: /dragons?/i", type: "area",
      control: `<textarea class="vf-field" id="vectfox_triggers_input" rows="3">${esc((triggers.triggers || []).join("\n"))}</textarea>`,
    })}
    ${row({ forId: "vectfox_trigger_match_mode", name: "How many must appear", control: `<select class="vf-field" id="vectfox_trigger_match_mode">${options([["any", "Any of them"], ["all", "All of them"]], triggers.matchMode || "any")}</select>` })}
    ${row({ forId: "vectfox_trigger_scan_depth", name: "Messages to look at", note: "Counted from the newest.", control: `<input type="number" class="vf-field" id="vectfox_trigger_scan_depth" min="1" max="20" value="${esc(triggers.scanDepth || 5)}">` })}
    ${switchRow({ control: "vectfox_trigger_case_sensitive", name: "Capital letters must match", on: triggers.caseSensitive })}

    <h3>Turn on by rules</h3>
    <div id="vectfox_conditions_list"></div>

    <h3>How the AI sees it</h3>
    ${row({
      forId: "vectfox_collection_context", name: "Note before the entries", note: "Tells the AI what they are. {{user}} and {{char}} work.", type: "area",
      control: `<textarea class="vf-field" id="vectfox_collection_context" rows="2" placeholder="Things {{char}} remembers about {{user}}:">${esc(meta.context)}</textarea>`,
    })}
    ${row({ forId: "vectfox_collection_xml_tag", name: "XML tag", note: "Put around the entries, such as &lt;memories&gt;. Letters, digits, _ and -.", control: `<input type="text" class="vf-field" id="vectfox_collection_xml_tag" placeholder="memories" value="${esc(meta.xmlTag)}">` })}
    ${row({ forId: "vectfox_collection_position", name: "Place in the prompt", control: `<select class="vf-field" id="vectfox_collection_position">${options(POSITIONS, position)}</select>` })}
    ${slider({ id: "vectfox_collection_depth_row", control: "vectfox_collection_depth", out: "vectfox_collection_depth_value", name: "Depth", note: "Messages from the end of the chat.", min: 0, max: 50, value: meta.depth ?? 2 })}

    <details id="vectfox_tech_details"><summary>Storage, model and ID</summary>
      <dl class="vf-facts">
        <dt>Stored in</dt><dd>${esc(STORAGE[collection.backend] || collection.backend || "Unknown")}</dd>
        <dt>Embedding provider</dt><dd>${esc(collection.source || "Unknown")}</dd>
        <dt>Embedding model</dt><dd>${esc(collection.model || "The provider's default")}</dd>
        <dt>ID</dt><dd><code>${esc(collection.id)}</code></dd>
      </dl>
      ${collection.models?.length > 1 ? button("vectfox_tech_switch_model", `Switch the model (${collection.models.length})`) : ""}
    </details>`;
}

export const isCollectionSettingsOpen = () => isWindowOpen(ID);

export function openCollectionSettings(
  opened,
  { getState, renderCollections, onReembed, onSwitchModel, openerEl = null },
) {
  collection = opened;
  collectionId = opened.registryKey || opened.id;
  callbacks = { getState, renderCollections, onReembed, onSwitchModel };
  conditions = copyConditions(getCollectionConditions(collectionId));
  isDirty = false;

  const root = openWindow({
    id: ID,
    title: "Settings and locks",
    subtitle: collection.name || collection.id,
    place: "collection",
    closeId: "vectfox_activation_close",
    opener: openerEl,
    body: bodyMarkup(getCollectionMeta(collectionId), getCollectionTriggers(collectionId)),
    footer: `
      <p id="vectfox_activation_dirty_pill" role="status" hidden>Not saved yet</p>
      ${button("vectfox_activation_cancel", "Cancel")}
      <button type="button" class="vf-btn vf-btn-main" id="vectfox_activation_save">Save</button>`,
    beforeClose: () => !isDirty || confirmDialog("Close without saving your changes?", { okButton: "Don't save", cancelButton: "Keep editing" }),
  });

  drawStatus();
  drawLocks();
  ruleEditor(byId("vectfox_conditions_list"), {
    conditions, onChange: markDirty, note: "Used when they are true, even without a lock.",
  });
  const position = byId("vectfox_collection_position");
  const showDepth = () => { byId("vectfox_collection_depth_row").hidden = position.value !== "1"; };
  showDepth();
  position.addEventListener("change", showDepth);
  byId("vectfox_collection_depth").addEventListener("input", ({ target }) => { byId("vectfox_collection_depth_value").textContent = target.value; });
  byId("vectfox_other_locks_wrap").addEventListener("click", removeOtherLock);
  byId("vectfox_activation_cancel").addEventListener("click", () => closeCollectionSettings());
  byId("vectfox_activation_save").addEventListener("click", save);
  byId("vectfox_tech_switch_model")?.addEventListener("click", () => callbacks.onSwitchModel?.(collection));
  // The rules report their own changes; choosing a lorebook there is not one yet.
  for (const type of ["input", "change"]) {
    root.addEventListener(type, ({ target }) => { if (!target.closest("#vectfox_conditions_list")) markDirty(); });
  }

  if (!listensToChat && eventSource && event_types?.CHAT_CHANGED) {
    listensToChat = true;
    eventSource.on(event_types.CHAT_CHANGED, () => {
      if (!isCollectionSettingsOpen()) return;
      // The hosts also send this when the same chat is loaded again: keep what isn't saved yet.
      const { chatId, characterId } = currentPlace();
      if (drawnPlace !== JSON.stringify([chatId, characterId])) drawLocks();
      drawStatus();
    });
  }
}

export const closeCollectionSettings = (force = false) => closeWindow(ID, force);

function save() {
  const { chatId, characterId } = currentPlace();
  if (chatId) (byId("vectfox_lock_this_chat").checked ? setCollectionLock : removeCollectionLock)(collectionId, chatId);
  if (characterId) (byId("vectfox_lock_this_char").checked ? setCollectionCharacterLock : removeCollectionCharacterLock)(collectionId, characterId);

  const position = byId("vectfox_collection_position").value;
  const depth = parseInt(byId("vectfox_collection_depth").value, 10);
  setCollectionMeta(collectionId, {
    alwaysActive: false,
    triggers: byId("vectfox_triggers_input").value.split(/[\n,]/).map((word) => word.trim()).filter(Boolean),
    triggerMatchMode: byId("vectfox_trigger_match_mode").value,
    triggerScanDepth: parseInt(byId("vectfox_trigger_scan_depth").value, 10) || 5,
    triggerCaseSensitive: byId("vectfox_trigger_case_sensitive").checked,
    context: byId("vectfox_collection_context").value,
    xmlTag: byId("vectfox_collection_xml_tag").value.replace(/[^a-zA-Z0-9_-]/g, ""),
    position: position === "" ? null : Number(position),
    depth: position === "1" ? depth : null,
  });
  setCollectionConditions(collectionId, conditions);

  void closeCollectionSettings(true);
  callbacks.renderCollections?.();
  toastr.success("Settings saved", "VectFox");
}
