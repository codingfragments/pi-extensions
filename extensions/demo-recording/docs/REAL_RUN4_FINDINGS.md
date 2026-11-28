# Real-app run 4: findings and ideas (collected, not acted on)

The ideas and findings of the fourth real-app run (work package 25 of [RUNNING_PLAN.md](RUNNING_PLAN.md)), collected the way the first three runs' were
([REAL_RUN_FINDINGS.md](REAL_RUN_FINDINGS.md), [REAL_RUN2_FINDINGS.md](REAL_RUN2_FINDINGS.md), [REAL_RUN3_FINDINGS.md](REAL_RUN3_FINDINGS.md)): **nothing here is acted on until the user says the
collecting is over**, and then the items are grouped into phases with the user. Items are numbered R4-1, R4-2, ... in the order they were given.

Kinds: bug, ux, idea, design, policy, cost, praise, question. "Not acted on" means exactly that.

R4-1 [bug, ux] (during the run) Frame · next-action band ("X items wait for you") · opening the dropdown inside the banner tries to display the waiting items, but the banner does not grow and clips the newly visible list so the items are hidden. **Not acted on: stored for later.**
   Where it stands (read from the code): in `src/panel/public/frame.js`, the `<details class="ds-menu">` ("N items wait for you" / "N other items need you") sits inside `.ds-next-clip` (`src/panel/public/ds/components.css`), which has `overflow: hidden` permanently for the grid-row collapse transition (`data-hidden="true"`). Because `overflow: hidden` stays on while the band is visible, the absolutely positioned `<ul>` menu inside `.ds-menu` is clipped to the band's height and never shows.

R4-2 [ux, idea] (during the run) Storyboard viewer · scrolling and navigating scenes needs a better way. **Not acted on: stored for later.**
   Context when noted: the user asked to find a better way to scroll and navigate in the storyboard viewer. Today (`src/panel/public/storyboard.js`) the Storyboard tab has a scene list on the left and the selected scene's screenshot and details side by side on the right (plain page scroll, no inner scroll or pin since R3-2 / D145), with no keyboard navigation between scenes (unlike the Recording tab's `[` / `]` or Annotations' Previous / Next). Needs a brief design check when we act on Run 4 findings (e.g. Previous / Next and keyboard shortcuts, sticky scene list or scrollable list of all scenes like R3-18, or sticky picture while steps scroll).

R4-3 [ux, idea] (during the run) Voice over · scrolling and navigating elements needs a better way — the user likes the pattern built on the Recording tab (chapters rail, pinned main block with its header, and tab-wide keyboard navigation). **Not acted on: stored for later.**
   Context when noted: raised right after R4-2 ("same for the voice over elements, i kinda like the one we did on the recording tab"). Connects to R3-18 (item 26, "To discuss": Voice over as one scrolling list with a position tracker on the left) and to R4-2 (Storyboard viewer): consider bringing a shared Recording-tab-style navigation and layout pattern to Storyboard and Voice over together when we grill Run 4 findings.

R4-4 [ux, design] (during the run) Annotations (and all list-detail review tabs) · same problem on Annotations: we need one default pattern for the work area + long scrolling chapter/element list across Storyboard, Voice over, Annotations, and Recording. **Not acted on: stored for later.**
   Context when noted: completes the thread from R4-2 (Storyboard) and R4-3 (Voice over) — instead of solving scrolling and navigation piecemeal per tab, define one shared default layout and keyboard/navigation pattern for every screen that pairs a long chapter/element list with a work/detail area (modeled on what works well on the Recording tab, and folding in R3-18).

R4-5 [ux, design] (during the run) Render tab · functional, but confusing and needs clarity/layout improvements. **Not acted on: stored for later.**
   Context when noted: the user noted during Run 4 that the Render tab works functionally, but feels confusing and could be improved. When we grill Run 4 findings, capture the specific pain points (e.g. draft vs. final controls, version/variant list vs. preview, QA findings vs. accept/export actions, or information density).

R4-6 [ux, safety] (during the run) Frame / Projects · project switcher discoverability and Director warning · wanted: allow switching the demo project clearly from the panel, with a warning/confirmation because switching changes the active project for the Director as well. **Not acted on: stored for later.**
   Where it stands (read from the code): switching already exists on `#/projects` (`src/panel/public/projects.js`, `POST /api/project-switch`), reached only by clicking the small project slug next to `demo-recording` in the top-left header (`src/panel/public/frame.js`), so it is easy to miss. Clicking "Switch to it" also switches immediately without warning that it changes the active project for the Director too (it only refuses when an engine job of the active project is running, not when the Director is mid-session on the current project). Ideas for later: make the header's project name an obvious switcher (dropdown or button with chevron), and ask/warn before switching ("This switches the active project for the Director too").

R4-7 [idea, design] (during the run) Export / Live presenter mode · **combined manual storybook & presenter companion** — export the storyboard and narrative together as a human-deliverable recording guide, plus an interactive companion screen/app for recording yourself live. **Not acted on: stored for later (likely scheduled before S8 native screen recording and manipulation).**
   Motivation: when you like the storyboard and most of the narrative, but want to record yourself live (own voice, own pacing, tweaking wording on the fly) rather than running the automated Playwright + TTS pipeline. Reuses all the discovery, scene structure, narrative (`why`, `so_what`, `contrast`), and screenshots.
   What is wanted:
   - **Combined manual storybook export** (e.g. self-contained HTML / Markdown): per scene, includes the reference screenshots, explicit action prompts (values/prompts to enter, clicks, screen/URL switches), and a **talk track that is abstract enough** to speak naturally and adjust on the fly (key beats, claim / why / proof number / so-what, optionally alongside the full script).
   - **Interactive companion (web screen or small app)** that runs beside the app you are recording:
     - **Global shortcut / hotkey progression** to step forward and back through cues/scenes while keyboard focus stays in the target application (note: a browser tab alone cannot register OS-wide global hotkeys when unfocused, so global shortcuts would need either a tiny native/menu-bar helper, a local shortcut daemon talking to the panel via WebSocket, or a companion desktop window).
     - **Auto-proceed on changes**: automatically advance cues/scenes when the target screen changes (e.g. URL/navigation/DOM change via a Playwright-attached or extension-assisted observer, or visual change detection).
   Placement note: the user expects this to be higher priority than S8 (native screen recording and manipulation), so place it ahead of S8 when we schedule Run 4 items.

R4-8 [idea, design] (end of the run) Recording · **in-flight minor storyboard bugfix during recording** — when recording hits a minor target or navigation mismatch (e.g. a button label changed or a nav path needs a different locator, nothing that changes the scene's message or flow), try an obvious safe fix in-flight, finish the take, emit a bugfix version of the storyboard, and warn at the end. **Not acted on: stored for later (item 29).**
   Motivation: re-running a partial discovery (like item 18's autoheal) feels too heavy for trivial UI/locator drift that does not affect the narrative or flow. Instead of aborting the take on scene N over a moved button, nudge the step in place so the recording finishes.
   What is wanted:
   - **Scope guard (minor only):** only locator/target/navigation tweaks that preserve the scene's goal, message, and flow, still behind the safety net (no mutating/destructive shortcuts, no skipping the point of the scene). Anything bigger still fails/stops as in item 18.
   - **In-flight repair & bugfix storyboard:** resolve the obvious replacement on the live page, continue recording the take, and write a new **bugfix version** of the storyboard (keeping the approved version immutable, recording the exact step diff and linking the take to the bugfix version).
   - **End-of-run warning & follow-up:** display a clear warning when the take finishes, combine all in-flight fixes into findings (with evidence of old vs. new step), and offer to **re-run discovery / do a deeper fix** (or accept the bugfix storyboard and take).

R4-9 [perf, idea] (end of the run) Pipeline · **wall-time profiling** and **parallel recording sessions** (next to S6 parallel discovery). **Not acted on: stored for later (items 31 and 33).**
   Motivation: discovery and recording feel like the biggest wall-time sinks in a full demo run, so running recording sessions in parallel (just like S6 plans for discovery lanes) may be worth doing — e.g. recording independent scenes that have `deep_link` and no cross-scene state hazards across parallel browser workers and stitching them into one take.
   Measure first: before planning and building S6 (item 32) and parallel recording (item 33), add lightweight wall-time profiling (item 31) across every pipeline stage (discovery, storyboard, recording per scene + encode, analysis, VO/TTS, edit, annotations, render, QA) to cross-check where wall-time actually goes.

## Status after run 4 (the order of work)

| ID | Short | Plan item |
|---|---|---|
| R4-1 | Next-action band clips its dropdown ("X items wait for you") | item 26 (**next**) |
| R4-6 | Project switcher discoverability in header + Director warning | item 26 (**next**) |
| R4-2 | Storyboard viewer scrolling & navigation | item 27 (planned) |
| R4-3 | Voice over scrolling & navigation (like Recording tab) | item 27 (planned; absorbs R3-18) |
| R4-4 | Annotations scrolling & navigation — one default pattern across review tabs | item 27 (planned) |
| R4-5 | Render tab is functional but confusing | item 28 (planned) |
| R4-8 | In-flight minor storyboard bugfix during recording + end-of-run warning | item 29 (planned) |
| R4-9 | Pipeline wall-time profiling (gate before S6) + parallel recording sessions | items 31 & 33 (later) |
| R4-7 | Combined manual storybook & live presenter companion (global hotkey + auto-proceed) | item 35 (later, before S8) |
