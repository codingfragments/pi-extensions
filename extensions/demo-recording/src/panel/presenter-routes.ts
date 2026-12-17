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
        const p = requireProject(body.project);
        const session = rt.presenter.active();
        if (!session || session.deck.project !== p.slug) {
          throw new Error("no active presenter session for this project");
        }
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
        const snap = rt.presenter.navigate(action as PresenterNavAction, {
          source,
          ...(sceneIndex !== undefined ? { sceneIndex } : {}),
          ...(globalCueIndex !== undefined ? { globalCueIndex } : {}),
          ...(body.mode !== undefined ? { mode: body.mode as PresenterMode } : {}),
          ...(body.overlays !== undefined ? { overlays: body.overlays as boolean } : {}),
          ...(body.autoProceed !== undefined ? { autoProceed: body.autoProceed as boolean } : {}),
          ...(typeof body.note === "string" ? { note: body.note } : {}),
        });
        return { ok: true, state: snap };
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
