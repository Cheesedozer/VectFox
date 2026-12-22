# 🦊 VectFox — Long-Term Memory & RAG for SillyTavern and SillyBunny

> *Persistent memory for long-running roleplay stories.* VectFox combines LLM-extracted story events, native Qdrant hybrid search, a built-in Wiki Picker & Auto-Reformat pipeline, and a fast unified Database Browser.

![Version](https://img.shields.io/badge/version-4.8.0-orange) ![License](https://img.shields.io/badge/license-GPLv3-blue) ![Status](https://img.shields.io/badge/status-Active-brightgreen)

**Languages:** **English** | [繁體中文](README_ZH.md) | [日本語](README_JP.md) | [한국어](README_KR.md) *(translations reflect an earlier release and may lag behind English)*

![](assets/20260514_163417_vectfox.jpg)

---

## 📑 Contents

- [What is VectFox?](#-what-is-vectfox)
- [Quick Start (New Users)](#-quick-start-new-users)
- [Everyday Guide](#-everyday-guide)
- [How It Works](#-how-it-works)
- [Hybrid Search: A1 vs A2 vs A3](#-hybrid-search-a1-vs-a2-vs-a3-path)
- [Key Features & Settings](#-key-features--settings)
- [Activation Rules & Locks](#-activation-rules--locks)
- [Auto-Updates](#-auto-updates)
- [FAQ](#-faq)
- [Troubleshooting](#-troubleshooting)
- [Credits & License](#-credits--license)

---

## 🎯 What is VectFox?

VectFox is a **long-term memory and lore retrieval (RAG) extension** for **SillyTavern** and **SillyBunny**. It keeps track of both:

- **Your story (EventBase):** Automatically extracts meaningful events from your chat — tagged with characters, locations, items, concepts, importance, and timestamps — so your AI still remembers something that happened 2,000+ messages ago without stuffing your context window.
- **Your world (ChunkBase & Semantic World Info):** Turns lorebooks, Fandom/MediaWiki/e621 wiki pages, documents, URLs, character cards, and YouTube transcripts into searchable knowledge collections that pull in only the entries relevant to the current scene.

Most memory extensions rely on rolling summaries that compress older messages into an increasingly blurry paragraph as chats grow past 100–200 messages. VectFox instead stores every meaningful event in a vector database (ideally **Qdrant**, which is free and open source) and retrieves only the 5–10 memories that matter for the current reply — in a couple of seconds, even at 2,000–10,000+ messages.

VectFox works with virtually any language out of the box, with extra stop-word tuning for **English, Japanese, Korean, Traditional Chinese, and Simplified Chinese**.

### What VectFox is NOT trying to solve

VectFox is a **memory** system, not a live game-state tracker. It does not track HP bars, quest counters, or inventory tables. If you use a tracker extension such as [MVU Game Maker](https://github.com/KritBlade/MVU_Game_Maker), VectFox pairs cleanly with it and includes built-in text-cleaning rules to strip functional/status tags before memory extraction.

---

## 🚀 Quick Start (New Users)

New to VectFox? Follow these 5 steps to go from install to working long-term memory.

### Choose your storage backend

| Backend | Best for | Setup needed |
| --- | --- | --- |
| **Qdrant Cloud (Free) ⭐ Recommended** | Any long chat (200–10,000+ msgs), wikis, multilingual/CJK, best search accuracy (**A3 hybrid**) | Free [Qdrant Cloud](https://qdrant.tech/) account (4 GB free ≈ 100,000+ messages) + Similharity plugin |
| **Local Qdrant** | Lowest latency, offline/private storage, same **A3 hybrid** accuracy | Local Docker container ([Qdrant install guide](Doc/Qdrant_install.md)) + Similharity plugin |
| **Standard (Basic Mode)** | Quick test with zero external services (**A1/A2 hybrid** on SillyTavern's built-in Vectra) | None (Similharity plugin optional, recommended for viewing/editing entries) |

---

### Step 1: Install VectFox

1. Open **SillyTavern** (or **SillyBunny**) in your browser.
2. Open the **Extensions** panel (puzzle piece icon) and click **Install Extension**.
3. Paste the repository URL and click **Install**:
   ```
   https://github.com/Cheesedozer/VectFox
   ```

---

### Step 2: Install the Similharity Server Plugin

**Required for Qdrant (Cloud or Local).** Optional for Standard (Basic Mode), though installing it unlocks entry browsing/editing and richer metadata.

1. Open a terminal in your SillyTavern (or SillyBunny) `plugins` folder and clone the plugin branch:
   ```bash
   cd SillyTavern/plugins   # or SillyBunny/plugins
   git clone -b Similharity-Plugin https://github.com/Cheesedozer/VectFox.git similharity
   ```
   > 💡 **No `npm install` needed:** Similharity v3.4.0+ has zero external npm dependencies.
2. Open your `config.yaml` (usually `SillyTavern/config.yaml` on Windows or `SillyTavern/config/config.yaml` on Linux/macOS) and enable server plugins:
   ```yaml
   enableServerPlugins: true
   ```
3. **Restart SillyTavern / SillyBunny.**

<details>
<summary>Compare what the Similharity plugin unlocks on Standard vs Qdrant</summary>

| Feature | Standard (no plugin) | Standard + plugin | **Qdrant (Cloud or Local) ⭐** |
| --- | --- | --- | --- |
| Event search & injection | ✅ Full | ✅ Full | ✅ Full |
| Embedding & vectorization | ✅ Works | ✅ Works | ✅ Works |
| Keywords stored in DB | ❌ Local settings only | ✅ Stored in DB | ✅ Stored in DB |
| Event importance in re-rank | ❌ Not available | ⚠️ Stored, not re-ranked | ✅ Stored & used in re-rank |
| View & edit entries in Database Browser | ❌ Not available | ✅ Available | ✅ Available |
| Search algorithm | A1/A2 hybrid | A1/A2 hybrid | **A3 hybrid (full-corpus sparse + dense)** |
| Scale ceiling | Hundreds of events | Hundreds of events | **10,000+ messages, stays fast** |

</details>

---

### Step 3: Connect Your Backend & API Keys

1. Open the **Extensions** panel → expand **VectFox - Advanced RAG**.
2. Click **Advanced Settings (All Tabs & Fine-Tuning)** and open the **Core** tab.
3. **If using Qdrant Cloud:**
   - Sign up for a free cluster at [qdrant.tech](https://qdrant.tech/) and copy your **Cluster URL** and **API Key**.
   - Under **Vector Backend**, select **Qdrant**, enable **Qdrant Cloud**, and paste your **URL** and **API Key**.
   - *(If using Local Qdrant instead, leave Qdrant Cloud unchecked — default `localhost:6333` works out of the box. See [Doc/Qdrant_install.md](Doc/Qdrant_install.md).)*
4. **Add your API key** under **Embedding Provider** / **Main LLM** (for example, an **OpenRouter** API key — SillyTavern stores it securely in its server-side secrets store, never in plain text).
5. Collapse **Advanced Settings** — you won't need it again for day-to-day use.

---

### Step 4: Pick a Preset & Models in Simple View

At the top of VectFox settings is **Simple View**, which gives you everything you need without touching sliders:

1. **Choose a Preset Profile:**
   - **Balanced RP (Recommended):** Great starting point for long roleplay chats with wikis and lorebooks — clean chronological memories, low token cost, fast turns.
   - **Deep Recall:** Pulls deeper history and lore and turns on gated **Agent Mode** for mysteries, investigations, or lore-heavy campaigns.
   - **Fast & Lean:** Minimum prompt tokens and fastest replies.

   > 💡 Presets automatically calibrate your similarity floor for your active embedding model and **never overwrite** your API keys, endpoints, or model choices.

2. **Choose your Embedding Model & Extraction LLM:**
   - **Recommended v4.5 defaults (best quality, calibrated out of the box):**
     - **Embedding:** `google/gemini-embedding-2` (via OpenRouter)
     - **Extraction / Auto-Reformat LLM:** `anthropic/claude-haiku-5.5` (via OpenRouter)
   - **Great budget alternatives:**
     - **Embedding:** `qwen/qwen3-embedding-8b` (via OpenRouter — very cheap, strong multilingual/CJK, auto-calibrated by presets) or local Ollama / Transformers models
     - **Extraction / Auto-Reformat LLM:** `google/gemini-3.1-flash-lite` or `openai/gpt-4o-mini` (via OpenRouter — very low cost and fast)
   - *(Model IDs on OpenRouter can change over time; click the model browser button under **Advanced Settings → Core** if you want to verify exact IDs.)*

3. **Set Story Language** to match your chat (`Auto / English / Mixed`, `Simplified Chinese`, `Traditional Chinese`, or `Japanese`).
   > ⚠️ Pick your **Story Language** and **Embedding Model** *before* vectorizing a chat — both are locked per Qdrant collection once created.

---

### Step 5: Verify Setup & Vectorize Your First Chat

1. Click **Diagnostics** in Simple View and confirm the health checks pass (Similharity plugin detected, Qdrant reachable, embedding provider ready).
2. **Open an active chat** in SillyTavern (don't stay on the welcome screen).
3. In Simple View, click **Vectorize Content** → choose **Chat History** → click **Vectorize**.
   - VectFox extracts structured events from your existing messages and automatically activates the collection for this chat.
4. Check **Auto-Sync Chat** in Simple View. From now on, VectFox automatically extracts and saves new events as you chat!

---

## 📘 Everyday Guide

Once you're set up, nearly everything happens from three buttons at the top of VectFox: **Vectorize Content**, **Database Browser**, and **Diagnostics**.

### Adding Wikis, Documents, Lorebooks & Character Cards

Click **Vectorize Content** and choose a source type:

- **Wiki Page (Built-in Wiki Picker — no extra plugin needed):**
  1. Paste any **Fandom**, **MediaWiki**, or **e621/e926** URL (even a direct article link or localized wiki like `/es/`).
  2. Click **Search & Pick Pages** to search live page titles and browse categories.
  3. Tick the pages you want into the **Selected** pane and click **Continue**.
  4. VectFox downloads only uncached pages using MediaWiki's rendered HTML API — preserving infoboxes, tables, tabbers, `Trivia`, and `Quotes` while stripping navboxes, galleries, refs, and boilerplate — and saves them to a persistent browser **Cache** tab so you never have to re-scrape. *(Optional local title-only indexing for `/regex/` searches is available under the picker's **Advanced** tab.)*
- **Documents, URLs & YouTube Transcripts + Optional Auto-Reformat:**
  - Upload `.txt`/`.md`/documents, paste a URL, or pull a transcript.
  - For messy or long sources (like a 100-page wiki or world bible), click **Run Auto-Reformat** before vectorizing. An LLM reorganizes the source into clean per-entity/per-topic entries, deduplicates overlaps using vectors, checkpoints every batch to browser IndexedDB (so you can **Cancel & Resume** safely if anything interrupts), and shows a hands-off **Flagged / Merged / All** review screen so you only check items that need attention.
- **Lorebooks / Semantic World Info:**
  - Turn on **Semantic World Info** in Simple View (or open **Advanced Settings → WorldInfo**) to vectorize your lorebooks so entries trigger by *meaning* as well as keywords.

### Finding, Editing & Managing Entries in the Database Browser

Click **Database Browser** to inspect everything VectFox has stored:

- **Find any entry fast:** The search bar sits right at the top.
  - Type a character, place, or phrase and press **Enter** for an instant, free **Exact Text** search (matched words highlighted, title matches ranked above casual mentions).
  - Click **AI Search** when you only remember roughly what happened and want meaning-based search.
  - **Topic tags** appear automatically from your results — click any tag to narrow down without re-querying. Use `↑`/`↓` and `Enter` to jump straight into an entry.
- **See what's active at a glance:** Use the single filter bar (**All / Active here / Paused**, Type, Sort, **Show other personas**) to narrow the list. Every card shows clear status/warning pills (**Active here**, **Empty**, **Wrong embedding model**, **Paused**).
- **One-click everyday controls on each card:**
  - **Use here / Active here** — toggle whether this collection is active in your current chat.
  - **View Entries** — opens the **Entry Viewer** where you can filter, read, edit text in a clean `<textarea>`, and click **Save Changes** (or **Discard**). Edits and deletes sync immediately back to open search results.
  - **Settings & Locks** — opens one unified panel with a plain-English **Status Check** (explaining *why* a collection is or isn't retrieving, plus a one-click **Re-embed now** fix for Qdrant model mismatches), inline **Chat** and **Character** locks, and activation rules.
  - **`⋯` menu** — holds less frequent actions: **Pause/Enable**, **Rename**, **Export JSON**, **Export PNG**, **Switch Model**, **Re-embed**, and **Delete**.
- **Bulk actions & tools:**
  - Click **Select** in the filter bar to tick multiple collections and **Enable**, **Pause**, or **Delete** them together (one confirmation prompt).
  - Header buttons give you **Refresh**, **+ Import** (JSON/PNG backups), and **Tools ▾** (**Entry Size Check** to spot oversized chunks and **Clear Saved Source Copies** to free browser storage from old Auto-Reformat originals).

---

## 🧠 How It Works

Vector search works like a smart "find" function: instead of only matching literal words, it matches **meaning** — typing *"I'm hungry"* can find a memory that said *"let's grab lunch"*. VectFox builds three layers on top of that:

### 1. EventBase — structured events, not summary-per-reply

Ordinary memory extensions summarize each reply (or group of replies) into one flat blob of text. That blurs event boundaries: a 100-sentence reply might contain 5 major plot beats buried in banter, while the next reply has zero events.

**EventBase** inspects a window of recent messages and extracts **0, 1, or many structured events** depending on what actually happened:

```json
{
  "event_type": "item_acquired",
  "importance": 6,
  "text": "Tav and Astarion shopped for armor in Baldur's Gate. Astarion mocked the prices. Tav bought a leather chestpiece for 80gp.",
  "DateTime": "1492-08-15T14:00:00",
  "cause": "Tav needed better armor before the Gauntlet of Shar expedition",
  "result": "Tav now wears the leather chestpiece; 80gp spent from party funds",
  "characters": ["Tav", "Astarion"],
  "locations": ["Baldur's Gate", "Sorcerous Sundries district"],
  "factions": [],
  "items": ["leather chestpiece", "80gp"],
  "concepts": ["armor shopping", "party economy"],
  "keywords": ["armor", "leather", "chestpiece", "gold", "shopping"],
  "open_threads": ["Gauntlet of Shar preparation"],
  "should_persist": false
}
```

Later, asking *"armor for the dungeon"* matches via `concepts`/`open_threads`, while *"Astarion 80gp"* hits via `characters`/`items`/`keywords`. Only the relevant events are injected in a compact chronological format (with soft token budgets and recent-context deduplication so events already visible in chat aren't repeated).

### 2. EventBase vs Traditional Memory Extensions

| Aspect | 📝 Rolling Summary *(most extensions)* | ✂️ Raw Chunking *(older vector RAG)* | 🧬 EventBase *(VectFox)* |
| --- | --- | --- | --- |
| **What gets stored** | One ever-growing summary blob | Raw chat messages cut into chunks | Structured event records with rich metadata |
| **At 100 messages** | Mostly intact | Intact | Intact |
| **At 200+ messages** | Heavily compressed — names & details drift | Budget overflow — older chunks drop out | **Intact** — old events stay in DB, surfaced by relevance |
| **At 1,000+ messages** | Effectively a blur | Noisy retrieval over raw filler text | **Intact** — pulls only the 5–10 events relevant to the scene |
| **Retrieval signal** | None (whole summary always injected) | Dense similarity over raw text | Dense + BM25/sparse hybrid over text + structured fields |
| **Core tradeoff** | Detail is thrown away to save space | Retrieval noise grows with chat length | **Detail is kept; irrelevance is filtered** |

> 💡 **Tip on phrasing:** Retrieval is driven by your recent messages. Anchoring a callback with **story-meaningful words** (*"Do you remember why I paid the ransom?"*) retrieves much better than incidental numbers (*"why I paid 2,000 bucks?"*). Qdrant (A3) is more forgiving than Standard (A1/A2) because its sparse index searches every event in the database directly.

### 3. Agent Mode — LLM-planned multi-angle search (Optional, Qdrant / A3 only)

Plain vector search only searches for what you literally typed. Ask *"Do you remember why I paid your ransom?"* and the full answer might involve the kidnapping, the negotiation, and a promise made afterward — none of which literally contain the word "ransom."

When enabled (via the **Deep Recall** preset or **Advanced Settings → AgentMode**):

- **Multi-angle planning:** A small planner LLM reads recent turns plus initial pre-search hits and fans out 1–4 parallel Qdrant queries with structured entity filters (`characters_any`, `locations_any`, `concepts_any`, `importance_gte`, etc.).
- **Cross-pipeline lore search:** The planner can also emit `0–2` `lore_queries` that fan out in parallel into your active ChunkBase wikis and lorebooks.
- **Smart Turn Gate (on by default):** Automatically skips the planner on short or routine messages when the normal pre-search already found strong hits — saving both latency and API cost.
- **Purely additive & safe:** If the planner times out or fails, VectFox falls back seamlessly to the standard pre-search results. Leave provider/model blank in the **AgentMode** tab to inherit your main LLM.

---

## 🔍 Hybrid Search: A1 vs A2 vs A3 Path

VectFox combines **two signals** to rank memories:

- **Signal 1 — Vector similarity:** Matches *meaning* ("hungry" ↔ "let's grab lunch")
- **Signal 2 — BM25 / sparse keywords:** Matches *exact names and terms* ("Astarion" ↔ "Astarion")

How those two signals combine depends on your backend:

### A1 — Standard backend + BM25
Finds the top ~100 dense candidates by meaning, then re-scores those 100 with BM25 keywords (`α·vector + β·bm25`). Fast and lightweight, but cannot find a keyword match that wasn't already in the top ~100 dense candidates.

### A2 — Standard backend + Hybrid *(best without Qdrant)*
Ranks the same ~100 dense candidates twice (meaning + BM25) and blends them with **RRF (Reciprocal Rank Fusion)** plus a dual-signal bonus for entries that rank well on both. Still bounded by the initial ~100 dense candidates.

### A3 — Qdrant native sparse + server-side RRF + formula rerank *(best accuracy)*
Searches your **entire collection** with both dense vectors (meaning) and sparse vectors (keywords + 2× title boost) in parallel inside Qdrant, fuses them server-side via native RRF, applies the 4-weight importance/recency/persistence rerank formula, and filters out low-importance or recent-context events — all in **one server round-trip**. Even a rare keyword buried in a single event from 1,500 messages ago surfaces directly.

<details>
<summary>⚙️ Compare A1, A2, and A3 side by side</summary>

| Capability | A1 — Standard + BM25 | A2 — Standard + Hybrid | A3 — Qdrant Native |
| --- | --- | --- | --- |
| Requires Qdrant | ❌ No | ❌ No | ✅ Yes (free, open-source) |
| **Keyword search scope** | Top ~100 dense candidates only | Top ~100 dense candidates only | **Full collection (true sparse index)** |
| BM25 IDF weights | Corpus-wide (default on) | Corpus-wide (default on) | Corpus-wide (server-side) |
| Score fusion | Weighted sum (browser JS) | RRF + dual-signal bonus (browser JS) | **Server-side native RRF, 1 call** |
| Importance / recency rerank | Browser JS | Browser JS | **Server-side formula** (Qdrant ≥ 1.13) |
| Min importance & dedup filter | Browser JS | Browser JS | **Server-side** |
| Agent Mode entity filters | ❌ Not supported | ❌ Not supported | **✅ Server-side payload filters** |
| Scale ceiling | Hundreds of events | Hundreds of events | **Thousands–10,000+ events** |

</details>

---

## ✨ Key Features & Settings

### 🎛️ Simple View + 8 Advanced Tabs

Everything most users need sits in **Simple View** (Actions, Presets, Auto-Sync & Semantic World Info toggles, Backend/Language/Models, Memory Amount, Relevance Strictness, Injection Placement). Expand **Advanced Settings** whenever you want full control across 8 two-way-synced tabs:

- **Action** — Vectorize Content, Sync Chat, Database Browser, Diagnostics, Debug Query (Query Tester), Last Search (why lorebook entries and document chunks were or weren't injected), Text Cleaning, Progress, Purge / Cleanup Corrupted, Console verbosity.
- **Core** — Vector backend (Qdrant Cloud / Local / Standard Basic Mode), embedding provider & API keys, Main LLM, Auto-Reformat LLM, rate limiting, batch grouping & hedging, Story Language / tokenizer.
- **EventBase** — Retrieval Top-K, min similarity floor, injection format (`compact` / `densetext` / `jsonarray`), soft token budget, Last-N chronological turn injection, 4-weight re-ranker sliders, anchor boost, extraction prompt.
- **ChunkBase** — Chunk retrieval Top-K, max injected chunks, soft token budget, keyword boost & scoring options.
- **AutoSync** — Enable/disable Auto-Sync, independent **Auto-Sync Window** (in turns, default `1` turn = 2 messages), silent vs progress modal popups. *(Bulk backfill window size & overlap live inside the **Vectorize Content** modal.)*
- **WorldInfo** — Semantic World Info toggle, per-lorebook Top-K, similarity threshold, soft token budget, auto-reindex on lorebook edits.
- **RAG** — Global injection placement, depth, XML wrapper tag (`<VectFoxMemory>`), and prompt context.
- **AgentMode** — Master toggle, Smart Turn Gate, planner LLM override (or inherit the main LLM), chat depth, max queries, timeout, and structured filter toggle.

### 🌏 Multi-Language Support

VectFox tokenizes and indexes any language out of the box, with per-mode stop-word lists (so a Korean or Japanese collection never gets polluted by Chinese stop words) and combining-mark preservation for Indic and Arabic scripts:

| Language | Segmenter | Stop-word list | Notes |
| --- | --- | --- | --- |
| **English** | `Intl.Segmenter` | ✅ 667 words | Baseline present in every mode |
| **Japanese** | `TinySegmenter` | ✅ 672 words | Particles (`は・を・の…`) stripped |
| **Korean** | `Intl.Segmenter` | ✅ 679 words | Particles (`의・은・는…`) stripped |
| **Traditional Chinese** | Jieba WASM (TW dict) | ✅ 899 words | `jieba_tw` mode |
| **Simplified Chinese** | Jieba WASM | ✅ 994 words | `jieba` mode |
| **Spanish, French, German, Arabic, Hindi, …** | `Intl.Segmenter` | English baseline | Full tokenization & combining-mark support |

### 🛡️ Resilient Vectorization & Parallel Windows

Long chats and big wikis shouldn't stall out on flaky cloud providers:

- **Request hedging (on by default, 20s):** If a cloud embedding call hangs past 20 seconds, VectFox races a duplicate request on a fresh connection (up to 3 hedges, first reply wins) and skips hedging automatically on local providers (Ollama / Transformers).
- **Group embedding calls (on by default):** Packs batches into a single embedding POST for speed and lower overhead; uncheck it under **Advanced Settings → Core** to switch to one-item-per-request parallel waves if an upstream gateway starts throwing batch-wide `500` errors.
- **Pipelined extract → insert & resume cache:** Overlaps LLM extraction of the next batch with vector insertion of the current batch (~35% faster), with a fingerprint cache that survives browser restarts so interrupted runs pick up where they left off.
- **Parallel Windows (1–8):** In the **Vectorize Content** modal, raise Parallel Windows to run multiple chat extraction windows concurrently (`1` for strict free tiers / single local GPU, `2–4` balanced, `5–8` for high-rate-limit cloud providers).
- **Shared per-turn query embedding:** EventBase, ChunkBase, and Semantic World Info run in parallel and share a single dense query embedding per turn via Similharity `/get-embedding` (cutting per-turn embedding calls by ~70–85%).

---

## 🎭 Activation Rules & Locks

Open **Settings & Locks** on any collection card in the **Database Browser** to inspect or change when it activates. Priority order:

1. **Paused** (`⋯` → Pause) → never queries
2. **Activation Triggers** → keywords match recent messages → activates
3. **Advanced Conditions** → pattern, speaker, emotion, message/turn count, group chat, time of day, random chance (AND/OR) → activates
4. **Chat lock (`Use here` / `Active here`) or Character lock** → always active in that chat or with that character
5. **Nothing matched** → does not activate

> 💡 **Recommended approach:** Use **Use here / Active here** (chat lock) or **Character lock** rather than keyword triggers. Vector search already decides what's relevant — locking collections to the chat/character lets retrieval work across the full collection. Keyword triggers and emotion conditions are also English-only (`\b` regex boundaries do not fire between CJK characters).

---

## 🔄 Auto-Updates

VectFox sets `auto_update: true` in `manifest.json`. SillyTavern will check for updates automatically in the Extensions panel, or you can update manually with **Check for Updates**.

If you also use the **Similharity** server plugin, update it occasionally by running `git pull` inside `SillyTavern/plugins/similharity` and restarting SillyTavern.

---

## ❓ FAQ

**Why are there two pipelines (EventBase vs ChunkBase)?**
- **EventBase** handles chat history (live chats + `.jsonl` archives).
- **ChunkBase** handles everything else: lorebooks, wikis, documents, URLs, character cards, and YouTube transcripts.
Keeping them separate ensures a chat message can't be retrieved twice and gives each type the storage format it fits best.

**Can I change Story Language (CJK Tokenizer Mode) or my Embedding Model mid-chat?**
Pick both *before* vectorizing. On Qdrant, the tokenizer mode and embedding model are recorded per collection. Switching models later triggers a **Wrong embedding model** warning in the Database Browser (where Qdrant users can run **Re-embed now** under **Settings & Locks** → **Status Check**). Switching CJK tokenizer modes requires reverting or re-vectorizing the collection so sparse vectors stay compatible.

**How do I delete a collection safely?**
Always delete collections inside VectFox's **Database Browser** — click **`⋯` → Delete** on a single card, or click **Select** in the filter bar to delete several at once. Never delete collections directly from Qdrant's web dashboard or by hand-editing `settings.json`, as that leaves orphaned metadata.

**Why aren't "Scenes" in VectFox (from the original VectHare)?**
Scene grouping was a raw-chat-chunking feature from VectHare. Because chat history now runs through structured EventBase extraction, scene grouping was removed.

**Is VectFox safe for multi-user or public-facing servers?**
VectFox + Similharity is designed for **personal use on your own machine or a trusted private LAN**, not shared public multi-user deployments. Default Qdrant and Similharity installations do not enforce per-user ACLs across collections; if you need strict multi-user isolation, run a separate Qdrant instance and SillyTavern instance per user.

**I keep getting timeouts or `500` errors while vectorizing — what should I do?**
Open **Advanced Settings → Core → Embedding** and **uncheck "Group embedding calls"**. By default VectFox batches items into one POST (faster when the provider is healthy). Unchecking it switches to one request per item so a single stuck upstream worker can't fail an entire batch. Leave **Hedge slow embedding calls** on (default **20 seconds**) — it automatically races a fresh connection when a cloud provider hangs, and skips local models automatically.

---

## 🐛 Troubleshooting

- **"No embeddings available" / setup check:** Click **Diagnostics** in Simple View to see exactly which check failed (plugin, Qdrant, embedding provider, or API key).
- **Memories or lorebooks aren't showing up in chat:**
  1. Make sure you are inside an active chat (not the welcome screen).
  2. Open **Database Browser** and confirm the collection shows the green **Active here** badge (or click **Use here**).
  3. Still missing? Click **Settings & Locks** on that card and check the **Status Check** banner at the top — it tells you plainly if the collection is paused, empty, locked to another chat, or using a different embedding model.
- **"What would VectFox retrieve for this message?"** Open **Advanced Settings → Action → Debug Query** to run a live test query against your database and inspect retrieved entries and scores without sending a chat message.
- **"Backend health check failed":** Verify Qdrant is running (or your Qdrant Cloud URL/API key is set under **Advanced Settings → Core**) and that the Similharity plugin is installed with `enableServerPlugins: true` followed by a SillyTavern restart.
- **Vectorization feels slow on large chats:**
  - VectFox applies API rate limiting by default (60 calls per 60 seconds) to protect free tiers. Under **Advanced Settings → Core → Embedding → API Rate Limiting**, set **Max Calls** to `0` (unlimited) or a higher value if your provider allows it.
  - Increase **Parallel Windows** inside the **Vectorize Content** modal (`2–4` for moderate speed, `5–8` for paid cloud APIs).
- **Slow retrieval during chat:** Switch from Standard (Basic Mode) to **Qdrant (A3)** for single-round-trip server-side search, and use the **Balanced RP** or **Fast & Lean** preset in Simple View.

---

## 🙏 Credits & License

**VectFox** is built on the foundation of **VectHare** (originally created by **Coneja Chibi**), originally forked and expanded into EventBase/Qdrant by **KritBlade**, and actively developed here by **Cheesedozer**. Thanks to the SillyTavern and SillyBunny communities for testing and feedback.

Licensed under **GPLv3** — see [LICENSE](LICENSE).