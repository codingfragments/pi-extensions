/**
 * Panel API routes for Manual Storybook & Presenter Deck (Item 36, R4-7).
 *
 * - `GET  /api/presenter-deck`    — compile `PresenterDeck` + list versions & stored exports
 * - `POST /api/presenter-polish`  — explicit optional LLM cue-card polish pass (stored vN)
 * - `POST /api/presenter-export`  — deterministic HTML and/or Markdown+assets zip export
 */

import { resolveBrand } from "../brand/brand.ts";
import { buildPresenterDeck, compatibleVoVersions } from "../presenter/model.ts";
import { listPolishedCueVersions, polishPresenterDeck } from "../presenter/polish.ts";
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
  if (v === undefined || v === null || v === "") return undefined;
  let n: number;
  if (typeof v === "number") {
    n = v;
  } else if (typeof v === "string") {
    const s = v.trim();
    const re = opts.allowZero ? NON_NEG_INT_RE : POS_INT_RE;
    if (!re.test(s)) {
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
        const sbV = parseStrictInt(q.get("version"), "version");
        const voV = parseStrictInt(q.get("vo"), "vo", { allowZero: true });
        const cueV = parseStrictInt(q.get("cues"), "cues", { allowZero: true });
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
    },
    post: {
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
