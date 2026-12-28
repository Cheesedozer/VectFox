# Changelog

## Unreleased

- **Qdrant collections are there right after the server starts.** After a restart, the first page load didn't find them, took them off VectFox's list and turned "Find lorebook entries by meaning" off, so nothing was retrieved until you reloaded the page. VectFox now connects to Qdrant before it looks, keeps trying for about two minutes while Qdrant starts, and keeps every collection on the list meanwhile.
- **Refresh no longer deletes names, locks and rules while Qdrant is off.** The Archive says that Qdrant isn't answering instead.
- **One failed request at startup no longer makes VectFox think the server plugin is missing** until the page is reloaded.
- **The lock switches in "Settings and locks" look switched off when they can't be used,** and keep an unsaved choice when the host loads the same chat again.

## 5.0.0

VectFox has a new interface. Your settings, collections and keys stay as they are.

### The new window

- **One window with three tabs: Archive, Add content and Settings.** Open it from the VectFox card in the Extensions panel, which also shows the state of the open chat and its Auto-Sync switch.
- **The Archive replaces the Database Browser.** Your collections circle a 3D fox as planets: the pattern shows what they are, the size how much they hold, and the colour whether this chat uses them. The list beside it does everything the browser did. Without a graphics card, a flat drawing takes the map's place.
- **Settings are sorted by what they are for.** *Essentials* shows what most people need, *Everything* shows the rest, and *Changed* lists what differs from your preset, each with an Undo. *Find any setting* also knows the old names. Each setting and each key now exists only once.
- **Add content is a tab.** What you typed stays while you look elsewhere.
- **All other windows are redesigned too,** and those with unsaved work ask before they close.
- **Choose the look and the motion.** Use VectFox's own colours or *Match SillyTavern*, with *Full*, *Reduced* or *Off* motion. It works on phones and with the keyboard alone.

### Fixed

- **Searching by meaning works in the Archive.** In the Database Browser it never found anything.
- **Auto-Reformat's check against existing collections works.** It had never found a duplicate. New facts now go into the stored entry after you review them, and are kept as an entry of their own if that fails or you decline.
- **Picking a preset updates every setting on screen.** Three kept showing the old value. "Reset weights" no longer sets outdated weights.
- **"Repair all" in Diagnostics only runs and counts real repairs.**
- **Text cleaning rules change only when you save,** and a rule that can't work is pointed out first. Imported rules are still saved at once.
- **Discard in the entry editor also undoes changes to rules.**
- **A collection that couldn't be read keeps its name, locks and rules.** Metadata of missing collections is now deleted only when you refresh the list, not on every load, when Qdrant might just be off.
- **Names in chats and error messages are no longer read as HTML.**
- **VectFox no longer changes the size of SillyTavern's own fields and checkboxes on phones.**

## 4.8.0

- **Lorebook entry conditions now work.** Activation rules set on lorebook entries in the Entry Viewer were silently ignored during semantic lorebook retrieval; they now decide whether an entry is injected, including activation limits and cooldowns. Entries with rules that don't match will stop appearing.
- **Semantic lorebook search uses the message you just sent.** It ran before the new message was added to the chat, so its results and keyword rules were always one message behind.
- **Entry Viewer rules mean what they say.** Message count rules using "more than", "at most", "fewer than" or "exactly" were all treated as "at least", "solo chats only" was treated as "group chats only", and a 0% random chance was treated as 50%.
- **New installs start on Standard (Basic Mode)**, which needs no plugin or Qdrant server. Existing profiles keep their current backend.
- **The Similharity update warning now asks for v3.4.0**, the version the relevance floor needs.
- **Tests run on GitHub.** Unit tests, plus a check that VectFox loads in SillyTavern release and SillyBunny staging, run on every pull request and push to `main`.
- **Unused code removed.** For scripts that use VectFox's browser globals: `window.VectFox_LastSearch` and four helpers on `window.VectFox_WorldInfo` (`isLorebookVectorized`, `getVectorizationStatus`, `getVectorStats`, `enhanceEntriesUI`) are gone. `getSemanticEntries`, `VectFoxEmotionClassifier` and `vectfox_invalidateLorebook` stay. The switched-off summarize-before-store step is gone too; its LLM settings remain because EventBase, Agent Mode and Auto-Reformat use them.
- **"LLM Summarization" is now called "Main LLM".** Same settings, clearer name; your saved provider, model and keys are unchanged.
- **Tokenizer mismatch warnings are up to date.** VectFox kept using the tokenizer it first saw for a Qdrant collection until the page was reloaded, so it could warn after you had rebuilt the collection, or miss a real mismatch.
- **EventBase no longer loses messages when an LLM call fails.** Rate limits, timeouts and unreadable replies are retried up to twice. Messages that still fail are remembered, extracted on a later run, and a notice tells you about them. Auto-Sync gives up after three failed runs; **Continue** always tries again. Messages skipped by earlier versions are not recovered; re-vectorize the chat if you suspect gaps.
- **Chats without any events yet are no longer extracted from the start on every run**, which wasted LLM calls.
- **Auto-Sync no longer shows "partial" and its popup on every turn** for some chats that were already caught up.
- **EventBase memories are injected again on Standard without the plugin.** That setup reports no similarity scores, so **Min Similarity for Retrieval** rejected every event. The limit is now applied during the search itself, which also stops Standard with the plugin from dropping an event that only one of the two searches matched well.
- **Min Similarity for Retrieval now follows your embedding model** until you move the slider or pick a preset: 0.60 for Gemini Embedding 2, 0.45 for Qwen3 Embedding, off for other models. It was 0.60 for all of them. A saved value of exactly 0.60 is treated as the old default and becomes automatic once; if you chose it yourself for another model, set it again.
- **One less embedding call per message on Qdrant.** EventBase reuses the one already made for that turn.
- **Continue works for documents, web pages, wikis, transcripts, lorebooks and characters**, not just chats. It finishes a stopped or failed run in the same collection, with the settings that run started with. If the content or its settings changed, it says so instead of mixing two versions.
- **Stopped and failed runs leave a properly named collection.** Until now it had no name, and running again created a second one. Pressing Stop no longer shows an error. Unnamed leftovers from earlier versions can be deleted in the Database Browser.
- **Automatic lorebook re-indexing keeps the book's locks, name, triggers and on/off state.** It used to lock the book to whichever character or chat was open, and turned a paused book back on.
- **Web pages are saved under their title** instead of "url". Pages you already saved keep the old name.
- **Empty content shows an error** instead of storing the text "[object Object]".
- **"Lorebook Active" rules work.** They never matched before. They look at the entries that were active in the previous message, because the lorebook scan for the current one runs after VectFox.
- **Force-linked entries are no longer the first to go** when the chunk or size limit is reached. They now take their place right behind the entry that links to them.
- **An entry found through several summaries keeps its best score.** It used to get the lowest and could be dropped.
- **New "Last Search" button**, next to Debug Query. It shows what the last searches of lorebooks and documents found, and why each result was or wasn't injected. Chat memories (EventBase) are not included.
- **Stopping and sending again no longer mixes in the old search's results.**
- **Similharity 3.4.1 is ready for future Qdrant versions.** It no longer uses a search call that Qdrant is retiring. Updating is optional for now.

## 4.5.0

### Database Browser & Entry Viewer (Chunk Visualizer) Redesign

- **Unified top search bar (no separate Search tab):** Pressing **Enter** runs an instant, free **Exact Text** search with matched words highlighted and title hits ranked above body mentions; clicking **AI Search** runs semantic search when you only remember the gist. Topic tags populate automatically from results (no manual Scan step), results support **Best match** vs **Group by collection** and keyboard navigation (`↑`/`↓`/`Enter`), and edits/deletes in the Entry Viewer sync live back to open search results.
- **Single filter bar, inline Select mode & calmer cards:** Consolidated four separate filters into one bar (**All / Active here / Paused**, Type, Sort, **Other personas**, and **Select**). Replaced the separate Bulk Operations tab with in-place checkboxes and a contextual bottom bar (single confirmation for bulk delete). Simplified collection cards to surface status/warning pills (**Active here**, **Empty**, **Wrong embedding model**, **Paused**), **Use here / Active here**, **View Entries**, **Settings & Locks**, and a `⋯` overflow menu.
- **Merged maintenance & unified Settings & Locks:** Merged **Refresh Scan** and **Resync** into one **Refresh** button, moved **+ Import** to the header, and moved **Entry Size Check** (Size Inspector) and **Clear Saved Source Copies** into a **Tools ▾** menu. Combined activation rules, inline chat/character locks, and a plain-English **Status Check** (with Qdrant **Re-embed now**) into one **Settings & Locks** modal with unsaved-changes protection and topmost-modal `Escape` handling.
- **Data accuracy & Entry Viewer upgrades:** Fixed display name resolution across registry keys, aligned **Active here** with runtime activation (both chat and character locks count across all collection types), cleaned up metadata at both keys on delete, replaced `contenteditable` with an auto-sizing `<textarea>` and unified **Save Changes / Discard** header, added windowed deep jumps with **Load earlier**, fixed condition rule formatting, scoped CSS cleanly for SillyTavern & SillyBunny (desktop and phone widths), and split `ui/database-browser.js` into focused modules (`ui/db-search.js`, `ui/db-collection-settings.js`, `ui/db-transfer.js`).

### Wiki Picker & Rendered-HTML Scraping Redesign

- **One simple workflow (no Wiki Type dropdown, no regex bar, no pre-indexing):** Paste any Fandom, MediaWiki, or e621/e926 URL (including a direct article link or localized Fandom URL like `/es/`), click **Search & Pick Pages**, search page titles live (`prefixsearch` + `search` on MediaWiki/Fandom, self-adapting wildcard/fallback search on e621), browse live categories, tick pages into the split **Selected** pane, and click **Continue** to download only the uncached pages and hand them straight to Auto-Reformat and Vectorize.
- **Rendered HTML scraping (`action=parse`) with clean markdown conversion (`core/wiki-html-to-markdown.js`):** Replaced raw-wikitext scraping and `wikitext2plaintext` with MediaWiki's rendered HTML API and a DOM converter that preserves Fandom Portable Infoboxes, MediaWiki infoboxes, tables (`colspan`/`rowspan` + nested tables), tabbers (`.wds-tabber`, TabberNeue, classic), template/Lua output, `Trivia`, and `Quotes`, while stripping navboxes, galleries, refs, TOCs, thumbnails, and boilerplate sections (`See also`, `References`, `External links`, `Gallery`, `Navigation`, `Notes`), with automatic redirect resolution and canonical deduplication.
- **Faster & lighter storage (IndexedDB v2 zero-loss migration):** Split `pages` into `pages_meta` + `pages_body`, dropped unused raw markup, and stamped migrated v1 pages with `converterVersion: 1` so you can upgrade older cached pages with one click via **Refresh** in the **Cache** tab or Selected Pages card. Includes transparent in-memory fallback when IndexedDB is restricted.
- **Clean single path:** Removed the unmaintained SillyTavern Fandom Scraper server plugin fallback, the legacy one-shot `Scrape Wiki` path, the `Latest scrape` vs `Selection basket` toggle, `Fetch Everything`, and `core/vendor/wikitext2plaintext.js`. Optional fast title-only local indexing (for `/regex/` title searches) now lives under the Wiki Picker's **Advanced** tab. All modal dialogs use `confirmDialog` with SillyBunny CSS variable fallbacks.

### Simple View, Presets & UX Overhaul

- **New: Simple View + 3 one-click presets** (`Balanced RP`, `Deep Recall`, `Fast & Lean`) at the top of VectFox settings. Presets calibrate similarity floors automatically for your active embedding model (`0.60` for `google/gemini-embedding-2`, `0.45` for `qwen/qwen3-embedding`, `0` for unknown/local models) and never overwrite your API keys, endpoints, or models. Every existing option remains available under the collapsible **Advanced Settings** drawer (two-way synced with Simple View and remembered across reloads).
- **Tuned defaults for Qdrant Cloud + Gemini Embedding 2 + Claude Haiku 5.5:** Clean defaults out of the box (including `eventbase_min_similarity: 0.60`, `max_injected_chunks: 8`, compact chronological EventBase injection, and 11 dead/duplicate settings keys removed with one-time cleanup). Existing profiles keep their saved settings untouched — click **Balanced RP** in Simple View to opt in.
- **Standard mode labeled clearly as Basic Mode (local Vectra)** with BM25/RRF tuning tucked in a collapsed drawer.
- **SillyTavern & SillyBunny UI polish:** Fixed CSS selector casing (`#VectFox_settings`, `.VectFox_hint`, `#VectFox_provider_settings`), added SillyBunny CSS variable fallbacks, raised Chunk Visualizer modal z-index, replaced every native `confirm()`/`prompt()` popup with themed non-blocking dialogs (`ui/popup-dialogs.js`), stopped startup Qdrant toast spam, mounted Diagnostics modal cleanly on `document.body`, and fixed Diagnostics Copy Report Qdrant keys and 3 broken Fix buttons.

### Auto-Reformat v2 (Hands-Off Large-Document Ingestion)

- **Crash-safe IndexedDB checkpoints & cancel/resume:** Auto-Reformat jobs now persist every completed batch to browser IndexedDB (`core/reformat-idb.js`) with `Retry-After` rate-limit backoff and true Cancel/Resume support so 100+ page wikis and large books no longer lose progress on timeouts or reloads.
- **Bounded 28k entity ledger & contradiction handling:** Long multi-batch runs now hard-cap the running ledger at 28,000 characters (full bodies for directly referenced entries, name + first sentence for secondary entries, capped names list for the rest), fold aliases, extend entries chronologically, separate system/user prompts, and preserve contradictions explicitly instead of silently overwriting facts.
- **Vector-gated LLM deduplication (Option D) & existing-collection merge:** Before saving, Auto-Reformat embeds candidate entries once, uses vector similarity to flag only borderline duplicates for a targeted LLM merge check, supports deduplicating against an existing Qdrant collection, and reuses the already-computed vectors at save time (zero double-embedding cost).
- **Hands-off Review Modal:** Rebuilt around **Flagged / Merged / All** filter tabs, 50-card pagination, conflict badges, and a lazy source drawer so you only need to check flagged/merged items instead of auditing hundreds of clean entries.

### Retrieval, EventBase & Agent Mode

- **Clean Qdrant dense/sparse separation with 2× title boost:** Dense embeddings now index clean prose (without `[KEYWORDS: ...]` tail pollution), while sparse vectors (`encodeSparseDocument`) boost entry titles 2× and index keywords cleanly.
- **Parallel per-turn retrieval & shared query embedding (`embedQueryOnce`):** EventBase, ChunkBase, and World Info now run in parallel with cleaned, length-capped queries and share a single dense query embedding per turn via Similharity `/get-embedding` (cutting per-turn embedding API calls by ~70–85%), with dense `minSimilarity` forwarded to Qdrant `/chunks/hybrid-query`.
- **Compact chronological EventBase format & soft token budgets:** EventBase defaults to a leaner chronological `'compact'` injection format with soft token budgets to reduce prompt overhead.
- **Independent Auto-Sync window & Last-N turn injection:** Auto-Sync now uses its own `eventbase_autosync_window_turns` setting (decoupled from backfill window sliders, which moved to the Vectorize Content modal), persists `eventbase_vectorization_tip`, and can always inject the last N turns (`core/eventbase-last-n-injection.js`).
- **Smart Turn Gate & Cross-Pipeline Agent Mode:** Agent Mode now skips the planner LLM on short routine messages that already have strong pre-search hits (`shouldInvokePlanner`, toggleable via `#VectFox_agentic_gate_enabled`, logs `mode=GATED_SKIP`), allows `queries: []` escape hatches, and lets the planner emit `0–2` `lore_queries` fanned out in parallel into active ChunkBase wikis and lorebooks.

### Similharity Server Plugin (`v3.4.0`, `Similharity-Plugin` branch)

- **Zero-install plugin (no `npm install` needed):** Removed external npm dependencies from `package.json`; replaced `sanitize-filename` (exact 1.6.3 parity) and `url-join` with built-in helpers, and lazy-loaded `vectra` from SillyTavern's own `node_modules` only when local Vectra mode is used.
- **Companion v4 endpoints & edit fixes:** `/get-embedding` returns both `embedding` and `vector`; `/chunks/hybrid-query` enforces optional dual-leg `minSimilarity` and surfaces `cosineFloorApplied`; `PATCH /chunks/:hash/text` updates both dense and `text_sparse` vectors on sparse-enabled collections, stops leaking raw vectors into Qdrant payloads, preserves tenant metadata, and upserts before deleting old hashes.

### Bug Fixes (v4 Overhaul)

- **Qdrant & retrieval:** Fixed Qdrant split-entry rejoin (single `listChunks`, spread order, multitenancy & `cosineInactive`), dedup depth `0`, bounded additive keyword boost (replacing the unconditional 1.0 score clamp so tag weights work without swamping dense scores), newest-message condition scanning + runtime context, and oversize chunk splitting.
- **EventBase & Auto-Sync:** Fixed Auto-Sync stats probe & marker slicing, truncation-safe JSON parsing, `$` prompt-replacement safety, HTTP 429 hedge short-circuiting, archive protection, and Semantic World Info dedup/slicing.
- **Agent Mode & generation:** Fixed Agent Mode timeouts, stale prompt assembly, Stage 4–5 pipeline ordering, non-chat LLM gating, and `continueMode` `collectionIdOverride`.

---

### Earlier Unreleased Changes

#### Retrieval

- **Long Auto-Reformat entries are injected whole.** An entry over Max Entry
  Size is still stored in parts so each part can be found, but when any part
  is retrieved the whole entry is now read back, joined in order and injected
  once (name once, relationships at the end). Before, a later part could be
  injected without the part that says what the entry is. Works on collections
  that are already vectorized.
- **The " [KEYWORDS: …]" tail no longer reaches the chat prompt.** Qdrant
  stores it on the chunk text for search; it is now removed from injected
  chunks and lorebook entries.
- **New: Max Injected** (ChunkBase → Query, default 20, 0 = no limit). Top K
  applies to each collection separately, so the injected total used to grow
  with every enabled collection. Chunks whose text is identical to a
  better-scoring chunk (the same file in two collections) are dropped first.
- **EventBase: different events are no longer dropped as duplicates.** Two
  retrieved events of the same type, with mostly the same characters, within
  10 messages of each other were treated as one event told twice. In a chat
  with a small cast that describes most neighbouring events: in three real
  chats 16–33% of events had such a partner, and those pairs shared no more
  words than two random events. A pair now also has to share at least 40% of
  its words.
- **New: Min Similarity for Retrieval** (EventBase → Retrieval, off by
  default). Events less similar to the current messages than this are not
  injected, so an unrelated message no longer pulls in the ten "best" events
  anyway. The right value depends on the embedding model: on real chats,
  unrelated messages scored up to 0.59 with google/gemini-embedding-2 (related
  from 0.67) and up to 0.41 with qwen/qwen3-embedding-8b (related from 0.55).
  On Qdrant it needs Similharity plugin 3.3.5; older plugins ignore it.

### Auto-Reformat: batches build on each other

- **Batches now see the entries already written.** A long document is still
  split into batches, but they run one after another and each one is shown
  the entries made from the earlier batches: in full for the entries the batch
  mentions, by name and first sentence for the rest. The model writes new
  entries, or additions to existing ones, instead of writing the same thing
  again in every section that mentions it. On an 89k-character world bible
  with Claude Haiku 5.5, independent batches wrote 274 records of which 105
  were duplicates to merge afterwards (about 9 near-duplicates survived, such
  as "GARS" next to "Gender Authentication Registry System"), and a third of
  all sentences restated another entry. The same document now gives 131–134
  entries with nothing to merge and 12–18% restated sentences (two runs),
  with the same fact recall and about the same cost. Batches can no longer run in parallel, so a run takes
  about twice as long. The **Parallel Batches** slider is now **Parallel
  Linking Calls** and only affects the Relationship Linking Pass.
- **New setting: Earlier Entries Shown to Each Batch.** "Names and text"
  (default) suits Claude Haiku 5.5 and stronger models. Small models skip
  detail when they are shown what earlier entries say: Gemini 3.5 Flash Lite
  kept 88% of a 200-detail checklist that way, against 99% with "Names only"
  (and 99% before this change). "Names only" still prevents duplicate
  entries, but more facts are repeated across entries (27% of sentences with
  Haiku, against 12–18%).
- **Fix: a slightly malformed reply no longer loses a whole batch.** One
  stray character in the model's JSON made the reader keep 1 entry out of 26,
  with no warning. It now recovers every readable entry, asks the model once
  more, and warns if the second reply is malformed too.
- **Coverage Repair Pass is now Coverage Check.** The repair call did more
  harm than good: it treated "See also" lists as missing content and wrote
  entries such as "listed as related to Pythia in the source document", which
  were then merged into real entries. The check now runs once at the end
  against every entry, ignores "See also"/"Related" lines, and lists
  under-covered paragraphs as warnings on the review screen. It makes no LLM
  calls.
- **Prompt:** each fact belongs in one entry, "See also" lists are skipped,
  keywords are short terms, and entries never describe the document itself.
  New entry type **event**.
- **Fix:** "<Subject>: Hidden truth" entries are no longer flagged as possibly
  invented names.

### Fixes

- **Keyword tags of several words, and acronyms, now boost retrieval.** A tag
  only counted when it equalled one capitalised word of the message, so tags
  like "new york" or "minerva program" (about two thirds of Auto-Reformat's
  tags) and acronyms like "GAMA" never matched. Multi-word tags now match as
  a phrase and capitalised acronyms are recognised. Boosted chunks are also
  moved to the front of the results. The weight shown on a tag (1.5x, 2x) is
  still not used: a match sets the chunk's score to 100%.
- **Database Browser: "Manage Locks" works again.** Opening the lock dialog
  threw `getCollectionCharacterLocks is not defined` (its import was dropped in
  the unused-import cleanup) and showed "Failed to open lock dialog".
- **Database Browser: the Documents filter shows documents.** Vectorized
  documents (including Auto-Reformat output) are typed `document`, which the
  filter didn't accept, so only "All Types" listed them. The Chats filter now
  also includes uploaded chat archives.
- **Database Browser: documents and character cards are listed for every
  persona.** They are retrieved through their character lock whoever created
  them, but the browser hid them unless the persona that created them was
  active. Chat memories and lorebooks, which retrieval does limit to their own
  persona, still need **👥 Show all**.

### New

- **Re-vectorize (Qdrant collections).** A button on each Qdrant collection
  card re-embeds every chunk with the current embedding settings, in place:
  same collection ID, chunk text, locks and settings. Use it after changing
  the embedding model (the vector size may change) or if a Qdrant upgrade ever
  requires it. Chunks and their old vectors are read first; if embedding
  fails the old vectors are written back.
- **Auto-Reformat: Whole Document in One Response** (ChunkBase → Auto-Reformat,
  off by default). Sends the whole document in one call with the model's own
  output limit (Batch Size and Max Output Tokens don't apply), tries it a
  second time if it fails, and falls back to batches after that, when the
  reply is cut off, or when the document can't fit the model's context/output
  limit (checked against OpenRouter's model list, allowing ~3 tokens of
  entries per source token plus room for thinking). The linking pass is
  skipped after a whole-document call. Whether it helps depends on the model.
  On a 31k-character world bible, Claude Haiku 5.5 on medium effort kept 99%
  of the source's facts in one reply with no duplicate entries ($0.015, 93 s);
  Gemini 3.5 Flash Lite and 3.8 Flash summarized to ~88% (Flash Lite in
  batches: 98%).
- **Auto-Reformat: Reasoning Effort** (Model default / Low / Medium / High).
  Sent as SillyTavern's `reasoning_effort`, which its proxy maps to the
  provider (OpenRouter's `reasoning.effort`). Thinking counts against the
  output limit, so with an effort set each batch gets the model's full output
  limit (or Max Output Tokens plus a thinking reserve when the limit is
  unknown) and at least a 5-minute timeout; without this, Gemini 3.8 Flash on
  high had 7 of 12 batches cut off at 16k tokens.

### Performance

- **Full-collection metadata is now cached.** `getSavedHashes(..., includeMetadata=true)`
  previously re-downloaded the ENTIRE collection (hashes + full metadata for
  every chunk) on every call — and `rearrangeChat` could call it twice in one
  message retrieval (summary-chunk expansion, then force-link resolution) any
  time summarization or force-links are in use. Now cached per collection for
  the session, invalidated on insert/delete/purge/purgeAll and on chunk edits
  (Database Browser's chunk-visualizer save), so the cache never serves stale
  data. Biggest win for large collections with summarization enabled, where
  this sat directly on the per-message retrieval path.
- **Stop-word Set is no longer rebuilt per chunk.** Bulk content vectorization
  (documents, wiki scrapes, large lorebooks) rebuilt the full locale-union
  stop-word Set from scratch for every single chunk during keyword extraction.
  The locale-derived portion (mode-dependent, not settings-dependent) is now
  memoized per CJK tokenizer mode; only the small custom-stopwords/macro
  overlay is still computed fresh per call, since it can legitimately vary
  with the active character/persona.
- **Cleaning regexes are no longer recompiled per call.** `cleanText()` (run
  per lorebook entry, character field, document/wiki page, and chat message)
  recompiled every enabled cleaning pattern's RegExp and rebuilt the active-
  pattern list from settings on every call. Both are now cached — regexes by
  a content-addressed key (pattern+flags) that self-invalidates on edit, and
  the active-pattern list keyed to the settings object's identity so it stays
  correct across any way the cleaning settings can change.

### Auto-Reformat depth-loss fixes

Multi-subsection topics could lose most of their content: the model would
collapse a named entity's section (e.g. an organization profiled across four
subsections) into one short entry covering only the first subsection, and
dense enumerations (term lists, named laws, prices, statistics) were being
summarized away. Verified against a real document where 22 of 53 sampled
source facts were missing from the vectorized output.

- **Extraction prompt:** new completeness contract — every fact, figure,
  named law, and list item must land in exactly one entry's body; enumerations
  are reproduced item-by-item, never compressed to "terms such as…"; bodies
  have no length limit. Entity sections with substantial subsections now
  produce per-subsection sub-entries (`"<Entity>: <Subsection>"`, linked
  `subtopic of`), same as concept topics already did. A third few-shot example
  demonstrates full-fidelity extraction (the previous two examples' 2–3
  sentence bodies were anchoring the model's output length).
- **New: Coverage Repair Pass** (on by default, toggle in ChunkBase →
  Auto-Reformat): after each batch, a deterministic check verifies the
  source's distinctive facts (figures, quoted terms, proper-noun phrases,
  rare words) actually appear in the extracted entries. Under-captured
  sections get ONE follow-up LLM call listing exactly what was missed; if
  coverage is still low afterwards, a warning names the affected sections in
  the review screen. Extra LLM calls are spent only when loss is detected.
- **Duplicate merge is now lossless:** when the same entity is extracted from
  multiple document sections, the merged body keeps the longer version and
  appends the other's non-duplicate paragraphs/sentences — previously the
  shorter body was discarded wholesale, losing any facts only it carried.
- **Grounding guard understands sub-entry names:** compound names like
  `"Male Sympathizers: Demographic Composition"` are verified per component
  instead of being false-flagged as hallucinations.
- Default `reformat_max_output_tokens` raised 8000 → 16000 — full-fidelity
  bodies need output headroom, and large-context models (e.g. Grok 4.3) have
  no provider-side output cap; the extension's own cap was the binding limit.
  Existing installs keep their saved value — raise it manually to benefit.

### Auto-Reformat cache fixes

- **Fixed:** deleting vectorized content from the database no longer leaves the
  Auto-Reformat "freeze" behind — previously a later Auto-Reformat run on the
  same source would "instantly complete" claiming saved content even though its
  vectors were gone. Cache entries now track which collections they were
  vectorized into and are invalidated when the last of those collections is
  deleted (single delete, bulk delete, lorebook reindex, and purge-all).
- Auto-Reformat on already-reformatted content now asks: **Reuse saved result**
  (instant, free) / **Re-run fresh** (invokes the LLM again) / Cancel — instead
  of silently reusing.

### Database Browser

- New **👥 Show all** toggle beside the search box: shows collections created
  by every persona, not just the current one (the backend always stored them
  all; the browser view was persona-scoped). Display-only — foreign collections
  stay inactive for your chats. Cards show a 👤 owner badge, destructive
  actions on another persona's collection warn first, and the toggle resets on
  each open. Also widens the Bulk and Search tabs while enabled. The
  undocumented `superadmin: true` settings flag still bypasses the filter
  permanently and now renders the toggle locked-on.

## 4.0.0 — Wiki Library

A ground-up rework of how wiki scraping, filtering, and selection work. The
old flow was atomic and lossy: results lived only in memory, the sole steering
tool was a title regex, and pressing Cancel discarded every page already
retrieved. All of that is gone.

### Persistent scrape library

- Every retrieved page is saved to a browser-side IndexedDB library the
  moment its batch lands — stops, cancels, quota exhaustion, crashes, and
  reloads no longer lose work.
- Page records now carry metadata: canonical URL, wiki categories, size, and
  last-modified timestamp (captured during enumeration at near-zero cost via
  MediaWiki generators).
- Interrupted scrapes checkpoint (MediaWiki `continue` blob / e621 id cursor)
  and can be resumed instead of restarted.

### Titles-first scraping

- **Index Titles** enumerates a whole wiki's titles + metadata in seconds
  without downloading content; content is fetched on demand for the pages
  you select.
- **Fetch Everything** keeps the old full-scrape behavior, now persistent
  and resumable. e621 shows a cost estimate before its full corpus walk.
- **Stop & Keep** and **Cancel** are now separate buttons with honest
  semantics; a live results panel streams titles and counts as they land.

### Wiki Library browser

- New modal (wiki section → Wiki Library): search titles by token prefix or
  `/regex/` (same semantics as the scrape filter), full-text search over
  fetched pages, and facet filters for category, size bucket, and fetched
  status with live counts.
- Bulk select-all-filtered, per-page and bulk basket/add/fetch actions,
  200-row windowed rendering for large wikis.
- e621 exact-title quick lookup: one request, no walk.
- Storage tab: per-wiki size/coverage cards, resume, cascade delete, and a
  browser storage usage bar.

### Cross-wiki selection basket

- Collect pages from any number of wikis into a persistent basket and use it
  as the vectorization / Auto-Reformat source (new "Selection basket" source
  mode in the wiki section).
- Basket materialization is deterministic (sorted by wiki + title), so the
  same selection always produces the same content hash regardless of the
  order pages were added.
- Auto-Reformat results accepted for a basket are pinned to the exact page
  selection: changing the basket shows a warning with re-run/discard options,
  and Vectorize confirms before falling back to mechanical chunking on any
  stale reformat instead of doing so silently.

### Scraper internals

- New incremental primitives in `core/wiki-scraper.js` (metadata
  enumeration via `generator=allpages&prop=categories|info`, batch-streamed
  content fetches, resumable e621 walk, server-side e621 title search) —
  the legacy one-shot API is unchanged and remains the degraded-mode path
  when IndexedDB is unavailable.
- Plugin-fallback results (CORS-blocked wikis) now land in the library too.

### Housekeeping

- Version aligned to 4.0.0 across manifest and file headers; added this
  changelog.

## Earlier versions

See the git commit history for changes prior to 4.0.0.
