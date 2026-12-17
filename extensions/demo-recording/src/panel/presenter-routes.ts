/**
 * Panel API routes for Manual Storybook & Presenter Deck (Item 36, R4-7).
 *
 * - `GET  /api/presenter-deck`    — compile `PresenterDeck` + list versions & stored exports
 * - `POST /api/presenter-polish`  — explicit optional LLM cue-card polish pass (stored vN)
 * - `POST /api/presenter-export`  — deterministic HTML and/or Markdown+assets zip export
 */

import { resolveBrand } from "../brand/brand.ts";
import { buildPresenterDeck } from "../presenter/model.ts";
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
import type { GetRoute, PostRoute } from "./server.ts";

function parseOptionalPosInt(v: unknown, name: string): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`"${name}" must be a positive integer`);
  return n;
}

function parseOptionalCueVersion(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error('"cues" must be a non-negative integer');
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
  const requireProject = () => {
    const p = rt.activeProject();
    if (!p) throw new Error("no active project");
    return p;
  };

  return {
    get: {
      "presenter-deck": (q) => {
        const p = requireProject();
        const sbVersions = storyboardVersions(p.dir);
        if (!sbVersions.length) {
          return {
            project: p.slug,
            deck: null,
            storyboardVersions: [],
            voVersions: voVersions(p.dir),
            polishedCueVersions: [],
            exports: [],
            canPolish: Boolean(rt.modelAccess),
          };
        }
        const sbV = parseOptionalPosInt(q.get("version"), "version");
        const voV = parseOptionalPosInt(q.get("vo"), "vo");
        const cueV = parseOptionalCueVersion(q.get("cues"));
        const deck = buildPresenterDeck(p.dir, {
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
        const p = requireProject();
        if (!rt.modelAccess) {
          throw new Error("no model access available in this session for cue-card polishing");
        }
        const sbV = parseOptionalPosInt(body.storyboardVersion, "storyboardVersion");
        const voV = parseOptionalPosInt(body.voVersion, "voVersion");
        const deck = buildPresenterDeck(p.dir, {
          storyboardVersion: sbV,
          voVersion: voV,
          polishedCueVersion: 0,
          projectSlug: p.slug,
        });
        const cfg = rt.getConfig();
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
        const p = requireProject();
        const sbV = parseOptionalPosInt(body.storyboardVersion, "storyboardVersion");
        const voV = parseOptionalPosInt(body.voVersion, "voVersion");
        const cueV = parseOptionalCueVersion(body.polishedCueVersion);
        let formats: StorybookFormat[] = ["html", "md"];
        if (Array.isArray(body.formats) && body.formats.length) {
          const valid: StorybookFormat[] = [];
          for (const f of body.formats) {
            if (f !== "html" && f !== "md") {
              throw new Error(`unknown storybook format "${String(f)}" (use "html" or "md")`);
            }
            valid.push(f);
          }
          formats = valid;
        }
        const deck = buildPresenterDeck(p.dir, {
          storyboardVersion: sbV,
          voVersion: voV,
          polishedCueVersion: cueV,
          projectSlug: p.slug,
        });
        const cfg = rt.getConfig();
        let accentColor: string | undefined;
        try {
          const loaded = resolveBrand(cfg.root, cfg.brand);
          accentColor = loaded.brand.colors.accent;
        } catch {
          // fallback to default accent
        }
        const meta = await exportStorybook(p.dir, deck, { formats, accentColor });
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
