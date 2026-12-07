# socratic-tutor

A standalone web UI sidecar extension for [pi](https://pi.dev) that turns Socratic tutoring into an interactive visual studio: live Q&A dialog, inline SVG diagrams and sandboxed interactive mini-demos, a dynamic concept dependency mindmap with 0–5 mastery rings, and a branching train-of-thought tree with time-travel pivots.

Zero external npm runtime dependencies — runs directly on Node built-ins (`node:http` + Server-Sent Events).

## Commands

| Command | Action |
|---|---|
| `/tutor` | Open the standalone Socratic Tutor web app in your browser |
| `/tutor <topic>` | Start a new Socratic session on `<topic>` (target 4/5) and open the sidecar |
| `/tutor --mastery <topic>` | Start a full-mastery session (target 5/5) |
| `/tutor open` | Re-open the sidecar URL |
| `/tutor sessions` | List or switch between auto-saved sessions |
| `/tutor stop` | Stop the local sidecar server |

## Features

- **Sidecar-first responsive layout**: compact tabbed view (`Dialog` | `Mindmap` | `Skills`) at narrow widths (420–640 px beside your terminal), expanding automatically into a 2- or 3-pane studio when widened.
- **Dynamic SVG Mindmap** (pan, zoom, drag nodes, fit-to-view):
  - **Concept & Dependency Map**: topic hub, subskill hierarchy, directed edges (`prerequisite`, `builds_on`, `contrasts_with`, `applies_to`), live 0–5 mastery rings, focus highlight, and misconception flags.
  - **Train-of-Thought Tree**: chronological reasoning graph with diamond **split-point** markers, illuminated active path, and preserved alternate branches.
- **Time-travel & Pivot**: every thought beat captures an immutable snapshot of all skill levels and misconceptions. Click any beat on the mindmap or timeline scrubber to **Peek** its historical state or **Pivot from here** — forking a new branch, restoring that moment's skill snapshot, and briefing the tutor with the exact branch ancestry while keeping earlier branches switchable.
- **Graphics & interactive examples**:
  - `svg` — sanitized inline vector diagrams.
  - `widget` — self-contained HTML/CSS/JS mini-demos (sliders, visualizers, step-through examples) isolated in `<iframe sandbox="allow-scripts">` (no `allow-same-origin`), with Reset and Expand controls.
  - `code` — formatted snippets with optional **predict-before-reveal** output toggles.
  - `comparison` — side-by-side mental-model tables.
- **Auto-saved & portable state**: sessions persist atomically to `~/.local/share/pi-socratic-tutor/sessions/` (override with `PI_SOCRATIC_TUTOR_DIR`), and export/import the plain-text `SOCRATIC_TUTOR_STATE` block and ASCII skill map compatible with the standalone `skills/socratic-tutor/SKILL.md`.

## Agent Tools

| Tool | Purpose |
|---|---|
| `socratic_tutor_session` | `start`, `status`, `open`, `export_state`, `import_state` |
| `socratic_tutor_turn` | Publish one tutor beat (question/diagnostic/review/assessment), optional quick choices, and `isSplitPoint` marker |
| `socratic_tutor_map` | Update subskill levels (0–5), evidence counts, misconceptions, focus, and dependency edges |
| `socratic_tutor_visual` | Attach an `svg`, interactive `widget`, `code`, or `comparison` card to the current thought beat |

## Security & Local Footprint

- Binds strictly to `127.0.0.1` and rejects non-loopback `Host` headers (DNS-rebinding guard).
- All `/api/*` and `/events` routes require a per-session 32-byte random token (scrubbed from the browser URL bar on load).
- Inline SVG diagrams are parsed and stripped of `<script>`, `<foreignObject>`, event handlers, and `javascript:` URIs before mounting.
- Interactive HTML/JS widgets run inside `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` without `allow-same-origin`, preventing access to the sidecar DOM, session token, or local server.
- Starts lazily only when `/tutor` or a `socratic_tutor_*` tool is used, and shuts down cleanly on `session_shutdown`.

## Install (standalone from this repo)

```json
{
  "packages": [
    {
      "source": "git:github.com/codingfragments/pi-extensions",
      "extensions": ["extensions/socratic-tutor/index.ts"],
      "skills": ["skills/socratic-tutor/SKILL.md"]
    }
  ]
}
```
