---
name: prompt-timeline
description: Generates a self-contained, interactive HTML prompt timeline and verbatim Markdown archive from local Pi session history and git PRs — compressing raw turns into coherent conversations with starting prompts, ask_user_question decisions, threaded follow-ups/nudges, split-axis cadence chart, and an optional Plan & Open Ideas tab. Use when the user asks for a prompt timeline, build chronicle, session archive, or to update an existing project timeline.
metadata:
  category: documentation
  preferred_model: glm-5.3
  incremental_model: glm-5.3-flash
  fallback_model: latest-sonnet
  parallel_curation: true
---

# Prompt Timeline

Turn a project's Pi coding-agent session logs (`~/.pi/agent/sessions/`) and git history into a polished, self-contained HTML chronicle (`index.html`) and verbatim Markdown archive (`prompts.md`), ready for local review and optional hosting/updates.

## Model selection, parallelism & user overrides

The bundled Python scripts (`scripts/discover.py` and `scripts/build.py`) do all heavy log parsing, `ask_user_question` extraction, git PR attribution, secret scanning, SVG charting, and HTML/Markdown rendering deterministically in under a second. The LLM only performs **editorial curation** (grouping prompts into conversations, naming phases, and writing crisp titles).

**Invoking this skill explicitly authorizes delegating the editorial curation pass to a subagent (and fanning out in parallel for large histories) using this model resolution order:**

1. **User override first:** if the user names a model (e.g. "use sonnet", "use opus", "run inline"), always honor it.
2. **Preferred default — `glm-5.3`:** check available models (`models` tool or subagent model list); if `glm-5.3` is available, run curation on `glm-5.3` (or `glm-5.3-flash` for small incremental updates of `< 40` new prompts).
3. **Fallback — latest Claude Sonnet:** if `glm-5.3` is not available in this environment, fall back to the latest available `claude-sonnet-*` model.
4. **No subagent tool available:** run the curation pass inline in the current session.

**Parallel speedup (`> 80` active prompts):**
- Partition the compact prompt index from `discover.py --prompts` into chronological slices (by session or ~80–120 prompts / natural multi-day waves, ~2–4 KB each).
- Run independent curation workers concurrently with `subagent({ workflow: "parallel", args: { tasks: [...] } })` on the resolved model (`glm-5.3` → latest Sonnet → user override). Each worker returns only strict JSON (`{ "phases": [...], "conversations": [{ "startIdx": N, "title": "..." }] }`) for its slice.
- Merge the returned slices in chronological order into `config.json`, then run `scripts/build.py` (`< 1s`, Python).

**Ask the user when needed (and allow overrides):**
- After running `discover.py`, if there is any genuine choice or ambiguity — such as multiple unrelated sessions in the repo, whole-repo vs. feature subpath, whether to include a Plan & Open Ideas tab, theme preference, or overriding the curation model (`glm-5.3` / latest Sonnet / current session) — ask 1–3 concise structured questions via `ask_user_question` (putting the recommended option first) so the user can steer or override defaults before curating.
- Skip questions when the user's request or an existing `config.json` already specifies all choices unambiguously.

## Core principles

1. **Compress turns into conversations, keep 100% verbatim fidelity.**
   - A card represents a **Conversation** led by its **starting prompt** (shown verbatim in full).
   - **Decisions (`ask_user_question`)** made during that conversation belong inside the same card (`Header → Selected Option + User Note`), stripping noisy preview blocks.
   - **Simple answers, clarifications, error pastes, nudges, retries, and gitflow gates** (`"yes"`, `"go ahead"`, `"push and merge"`, `"retry"`, `"what's next"`) belong to the starting prompt inside a collapsible **Follow-ups & Nudges** thread — never as standalone orphan cards.
   - Auto-injected compaction-resume messages (`Continue the previous task from the compacted state...`) are excluded from user prompt counts and reported as compactions.
   - `<skill name="...">...</skill>` wrapper payloads are collapsed so injected skill text never inflates word counts or chart stems.
2. **Private workspace by default.**
   - Store `config.json`, `manifest.json`, and `dist/` outside public git repositories (default: `~/.config/prompt-timeline/<project>/`) unless the user explicitly asks to commit them into a repo.
3. **Local preview first; publishing is strictly optional.**
   - Always build locally and let the user inspect `dist/index.html` before uploading anywhere.
   - Only publish when the user explicitly asks. If the user names an uploader or has an upload skill installed (for example, `chonk-upload`, GitHub Pages, or a custom publish command), invoke it after the hygiene check passes, track the published URL/target in `manifest.json`, and use in-place updates (e.g. `--overwrite`) on subsequent publishes when requested.

## Workflow

Resolve script paths relative to this skill's directory (the parent of `SKILL.md`).

### Step 1 — Discover sessions, PRs, and docs (`< 1s`)

Run `scripts/discover.py` against the target repository (and optional subpath such as `extensions/my-feature`):

```fish
python3 <skill-dir>/scripts/discover.py --repo <repo-path> --subpath <optional-subpath>
```

Use `--prompts` to print the compact numbered prompt index (with timestamps, gaps, word counts, `ask_user_question` counts, and merged PRs) for the selected core build sessions:

```fish
python3 <skill-dir>/scripts/discover.py --repo <repo-path> --subpath <optional-subpath> --prompts <session-file-1> <session-file-2>
```

Never read raw multi-MB `.jsonl` session files directly into context — `discover.py` produces a compact ~5–15 KB editorial digest.

### Step 2 — Confirm scope (if needed) & curate `config.json`

Read `references/config-schema.md`. If discovery surfaced ambiguous choices (which sessions belong to this feature, optional Plan & Open Ideas docs, theme, or model override), ask via `ask_user_question` first.

Then run the editorial curation pass on the resolved model (**`glm-5.3` if available → latest Claude Sonnet fallback → user override**), using **parallel subagent slices** when `> 80` active prompts, and write `~/.config/prompt-timeline/<project>/config.json` (or the user's chosen workspace):

1. **Select sessions:** put core development sessions in `sessions`; put aborted prototypes/restarts in `prequelSessions` and live test/dogfooding runs in `dogfoodingDirs` (or omit if none).
2. **Define 3–6 chronological `phases`:** name each phase after its real engineering arc and set non-overlapping ISO-8601 UTC `start`/`end` timestamps (leave the final phase's `end` open as `"2099-01-01T00:00:00Z"` so future sessions flow into it).
3. **Group prompts into reasonable `conversations`:** aim for ~15–45 cohesive conversations depending on project length. Start a new conversation only on a genuine topic/feature/milestone/debrief shift — keep simple answers, `ask_user_question` grills, nudges, retries, and `"push and merge"` gates inside the starting prompt's conversation. Give each conversation a clear, scannable `title` (5–12 words).
4. **Optional `planDocs` (Tab 2 — Plan & Open Ideas):** if `discover.py` found roadmap/plan, future-ideas, or known-issues Markdown docs in the repo, wire their paths in `planDocs`. Omit `planDocs` when the repo has none (Tab 2 is automatically hidden).
5. **Theme:** `"catppuccin"` (Macchiato dark / Latte light, default) or `"slate"` (cool-slate light/dark).

### Step 3 — Build & verify (`< 1s`)

```fish
python3 <skill-dir>/scripts/build.py ~/.config/prompt-timeline/<project>/config.json
```

`build.py`:
- Extracts all verbatim prompts, `ask_user_question` decisions, model usage, assistant turns, and tool calls.
- Attributes git commits & PR numbers (`#NNN`) to each conversation window and computes live codebase LOC.
- Runs a **secret/token hygiene scan** across all prompts (exits non-zero if any key/token/password pattern matches — inspect and redact or exclude before sharing!).
- Writes `dist/index.html`, `dist/prompts.md`, and updates `manifest.json` (preserving any existing publish history).

Open `dist/index.html` locally (on macOS: `open <workspace>/dist/index.html`) and report the summary stats (conversations, raw prompts, Q&A decisions, PRs, optional plan counts, hygiene result) to the user.

### Step 4 — Optional publishing & incremental updates

- **Publishing (only on explicit user request):**
  - Confirm the hygiene check passed with 0 hits.
  - Upload `dist/prompts.md` and `dist/index.html` using the user's requested uploader/skill (e.g., if the user requests Chonk upload and `chonk-upload` is installed, follow that skill's bundled script with `--folder`, `--filename`, and `--overwrite` for updates).
  - Record the resulting URLs, destination, timestamp, and repo HEAD SHA in `manifest.json` under `publishes`.
- **Updating an existing timeline later:**
  1. Re-run `discover.py` to see if new sessions or prompts appeared after the last build.
  2. Append any new session files to `config.json` (any prompts beyond the last curated `startIdx` are auto-grouped into conversations by `build.py`, or optionally add curated titles for the new conversations).
  3. Re-run `build.py`, preview locally, and re-publish only if asked.
