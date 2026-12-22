# 🦊 VectFox — Long-Term Memory & RAG for SillyTavern and SillyBunny

> *Persistent memory for long-running roleplay stories.* VectFox combines LLM-extracted story events, native Qdrant hybrid search, a built-in Wiki Picker & Auto-Reformat pipeline, and an Archive where you can find, read and edit everything it remembers.

![Version](https://img.shields.io/badge/version-5.0.0-orange) ![License](https://img.shields.io/badge/license-GPLv3-blue) ![Status](https://img.shields.io/badge/status-Active-brightgreen)

**Languages:** **English** | [繁體中文](README_ZH.md) | [日本語](README_JP.md) | [한국어](README_KR.md) *(translations reflect an earlier release and may lag behind English)*

![](assets/20260514_163417_vectfox.jpg)

![The Archive: every collection circles the fox](assets/archive.webp)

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
| View & edit entries in the Archive | ❌ Not available | ✅ Available | ✅ Available |
| Search algorithm | A1/A2 hybrid | A1/A2 hybrid | **A3 hybrid (full-corpus sparse + dense)** |
| Scale ceiling | Hundreds of events | Hundreds of events | **10,000+ messages, stays fast** |

</details>

---

### Step 3: Connect Your Storage & API Keys

1. Open the **Extensions** panel and click **Open VectFox** on its card.
2. Open the **Settings** tab, then **Connections**.
3. **If using Qdrant Cloud:**
   - Sign up for a free cluster at [qdrant.tech](https://qdrant.tech/) and copy its **URL** and **API key**.
   - Set **Storage** to **Qdrant**, turn on **Use Qdrant Cloud**, and paste both.
   - *(For Local Qdrant, leave **Use Qdrant Cloud** off. The default `localhost:6333` works out of the box. See [Doc/Qdrant_install.md](Doc/Qdrant_install.md).)*
4. Choose the **Embedding model** and the **Main AI model**, and enter your key under **Keys** (for example, an **OpenRouter** key). You enter it once and every feature uses it. SillyTavern keeps it with its other keys, never in plain text.
   - **Recommended (best quality, calibrated out of the box):**
     - **Embedding model:** `google/gemini-embedding-2` (via OpenRouter)
     - **Main AI model:** `anthropic/claude-haiku-5.5` (via OpenRouter)
   - **Budget alternatives:**
     - **Embedding model:** `qwen/qwen3-embedding-8b` (via OpenRouter: very cheap, strong multilingual/CJK), or a local Ollama / Transformers model
     - **Main AI model:** `google/gemini-3.1-flash-lite` or `openai/gpt-4o-mini` (via OpenRouter: very low cost and fast)
   - *(Model IDs on OpenRouter can change. You can also choose from the list next to the field.)*

---

### Step 4: Pick a Preset

In **Settings → Basics**:

1. **Choose a preset:**
   - **Balanced RP (recommended):** A good starting point for long roleplay chats with wikis and lorebooks.
   - **Deep Recall:** Looks further back and turns on **Agent Mode**, for mysteries, investigations and lore-heavy campaigns.
   - **Fast & Lean:** The fewest prompt tokens and the fastest replies.

   > 💡 Presets set the similarity limit for your embedding model and **never change** your keys, addresses or models.

2. **Set Story language** to match your chat.
   > ⚠️ Pick your **Story language** and **Embedding model** *before* you save a chat. On Qdrant, both are fixed for each collection once it exists.

---

### Step 5: Check the Setup & Save Your First Chat

1. In **Settings → Maintenance**, click **Run a check** next to **Diagnostics**, and make sure everything passes.
2. **Open a chat** in SillyTavern (don't stay on the welcome screen).
3. Open the **Add content** tab, choose **Chat History** and click **Vectorize**.
   - VectFox saves the events from your existing messages and uses them in this chat from then on.
4. Turn on **Auto-Sync this chat** on VectFox's card in the Extensions panel. New events are now saved as you chat.

---

## 📘 Everyday Guide

VectFox has one window with three tabs: **Archive** (what it remembers), **Add content** and **Settings**.

### Adding Wikis, Documents, Lorebooks & Character Cards

Open **Add content** and choose a kind:

- **Wiki Page** (no extra plugin needed):
  1. Paste a link to any **Fandom** or **MediaWiki** wiki, or to **e621/e926**. A link to a single article works too.
  2. Click **Choose pages**, then search the page titles or browse the categories.
  3. Tick the pages you want. They stay listed beside your search.
  4. Click **Download and continue**. Only pages you don't have yet are downloaded, and they stay in your browser under **Saved pages**. Infoboxes, tables, tabs, trivia and quotes are kept. Navigation boxes, galleries and references are left out.
- **Custom Document, URL / Webpage, YouTube Transcript:**
  - Paste text, choose a file, or enter an address.
  - For messy or long sources, such as a world bible, click **Run Auto-Reformat** first. An AI rewrites the text as clean entries, one for each person, place or topic, and merges duplicates. It saves its progress after every step, so you can stop and resume. You then review the result: **To check** lists the entries that need a look.
- **Lorebook / World Info:**
  - Saves a lorebook so that its entries can be found by *meaning*, not only by their keys. Also turn on **Find lorebook entries by meaning** in **Settings → Lorebooks and documents**.
- **Chat History** and **Character Card** work the same way.

**Continue** finishes a run that was stopped or failed.

### Finding, Editing & Managing Entries in the Archive

![Searching the Archive](assets/search.webp)

- **Find an entry:** Type in the search field and press **Enter**.
  - **By meaning** finds what you only roughly remember. **Exact words** is instant and free.
  - Click a tag above the results to narrow them down.
- **See what this chat uses:** Every collection has a switch: on means this chat uses it. In the 3D map, those are the brighter planets, and paused ones are broken up. Click a planet or a name to open a collection.
- **In an open collection:**
  - **Use in this chat / Stop using here**, and **Pause everywhere**.
  - **Edit entries** opens the entry editor. Nothing changes until you click **Save**.
  - **Settings and locks** explains *why* a collection is or isn't used in this chat, and holds the locks to chats and characters, keywords and rules. It also offers **Re-embed entries** when a Qdrant collection doesn't fit your embedding model.
  - **Rename**, **Export as JSON**, **Export as PNG** and **Delete**.
- **Several at once:** **Select** lets you turn on, pause, export or delete several collections.
- **More** holds **Import**, a check for overlong entries, and a way to clear the source texts that Auto-Reformat kept.

### Making It Yours

In **Settings → Look and alerts**:

- **Look:** VectFox's own colours, or **Match SillyTavern** to follow your theme.
- **Motion:** **Full**, **Reduced** or **Off**. It starts as Off if your device asks for less motion.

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

When enabled (with the **Deep Recall** preset or in **Settings → Search → Agent Mode**):

- **Multi-angle planning:** A small planner LLM reads recent turns plus initial pre-search hits and fans out 1–4 parallel Qdrant queries with structured entity filters (`characters_any`, `locations_any`, `concepts_any`, `importance_gte`, etc.).
- **Cross-pipeline lore search:** The planner can also emit `0–2` `lore_queries` that fan out in parallel into your active ChunkBase wikis and lorebooks.
- **Smart Turn Gate (on by default):** Automatically skips the planner on short or routine messages when the normal pre-search already found strong hits — saving both latency and API cost.
- **Purely additive & safe:** If the planner times out or fails, VectFox falls back seamlessly to the standard pre-search results. Unless you choose another model there, it uses your **Main AI model**.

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

### 🎛️ Settings You Can Find

![The Settings tab](assets/settings.webp)

**Essentials** shows what most people need. **Everything** adds the fine-tuning, and **Changed** lists what differs from your preset, each with **Undo**. **Find any setting** searches them all, and also knows the names they had before 5.0.

- **Basics:** presets, memory amount, relevance, story language, and where memories go in the prompt.
- **Connections:** storage (Standard, Qdrant Cloud or local Qdrant), embedding model, main AI model, keys and call limits.
- **Chat memories:** Auto-Sync, what gets saved, which memories come back, how they are ranked and how they are written.
- **Lorebooks and documents:** finding lorebook entries by meaning, limits, text cleaning and Auto-Reformat.
- **Search:** how many messages to search with, keyword settings and Agent Mode.
- **Look and alerts:** look, motion and notifications.
- **Maintenance:** Diagnostics, storage status, **Last search** (why each lorebook entry or document entry was or wasn't used), **Test a search**, clean-up and logs.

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
- **Group embedding calls (on by default):** Packs batches into a single embedding POST for speed and lower overhead; turn it off in **Settings → Connections** (under **Everything**) to switch to one-item-per-request parallel waves if an upstream gateway starts throwing batch-wide `500` errors.
- **Pipelined extract → insert & resume cache:** Overlaps LLM extraction of the next batch with vector insertion of the current batch (~35% faster), with a fingerprint cache that survives browser restarts so interrupted runs pick up where they left off.
- **Requests at the same time (1–8):** For **Chat History** in **Add content**, raise it to read several parts of a chat at once (`1` for strict free tiers / single local GPU, `2–4` balanced, `5–8` for high-rate-limit cloud providers).
- **Shared per-turn query embedding:** EventBase, ChunkBase, and Semantic World Info run in parallel and share a single dense query embedding per turn via Similharity `/get-embedding` (cutting per-turn embedding calls by ~70–85%).

---

## 🎭 Activation Rules & Locks

Open a collection in the **Archive** and click **Settings and locks** to see or change when it is used. Priority order:

1. **Paused** (**Pause everywhere**) → never used
2. **Keywords** → keywords match recent messages → activates
3. **Rules** → pattern, speaker, emotion, message/turn count, group chat, time of day, random chance (AND/OR) → activates
4. **Lock to a chat (Use in this chat) or to a character** → always active in that chat or with that character
5. **Nothing matched** → does not activate

> 💡 **Recommended approach:** Use **Use in this chat** or a character lock rather than keywords. Vector search already decides what's relevant — locking collections to the chat/character lets retrieval work across the full collection. Keyword triggers and emotion conditions are also English-only (`\b` regex boundaries do not fire between CJK characters).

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

**Can I change the Story language or my Embedding model mid-chat?**
Pick both *before* vectorizing. On Qdrant, the tokenizer mode and embedding model are recorded per collection. If you switch models later, the Archive warns you, and Qdrant users can click **Re-embed entries** in the collection's **Settings and locks**. After switching the story language, you have to switch back or save the collection again, so sparse vectors stay compatible.

**How do I delete a collection safely?**
Always delete collections in VectFox's **Archive**: open one and click **Delete**, or click **Select** to delete several at once. Never delete collections directly from Qdrant's web dashboard or by hand-editing `settings.json`, as that leaves orphaned metadata.

**Why aren't "Scenes" in VectFox (from the original VectHare)?**
Scene grouping was a raw-chat-chunking feature from VectHare. Because chat history now runs through structured EventBase extraction, scene grouping was removed.

**Is VectFox safe for multi-user or public-facing servers?**
VectFox + Similharity is designed for **personal use on your own machine or a trusted private LAN**, not shared public multi-user deployments. Default Qdrant and Similharity installations do not enforce per-user ACLs across collections; if you need strict multi-user isolation, run a separate Qdrant instance and SillyTavern instance per user.

**I keep getting timeouts or `500` errors while vectorizing — what should I do?**
Open **Settings → Connections**, choose **Everything**, and turn off **Group embedding calls**. By default VectFox batches items into one POST (faster when the provider is healthy). Turning it off switches to one request per item so a single stuck upstream worker can't fail an entire batch. Leave **Retry slow embedding calls early** on (default **20 seconds**) — it automatically races a fresh connection when a cloud provider hangs, and skips local models automatically.

---

## 🐛 Troubleshooting

- **"No embeddings available" / setup check:** Run **Diagnostics** in **Settings → Maintenance** to see exactly which check failed (plugin, Qdrant, embedding provider, or API key).
- **Memories or lorebooks aren't showing up in chat:**
  1. Make sure you are inside an active chat (not the welcome screen).
  2. Open the **Archive** and check that the collection's switch is on.
  3. Still missing? Open the collection and click **Settings and locks**. The box at the top tells you plainly if the collection is paused, empty, locked to another chat, or using a different embedding model.
- **"What would VectFox retrieve for this message?"** Open **Settings → Maintenance → Test a search** (under **Everything**) to run a live test against your database and inspect retrieved entries and scores without sending a chat message.
- **"Backend health check failed":** Verify Qdrant is running (or your Qdrant Cloud address and key are set in **Settings → Connections**) and that the Similharity plugin is installed with `enableServerPlugins: true` followed by a SillyTavern restart.
- **Vectorization feels slow on large chats:**
  - VectFox applies API rate limiting by default (60 calls per 60 seconds) to protect free tiers. In **Settings → Connections** (under **Everything**), set **Most calls per interval** to `0` (no limit) or a higher value if your provider allows it.
  - Increase **Requests at the same time** for **Chat History** in **Add content** (`2–4` for moderate speed, `5–8` for paid cloud APIs).
- **Slow retrieval during chat:** Switch from Standard (Basic Mode) to **Qdrant (A3)** for single-round-trip server-side search, and use the **Balanced RP** or **Fast & Lean** preset.

---

## 🙏 Credits & License

**VectFox** is built on the foundation of **VectHare** (originally created by **Coneja Chibi**), originally forked and expanded into EventBase/Qdrant by **KritBlade**, and actively developed here by **Cheesedozer**. Thanks to the SillyTavern and SillyBunny communities for testing and feedback.

Licensed under **GPLv3** — see [LICENSE](LICENSE).