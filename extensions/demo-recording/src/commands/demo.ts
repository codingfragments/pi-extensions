/**
 * `/demo` command (S0): new · open · status · panel · doctor.
 *
 * `/demo new` is a minimal stub in S0 (project name, app name, URL); the guided
 * brief with the demo-brief skill arrives in S2.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { startLogin } from "../auth/login-flow.ts";
import {
  type LoginResult,
  forgetSession,
  hasState,
  probeSession,
  readMeta,
} from "../auth/session.ts";
import {
  formatAutopilotStatus,
  readAutopilotLease,
  startAutopilotLease,
  stopAutopilotLease,
} from "../autopilot/lease.ts";
import { listBrands, resolveBrand } from "../brand/brand.ts";
import {
  type Scope,
  applyChange,
  describeConfig,
  formatChange,
  formatEntries,
  layerFiles,
  parseValue,
  planChange,
} from "../config-edit.ts";
import { formatDoctor, runDoctor } from "../doctor.ts";
import { envNotice } from "../env-overrides.ts";
import { runFeedbackCommand } from "../feedback/cli.ts";
import { allowedMessage, deniedMessage } from "../grants.ts";
import { buildPresenterDeck } from "../presenter/model.ts";
import { type StorybookFormat, exportStorybook } from "../presenter/store.ts";
import { formatProfile, profileProject } from "../profile/report.ts";
import { ACTIVE_ENTRY, archiveProject, deleteProject } from "../projects/manage.ts";
import { settleGrantQuestion } from "../question-flow.ts";
import { buildInteractiveForRender } from "../render/interactive.ts";
import { listRenders } from "../render/store.ts";
import type { Runtime } from "../runtime.ts";
import { configFiles } from "../tools/config.ts";
import { startRender } from "../tools/render.ts";
import { listElevenLabsVoices, sortVoices } from "../tts/engines.ts";
import { briefVoice } from "../tts/factory.ts";
import { openInBrowser } from "../util/open.ts";
import { recordInput } from "../workdir/inputs.ts";
import { appDir, ensureProject, listProjects, openProject } from "../workdir/layout.ts";
import { formatLine } from "../workdir/stages.ts";

export { ACTIVE_ENTRY };
export const SUBCOMMANDS = [
  "new",
  "open",
  "archive",
  "onboard",
  "autopilot",
  "login",
  "logout",
  "session",
  "status",
  "discover",
  "voiceover",
  "render",
  "presenter",
  "voices",
  "brand",
  "config",
  "panel",
  "doctor",
  "profile",
  "feedback",
  "allow",
  "deny",
] as const;

const USAGE = [
  "/demo new [<project> <app-url> [app name…]]   create a demo project",
  "/demo open [<project>]                          set the active project",
  "/demo archive [<project>] [--delete] [--no-drafts]  zip a project into <root>/archive; --delete then removes it (name required)",
  "/demo onboard [max-min] [--sources-only]        5-min recon pass + opinionated onboarding grill (works standalone or before Autopilot)",
  "/demo autopilot start [min] [max-tts-chars] | status | stop  grant, inspect, or stop a time-bounded Autopilot first-cut run",
  "/demo login                                     log in by hand in a browser window; the session is saved for the app and reused (S7)",
  "/demo logout                                    forget the saved login of the app",
  "/demo session [check]                           the state of the saved login (check: look again now)",
  "/demo status                                    phase, approvals, panel",
  "/demo discover [notes…]                         explore the app and draft a storyboard",
  "/demo voiceover [notes…]                        analyze the latest take and write the voice-over",
  "/demo render                                    check the voice, synthesize, and render the edit (a draft)",
  "/demo render final|draft [brand …]              render a final (needs accepted annotations) or a draft — Render tab",
  "/demo render interactive [vN] [bundle|standalone|both]  build interactive HTML walkthrough for an existing final render",
  "/demo presenter export [html|md|both] [vN]      export manual storybook (self-contained HTML and/or Markdown zip)",
  "/demo voices                                    list your ElevenLabs voices and pick one",
  "/demo brand [list | use <name> [--project] | new [zip/folder] | rerender [name]]  brand packages",
  "/demo config [show [prefix] | set <key> <value> [--project] | unset <key> [--project]]",
  "/demo panel                                     start the side panel, open it in your browser",
  "/demo doctor                                    check prerequisites",
  "/demo profile [<project>]                       wall-time breakdown across pipeline stages (R4-9)",
  "/demo feedback [list|show|add|set|export …]     collect, triage, and export contextual feedback",
  "/demo allow [id | all]                          let the Director spend what it asked for (voice, a take)",
  "/demo deny [id | all]                           refuse what the Director asked to spend",
].join("\n");

function report(
  ctx: ExtensionCommandContext,
  text: string,
  level: "info" | "warning" | "error" = "info",
) {
  ctx.ui.notify(text, level);
}

async function cmdNew(pi: ExtensionAPI, rt: Runtime, rest: string[], ctx: ExtensionCommandContext) {
  let [project, appUrl, ...nameParts] = rest;
  let appName = nameParts.join(" ");
  if (!project || !appUrl) {
    if (!ctx.hasUI) return report(ctx, `usage: ${USAGE.split("\n")[0]}`, "warning");
    project = project || (await ctx.ui.input("Demo project name:", "acme-churn-poc"))?.trim();
    if (!project) return;
    appUrl = appUrl || (await ctx.ui.input("App URL:", "https://staging.example.com"))?.trim();
    if (!appUrl) return;
  }
  if (!appName) {
    const host = new URL(appUrl).hostname;
    appName = ctx.hasUI
      ? (await ctx.ui.input("App name (shared across demos of this app):", host))?.trim() || host
      : host;
  }
  const cfg = rt.getConfig();
  const handle = ensureProject(cfg.root, { project, appName, appUrl });
  rt.setActiveProject(handle.slug);
  pi.appendEntry(ACTIVE_ENTRY, { project: handle.slug });
  rt.bus.publish(
    handle.created ? "project.created" : "project.opened",
    {
      dir: handle.dir,
      app: handle.app.slug,
      url: handle.app.baseUrl,
      message: `project ${handle.slug} ${handle.created ? "created" : "opened"} · ${handle.app.name ?? handle.app.slug}`,
    },
    handle.slug,
  );
  const panel = await rt.ensurePanel();
  report(
    ctx,
    `${handle.created ? "Created" : "Opened existing"} demo project "${handle.slug}"\n` +
      `folder: ${handle.dir}\nbrief:  ${handle.dir}/brief.md\npanel:  ${panel.url}${noticeFor(rt)}`,
  );
  if (ctx.hasUI && handle.created) {
    // Hand over to the director: draft the brief with the user (demo-brief skill).
    pi.sendUserMessage(
      `/skill:demo-brief Demo project "${handle.slug}" was just created for ${handle.app.name} (${handle.app.baseUrl}). Draft the brief with me: ask for what's missing, then save it with demo_rec_project write_brief.`,
      { expandPromptTemplates: true },
    );
  }
}

function cmdDiscover(pi: ExtensionAPI, rt: Runtime, rest: string[], ctx: ExtensionCommandContext) {
  const p = rt.requireProject();
  const notes = rest.join(" ").trim();
  recordInput(p.dir, {
    stage: "discovery",
    source: "command",
    kind: "direction",
    text: notes ? `/demo discover: ${notes}` : "",
  });
  pi.sendUserMessage(
    `/skill:demo-recording Discover ${p.app.name} (${p.app.baseUrl}) for demo project "${p.slug}" and propose a storyboard ` +
      `based on brief.md.${notes ? ` Extra notes from me: ${notes}` : ""}`,
    { expandPromptTemplates: true },
  );
  report(
    ctx,
    `discovery started for "${p.slug}" — follow along in the panel${rt.panelUrl ? `: ${rt.panelUrl}` : " (/demo panel)"}`,
  );
}

async function cmdOpen(
  pi: ExtensionAPI,
  rt: Runtime,
  rest: string[],
  ctx: ExtensionCommandContext,
) {
  const root = rt.getConfig().root;
  let project = rest[0];
  if (!project) {
    const projects = listProjects(root);
    if (!projects.length)
      return report(ctx, `no demo projects under ${root} — run /demo new`, "warning");
    if (!ctx.hasUI) return report(ctx, `projects: ${projects.join(", ")}`);
    project = await ctx.ui.select("Open demo project:", projects);
    if (!project) return;
  }
  const handle = openProject(root, project);
  rt.setActiveProject(handle.slug);
  pi.appendEntry(ACTIVE_ENTRY, { project: handle.slug });
  rt.primeContext();
  const panel = await rt.ensurePanel();
  report(
    ctx,
    `active project: ${handle.slug} (phase: ${handle.state.phase})\npanel: ${panel.url}${noticeFor(rt)}`,
  );
}

/** The environment-override notice for the end of a report, with a leading blank line (F12). */
function noticeFor(rt: Runtime): string {
  const n = envNotice(rt.envOverrides());
  return n ? `\n\n${n}` : "";
}

function kick(pi: ExtensionAPI, text: string) {
  pi.sendUserMessage(text, { expandPromptTemplates: true });
}

function cmdVoiceover(pi: ExtensionAPI, rt: Runtime, rest: string[], ctx: ExtensionCommandContext) {
  const p = rt.requireProject();
  const notes = rest.join(" ").trim();
  recordInput(p.dir, {
    stage: "vo",
    source: "command",
    kind: "direction",
    text: notes ? `/demo voiceover: ${notes}` : "",
  });
  kick(
    pi,
    `/skill:demo-voiceover Analyze the latest complete take of "${p.slug}" (demo_rec_take analyze), suggest it for approval (you cannot approve it), and write the voice-over ` +
      `(template, then write) for my review in the panel's Voice tab.${notes ? ` Notes from me: ${notes}` : ""}`,
  );
  report(
    ctx,
    `voice-over started for "${p.slug}" — review it in the panel's Voice tab${rt.panelUrl ? `: ${rt.panelUrl}` : ""}`,
  );
}

async function cmdRender(
  pi: ExtensionAPI,
  rt: Runtime,
  rest: string[],
  ctx: ExtensionCommandContext,
) {
  const p = rt.requireProject();
  const kind = rest[0];
  if (kind === "interactive") {
    const cfg = rt.getConfig();
    let version: number | undefined;
    let mode: "bundle" | "standalone" | "both" = "both";
    for (const tok of rest.slice(1)) {
      const vm = /^v?(\d+)$/.exec(tok);
      if (vm) version = Number(vm[1]);
      else if (tok === "bundle" || tok === "standalone" || tok === "both") mode = tok;
      else
        return report(
          ctx,
          `unknown option "${tok}" — usage: /demo render interactive [vN] [bundle|standalone|both]`,
          "warning",
        );
    }
    const targetV =
      version ??
      listRenders(p.dir).find(
        (r) => r.kind === "final" && r.status === "done" && !r.deleted && !r.pruned,
      )?.version;
    if (targetV === undefined) {
      return report(ctx, "no completed final render yet — run /demo render final first", "warning");
    }
    const job = `interactive-v${targetV}-${crypto.randomUUID().slice(0, 8)}`;
    let built: Awaited<ReturnType<typeof buildInteractiveForRender>>;
    try {
      built = await buildInteractiveForRender({
        projectDir: p.dir,
        appDir: appDir(cfg.root, p.app.slug),
        config: cfg,
        version: targetV,
        mode,
        onProgress: (prog) => {
          rt.bus.publish(
            "interactive.progress",
            {
              job,
              version: targetV,
              mode,
              done: prog.done,
              total: prog.total,
              label: prog.label,
              message: `render v${targetV} interactive (${prog.done}/${prog.total}): ${prog.label}`,
            },
            p.slug,
          );
        },
      });
    } catch (err) {
      rt.bus.publish(
        "interactive.failed",
        {
          job,
          version: targetV,
          mode,
          by: "cli",
          status: "failed",
          message: `render v${targetV}: interactive failed — ${(err as Error).message}`,
        },
        p.slug,
      );
      throw err;
    }
    rt.bus.publish(
      "render.interactive",
      {
        job,
        version: targetV,
        mode,
        by: "cli",
        variants: built.map((b) => b.variantKey),
        message: `render v${targetV}: built interactive (${mode}) for ${built.map((b) => b.variantKey).join(", ")}`,
      },
      p.slug,
    );
    const summary = built
      .map(
        (b) =>
          `${b.variantKey}: ${[
            b.absolutePaths.interactive ? `bundle=${b.absolutePaths.interactive}` : null,
            b.absolutePaths.interactiveStandalone
              ? `standalone=${b.absolutePaths.interactiveStandalone}`
              : null,
          ]
            .filter(Boolean)
            .join(", ")}`,
      )
      .join("\n");
    return report(
      ctx,
      `interactive walkthrough (${mode}) built for render v${targetV}:\n${summary}`,
    );
  }
  if (kind === "final" || kind === "draft") {
    // The Render stage (S5 part 9): a background engine job, no agent turn (like the panel).
    const brands = rest.slice(1).filter(Boolean);
    try {
      const job = startRender(rt, { kind, ...(brands.length ? { brands } : {}), by: "panel" });
      return report(
        ctx,
        `${kind} render started for "${p.slug}" (${job.id}) — watch it in the Render tab`,
      );
    } catch (err) {
      return report(ctx, `can't render a ${kind}: ${(err as Error).message}`, "warning");
    }
  }
  kick(
    pi,
    `/skill:demo-voiceover The voice-over of "${p.slug}" is approved. Run demo_rec_tts check and tell me which engine and voice will be used; if it's the voice I expect, synthesize (demo_rec_tts start) and then render the edit (demo_rec_edit start). Report output paths and sync stats.`,
  );
  report(ctx, `render started for "${p.slug}"`);
}

async function cmdVoices(rt: Runtime, ctx: ExtensionCommandContext) {
  const all = sortVoices(
    await listElevenLabsVoices({
      ...(process.env.ELEVENLABS_API_KEY?.trim()
        ? { apiKey: process.env.ELEVENLABS_API_KEY.trim() }
        : {}),
    }),
  );
  const labels = all.map((v) => `${v.name}  (${v.category ?? "?"} · ${v.voice_id})`);
  if (!ctx.hasUI) return report(ctx, labels.join("\n"));
  const pick = await ctx.ui.select(
    `ElevenLabs voices (${all.length}) — pick the narration voice:`,
    labels,
  );
  if (!pick) return;
  const voice = all[labels.indexOf(pick)];
  if (!voice) return;
  const project = rt.activeProject();
  const scopes = [
    ...(project ? [`project "${project.slug}" only`] : []),
    "global default (all projects)",
  ];
  const where = await ctx.ui.select(`Use "${voice.name}" for…`, scopes);
  if (!where) return;
  const scope: Scope = where.startsWith("project") ? "project" : "global";
  const change = planChange(configFiles(rt), scope, "voiceName", voice.name, {
    env: process.env,
    home: os.homedir(),
  });
  if (!(await ctx.ui.confirm("Write config?", formatChange(change)))) return;
  applyChange(change);
  rt.getConfig(true);
  const brief = project ? briefVoiceOf(project.dir) : undefined;
  report(
    ctx,
    `voiceName = "${voice.name}" (${scope})${brief ? `\n⚠ the brief's Voice field ("${brief}") still wins for this project — edit brief.md or clear it` : ""}` +
      `${change.shadowedBy ? `\n⚠ overridden by ${change.shadowedBy}` : ""}`,
  );
}

function briefVoiceOf(projectDir: string): string | undefined {
  const f = path.join(projectDir, "brief.md");
  return fs.existsSync(f) ? briefVoice(fs.readFileSync(f, "utf8")) : undefined;
}

async function cmdConfig(rt: Runtime, rest: string[], ctx: ExtensionCommandContext) {
  const [op, key, ...more] = rest;
  const files = configFiles(rt);
  if (!op || op === "show") {
    return report(
      ctx,
      formatEntries(describeConfig(files, process.env, os.homedir(), key ?? ""), files),
    );
  }
  if (op !== "set" && op !== "unset")
    return report(
      ctx,
      "usage: /demo config [show [prefix] | set <key> <value> [--project] | unset <key> [--project]]",
      "warning",
    );
  if (!key) return report(ctx, `/demo config ${op} needs a key`, "warning");
  const projectScope = more.includes("--project");
  const valueText = more.filter((m) => m !== "--project").join(" ");
  if (op === "set" && !valueText) return report(ctx, "/demo config set needs a value", "warning");
  const change = planChange(
    files,
    projectScope ? "project" : "global",
    key,
    op === "set" ? parseValue(valueText) : undefined,
    {
      env: process.env,
      home: os.homedir(),
      unset: op === "unset",
    },
  );
  if (ctx.hasUI && !(await ctx.ui.confirm("Write config?", formatChange(change))))
    return report(ctx, "not written");
  if (!ctx.hasUI)
    return report(
      ctx,
      `${formatChange(change)}\n(no UI to confirm — use the demo_rec_config tool)`,
    );
  applyChange(change);
  rt.getConfig(true);
  report(
    ctx,
    `written: ${change.key} (${change.scope})${change.shadowedBy ? `\n⚠ overridden by ${change.shadowedBy}` : ""}`,
  );
}

async function cmdBrand(
  pi: ExtensionAPI,
  rt: Runtime,
  rest: string[],
  ctx: ExtensionCommandContext,
) {
  const [op, name, ...more] = rest;
  const cfg = rt.getConfig();
  if (!op || op === "list") {
    const lines = listBrands(cfg.root).map(
      (b) =>
        `${b.name === cfg.brand ? "▶" : " "} ${b.name}${b.builtin ? " (built-in)" : ""}${b.error ? `  ✖ ${b.error}` : ""}`,
    );
    return report(
      ctx,
      `${lines.join("\n")}\n\ndefault: ${cfg.brand} · /demo brand new [zip|folder] to create one`,
    );
  }
  if (op === "new") {
    kick(
      pi,
      `/skill:demo-brand Create a new brand package for my demos${name ? ` from ${[name, ...more].join(" ")}` : ""}. Explain what you need, inspect the material, propose the mapping and colors, create it, and show me the preview.`,
    );
    return report(ctx, "brand creation started");
  }
  if (op === "rerender") {
    const p = rt.requireProject();
    kick(
      pi,
      `Re-render the latest edit of "${p.slug}" with brand "${name ?? cfg.brand}" (demo_rec_edit action rerender — no new voice, no LLM changes) and tell me the output path.`,
    );
    return report(ctx, `re-render with brand ${name ?? cfg.brand} requested`);
  }
  if (op === "use") {
    if (!name) return report(ctx, "/demo brand use <name> [--project]", "warning");
    resolveBrand(cfg.root, name);
    const change = planChange(
      configFiles(rt),
      more.includes("--project") ? "project" : "global",
      "brand",
      name,
      { env: process.env, home: os.homedir() },
    );
    if (ctx.hasUI && !(await ctx.ui.confirm("Set default brand?", formatChange(change))))
      return report(ctx, "not written");
    if (!ctx.hasUI)
      return report(
        ctx,
        `${formatChange(change)}\n(no UI to confirm — use the demo_rec_brand tool)`,
      );
    applyChange(change);
    rt.getConfig(true);
    return report(
      ctx,
      `default brand: ${name} (${change.scope}) — re-render with /demo brand rerender`,
    );
  }
  return report(
    ctx,
    "usage: /demo brand [list | use <name> [--project] | new [zip/folder] | rerender [name]]",
    "warning",
  );
}

/**
 * `/demo allow` and `/demo deny` (P1a): the user answers what the Director asked to spend. Typed
 * by the user, so the agent cannot do it for itself.
 */
export function cmdAnswer(
  rt: Runtime,
  verb: "allow" | "deny",
  rest: string[],
  ctx: ExtensionCommandContext,
) {
  const p = rt.requireProject();
  const open = rt.grants.pending(p.slug);
  if (!open.length) return report(ctx, "nothing is waiting for your answer");
  const what = rest[0];
  const list = open.map((r) => `  ${r.id}  ${r.summary}`).join("\n");
  const chosen = what === "all" ? open : open.filter((r) => r.id === what);
  if (!what && open.length > 1)
    return report(
      ctx,
      `${open.length} requests are waiting — say which: /demo ${verb} <id> or /demo ${verb} all\n${list}`,
      "warning",
    );
  const targets = what ? chosen : open;
  if (!targets.length)
    return report(ctx, `no open request "${what}". Waiting:\n${list}`, "warning");
  for (const r of targets) {
    if (verb === "allow") {
      rt.grants.allow(r.id, "chat");
      settleGrantQuestion(rt, { request: r.id }, "allow", "chat");
      rt.bus.publish(
        "confirm.granted",
        { kind: r.kind, target: r.target, by: "chat", message: `allowed: ${r.kind} ${r.target}` },
        p.slug,
      );
    } else {
      rt.grants.deny(r.id);
      settleGrantQuestion(rt, { request: r.id }, "deny", "chat");
      rt.bus.publish(
        "confirm.denied",
        {
          kind: r.kind,
          target: r.target,
          by: "chat",
          message: `not allowed: ${r.kind} ${r.target}`,
        },
        p.slug,
      );
    }
  }
  report(
    ctx,
    `${verb === "allow" ? "allowed" : "not allowed"}: ${targets.map((r) => r.summary).join("; ")}`,
  );
  const said = targets.map((r) => r.summary).join("; ");
  if (verb === "allow") rt.notifyAgent(allowedMessage(said));
  else rt.tellAgent(deniedMessage(said));
}

/**
 * `/demo archive [project] [--delete] [--no-drafts]`: the Projects page's Archive and Delete from the chat. The zip goes to `<root>/archive/`, is read back and compared;
 * with `--delete` the project's folder is removed only after that, and the project must be named (the active one is never deleted by default).
 */
export async function cmdArchive(rt: Runtime, rest: string[], ctx: ExtensionCommandContext) {
  const flags = rest.filter((x) => x.startsWith("--"));
  const unknown = flags.filter((x) => !["--delete", "--no-drafts"].includes(x));
  if (unknown.length)
    return report(
      ctx,
      `unknown option ${unknown.join(", ")}. usage: ${USAGE.split("\n").find((l) => l.startsWith("/demo archive"))}`,
      "warning",
    );
  const named = rest.find((x) => !x.startsWith("--"));
  const del = flags.includes("--delete");
  if (del && !named)
    return report(
      ctx,
      "--delete needs the project's name: /demo archive <project> --delete",
      "warning",
    );
  const slug = named ?? rt.activeProjectSlug;
  if (!slug) return report(ctx, "no project: /demo archive <project>", "warning");
  const root = rt.getConfig().root;
  const busy = rt.activeProjectSlug === slug ? rt.jobs.running() : undefined;
  return rt.presenter.withLock(async () => {
    const busy = rt.activeProjectSlug === slug ? rt.jobs.running() : undefined;
    if (busy)
      return report(
        ctx,
        `a ${busy.kind} job of "${slug}" is running (${busy.id}): wait for it or cancel it first`,
        "warning",
      );
    if (rt.presenter.active()?.deck.project === slug)
      return report(
        ctx,
        `a live presenter session of "${slug}" is active: stop it before archiving or deleting`,
        "warning",
      );
    const opts = { withoutDrafts: flags.includes("--no-drafts") };
    const wasActive = rt.activeProjectSlug === slug;
    const r = del
      ? await deleteProject(root, slug, slug, opts)
      : await archiveProject(root, slug, opts);
    if (del && wasActive) rt.clearActiveProject();
    rt.bus.publish(
      del ? "project.deleted" : "project.archived",
      {
        project: slug,
        file: r.file,
        bytes: r.bytes,
        message: `${del ? "deleted" : "archived"} ${slug}: ${r.file}`,
      },
      del ? undefined : slug,
    );
    const left = [
      r.left.caches ? `${r.left.caches} cache item(s)` : "",
      r.left.auth ? "the saved login of the app" : "",
      r.left.drafts ? `${r.left.drafts} draft render folder(s)` : "",
    ].filter(Boolean);
    report(
      ctx,
      `${del ? "deleted" : "archived"} ${slug}: ${r.files} files, ${(r.bytes / 1024 / 1024).toFixed(1)} MB, read back and verified\n${r.file}${left.length ? `\nleft out: ${left.join(", ")}` : ""}${del ? `\nthe project folder is gone${wasActive ? "; there is no active project now (/demo open)" : ""}` : ""}`,
    );
  });
}

/**
 * `/demo login`: a browser window opens on the app, you log in by hand (a password, OAuth, an e-mail link, a one-time code) and say so; the engine saves the session for
 * the app and checks it in a fresh browser (S7, D147). The same engine as the Project page's Login card.
 */
export async function cmdLogin(rt: Runtime, ctx: ExtensionCommandContext) {
  const p = rt.requireProject();
  if (!ctx.hasUI)
    return report(
      ctx,
      "/demo login needs a screen: open the Project page in the panel instead",
      "warning",
    );
  if (rt.login) return report(ctx, "a login window is already open", "warning");
  const h = startLogin(rt, p, rt.loginSeam);
  h.done.catch(() => undefined);
  await Promise.race([h.opened, h.done]);
  let sure = await ctx.ui.confirm(
    `Log in to ${p.app.name}`,
    `A browser window is open on ${p.app.baseUrl}. Log in by hand there (password, OAuth, e-mail link, one-time code), then press Yes. No cancels.`,
  );
  let r: LoginResult | undefined;
  while (!r) {
    if (!sure) {
      h.cancel();
      r = await h.done;
      break;
    }
    const notYet = h.nextNotYet();
    h.confirm();
    const out = await Promise.race([h.done, notYet]);
    if ("why" in out)
      // the window is still open: say why and ask again
      sure = await ctx.ui.confirm(
        `Not logged in yet: ${p.app.name}`,
        `${out.why}.\n\nThe window is still open. Press Yes when you are logged in, No to cancel.`,
      );
    else r = out;
  }
  if (r.saved)
    report(
      ctx,
      `saved the login for ${p.app.name} (owner-only, never in a zip). A fresh browser with it is logged in: ${r.probe.reason}.`,
    );
  else report(ctx, `the login was not saved: ${r.problem ?? "unknown reason"}`, "warning");
}

export function cmdLogout(rt: Runtime, ctx: ExtensionCommandContext) {
  const p = rt.requireProject();
  const had = forgetSession(rt.getConfig().root, p.app.slug);
  if (had)
    rt.bus.publish(
      "auth.forgotten",
      { app: p.app.slug, message: `login forgotten for ${p.app.name}` },
      p.slug,
    );
  report(
    ctx,
    had ? `forgot the saved login for ${p.app.name}` : `there was no saved login for ${p.app.name}`,
  );
}

export async function cmdSession(rt: Runtime, rest: string[], ctx: ExtensionCommandContext) {
  const p = rt.requireProject();
  const root = rt.getConfig().root;
  if (rest[0] === "check" && hasState(root, p.app.slug)) await probeSession({ root, app: p.app });
  const m = readMeta(root, p.app.slug);
  const rule = p.app.login
    ? `\nthe app's own check: ${[p.app.login.url ? `opens ${p.app.login.url}` : "", p.app.login.expectText ? `text “${p.app.login.expectText}”` : "", p.app.login.expectSelector ? `selector ${p.app.login.expectSelector}` : ""].filter(Boolean).join(", ")}`
    : "";
  report(
    ctx,
    m.state === "none"
      ? `no saved login for ${p.app.name}: /demo login (an app that needs none can ignore this)`
      : `${p.app.name}: login ${m.state}${m.reason ? ` (${m.reason})` : ""}\nsaved ${m.savedAt ?? "?"}, checked ${m.checkedAt ?? "never"}${rule}`,
    m.state === "expired" ? "warning" : "info",
  );
}

function cmdStatus(rt: Runtime, ctx: ExtensionCommandContext) {
  const cfg = rt.getConfig();
  const p = rt.activeProject();
  const lines = [`root:    ${cfg.root}`, `config:  ${cfg.sources.join(" → ")}`];
  if (p) {
    lines.push(
      `project: ${p.slug} (app: ${p.app.name}, ${p.app.baseUrl})`,
      `phase:   ${p.state.phase}`,
      `working line: ${formatLine(p.state.line)}`,
    );
  } else {
    lines.push("project: none active — /demo new or /demo open");
  }
  lines.push(`panel:   ${rt.panelUrl ?? "not started — /demo panel"}`);
  const notice = envNotice(rt.envOverrides());
  if (notice) lines.push("", notice);
  report(ctx, lines.join("\n"));
}

export function registerDemoCommand(pi: ExtensionAPI, rt: Runtime): void {
  pi.registerCommand("demo", {
    description: "Demo recorder: new | open | status | panel | doctor",
    getArgumentCompletions: (prefix) => {
      const parts = prefix.split(/\s+/);
      if (parts.length <= 1) {
        const items = SUBCOMMANDS.filter((s) => s.startsWith(parts[0] ?? "")).map((s) => ({
          value: s,
          label: s,
        }));
        return items.length ? items : null;
      }
      if ((parts[0] === "open" || parts[0] === "archive") && parts.length === 2) {
        try {
          const items = listProjects(rt.getConfig().root)
            .filter((p) => p.startsWith(parts[1] ?? ""))
            .map((p) => ({ value: `${parts[0]} ${p}`, label: p }));
          return items.length ? items : null;
        } catch {
          return null;
        }
      }
      return null;
    },
    handler: async (args, ctx) => {
      rt.bindModels((ctx as { modelRegistry?: unknown }).modelRegistry);
      rt.bindSessionModel((ctx as { model?: unknown }).model);
      const [sub, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      try {
        switch (sub) {
          case "new":
            return await cmdNew(pi, rt, rest, ctx);
          case "open":
            return await cmdOpen(pi, rt, rest, ctx);
          case "archive":
            return await cmdArchive(rt, rest, ctx);
          case "login":
            return await cmdLogin(rt, ctx);
          case "logout":
            return cmdLogout(rt, ctx);
          case "session":
            return await cmdSession(rt, rest, ctx);
          case "status":
            return cmdStatus(rt, ctx);
          case "discover":
            await rt.ensurePanel();
            return cmdDiscover(pi, rt, rest, ctx);
          case "voiceover":
            await rt.ensurePanel();
            return cmdVoiceover(pi, rt, rest, ctx);
          case "render":
            return await cmdRender(pi, rt, rest, ctx);
          case "voices":
            return await cmdVoices(rt, ctx);
          case "config":
            return await cmdConfig(rt, rest, ctx);
          case "brand":
            return await cmdBrand(pi, rt, rest, ctx);
          case "panel": {
            const panel = await rt.ensurePanel();
            const opened = openInBrowser(panel.url);
            return report(
              ctx,
              `demo panel: ${panel.url}${opened ? "\n(opened in your browser)" : ""}`,
            );
          }
          case "allow":
          case "deny":
            return cmdAnswer(rt, sub, rest, ctx);
          case "presenter": {
            const p = rt.activeProject();
            if (!p) return report(ctx, "no active project — run /demo open <project>", "warning");
            const action = (rest[0] ?? "export").toLowerCase();
            if (action !== "export") {
              return report(ctx, "usage: /demo presenter export [html|md|both] [vN]", "warning");
            }
            if (rest.length > 3) {
              return report(
                ctx,
                "too many arguments — usage: /demo presenter export [html|md|both] [vN]",
                "warning",
              );
            }
            const arg1 = rest[1]?.toLowerCase();
            const arg2 = rest[2];
            let formats: StorybookFormat[] = ["html", "md"];
            let verRaw: string | undefined;
            if (!arg1) {
              formats = ["html", "md"];
            } else if (arg1 === "html") {
              formats = ["html"];
              verRaw = arg2;
            } else if (arg1 === "md" || arg1 === "markdown") {
              formats = ["md"];
              verRaw = arg2;
            } else if (arg1 === "both") {
              formats = ["html", "md"];
              verRaw = arg2;
            } else if (/^v?[1-9]\d*$/i.test(arg1)) {
              if (arg2 !== undefined) {
                return report(
                  ctx,
                  `unexpected argument "${arg2}" after version "${arg1}" — usage: /demo presenter export [html|md|both] [vN]`,
                  "warning",
                );
              }
              verRaw = arg1;
            } else {
              return report(
                ctx,
                `unknown format "${arg1}" — use html, md, or both (or a version like v2)`,
                "warning",
              );
            }
            let sbV: number | undefined;
            if (verRaw !== undefined) {
              const m = /^v?([1-9]\d*)$/i.exec(verRaw);
              const parsed = m ? Number(m[1]) : Number.NaN;
              if (!Number.isSafeInteger(parsed) || parsed < 1) {
                return report(
                  ctx,
                  `invalid storyboard version "${verRaw}" — expected positive integer like v1`,
                  "warning",
                );
              }
              sbV = parsed;
            }
            const cfg = rt.getConfig();
            const aDir = appDir(cfg.root, p.app.slug);
            const deck = buildPresenterDeck(p.dir, {
              appDir: aDir,
              storyboardVersion: sbV,
              projectSlug: p.slug,
            });
            let accentColor: string | undefined;
            try {
              accentColor = resolveBrand(cfg.root, cfg.brand).brand.colors.accent;
            } catch {
              // fallback accent
            }
            const meta = await exportStorybook(p.dir, deck, {
              formats,
              appDir: aDir,
              accentColor,
            });
            rt.bus.publish(
              "presenter.exported",
              {
                id: meta.id,
                formats: meta.formats,
                storyboardVersion: meta.storyboardVersion,
                piiCount: meta.piiWarnings.length,
                by: "cli",
                message: `exported manual storybook ${meta.id} (${meta.formats.join(" + ")})`,
              },
              p.slug,
            );
            const lines = [
              `Exported manual storybook ${meta.id} (storyboard v${meta.storyboardVersion}):`,
              ...(meta.files.html
                ? [
                    `- HTML: ${path.join(p.dir, "presenter", "exports", meta.id, meta.files.html.name)}`,
                  ]
                : []),
              ...(meta.files.mdZip
                ? [
                    `- Markdown zip: ${path.join(p.dir, "presenter", "exports", meta.id, meta.files.mdZip.name)}`,
                  ]
                : []),
              ...(meta.piiWarnings.length
                ? [
                    `- ⚠ Privacy check: ${meta.piiWarnings.length} item(s) look like emails/tokens/IDs`,
                  ]
                : []),
            ];
            return report(ctx, lines.join("\n"), "info");
          }
          case "profile": {
            const cfg = rt.getConfig();
            const slug = rest[0] ?? rt.activeProject()?.slug;
            if (!slug)
              return report(
                ctx,
                "no active project — /demo open <project> or /demo profile <project>",
                "warning",
              );
            const p = openProject(cfg.root, slug);
            const prof = profileProject(p.dir, appDir(cfg.root, p.app.slug));
            return report(ctx, formatProfile(prof), "info");
          }
          case "feedback": {
            const active = rt.activeProject();
            const res = runFeedbackCommand(
              rt.getConfig().root,
              rest,
              active ? { slug: active.slug, appName: active.app.name } : null,
            );
            if (res.changed) {
              rt.bus.publish(
                "feedback.changed",
                {
                  id: res.changed.id,
                  action: res.changed.action,
                  ...(res.changed.status ? { status: res.changed.status } : {}),
                  message: `feedback #${res.changed.id} ${res.changed.action === "create" ? "captured" : `updated (${res.changed.status ?? "edited"})`}`,
                },
                res.changed.project ?? undefined,
              );
            }
            return report(ctx, res.text, res.level ?? "info");
          }
          case "onboard": {
            const p = rt.requireProject();
            const cfg = rt.getConfig();
            let sourcesOnly = false;
            let maxMin = cfg.onboarding.reconMaxMin;
            let sawMin = false;
            const noteParts: string[] = [];
            for (const tok of rest) {
              if (tok === "--sources-only") {
                sourcesOnly = true;
              } else if (tok.startsWith("--")) {
                throw new Error(
                  `unknown flag "${tok}" (usage: /demo onboard [1..15] [--sources-only] [notes…])`,
                );
              } else if (!sawMin && noteParts.length === 0 && /^-?\d+(?:\.\d+)?$/.test(tok)) {
                const n = Number(tok);
                if (!Number.isInteger(n) || n < 1 || n > 15) {
                  throw new Error(
                    `onboarding recon cap must be a whole number 1..15 minutes (got "${tok}")`,
                  );
                }
                maxMin = n;
                sawMin = true;
              } else {
                noteParts.push(tok);
              }
            }
            const note = noteParts.join(" ").trim();
            pi.sendUserMessage(
              [
                `Run detailed onboarding for active project "${p.slug}" (${p.app.name} at ${p.app.baseUrl}) using the demo-onboard skill.`,
                `Start with demo_rec_onboard(action="recon", maxMin=${maxMin}${sourcesOnly ? ", sourcesOnly=true" : ""}) — strict ${maxMin}-minute cap.`,
                cfg.onboarding.webSearch
                  ? "Public web search is enabled (zero secrets/private URLs)."
                  : "Public web search is DISABLED in config (onboarding.webSearch=false) — do NOT run web_search.",
                "Then grill me with concrete opinions via ask_user_question on focus areas, audience, stance, tone/voice, length, brand, output format, and whether to proceed in standard mode or Autopilot.",
                ...(note ? [`User notes: ${note}`] : []),
              ].join(" "),
              { deliverAs: "followUp" },
            );
            return report(
              ctx,
              `Detailed onboarding started for "${p.slug}" (hard recon cap: ${maxMin} min${sourcesOnly ? ", sources-only" : ""}).`,
              "info",
            );
          }
          case "autopilot": {
            const p = rt.requireProject();
            const cfg = rt.getConfig();
            const act = (rest[0] ?? "status").toLowerCase();
            if (act === "status") {
              if (rest.length > 1) {
                throw new Error("usage: /demo autopilot status (takes no extra arguments)");
              }
              return report(ctx, formatAutopilotStatus(readAutopilotLease(p.dir)), "info");
            }
            if (act === "stop") {
              if (rest.length > 1) {
                throw new Error("usage: /demo autopilot stop (takes no extra arguments)");
              }
              const stopped = stopAutopilotLease(p.dir, {
                status: "stopped",
                reason: "stopped by user via /demo autopilot stop",
              });
              if (!stopped) return report(ctx, "No Autopilot lease to stop.", "info");
              rt.abortAutopilot(stopped.id);
              rt.bus.publish(
                "autopilot.stopped",
                {
                  lease: stopped.id,
                  status: stopped.status,
                  by: "cli",
                  message: `autopilot stopped (${stopped.id})`,
                },
                p.slug,
              );
              return report(ctx, formatAutopilotStatus(stopped), "info");
            }
            if (act === "start") {
              if (rest.length > 3) {
                throw new Error("usage: /demo autopilot start [wall-min] [max-tts-chars]");
              }
              const parseStrictInt = (raw: string, name: string) => {
                if (!/^\d+$/.test(raw))
                  throw new Error(`${name} must be a whole number (got "${raw}")`);
                return Number(raw);
              };
              const wallMin =
                rest[1] !== undefined
                  ? parseStrictInt(rest[1], "wall-min")
                  : cfg.autopilot.defaultWallMin;
              const maxTtsChars =
                rest[2] !== undefined
                  ? parseStrictInt(rest[2], "max-tts-chars")
                  : cfg.autopilot.maxTtsChars;
              // Validate ranges BEFORE touching any active lease!
              if (wallMin < 5 || wallMin > 120) {
                throw new Error(`wall-min must be between 5 and 120 minutes (got ${wallMin})`);
              }
              if (maxTtsChars < 0 || maxTtsChars > 200_000) {
                throw new Error(`max-tts-chars must be between 0 and 200000 (got ${maxTtsChars})`);
              }
              // Only after validation passes, create the replacement lease and abort the superseded one.
              const prev = readAutopilotLease(p.dir);
              const lease = startAutopilotLease(p.dir, p.slug, {
                grantedBy: "cli",
                maxWallMin: wallMin,
                maxTtsChars,
                maxAutoHeals: cfg.autopilot.maxAutoHeals,
                maxQaFixPasses: cfg.autopilot.maxQaFixPasses,
              });
              if (prev?.status === "active" && prev.id !== lease.id) rt.abortAutopilot(prev.id);
              rt.bus.publish(
                "autopilot.started",
                {
                  lease: lease.id,
                  maxWallMin: lease.maxWallMin,
                  maxTtsChars: lease.maxTtsChars,
                  maxAutoHeals: lease.maxAutoHeals,
                  maxQaFixPasses: lease.maxQaFixPasses,
                  by: "cli",
                  message: `autopilot granted (${lease.maxWallMin} min cap, max ${lease.maxTtsChars} TTS chars)`,
                },
                p.slug,
              );
              pi.sendUserMessage(
                `[demo-autopilot] The user GRANTED Autopilot lease ${lease.id} for "${p.slug}" (${lease.maxWallMin} min cap, max ${lease.maxTtsChars} TTS chars, max ${lease.maxAutoHeals} auto-heals, max ${lease.maxQaFixPasses} QA fix passes). Run a clean end-to-end first-cut demo through final render (leaving final render unapproved for review). Stop immediately on login expiry, destructive safety blocks, QA hard stops, or cap exhaustion.`,
                { deliverAs: "followUp" },
              );
              return report(ctx, formatAutopilotStatus(lease), "info");
            }
            throw new Error(
              `unknown autopilot action "${act}" (usage: /demo autopilot start [wall-min] [max-tts-chars] | status | stop)`,
            );
          }
          case "doctor": {
            const results = await runDoctor(rt.getConfig(true), {
              files: layerFiles(process.env, os.homedir(), rt.activeProject()?.dir),
              ...(ctx.modelRegistry ? { registry: ctx.modelRegistry as never } : {}),
              ...(ctx.model ? { sessionModel: ctx.model } : {}),
            });
            rt.bus.publish("doctor.result", {
              message: `doctor: ${["fail", "warn", "pass"].map((st) => `${results.filter((r) => r.status === st).length} ${st}`).join(", ")}${
                results.some((r) => r.status === "fail")
                  ? ` — failing: ${results
                      .filter((r) => r.status === "fail")
                      .map((r) => r.name)
                      .join(", ")}`
                  : ""
              }`,
              checks: results,
            });
            const failing = results.some((r) => r.status === "fail");
            return report(ctx, formatDoctor(results), failing ? "warning" : "info");
          }
          default:
            return report(ctx, USAGE);
        }
      } catch (err) {
        report(ctx, `demo ${sub ?? ""}: ${(err as Error).message}`, "error");
      }
    },
  });
}
