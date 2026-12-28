# VectFox — Findings Log

**This file is a findings log, not project instructions.**

It records what is still open after the cleanup on `claude/laughing-gauss-utewp6`
and the **VectFox v4 Overhaul** on `feat/vectfox-v4-overhaul` (plus Similharity
plugin `v3.4.0` on `Similharity-Plugin`). Items fixed during those passes have
been removed or updated below; `git log` holds the full history (including Phase
1 bug fixes, Auto-Reformat v2 IndexedDB checkpoints + 28k bounded ledger + Option
D vector-gated dedup, clean Qdrant dense/sparse split, parallel retrieval +
`embedQueryOnce`, independent Auto-Sync/Last-N, Simple View + 3 calibrated
presets, unified search, and gated cross-pipeline Agent Mode).

Three rules still apply:

- **Characterization tests pin current behaviour, including bugs.** Fixing a
  bug means editing its test on purpose.
- **Confirm intent before deleting defensive-looking code.**
  `tests/dead-code-deletion-contract.test.js` protects 61 contract assertions
  including tripwires (the `case 'chat':` throw in `generateCollectionId`,
  `core/emotion-classifier.js`, removed-provider cleanup helpers, etc.).
- **No native `confirm()` / `prompt()` calls.** Always use
  `confirmDialog` / `promptDialog` from `ui/popup-dialogs.js` so dialogs work
  cleanly in both SillyTavern and SillyBunny.

---

## 1. Known defects & active design notes

- **Semantic lorebook retrieval must run from the generate interceptor**
  (`injectSemanticLorebook`, called by `vectfox_rearrangeChat`).
  `GENERATION_STARTED` fires before the message being sent is in the chat, in
  both SillyTavern and SillyBunny, and so does SillyTavern's
  `GENERATION_AFTER_COMMANDS`; using them makes retrieval lag one message.
- **A failed EventBase window must be recorded** (`recordFailedWindow`,
  `eventbase_failed_windows`): the tip, the last-window check and the auto-sync
  marker all assume everything before them is done, so nothing else brings it
  back. Auto-Sync gives up on a window after three failed runs; Continue
  doesn't.
- **EventBase ingestion is three files:** `eventbase-workflow.js` (the run, and
  retrieval), `eventbase-windows.js` (which windows to extract) and
  `eventbase-batches.js` (extract, insert, mark). `tests/eventbase-workflow.test.js`
  tests them together through the public functions.
- **EventBase retrieval is two files:** `eventbase-retrieval.js` (queries and
  the order of steps, `retrieveEvents`) and `eventbase-ranking.js` (filter,
  score, de-duplicate; no I/O). `tests/eventbase-retrieval.test.js` tests them
  together.
- **Retrieval before a generation starts in `rearrangeChat`**
  (`chat-vectorization.js`). Its ChunkBase part is `chunk-retrieval.js` (which
  collections, what they return), `chunk-selection.js` (`selectChunks`: which
  chunks survive) and `chunk-injection.js` (write into the prompt).
  `tests/chunk-injection.test.js` tests them together.
- **A chunk score of 0 or none counts as 1.0** (`queryAndMergeCollections`) on
  purpose: Standard without the plugin reports no scores.
- **"Lorebook Active" rules see the previous message's entries**
  (`generation-turn.js`). The host scans lorebooks after its generate
  interceptors, and a scan of our own is not free of side effects: even a dry
  run uses up entries other extensions force-activated.
- **Every retrieval path must check that its turn is still the newest before it
  writes a prompt** (`isCurrent`): a stopped generation's search keeps running.
- **Content vectorizing (everything but chat) is three files:**
  `content-vectorization.js` (the run, `vectorizeContent`), `content-sources.js`
  (load and clean) and `content-chunks.js` (split, keywords, metadata, hash).
- **A content collection gets its name, lock and registration before the
  insert**, with `unfinished` in its metadata until every chunk is stored.
  Continue finishes that run with the choices stored there, and refuses when
  `runHash` shows that the content or a setting has changed. Collections left
  by a stopped run of 4.5.0 or earlier have no such marker, so Continue can't
  find them.
- **`reindexLorebookNow` passes the old metadata on** (`keepMeta`): locks,
  triggers, name and on/off. It still deletes before it inserts.
- **`core/`, `backends/` and `utils/` don't import `ui/`, and no files import
  each other in a circle**, `await import()` included.
  `tests/import-integrity.test.js` fails otherwise. The interface is handed in:
  `core/progress.js` (the panel registers itself) and `askAboutRenames` of
  `injectSemanticLorebook`. `core/search-debug-data.js` holds what
  `ui/search-debug.js` shows. `core/collection-registry.js` (the list of
  collections) and `core/plugin-status.js` are apart from `collection-loader.js`
  so that backends can use them; it re-exports both.
- **The "Last Search" window (`ui/search-debug.js`) shows recorded reasons
  only** (`explainOutcome`): a step that drops a chunk or lorebook entry must
  call `recordChunkFate`. EventBase records nothing there.
- **Every window on top of the main one is made by `openWindow`**
  (`ui/console/shell.js`), which handles focus, keys, clicks outside and
  closing (`beforeClose` asks about unsaved changes). A closing window loses its
  IDs at once and fades out, so it can be opened again. What windows look like
  is in `ui/console/` (`form.js` has the shared rows and buttons), what they do
  in `ui/`. Questions (`confirmDialog`) are still the host's own popups.
- **Add content is a tab** (`ui/console/add/markup.js`,
  `ui/content-vectorizer.js`). Diagnostics is `ui/diagnostics.js`, the search
  test `ui/query-tester.js`.
- **Entry rules and collection rules share one editor** (`ui/console/rules.js`);
  `readRule` also reads the older shapes that are stored.
- **SillyBunny styles every `h3` with an ID in the selector**: ours need two IDs,
  or `!important` as in `styles/console/windows.css`.
- **Host compatibility checks:** `HOST_DIR=<host checkout> npx vitest run
  tests/import-integrity.test.js` checks host imports, and `HOST_DIR=<host
  checkout> npm run test:smoke` loads VectFox in that host. CI
  (`.github/workflows/tests.yml`) runs both; SillyBunny staging only warns.
- **Every settings control is listed in `smoke/settings-fields.json`**, and
  `smoke/settings.smoke.js` checks that each one saves and comes back after a
  reload. Moving a control keeps its ID; adding or removing one means editing
  that list. Keys, buttons and controls that need a collection are listed but
  only checked for presence. `smoke/windows.smoke.js` opens and closes every
  window. The smoke tests run one at a time because they share a settings file.
- **The VectFox window is `ui/console/` with `styles/console/`**
  (`plans/holographic-ui.md`). Colours and fonts are variables on `.vf-ui`,
  chosen by `data-vf-place`; nothing there styles anything outside it. The look
  is inspired by a game: draw our own art, never use its logos or images.
- **The settings are a list of rows, `ui/console/settings/groups.js`**, which
  `panel.js` builds and filters. `ui/ui-manager.js` saves the values, with
  handlers that it binds once at startup, by element ID: hide a row (its
  `when`), never rebuild it. A control changed by something else than the user
  must be in `_syncAdvancedControlsFromSettings`.
- **"Changed" compares with the last picked preset** (`ui_preset`), else with
  `defaultSettings` (`ui/console/settings/baseline.js`).
- **The Archive tab is `ui/console/archive/`:** `archive.js` (draws, listens),
  `state.js` (the list, filters), `list.js` (markup), `actions.js`, `search.js`,
  `entries.js` (entry cache), `map.js` and `scene.js` (the 3D map). `ui/db-search.js` does the searching and has
  no interface. `draw()` replaces the markup, so find elements again after it.
  Class names are shared by the whole window: `.vf-row` is a setting.
- **The 3D map is two files:** `map.js` decides what it shows, `scene.js` draws
  it (WebGL2, no library) and is loaded when the Archive first opens. It stops
  drawing when its canvas has no size, the page is hidden, or (Reduced, Off)
  nothing moves; `smoke/map.smoke.js` checks that. It lowers its resolution for
  good after many slow frames. Without WebGL2 or a real graphics card the SVG
  drawing stays, so tests must override `failIfMajorPerformanceCaveat`. Long
  runs reach it as `vectfox:progress`, sent by `ui/progress-tracker.js`. Speed
  on real phones and computers is not measured yet.
- **Whoever adds, removes or changes collections dispatches
  `vectfox:collections-updated`**, with `contentsChanged: true` when entry
  counts or contents changed.
- **The plugin forgets Qdrant's address when the server restarts**, and then
  leaves Qdrant out of `/collections` (`qdrantScanned: false`). Discovery
  (`core/collection-loader.js`) connects first (`connectQdrant`) and never
  unregisters a `qdrant:` collection that it couldn't look for: retrieval only
  searches registered collections, and `refreshWIStatus` turns
  `enabled_world_info` off when no lorebook is registered.
  `discoverAtStartup` throws until the storage could be searched, so that
  `index.js` tries again.
- **Metadata of missing collections is deleted only on "Refresh"**
  (`loadCollections`, `tidy`), and only if `isLastScanComplete()`.
- **A lorebook that turns on only by keywords or rules is never searched** in a
  chat where no lorebook is locked: `refreshWIStatus` counts locks only and
  turns `enabled_world_info` off.
- **To send the user to a setting, call `openSetting(id)`**: in `core/` from
  `core/open-setting.js`, where the window registers itself.
- **The card (`ui/console/card.js`) is an inline drawer without a toggle:**
  SillyBunny lists one page per child of `#extensions_settings2`, named by its
  drawer header, and skips a child without one. It also boxes the card's
  rows (`.ds-pref-group`), which our CSS undoes.
- **Full-screen windows need `100vw`/`100dvh`, not `inset: 0`:** SillyTavern's
  `<html>` has a transform, so it frames fixed elements, and on phones it has no
  height.
- **Two different "is this CJK?" tests.** `core/eventbase-extractor.js` `_detectScript`
  (0.6 / 0.2 of cjk+latin) and `_inferLanguageHint` (< 0.15). Ranges differ
  from `core/script-segmentation.js` too (§3.2). Low impact for
  English-majority content.
- **10 empty `catch {}` blocks** in `core/`: `api-keys.js`,
  `collection-loader.js`, `core-vector-api.js`,
  `model-config-notifier.js`, `reformat-idb.js` (2), `reformat-store.js` (2),
  `tokenizer-lock.js`, `world-info-integration.js`.
- **Pointless local aliases:** `eventbase-extractor.js` `prompt = basePrompt`,
  `collection-loader.js` `cacheKey = registryKey`.
- **Auto-Reformat v2 architecture (`core/reformat-idb.js`,
  `core/reformat-store.js`, `core/reformat-dedup.js`, `ui/reformat-review.js`):**
  Batches run in sequence against a **28,000-character hard-bounded ledger**
  (full bodies for referenced entries, name + first sentence for secondary
  entries, capped names list for the rest) with alias folding, chronological
  extensions, system/user prompt split, and explicit contradiction rules. Each
  batch checkpoints to browser IndexedDB with `Retry-After` backoff and
  cancel/resume. Before saving, Option D vector-gated LLM dedup embeds
  candidates once, reconciles borderline duplicates (optionally against an
  existing collection), and reuses those vectors on insert. The review modal
  defaults to Flagged/Merged/All tabs with 50-card pagination and a lazy source
  drawer.
- **The ledger's detail is a setting because models differ**
  (`reformat_ledger_detail`). Shown entry bodies ('full'), Gemini 3.5 Flash
  Lite wrote half as many entries and kept 88% of the checklist (old
  independent batches: 99%); with names only ('names') it kept 99%. Haiku on
  'names' kept 100% but restated 27% of sentences. The default is 'full'
  (optimized for Claude Haiku 5.5 and stronger models); nothing auto-detects
  small models yet.
- **Auto-Reformat's check against existing collections compares similarity,
  never the search score** (`_findSimilarStored`): searches with keywords return
  ranks, and 0.96 or more is skipped as an exact duplicate. It had found nothing
  until 5.0. An update goes to the collection's own backend, and a changed text
  gives the entry a new hash (`applyExistingUpdates`). New facts whose update is
  declined, fails or would overwrite another one become an entry of their own.
  The thresholds are unmeasured on real existing collections.
- **The coverage check is report-only.** The per-batch repair call was
  removed: with it off, recall was unchanged, and its "missing facts" were
  mostly "See also" lines and paraphrased words, which produced junk and
  duplicate entries. Its fact tokens still include any lowercase word of 8+
  letters, so a faithful paraphrase can lower a paragraph's score.
- **Keyword tag boost is now bounded additive** (`core/keyword-boost.js`):
  `applyQueryKeywordBoost` adds `0.08 * Math.min(2.0, weight)` capped at `1.0`
  instead of forcing `1.0`. One-word tags still only match words
  `extractChatKeywords` returns (capitalised, mid-sentence) or multi-word
  phrases / acronyms.
- **Split Auto-Reformat entries are rejoined at retrieval**
  (`joinSplitEntriesStage`, `core/chunk-assembly.js`): Qdrant now uses a
  single `listChunks` pass preserving payload `text`, joins parts in order, and
  strips duplicate headers. A part edited by hand is used as edited.
- **`max_injected_chunks` (default 8) caps ChunkBase chunks only**, after chat
  dedup; lorebook (WI) entries and EventBase events have their own limits.
  Retrieval-time cross-collection dedup is still exact text only (write-time
  cross-source/collection dedup is handled by Auto-Reformat v2 Option D).
- **EventBase `should_persist` is true on every stored event** in the three
  real chats checked (347 of 347; two extraction models), so its weight acts as
  a near-constant until prompts/models differentiate ephemeral vs persistent
  events.
- **Relevance floor (`eventbase_min_similarity` & ChunkBase `score_threshold`):**
  The EventBase default is `null`: `resolveMinSimilarity` (`core/presets.js`)
  picks the value for the embedding model. The floor is sent with every query,
  because Standard without the plugin returns no scores to check afterwards.
  With the floor off, Standard still applies ChunkBase's `score_threshold` to
  EventBase queries. Simple View
  presets (`core/presets.js`) auto-calibrate per embedding model (`0.60` Gemini
  2, `0.45` Qwen3, `0` unknown/local). On Qdrant, `minSimilarity` is enforced
  on both dense and sparse prefetch legs via Similharity `3.3.5+` (EventBase
  rerank) and `3.4.0+` (`/chunks/hybrid-query` for ChunkBase/WI/Reformat
  Dedup); older plugins ignore it gracefully. Single-sentence calibration was
  measured on real chats; multi-message query calibration has not yet been
  re-measured.
- **Shared per-turn embedding (`embedQueryOnce`, `core/core-vector-api.js`):**
  Calls Similharity `/get-embedding` once per turn (accepts both `vector` and
  legacy `embedding` response fields; memoizes `404/405/501` fallback) and
  reuses the dense vector across ChunkBase, World Info, and Agent Mode
  `lore_queries`. In EventBase it only fits the context query: the user's last
  message is a different text and gets its own embedding.
- **EventBase Auto-Sync & Last-N (`core/eventbase-autosync.js`,
  `core/eventbase-last-n-injection.js`):** Auto-Sync window
  (`eventbase_autosync_window_turns`) is independent of backfill window sliders
  (which live in `ui/content-vectorizer.js`). Default injection format is
  `'compact'` (chronological).
- **Gated Cross-Pipeline Agent Mode (`core/agentic-retrieval.js`,
  `core/prompts-i18n.js`):** `shouldInvokePlanner` skips the planner LLM on
  short routine turns (`<25` chars, no EN/CJK recall cue, `≥3` pre-search hits;
  logs `mode=GATED_SKIP`). When invoked, the planner can return `queries: []`
  and/or `0–2` `lore_queries` fanned out in parallel to active ChunkBase
  collections.
- **EventBase duplicate suppression compares wording**
  (`DUPLICATE_TEXT_SIMILARITY` = 0.4 word Jaccard). Calibrated on English
  events only; the CJK path (character pairs) is unit-tested, not measured.
- **JSON schema (`response_format`) for Auto Reformat** was measured and not
  adopted: no completeness gain, lower recall for Flash Lite, and no parse
  failures to fix. Through ST's proxy it would have to be sent as
  `json_schema`; ST does not forward a raw `response_format` to OpenRouter, so
  `agentic-retrieval.js`'s `response_format: json_object` is currently dropped
  (harmless — its parser accepts plain JSON).
- **Similharity plugin (`Similharity-Plugin` branch, `v3.4.1`):**
  - Now **zero-install** (no `npm install` required; built-in `sanitize` and
    `joinUrlPath`, lazy-loaded `vectra` from SillyTavern's `node_modules`).
  - `queryCollection` uses `/points/query` since `3.4.1`, and `/points/search`
    (being retired by Qdrant) only on servers older than 1.10.

Corrections to the original audit: the purge in `collection-loader.js` already
receives plugin backend names (no remap needed); the `String()` coercions in
`chunking.js` are the non-string arms of ternaries; the
`eventbase-workflow.js` "aliases" are snapshots taken before mutation.

## 2. Test-only / external surfaces (keep)

`core/emotion-classifier.js` has no internal consumers; it exists for
`window.VectFoxEmotionClassifier`, an external API used by the Cotton-Tales
extension. Do not delete it as unused.

The `summarize_*` settings are the shared LLM config (EventBase, Agent Mode,
Auto-Reformat). The UI calls them "Main LLM". The summarizer they were named after is gone; do not remove or
rename them without a settings migration.

`deleteContentCollection` and `_purgeCollectionFolderForTestCleanup` are used
only by the manual Playwright file `tests/Eventbase-test.spec.js`. `putPages`,
`getPageBodies`, `addToBasket`, `addCustomPattern`, `buildReformatPrompt` and
`getReformatCheckpoint` are used only by unit tests.

`backends/qdrant.js` `knownSources`, `core/providers.js`
`REMOVED_PROVIDER_SETTING_KEYS`, and the `bananabread_api_key` cleanup in
`api-keys.js` mention removed providers on purpose (old registry keys and
settings migration).

## 3. Duplication left in place

### 3.1 The three LLM feature modules

`eventbase-extractor.js`, `reformat-extractor.js` and
`agentic-retrieval.js` share `core/llm-transport.js` but keep separate error
classes, config resolvers and JSON-repair parsers by design ("this feature must
stand on its own…" — `core/reformat-schema.js`). `_parseJsonArray` and
`_parseReformatArray` are the same algorithm. Revisit only as a deliberate
trade of isolation for less code.

### 3.2 CJK ranges

`core/script-segmentation.js` is the widest definition; `keyword-boost.js`
declares its own `CJK_CHAR_RE` (no Hangul); eventbase-extractor uses
a third set. Unifying changes tokenisation and scoring — needs a retrieval
before/after comparison.

### 3.3 `corpus-stats.js` `_pluginBackendName`

Same logic as `collection-ids.js` `getRegistryBackend`. Blocked by
`tests/corpus-stats.test.js`, whose `script.js` / `extensions.js` mocks lack
the exports `collection-ids.js` imports.

### 3.4 Small idioms

- `_simpleHash` (eventbase-extractor) and `_djb2` (eventbase-windows) are
  byte-identical and could be merged.
- Snippet builders disagree on order: `eventbase-store.js` slices then
  normalises whitespace; `prompts-i18n.js` normalises then slices.
- ~12 inline clamps, ~8 score-desc comparators, ~17 truncate-with-ellipsis
  sites, 81 direct `extension_settings.vectfox` reads, `/api/plugins/similharity/`
  string-built in many places, the `/chunks/list` envelope built 4+ times.
- `DEFAULT_MAX_TOKENS` / `DEFAULT_TIMEOUT_MS` mean different values in
  eventbase-extractor / reformat-extractor.
- Collection prefix literals bypass `COLLECTION_PREFIXES` in
  `world-info-integration.js`, `lorebook-invalidation.js`,
  `eventbase-workflow.js`, `ui/ui-manager.js`.

## 4. Complexity inventory (not refactored)

| Lines | Function |
|---|---|
| 259 | `api-keys.js` `migrateLegacyApiKeys` (transient; deletion candidate) |
| 252 | `collection-export.js` `importCollection` |
| 239 | `wiki-search-index.js` `createWikiIndex` |
| 194 | `core-vector-api.js` `insertVectorItems` |

Decomposing these is a behaviour-risk exercise that needs its own plan and
tests.

## 5. Do not touch

`core/vendor/` is third-party (TinySegmenter, jieba WASM).
