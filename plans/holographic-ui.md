# Plan: New UI

**Status:** stages 1 to 4 done. **Mockup:** https://claude.ai/artifact/XK4nhXrgyxDy1DEDGfdDHY
(private to the owner; its `scene.js`, `app.js` and `index.html` are the source to port).
It replaces the first, cyan mockup (https://claude.ai/artifact/KU6trLA5Pb2j8CmL7gGrs9).

VectFox moves out of the Extensions drawer into its own full window: a 3D archive of your
collections, and settings grouped by purpose. Retrieval, storage and saved settings don't change.

## Decided

| Topic | Decision |
|---|---|
| Look | Flat colour fields, one palette per place: Archive black and red, an open collection magenta and yellow, search blue and green, Settings yellow. Text on black panels. Inspired by the game Marathon (2026), with our own art: no logos, names or images from the game |
| Theme | Own look by default, with "Match SillyTavern" |
| Motion | Full, Reduced, Off. Starts on Off when the device asks for reduced motion |
| 3D view | In the archive, beside the normal list. Never the only way to do something |
| Scope | New look and rearranged screens |

## Assumed from the mockup, not confirmed

- The fox head is the centrepiece, and motion stays at the mockup's level.
- "Add content" (Vectorize Content) becomes a third tab beside Archive and Settings.

## Rules for every stage

1. **Move controls, don't rewrite them.** Advanced has 118 fields wired by element ID. Each keeps
   its ID, saved key and handler. Only its place, label and styling change.
2. **`main` is live.** `auto_update` is on, so users get whatever lands there. All stages stay on a
   feature branch, and reach `main` together as 5.0.
3. **Each stage works on its own**, with unit tests and the smoke tests passing in SillyTavern and
   SillyBunny.
4. **Import rules stay:** `core/`, `backends/` and `utils/` don't import `ui/`, and there are no circles.
5. **No build step and no 3D library.** Plain modules and WebGL, as in the mockup.
6. **Old and new styles don't mix.** New rules sit under `.vf-ui` (the window and its card). An old stylesheet goes when
   the last screen using it has moved.

## Stage 1: Safety net

Nothing visible changes. The unit tests barely cover the interface, so this comes first.

- Smoke test: list every settings field in the real host, change each one, reload, and check that it
  was saved. Leave out key fields and actions; test those by hand.
- Smoke test: open and close every window, with no errors.
- Save the field list as a fixture. Later stages must account for every ID on it.

**Result:** `smoke/settings.smoke.js`, `smoke/windows.smoke.js` and `smoke/settings-fields.json`.
Backend Health turned out to sit inside the drawer, so stage 2 must move it to `body`.

**Done when** both pass on the current UI in both hosts.

## Stage 2: Design system and window

- `styles/console/`: colours, type, panels, buttons, switches, fields, motion.
- `ui/console/console.js`: the window, tabs, opening animation, focus handling, Escape.
- Fonts ship with the extension. Loading them from Google would tell Google who uses VectFox, and
  fail offline.
- New settings `ui_theme` and `ui_motion`, with defaults in `index.js`.
- "Match SillyTavern" maps the colours to the host's `--SmartTheme*` variables.
- The drawer becomes a small card: status, Auto-Sync, Open VectFox. Until stage 3 it also keeps the
  old settings.

**Watch for**
- The window mounts on `body`, as Diagnostics does, or the drawer clips it.
- Both hosts close drawers on `mousedown` and `touchstart`, so the window stops both events, as
  `ui/wiki-library.js` does.
- `confirmDialog` and `promptDialog` must open above the window. Existing windows use z-index 9999
  to 10015, so the console sits below 9999.

**Result:** the window, the card, both themes and all motion levels work in both hosts
(`smoke/console.smoke.js`). The Archive tab lists collections and opens today's browser until stage 4.

## Stage 3: Settings (done)

Settings are grouped by content, as chosen on 2026-12-22:

| Group | Holds |
|---|---|
| Basics | Presets, memory amount, relevance, story language, place in the prompt |
| Connections | Storage, embedding model, main AI model, keys |
| Chat memories | Auto-Sync, what gets saved, finding and ranking events, recent events |
| Lorebooks and documents | Finding entries, storing, Auto-Reformat |
| Search | Messages to search with, keywords, Agent Mode |
| Look and alerts | Look, motion, pop-up messages |
| Maintenance | Diagnostics, clean up, logs |

- The markup of `renderSettings` became a list of rows, `ui/console/settings/groups.js`, that
  `panel.js` builds. The handlers stay in `ui/ui-manager.js`.
- Keep the control markup in the page from startup, hidden. The handlers bind once at load.
- Add Essentials, Everything and Changed, plus Find any setting.
- Remove the Simple View copies. Its presets, memory amount, relevance and Auto-Sync logic stays, but
  acts on the one real control.
- Merge the three OpenRouter key fields into one, and the vLLM key fields likewise. They already
  share a stored secret.

**Watch for**
- `core/tokenizer-lock.js` (about lines 240 to 261) opens the drawer and the Core tab by selector.
  Replace that with an "open this setting" function that `ui/` hands in, as `core/progress.js` does.
- `#VectFox_settings` scopes handlers in `ui/ui-manager.js` and `ui/health-dashboard.js`, plus styles.
  The new settings container takes over that ID; the drawer card gets a new one.
- `tests/settings-persistence.test.js` and `tests/chunkbase-retrieval-fixes.test.js` read
  `ui/ui-manager.js` as text. Point them at the new files on purpose; don't weaken them.
- "Changed" compares with the selected preset, or the default for settings no preset covers.

**Done when** the stage 1 field test passes on the new screen, and the only IDs missing from the list
are the duplicates removed here.

**Result:** all of the above, in both hosts. Changed settings have an Undo link. A preset now remembers
that it was picked (`ui_preset`), and every control shows a preset's values at once; three didn't.

## Stage 4: Archive, without 3D (done)

- Collections, filters, Use here, Pause, search and results move from `ui/database-browser.js` and
  `ui/db-search.js` into the Archive tab.
- Everything the browser does today stays: other personas, sorting, bulk select, rename, export,
  import, delete, the size check, clearing source copies and the missing-plugin warning. The mockup
  leaves these out.
- The entry editor and Settings & Locks still open as today's windows.
- Closing during the first load must keep it closed.

**Done when** every action in today's browser works in the tab, with none only in the 3D view.

**Result:** all of it, in both hosts, tested against a stand-in for the server plugin
(`smoke/archive.smoke.js`). The code is in `ui/console/archive/`. Searching by meaning had returned
nothing in the old browser, whatever you typed; it works now and is the default.

## Stage 5: The 3D archive (built, waiting for the device check)

- `ui/console/archive-3d.js`, ported from the mockup, loaded the first time the Archive opens.
- Collections come from the registry: type sets the pattern, entry count the size, status the
  colour, and a paused one is broken up. Positions are decorative, not a map of meaning.
- Events drive the motion: a search sends the pulse, results light up, saving sends the stream
  through `core/progress.js`. A failed search or save shows as an error, never as success.
- No drawing while the window is closed or the tab is hidden. Resolution drops when frames are slow.
- With many collections, the largest and the active ones are drawn, and the list shows all.
- Without WebGL, the list takes the full width.

**Done when** it runs smoothly on your phone and computer, and SillyTavern is no slower with the window
closed. My container has no real graphics card, so this needs your devices.

**Result so far:** all of it, in both hosts (`smoke/map.smoke.js`), except how smoothly it runs on real
devices. The code is `ui/console/archive/map.js` and `scene.js`. At most 24 collections get a planet, 12 on
a phone. One change from the plan: without WebGL or a real graphics card, the flat fox drawing of stage 4
stays instead of a wider list.

## Stage 6: The other windows (done)

Restyle in order of use, one commit each:

1. Add content (becomes the third tab) and progress
2. Entry editor, Settings & Locks
3. Auto-Reformat review
4. Last Search, Query Tester, Diagnostics, Health
5. Wiki Picker, Text Cleaning, size check, small dialogs

**Result:** all of them, in both hosts. They share one frame (`ui/console/shell.js`). Windows with unsaved
work ask before they close. Yes/no questions still use the host's own popup. The old style files are no
longer used and go in stage 7, `styles/mobile.css` first: it also changes the host's own fields on phones.

## Stage 7: Finish and release (built, waiting for your trial)

- Delete unused styles. There were about 13,000 lines of CSS, with 436 `!important` lines.
- Check keyboard use, contrast, phones, both hosts, both themes and all motion levels.
- Update the four READMEs, the screenshots, `CHANGELOG.md` and `CLAUDE.md`.
- You use the branch in your own SillyTavern for a while. Then it merges to `main` as 5.0.

**Result so far:** everything but the trial. About 650 lines of CSS are left. An automated check (axe-core) of
every tab and window found no contrast or labelling problems, in both hosts and both themes, at 1280 and 360
pixels wide. "Match SillyTavern" was only checked with the hosts' default themes. The translated READMEs describe
the new interface, but the rest of their text is still older than the English one.

## Main risks

| Risk | Protection |
|---|---|
| A setting quietly stops saving | The stage 1 field test, run at every stage |
| Slow on phones | Lighter effects, no drawing when closed, a real-device check in stage 5 |
| Clashes with other extensions or themes | Styles scoped to `.vf-ui` |
| Unfinished work reaches users | Nothing merges to `main` before 5.0 |
| The work drags on | Stages 1 to 5 are a complete product. Old windows still work until restyled |

## Not included

- Placing related memories near each other in 3D. That needs the stored vectors for every entry.
- Changes to retrieval, prompts, storage or the Similharity plugin.
- Translating the interface.
