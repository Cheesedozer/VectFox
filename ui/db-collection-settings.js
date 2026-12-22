/**
 * ============================================================================
 * VECTFOX DATABASE BROWSER — COLLECTION SETTINGS & LOCKS MODAL
 * ============================================================================
 * Unified Details / Settings & Locks modal:
 *   - Plain-English Status Check (answers "why isn't this retrieving?")
 *   - Inline Chat + Character locks (replaces nested Manage Locks modal)
 *   - Activation Triggers + collapsible Advanced Conditions (11 types)
 *   - Prompt Context & Injection position/depth
 *   - Collapsible Technical Details (raw ID, storage, embedding model)
 *   - Unsaved-changes guard on Cancel / Close / Backdrop / Escape
 * ============================================================================
 */

import { getCurrentChatId, eventSource, event_types } from "../../../../../script.js";
import { getContext } from "../../../../extensions.js";
import { world_names, loadWorldInfo } from "../../../../world-info.js";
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
import {
  VALID_EMOTIONS,
  VALID_GENERATION_TYPES,
  getExpressionsExtensionStatus,
} from "../core/conditional-activation.js";
import { getModelFromSettings } from "../core/providers.js";
import { confirmDialog } from "./popup-dialogs.js";
import StringUtils from "../utils/string-utils.js";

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
// CONDITION TYPES (11 collection-level types)
// ============================================================================

const CONDITION_TYPES = [
  { value: "pattern", label: "Pattern Match", desc: "Regex or text pattern in recent messages" },
  { value: "speaker", label: "Speaker", desc: "Match by who spoke last" },
  { value: "characterPresent", label: "Character Present", desc: "Check if character spoke recently" },
  { value: "messageCount", label: "Message Count", desc: "Conversation length check" },
  { value: "emotion", label: "Emotion", desc: "Detect emotional tone" },
  { value: "isGroupChat", label: "Group Chat", desc: "Group vs 1-on-1 chat" },
  { value: "generationType", label: "Generation Type", desc: "Normal, swipe, continue, etc." },
  { value: "lorebookActive", label: "Lorebook Active", desc: "The lorebook or entry was active in the previous message" },
  { value: "swipeCount", label: "Swipe Count", desc: "Swipes on last message" },
  { value: "timeOfDay", label: "Time of Day", desc: "Real-world time window" },
  { value: "randomChance", label: "Random Chance", desc: "Probabilistic activation" },
];

// ============================================================================
// MODAL STATE
// ============================================================================

let editorState = {
  collection: null,
  collectionId: null,
  collectionName: "",
  activeInThisChat: false,
  activeForThisChar: false,
  triggers: [],
  triggerMatchMode: "any",
  triggerCaseSensitive: false,
  triggerScanDepth: 5,
  conditions: { enabled: false, logic: "AND", rules: [] },
  context: "",
  xmlTag: "",
  position: null,
  depth: null,
  isDirty: false,
};

let _callbacks = {
  getState: null,
  renderCollections: null,
  onReembed: null,
  onSwitchModel: null,
};
let _openerEl = null;
let _chatListenerBound = false;

function _markDirty() {
  if (!editorState.isDirty) {
    editorState.isDirty = true;
    $("#vectfox_activation_save").html('<i class="fa-solid fa-floppy-disk"></i> Save Changes •');
    $("#vectfox_activation_dirty_pill").show();
  }
}

function _clearDirty() {
  editorState.isDirty = false;
  $("#vectfox_activation_save").html('<i class="fa-solid fa-floppy-disk"></i> Save Changes');
  $("#vectfox_activation_dirty_pill").hide();
}

export function isCollectionSettingsOpen() {
  return $("#vectfox_activation_editor_modal").is(":visible");
}

export function openCollectionSettings(
  collection,
  { getState, renderCollections, onReembed, onSwitchModel, openerEl = null },
) {
  _callbacks = { getState, renderCollections, onReembed, onSwitchModel };
  _openerEl = openerEl || document.activeElement;

  const collectionId = collection.registryKey || collection.id;
  const meta = getCollectionMeta(collectionId);
  const triggerSettings = getCollectionTriggers(collectionId);
  const rawConditions = getCollectionConditions(collectionId);
  // Deep-clone rules so canceling never mutates saved metadata
  const conditions = {
    enabled: Boolean(rawConditions?.enabled),
    logic: rawConditions?.logic || "AND",
    rules: JSON.parse(JSON.stringify(rawConditions?.rules || [])),
  };

  const currentChatId = getCurrentChatId();
  const currentCharId = getCharacterLockKey(getContext());

  editorState = {
    collection,
    collectionId,
    collectionName: collection.name || collection.id,
    activeInThisChat: Boolean(currentChatId && isCollectionLockedToChat(collectionId, currentChatId)),
    activeForThisChar: Boolean(currentCharId && isCollectionLockedToCharacter(collectionId, currentCharId)),
    triggers: [...(triggerSettings.triggers || [])],
    triggerMatchMode: triggerSettings.matchMode || "any",
    triggerCaseSensitive: Boolean(triggerSettings.caseSensitive),
    triggerScanDepth: triggerSettings.scanDepth || 5,
    conditions,
    context: meta.context || "",
    xmlTag: meta.xmlTag || "",
    position: meta.position ?? null,
    depth: meta.depth ?? null,
    isDirty: false,
  };

  if ($("#vectfox_activation_editor_modal").length === 0) {
    _createModal();
  }

  _renderEditor();
  _clearDirty();
  $("#vectfox_activation_editor_modal").fadeIn(150);
}

export async function closeCollectionSettings(force = false) {
  if (!force && editorState.isDirty) {
    const discard = await confirmDialog(
      "You have unsaved changes to this collection's settings.\n\nDiscard changes and close?",
      { okButton: "Discard", cancelButton: "Keep Editing" },
    );
    if (!discard) return false;
  }

  _clearDirty();
  $("#vectfox_activation_editor_modal").fadeOut(150);
  editorState.collectionId = null;
  editorState.collection = null;

  if (_openerEl && typeof _openerEl.focus === "function") {
    try {
      _openerEl.focus();
    } catch {}
  }
  _openerEl = null;
  return true;
}

function _createModal() {
  const modalHtml = `
    <div id="vectfox_activation_editor_modal" class="vectfox-modal vectfox-modal-tier-settings" role="dialog" aria-modal="true" aria-labelledby="vectfox_settings_modal_title">
      <div class="vectfox-activation-editor">
        <div class="vectfox-modal-header">
          <div class="vectfox-db-settings-header-title">
            <h3 id="vectfox_settings_modal_title"><i class="fa-solid fa-sliders"></i> Settings &amp; Locks</h3>
            <span id="vectfox_activation_dirty_pill" class="vectfox-db-dirty-pill" style="display:none;">Unsaved</span>
          </div>
          <button type="button" class="vectfox-btn-icon" id="vectfox_activation_close" aria-label="Close settings">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>

        <div class="vectfox-activation-body">
          <div class="vectfox-activation-collection-name">
            <strong id="vectfox_activation_collection_name"></strong>
          </div>

          <!-- STATUS CHECK -->
          <div id="vectfox_settings_status_check" class="vectfox-db-status-check"></div>

          <!-- WHERE THIS COLLECTION IS ACTIVE (INLINE LOCKS) -->
          <div class="vectfox-activation-section vectfox-always-active">
            <div class="vectfox-section-header">
              <h4><i class="fa-solid fa-lock"></i> Where This Collection Is Active</h4>
              <small>Turn on for this chat only, or for every chat with this character.</small>
            </div>

            <div class="vectfox-db-lock-toggles">
              <label class="vectfox-checkbox-label" id="vectfox_lock_this_chat_label">
                <input type="checkbox" id="vectfox_lock_this_chat">
                <span><strong>Active in this chat</strong> <small id="vectfox_lock_this_chat_detail"></small></span>
              </label>

              <label class="vectfox-checkbox-label" id="vectfox_lock_this_char_label">
                <input type="checkbox" id="vectfox_lock_this_char">
                <span><strong>Active for this character</strong> <small id="vectfox_lock_this_char_detail"></small></span>
              </label>
            </div>

            <div id="vectfox_other_locks_wrap" class="vectfox-db-other-locks"></div>
          </div>

          <!-- ACTIVATION TRIGGERS -->
          <div class="vectfox-activation-section vectfox-triggers-section">
            <div class="vectfox-section-header">
              <h4><i class="fa-solid fa-bullseye"></i> Activation Triggers <span class="vectfox-badge-secondary">Optional</span></h4>
              <small>Wake up automatically when specific words appear in recent messages (works even if not locked here).</small>
            </div>

            <div class="vectfox-triggers-input">
              <label for="vectfox_triggers_input">Trigger words or phrases:</label>
              <textarea id="vectfox_triggers_input"
                        placeholder="One per line or comma-separated. Supports /regex/i"
                        rows="3"></textarea>
            </div>

            <div class="vectfox-triggers-options">
              <div class="vectfox-option-row">
                <label for="vectfox_trigger_match_mode">Match mode:</label>
                <select id="vectfox_trigger_match_mode">
                  <option value="any">Any trigger matches (OR)</option>
                  <option value="all">All triggers must match (AND)</option>
                </select>
              </div>
              <div class="vectfox-option-row">
                <label for="vectfox_trigger_scan_depth">Scan last:</label>
                <input type="number" id="vectfox_trigger_scan_depth" min="1" max="20" value="5">
                <small>messages</small>
              </div>
              <div class="vectfox-option-row">
                <label class="vectfox-checkbox-label">
                  <input type="checkbox" id="vectfox_trigger_case_sensitive">
                  Case sensitive
                </label>
              </div>
            </div>
          </div>

          <!-- COLLAPSIBLE ADVANCED CONDITIONS -->
          <details id="vectfox_conditions_details" class="vectfox-activation-section vectfox-conditions-section vectfox-db-details">
            <summary class="vectfox-db-details-summary">
              <span><i class="fa-solid fa-bolt"></i> Advanced Conditions <span id="vectfox_conditions_count_badge" class="vectfox-badge-secondary">0 rules</span></span>
              <i class="fa-solid fa-chevron-down vectfox-db-details-chevron"></i>
            </summary>
            <div class="vectfox-db-details-body">
              <div class="vectfox-conditions-toggle">
                <label class="vectfox-checkbox-label">
                  <input type="checkbox" id="vectfox_conditions_enabled">
                  Enable advanced activation conditions
                </label>
              </div>

              <div class="vectfox-conditions-logic">
                <label for="vectfox_conditions_logic">Rule logic:</label>
                <select id="vectfox_conditions_logic">
                  <option value="AND">All conditions must match (AND)</option>
                  <option value="OR">Any condition can match (OR)</option>
                </select>
              </div>

              <div class="vectfox-conditions-rules">
                <div class="vectfox-conditions-rules-header">
                  <span>Conditions</span>
                  <button type="button" class="vectfox-db-btn vectfox-db-btn-sm" id="vectfox_add_condition">
                    <i class="fa-solid fa-plus"></i> Add Rule
                  </button>
                </div>
                <div id="vectfox_conditions_list"></div>
              </div>
            </div>
          </details>

          <!-- PROMPT CONTEXT & INJECTION -->
          <div class="vectfox-activation-section vectfox-context-section">
            <div class="vectfox-section-header">
              <h4><i class="fa-solid fa-comment-dots"></i> Prompt &amp; Injection</h4>
              <small>Optional label or wrapper shown to the AI before entries from this collection.</small>
            </div>

            <div class="vectfox-context-settings">
              <div class="vectfox-option-row">
                <label for="vectfox_collection_context">Context note:</label>
                <textarea id="vectfox_collection_context"
                          placeholder="e.g., Things {{char}} remembers about {{user}}:"
                          rows="2"></textarea>
                <small>Supports {{user}} and {{char}}.</small>
              </div>

              <div class="vectfox-option-row">
                <label for="vectfox_collection_xml_tag">XML tag (optional):</label>
                <input type="text" id="vectfox_collection_xml_tag" placeholder="e.g., memories">
                <small>Wraps entries in &lt;tag&gt;…&lt;/tag&gt;</small>
              </div>

              <div class="vectfox-option-row vectfox-injection-row">
                <label for="vectfox_collection_position">Injection position:</label>
                <select id="vectfox_collection_position">
                  <option value="">Use global default</option>
                  <option value="2">Before Main Prompt</option>
                  <option value="0">After Main Prompt</option>
                  <option value="1">In-Chat @ Depth</option>
                </select>
              </div>

              <div class="vectfox-option-row vectfox-depth-row" id="vectfox_collection_depth_row" style="display:none;">
                <label for="vectfox_collection_depth">Injection depth: <span id="vectfox_collection_depth_value">2</span></label>
                <input type="range" id="vectfox_collection_depth" min="0" max="50" step="1" value="2">
                <small>Messages from end of chat</small>
              </div>
            </div>
          </div>

          <!-- COLLAPSIBLE TECHNICAL DETAILS -->
          <details id="vectfox_tech_details" class="vectfox-activation-section vectfox-db-details">
            <summary class="vectfox-db-details-summary">
              <span><i class="fa-solid fa-circle-info"></i> Technical details (storage, model &amp; ID)</span>
              <i class="fa-solid fa-chevron-down vectfox-db-details-chevron"></i>
            </summary>
            <div id="vectfox_tech_details_body" class="vectfox-db-details-body"></div>
          </details>
        </div>

        <div class="vectfox-modal-footer">
          <button type="button" class="vectfox-btn" id="vectfox_activation_cancel">Cancel</button>
          <button type="button" class="vectfox-btn vectfox-btn-primary" id="vectfox_activation_save">
            <i class="fa-solid fa-floppy-disk"></i> Save Changes
          </button>
        </div>
      </div>
    </div>
  `;

  $("body").append(modalHtml);
  _bindModalEvents();
}

function _bindModalEvents() {
  $("#vectfox_activation_close, #vectfox_activation_cancel").on("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeCollectionSettings(false);
  });

  $("#vectfox_activation_save").on("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    _saveSettings();
  });

  $("#vectfox_add_condition").on("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!editorState.conditions.rules) editorState.conditions.rules = [];
    editorState.conditions.rules.push({ type: "pattern", negate: false, settings: {} });
    editorState.conditions.enabled = true;
    $("#vectfox_conditions_enabled").prop("checked", true);
    _markDirty();
    _renderConditionRules();
  });

  $("#vectfox_activation_editor_modal").on("mousedown touchstart", (e) => e.stopPropagation());
  $("#vectfox_activation_editor_modal").on("click", function (e) {
    if (e.target === this) closeCollectionSettings(false);
  });

  // Track dirty state on every form edit
  $(
    "#vectfox_lock_this_chat, #vectfox_lock_this_char, #vectfox_triggers_input, " +
      "#vectfox_trigger_match_mode, #vectfox_trigger_scan_depth, #vectfox_trigger_case_sensitive, " +
      "#vectfox_conditions_enabled, #vectfox_conditions_logic, #vectfox_collection_context, " +
      "#vectfox_collection_xml_tag, #vectfox_collection_position, #vectfox_collection_depth",
  ).on("input change", () => _markDirty());

  $("#vectfox_collection_position").on("change", function (e) {
    e.stopPropagation();
    $("#vectfox_collection_depth_row").toggle($(this).val() === "1");
  });

  $("#vectfox_collection_depth").on("input", function (e) {
    e.stopPropagation();
    $("#vectfox_collection_depth_value").text($(this).val());
  });

  if (!_chatListenerBound && eventSource && event_types?.CHAT_CHANGED) {
    _chatListenerBound = true;
    eventSource.on(event_types.CHAT_CHANGED, () => {
      if (isCollectionSettingsOpen() && editorState.collection) {
        _renderLocksSection();
        _renderStatusCheck();
      }
    });
  }
}

function _renderStatusCheck() {
  const col = editorState.collection;
  const settings = _callbacks.getState?.()?.settings || {};
  const collId = editorState.collectionId;
  if (!col || !collId) return;

  const chatId = getCurrentChatId();
  const charId = getCharacterLockKey(getContext());
  const lockedChat = Boolean(chatId && isCollectionLockedToChat(collId, chatId));
  const lockedChar = Boolean(charId && isCollectionLockedToCharacter(collId, charId));
  const summary = getCollectionActivationSummary(collId);
  const mismatch = detectCollectionModelMismatch(col, settings);

  const checks = [];

  if (col.enabled) {
    checks.push({ ok: true, text: "Enabled globally" });
  } else {
    checks.push({ ok: false, text: "Paused globally (unpause via card menu to retrieve)" });
  }

  if ((col.chunkCount || 0) > 0) {
    checks.push({ ok: true, text: `${col.chunkCount} entr${col.chunkCount === 1 ? "y" : "ies"} stored` });
  } else {
    checks.push({ ok: false, text: "Empty (0 entries stored)" });
  }

  if (lockedChat || lockedChar) {
    const how =
      lockedChat && lockedChar
        ? "locked to this chat and character"
        : lockedChat
          ? "locked to this chat"
          : "locked to this character";
    checks.push({ ok: true, text: `Active here (${how})` });
  } else if (summary.triggerCount > 0 || summary.conditionsEnabled) {
    checks.push({ ok: true, text: "Activates automatically when triggers/conditions match" });
  } else {
    checks.push({ ok: false, text: "Not active in this chat (turn on a lock below or add triggers)" });
  }

  if (mismatch) {
    checks.push({
      ok: false,
      text: `Embedding model mismatch — stored: ${mismatch.stored}; current: ${mismatch.current}`,
      showReembed: col.backend === "qdrant",
    });
  } else if (col.source && col.source !== "unknown") {
    checks.push({
      ok: true,
      text: `Embedding model matches (${col.source}${col.model ? ` / ${col.model}` : ""})`,
    });
  }

  const allOk = checks.every((c) => c.ok);
  const html = `
    <div class="vectfox-db-status-check-header ${allOk ? "ok" : "warn"}">
      <i class="fa-solid ${allOk ? "fa-circle-check" : "fa-triangle-exclamation"}"></i>
      <strong>${allOk ? "Ready to retrieve in this chat" : "Why this collection may not retrieve right now"}</strong>
    </div>
    <ul class="vectfox-db-status-check-list">
      ${checks
        .map(
          (c) => `
        <li class="${c.ok ? "ok" : "warn"}">
          <i class="fa-solid ${c.ok ? "fa-check" : "fa-xmark"}"></i>
          <span>${StringUtils.escapeHtml(c.text)}</span>
          ${
            c.showReembed
              ? `<button type="button" class="vectfox-db-btn vectfox-db-btn-sm vectfox-db-btn-primary" id="vectfox_status_reembed_btn">
                   <i class="fa-solid fa-rotate"></i> Re-embed now
                 </button>`
              : ""
          }
        </li>
      `,
        )
        .join("")}
    </ul>
  `;

  $("#vectfox_settings_status_check").html(html);
  $("#vectfox_status_reembed_btn")
    .off("click")
    .on("click", async (e) => {
      e.stopPropagation();
      if (_callbacks.onReembed && editorState.collection) {
        const done = await _callbacks.onReembed(editorState.collection);
        if (done) closeCollectionSettings(true);
      }
    });
}

function _renderLocksSection() {
  const collId = editorState.collectionId;
  if (!collId) return;

  const currentChatId = getCurrentChatId();
  const context = getContext();
  const currentCharId = getCharacterLockKey(context);
  const characters = context?.characters || [];
  const currentCharName = currentCharId
    ? getCharacterLockDisplayName(currentCharId, characters)
    : "";

  const chatLocks = getCollectionLocks(collId);
  const charLocks = getCollectionCharacterLocks(collId);

  const $chatCb = $("#vectfox_lock_this_chat");
  if (currentChatId) {
    $chatCb.prop("disabled", false).prop("checked", chatLocks.some((id) => String(id) === String(currentChatId)));
    $("#vectfox_lock_this_chat_detail").text(`(${currentChatId})`);
  } else {
    $chatCb.prop("disabled", true).prop("checked", false);
    $("#vectfox_lock_this_chat_detail").text("(open a chat first)");
  }

  const $charCb = $("#vectfox_lock_this_char");
  if (currentCharId) {
    $charCb.prop("disabled", false).prop("checked", charLocks.some((id) => String(id) === String(currentCharId)));
    $("#vectfox_lock_this_char_detail").text(`(${currentCharName})`);
  } else {
    $charCb.prop("disabled", true).prop("checked", false);
    $("#vectfox_lock_this_char_detail").text("(no single character active)");
  }

  // Render OTHER locks (other chats & other characters) with remove buttons
  const otherChats = chatLocks.filter((id) => String(id) !== String(currentChatId || ""));
  const otherChars = charLocks.filter((id) => String(id) !== String(currentCharId || ""));
  const totalOther = otherChats.length + otherChars.length;

  const $otherWrap = $("#vectfox_other_locks_wrap");
  if (totalOther === 0) {
    $otherWrap.html("");
    return;
  }

  const itemsHtml = [
    ...otherChats.map(
      (cid) => `
      <div class="vectfox-db-other-lock-item">
        <span><i class="fa-solid fa-comments"></i> Chat: <code>${StringUtils.escapeHtml(cid)}</code></span>
        <button type="button" class="vectfox-db-btn-icon-danger vectfox-remove-other-chat-lock" data-chat-id="${StringUtils.escapeHtml(cid)}" title="Remove chat lock" aria-label="Remove chat lock">
          <i class="fa-solid fa-trash"></i>
        </button>
      </div>`,
    ),
    ...otherChars.map((chid) => {
      const name = getCharacterLockDisplayName(chid, characters);
      return `
      <div class="vectfox-db-other-lock-item">
        <span><i class="fa-solid fa-user"></i> Character: <strong>${StringUtils.escapeHtml(name)}</strong></span>
        <button type="button" class="vectfox-db-btn-icon-danger vectfox-remove-other-char-lock" data-char-id="${StringUtils.escapeHtml(chid)}" title="Remove character lock" aria-label="Remove character lock">
          <i class="fa-solid fa-trash"></i>
        </button>
      </div>`;
    }),
  ].join("");

  $otherWrap.html(`
    <div class="vectfox-db-other-locks-title">Also locked elsewhere (${totalOther}):</div>
    <div class="vectfox-db-other-locks-list">${itemsHtml}</div>
  `);

  $otherWrap.find(".vectfox-remove-other-chat-lock").on("click", function (e) {
    e.stopPropagation();
    const cid = $(this).attr("data-chat-id");
    removeCollectionLock(collId, cid);
    toastr.info("Removed chat lock", "VectFox");
    _renderLocksSection();
    _callbacks.renderCollections?.();
    document.dispatchEvent(new CustomEvent("vectfox:collections-updated"));
  });

  $otherWrap.find(".vectfox-remove-other-char-lock").on("click", function (e) {
    e.stopPropagation();
    const chid = $(this).attr("data-char-id");
    removeCollectionCharacterLock(collId, chid);
    toastr.info("Removed character lock", "VectFox");
    _renderLocksSection();
    _callbacks.renderCollections?.();
    document.dispatchEvent(new CustomEvent("vectfox:collections-updated"));
  });
}

function _renderTechDetails() {
  const col = editorState.collection;
  if (!col) return;

  const backendLabel =
    col.backend === "qdrant"
      ? "Qdrant"
      : col.backend === "vectra" || col.backend === "standard"
        ? "Local (Vectra)"
        : col.backend || "Unknown";

  const hasMultipleModels = Array.isArray(col.models) && col.models.length > 1;

  $("#vectfox_tech_details_body").html(`
    <div class="vectfox-db-tech-grid">
      <div><span class="vectfox-db-tech-label">Storage:</span> ${StringUtils.escapeHtml(backendLabel)}</div>
      <div><span class="vectfox-db-tech-label">Embedding provider:</span> ${StringUtils.escapeHtml(col.source || "unknown")}</div>
      <div><span class="vectfox-db-tech-label">Embedding model:</span> <code>${StringUtils.escapeHtml(col.model || "(default)")}</code>
        ${
          hasMultipleModels
            ? `<button type="button" class="vectfox-db-btn vectfox-db-btn-sm" id="vectfox_tech_switch_model" style="margin-left:8px;">
                 <i class="fa-solid fa-code-branch"></i> Switch (${col.models.length})
               </button>`
            : ""
        }
      </div>
      <div><span class="vectfox-db-tech-label">Collection ID:</span> <code class="vectfox-db-tech-id">${StringUtils.escapeHtml(col.id)}</code></div>
    </div>
  `);

  $("#vectfox_tech_switch_model")
    .off("click")
    .on("click", (e) => {
      e.stopPropagation();
      if (_callbacks.onSwitchModel && editorState.collection) {
        _callbacks.onSwitchModel(editorState.collection);
      }
    });
}

function _renderEditor() {
  $("#vectfox_activation_collection_name").text(editorState.collectionName);

  _renderStatusCheck();
  _renderLocksSection();
  _renderTechDetails();

  // Triggers
  $("#vectfox_triggers_input").val((editorState.triggers || []).join("\n"));
  $("#vectfox_trigger_match_mode").val(editorState.triggerMatchMode);
  $("#vectfox_trigger_scan_depth").val(editorState.triggerScanDepth);
  $("#vectfox_trigger_case_sensitive").prop("checked", editorState.triggerCaseSensitive);

  // Conditions
  const ruleCount = editorState.conditions.rules?.length || 0;
  $("#vectfox_conditions_enabled").prop("checked", editorState.conditions.enabled);
  $("#vectfox_conditions_logic").val(editorState.conditions.logic || "AND");
  $("#vectfox_conditions_details").prop("open", editorState.conditions.enabled || ruleCount > 0);
  _renderConditionRules();

  // Prompt Context & Injection
  $("#vectfox_collection_context").val(editorState.context || "");
  $("#vectfox_collection_xml_tag").val(editorState.xmlTag || "");
  const posValue = editorState.position !== null ? String(editorState.position) : "";
  $("#vectfox_collection_position").val(posValue);
  $("#vectfox_collection_depth").val(editorState.depth ?? 2);
  $("#vectfox_collection_depth_value").text(editorState.depth ?? 2);
  $("#vectfox_collection_depth_row").toggle(editorState.position === 1);

  $("#vectfox_tech_details").prop("open", false);
}

function _saveSettings() {
  const collId = editorState.collectionId;
  if (!collId) return;

  const triggersRaw = $("#vectfox_triggers_input").val() || "";
  const triggers = triggersRaw
    .split(/[\n,]/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  const contextPrompt = $("#vectfox_collection_context").val() || "";
  const xmlTagRaw = $("#vectfox_collection_xml_tag").val() || "";
  const xmlTag = xmlTagRaw.replace(/[^a-zA-Z0-9_-]/g, "");

  const positionRaw = $("#vectfox_collection_position").val();
  const position = positionRaw === "" ? null : parseInt(positionRaw, 10);
  const parsedDepth = parseInt($("#vectfox_collection_depth").val(), 10);
  const depth = position === 1 ? (Number.isFinite(parsedDepth) ? parsedDepth : 2) : null;

  // Apply chat lock toggle (only if a chat is open)
  const currentChatId = getCurrentChatId();
  if (currentChatId && !$("#vectfox_lock_this_chat").prop("disabled")) {
    if ($("#vectfox_lock_this_chat").prop("checked")) {
      setCollectionLock(collId, currentChatId);
    } else {
      removeCollectionLock(collId, currentChatId);
    }
  }

  // Apply character lock toggle (only if a single character is active)
  const currentCharId = getCharacterLockKey(getContext());
  if (currentCharId && !$("#vectfox_lock_this_char").prop("disabled")) {
    if ($("#vectfox_lock_this_char").prop("checked")) {
      setCollectionCharacterLock(collId, String(currentCharId));
    } else {
      removeCollectionCharacterLock(collId, String(currentCharId));
    }
  }

  setCollectionMeta(collId, {
    alwaysActive: false,
    triggers,
    triggerMatchMode: $("#vectfox_trigger_match_mode").val() || "any",
    triggerScanDepth: parseInt($("#vectfox_trigger_scan_depth").val(), 10) || 5,
    triggerCaseSensitive: $("#vectfox_trigger_case_sensitive").prop("checked"),
    context: contextPrompt,
    xmlTag,
    position,
    depth,
  });

  setCollectionConditions(collId, {
    enabled: $("#vectfox_conditions_enabled").prop("checked"),
    logic: $("#vectfox_conditions_logic").val() || "AND",
    rules: editorState.conditions.rules || [],
  });

  closeCollectionSettings(true);
  _callbacks.renderCollections?.();
  document.dispatchEvent(new CustomEvent("vectfox:collections-updated"));
  toastr.success("Collection settings saved", "VectFox");
}

// ============================================================================
// CONDITION RULES RENDERER
// ============================================================================

function _renderConditionRules() {
  const rules = editorState.conditions.rules || [];
  $("#vectfox_conditions_count_badge").text(`${rules.length} rule${rules.length === 1 ? "" : "s"}`);
  const $container = $("#vectfox_conditions_list");

  if (rules.length === 0) {
    $container.html('<div class="vectfox-empty-rules">No conditions yet. Click "+ Add Rule" to add one.</div>');
    return;
  }

  $container.html(rules.map((rule, idx) => _renderConditionRule(rule, idx)).join(""));
  _bindConditionRuleEvents();
}

function _renderConditionRule(rule, index) {
  const typeOptions = CONDITION_TYPES.map(
    (t) => `<option value="${t.value}" ${rule.type === t.value ? "selected" : ""}>${t.label}</option>`,
  ).join("");

  return `
    <div class="vectfox-condition-rule" data-rule-index="${index}">
      <div class="vectfox-condition-row">
        <select class="vectfox-condition-type" data-rule-index="${index}">
          ${typeOptions}
        </select>
        <label class="vectfox-condition-negate">
          <input type="checkbox" ${rule.negate ? "checked" : ""} data-rule-index="${index}">
          NOT
        </label>
        <button type="button" class="vectfox-btn-icon vectfox-condition-remove" data-rule-index="${index}" aria-label="Remove rule">
          <i class="fa-solid fa-trash"></i>
        </button>
      </div>
      <div class="vectfox-condition-settings" data-rule-index="${index}">
        ${_renderConditionSettings(rule, index)}
      </div>
    </div>
  `;
}

function _renderConditionSettings(rule, index) {
  const settings = rule.settings || {};

  switch (rule.type) {
    case "keyword":
    case "pattern":
      return `
        <div class="vectfox-pattern-condition-wrapper">
          <div class="vectfox-pattern-row">
            <textarea class="vectfox-pattern-input" placeholder="Patterns (one per line)&#10;Plain text or /regex/i"
                      data-field="patterns" data-rule-index="${index}"
                      rows="3">${StringUtils.escapeHtml((settings.patterns || settings.values || []).join("\n"))}</textarea>
          </div>
          <div class="vectfox-pattern-options">
            <div class="vectfox-option-row">
              <label>Match mode:</label>
              <select data-field="matchMode" data-rule-index="${index}">
                <option value="any" ${settings.matchMode === "any" ? "selected" : ""}>Any pattern matches</option>
                <option value="all" ${settings.matchMode === "all" ? "selected" : ""}>All patterns must match</option>
              </select>
            </div>
            <div class="vectfox-option-row">
              <label>Scan depth:</label>
              <input type="number" data-field="scanDepth" data-rule-index="${index}" min="1" max="100" value="${settings.scanDepth || 10}">
              <small>messages</small>
            </div>
            <div class="vectfox-option-row">
              <label>Search in:</label>
              <select data-field="searchIn" data-rule-index="${index}">
                <option value="all" ${settings.searchIn === "all" ? "selected" : ""}>All messages</option>
                <option value="user" ${settings.searchIn === "user" ? "selected" : ""}>User only</option>
                <option value="assistant" ${settings.searchIn === "assistant" ? "selected" : ""}>Assistant only</option>
              </select>
            </div>
            <div class="vectfox-option-row">
              <label class="vectfox-checkbox-label">
                <input type="checkbox" data-field="caseSensitive" data-rule-index="${index}" ${settings.caseSensitive ? "checked" : ""}>
                Case sensitive
              </label>
            </div>
          </div>
        </div>
      `;

    case "speaker":
    case "characterPresent":
      return `
        <input type="text" placeholder="Character names (comma-separated)"
               value="${StringUtils.escapeHtml((settings.values || []).join(", "))}"
               data-field="values" data-rule-index="${index}">
        <select data-field="matchType" data-rule-index="${index}">
          <option value="any" ${settings.matchType === "any" ? "selected" : ""}>Any matches</option>
          <option value="all" ${settings.matchType === "all" ? "selected" : ""}>All must match</option>
        </select>
      `;

    case "messageCount":
    case "swipeCount":
      return `
        <input type="number" placeholder="Count" min="0" value="${settings.count || 0}" data-field="count" data-rule-index="${index}">
        <select data-field="operator" data-rule-index="${index}">
          <option value="eq" ${settings.operator === "eq" ? "selected" : ""}>Exactly</option>
          <option value="gte" ${settings.operator === "gte" ? "selected" : ""}>At least</option>
          <option value="lte" ${settings.operator === "lte" ? "selected" : ""}>At most</option>
        </select>
      `;

    case "emotion": {
      const emotionOptions = VALID_EMOTIONS.map(
        (e) => `<option value="${e}" ${(settings.values || []).includes(e) ? "selected" : ""}>${e}</option>`,
      ).join("");
      const expressionsStatus = getExpressionsExtensionStatus();
      return `
        <div class="vectfox-emotion-condition-wrapper">
          <div class="vectfox-conditions-notice vectfox-notice-${expressionsStatus.level} vectfox-emotion-notice">
            ${StringUtils.escapeHtml(expressionsStatus.message)}
          </div>
          <div class="vectfox-emotion-controls">
            <select multiple data-field="values" data-rule-index="${index}" class="vectfox-multi-select">
              ${emotionOptions}
            </select>
            <select data-field="detectionMethod" data-rule-index="${index}">
              <option value="auto" ${settings.detectionMethod === "auto" ? "selected" : ""}>Auto (recommended)</option>
              <option value="expressions" ${settings.detectionMethod === "expressions" ? "selected" : ""}>Expressions only</option>
              <option value="patterns" ${settings.detectionMethod === "patterns" ? "selected" : ""}>Patterns only</option>
              <option value="both" ${settings.detectionMethod === "both" ? "selected" : ""}>Both must match</option>
            </select>
          </div>
        </div>
      `;
    }

    case "isGroupChat":
      return `
        <select data-field="isGroup" data-rule-index="${index}">
          <option value="true" ${settings.isGroup === true ? "selected" : ""}>Is group chat</option>
          <option value="false" ${settings.isGroup === false ? "selected" : ""}>Is 1-on-1 chat</option>
        </select>
      `;

    case "generationType": {
      const genOptions = VALID_GENERATION_TYPES.map(
        (g) => `<option value="${g}" ${(settings.values || []).includes(g) ? "selected" : ""}>${g}</option>`,
      ).join("");
      return `
        <select multiple data-field="values" data-rule-index="${index}" class="vectfox-multi-select">
          ${genOptions}
        </select>
      `;
    }

    case "lorebookActive": {
      const availableWorlds = world_names || [];
      const worldOptions = availableWorlds
        .map((w) => {
          const safe = StringUtils.escapeHtml(w);
          return `<option value="${safe}">${safe}</option>`;
        })
        .join("");
      const selectedValues = settings.values || [];
      return `
        <div class="vectfox-lorebook-picker-wrapper">
          <div class="vectfox-lorebook-picker-row">
            <select class="vectfox-lorebook-select" data-rule-index="${index}">
              <option value="">-- Select Lorebook --</option>
              ${worldOptions}
            </select>
            <select class="vectfox-lorebook-entry-select" data-rule-index="${index}" disabled>
              <option value="">-- Select Entry (optional) --</option>
            </select>
            <button type="button" class="vectfox-db-btn vectfox-db-btn-sm vectfox-lorebook-add" data-rule-index="${index}">+ Add</button>
          </div>
          <div class="vectfox-lorebook-selected" data-rule-index="${index}">
            ${selectedValues
              .map((v) => {
                const sv = StringUtils.escapeHtml(v);
                return `<span class="vectfox-lorebook-tag" data-value="${sv}">${sv} <button type="button" class="vectfox-lorebook-remove" data-value="${sv}" data-rule-index="${index}">×</button></span>`;
              })
              .join("")}
          </div>
          <input type="hidden" data-field="values" data-rule-index="${index}" value="${StringUtils.escapeHtml(selectedValues.join(","))}">
        </div>
      `;
    }

    case "timeOfDay":
      return `
        <input type="time" value="${settings.startTime || "00:00"}" data-field="startTime" data-rule-index="${index}">
        <span>to</span>
        <input type="time" value="${settings.endTime || "23:59"}" data-field="endTime" data-rule-index="${index}">
      `;

    case "randomChance":
      return `
        <input type="number" placeholder="Probability %" min="0" max="100" value="${settings.probability || 50}" data-field="probability" data-rule-index="${index}">
        <span>%</span>
      `;

    default:
      return '<span class="vectfox-unknown-type">Unknown condition type</span>';
  }
}

function _bindConditionRuleEvents() {
  const $root = $("#vectfox_conditions_list");

  $root.find(".vectfox-condition-type").on("change", function (e) {
    e.stopPropagation();
    const idx = $(this).data("rule-index");
    editorState.conditions.rules[idx].type = $(this).val();
    editorState.conditions.rules[idx].settings = {};
    _markDirty();
    _renderConditionRules();
  });

  $root.find(".vectfox-condition-negate input").on("change", function (e) {
    e.stopPropagation();
    const idx = $(this).data("rule-index");
    editorState.conditions.rules[idx].negate = $(this).prop("checked");
    _markDirty();
  });

  $root.find(".vectfox-condition-remove").on("click", function (e) {
    e.preventDefault();
    e.stopPropagation();
    const idx = $(this).data("rule-index");
    editorState.conditions.rules.splice(idx, 1);
    _markDirty();
    _renderConditionRules();
  });

  $root
    .find(".vectfox-condition-settings input, .vectfox-condition-settings select, .vectfox-condition-settings textarea")
    .on("change", function (e) {
      e.stopPropagation();
      const idx = $(this).data("rule-index");
      const field = $(this).data("field");
      if (!field) return;

      let value = $(this).val();
      if (field === "patterns" && typeof value === "string") {
        value = value.split("\n").map((v) => v.trim()).filter(Boolean);
      } else if (field === "values" && typeof value === "string") {
        value = value.split(",").map((v) => v.trim()).filter(Boolean);
      }
      if ($(this).prop("multiple")) value = $(this).val() || [];
      if ($(this).attr("type") === "checkbox") value = $(this).prop("checked");
      if (field === "isGroup") value = value === "true";
      if (["count", "probability", "scanDepth"].includes(field)) value = parseInt(value, 10) || 0;

      if (!editorState.conditions.rules[idx].settings) {
        editorState.conditions.rules[idx].settings = {};
      }
      editorState.conditions.rules[idx].settings[field] = value;
      _markDirty();
    });

  $root.find(".vectfox-lorebook-select").on("change", async function (e) {
    e.stopPropagation();
    const idx = $(this).data("rule-index");
    const worldName = $(this).val();
    const $entrySelect = $root.find(`.vectfox-lorebook-entry-select[data-rule-index="${idx}"]`);

    if (!worldName) {
      $entrySelect.prop("disabled", true).html('<option value="">-- Select Entry (optional) --</option>');
      return;
    }

    $entrySelect.prop("disabled", true).html('<option value="">Loading…</option>');
    try {
      const worldData = await loadWorldInfo(worldName);
      if (worldData && worldData.entries) {
        const entryOptions = Object.values(worldData.entries)
          .map((entry) => {
            const name = entry.comment || entry.key?.join(", ") || `Entry ${entry.uid}`;
            return `<option value="${StringUtils.escapeHtml(String(entry.uid))}">${StringUtils.escapeHtml(name)}</option>`;
          })
          .join("");
        $entrySelect.html(`<option value="">-- Entire Lorebook --</option>${entryOptions}`).prop("disabled", false);
      }
    } catch (error) {
      console.error("VectFox: Failed to load world info", error);
      $entrySelect.html('<option value="">-- Error loading entries --</option>');
    }
  });

  $root.find(".vectfox-lorebook-add").on("click", function (e) {
    e.preventDefault();
    e.stopPropagation();
    const idx = $(this).data("rule-index");
    const $worldSelect = $root.find(`.vectfox-lorebook-select[data-rule-index="${idx}"]`);
    const $entrySelect = $root.find(`.vectfox-lorebook-entry-select[data-rule-index="${idx}"]`);
    const $selected = $root.find(`.vectfox-lorebook-selected[data-rule-index="${idx}"]`);
    const $hidden = $root.find(`input[data-field="values"][data-rule-index="${idx}"]`);

    const worldName = $worldSelect.val();
    if (!worldName) {
      toastr.warning("Please select a lorebook first", "VectFox");
      return;
    }

    const entryUid = $entrySelect.val();
    const valueToAdd = entryUid ? `${worldName}:${entryUid}` : worldName;
    // From the rule, not the hidden field: names can contain commas.
    const currentValues = [...(editorState.conditions.rules[idx].settings?.values || [])];
    if (currentValues.includes(valueToAdd)) {
      toastr.info("Already added", "VectFox");
      return;
    }

    currentValues.push(valueToAdd);
    $hidden.val(currentValues.join(","));
    if (!editorState.conditions.rules[idx].settings) editorState.conditions.rules[idx].settings = {};
    editorState.conditions.rules[idx].settings.values = currentValues;
    _markDirty();

    const displayName = entryUid ? `${worldName}:${$entrySelect.find(":selected").text()}` : worldName;
    const sv = StringUtils.escapeHtml(valueToAdd);
    $selected.append(
      `<span class="vectfox-lorebook-tag" data-value="${sv}">${StringUtils.escapeHtml(displayName)} <button type="button" class="vectfox-lorebook-remove" data-value="${sv}" data-rule-index="${idx}">×</button></span>`,
    );
    _bindLorebookRemoveButtons();
    $worldSelect.val("");
    $entrySelect.prop("disabled", true).html('<option value="">-- Select Entry (optional) --</option>');
  });

  _bindLorebookRemoveButtons();
}

function _bindLorebookRemoveButtons() {
  $("#vectfox_conditions_list .vectfox-lorebook-remove")
    .off("click")
    .on("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      const idx = $(this).data("rule-index");
      const valueToRemove = $(this).attr("data-value");
      const $hidden = $(`#vectfox_conditions_list input[data-field="values"][data-rule-index="${idx}"]`);

      const next = (editorState.conditions.rules[idx]?.settings?.values || []).filter((v) => v !== valueToRemove);
      $hidden.val(next.join(","));
      if (editorState.conditions.rules[idx]?.settings) {
        editorState.conditions.rules[idx].settings.values = next;
      }
      _markDirty();
      $(this).closest(".vectfox-lorebook-tag").remove();
    });
}
