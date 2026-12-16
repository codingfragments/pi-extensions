/**
 * Panel routes for the Render tab (S5 part 9, D59–D68): the render history
 * (with legacy renders), what a new render can use (gate, annotation versions,
 * brands), starting a render as a background engine job (no agent turn),
 * cancel, delete (files go, the record stays), open a variant's folder, and
 * "Use no annotations" for the Annotations tab.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { annotationVersions, readAnnotations, writeAnnotations } from "../annotations/file.ts";
import { logoBugStatus } from "../brand/assets.ts";
import { listBrands, loadBrandDir } from "../brand/brand.ts";
import { INTERACTIVE_MODES, type InteractiveMode } from "../config.ts";
import { listAnnotationDrafts, preferredAnnotationDraft } from "../drafts/annotations.ts";
import { findingsFor } from "../qa/findings.ts";
import { addIgnore, listIgnores, removeIgnore } from "../qa/ignores.ts";
import { confirmItem, qaBlocker, readQa } from "../qa/run.ts";
import type { IgnoreScope } from "../qa/types.ts";
import { buildInteractiveForRender } from "../render/interactive.ts";
import { type RenderRequest, finalBlocker, latestTimelineFor } from "../render/run.ts";
import {
  deleteRenderFiles,
  legacyRenders,
  listRenders,
  readRender,
  saveRecord,
  variantPresent,
  variantZip,
  withRenderLock,
} from "../render/store.ts";
import { PANEL_PREFIX } from "../roles.ts";
import type { Runtime } from "../runtime.ts";
import { startQa, startRender } from "../tools/render.ts";
import { openInBrowser } from "../util/open.ts";
import { recordInput } from "../workdir/inputs.ts";
import { appDir } from "../workdir/layout.ts";
import { STAGES, type Stage } from "../workdir/stages.ts";
import { isUsable } from "../workdir/stages.ts";
import { readState } from "../workdir/state.ts";
import type { GetRoute, PostRoute } from "./server.ts";

/** Deduplicates simultaneous on-demand interactive builds with reference-counted cancellation and single-publish semantics. */
interface InflightInteractive {
  controller: AbortController;
  waiters: number;
  promise: ReturnType<typeof buildInteractiveForRender>;
}
const inflightInteractive = new Map<string, InflightInteractive>();

export function rendersView(rt: Runtime) {
  const p = rt.activeProject();
  if (!p) return { project: null };
  const cfg = rt.getConfig();
  const state = readState(p.dir) ?? p.state;
  const accepted = state.accepted.render ?? {};
  const job = rt.jobs.latest("render");
  const draft = preferredAnnotationDraft(p.dir, state.line.annotations);
  return {
    project: p.slug,
    finalBlocker: finalBlocker(p.dir) ?? null,
    defaults: {
      brand: cfg.brand,
      // what a final render starts from (Config: render.*); the choice in the tab still wins for that render
      brands: cfg.render.brands.length ? cfg.render.brands : [cfg.brand],
      subtitles: cfg.render.subtitles,
      logoBug: cfg.render.logoBug,
      annotationTypes: cfg.render.annotationTypes,
      interactive: cfg.render.interactive,
      annotations: state.line.annotations ?? null,
      keepDrafts: cfg.render.keepDrafts,
    },
    brands: listBrands(cfg.root)
      .filter((b) => !b.error)
      .map((b) => ({
        name: b.name,
        builtin: b.builtin,
        logoBug: logoBugStatus(loadBrandDir(b.dir, b.builtin)),
      })),
    annotationVersions: annotationVersions(p.dir)
      .reverse()
      .map((v) => {
        const f = readAnnotations(p.dir, v);
        return {
          version: v,
          vo: f?.basedOn.vo ?? null,
          enabled: f?.items.filter((x) => x.enabled).length ?? 0,
          types: [...new Set(f?.items.filter((x) => x.enabled).map((x) => x.type) ?? [])],
          redactions: f?.items.filter((x) => x.enabled && x.type === "redact").length ?? 0,
          accepted: !!state.accepted.annotations?.[String(v)],
          usable: isUsable(p.dir, state.accepted, "annotations", v),
          onLine: state.line.annotations === v,
        };
      }),
    draft: draft ? { base: draft.base, changes: draft.changes } : null,
    drafts: listAnnotationDrafts(p.dir).map((d) => ({ base: d.base, changes: d.changes })),
    hasEdit: latestTimelineFor(p.dir) !== undefined,
    job: job ? { id: job.id, status: job.status, error: job.error ?? null } : null,
    renders: listRenders(p.dir).map((r) => ({
      ...r,
      accepted: !!accepted[String(r.version)],
      onLine: state.line.render === r.version,
      qaBlocker: qaBlocker(r) ?? null,
      variants: r.variants.map((v) => {
        const present = variantPresent(p.dir, v);
        // Size of every file (the table shows them per row).
        const f = v.files;
        const all = [
          f.full,
          f.fullSubtitled,
          f.vtt,
          f.callouts,
          f.poster,
          f.interactive,
          f.interactiveStandalone,
          f.interactiveZip,
          ...(f.scenes ?? []),
          ...(f.scenesSubtitled ?? []),
          ...(f.scenesVtt ?? []),
        ].filter((x): x is string => !!x);
        const sizes: Record<string, number> = {};
        let interactiveRev = 0;
        if (present)
          for (const rel of all) {
            const file = path.join(p.dir, v.dir, rel);
            if (fs.existsSync(file)) {
              const st = fs.statSync(file);
              sizes[rel] = st.size;
              if (
                rel === f.interactive ||
                rel === f.interactiveStandalone ||
                rel === f.interactiveZip
              ) {
                interactiveRev = Math.max(interactiveRev, Math.trunc(st.mtimeMs));
              }
            }
          }
        const interactiveBase =
          r.kind === "final" && r.status === "done" && !r.deleted && !r.pruned && present
            ? `/interactive/${rt.interactiveCap(p.slug)}/${encodeURIComponent(p.slug)}/v${r.version}/${encodeURIComponent(v.key)}`
            : undefined;
        return {
          ...v,
          present,
          sizes,
          ...(interactiveBase ? { interactiveBase } : {}),
          ...(interactiveRev > 0 ? { interactiveRev } : {}),
        };
      }),
    })),
    legacy: legacyRenders(p.dir),
  };
}

export function renderRoutes(rt: Runtime): {
  get: Record<string, GetRoute>;
  post: Record<string, PostRoute>;
} {
  const requireProject = () => rt.requireProject();
  return {
    get: {
      renders: () => rendersView(rt),
      /** ?version=N → the full QA report. */
      /** The checks of any stage version, one shape for every screen (Q1b). ("findings" is the Researcher's list.) */
      checks: (q) => {
        const p = requireProject();
        const stage = String(q.get("stage") ?? "");
        if (!(STAGES as readonly string[]).includes(stage))
          throw new Error(`unknown stage "${stage}" — one of ${STAGES.join(", ")}`);
        const version = Number(q.get("version"));
        if (!Number.isInteger(version) || version < 1) throw new Error('"version" is required');
        return findingsFor(p.dir, stage as Stage, version);
      },
      "render-qa": (q) => {
        const p = requireProject();
        const v = Number(q.get("version"));
        const rec = readRender(p.dir, v);
        if (!rec) throw new Error(`render v${v} does not exist`);
        return {
          version: v,
          summary: rec.qa,
          report: readQa(p.dir, v) ?? null,
          ignores: listIgnores(p.dir),
          blocker: qaBlocker(rec) ?? null,
        };
      },
    },
    post: {
      /** { kind, annotations?: number|null, fromDraft?, brands?, options?, confirmUnredacted? } → background job. */
      render: (body) => {
        const p = requireProject();
        const kind = body.kind === "final" ? "final" : "draft";
        const req: RenderRequest = {
          kind,
          ...(body.annotations === null
            ? { annotations: null }
            : typeof body.annotations === "number"
              ? { annotations: body.annotations }
              : {}),
          ...(body.fromDraft === true ? { fromDraft: true } : {}),
          ...(Array.isArray(body.brands) && body.brands.length
            ? { brands: body.brands.map(String) }
            : {}),
          ...(body.options && typeof body.options === "object"
            ? { options: body.options as RenderRequest["options"] }
            : {}),
          ...(body.confirmUnredacted === true ? { confirmUnredacted: true } : {}),
          by: "panel",
        };
        const job = startRender(rt, req);
        rt.bus.publish(
          "render.started",
          {
            job: job.id,
            kind,
            by: "panel",
            request: {
              annotations: req.annotations ?? "working line",
              fromDraft: !!req.fromDraft,
              brands: req.brands ?? "config",
              options: req.options ?? {},
              ...(req.confirmUnredacted ? { confirmUnredacted: true } : {}),
            },
            message: `${kind} render started · ${req.brands?.join(", ") ?? "default brand"}${req.fromDraft ? " · unsaved annotation changes" : req.annotations === null ? " · no annotations" : req.annotations !== undefined ? ` · annotations v${req.annotations}` : ""}`,
          },
          p.slug,
        );
        return { job: job.id };
      },
      "render-cancel": () => {
        const j = rt.jobs.running("render");
        if (j) j.controller.abort();
        return { cancelled: !!j };
      },
      /** Re-run QA of a final (background). */
      "render-qa-run": (body) => {
        const job = startQa(rt, Number(body.version), "panel");
        return { job: job.id };
      },
      /** Confirm a hard stop that is a leaking redaction: a reason (D73, D-QA-4). */
      "render-qa-confirm": (body) => {
        const p = requireProject();
        const v = Number(body.version);
        const rec = readRender(p.dir, v);
        if (!rec) throw new Error(`render v${v} does not exist`);
        const { report, summary } = confirmItem(
          p.dir,
          v,
          String(body.id ?? ""),
          String(body.reason ?? ""),
        );
        rec.qa = summary;
        saveRecord(p.dir, rec);
        const it = report.items.find((x) => x.id === body.id);
        recordInput(p.dir, {
          stage: "render",
          version: v,
          source: "panel",
          kind: "review",
          text: `QA of render v${v}: confirmed "${it?.message}" — ${String(body.reason)}`,
        });
        rt.bus.publish(
          "render.qa",
          {
            version: v,
            status: summary.status,
            item: it
              ? {
                  id: it.id,
                  check: it.check,
                  message: it.message,
                  ...(it.atMs !== undefined ? { atMs: it.atMs } : {}),
                }
              : body.id,
            reason: String(body.reason),
            message: `render v${v}: confirmed ${String(body.id)} — QA now ${summary.status}`,
          },
          p.slug,
        );
        return { summary, blocker: qaBlocker(rec) ?? null };
      },
      /**
       * Leave a finding alone, with a scope and a reason (P1a Q2): it is remembered, covers the finding in every later
       * render of the same content, and ends when that content changes.
       */
      "render-qa-ignore": (body) => {
        const p = requireProject();
        const v = Number(body.version);
        const { ignore, summary } = addIgnore(p.dir, {
          version: v,
          itemId: String(body.id ?? ""),
          scope: body.scope as IgnoreScope,
          reason: String(body.reason ?? ""),
          by: "panel",
          config: rt.getConfig(),
        });
        const rec = readRender(p.dir, v);
        const what = `${ignore.check}${ignore.kind ? `/${ignore.kind}` : ""}${ignore.scene ? ` in ${ignore.scene}` : ""}`;
        recordInput(p.dir, {
          stage: "render",
          version: v,
          source: "panel",
          kind: "review",
          text: `QA of render v${v}: ignoring ${what} (${ignore.scope}): ${ignore.reason}`,
        });
        rt.bus.publish(
          "render.qa",
          {
            version: v,
            status: summary.status,
            ignore: ignore.id,
            message: `render v${v}: ignored ${ignore.id} (${ignore.scope}, ${what}) — QA now ${summary.status}`,
          },
          p.slug,
        );
        rt.tellAgent(
          `${PANEL_PREFIX} The user decided to leave this QA finding alone (${ignore.scope}: ${what}): "${ignore.reason}". It is in the project's QA decisions; do not raise it again or ask about it.`,
        );
        return { ignore, summary, blocker: rec ? (qaBlocker(rec) ?? null) : null };
      },
      /** Stop ignoring (P1a Q2). */
      "render-qa-unignore": (body) => {
        const p = requireProject();
        const { removed, summary } = removeIgnore(
          p.dir,
          String(body.ignore ?? ""),
          body.version === undefined ? undefined : Number(body.version),
          new Date(),
          rt.getConfig(),
        );
        rt.bus.publish(
          "render.qa",
          {
            ignore: removed.id,
            ...(summary ? { status: summary.status } : {}),
            message: `stopped ignoring ${removed.id} (${removed.check}${removed.scene ? ` in ${removed.scene}` : ""})`,
          },
          p.slug,
        );
        return { removed, ...(summary ? { summary } : {}) };
      },
      /** Delete a render's files (D64); the record stays as "deleted". Accepted finals need confirmAccepted. */
      "render-delete": async (body) => {
        const p = requireProject();
        const v = Number(body.version);
        const bytes = await withRenderLock(p.dir, v, () => {
          const rec = readRender(p.dir, v);
          if (!rec) throw new Error(`render v${v} does not exist`);
          const state = readState(p.dir) ?? p.state;
          if (state.accepted.render?.[String(v)] && body.confirmAccepted !== true)
            throw new Error(
              `render v${v} is the approved deliverable — confirm to delete its files anyway`,
            );
          return deleteRenderFiles(p.dir, v, "deleted");
        });
        const rec = readRender(p.dir, v);
        recordInput(p.dir, {
          stage: "render",
          version: v,
          source: "panel",
          kind: "review",
          text: `deleted the files of ${rec?.kind ?? "final"} render v${v} (${(bytes / 1e6).toFixed(1)} MB)`,
        });
        rt.bus.publish(
          "render.deleted",
          {
            version: v,
            bytes,
            message: `render v${v}: files deleted (${(bytes / 1e6).toFixed(1)} MB freed)`,
          },
          p.slug,
        );
        return { deleted: v, bytes };
      },
      /** { version, variant?, mode? } → build interactive walkthrough HTML/zip on demand for a completed final render (no MP4 re-encode). */
      "render-interactive": async (body, ctx) => {
        const p = requireProject();
        const cfg = rt.getConfig();
        if (
          typeof body.version !== "number" ||
          !Number.isInteger(body.version) ||
          body.version < 1
        ) {
          throw new Error('"version" must be a positive integer');
        }
        const v = body.version;
        let mode: Exclude<InteractiveMode, "none">;
        if (body.mode === undefined) {
          mode = "both";
        } else if (
          typeof body.mode !== "string" ||
          body.mode === "none" ||
          !(INTERACTIVE_MODES as readonly string[]).includes(body.mode)
        ) {
          throw new Error('"mode" must be one of bundle, standalone, both');
        } else {
          mode = body.mode as Exclude<InteractiveMode, "none">;
        }
        let variantKey: string | undefined;
        if (body.variant !== undefined) {
          if (typeof body.variant !== "string" || !body.variant.trim()) {
            throw new Error('"variant" must be a non-empty string when provided');
          }
          variantKey = body.variant.trim();
        }
        const inflightKey = `${p.dir}\0${v}\0${variantKey ?? "*"}\0${mode}`;
        let entry = inflightInteractive.get(inflightKey);
        if (!entry) {
          const controller = new AbortController();
          const job = `interactive-v${v}-${crypto.randomUUID().slice(0, 8)}`;
          const promise = buildInteractiveForRender({
            projectDir: p.dir,
            appDir: appDir(cfg.root, p.app.slug),
            config: cfg,
            version: v,
            ...(variantKey ? { variantKey } : {}),
            mode,
            signal: controller.signal,
            onProgress: (prog) => {
              rt.bus.publish(
                "interactive.progress",
                {
                  job,
                  version: v,
                  mode,
                  done: prog.done,
                  total: prog.total,
                  label: prog.label,
                  message: `render v${v} interactive (${prog.done}/${prog.total}): ${prog.label}`,
                },
                p.slug,
              );
            },
          })
            .then((results) => {
              rt.bus.publish(
                "render.interactive",
                {
                  job,
                  version: v,
                  mode,
                  by: "panel",
                  variants: results.map((r) => r.variantKey),
                  message: `render v${v}: built interactive (${mode}) for ${results.map((r) => r.variantKey).join(", ")}`,
                },
                p.slug,
              );
              return results;
            })
            .catch((err: Error) => {
              rt.bus.publish(
                "interactive.failed",
                {
                  job,
                  version: v,
                  mode,
                  by: "panel",
                  status: "failed",
                  message: `render v${v}: interactive failed — ${err.message}`,
                },
                p.slug,
              );
              throw err;
            })
            .finally(() => {
              if (inflightInteractive.get(inflightKey) === entry) {
                inflightInteractive.delete(inflightKey);
              }
            });
          entry = { controller, waiters: 0, promise };
          inflightInteractive.set(inflightKey, entry);
        }
        entry.waiters += 1;
        let released = false;
        const release = (abortIfEmpty: boolean) => {
          if (released || !entry) return;
          released = true;
          entry.waiters = Math.max(0, entry.waiters - 1);
          if (abortIfEmpty && entry.waiters === 0) {
            if (inflightInteractive.get(inflightKey) === entry) {
              inflightInteractive.delete(inflightKey);
            }
            entry.controller.abort();
          }
        };
        const onAbort = () => release(true);
        ctx?.signal?.addEventListener("abort", onAbort, { once: true });
        try {
          const results = await entry.promise;
          return { version: v, mode, results };
        } finally {
          ctx?.signal?.removeEventListener("abort", onAbort);
          release(false);
        }
      },
      /** { version, variant } → one zip with everything of the variant (built once, cached). */
      "render-zip": async (body) => {
        const p = requireProject();
        const v = Number(body.version);
        const rec = readRender(p.dir, v);
        if (!rec) throw new Error(`render v${v} does not exist`);
        const variant = rec.variants.find((x) => x.key === body.variant);
        if (!variant) throw new Error(`render v${v} has no variant "${String(body.variant)}"`);
        const z = await variantZip(p.dir, rec, variant);
        if (z.built)
          rt.bus.publish(
            "render.zipped",
            {
              version: v,
              variant: variant.key,
              bytes: z.bytes,
              message: `zip of render v${v} ${variant.key} (${(z.bytes / 1e6).toFixed(1)} MB)`,
            },
            p.slug,
          );
        return { zip: z.rel.split(path.sep).join("/"), bytes: z.bytes };
      },
      /** Open a variant's folder in the file manager. */
      "render-open": (body) => {
        const p = requireProject();
        const v = Number(body.version);
        const rec = readRender(p.dir, v);
        const variant = rec?.variants.find((x) => x.key === body.variant) ?? rec?.variants[0];
        const dir = variant
          ? path.join(p.dir, variant.dir)
          : typeof body.dir === "string"
            ? path.join(p.dir, body.dir)
            : undefined;
        if (!dir || !dir.startsWith(p.dir) || !fs.existsSync(dir))
          throw new Error("no files for that render");
        return { opened: openInBrowser(dir), dir };
      },
      /** "Use no annotations" (D66): an empty annotation version for the working line's VO, to accept like any other. */
      "annotations-empty": () => {
        const p = requireProject();
        const state = readState(p.dir) ?? p.state;
        if (state.line.vo === undefined) throw new Error("approve a voice-over first");
        const tv = latestTimelineFor(p.dir, state.line.vo);
        if (tv === undefined) throw new Error(`run the sync edit for VO v${state.line.vo} first`);
        const t = JSON.parse(
          fs.readFileSync(path.join(p.dir, "edit", `timeline.v${tv}.json`), "utf8"),
        ) as { take: string };
        const stored = writeAnnotations(p.dir, {
          basedOn: { vo: state.line.vo },
          take: t.take,
          by: "user (no annotations)",
          items: [],
        });
        rt.bus.publish(
          "annotations.updated",
          {
            version: stored.version,
            message: `annotations v${stored.version}: no annotations (approve it to render a plain final)`,
          },
          p.slug,
        );
        return { version: stored.version };
      },
    },
  };
}
