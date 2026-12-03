# Real-app run 4: findings and ideas (collected, not acted on)

The ideas and findings of the fourth real-app run (work package 25 of [RUNNING_PLAN.md](RUNNING_PLAN.md)), collected the way the first three runs' were
([REAL_RUN_FINDINGS.md](REAL_RUN_FINDINGS.md), [REAL_RUN2_FINDINGS.md](REAL_RUN2_FINDINGS.md), [REAL_RUN3_FINDINGS.md](REAL_RUN3_FINDINGS.md)): **nothing here is acted on until the user says the
collecting is over**, and then the items are grouped into phases with the user. Items are numbered R4-1, R4-2, ... in the order they were given.

Kinds: bug, ux, idea, design, policy, cost, praise, question. "Not acted on" means exactly that.

R4-1 [bug, ux] (**addressed by item 26**) (during the run) Frame · next-action band ("X items wait for you") · opening the dropdown inside the banner tries to display the waiting items, but the banner does not grow and clips the newly visible list so the items are hidden.
   Where it stands (read from the code): in `src/panel/public/frame.js`, the `<details class="ds-menu">` ("N items wait for you" / "N other items need you") sits inside `.ds-next-clip` (`src/panel/public/ds/components.css`), which had `overflow: hidden` permanently for the grid-row collapse transition (`data-hidden="true"`).
   Item 26 (built): `.ds-next-clip` now uses `overflow: visible` while the band is shown and `overflow: hidden` only under `.ds-next-wrap[data-hidden="true"]`, so the menu floats cleanly below the band; clicking outside, pressing Escape, clicking an item, or hiding the band closes the menu.

R4-2 [ux, idea] (**addressed by item 27**) (during the run) Storyboard viewer · scrolling and navigating scenes needs a better way.
   Item 27 (built, D-R4-27-1 to -5): shared `SplitWorkspace` + `WorkspaceStepBar` + `useWorkspaceNav` across Storyboard, Voice over, and Annotations (supersedes D145 on these three screens). The left list scrolls with the page while the right work area sticks just below the header (bounded between header and strip, with an inner scrollable `.ds-detail-body`, top Prev/Next + `N of M` bar, and pinned bottom action bar). Tab-wide `[` / `]` and `j` / `k` step items (never while typing or over a dialog) and smoothly center the active row in the left list; narrow viewports (`≤ 52rem`) unpin cleanly.

R4-3 [ux, idea] (**addressed by item 27**) (during the run) Voice over · scrolling and navigating elements needs a better way — the user likes the pattern built on the Recording tab (chapters rail, pinned main block with its header, and tab-wide keyboard navigation).
   Item 27 (built): Voice over uses the same `SplitWorkspace` pattern (absorbs R3-18: one unified pattern across all three review tabs).

R4-4 [ux, design] (**addressed by item 27**) (during the run) Annotations (and all list-detail review tabs) · same problem on Annotations: we need one default pattern for the work area + long scrolling chapter/element list across Storyboard, Voice over, Annotations, and Recording.
   Item 27 (built): Annotations uses `SplitWorkspace` / `useWorkspaceNav` (bounded sticky work area + scrolling left list, tab-wide `[` / `]` and `j` / `k`, auto-centered active row on step, keeping its preview-flanking `‹` / `›` buttons).

R4-5 [ux, design] (**addressed by item 28**) (during the run) Render tab · functional, but confusing and needs clarity/layout improvements.
   Item 28 (built, D-R4-28-1 to -5): selected render moved to the top (directly under the header, above the **All renders** table); header now has a one-click Config-driven render button (`Render final · <brand>` / `Render draft · <brand>`, explaining why if final is blocked) plus a **`Custom render…`** button opening a modal dialog (never cluttering the page while reviewing); compact title-row dropdown switches renders immediately; single-variant `Variants` starts collapsed and redundant `done` badges are omitted; drafts stay folded once a final exists.

R4-6 [ux, safety] (**addressed by item 26**) (during the run) Frame / Projects · project switcher discoverability and Director warning · wanted: allow switching the demo project clearly from the panel, with a warning/confirmation because switching changes the active project for the Director as well.
   Item 26 (built): replaced the subtle header link (which also hid below 80rem) with a visible `ProjectSwitcher` dropdown button (`<details class="ds-menu ds-menu--btn ds-proj-switch">`) that stays visible at both 1400 px and 900 px, shows a note that switching affects the Director, lists all projects, and links to `#/projects` for archive/delete. Both the header dropdown and `#/projects` now confirm with `switchProjectDialog` before calling `POST /api/project-switch` (explaining that the Director in pi switches too, and flagging danger when the Director is mid-turn).

R4-7 [idea, design] (during the run) Export / Live presenter mode · **combined manual storybook & presenter companion** — export the storyboard and narrative together as a human-deliverable recording guide, plus an interactive companion screen/app for recording yourself live. **Not acted on: stored for later (likely scheduled before S8 native screen recording and manipulation).**
   Motivation: when you like the storyboard and most of the narrative, but want to record yourself live (own voice, own pacing, tweaking wording on the fly) rather than running the automated Playwright + TTS pipeline. Reuses all the discovery, scene structure, narrative (`why`, `so_what`, `contrast`), and screenshots.
   What is wanted:
   - **Combined manual storybook export** (e.g. self-contained HTML / Markdown): per scene, includes the reference screenshots, explicit action prompts (values/prompts to enter, clicks, screen/URL switches), and a **talk track that is abstract enough** to speak naturally and adjust on the fly (key beats, claim / why / proof number / so-what, optionally alongside the full script).
   - **Interactive companion (web screen or small app)** that runs beside the app you are recording:
     - **Global shortcut / hotkey progression** to step forward and back through cues/scenes while keyboard focus stays in the target application (note: a browser tab alone cannot register OS-wide global hotkeys when unfocused, so global shortcuts would need either a tiny native/menu-bar helper, a local shortcut daemon talking to the panel via WebSocket, or a companion desktop window).
     - **Auto-proceed on changes**: automatically advance cues/scenes when the target screen changes (e.g. URL/navigation/DOM change via a Playwright-attached or extension-assisted observer, or visual change detection).
   Placement note: the user expects this to be higher priority than S8 (native screen recording and manipulation), so place it ahead of S8 when we schedule Run 4 items.

R4-8 [idea, design] (**addressed by item 29**) (end of the run) Recording · **in-flight minor storyboard bugfix during recording** — when recording hits a minor target or navigation mismatch (e.g. a button label changed or a nav path needs a different locator, nothing that changes the scene's message or flow), try an obvious safe fix in-flight, finish the take, emit a bugfix version of the storyboard, and warn at the end.
   Decisions D-R4-29-1 to -6: (1) ARIA deterministic match first + optional 1-step fast model fallback (`{ target }` or `{ prepClick, target }`), never changing prose/message/scene order; (2) covers interactive steps and `wait` target steps; (3) safety gate enforces same-or-safer level, never `blocked`, `prepClick` strictly `safe`; (4) caps: 1 try/step, `recording.maxInFlightFixes` per take (default 3, 0 = off); (5) clean scene re-shot on fix (no 10 s fumble in raw video, without consuming a retry), falling back to in-place when `replayHazards` prevent safe re-shot; (6) approved `vN` stays immutable, patched storyboard written as unapproved draft `v(N+1)` linked to the take with combined findings, panel warnings, and one Operator question.
   Item 29 PR 1 (built): `recording.maxInFlightFixes` in Config, `src/recorder/inflight-fix.ts` (ARIA parser, deterministic matcher, safety gate, fast 1-step model fallback, scene patcher, YAML serializer), runner integration (`InFlightReshotError` clean re-shot + in-place fallback, `take.json` `inFlightFixes` & `baseStoryboardVersion`, `events.jsonl` `inflight-fix`, `TakeResult.patchedStoryboard`), wired from `src/tools/record.ts`.
   Item 29 PR 2 (built): `finalizeInFlightFixes` writes unapproved bugfix storyboard draft `v(N+1)` + `v(N+1).bugfix.json`, links `take.json` to `v(N+1)` (leaving approved `vN` untouched), tells the Director quietly, publishes `storyboard.written` + `take.inflight-fixed`, and asks `askAfterInFlightFixes` (Review bugfix storyboard / Discover again for a deeper fix / Leave it); `engineFindings` combines all fixes per take into one `bugfix` (⚒) finding; Recording tab shows a badge + warning banner linking to the bugfix storyboard and discovery; Storyboard tab shows the recording-bugfix badge + notice.

R4-9 [perf, idea] (**item 31 built; item 33 later**) (end of the run) Pipeline · **wall-time profiling** and **parallel recording sessions** (next to S6 parallel discovery).
   Item 31 (built): live `<project>/profile.jsonl` listener on `Runtime`'s bus (discovery, recording, analysis, TTS, edit, annotation designer, render, QA, and Director turns), merged without double-counting with retroactive on-disk artifacts (`src/profile/store.ts`, `src/profile/report.ts`), exposed via `/demo profile [project]`, `GET /api/profile`, and a collapsible **Wall-time profile** card under Project → History.
   **Measured on real runs (validates the hypothesis):**
   - Run 3 (`sentry`, 33m 45s total): Discovery **21m 19s (63 %)** (browser 11m 03s, think/wait 10m 16s) + Recording **7m 59s (24 %)** = **87 %** of pipeline wall-time; Render 4m 03s (12 %), QA 24s (1 %). Latest take (`take-004`): 12/15 scenes parallel-safe; 3 workers cut it from 4m 24s → ~2m 12s.
   - Run 4 (`meticulous`, 79m 35s total): Recording **36m 47s (46 %)** + Discovery **23m 38s (30 %)** (browser 4m 14s, think/wait 19m 23s) = **76 %** of pipeline wall-time; Render 18m 04s (23 %), QA 1m 06s (1 %). Latest take (`take-004`): **18/18 scenes parallel-safe**; 3 workers cut it from **15m 45s → ~5m 52s** (~2.7× speedup).
   Conclusion: both S6 (overlapping discovery think time across lanes) and S6b (parallel scene recording across 2–3 workers) are strongly justified by the measured numbers.

## Status after run 4 (the order of work)

| ID | Short | Plan item |
|---|---|---|
| R4-1 | Next-action band clips its dropdown ("X items wait for you") | item 26 (built) |
| R4-6 | Project switcher discoverability in header + Director warning | item 26 (built) |
| R4-2 | Storyboard viewer scrolling & navigation | item 27 (built) |
| R4-3 | Voice over scrolling & navigation (like Recording tab) | item 27 (built; absorbs R3-18) |
| R4-4 | Annotations scrolling & navigation — one default pattern across review tabs | item 27 (built) |
| R4-5 | Render tab is functional but confusing | item 28 (built) |
| R4-8 | In-flight minor storyboard bugfix during recording + end-of-run warning | item 29 (built) |
| R4-9 | Pipeline wall-time profiling (gate before S6) + parallel recording sessions | item 31 (built; confirmed 76–87 % wall-time in Discovery + Recording) & item 33 (later) |
| R4-7 | Combined manual storybook & live presenter companion (global hotkey + auto-proceed) | item 35 (later, before S8) |
