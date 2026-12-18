/**
 * Per-extension-instance runtime: config, event bus, panel, active project,
 * discovery session, and the panel → agent bridge.
 *
 * Nothing long-lived starts in the extension factory (repo AGENTS.md): the
 * panel and discovery browser start lazily on first use and are torn down
 * idempotently on `session_shutdown`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AutopilotLease,
  activeAutopilotLease,
  stopAutopilotLease,
} from "./autopilot/lease.ts";
import { closePool } from "./browser/pool.ts";
import { EventBus } from "./bus.ts";
import { layerFiles } from "./config-edit.ts";
import { type DemoRecConfig, resolveConfig } from "./config.ts";
import { DirectorTracker } from "./director/state.ts";
import type { DiscoverySession } from "./discovery/session.ts";
import { voiceFit } from "./edit/pipeline.ts";
import { type EnvOverride, envOverrides } from "./env-overrides.ts";
import { feedbackShotsDir } from "./feedback/store.ts";
import { GrantStore } from "./grants.ts";
import { Jobs } from "./jobs.ts";
import type { RegistryLike } from "./models.ts";
import { annotationRoutes } from "./panel/annotation-routes.ts";
import { autopilotRoutes } from "./panel/autopilot-routes.ts";
import { brandRoutes } from "./panel/brand-routes.ts";
import { cancelRoutes } from "./panel/cancel-routes.ts";
import { compareRoutes } from "./panel/compare-routes.ts";
import { configRoutes } from "./panel/config-routes.ts";
import { costRoutes } from "./panel/cost.ts";
import { discoveryRoutes } from "./panel/discovery-routes.ts";
import { draftRoutes } from "./panel/draft-routes.ts";
import { FEEDBACK_SHOT_MAX_BODY, feedbackRoutes } from "./panel/feedback-routes.ts";
import { fixRoutes } from "./panel/fix-routes.ts";
import { grantRoutes } from "./panel/grant-routes.ts";
import { graphRoutes } from "./panel/graph-routes.ts";
import { jobRoutes } from "./panel/job-routes.ts";
import { loginRoutes } from "./panel/login-routes.ts";
import { presenterRoutes } from "./panel/presenter-routes.ts";
import { projectManageRoutes } from "./panel/project-manage-routes.ts";
import { projectRoutes } from "./panel/project-routes.ts";
import { questionRoutes } from "./panel/question-routes.ts";
import { renderRoutes } from "./panel/render-routes.ts";
import { panelRoutes } from "./panel/routes.ts";
import {
  type GetRoute,
  type PanelHandle,
  type PostRoute,
  interactivePreviewCap,
  presenterExportCap,
  startPanel,
} from "./panel/server.ts";
import { stageRoutes } from "./panel/stage-routes.ts";
import { versionRoutes } from "./panel/version-routes.ts";
import { voiceListRoutes } from "./panel/voice-list-routes.ts";
import { voiceRoutes } from "./panel/voice-routes.ts";
import { PresenterBrowserManager } from "./presenter/browser.ts";
import { MacOsHotkeyDaemon } from "./presenter/hotkey-macos.ts";
import { MacOsHudDaemon } from "./presenter/hud-macos.ts";
import { PresenterRecorderManager } from "./presenter/recorder.ts";
import { PresenterManager } from "./presenter/session.ts";
import { resolvePresenterExportDir } from "./presenter/store.ts";
import { appendProfile, profileEntryFromEvent } from "./profile/store.ts";
import { ACTIVE_ENTRY } from "./projects/manage.ts";
import { linkFixDraft } from "./qa/apply.ts";
import { type Question, cancelAskedSince, questionText } from "./questions.ts";
import { type ModelAccess, modelAccessFrom } from "./recorder/improvise.ts";
import { renderDefaultsWords } from "./render/run.ts";
import { readRender, variantPresent } from "./render/store.ts";
import { PANEL_PREFIX } from "./roles.ts";
import { startDesigner } from "./tools/designer.ts";
import { readManifest } from "./tts/synthesize.ts";
import { setDiagnosticsDir, setToolTimeoutMin } from "./util/bounded.ts";
import { MAX_EVENT_TEXT, capText, firstLine } from "./util/events.ts";
import { projectContext } from "./workdir/context.ts";
import { type ProjectHandle, appDir, openProject, projectDir } from "./workdir/layout.ts";

/** The subset of ExtensionAPI the runtime needs (keeps tests and the CLI simple). */
export interface AgentBridge {
  sendUserMessage: (text: string, options?: { deliverAs?: "steer" | "followUp" }) => void;
  /** A custom session entry (not sent to the model): the active project survives a restart of pi. */
  appendEntry?: (customType: string, data?: unknown) => void;
  /** Custom message into the session (job completions). */
  sendMessage?: (
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ) => void;
}

/** The custom message type of a question in the chat (rendered with the role, the question and the options). */
export const QUESTION_MESSAGE = "demo-recording-question";

/** Footer status sink (ctx.ui), captured from the latest tool/command context. */
export interface StatusSink {
  setStatus: (key: string, text: string | undefined) => void;
}

export const STATUS_KEY = "demo-rec";

/**
 * What was sent to the agent (log cleanup): the log line is the first line;
 * the event keeps the text (≤ 4 KB) and how it was delivered.
 *   report — a background job's result, starts a turn
 *   action — a panel action as a user message, starts a turn
 *   note   — for the next turn, starts none
 */
function agentEvent(text: string, kind: "report" | "action" | "note"): Record<string, unknown> {
  return {
    message: firstLine(text),
    kind,
    startsTurn: kind !== "note",
    text: capText(text),
    ...(text.length > MAX_EVENT_TEXT ? { truncated: text.length } : {}),
  };
}

function failedEvent(err: unknown, text: string): Record<string, unknown> {
  return {
    message: `couldn't reach the agent: ${(err as Error).message}`,
    error: (err as Error).stack ?? String(err),
    about: capText(firstLine(text), 300),
  };
}

/** The events that mean "the Director wrote a draft of this stage" (P1c Q4). */
const FIX_DRAFT_EVENTS: Record<string, string> = {
  "vo.written": "vo",
  "storyboard.written": "storyboard",
  "annotations.updated": "annotations",
};

/** What the panel may do to the Director's running turn (item 24): pi's extension context of the turn. */
export interface AgentControl {
  abort(): void;
  isIdle(): boolean;
}

export class Runtime {
  readonly bus = new EventBus();
  private config: DemoRecConfig | undefined;
  private panel: PanelHandle | undefined;
  private panelStarting: Promise<PanelHandle> | undefined;
  private readonly panelToken = crypto.randomBytes(32).toString("hex");
  private readonly leaseControllers = new Map<
    string,
    {
      ac: AbortController;
      timer?: ReturnType<typeof setTimeout>;
      watcher?: ReturnType<typeof setInterval>;
    }
  >();

  /**
   * Obtain an AbortSignal bound to a specific Autopilot lease ID that aborts on Stop, wall-time
   * expiry, OR cross-process revocation/replacement of `<project>/autopilot.json`.
   */
  autopilotSignal(lease: AutopilotLease, projectDir?: string): AbortSignal {
    let entry = this.leaseControllers.get(lease.id);
    if (!entry) {
      const ac = new AbortController();
      const leftMs = Math.max(0, Date.parse(lease.expiresAt) - Date.now());
      const cleanup = () => {
        const cur = this.leaseControllers.get(lease.id);
        if (!cur) return;
        if (cur.timer) clearTimeout(cur.timer);
        if (cur.watcher) clearInterval(cur.watcher);
        this.leaseControllers.delete(lease.id);
      };
      const timer = setTimeout(() => {
        ac.abort();
        cleanup();
      }, leftMs);
      timer.unref?.();
      let watcher: ReturnType<typeof setInterval> | undefined;
      if (projectDir) {
        watcher = setInterval(() => {
          try {
            if (!activeAutopilotLease(projectDir, lease.project, undefined, lease.id)) {
              ac.abort();
              cleanup();
            }
          } catch {
            // Fail closed on lock/filesystem errors — never throw unhandled out of an interval timer.
            ac.abort();
            cleanup();
          }
        }, 1000);
        watcher.unref?.();
      }
      entry = { ac, timer, ...(watcher ? { watcher } : {}) };
      this.leaseControllers.set(lease.id, entry);
    }
    return entry.ac.signal;
  }

  /** Abort all work bound to `leaseId` (called on `/demo autopilot stop`, hard stop, or shutdown). */
  abortAutopilot(leaseId?: string): void {
    if (leaseId) {
      const entry = this.leaseControllers.get(leaseId);
      if (entry) {
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.watcher) clearInterval(entry.watcher);
        entry.ac.abort();
        this.leaseControllers.delete(leaseId);
      }
      return;
    }
    for (const [id, entry] of this.leaseControllers.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.watcher) clearInterval(entry.watcher);
      entry.ac.abort();
      this.leaseControllers.delete(id);
    }
  }

  /**
   * Unconditional hard-stop revocation for Autopilot (login expiry, destructive safety block,
   * broken file / leaking redaction, cap exhaustion). Strictly requires an explicit `expectedLeaseId`
   * so manual operations or stale callbacks can NEVER revoke an unrelated Autopilot lease!
   */
  blockAutopilot(
    projectDir: string,
    projectSlug: string,
    reason: string,
    expectedLeaseId: string,
  ): AutopilotLease | undefined {
    if (!expectedLeaseId) return undefined;
    const active = activeAutopilotLease(projectDir, projectSlug, undefined, expectedLeaseId);
    if (!active) return undefined;
    const stopped = stopAutopilotLease(projectDir, {
      status: "blocked",
      reason,
      expectedLeaseId: active.id,
    });
    this.abortAutopilot(active.id);
    this.bus.publish(
      "autopilot.stopped",
      {
        lease: active.id,
        status: "blocked",
        message: `autopilot paused: ${reason}`,
      },
      projectSlug,
    );
    return stopped;
  }

  /** Scoped 128-bit capability token for `/interactive/<cap>/<slug>/...` previews (never the panel bearer token). */
  interactiveCap(slug: string): string {
    return interactivePreviewCap(this.panel?.token ?? this.panelToken, slug);
  }

  /** Scoped 128-bit capability token for `/presenter-export/<cap>/<slug>/...` previews & downloads. */
  presenterCap(slug: string): string {
    return presenterExportCap(this.panel?.token ?? this.panelToken, slug);
  }
  private activeSlug: string | undefined;
  private readonly resolve: (projectConfigFile?: string) => DemoRecConfig;
  private configKey = "";
  private readonly agent: AgentBridge | undefined;
  discovery: DiscoverySession | undefined;
  /** The login window that is open (one at a time, S7), from the chat or the Login card. */
  login: import("./auth/login-flow.ts").LoginHandle | undefined;
  /** Test seam: a headless login window and a script that acts as the user. */
  loginSeam: import("./auth/login-flow.ts").LoginSeam = {};
  readonly jobs = new Jobs();
  /** What the user has allowed the Director to spend (P1a). */
  readonly grants = new GrantStore();
  /** Server-owned live presenter companion session, macOS Carbon hotkey daemon, Playwright browser & manual recorder (Item 36 / 36b). */
  readonly presenter: PresenterManager;
  readonly presenterHotkeys = new MacOsHotkeyDaemon();
  readonly presenterHud = new MacOsHudDaemon();
  readonly presenterBrowser = new PresenterBrowserManager();
  readonly presenterRecorder = new PresenterRecorderManager();
  /** What the Director is doing right now, from pi's events (P1a A2). */
  readonly director = new DirectorTracker((type, data, slug = this.activeSlug) =>
    this.bus.publish(type, data, slug),
  );
  private ui: StatusSink | undefined;
  private lastStatus = 0;

  constructor(
    resolve: (projectConfigFile?: string) => DemoRecConfig = (f) =>
      resolveConfig(f ? { projectConfigFile: f } : {}),
    agent?: AgentBridge,
  ) {
    this.resolve = resolve;
    this.agent = agent;
    this.presenter = new PresenterManager(this.bus);
    this.presenter.registerCleanup(async () => {
      await this.presenterRecorder.abort("cancelled").catch(() => {});
      await this.presenterHud.stop().catch(() => {});
      await this.presenterHotkeys.stop().catch(() => {});
      await this.presenterBrowser.close().catch(() => {});
    });
    // The Director wrote a draft while a fix set waited for one: link them (P1c Q4), so the panel says "fixes from render vN"
    this.bus.subscribe((e) => {
      const stage = FIX_DRAFT_EVENTS[e.type];
      const d = e.data as { version?: number; by?: string } | undefined;
      const p = this.activeProject();
      if (
        !stage ||
        !p ||
        typeof d?.version !== "number" ||
        ["user", "panel", "cli"].includes(d.by ?? "")
      )
        return;
      try {
        const set = linkFixDraft(p.dir, stage, d.version);
        if (set)
          this.bus.publish(
            "qa.applied",
            {
              fixset: set.id,
              stage,
              version: d.version,
              by: "agent",
              message: `the Director wrote ${stage === "vo" ? "voice-over" : stage} v${d.version} from the fixes you accepted (QA of render v${set.render}): read it, then approve it`,
            },
            p.slug,
          );
      } catch {
        // linking is a convenience: it must never break the event that triggered it
      }
    });
    // Live wall-time profiling (item 31, R4-9): append one JSONL span per completed pipeline op.
    this.bus.subscribe((e) => {
      const entry = profileEntryFromEvent(e);
      if (!entry) return;
      const p = this.activeProject();
      if (!p) return;
      if (e.project && e.project !== p.slug) return;
      appendProfile(p.dir, entry);
    });
    // Mirror progress into pi's footer status line.
    this.bus.subscribe((e) => {
      const message = typeof e.data?.message === "string" ? e.data.message : undefined;
      if (
        e.type === "discovery.progress" ||
        e.type === "take.progress" ||
        e.type === "tts.progress" ||
        e.type === "edit.progress"
      )
        this.setStatus(message);
      if (e.type === "discovery.closed" || e.type === "take.finished")
        this.setStatus(undefined, true);
    });
  }

  /** Resolved config; `reload` re-reads file/env (e.g. after the user edits config). */
  /** The `DEMO_REC_*` variables that are overriding the files right now (F12). */
  envOverrides(): EnvOverride[] {
    return envOverrides(
      layerFiles(process.env, os.homedir(), this.activeProject()?.dir),
      process.env,
      os.homedir(),
    );
  }

  /** Effective config: defaults < global file < active project's config.json < env. */
  getConfig(reload = false): DemoRecConfig {
    const key = this.activeSlug ?? "";
    if (!this.config || reload || this.configKey !== key) {
      const base = this.resolve();
      const file = this.projectConfigPath(base.root);
      this.config = file && fs.existsSync(file) ? this.resolve(file) : base;
      this.configKey = key;
      // where a stuck child or browser is written down, and how long a tool may run (util/bounded.ts)
      setDiagnosticsDir(path.join(this.config.root, "diagnostics"));
      setToolTimeoutMin(this.config.media.toolTimeoutMin);
    }
    return this.config;
  }

  /** `projects/<p>/config.json` of the active project (whether or not it exists). */
  projectConfigPath(root = this.getConfig().root): string | undefined {
    return this.activeSlug
      ? path.join(projectDir(root, this.activeSlug), "config.json")
      : undefined;
  }

  /** Panel loopback nav URL & token for the local macOS Carbon hotkey helper (never logged or returned in API responses). */
  presenterHotkeyTarget(): { navUrl: string; token: string } | undefined {
    if (!this.panel) return undefined;
    return {
      navUrl: `http://127.0.0.1:${this.panel.port}/api/presenter-nav`,
      token: this.panel.token,
    };
  }

  setActiveProject(slug: string | undefined): void {
    const prev = this.activeSlug;
    this.activeSlug = slug;
    if (prev && prev !== slug && this.presenter.active()?.deck.project === prev) {
      void this.presenter.stop("system", { forceClearOnFlushError: true }).catch(() => {});
    }
    if (slug)
      this.bus.publish(
        "project.active",
        { message: `active project: ${slug}`, project: slug },
        slug,
      );
  }

  /**
   * Make another project the active one (the Projects page; `/demo open` does the same from the chat). Refused while something of the active project is
   * running (a job, a discovery session, or a live presenter session): switching under it would send its results to the wrong project.
   */
  switchProject(slug: string): ProjectHandle {
    const handle = openProject(this.getConfig().root, slug);
    if (this.activeSlug === slug) return handle;
    const busy = this.jobs.running();
    if (busy)
      throw new Error(
        `a ${busy.kind} job of "${this.activeSlug}" is running (${busy.id}): wait for it or cancel it first`,
      );
    if (this.discovery && !this.discovery.isClosed)
      throw new Error(`a discovery session of "${this.activeSlug}" is open: close it first`);
    const activePres = this.presenter.active();
    if (this.activeSlug && activePres && activePres.deck.project === this.activeSlug)
      throw new Error(`a live presenter session of "${this.activeSlug}" is active: stop it first`);
    this.setActiveProject(handle.slug);
    this.agent?.appendEntry?.(ACTIVE_ENTRY, { project: handle.slug });
    this.primeContext();
    this.tellAgent(
      `${PANEL_PREFIX} The user switched the active project to "${handle.slug}" (${handle.app.name}, phase ${handle.state.phase}) in the panel. Work on that one now.`,
    );
    return handle;
  }

  /** The active project was deleted: there is none until one is opened. */
  clearActiveProject(): void {
    const prev = this.activeSlug;
    this.activeSlug = undefined;
    if (prev && this.presenter.active()?.deck.project === prev) {
      void this.presenter.stop("system", { forceClearOnFlushError: true }).catch(() => {});
    }
    this.agent?.appendEntry?.(ACTIVE_ENTRY, { project: null });
  }

  get activeProjectSlug(): string | undefined {
    return this.activeSlug;
  }

  /** Re-read the active project from disk (state.json is the source of truth). */
  activeProject(): ProjectHandle | undefined {
    if (!this.activeSlug) return undefined;
    try {
      return openProject(this.getConfig().root, this.activeSlug);
    } catch {
      return undefined;
    }
  }

  requireProject(): ProjectHandle {
    const p = this.activeProject();
    if (!p) throw new Error("no active demo project — run /demo new or /demo open first");
    return p;
  }

  /** pi's model access (for separate role runs, S5 part 12), remembered from the session. */
  modelAccess: ModelAccess | undefined;

  /** pi's registry itself (for credential checks in cost estimates and the doctor). */
  registry: RegistryLike | undefined;
  /** The session model ("provider/id") the Director runs on — shown in the panel's cost hints. */
  sessionModel: string | undefined;

  bindModels(registry: unknown): void {
    if (registry && typeof (registry as { complete?: unknown }).complete === "function") {
      this.modelAccess = modelAccessFrom(registry as Parameters<typeof modelAccessFrom>[0]);
      this.registry = registry as RegistryLike;
    }
  }

  bindSessionModel(model: unknown): void {
    const m = model as { provider?: string; id?: string } | undefined;
    if (m?.provider && m.id) this.sessionModel = `${m.provider}/${m.id}`;
  }

  /** Remember the latest UI context (for footer status from background jobs). */
  private agentControl: AgentControl | undefined;
  /** Kept from pi's events (the Director's watch): the latest turn's context. */
  setAgentControl(c: AgentControl): void {
    this.agentControl = c;
  }
  /** Stop the Director's running turn, as Esc in pi does (item 24). False when it is not working or pi gave no context. */
  stopDirector(): boolean {
    const c = this.agentControl;
    if (!c) return false;
    try {
      if (c.isIdle()) return false;
      c.abort();
      return true;
    } catch {
      return false;
    }
  }

  bindUi(ui: StatusSink | undefined): void {
    if (ui) this.ui = ui;
  }

  /** Footer status; throttled to ~2/s unless `force`. Undefined clears it. */
  setStatus(text: string | undefined, force = false): void {
    const now = Date.now();
    if (!force && text !== undefined && now - this.lastStatus < 500) return;
    this.lastStatus = now;
    try {
      this.ui?.setStatus(STATUS_KEY, text);
    } catch {
      // stale context after a session switch — ignore
    }
  }

  /** Report a finished background job into the session (triggers a turn when idle). */
  reportToAgent(content: string, details?: unknown): void {
    this.bus.publish("agent.notified", agentEvent(content, "report"), this.activeSlug);
    try {
      if (this.agent?.sendMessage) {
        this.agent.sendMessage(
          { customType: "demo-recording", content, display: true, ...(details ? { details } : {}) },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      } else this.agent?.sendUserMessage(content, { deliverAs: "followUp" });
    } catch (err) {
      this.bus.publish("agent.notify-failed", failedEvent(err, content), this.activeSlug);
    }
  }

  /** Deliver a panel action to the director as a user message. */
  /**
   * Put the active project's memory (brief, lineage, active inputs; D42) into
   * the agent's next turn without starting one — on /demo open and session
   * restore, so the agent works from the same memory the panel shows.
   */
  primeContext(): void {
    const p = this.activeProject();
    if (!p || !this.agent?.sendMessage) return;
    try {
      this.agent.sendMessage(
        {
          customType: "demo-recording-context",
          content: `[demo-recording] ${projectContext(p.dir, p.slug)}`,
          display: false,
        },
        { triggerTurn: false, deliverAs: "nextTurn" },
      );
    } catch (err) {
      this.bus.publish("agent.notify-failed", failedEvent(err, "project context"), this.activeSlug);
    }
  }

  /** A note for the agent's next turn that does not start a turn (e.g. working-line changes). */
  tellAgent(text: string): void {
    this.bus.publish("agent.notified", agentEvent(text, "note"), this.activeSlug);
    if (!this.agent?.sendMessage) return;
    try {
      this.agent.sendMessage(
        { customType: "demo-recording-note", content: text, display: true },
        { triggerTurn: false, deliverAs: "nextTurn" },
      );
    } catch (err) {
      this.bus.publish("agent.notify-failed", failedEvent(err, text), this.activeSlug);
    }
  }

  /**
   * A question was asked (D140): tell the panel, and put it into the chat as a labelled message of its own (it starts no turn: the Director is
   * stopping anyway, D143). The chat's reply is read by the `input` hook in index.ts.
   */
  publishQuestion(q: Question): void {
    this.bus.publish(
      "question.asked",
      {
        id: q.id,
        role: q.role,
        by: "agent",
        options: q.options.length,
        message: `${q.role} asks: ${q.what}`,
      },
      this.activeSlug,
    );
    if (!this.agent?.sendMessage) return;
    try {
      this.agent.sendMessage(
        {
          customType: QUESTION_MESSAGE,
          content: questionText(q),
          display: true,
          details: { id: q.id, role: q.role },
        },
        { triggerTurn: false },
      );
    } catch (err) {
      this.bus.publish("agent.notify-failed", failedEvent(err, q.what), this.activeSlug);
    }
  }

  /** You stopped the Director's run: the questions it asked during that run and nobody answered are cancelled. The Allow for a spend is not. */
  cancelRunQuestions(sinceMs: number): void {
    const p = this.activeProject();
    if (!p) return;
    for (const q of cancelAskedSince(p.dir, sinceMs, "you stopped the run that asked it"))
      this.bus.publish(
        "question.cancelled",
        { id: q.id, by: "abort", message: `cancelled ${q.id}: you stopped the run` },
        p.slug,
      );
  }

  notifyAgent(text: string): void {
    this.bus.publish("agent.notified", agentEvent(text, "action"), this.activeSlug);
    if (!this.agent) return;
    try {
      this.agent.sendUserMessage(text, { deliverAs: "followUp" });
    } catch (err) {
      this.bus.publish("agent.notify-failed", failedEvent(err, text), this.activeSlug);
    }
  }

  /** Payload for the panel's GET /api/state. */
  snapshot(): Record<string, unknown> {
    const cfg = this.getConfig();
    const p = this.activeProject();
    return {
      root: cfg.root,
      // Where history ends: the panel treats events at or below this as old news (UX2).
      busSeq: this.bus.lastSeq,
      models: {
        session: this.sessionModel ?? null,
        operator: cfg.improvise.models,
        designer: cfg.roles.annotationDesigner?.model ?? null,
        researcher: cfg.roles.researcher?.model ?? null,
      },
      config: {
        viewport: cfg.viewport,
        fps: cfg.fps,
        output: cfg.output,
        ttsChain: cfg.ttsChain,
        sources: cfg.sources,
      },
      envOverrides: this.envOverrides(),
      director: this.director.snapshot(),
      project: p ? { slug: p.slug, dir: p.dir, app: p.app, state: p.state } : null,
      discovery:
        this.discovery && !this.discovery.isClosed
          ? {
              session: this.discovery.id,
              budget: this.discovery.budget(),
              progress: this.discovery.progress(),
            }
          : null,
      job: (() => {
        const j = this.jobs.latest("record");
        return j
          ? { id: j.id, status: j.status, progress: j.progress ?? null, error: j.error ?? null }
          : null;
      })(),
    };
  }

  /** Every route the panel serves (also used by the cost-class test and the estimate route). */
  routeTables(): { get: Record<string, GetRoute>; post: Record<string, PostRoute> } {
    const routes = panelRoutes({
      bus: this.bus,
      config: () => this.getConfig(),
      activeProject: () => this.activeProject(),
      discovery: () =>
        this.discovery && !this.discovery.isClosed
          ? { id: this.discovery.id, dir: this.discovery.dir, budget: this.discovery.budget() }
          : undefined,
      notifyAgent: (text) => this.notifyAgent(text),
      renderWords: () => renderDefaultsWords(this.getConfig()),
      autoSuggest: () => this.getConfig().annotations.autoSuggest,
      audio: (version) => {
        const p = this.activeProject();
        const m = p ? readManifest(p.dir, version) : undefined;
        return m
          ? Object.fromEntries(Object.values(m.sections).map((sec) => [sec.key, sec.file]))
          : null;
      },
      fit: (version) => {
        const p = this.activeProject();
        try {
          return p ? (voiceFit(p.dir, version, this.getConfig()) ?? null) : null;
        } catch {
          return null;
        }
      },
    });
    const brand = brandRoutes(this);
    const stages = stageRoutes({
      recording: () => !!this.jobs.running("record") || this.presenterRecorder.isBusy(),
      activeTakeId: () => this.presenterRecorder.activeTakeId(),
      defaultWorkers: () => this.getConfig().recording.workers,
      grant: (kind, project, target) => {
        this.grants.issue(kind, project, target, "panel");
      },
      activeProject: () => this.activeProject(),
      notifyAgent: (text) => this.notifyAgent(text),
      tellAgent: (text) => this.tellAgent(text),
      publish: (type, data, project) => this.bus.publish(type, data, project),
    });
    const project = projectRoutes({
      config: () => this.getConfig(),
      activeProject: () => this.activeProject(),
      publish: (type, data, slug) => this.bus.publish(type, data, slug),
      tellAgent: (text) => this.tellAgent(text),
      notifyAgent: (text) => this.notifyAgent(text),
    });
    const annotations = annotationRoutes({
      activeProject: () => this.activeProject(),
      getConfig: () => this.getConfig(),
      notifyAgent: (text) => this.notifyAgent(text),
      publish: (type, data, slug) => this.bus.publish(type, data, slug),
      designer: (o) => !!startDesigner(this, { ...o, trigger: "panel" }).job,
    });
    const renders = renderRoutes(this);
    const presenter = presenterRoutes(this);
    const autopilot = autopilotRoutes(this);
    const voice = voiceRoutes(this);
    // DEMO_REC_NO_VOICE_LIST keeps tests, screenshots and audits from ever listing a real account's voices
    const voiceList = voiceListRoutes({
      apiKey: () =>
        process.env.DEMO_REC_NO_VOICE_LIST ? undefined : process.env.ELEVENLABS_API_KEY,
    });
    const config = configRoutes({
      activeProject: () => this.activeProject(),
      reloadConfig: () => this.getConfig(true),
      publish: (type, data, slug) => this.bus.publish(type, data, slug),
    });
    const cost = costRoutes(this);
    const grants = grantRoutes(this);
    const fixes = fixRoutes(this);
    const compare = compareRoutes(this);
    const discover = discoveryRoutes(this);
    const cancelR = cancelRoutes(this);
    const questions = questionRoutes(this);
    const projectsManage = projectManageRoutes(this);
    const loginR = loginRoutes(this);
    const feedback = feedbackRoutes({
      root: () => this.getConfig().root,
      bus: this.bus,
      activeProject: () => this.activeProject(),
      panelUrl: () => this.panel?.url,
    });
    const jobs = jobRoutes(this);
    const graph = graphRoutes(this);
    const drafts = draftRoutes({
      activeProject: () => this.activeProject(),
      publish: (type, data, project) => this.bus.publish(type, data, project),
    });
    const versions = versionRoutes({
      activeProject: () => this.activeProject(),
      notifyAgent: (text) => this.notifyAgent(text),
      tellAgent: (text) => this.tellAgent(text),
      renderWords: () => renderDefaultsWords(this.getConfig()),
      publish: (type, data, project) => this.bus.publish(type, data, project),
    });
    return {
      get: {
        ...routes.get,
        ...jobs.get,
        ...graph.get,
        ...grants.get,
        ...fixes.get,
        ...compare.get,
        ...discover.get,
        ...questions.get,
        ...projectsManage.get,
        ...loginR.get,
        ...feedback.get,
        ...drafts.get,
        ...versions.get,
        ...brand.get,
        ...stages.get,
        ...project.get,
        ...config.get,
        ...annotations.get,
        ...renders.get,
        ...presenter.get,
        ...autopilot.get,
        ...voiceList.get,
      },
      post: {
        ...routes.post,
        ...brand.post,
        ...stages.post,
        ...project.post,
        ...config.post,
        ...annotations.post,
        ...renders.post,
        ...presenter.post,
        ...autopilot.post,
        ...voice.post,
        ...versions.post,
        ...drafts.post,
        ...cost.post,
        ...grants.post,
        ...fixes.post,
        ...compare.post,
        ...discover.post,
        ...cancelR.post,
        ...questions.post,
        ...projectsManage.post,
        ...loginR.post,
        ...feedback.post,
      },
    };
  }

  async ensurePanel(): Promise<PanelHandle> {
    if (this.panel) return this.panel;
    if (!this.panelStarting) {
      const tables = this.routeTables();
      this.panelStarting = startPanel({
        bus: this.bus,
        port: this.getConfig().panelPort,
        token: this.panelToken,
        getState: () => this.snapshot(),
        get: tables.get,
        post: tables.post,
        postMaxBody: {
          "feedback-shot": FEEDBACK_SHOT_MAX_BODY,
          "presenter-record-audio-chunk": 5 * 1024 * 1024,
        },
        media: () => {
          const root = this.getConfig().root;
          const p = this.activeProject();
          const shared = {
            previews: path.join(root, ".cache", "brand-previews"),
            feedback: feedbackShotsDir(root),
          };
          return p ? { app: appDir(root, p.app.slug), project: p.dir, ...shared } : shared;
        },
        interactive: (slug, version, variantKey) => {
          const p = this.activeProject();
          if (!p || p.slug !== slug) return undefined;
          const rec = readRender(p.dir, version);
          if (!rec || rec.kind !== "final" || rec.status !== "done" || rec.deleted || rec.pruned) {
            return undefined;
          }
          const v = rec.variants.find((x) => x.key === variantKey);
          if (!v || !variantPresent(p.dir, v)) return undefined;
          return {
            dir: path.join(p.dir, v.dir, "interactive"),
            fullName: path.basename(v.files.full),
            slug: p.slug,
          };
        },
        presenterExport: (slug, exportId) => {
          const p = this.activeProject();
          if (!p || p.slug !== slug) return undefined;
          const dir = resolvePresenterExportDir(p.dir, exportId);
          if (!dir) return undefined;
          return { dir, slug: p.slug };
        },
      }).then((handle) => {
        this.panel = handle;
        // The URL without its token (the token never goes into events).
        this.bus.publish("panel.started", {
          port: handle.port,
          url: `http://127.0.0.1:${handle.port}/`,
          message: `panel on http://127.0.0.1:${handle.port}/`,
        });
        return handle;
      });
      this.panelStarting.catch(() => {
        this.panelStarting = undefined;
      });
    }
    return this.panelStarting;
  }

  get panelUrl(): string | undefined {
    return this.panel?.url;
  }

  /** Discovery windows that were asked to stay open (the Start window's "keep the browser open"): closed when pi shuts down, or the next time one is asked for. */
  private keptWindows: DiscoverySession[] = [];

  async closeDiscovery(): Promise<void> {
    const runningLanes = this.jobs.running("lanes");
    if (runningLanes) {
      runningLanes.controller.abort();
      await runningLanes.done.catch(() => {});
    }
    const d = this.discovery;
    this.discovery = undefined;
    await d?.close();
    if (d?.windowKept) this.keptWindows.push(d);
  }

  /** Close every window that was kept open. */
  async closeKeptWindows(): Promise<void> {
    const all = this.keptWindows;
    this.keptWindows = [];
    await Promise.all(all.map((d) => d.closeKept().catch(() => undefined)));
  }

  async shutdown(): Promise<void> {
    this.abortAutopilot();
    await this.presenter.stop("system").catch(() => {});
    await this.presenterHotkeys.stop().catch(() => {});
    await this.presenterBrowser.close().catch(() => {});
    await this.jobs.cancelAll().catch(() => {});
    this.setStatus(undefined, true);
    await this.closeDiscovery().catch(() => {});
    await this.closeKeptWindows();
    await closePool();
    const panel = this.panel ?? (await this.panelStarting?.catch(() => undefined));
    this.panel = undefined;
    this.panelStarting = undefined;
    await panel?.close();
  }
}
