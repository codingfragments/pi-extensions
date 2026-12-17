---
name: briefing
description: "Present complex research, multi-part explanations, or contextual decisions as paced browser briefings using `brief_user` (in Pi or MCP) or the bundled `briefing` CLI. Opt-in by default: use when the user explicitly asks for a briefing or invokes `/brief`."
---

# Briefing

Use `brief_user` to present complex, multi-part explanations or contextual decisions as a paced browser briefing — one semantic chunk per screen, with an on-demand Context panel, inline passage commenting, diagrams/charts, and structured questions.

## When to use

- **Opt-in by default:** open a briefing when the user explicitly asks for one (e.g., `/brief ...`, "brief me on...", "open a briefing...") unless proactive mode is enabled.
- Keep short, simple answers in chat.

## Authoring contract

1. Finish research and reasoning first, then call `brief_user` once.
2. Structure 3–8 semantic chunks (10 max) in dependency order:
   - `title`: concise section heading
   - `purpose`: one sentence explaining why this chunk matters
   - `mainPoint`: single core claim
   - `keyPoints`: 3–5 supporting points (8 max)
   - `details`: optional depth — GFM tables, fenced code blocks, `mermaid` diagrams, `vega-lite` charts, or `![alt](path)` images/videos (https or local PNG/JPEG/GIF/WebP/MP4/MOV/WebM). Only include rich blocks when they clarify.
   - `remember`: 1–4 anchors needed later
   - `questions`: 0–4 questions that depend on this chunk (prefer chunk-level over top-level questions)
3. Put stable background in `tray` (`runningSummary`, `keyContext`, `openQuestions`) instead of repeating it on every chunk.
4. For choice questions, give 2–4 distinct options with the recommended option first (`recommended: true`) and concrete neutral `tradeoffs`. Omit `options` for open questions.
5. Link earlier chunks via `[text](#section-N)` (1-based).
6. For interactive brainstorming of dependent decisions, include an optional `decisionTree` (`rootId`, `nodes`, `mode: "dynamic" | "static" | "hybrid"`, `maxDepth: 1..8`). In Pi, answering a node runs a fast direct `modelRegistry` pass (blocking modal busy dialog, cancellable) to generate the next level of questions while updating the live SVG graph and running synthesis; users can click any earlier node to backtrack or fork new branches. Static `nextNodeId` links also work offline and on MCP harnesses.

## Harness behavior

- **Pi (non-blocking):** `brief_user` returns immediately with `{ briefingId, url }` so Pi stays interactive. Share the link in one short sentence and **stop** — do not repeat the briefing content or act on unanswered questions. Submitted feedback arrives automatically in a follow-up turn.
- **MCP (Claude Code, Codex, Cowork, Antithesis):** `brief_user` returns `{ briefingId, url }`. Show the link, then call `await_briefing(briefingId)` (or `get_briefing_result(briefingId)` if the harness uses short timeouts).
- **CLI fallback:**
  - `briefing present spec.json --json` (local relative media paths resolve against the spec file's directory; stdin `-` resolves against `cwd`)
  - `briefing await <id> --json`

## Acting on feedback

When completed feedback arrives, respond **only** to that feedback:
- Act on answered questions.
- Treat every `unresolved` question as still open — never as approval.
- Address every context-rooted inline or element comment using its `location`, `context` (`targetMode`, `elementKind`, `headingPath`, `surroundingText`), and `quote`.
- Act on any `visualMarkups` on images or Mermaid diagrams — inspect the numbered markup items (`#1`, `#2`, …, including snapped Mermaid `nodeId`/`nodeLabel` or edge targets) and the attached annotated PNG snapshots (`annotatedImagePath` / inline image blocks).
- Act on `decisionTree` feedback — follow the user's chosen `activePath` and `synthesis`, and respect any alternate `exploredNodes` they compared.
- Treat free-standing `notes` as first-class feedback.
