# `config.json` & `manifest.json` Reference

## `config.json`

Stored in the project's timeline workspace (default: `~/.config/prompt-timeline/<project>/config.json`).

```json
{
  "project": "my-feature",
  "title": "My Feature — Prompt Timeline",
  "eyebrow": "Session Prompt Archive · Pi",
  "heroSummary": "Optional custom hero subtitle HTML/plain text.",
  "theme": "catppuccin",
  "repoPath": "/abs/path/to/repo",
  "repoUrl": "https://github.com/owner/repo",
  "extensionSubpath": "extensions/my-feature",
  "sessionsDir": "/Users/you/.pi/agent/sessions/--encoded-cwd--",
  "sessions": [
    {
      "id": "S1",
      "label": "Build Session 1",
      "file": "2026-10-13T11-04-59-102Z_01a134ef-....jsonl",
      "uuid": "01a134ef-..."
    }
  ],
  "prequelSessions": [
    {
      "label": "Clean Restart",
      "note": "Optional one-sentence description of the prequel.",
      "dir": "/Users/you/.pi/agent/sessions/--encoded-prequel--",
      "files": ["...jsonl"]
    }
  ],
  "dogfoodingDirs": [
    "/Users/you/.pi/agent/sessions/--encoded-dogfood-dir--"
  ],
  "phases": [
    {
      "id": "p1",
      "tag": "Phase 1",
      "short": "Core Pipeline",
      "title": "Vision, Walking Skeleton & Core Pipeline",
      "start": "2026-10-13T00:00:00Z",
      "end": "2026-10-15T22:24:59Z",
      "colorVar": "--p1"
    },
    {
      "id": "p2",
      "tag": "Phase 2",
      "short": "Polish & Launch",
      "title": "UX Polish, Hardening & Launch",
      "start": "2026-10-15T22:25:00Z",
      "end": "2099-01-01T00:00:00Z",
      "colorVar": "--p2"
    }
  ],
  "conversations": [
    { "startIdx": 1, "title": "Vision kickoff & initial architecture grill" },
    { "startIdx": 4, "title": "Walking skeleton & review loop" }
  ],
  "planDocs": {
    "runningPlan": "docs/RUNNING_PLAN.md",
    "futureIdeas": "docs/FUTURE_IDEAS.md",
    "knownIssues": "docs/KNOWN_ISSUES.md",
    "profilingRuns": []
  },
  "publish": {
    "provider": "none",
    "target": "",
    "htmlFilename": "index.html",
    "mdFilename": "prompts.md"
  }
}
```

### Field notes

- **`theme`**: `"catppuccin"` (Catppuccin Macchiato dark / Latte light, default) or `"slate"` (cool-slate light/dark).
- **`repoUrl`**: optional; if omitted, `build.py` derives a GitHub HTTPS URL from `git remote get-url origin`.
- **`extensionSubpath`**: optional; limits `git log` and LOC counting to a subdirectory (e.g. `extensions/demo-recording`). Omit or set `""` for whole-repo timelines.
- **`phases[].colorVar`**: supports `--p1` through `--p6` (cycles automatically if more than 6 phases are defined).
- **`conversations`**: optional ordered list of `{ "startIdx": <1-based active prompt index>, "title": "..." }` (or `{ "startTs": "<ISO timestamp>", "title": "..." }`).
  - Every prompt from one `startIdx` up to the next `startIdx - 1` is grouped into that conversation (starting prompt + all `ask_user_question` decisions + follow-up answers/nudges/gates).
  - Any prompts **after** the final curated boundary (or all prompts if `conversations` is omitted) are grouped automatically by `build.py`'s conversation heuristic — so incremental updates work immediately.
- **`planDocs`**: optional. Any combination of `runningPlan`, `futureIdeas`, `knownIssues` (paths relative to `repoPath/extensionSubpath` or absolute), plus optional `profilingRuns` stacked-bar entries. When omitted or empty, the top-level tab bar is hidden and only the Prompt Timeline is shown.
- **`publish`**: optional metadata describing where (if anywhere) the user chooses to host updates. `build.py` never uploads anything on its own.

## `manifest.json`

Maintained automatically by `build.py` next to `config.json`:

- `lastBuild`: timestamp, repo HEAD SHA, conversation count, active/raw prompt counts, `ask_user_question` decision count, PR count, plan/idea/issue counts, hygiene hit count, output file paths & byte sizes.
- `publishes`: append-only list of publish records (`publishedAt`, `htmlUrl`, `mdUrl`, `provider`, `overwrite`, `repoHead`, `conversations`, `activePrompts`, `prCount`).
