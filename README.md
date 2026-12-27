# pi-extensions

Monorepo for [pi](https://pi.dev) coding agent extensions maintained by [codingfragments](https://github.com/codingfragments).

Each extension lives in its own folder under `extensions/`, is independently
loadable, and can be installed on its own via pi's package system.

## Layout

```
pi-extensions/
├── extensions/            # one folder per extension
│   ├── _template/         # copy this to start a new extension
│   └── <name>/
│       ├── index.ts       # entry point, exports default(pi: ExtensionAPI)
│       ├── package.json   # optional, only if the extension needs npm deps
│       └── ...
├── skills/                 # shared Agent Skills (SKILL.md folders or .md files)
├── prompts/                 # shared prompt templates (.md)
├── themes/                  # shared themes (.json)
├── .pi/
│   └── settings.json        # project-local pi config: auto-loads extensions/ while developing this repo
└── AGENTS.md                # instructions for humans/agents developing extensions here
```

## Requirements

- [pi](https://pi.dev) v0.37+ (`npm install -g --ignore-scripts @earendil-works/pi-coding-agent`)
- Node.js 20+
- npm

## Developing an extension

1. Copy the template:
   ```bash
   cp -r extensions/_template extensions/my-extension
   ```
2. Edit `extensions/my-extension/index.ts`.
3. Run pi from the repo root — the project-local `.pi/settings.json` auto-discovers
   everything under `extensions/`, so your new extension loads automatically:
   ```bash
   pi
   ```
4. Iterate with `/reload` inside the pi session after each edit.
5. If your extension needs npm packages, add a `package.json` next to its
   `index.ts` (see [Extensions: Available Imports](https://pi.dev/docs/latest/extensions#available-imports))
   and run `npm install` inside that extension's folder.

See [AGENTS.md](AGENTS.md) for a deeper primer on the extension API, event
lifecycle, and conventions used in this repo — it's written to be loaded as
context by pi itself while you work here.

## Using an extension from this monorepo elsewhere

Reference a single extension directly from git without installing the whole
monorepo, using pi's package filtering (see
[Pi Packages](https://pi.dev/docs/latest/packages#package-filtering)):

```json
{
  "packages": [
    {
      "source": "git:github.com/codingfragments/pi-extensions@v0.1.0",
      "extensions": ["extensions/my-extension/index.ts"]
    }
  ]
}
```

Or try it without installing:

```bash
pi -e git:github.com/codingfragments/pi-extensions
```

Pin to a tag or commit for stability; `pi update --extensions` will not move
pinned refs on its own.

## Local development via a static path (no reinstalling)

For active development against a long-lived pi config, point a fixed local
path at your working copy of this repo (or a specific extension folder) in
`~/.pi/agent/settings.json`:

```json
{
  "extensions": ["~/dev/pi-extensions/extensions/my-extension"]
}
```

Combine this with a pinned `git:` package entry for "stable" use, and toggle
which one is active with `pi config` to avoid loading the same extension
twice. See the [Extensions docs](https://pi.dev/docs/latest/extensions) and
[Packages docs](https://pi.dev/docs/latest/packages) for details.

### Don't run the static path and the git package at the same time

`packages` entries are deduplicated against each other by identity (npm name,
git repo URL without ref, or resolved local absolute path — see
[Packages: Scope and Deduplication](https://pi.dev/docs/latest/packages#scope-and-deduplication)).
That dedup logic does **not** reach across mechanisms: a raw local-path entry
in `extensions`/`skills`/`prompts`/`themes` and a `packages` git entry that
happens to clone the same repo are two independent loads. Pi has no way to
know they're "the same content" — you'll get every tool, skill, and command
registered twice (duplicate `/commands`, duplicate skills in pickers, and
undefined behavior if two tools share an exact name).

Rule of thumb:

- **On the machine where you actively edit this repo** (e.g. via a dotfiles
  symlink into `~/.pi/agent/settings.json`): use the static local-path
  arrays only. You are the live source; there's never a reason to *also*
  add a `packages: ["git:...pi-extensions..."]` entry on that same machine.
- **On any other machine, or for anyone else installing this**: use the
  pinned `packages` git entry, and don't set local static paths pointing at
  the same content.
- If you want to sanity-check the consumer experience from your dev machine,
  temporarily disable the static-path entries first (comment them out or use
  `pi config`) — never run both at once, even briefly.

## Extensions in this repo

| Extension | Description |
|---|---|
| [briefing](extensions/briefing/README.md) | Pi-native non-blocking paced browser briefings with on-demand local hub daemon, SSE push-wakeup, rich offline SPA (Markdown, Mermaid, Vega-Lite, popup image/Mermaid visual markup editor with baked PNGs, context-rooted element/selection comments, interactive dynamic question trees, drafts), CLI, and stdio/Streamable HTTP MCP server. |
| [herdr-display-agent-sync](extensions/herdr-display-agent-sync/index.ts) | Syncs the pi session name (or cwd fallback) into herdr's sidebar `display_agent` label, refreshing on every agent event. |
| [demo-recording](extensions/demo-recording/README.md) | *(v0.1.0)* End-to-end PoC/demo video studio for web apps: onboarding & Autopilot, parallel discovery & recording, live presenter manual recording (macOS ScreenCaptureKit + capture-excluded floating HUD + live mic + Cut-Trim), anchored voice-over & TTS, annotations & PII redactions, branded MP4 + Interactive HTML renders, and automatic QA in a local control room. |
| [socratic-tutor](extensions/socratic-tutor/README.md) | Standalone web UI sidecar for Socratic tutoring: live Q&A dialog, SVG diagrams & sandboxed interactive examples, dynamic concept dependency mindmap (0–5 mastery rings), and branching train-of-thought tree with time-travel pivots. |

> **gdrive-publish moved out.** The gdrive-publish CLI, pi extension and skill
> now live in their own repo: [codingfragments/codingfragments-publish](https://github.com/codingfragments/codingfragments-publish)
> (npm: `gdrive-publish`, releases from v0.10.1 on). Versions up to and
> including 0.10.0 were released from this monorepo — the `gdrive-publish-v*`
> tags remain here as history.

## Skills in this repo

| Skill | Description |
|---|---|
| [briefing](skills/briefing/SKILL.md) | Opt-in authoring & harness guide for presenting complex research or decisions via `brief_user` or the bundled `briefing` CLI. |
| [grill-me](skills/grill-me/SKILL.md) | Adversarially stress-tests a plan, design doc, PR, or code by interrogating it with tough questions before it ships. |
| [prompt-timeline](skills/prompt-timeline/SKILL.md) | Generates a self-contained HTML prompt timeline and verbatim Markdown archive from local Pi sessions and git PRs — plus a zero-hosting PR comment mode (`pr_comment.py`) that posts and updates expanded decisions & follow-ups in place on every PR push. |
| [socratic-tutor](skills/socratic-tutor/SKILL.md) | Structured Socratic tutoring to mastery: diagnostic placement, 0–5 skill map, spaced review, and final assessment. |

> **Warning — `prompt-timeline` & potential secrets.** `prompt-timeline` reads
> verbatim user prompts and `ask_user_question` notes from local Pi session
> logs (`~/.pi/agent/sessions/`). Prompts can inadvertently include API keys,
> tokens, internal URLs, or private context that should never appear in a
> public PR comment or hosted HTML report.
>
> **Safeguards built in:**
> - **Private & dry-run by default:** full timelines write outside git
>   (`~/.config/prompt-timeline/<project>/`) for local preview first;
>   `pr_comment.py` defaults to `--dry-run` and never posts without `--post`.
> - **Automated secret scanner:** `build.py` and `pr_comment.py` scan all
>   prompts and Q&A notes for common API keys, GitHub PATs, Slack tokens,
>   Bearer tokens, private key blocks, and password/secret assignments — exiting
>   non-zero and refusing `--post` on any hit.
> - **Path redaction & host blocking:** `pr_comment.py` rewrites
>   `/Users/<name>/` and `/home/<name>/` to `~/` by default and supports
>   `--block-host <pattern>` to block internal hostnames.
> - **Review before sharing:** regex scanning is a safety net, not a guarantee
>   — always review the local preview or `--dry-run` output before publishing
>   or posting on a public repository.

## License

MIT — see [LICENSE](LICENSE).
