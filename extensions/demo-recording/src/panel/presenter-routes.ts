/**
 * Panel API routes for Manual Storybook & Presenter Deck (Item 36, R4-7).
 *
 * - `GET  /api/presenter-deck`    — compile `PresenterDeck` + list versions & stored exports
 * - `POST /api/presenter-polish`  — explicit optional LLM cue-card polish pass (stored vN)
 * - `POST /api/presenter-export`  — deterministic HTML and/or Markdown+assets zip export
 */

import { resolveBrand } from "../brand/brand.ts";
import { PRESENTER_CAPTURE_BACKENDS, type PresenterCaptureBackend } from "../config.ts";
import type { CutRange } from "../edit/coupled.ts";
import { type SckCapability, probeSckCapabilityAsync } from "../presenter/capture-macos.ts";
import { hotkeySupportInfo } from "../presenter/hotkey-macos.ts";
import { hudSupportInfo } from "../presenter/hud-macos.ts";
import { cssBoxToQuartzRect } from "../presenter/macos-geometry.ts";
import { buildPresenterDeck, compatibleVoVersions } from "../presenter/model.ts";
import { listPolishedCueVersions, polishPresenterDeck } from "../presenter/polish.ts";
import { buildManualTakeEdit } from "../presenter/recorder.ts";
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

  let cachedCaptureSupport:
    | { at: number; value: { sck: SckCapability; hud: ReturnType<typeof hudSupportInfo> } }
    | undefined;
  let captureProbeInFlight = false;
  const getCaptureSupport = () => {
    const now = Date.now();
    const hud = hudSupportInfo();
    if (!cachedCaptureSupport) {
      // Never block GET /api/presenter-state synchronously: return immediate platform status and refresh async!
      cachedCaptureSupport = {
        at: 0,
        value: {
          sck: {
            available: process.platform === "darwin" && hud.available,
            screenRecordingGranted: false,
            ...(process.platform !== "darwin" ? { reason: "ScreenCaptureKit is macOS-only." } : {}),
          },
          hud,
        },
      };
    }
    if (!captureProbeInFlight && now - cachedCaptureSupport.at > 15_000) {
      captureProbeInFlight = true;
      void probeSckCapabilityAsync()
        .then((sck) => {
          cachedCaptureSupport = { at: Date.now(), value: { sck, hud: hudSupportInfo() } };
        })
        .catch(() => {})
        .finally(() => {
          captureProbeInFlight = false;
        });
    }
    return {
      ...cachedCaptureSupport.value,
      hudRunning: rt.presenterHud.isRunning(),
      ...(hudError ? { hudError } : {}),
    };
  };

  let hudOpGen = 0;
  let hudError: string | undefined;
  const invalidateHud = () => {
    hudOpGen += 1;
    rt.presenterHud.hide();
  };
  const updateFloatingHud = (
    payload: {
      box: { x: number; y: number; w: number; h: number };
      label: string;
      accent?: string;
    } | null,
  ) => {
    const myGen = ++hudOpGen;
    if (
      !payload ||
      !rt.presenterRecorder.isRecording() ||
      !rt.presenterBrowser.isHeaded() ||
      !hudSupportInfo().available
    ) {
      rt.presenterHud.hide();
      return;
    }
    void (async () => {
      try {
        const metrics = await rt.presenterBrowser.readWindowMetrics();
        if (hudOpGen !== myGen) return;
        if (!metrics || !rt.presenterRecorder.isRecording()) {
          rt.presenterHud.hide();
          return;
        }
        const rect = cssBoxToQuartzRect(payload.box, metrics);
        if (!rect) {
          rt.presenterHud.hide();
          return;
        }
        if (!rt.presenterHud.isRunning()) {
          await rt.presenterHud.start();
        }
        if (hudOpGen !== myGen) return;
        if (!rt.presenterRecorder.isRecording()) {
          rt.presenterHud.hide();
          return;
        }
        hudError = undefined;
        rt.presenterHud.show({
          rect,
          label: payload.label,
          ...(payload.accent ? { accent: payload.accent } : {}),
        });
      } catch (err) {
        if (hudOpGen === myGen) {
          hudError = err instanceof Error ? err.message : String(err);
        }
      }
    })();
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
        const captureSupport = getCaptureSupport();
        const session = rt.presenter.active();
        const port = rt.panelUrl ? new URL(rt.panelUrl).port : String(rt.getConfig().panelPort);
        const webhookEndpoint = `http://127.0.0.1:${port}/api/presenter-nav`;
        if (!p || !session || session.deck.project !== p.slug) {
          return {
            active: false,
            project: p?.slug ?? null,
            hotkeySupport: support,
            captureSupport,
            webhookEndpoint,
            recording: rt.presenterRecorder.status(),
          };
        }
        session.setHotkeysActive(rt.presenterHotkeys.isRunning());
        session.setBrowserStatus(rt.presenterBrowser.isOpen());
        return {
          ...session.snapshot(),
          hotkeySupport: support,
          captureSupport,
          webhookEndpoint,
          recording: rt.presenterRecorder.status(),
        };
      },
      "presenter-record-status": () => {
        const p = rt.activeProject();
        const session = rt.presenter.active();
        const activeForProject = Boolean(p && session && session.deck.project === p.slug);
        return {
          project: p?.slug ?? null,
          sessionActive: activeForProject,
          sessionRunId: activeForProject ? (session?.snapshot().runId ?? null) : null,
          recording: rt.presenterRecorder.status(),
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
          const prevSnap = session.snapshot();
          const prevGlobalCueIdx = prevSnap.globalCueIdx;
          const prevSceneId = prevSnap.currentScene.id;
          const snap = rt.presenter.navigate(action as PresenterNavAction, {
            source,
            ...(sceneIndex !== undefined ? { sceneIndex } : {}),
            ...(globalCueIndex !== undefined ? { globalCueIndex } : {}),
            ...(body.mode !== undefined ? { mode: body.mode as PresenterMode } : {}),
            ...(body.overlays !== undefined ? { overlays: body.overlays as boolean } : {}),
            ...(body.autoProceed !== undefined ? { autoProceed: body.autoProceed as boolean } : {}),
            ...(typeof body.note === "string" ? { note: body.note } : {}),
          });
          if (rt.presenterRecorder.isRecording()) {
            if (action === "mark_cut") {
              rt.presenterRecorder.recordCutMarker(
                snap.currentScene.id,
                typeof body.note === "string" ? body.note : undefined,
              );
            } else {
              if (snap.currentScene.id !== prevSceneId) {
                rt.presenterRecorder.recordScene(snap.currentScene.id, snap.currentScene.title);
              }
              if (snap.globalCueIdx !== prevGlobalCueIdx) {
                rt.presenterRecorder.recordCue(snap.currentScene.id, snap.currentCue);
              }
            }
          }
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
            if (rt.presenterRecorder.isBusy()) {
              await rt.presenterRecorder.abort("presenter browser closed").catch(() => {});
            }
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
          if (rt.presenterRecorder.isBusy()) {
            throw new Error(
              "stop the active manual recording before relaunching the presenter browser",
            );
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
            suppressDomOverlay: () => rt.presenterRecorder.isOverlaySuppressed(),
            isHudActive: () => rt.presenterRecorder.isRecording(),
            onHudOverlay: (payload) => updateFloatingHud(payload),
            onTargetBox: (sceneId, cue, box) => {
              rt.presenterRecorder.recordTargetBox(sceneId, cue, box);
            },
            onObserverAdvance: (nextSnap) => {
              if (!rt.presenterRecorder.isRecording()) return;
              rt.presenterRecorder.recordScene(
                nextSnap.currentScene.id,
                nextSnap.currentScene.title,
              );
              rt.presenterRecorder.recordCue(nextSnap.currentScene.id, nextSnap.currentCue);
            },
            onClosed: () => {
              if (rt.presenterRecorder.isRecording()) {
                void rt.presenterRecorder
                  .abort("presenter browser closed unexpectedly")
                  .then((aborted) => {
                    if (aborted) {
                      rt.bus.publish(
                        "presenter.recording",
                        {
                          ...rt.presenterRecorder.status(),
                          aborted: true,
                          message: "manual recording aborted: presenter browser window closed",
                        },
                        p.slug,
                      );
                    }
                  })
                  .catch(() => {});
              }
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
            const prevSceneId = session.snapshot().currentScene.id;
            const nextSnap = rt.presenter.navigate("next", { source: "driver" });
            if (rt.presenterRecorder.isRecording()) {
              if (nextSnap.currentScene.id !== prevSceneId) {
                rt.presenterRecorder.recordScene(
                  nextSnap.currentScene.id,
                  nextSnap.currentScene.title,
                );
              }
              rt.presenterRecorder.recordCue(nextSnap.currentScene.id, nextSnap.currentCue);
            }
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
      "presenter-record-start": (body) => {
        if (body.backend !== undefined) {
          if (
            typeof body.backend !== "string" ||
            !(PRESENTER_CAPTURE_BACKENDS as readonly string[]).includes(body.backend)
          ) {
            throw new Error(`"backend" must be one of ${PRESENTER_CAPTURE_BACKENDS.join(" | ")}`);
          }
        }
        for (const k of ["normalizeAudio", "showCursor", "captureAppAudio"] as const) {
          if (body[k] !== undefined && typeof body[k] !== "boolean") {
            throw new Error(`"${k}" must be a boolean`);
          }
        }
        let viewport: { width: number; height: number } | undefined;
        if (body.viewport !== undefined) {
          const vp = body.viewport as Record<string, unknown>;
          const w = parseStrictInt(vp?.width, "viewport.width");
          const h = parseStrictInt(vp?.height, "viewport.height");
          if (!w || !h || w < 320 || h < 240 || w > 3840 || h > 2160) {
            throw new Error('"viewport" must have width 320..3840 and height 240..2160');
          }
          viewport = { width: w, height: h };
        }
        let expectedRunId: string | undefined;
        if (body.runId !== undefined && body.runId !== null && body.runId !== "") {
          if (typeof body.runId !== "string" || !body.runId.trim()) {
            throw new Error('"runId" must be a non-empty string');
          }
          expectedRunId = body.runId.trim();
        }
        return rt.presenter.withLock(async () => {
          const p = requireProject(body.project);
          const session = rt.presenter.active();
          if (!session || session.deck.project !== p.slug) {
            throw new Error("start a live presenter session before recording");
          }
          if (expectedRunId && session.snapshot().runId !== expectedRunId) {
            throw new Error(
              `presenter session changed (expected "${expectedRunId}", active is "${session.snapshot().runId}")`,
            );
          }
          const page = rt.presenterBrowser.currentPage();
          if (!page) {
            throw new Error("launch the presenter browser before starting a manual recording");
          }
          const chromiumPid = rt.presenterBrowser.chromiumPid();
          const headed = rt.presenterBrowser.isHeaded();
          const status = await rt.presenterRecorder.start({
            projectDir: p.dir,
            session,
            page,
            config: rt.getConfig(),
            headed,
            ...(chromiumPid !== undefined ? { chromiumPid } : {}),
            readWindowMetrics: () => rt.presenterBrowser.readWindowMetrics(),
            prepareCleanCapture: () => rt.presenterBrowser.prepareCleanCapture(),
            onScroll: () => {
              void rt.presenterBrowser.syncOverlay({ recordGeometry: false }).catch(() => {});
            },
            onCaptureFailed: (failedTakeId, reason) => {
              invalidateHud();
              rt.bus.publish(
                "presenter.recording",
                {
                  ...rt.presenterRecorder.status(),
                  aborted: true,
                  error: reason,
                  message: `manual recording ${failedTakeId} aborted: ${reason}`,
                },
                p.slug,
              );
            },
            ...(body.backend ? { backend: body.backend as PresenterCaptureBackend } : {}),
            ...(body.normalizeAudio !== undefined
              ? { normalizeAudio: body.normalizeAudio as boolean }
              : {}),
            ...(body.showCursor !== undefined ? { showCursor: body.showCursor as boolean } : {}),
            ...(body.captureAppAudio !== undefined
              ? { captureAppAudio: body.captureAppAudio as boolean }
              : {}),
            ...(viewport ? { viewport } : {}),
          });
          // Resolve initial cue target geometry right away under overlay suppression (DOM stays 100% clean!).
          await rt.presenterBrowser.syncOverlay({ recordGeometry: true }).catch(() => {});
          // Revalidate that capture did not crash during initial overlay sync before publishing started!
          if (
            !rt.presenterRecorder.isRecording() ||
            rt.presenterRecorder.activeTakeId() !== status.takeId
          ) {
            throw new Error(
              `manual recording ${status.takeId ?? ""} failed immediately after start`,
            );
          }
          rt.bus.publish(
            "presenter.recording",
            {
              ...status,
              by: "panel",
              message: `started manual recording ${status.takeId} (${status.backend})`,
            },
            p.slug,
          );
          rt.presenter.publishCurrent(`recording ${status.takeId}`);
          return { ok: true, recording: status, state: session.snapshot() };
        });
      },
      "presenter-record-audio-chunk": (body) => {
        requireProject(body.project);
        const takeId = typeof body.takeId === "string" ? body.takeId.trim() : "";
        if (!/^take-\d{3,}$/.test(takeId)) {
          throw new Error('"takeId" must be a valid take id like "take-001"');
        }
        const seq = parseStrictInt(body.seq, "seq", { allowZero: true });
        if (seq === undefined) throw new Error('"seq" is required');
        if (typeof body.data !== "string" || !body.data.length) {
          throw new Error('"data" must be a non-empty base64 string');
        }
        const startedAtMs =
          typeof body.startedAtMs === "number" && Number.isFinite(body.startedAtMs)
            ? body.startedAtMs
            : undefined;
        const ack = rt.presenterRecorder.appendAudioChunk({
          takeId,
          seq,
          dataBase64: body.data,
          ...(typeof body.mimeType === "string" ? { mimeType: body.mimeType } : {}),
          ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        });
        return { ok: true, ...ack };
      },
      "presenter-record-stop": (body) => {
        let takeId: string | undefined;
        if (body.takeId !== undefined && body.takeId !== null && body.takeId !== "") {
          if (typeof body.takeId !== "string" || !/^take-\d{3,}$/.test(body.takeId.trim())) {
            throw new Error('"takeId" must be a valid take id like "take-001"');
          }
          takeId = body.takeId.trim();
        }
        if (body.abort !== undefined && typeof body.abort !== "boolean") {
          throw new Error('"abort" must be a boolean');
        }
        const wantAbort = body.abort === true;
        const abortReason =
          typeof body.reason === "string" && body.reason.trim()
            ? body.reason.trim().slice(0, 200)
            : "cancelled";
        return rt.presenter.withLock(async () => {
          const p = requireProject(body.project);
          try {
            // Validate takeId BEFORE hiding the active recording's floating HUD so a stale stop/abort
            // request can never dismiss a live recording's HUD!
            const activeTakeId = rt.presenterRecorder.activeTakeId();
            if (takeId && activeTakeId && takeId !== activeTakeId) {
              throw new Error(
                `${wantAbort ? "abort" : "stop"} request is for "${takeId}", but active recording is "${activeTakeId}"`,
              );
            }
            if (wantAbort) {
              const aborted = await rt.presenterRecorder.abort(abortReason, {
                ...(takeId ? { takeId } : {}),
              });
              if (aborted) invalidateHud();
              const curStatus = rt.presenterRecorder.status();
              if (aborted) {
                rt.bus.publish(
                  "presenter.recording",
                  {
                    ...curStatus,
                    aborted: true,
                    by: "panel",
                    message: `manual recording ${takeId ?? ""} cancelled (${abortReason})`.trim(),
                  },
                  p.slug,
                );
                if (rt.presenter.active()) {
                  rt.presenter.publishCurrent("recording cancelled");
                }
              }
              return { ok: true, aborted, recording: curStatus };
            }
            invalidateHud();
            const result = await rt.presenterRecorder.stop({
              ...(takeId ? { takeId } : {}),
              onProgress: (stage, detail) => {
                rt.bus.publish(
                  "presenter.recording",
                  {
                    state: "finalizing",
                    stage,
                    message: detail ?? `finalizing manual recording (${stage})`,
                  },
                  p.slug,
                );
              },
            });
            rt.bus.publish(
              "take.finished",
              {
                take: result.takeId,
                source: "manual",
                storyboardVersion: result.storyboardVersion,
                durationMs: result.durationMs,
                voVersion: result.voVersion,
                hasAudio: result.hasAudio,
                transcriptionStatus: result.transcriptionStatus,
                cutMarkers: result.cutMarkers.length,
                by: "panel",
                message: `manual recording ${result.takeId} ready (${(result.durationMs / 1000).toFixed(1)} s, VO v${result.voVersion})`,
              },
              p.slug,
            );
            rt.bus.publish(
              "presenter.recording",
              {
                state: "idle",
                finished: result,
                by: "panel",
                message: `saved manual take ${result.takeId} with recorded voice-over v${result.voVersion}`,
              },
              p.slug,
            );
            if (rt.presenter.active()) {
              rt.presenter.publishCurrent(`saved ${result.takeId}`);
            }
            return { ok: true, result, recording: rt.presenterRecorder.status() };
          } catch (err) {
            // Publish the recorder's ACTUAL status (never falsely publish "idle" on a rejected stale takeId!).
            rt.bus.publish(
              "presenter.recording",
              {
                ...rt.presenterRecorder.status(),
                error: err instanceof Error ? err.message : String(err),
                by: "panel",
                message: `manual recording stop failed: ${err instanceof Error ? err.message : String(err)}`,
              },
              p.slug,
            );
            throw err;
          }
        });
      },
      "presenter-record-build-edit": async (body) => {
        if (typeof body.project !== "string" || !body.project.trim()) {
          throw new Error('"project" is required');
        }
        const p = requireProject(body.project);
        const takeId = typeof body.take === "string" ? body.take.trim() : "";
        if (!/^take-\d{3,}$/.test(takeId)) {
          throw new Error('"take" must be a valid take id like "take-001"');
        }
        const voVersion =
          body.voVersion !== undefined ? parseStrictInt(body.voVersion, "voVersion") : undefined;
        if (body.renderDraft !== undefined && typeof body.renderDraft !== "boolean") {
          throw new Error('"renderDraft" must be a boolean');
        }
        const cuts: CutRange[] = [];
        if (body.cuts !== undefined) {
          if (!Array.isArray(body.cuts)) {
            throw new Error('"cuts" must be an array of { startMs, endMs, note? }');
          }
          for (const raw of body.cuts) {
            if (!raw || typeof raw !== "object") {
              throw new Error('each cut in "cuts" must be an object');
            }
            const c = raw as Record<string, unknown>;
            if (typeof c.startMs !== "number" || typeof c.endMs !== "number") {
              throw new Error('each cut requires numeric "startMs" and "endMs"');
            }
            cuts.push({
              startMs: c.startMs,
              endMs: c.endMs,
              ...(typeof c.note === "string" && c.note.trim() ? { note: c.note.trim() } : {}),
            });
          }
        }
        const res = await buildManualTakeEdit({
          projectDir: p.dir,
          config: rt.getConfig(),
          takeId,
          ...(voVersion !== undefined ? { voVersion } : {}),
          cuts,
          renderDraft: body.renderDraft !== false,
        });
        rt.bus.publish(
          "edit.finished",
          {
            take: res.takeId,
            voVersion: res.voVersion,
            timelineVersion: res.timelineVersion,
            coupled: true,
            cuts: res.cuts.length,
            durationMs: res.timeline.totals.fullMs,
            by: "panel",
            message: `built coupled edit v${res.timelineVersion} for ${res.takeId} (${(res.timeline.totals.fullMs / 1000).toFixed(1)} s, ${res.cuts.length} cut${res.cuts.length === 1 ? "" : "s"})`,
          },
          p.slug,
        );
        if (res.draft) {
          rt.bus.publish(
            "render.finished",
            {
              version: res.draft.version,
              kind: res.draft.kind,
              timelineVersion: res.timelineVersion,
              by: "panel",
              message: `draft render v${res.draft.version} ready for ${res.takeId}`,
            },
            p.slug,
          );
        }
        return { ok: true, ...res };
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
