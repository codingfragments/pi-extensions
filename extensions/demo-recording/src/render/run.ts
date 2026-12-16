/**
 * The Render stage's engine (S5 part 9, D59–D68): plan a render (gate, inputs,
 * annotation selection, variants) and run it as one render version.
 *
 *   draft  any annotation version (or the panel's unsaved draft, or none yet);
 *          full video only, 960×540, fast preset, a DRAFT corner tag
 *   final  an accepted, usable annotation version; full + scenes + sidecars at
 *          output size; qa = null until part 10
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { annotationVersions, readAnnotations } from "../annotations/file.ts";
import {
  ANNOTATION_TYPES,
  type AnnotationFile,
  type AnnotationType,
} from "../annotations/types.ts";
import { effectiveBrand, resolveBrand } from "../brand/brand.ts";
import { type DemoRecConfig, INTERACTIVE_MODES, type InteractiveMode } from "../config.ts";
import { preferredAnnotationDraft, readAnnotationDraft } from "../drafts/annotations.ts";
import { type CutResult, renderCut } from "../edit/pipeline.ts";
import type { Timeline } from "../edit/timeline.ts";
import { runQaSafe } from "../qa/run.ts";
import { isUsable } from "../workdir/stages.ts";
import { readState } from "../workdir/state.ts";
import { listVersions } from "../workdir/versioning.ts";
import { buildInteractiveIntoVariant } from "./interactive.ts";
import { writeSidecars } from "./sidecars.ts";
import {
  type RenderKind,
  type RenderOptionsRec,
  type RenderRecord,
  type RenderVariantRec,
  dirBytes,
  listRenders,
  pruneDrafts,
  renderNames,
  saveRecord,
  startRecord,
  updateRenderRecord,
  variantName,
  variantPresent,
  versionDir,
  withRenderLock,
} from "./store.ts";

/** Bump when render output changes for the same inputs, so older variants aren't reused. */
export const RENDER_REVISION = "r3";

export const DRAFT_SIZE = { width: 960, height: 540 };
export const DRAFT_ENCODE = { preset: "veryfast", crf: 26 };

export interface RenderRequest {
  kind: RenderKind;
  /** Annotation version (default: the working line's; drafts fall back to the newest for the VO). null = none (drafts only). */
  annotations?: number | null;
  /** Use the panel's unsaved annotation draft (drafts only). */
  fromDraft?: boolean;
  /** Explicit timeline (the sync edit passes its new one). */
  timeline?: number;
  brands?: string[];
  options?: Partial<RenderOptionsRec>;
  /** Required when enabled redactions would be left out (D66). */
  confirmUnredacted?: boolean;
  /** Skip the automatic QA of a final (tests). */
  skipQa?: boolean;
  by: RenderRecord["by"];
  /** Optional Autopilot lease ID that authorized this agent render (never set on manual/panel renders). */
  autopilotLeaseId?: string;
}

export interface RenderPlan {
  kind: RenderKind;
  annotationVersion?: number;
  fromDraft: boolean;
  /** Filtered to what this render includes. */
  file?: AnnotationFile;
  included: number;
  timelineVersion: number;
  timeline: Timeline;
  brands: string[];
  /** The configured default brand was not found and the built-in neutral is used instead (never set for brands someone chose). */
  brandFallback?: { wanted: string; used: string };
  options: RenderOptionsRec;
  size: { width: number; height: number };
}

const readTimeline = (projectDir: string, v: number) =>
  JSON.parse(
    fs.readFileSync(path.join(projectDir, "edit", `timeline.v${v}.json`), "utf8"),
  ) as Timeline;

/** The newest timeline for a voice-over version. */
export function latestTimelineFor(projectDir: string, vo?: number): number | undefined {
  for (const v of listVersions(path.join(projectDir, "edit"), "timeline.v", ".json").reverse())
    if (vo === undefined || readTimeline(projectDir, v).voVersion === vo) return v;
  return undefined;
}

export function normalizeOptions(
  o: Partial<RenderOptionsRec> | undefined,
  /** What a field the request leaves out starts from (a final: the config's `render` section). */
  defaults?: {
    subtitles?: boolean;
    logoBug?: boolean;
    annotationTypes?: "all" | string[];
    interactive?: InteractiveMode;
  },
): RenderOptionsRec {
  const t =
    o?.annotationTypes ?? (defaults?.annotationTypes as RenderOptionsRec["annotationTypes"]);
  if (
    t !== undefined &&
    t !== "all" &&
    (!Array.isArray(t) || t.some((x) => !ANNOTATION_TYPES.includes(x)))
  )
    throw new Error(`annotationTypes must be "all" or a list of ${ANNOTATION_TYPES.join(", ")}`);
  const interactiveRaw = o?.interactive ?? defaults?.interactive;
  if (
    interactiveRaw !== undefined &&
    !(INTERACTIVE_MODES as readonly string[]).includes(interactiveRaw)
  ) {
    throw new Error(`interactive must be one of ${INTERACTIVE_MODES.join(" | ")}`);
  }
  const interactive = (interactiveRaw as InteractiveMode | undefined) ?? "none";
  return {
    annotationTypes: t === undefined ? "all" : Array.isArray(t) ? [...new Set(t)].sort() : "all",
    subtitles: (o?.subtitles ?? defaults?.subtitles) === true,
    logoBug: (o?.logoBug ?? defaults?.logoBug) !== false,
    ...(interactive !== "none" ? { interactive } : {}),
  };
}

/** What a final render uses when nobody chooses (Config render.*), in a sentence the Director can say. */
export function renderDefaultsWords(config: DemoRecConfig): string {
  const r = config.render;
  const brands = r.brands.length ? r.brands : [config.brand];
  return `a final render uses ${brands.length > 1 ? `the brands ${brands.join(", ")} (one variant each)` : `the brand ${brands[0]}`}, ${r.subtitles ? "with burned-in subtitles" : "no burned-in subtitles"}, the logo bug ${r.logoBug ? "on" : "off"}, ${r.annotationTypes === "all" ? "all annotation types" : `only ${r.annotationTypes.join(", ")}`}`;
}

/** Why a final render isn't possible right now (undefined = it is). */
export function finalBlocker(projectDir: string, annotations?: number | null): string | undefined {
  const state = readState(projectDir);
  if (!state) return "project state missing";
  const v = annotations ?? state.line.annotations;
  if (v === undefined || v === null)
    return "a final render needs an approved annotation version — approve one in the Annotations tab (or “Use no annotations” there)";
  if (!state.accepted.annotations?.[String(v)])
    return `annotations v${v} are not approved — approve them in the Annotations tab first`;
  if (!isUsable(projectDir, state.accepted, "annotations", v))
    return `annotations v${v} can't be used: an earlier stage of its line is no longer approved`;
  return undefined;
}

export function planRender(
  projectDir: string,
  config: DemoRecConfig,
  req: RenderRequest,
): RenderPlan {
  const state = readState(projectDir);
  if (!state) throw new Error("project state missing");
  // a FINAL starts from the config's choices; a draft is always the quick, plain one
  const options = normalizeOptions(req.options, req.kind === "final" ? config.render : undefined);
  let file: AnnotationFile | undefined;
  let annotationVersion: number | undefined;
  const fromDraft = req.kind === "draft" && req.fromDraft === true;
  if (req.kind === "final") {
    if (req.fromDraft)
      throw new Error(
        "a final can't be rendered from unsaved changes — save them as a version and approve it",
      );
    const why = finalBlocker(projectDir, req.annotations);
    if (why) throw new Error(why);
    annotationVersion = (req.annotations ?? state.line.annotations) as number;
    file = readAnnotations(projectDir, annotationVersion);
  } else if (fromDraft) {
    // the draft of the version asked for, else the one on the line's version, else the latest edited
    const d =
      req.annotations !== undefined && req.annotations !== null
        ? readAnnotationDraft(projectDir, req.annotations)
        : preferredAnnotationDraft(projectDir, state.line.annotations);
    if (!d?.changes) throw new Error("there are no unsaved annotation changes to render");
    annotationVersion = d.base;
    file = d.file;
  } else if (req.annotations !== null) {
    annotationVersion = req.annotations ?? state.line.annotations;
    if (annotationVersion === undefined) {
      // A draft follows the newest annotations for the VO it renders (none yet right after an edit).
      const vo =
        req.timeline !== undefined
          ? readTimeline(projectDir, req.timeline).voVersion
          : state.line.vo;
      annotationVersion = annotationVersions(projectDir)
        .reverse()
        .find((v) => readAnnotations(projectDir, v)?.basedOn.vo === vo);
    }
    if (annotationVersion !== undefined) {
      file = readAnnotations(projectDir, annotationVersion);
      if (!file) throw new Error(`annotations v${annotationVersion} do not exist`);
    }
  }
  const timelineVersion =
    req.timeline ?? latestTimelineFor(projectDir, file ? file.basedOn.vo : state.line.vo);
  if (timelineVersion === undefined)
    throw new Error(
      file
        ? `no edit for VO v${file.basedOn.vo} yet — run the sync edit first`
        : "no edit yet — run the sync edit first",
    );
  const timeline = readTimeline(projectDir, timelineVersion);
  if (file && file.take !== timeline.take)
    throw new Error(
      `annotations v${annotationVersion} are for ${file.take}, the edit uses ${timeline.take}`,
    );
  // Annotation selection (D66): enabled items of the included types.
  let included = 0;
  if (file) {
    const keep = (t: AnnotationType) =>
      options.annotationTypes === "all" || options.annotationTypes.includes(t);
    const leftOutRedactions = file.items.filter(
      (it) => it.enabled && it.type === "redact" && !keep(it.type),
    ).length;
    if (leftOutRedactions && !req.confirmUnredacted)
      throw new Error(
        `this render would leave out ${leftOutRedactions} enabled redaction(s) — it shows what was redacted. Confirm to render anyway.`,
      );
    file = { ...file, items: file.items.filter((it) => it.enabled && keep(it.type)) };
    included = file.items.length;
  }
  // a brand someone chose must exist (fail fast, clearly); the CONFIGURED default falls back to neutral and says so
  const chosen = req.brands?.length
    ? req.brands
    : req.kind === "final" && config.render.brands.length
      ? config.render.brands
      : undefined;
  const fallback = chosen ? undefined : effectiveBrand(config.root, config.brand);
  const brands = [...new Set(chosen ?? [(fallback as { name: string }).name])];
  for (const b of brands) resolveBrand(config.root, b);
  return {
    kind: req.kind,
    ...(annotationVersion !== undefined ? { annotationVersion } : {}),
    fromDraft,
    ...(file ? { file } : {}),
    included,
    timelineVersion,
    timeline,
    brands,
    ...(fallback?.fellBackFrom
      ? { brandFallback: { wanted: fallback.fellBackFrom, used: fallback.name } }
      : {}),
    options,
    size: req.kind === "draft" ? DRAFT_SIZE : config.output,
  };
}

/** What a variant's VIDEO is made of: equal keys reuse identical MP4 files (D68); interactive HTML is built post-render without busting video reuse. */
export function reuseKey(plan: RenderPlan, brand: string, fps: number): string {
  const videoOpts = {
    annotationTypes: plan.options.annotationTypes,
    subtitles: plan.options.subtitles,
    logoBug: plan.options.logoBug,
  };
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        plan.kind,
        plan.timelineVersion,
        plan.timeline.take,
        plan.file?.items ?? [],
        brand,
        videoOpts,
        plan.size,
        [], // was the render overrides (retired, Q7); kept so the keys of variants made before stay the same
        fps,
        RENDER_REVISION,
      ]),
    )
    .digest("hex")
    .slice(0, 24);
}

/** Hard-link a variant folder (copy if linking fails), renaming its files from one base to another. Excludes interactive/ and interactive.zip so reused videos never carry stale interactive pages. */
function linkTree(
  from: string,
  to: string,
  rename: (name: string) => string = (n) => n,
  rootLevel = true,
): void {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (rootLevel && (e.name === "interactive" || e.name === "interactive.zip")) continue;
    const a = path.join(from, e.name);
    const b = path.join(to, e.isDirectory() ? e.name : rename(e.name));
    if (e.isDirectory()) linkTree(a, b, rename, false);
    else
      try {
        fs.linkSync(a, b);
      } catch {
        fs.copyFileSync(a, b);
      }
  }
}

export async function runRender(o: {
  projectDir: string;
  appDir?: string;
  config: DemoRecConfig;
  request: RenderRequest;
  signal?: AbortSignal;
  onProgress?: (p: { done: number; total: number; label: string }) => void;
}): Promise<RenderRecord> {
  const plan = planRender(o.projectDir, o.config, o.request);
  const rec = startRecord(o.projectDir, {
    kind: plan.kind,
    basedOn: plan.annotationVersion !== undefined ? { annotations: plan.annotationVersion } : {},
    ...(plan.fromDraft ? { fromDraft: true } : {}),
    timeline: plan.timelineVersion,
    voVersion: plan.timeline.voVersion,
    take: plan.timeline.take,
    by: o.request.by,
    options: plan.options,
    brands: plan.brands,
    size: plan.size,
  });
  const earlier = listRenders(o.projectDir).filter(
    (r) => r.version !== rec.version && r.status === "done" && !r.deleted && !r.pruned,
  );
  try {
    for (const [bi, brand] of plan.brands.entries()) {
      const key = variantName(brand, plan.options);
      const names = renderNames(path.basename(o.projectDir), plan.kind, rec.version, key);
      const rel = path.join("render", `v${rec.version}`, key);
      const dir = path.join(o.projectDir, rel);
      const rk = reuseKey(plan, brand, o.config.fps);
      const same = earlier
        .flatMap((r) => r.variants.map((v) => ({ r, v })))
        .find(({ v }) => v.reuseKey === rk && variantPresent(o.projectDir, v));
      let variant: RenderVariantRec;
      if (same) {
        o.onProgress?.({
          done: bi,
          total: plan.brands.length,
          label: `${key}: reusing render v${same.r.version}`,
        });
        const oldBase = renderNames(
          path.basename(o.projectDir),
          same.r.kind,
          same.r.version,
          same.v.key,
        ).base;
        const rn = (n: string) =>
          n.startsWith(oldBase) ? names.base + n.slice(oldBase.length) : n;
        linkTree(path.join(o.projectDir, same.v.dir), dir, rn);
        const f = same.v.files;
        variant = {
          ...same.v,
          key,
          dir: rel,
          reusedFrom: same.r.version,
          files: {
            full: rn(f.full),
            scenes: f.scenes.map((x) => path.join(path.dirname(x), rn(path.basename(x)))),
            ...(f.fullSubtitled ? { fullSubtitled: rn(f.fullSubtitled) } : {}),
            ...(f.scenesSubtitled
              ? {
                  scenesSubtitled: f.scenesSubtitled.map((x) =>
                    path.join(path.dirname(x), rn(path.basename(x))),
                  ),
                }
              : {}),
            ...(f.vtt ? { vtt: rn(f.vtt) } : {}),
            ...(f.scenesVtt
              ? {
                  scenesVtt: f.scenesVtt.map((x) =>
                    path.join(path.dirname(x), rn(path.basename(x))),
                  ),
                }
              : {}),
            ...(f.callouts ? { callouts: rn(f.callouts) } : {}),
            ...(f.poster ? { poster: rn(f.poster) } : {}),
          },
        };
      } else {
        const cut: CutResult = await renderCut({
          projectDir: o.projectDir,
          config: o.config,
          timelineVersion: plan.timelineVersion,
          cut: {
            brand,
            ...(plan.file ? { annotations: plan.file } : {}),
            size: plan.size,
            scenes: plan.kind === "final",
            logoBug: plan.options.logoBug,
            ...(plan.kind === "draft" ? { encode: DRAFT_ENCODE, stamp: "draft" as const } : {}),
            outDir: dir,
            names: { full: names.full, scene: (id) => names.scene(id) },
          },
          ...(o.signal ? { signal: o.signal } : {}),
          onProgress: (p) =>
            o.onProgress?.({
              done: bi + p.done / Math.max(1, p.total),
              total: plan.brands.length,
              // several brands: say which one (the percentage in the label is of this brand's cut)
              label:
                plan.brands.length > 1
                  ? `brand ${bi + 1} of ${plan.brands.length}: ${p.label}`
                  : p.label,
            }),
        });
        const side = await writeSidecars({
          projectDir: o.projectDir,
          config: o.config,
          cut,
          plan,
          brand,
          dir,
          names,
          ...(o.signal ? { signal: o.signal } : {}),
        });
        variant = {
          key,
          brand,
          dir: rel,
          files: {
            full: names.full,
            scenes: cut.scenes.map((s) => path.relative(dir, s.file)),
            ...side.files,
          },
          bytes: 0,
          durationSec: cut.full.durationSec,
          timing: { titleMs: cut.titleMs, sceneStart: cut.sceneStart, itemStart: cut.itemStart },
          reuseKey: rk,
          ...(cut.annotations?.warnings.length || side.warnings.length
            ? { warnings: [...(cut.annotations?.warnings ?? []), ...side.warnings] }
            : {}),
        };
      }
      if (plan.brandFallback && brand === plan.brandFallback.used)
        variant.warnings = [
          `the configured brand "${plan.brandFallback.wanted}" was not found under ${path.join(o.config.root, "brands")}: rendered with ${plan.brandFallback.used}`,
          ...(variant.warnings ?? []),
        ];
      // Build interactive HTML walkthrough deliverable(s) for finals when requested (item 34).
      const iMode = plan.kind === "final" ? (plan.options.interactive ?? "none") : "none";
      if (iMode !== "none") {
        o.onProgress?.({
          done: bi + 0.95,
          total: plan.brands.length,
          label: `${key}: building interactive walkthrough (${iMode})`,
        });
        const built = await buildInteractiveIntoVariant({
          root: o.config.root,
          projectDir: o.projectDir,
          appDir: o.appDir ?? path.join(o.config.root, "apps", path.basename(o.projectDir)),
          record: rec,
          variant,
          mode: iMode,
          ...(o.signal ? { signal: o.signal } : {}),
          onProgress: (prog) => {
            const frac = prog.total > 0 ? Math.min(1, Math.max(0, prog.done / prog.total)) : 0;
            o.onProgress?.({
              done: +(bi + 0.95 + 0.049 * frac).toFixed(3),
              total: plan.brands.length,
              label: `${key}: interactive (${prog.done}/${prog.total}) ${prog.label}`,
            });
          },
        });
        variant.files = { ...variant.files, ...built.files };
        if (built.warnings.length) {
          variant.warnings = [...(variant.warnings ?? []), ...built.warnings];
        }
      }
      variant.bytes = dirBytes(dir);
      rec.variants.push(variant);
      saveRecord(o.projectDir, rec);
    }
    rec.status = "done";
    rec.finishedAt = new Date().toISOString();
    saveRecord(o.projectDir, rec);
    // QA every final (D69): same job, right after the render.
    if (plan.kind === "final" && !o.request.skipQa) {
      o.onProgress?.({ done: 0, total: 6, label: "QA" });
      const qa = await runQaSafe({
        projectDir: o.projectDir,
        config: o.config,
        rec,
        ...(o.signal ? { signal: o.signal } : {}),
        onProgress: (qp) => {
          o.onProgress?.({ done: qp.done, total: qp.total, label: `QA · ${qp.label}` });
        },
      });
      const merged = await withRenderLock(o.projectDir, rec.version, () =>
        updateRenderRecord(o.projectDir, rec.version, (latest) => {
          latest.qa = qa;
        }),
      );
      rec.qa = merged.qa;
      rec.variants = merged.variants;
    }
    pruneDrafts(o.projectDir, o.config.render.keepDrafts);
    return rec;
  } catch (err) {
    rec.status = o.signal?.aborted ? "cancelled" : "failed";
    rec.error = (err as Error).message;
    rec.finishedAt = new Date().toISOString();
    saveRecord(o.projectDir, rec);
    if (rec.status === "cancelled")
      fs.rmSync(versionDir(o.projectDir, rec.version), { recursive: true, force: true });
    throw err;
  }
}

export function formatRender(r: RenderRecord): string {
  const head = `${r.kind === "final" ? "Final" : "Draft"} render v${r.version} (${r.status})${r.basedOn.annotations !== undefined ? ` of annotations v${r.basedOn.annotations}${r.fromDraft ? " (unsaved changes)" : ""}` : ", no annotations"} · edit v${r.timeline} · ${r.size.width}×${r.size.height}`;
  const opts = [
    r.basedOn.annotations === undefined
      ? ""
      : r.options.annotationTypes === "all"
        ? "all annotations"
        : r.options.annotationTypes.length
          ? `only ${r.options.annotationTypes.join(", ")}`
          : "none included",
    r.options.subtitles ? "+ burned-in subtitles" : "",
    r.options.logoBug ? "" : "no logo bug",
  ].filter(Boolean);
  const lines = [
    head,
    `options: ${opts.join(", ") || "defaults"}${r.kind === "final" ? ` · QA: ${r.qa ? `${r.qa.status}${r.qa.blocking ? ` (${r.qa.blocking} hard stop(s)${r.qa.confirmed ? `, ${r.qa.confirmed} confirmed` : ""})` : ""}` : "not run"}` : ""}${r.overrides ? ` · legacy timing fixes: ${r.overrides.shifts} shift(s) from render v${r.overrides.fromRender}` : ""}`,
  ];
  for (const v of r.variants)
    lines.push(
      `- ${v.key}: ${path.join(v.dir, v.files.full)} (${v.durationSec.toFixed(1)} s, ${(v.bytes / 1e6).toFixed(1)} MB${v.reusedFrom ? `, reused from v${v.reusedFrom}` : ""})${v.files.vtt ? ` · transcript ${v.files.vtt}` : ""}${v.files.fullSubtitled ? ` · subtitled ${v.files.fullSubtitled}` : ""}`,
    );
  if (r.error) lines.push(`error: ${r.error}`);
  for (const v of r.variants) for (const w of v.warnings ?? []) lines.push(`  ! ${v.key}: ${w}`);
  return lines.join("\n");
}
