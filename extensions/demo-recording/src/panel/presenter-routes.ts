/**
 * Panel API routes for Manual Storybook & Presenter Deck (Item 36, R4-7).
 *
 * - `GET  /api/presenter-deck`    — compile `PresenterDeck` + list versions & stored exports
 * - `POST /api/presenter-polish`  — explicit optional LLM cue-card polish pass (stored vN)
 * - `POST /api/presenter-export`  — deterministic HTML and/or Markdown+assets zip export
 */

import { resolveBrand } from "../brand/brand.ts";
import { hotkeySupportInfo } from "../presenter/hotkey-macos.ts";
import { buildPresenterDeck, compatibleVoVersions } from "../presenter/model.ts";
import { listPolishedCueVersions, polishPresenterDeck } from "../presenter/polish.ts";
import type { PresenterMode, PresenterNavAction } from "../presenter/session.ts";
import {
  type StorybookExportMeta,
  type StorybookFormat,
  exportStorybook,
  listStorybookExports,
} from "../presenter/store.ts";
import type { Runtime } from "../runtime.ts";
import { storyboardVersions } from "../storyboard/store.ts";
import { voVersions } from "../vo/store.ts";
import { appDir } from "../workdir/layout.ts";
import type { GetRoute, PostRoute } from "./server.ts";

const POS_INT_RE = /^[1-9]\d*$/;
const NON_NEG_INT_RE = /^(?:0|[1-9]\d*)$/;

function parseStrictInt(
  v: unknown,
  name: string,
  opts: { allowZero?: boolean } = {},
): number | undefined {
  if (v === undefined || v === null) return undefined;
  let n: number;
  if (typeof v === "number") {
    n = v;
  } else if (typeof v === "string") {
    const s = v.trim();
    const re = opts.allowZero ? NON_NEG_INT_RE : POS_INT_RE;
    if (!s || !re.test(s)) {
      throw new Error(
        `"${name}" must be a ${opts.allowZero ? "non-negative" : "positive"} integer`,
      );
    }
    n = Number(s);
  } else {
    throw new Error(`"${name}" must be a ${opts.allowZero ? "non-negative" : "positive"} integer`);
  }
  const min = opts.allowZero ? 0 : 1;
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error(`"${name}" must be a ${opts.allowZero ? "non-negative" : "positive"} integer`);
  }
  return n;
}

function exportWithUrls(
  meta: StorybookExportMeta,
  slug: string,
  cap: string,
): StorybookExportMeta & {
  urls: {
    htmlPreview?: string;
    htmlDownload?: string;
    mdDownload?: string;
    mdZipDownload?: string;
  };
} {
  const base = `/presenter-export/${encodeURIComponent(cap)}/${encodeURIComponent(slug)}/${encodeURIComponent(meta.id)}`;
  return {
    ...meta,
    urls: {
      ...(meta.files.html
        ? {
            htmlPreview: `${base}/storybook.html`,
            htmlDownload: `${base}/storybook.html?download=1`,
          }
        : {}),
      ...(meta.files.md ? { mdDownload: `${base}/storybook.md?download=1` } : {}),
      ...(meta.files.mdZip ? { mdZipDownload: `${base}/storybook-md.zip?download=1` } : {}),
    },
  };
}

const VALID_NAV_ACTIONS = new Set<PresenterNavAction>([
  "next",
  "prev",
  "next_scene",
  "prev_scene",
  "goto_scene",
  "goto_cue",
  "toggle_pause",
  "reset_timer",
  "mark_cut",
  "undo",
  "set_mode",
  "set_overlays",
  "toggle_overlays",
  "set_auto_proceed",
]);

const VALID_NAV_SOURCES = new Set(["ui", "hotkey", "webhook", "observer", "driver", "system"]);

export function presenterRoutes(rt: Runtime): {
  get: Record<string, GetRoute>;
  post: Record<string, PostRoute>;
} {
  const requireProject = (expectedProject?: unknown) => {
    const p = rt.activeProject();
    if (!p) throw new Error("no active project");
    if (expectedProject !== undefined && expectedProject !== null && expectedProject !== "") {
      if (typeof expectedProject !== "string") {
        throw new Error('"project" must be a string');
      }
      if (expectedProject.trim() !== p.slug) {
        throw new Error(`active project changed to "${p.slug}" — refresh and retry`);
      }
    }
    return p;
  };

  return {
    get: {
      "presenter-deck": (q) => {
        const p = requireProject(q.get("project"));
        const sbV = parseStrictInt(q.get("version"), "version");
        const voV = parseStrictInt(q.get("vo"), "vo", { allowZero: true });
        const cueV = parseStrictInt(q.get("cues"), "cues", { allowZero: true });
        const sbVersions = storyboardVersions(p.dir);
        if (!sbVersions.length) {
          return {
            project: p.slug,
            deck: null,
            storyboardVersions: [],
            voVersions: voVersions(p.dir),
            compatibleVoVersions: [],
            polishedCueVersions: [],
            exports: [],
            canPolish: Boolean(rt.modelAccess),
          };
        }
        const cfg = rt.getConfig();
        const aDir = appDir(cfg.root, p.app.slug);
        const deck = buildPresenterDeck(p.dir, {
          appDir: aDir,
          storyboardVersion: sbV,
          voVersion: voV,
          polishedCueVersion: cueV,
          projectSlug: p.slug,
        });
        const cap = rt.presenterCap(p.slug);
        const exports = listStorybookExports(p.dir).map((e) => exportWithUrls(e, p.slug, cap));
        return {
          project: p.slug,
          deck,
          storyboardVersions: sbVersions,
          voVersions: voVersions(p.dir),
          compatibleVoVersions: compatibleVoVersions(p.dir, deck.storyboardVersion),
          polishedCueVersions: listPolishedCueVersions(p.dir, deck.storyboardVersion).map((c) => ({
            version: c.version,
            model: c.model,
            createdAt: c.createdAt,
            cueCount: Object.keys(c.cues).length,
          })),
          exports,
          canPolish: Boolean(rt.modelAccess),
        };
      },
      "presenter-state": () => {
        const p = rt.activeProject();
        const support = hotkeySupportInfo();
        const session = rt.presenter.active();
        const port = rt.panelUrl ? new URL(rt.panelUrl).port : String(rt.getConfig().panelPort);
        const webhookEndpoint = `http://127.0.0.1:${port}/api/presenter-nav`;
        if (!p || !session || session.deck.project !== p.slug) {
          return {
            active: false,
            project: p?.slug ?? null,
            hotkeySupport: support,
            webhookEndpoint,
          };
        }
        session.setHotkeysActive(rt.presenterHotkeys.isRunning());
        session.setBrowserStatus(rt.presenterBrowser.isOpen());
        return {
          ...session.snapshot(),
          hotkeySupport: support,
          webhookEndpoint,
        };
      },
    },
    post: {
      "presenter-start": (body) => {
        const sbV = parseStrictInt(body.storyboardVersion, "storyboardVersion");
        const voV = parseStrictInt(body.voVersion, "voVersion", { allowZero: true });
        const cueV = parseStrictInt(body.polishedCueVersion, "polishedCueVersion", {
          allowZero: true,
        });
        let mode: PresenterMode = "follow";
        if (body.mode !== undefined) {
          if (body.mode !== "follow" && body.mode !== "drive") {
            throw new Error('"mode" must be "follow" or "drive"');
          }
          mode = body.mode;
        }
        if (body.overlays !== undefined && typeof body.overlays !== "boolean") {
          throw new Error('"overlays" must be a boolean');
        }
        if (body.autoProceed !== undefined && typeof body.autoProceed !== "boolean") {
          throw new Error('"autoProceed" must be a boolean');
        }
        // Coordinated under `presenter.withLock` with project archive/delete so a presenter never starts mid-delete!
        return rt.presenter.withLock(async () => {
          const p = requireProject(body.project);
          const cfg = rt.getConfig();
          const aDir = appDir(cfg.root, p.app.slug);
          const deck = buildPresenterDeck(p.dir, {
            appDir: aDir,
            storyboardVersion: sbV,
            voVersion: voV,
            polishedCueVersion: cueV,
            projectSlug: p.slug,
          });
          const snap = await rt.presenter.startUnlocked({
            projectDir: p.dir,
            deck,
            mode,
            overlays: body.overlays === true,
            autoProceed: body.autoProceed !== false,
          });
          return { ok: true, state: snap };
        });
      },
      "presenter-stop": async (body) => {
        requireProject(body.project);
        const res = await rt.presenter.stop("ui");
        return { ok: true, ...res };
      },
      "presenter-nav": (body) => {
        const action = body.action;
        if (typeof action !== "string" || !VALID_NAV_ACTIONS.has(action as PresenterNavAction)) {
          throw new Error(`unknown presenter action "${String(action)}"`);
        }
        const rawSource = typeof body.source === "string" ? body.source : "webhook";
        const source = (VALID_NAV_SOURCES.has(rawSource) ? rawSource : "webhook") as
          | "ui"
          | "hotkey"
          | "webhook"
          | "observer"
          | "driver"
          | "system";
        const sceneIndex =
          body.sceneIndex !== undefined
            ? parseStrictInt(body.sceneIndex, "sceneIndex", { allowZero: true })
            : undefined;
        const globalCueIndex =
          body.globalCueIndex !== undefined
            ? parseStrictInt(body.globalCueIndex, "globalCueIndex", { allowZero: true })
            : undefined;
        if (body.autoDrive !== undefined && typeof body.autoDrive !== "boolean") {
          throw new Error('"autoDrive" must be a boolean');
        }
        // Serialized under `presenter.withLock` so concurrent Next, Run, Browser Close, and Stop NEVER drift or race!
        return rt.presenter.withLock(async () => {
          const p = requireProject(body.project);
          const session = rt.presenter.active();
          if (!session || session.deck.project !== p.slug) {
            throw new Error("no active presenter session for this project");
          }
          const prevGlobalCueIdx = session.snapshot().globalCueIdx;
          const snap = rt.presenter.navigate(action as PresenterNavAction, {
            source,
            ...(sceneIndex !== undefined ? { sceneIndex } : {}),
            ...(globalCueIndex !== undefined ? { globalCueIndex } : {}),
            ...(body.mode !== undefined ? { mode: body.mode as PresenterMode } : {}),
            ...(body.overlays !== undefined ? { overlays: body.overlays as boolean } : {}),
            ...(body.autoProceed !== undefined ? { autoProceed: body.autoProceed as boolean } : {}),
            ...(typeof body.note === "string" ? { note: body.note } : {}),
          });
          let driveResult:
            | Awaited<ReturnType<typeof rt.presenterBrowser.driveCurrentCue>>
            | undefined;
          if (rt.presenterBrowser.isOpen()) {
            // Strictly forward-only auto-drive (backward goto_scene / goto_cue NEVER replays actions!)
            const movedForward = snap.globalCueIdx > prevGlobalCueIdx;
            const shouldDrive =
              snap.mode === "drive" &&
              movedForward &&
              body.autoDrive !== false &&
              (action === "next" ||
                action === "next_scene" ||
                action === "goto_scene" ||
                action === "goto_cue");
            if (shouldDrive) {
              driveResult = await rt.presenterBrowser.driveCurrentCue();
              const msg =
                driveResult.status === "blocked"
                  ? `presenter drive paused: ${driveResult.blockedReason}`
                  : driveResult.status === "error"
                    ? `presenter drive error: ${driveResult.error}`
                    : `presenter drove ${snap.currentCue.id}`;
              rt.presenter.publishCurrent(msg);
            } else {
              await rt.presenterBrowser.onManualStep();
            }
          }
          return {
            ok: true,
            state: session.snapshot(),
            ...(driveResult ? { driveResult } : {}),
          };
        });
      },
      "presenter-browser": (body) => {
        const action = body.action;
        if (action !== "launch" && action !== "close") {
          throw new Error('"action" must be "launch" or "close"');
        }
        if (body.headless !== undefined && typeof body.headless !== "boolean") {
          throw new Error('"headless" must be a boolean');
        }
        return rt.presenter.withLock(async () => {
          const p = requireProject(body.project);
          const session = rt.presenter.active();
          if (!session || session.deck.project !== p.slug) {
            throw new Error(
              "start a live presenter session before launching the presenter browser",
            );
          }
          if (action === "close") {
            await rt.presenterBrowser.close();
            session.setBrowserStatus(false);
            rt.bus.publish(
              "presenter.browser",
              { open: false, by: "panel", message: "closed presenter browser window" },
              p.slug,
            );
            rt.presenter.publishCurrent("presenter browser closed");
            return { ok: true, open: false, state: session.snapshot() };
          }
          const cfg = rt.getConfig();
          let accentColor: string | undefined;
          try {
            accentColor = resolveBrand(cfg.root, cfg.brand).brand.colors.accent;
          } catch {
            // fallback accent
          }
          const launched = await rt.presenterBrowser.launch({
            root: cfg.root,
            appSlug: p.app.slug,
            appBaseUrl: p.app.baseUrl,
            session,
            manager: rt.presenter,
            accentColor,
            headless: body.headless === true,
            settleMaxMs: cfg.recording.settleMaxMs,
            onClosed: () => {
              if (rt.presenter.active() !== session) return;
              session.setBrowserStatus(false, "closed");
              rt.bus.publish(
                "presenter.browser",
                { open: false, unexpected: true, message: "presenter browser window closed" },
                p.slug,
              );
              rt.presenter.publishCurrent("presenter browser window closed");
            },
          });
          if (rt.presenter.active() !== session) {
            await rt.presenterBrowser.close();
            throw new Error("presenter session changed while launching browser");
          }
          rt.bus.publish(
            "presenter.browser",
            {
              open: true,
              url: launched.url,
              by: "panel",
              message: `opened presenter browser at ${launched.url}`,
            },
            p.slug,
          );
          rt.presenter.publishCurrent("presenter browser connected");
          return { ok: true, open: true, url: launched.url, state: session.snapshot() };
        });
      },
      "presenter-drive": (body) => {
        if (body.advance !== undefined && typeof body.advance !== "boolean") {
          throw new Error('"advance" must be a boolean');
        }
        return rt.presenter.withLock(async () => {
          const p = requireProject(body.project);
          const session = rt.presenter.active();
          if (!session || session.deck.project !== p.slug) {
            throw new Error("no active presenter session for this project");
          }
          if (!rt.presenterBrowser.isOpen()) {
            throw new Error("launch the presenter browser before driving cue steps");
          }
          if (session.snapshot().mode !== "drive") {
            throw new Error("switch to Drive mode before running cue steps automatically");
          }
          if (body.advance === true) {
            rt.presenter.navigate("next", { source: "driver" });
          }
          const driveResult = await rt.presenterBrowser.driveCurrentCue();
          const snap = session.snapshot();
          const driveMsg =
            driveResult.status === "blocked"
              ? `presenter drive blocked: ${driveResult.blockedReason}`
              : driveResult.status === "error"
                ? `presenter drive error: ${driveResult.error}`
                : `presenter drove ${driveResult.stepsExecuted} step(s) for ${snap.currentCue.id}`;
          rt.bus.publish(
            "presenter.drive",
            {
              cueId: snap.currentCue.id,
              status: driveResult.status,
              stepsExecuted: driveResult.stepsExecuted,
              message: driveMsg,
            },
            p.slug,
          );
          rt.presenter.publishCurrent(driveMsg);
          return { ok: true, driveResult, state: snap };
        });
      },
      "presenter-hotkeys": async (body) => {
        if (typeof body.enabled !== "boolean") {
          throw new Error('"enabled" must be a boolean');
        }
        const wantEnabled = body.enabled;
        return rt.presenter.withLock(async () => {
          const p = requireProject(body.project);
          const session = rt.presenter.active();
          if (!session || session.deck.project !== p.slug) {
            throw new Error("start a live presenter session before toggling global hotkeys");
          }
          if (!wantEnabled) {
            await rt.presenterHotkeys.stop();
            session.setHotkeysActive(false);
            rt.bus.publish(
              "presenter.hotkeys",
              { enabled: false, by: "panel", message: "stopped presenter global hotkeys" },
              p.slug,
            );
            rt.presenter.publishCurrent("presenter global hotkeys disabled");
            return { ok: true, enabled: false };
          }
          const support = hotkeySupportInfo();
          if (!support.available) {
            throw new Error(support.reason ?? "global hotkeys are unavailable on this platform");
          }
          const target = rt.presenterHotkeyTarget();
          if (!target) throw new Error("panel server is not running");
          await rt.presenterHotkeys.start({
            ...target,
            onUnexpectedExit: (code, sig) => {
              if (rt.presenter.active() !== session) return;
              session.setHotkeysActive(false);
              rt.bus.publish(
                "presenter.hotkeys",
                {
                  enabled: false,
                  unexpected: true,
                  code,
                  signal: sig,
                  message: `presenter global hotkey helper exited unexpectedly (${code ?? sig ?? "exit"})`,
                },
                p.slug,
              );
              rt.presenter.publishCurrent("presenter global hotkeys exited unexpectedly");
            },
          });
          // Re-verify session remained current across await
          if (rt.presenter.active() !== session) {
            await rt.presenterHotkeys.stop();
            throw new Error("presenter session changed while enabling hotkeys");
          }
          session.setHotkeysActive(true);
          rt.bus.publish(
            "presenter.hotkeys",
            { enabled: true, by: "panel", message: "started macOS presenter global hotkeys" },
            p.slug,
          );
          rt.presenter.publishCurrent("presenter global hotkeys enabled");
          return { ok: true, enabled: true, chords: support.chords };
        });
      },
      "presenter-polish": async (body, ctx) => {
        const p = requireProject(body.project);
        if (!rt.modelAccess) {
          throw new Error("no model access available in this session for cue-card polishing");
        }
        const sbV = parseStrictInt(body.storyboardVersion, "storyboardVersion");
        const voV = parseStrictInt(body.voVersion, "voVersion", { allowZero: true });
        const cfg = rt.getConfig();
        const aDir = appDir(cfg.root, p.app.slug);
        const deck = buildPresenterDeck(p.dir, {
          appDir: aDir,
          storyboardVersion: sbV,
          voVersion: voV,
          polishedCueVersion: 0,
          projectSlug: p.slug,
        });
        const sheet = await polishPresenterDeck(
          p.dir,
          deck,
          rt.modelAccess,
          cfg.improvise.models,
          ctx?.signal,
        );
        rt.bus.publish(
          "presenter.polished",
          {
            version: sheet.version,
            storyboardVersion: sheet.storyboardVersion,
            model: sheet.model,
            by: "panel",
            message: `polished presenter cue sheet v${sheet.version} (storyboard v${sheet.storyboardVersion})`,
          },
          p.slug,
        );
        return { ok: true, sheet };
      },
      "presenter-export": async (body) => {
        const p = requireProject(body.project);
        const sbV = parseStrictInt(body.storyboardVersion, "storyboardVersion");
        const voV = parseStrictInt(body.voVersion, "voVersion", { allowZero: true });
        const cueV = parseStrictInt(body.polishedCueVersion, "polishedCueVersion", {
          allowZero: true,
        });
        let formats: StorybookFormat[] = ["html", "md"];
        if (body.formats !== undefined) {
          if (!Array.isArray(body.formats) || body.formats.length === 0) {
            throw new Error('"formats" must be a non-empty array of "html" and/or "md"');
          }
          const valid: StorybookFormat[] = [];
          for (const f of body.formats) {
            if (f !== "html" && f !== "md") {
              throw new Error(`unknown storybook format "${String(f)}" (use "html" or "md")`);
            }
            valid.push(f);
          }
          formats = [...new Set(valid)];
        }
        const cfg = rt.getConfig();
        const aDir = appDir(cfg.root, p.app.slug);
        const deck = buildPresenterDeck(p.dir, {
          appDir: aDir,
          storyboardVersion: sbV,
          voVersion: voV,
          polishedCueVersion: cueV,
          projectSlug: p.slug,
        });
        let accentColor: string | undefined;
        try {
          const loaded = resolveBrand(cfg.root, cfg.brand);
          accentColor = loaded.brand.colors.accent;
        } catch {
          // fallback to default accent
        }
        const meta = await exportStorybook(p.dir, deck, {
          formats,
          appDir: aDir,
          accentColor,
        });
        const cap = rt.presenterCap(p.slug);
        const enriched = exportWithUrls(meta, p.slug, cap);
        rt.bus.publish(
          "presenter.exported",
          {
            id: meta.id,
            formats: meta.formats,
            storyboardVersion: meta.storyboardVersion,
            piiCount: meta.piiWarnings.length,
            by: "panel",
            message: `exported manual storybook ${meta.id} (${meta.formats.join(" + ")})`,
          },
          p.slug,
        );
        return { ok: true, export: enriched };
      },
    },
  };
}
