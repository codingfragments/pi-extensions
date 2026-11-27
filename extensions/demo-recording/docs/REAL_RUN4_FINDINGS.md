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
