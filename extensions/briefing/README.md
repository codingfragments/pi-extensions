# briefing

Pi-native **non-blocking** paced browser briefings with an on-demand local hub daemon, rich offline browser SPA (GFM Markdown, syntax highlighting, Mermaid, Vega-Lite, local images/videos, **popup visual markup editor for images & Mermaid diagrams**, **context-rooted element & text-selection commenting**, draft persistence), CLI, and **stdio + Streamable HTTP MCP** compatibility for Claude Code, Codex, Claude Cowork, Antithesis, and other MCP harnesses.

## Why this exists

In MCP-only or blocking-tool integrations, opening a browser briefing freezes the agent's turn loop until you click Submit — you can't chat, steer, ask a side question, or open a second briefing while reading.

In Pi, `brief_user` returns **immediately** with the briefing URL:

1. Pi stays idle and interactive (a compact footer status + slim 1-line editor widget remind you of open briefings).
2. An on-demand local Node hub daemon (`127.0.0.1:7789` by default) hosts the browser SPA, persists drafts atomically to `~/.local/share/pi-briefing/`, and survives Pi `/reload` and restarts.
3. Clicking **Submit** in the browser pushes an SSE event straight to the owning Pi session, waking Pi automatically via `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })`.
4. Clicking **Cancel** quietly logs a non-triggering note (`triggerTurn: false`) and clears the TUI widget without wasting an LLM turn.
5. External MCP harnesses connect to the exact same hub over stdio (`bin/briefing-mcp`) or Streamable HTTP (`http://127.0.0.1:7789/mcp`).

## Requirements

- Node.js `>=22.19.0` (native TypeScript execution, zero build step)
- Pi coding agent (`@earendil-works/pi-coding-agent`)

## Pi commands & tool

- **Tool:** `brief_user` (`exposure: "model-only"`, opt-in by default — only opens when requested or via `/brief`).
- `/brief <request>` — Ask Pi to research and present its answer as a browser briefing.
- `/brief-demo` — Open the bundled interactive demo briefing (exercises Mermaid, Vega-Lite, tables, code, Context tray, choices, and inline commenting).
- `/brief-status` — List this session's active and recent briefings.
- `/brief-open [id]` — Re-open the latest (or specified) active briefing in your browser.
- `/brief-cancel [id]` — Cancel the latest (or specified) active briefing.
- `/brief-setup` — Print ready-to-paste MCP setup snippets for Claude Code, Codex, and HTTP MCP clients.

## Visual Markup Editor & Context-Rooted Comments

- **Image & Mermaid popup markup editor:** Click any inline image (or **Markup** on any image or Mermaid diagram, including inside the Context panel) to open the popup canvas editor:
  - Numbered **Pin**, **Box**, **Arrow**, and **Draw** (freehand) tools with a 4-color palette, Undo/Clear, and a comment rail pairing each numbered shape (`#1`, `#2`, …) with its feedback.
  - **Mermaid semantic node & edge snap:** Clicking any Mermaid node, cluster, actor, edge path, or edge label snaps a numbered marker capturing its `nodeId` and `nodeLabel` (`mermaid-node` / `mermaid-edge`).
  - **Baked annotated PNG + multimodal delivery:** Saving exports an annotated PNG snapshot (`POST /api/briefings/:id/markups/snapshot`, validated by Origin + PNG magic bytes + 6 MiB cap, stored `0600` with briefing TTL sweep) and delivers both structured JSON metadata and inline multimodal `image` content blocks to Pi and MCP harnesses.
- **Context-rooted comments on any element or selection:**
  - Hover or focus any block element (heading, paragraph, bullet, table row, code block, callout, remember box, or Context panel block) to reveal a subtle gutter `+` comment button (multiple comments per block supported via a per-block Edit/Delete/+Add thread popover), or select any passage to comment inline.
  - Every comment captures structured `context` (`targetMode`, `elementKind`, `headingPath`, `surroundingText`) alongside `location` and `quote`.

## Interactive Dynamic Question Trees

- **Live branching brainstorms (`decisionTree`):** Add an optional `decisionTree` (`rootId`, `nodes`, `mode: "dynamic" | "static" | "hybrid"`, `maxDepth`) to any briefing for dependent, non-static decisions.
- **Interactive SVG decision graph:** Displays the evolving tree in real time with answered summaries, branch labels, and a branch-specific running synthesis banner. Click any earlier node (in the graph or breadcrumbs) to backtrack or fork an alternate branch — previous branches stay preserved with immutable decision snapshots.
- **Fast Pi-native LLM expansion:** Answering a node opens a blocking modal busy dialog (with Escape/Cancel aborting the underlying model call) and relays `tree_expand_request` over SSE to the owning Pi session, which runs a fast direct `ctx.modelRegistry.streamSimple(..., { reasoning: "low" })` pass with zero chat-transcript clutter.
- **MCP & offline compatibility:** Static `nextNodeId` branches work everywhere with zero LLM dependency; dynamic nodes gracefully fall back to saving answers locally when no live Pi session is connected.

### Testing in isolation (fish)

If you previously installed `git:github.com/JacobHayes/briefing`, test this extension cleanly in isolation before removing the external git package from `~/.pi/agent/settings.json`:

```fish
pi --no-extensions -e ~/worktrees/codingfragments-briefing/extensions/briefing
```

## MCP harness setup (Claude Code, Codex, Cowork, Antithesis)

Run `./bin/briefing setup` (or `/brief-setup` inside Pi) to print absolute paths for your checkout:

### Claude Code (stdio — recommended)

```fish
claude mcp add --scope user briefing -- /path/to/extensions/briefing/bin/briefing-mcp
```

Uses `CLAUDE_CODE_SESSION_ID` automatically and sends `notifications/progress` heartbeats every 10s during `await_briefing`.

### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.briefing]
command = "/path/to/extensions/briefing/bin/briefing-mcp"
tool_timeout_sec = 14400
```

Automatically uses MCP form elicitation when the client advertises `elicitation.form` (pausing Codex's wall-clock timer until browser submit or decline), falling back cleanly to bounded progress waits otherwise.

### Streamable HTTP MCP (Claude Cowork, Antithesis, HTTP clients)

Start the hub daemon (or leave it running via `briefing serve`):

```fish
./bin/briefing serve
```

Connect your HTTP MCP client to `http://127.0.0.1:7789/mcp`. Four tools are exposed:

| Tool | Purpose |
|---|---|
| `brief_user` | Validate and create a briefing; returns `{ briefingId, url, status: "active" }` immediately. |
| `await_briefing` | Wait up to the client's safe budget (with progress heartbeats or Codex elicitation) and return `completed`, `cancelled`, or `pending`. |
| `get_briefing_result` | Instant non-blocking status/feedback fetch — ideal for short-timeout harnesses or cross-session recovery. |
| `cancel_briefing` | Cancel an active briefing by id. |

## Configuration

Optional JSON file at `~/.config/pi-briefing/config.json` (or `BRIEFING_CONFIG`), overridable by environment variables or CLI flags:

| Setting | Env var | Default | Description |
|---|---|---|---|
| `bind` | `BRIEFING_BIND` | `127.0.0.1` | Bind address for the local hub. |
| `port` | `BRIEFING_PORT` | `7789` | Port for the local hub. |
| `hubUrl` | `BRIEFING_HUB` | *(local)* | Connect to an existing hub origin instead of spawning locally. |
| `publicOrigin` | `BRIEFING_PUBLIC_ORIGIN` | *(none)* | External origin when fronted by a reverse proxy or SSH tunnel. |
| `openBrowser` | `BRIEFING_OPEN` | `true` | Auto-open newly created briefings in the system browser. |
| `proactive` | `BRIEFING_PROACTIVE` | `false` | Opt-in by default; set `true` to allow proactive briefings. |
| `idleExitMs` | `BRIEFING_IDLE_EXIT_MS` | `60000` | Idle auto-exit delay for on-demand hub daemons. |
| `stateDir` | `BRIEFING_STATE_DIR` | `~/.local/share/pi-briefing` | Owner-only (`0700`) persistent store for briefings and drafts. |

## Security notes

- Localhost-first (`127.0.0.1` by default) with strict `Host` header validation (DNS-rebinding defense) and `Origin` header checks on browser writes (CSRF defense).
- Strict Content-Security-Policy with per-request nonces and zero `unsafe-eval` (Vega-Lite uses `ast: true`, Markdown HTML is sanitized with DOMPurify, and all JS/CSS assets are served locally from `node_modules` with zero CDN calls).
- Briefings and drafts are written atomically with `0600` permissions inside a `0700` state directory and automatically swept (28 days active, 7 days finished).
- Note: local `![alt](path)` media references are read from disk relative to Pi's `cwd` (or the spec file's directory in `briefing present <file>`) and staged in the hub store while the briefing is alive.

## Development & tests

```fish
cd extensions/briefing
npm install
npm run typecheck
npm test
```

To run the headless Chromium Playwright E2E test against an existing Playwright installation:

```fish
env PLAYWRIGHT_MODULE=/path/to/playwright/index.js npm test
```
