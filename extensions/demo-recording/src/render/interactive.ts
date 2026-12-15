/**
 * Builder for Item 34 interactive walkthrough deliverables (Feedback #1):
 *   - `bundle`:     `<variant>/interactive/index.html` + sibling `./<full>.mp4` + `<variant>/interactive.zip`
 *   - `standalone`: `<variant>/interactive/standalone.html` (one self-contained HTML with embedded rendered keyframes + compact audio, zero MP4)
 *   - `both`:       both outputs in one pass
 *
 * Security & lifecycle invariants:
 * - Scene screenshots are extracted directly from the rendered final MP4 via `ffmpeg`
 *   (at least 1 rendered frame per chapter regardless of chapter count), guaranteeing all
 *   brand framing, annotations, and privacy redactions are preserved.
 * - On-demand builds stage all outputs in a temp directory outside `variantDir` and publish
 *   only inside `withRenderLock` after re-verifying the render has not been deleted/pruned,
 *   so concurrent deletion can never have its directory recreated.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DemoRecConfig, InteractiveMode } from "../config.ts";
import { ffmpeg } from "../media/ffmpeg.ts";
import { writeZip } from "../util/zip.ts";
import { writeFileAtomic } from "../workdir/versioning.ts";
import { renderInteractiveHtml } from "./interactive-html.ts";
import {
  type RenderedSceneFrame,
  buildInteractiveModel,
  resolveChapterSpans,
} from "./interactive-model.ts";
import {
  type RenderRecord,
  type RenderVariantRec,
  dirBytes,
  readRender,
  updateRenderRecord,
  variantPresent,
  withRenderLock,
} from "./store.ts";

export interface InteractiveProgress {
  done: number;
  total: number;
  label: string;
}

export interface BuildInteractiveResult {
  version: number;
  variantKey: string;
  mode: Exclude<InteractiveMode, "none">;
  /** Paths relative to the variant folder. */
  files: {
    interactive?: string;
    interactiveStandalone?: string;
    interactiveZip?: string;
  };
  /** Absolute paths on disk. */
  absolutePaths: {
    interactive?: string;
    interactiveStandalone?: string;
    interactiveZip?: string;
  };
  warnings: string[];
}

/**
 * Extract redaction-safe JPEG frames directly from the rendered final MP4:
 * always extracts at least 1 frame per chapter (2 when <= 12 chapters) so even
 * long 25+ chapter walkthroughs keep distinct scene-specific slides.
 */
async function extractRenderedFrames(
  videoFile: string,
  spans: { id: string; start: number; end: number }[],
  signal?: AbortSignal,
  onFrame?: (done: number, total: number, sceneId: string) => void,
): Promise<Map<string, RenderedSceneFrame[]>> {
  const out = new Map<string, RenderedSceneFrame[]>();
  if (!fs.existsSync(videoFile) || !spans.length) return out;
  const perScene = spans.length > 12 ? 1 : 2;
  const totalFrames = spans.length * perScene;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-iframes-"));
  let seq = 0;
  try {
    for (const sp of spans) {
      const dur = Math.max(0.2, sp.end - sp.start);
      const picks: { label: string; t: number }[] =
        perScene === 1
          ? [{ label: "frame", t: +(sp.start + dur * 0.5).toFixed(3) }]
          : [
              { label: "open", t: +(sp.start + Math.min(0.4, dur * 0.25)).toFixed(3) },
              { label: "highlight", t: +(sp.start + dur * 0.65).toFixed(3) },
            ];
      const frames: RenderedSceneFrame[] = [];
      for (const pk of picks) {
        if (signal?.aborted) throw new Error("interactive build cancelled");
        const jpg = path.join(tmpDir, `f-${seq++}.jpg`);
        onFrame?.(seq, totalFrames, sp.id);
        try {
          await ffmpeg(
            [
              "-ss",
              String(Math.max(0, pk.t)),
              "-i",
              videoFile,
              "-frames:v",
              "1",
              "-vf",
              "scale='min(960,iw)':-2",
              "-q:v",
              "4",
              "-y",
              jpg,
            ],
            signal ? { signal } : {},
          );
          if (fs.existsSync(jpg) && fs.statSync(jpg).size > 0) {
            frames.push({
              label: pk.label,
              t: pk.t,
              dataUrl: `data:image/jpeg;base64,${fs.readFileSync(jpg).toString("base64")}`,
            });
          }
        } catch (err) {
          if (signal?.aborted) throw err;
        }
      }
      if (frames.length) out.set(sp.id, frames);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return out;
}

/** Extract a compact mono MP3 audio track from the rendered MP4 as a base64 data URL (undefined if silent/no audio). */
async function extractCompactAudioDataUrl(
  videoFile: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!fs.existsSync(videoFile)) return undefined;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-iaudio-"));
  const mp3 = path.join(tmpDir, "narration.mp3");
  try {
    await ffmpeg(
      ["-i", videoFile, "-vn", "-ac", "1", "-ar", "24000", "-b:a", "48k", "-f", "mp3", "-y", mp3],
      signal ? { signal } : {},
    );
    if (!fs.existsSync(mp3)) return undefined;
    const buf = fs.readFileSync(mp3);
    if (buf.length === 0) return undefined;
    return `data:audio/mpeg;base64,${buf.toString("base64")}`;
  } catch (err) {
    if (signal?.aborted) throw err;
    return undefined;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function linkOrCopy(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (fs.existsSync(dst)) fs.unlinkSync(dst);
  try {
    fs.linkSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

interface StagedVariantBuild {
  variantKey: string;
  mode: Exclude<InteractiveMode, "none">;
  stageDir: string;
  fullName: string;
  indexHtml?: string;
  standaloneHtml?: string;
  zipFile?: string;
  warnings: string[];
}

function countVariantSteps(spanCount: number, mode: Exclude<InteractiveMode, "none">): number {
  const perScene = spanCount > 12 ? 1 : 2;
  const frameSteps = spanCount * perScene;
  const bundleSteps = mode === "bundle" || mode === "both" ? 1 : 0;
  const soloSteps = mode === "standalone" || mode === "both" ? 2 : 0;
  return Math.max(1, frameSteps + bundleSteps + soloSteps + 1);
}

/** Build HTML/ZIP outputs entirely in an isolated temp staging directory (never mutating `variantDir`). */
async function stageVariantBuild(opts: {
  root: string;
  projectDir: string;
  appDir: string;
  record: RenderRecord;
  variant: RenderVariantRec;
  mode: Exclude<InteractiveMode, "none">;
  signal?: AbortSignal;
  onProgress?: (p: InteractiveProgress) => void;
}): Promise<StagedVariantBuild> {
  const { root, projectDir, appDir, record, variant, mode, signal, onProgress } = opts;
  const variantDir = path.join(projectDir, variant.dir);
  const fullMp4 = path.join(variantDir, variant.files.full);
  if (!fs.existsSync(fullMp4)) {
    throw new Error(`rendered video missing for ${variant.key} (${variant.files.full})`);
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-istage-"));
  try {
    const spans = resolveChapterSpans(projectDir, record, variant);
    const perScene = spans.length > 12 ? 1 : 2;
    const frameSteps = spans.length * perScene;
    const total = countVariantSteps(spans.length, mode);
    let step = 0;
    const emit = (label: string) => onProgress?.({ done: step, total, label });

    emit(`${variant.key}: extracting rendered frames…`);
    const renderedFramesByScene = await extractRenderedFrames(
      fullMp4,
      spans,
      signal,
      (done, frameTotal, sceneId) => {
        step = done;
        emit(`${variant.key}: frame ${done}/${frameTotal} (${sceneId})`);
      },
    );
    step = frameSteps;
    const model = buildInteractiveModel({
      root,
      projectDir,
      appDir,
      record,
      variant,
      renderedFramesByScene,
    });

    const warnings: string[] = [];
    let indexHtml: string | undefined;
    let standaloneHtml: string | undefined;
    let zipFile: string | undefined;

    if (mode === "bundle" || mode === "both") {
      if (signal?.aborted) throw new Error("interactive build cancelled");
      emit(`${variant.key}: writing showcase HTML & bundle.zip…`);
      const html = renderInteractiveHtml(model, { mode: "bundle" });
      indexHtml = path.join(stageDir, "index.html");
      writeFileAtomic(indexHtml, html);
      zipFile = path.join(stageDir, "interactive.zip");
      await writeZip(zipFile, [
        { name: "index.html", file: indexHtml },
        { name: variant.files.full, file: fullMp4 },
      ]);
      step += 1;
    }

    if (mode === "standalone" || mode === "both") {
      if (signal?.aborted) throw new Error("interactive build cancelled");
      emit(`${variant.key}: extracting compact audio track…`);
      const audioDataUrl = await extractCompactAudioDataUrl(fullMp4, signal);
      step += 1;
      if (!audioDataUrl) {
        warnings.push(
          "standalone interactive HTML built without embedded audio (silent timer mode)",
        );
      }
      emit(`${variant.key}: writing standalone interactive HTML…`);
      const html = renderInteractiveHtml(model, {
        mode: "standalone",
        ...(audioDataUrl ? { audioDataUrl } : {}),
      });
      standaloneHtml = path.join(stageDir, "standalone.html");
      writeFileAtomic(standaloneHtml, html);
      step += 1;
    }

    emit(`${variant.key}: saving interactive deliverables…`);
    return {
      variantKey: variant.key,
      mode,
      stageDir,
      fullName: variant.files.full,
      ...(indexHtml ? { indexHtml } : {}),
      ...(standaloneHtml ? { standaloneHtml } : {}),
      ...(zipFile ? { zipFile } : {}),
      warnings,
    };
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

/** Publish a staged build into `variantDir` (caller ensures `variantDir` and MP4 still exist under lock). */
function publishStagedBuild(
  projectDir: string,
  version: number,
  variant: RenderVariantRec,
  staged: StagedVariantBuild,
): BuildInteractiveResult {
  const variantDir = path.join(projectDir, variant.dir);
  const fullMp4 = path.join(variantDir, staged.fullName);
  const interactiveDir = path.join(variantDir, "interactive");
  fs.mkdirSync(interactiveDir, { recursive: true });

  const files: BuildInteractiveResult["files"] = {};
  const absolutePaths: BuildInteractiveResult["absolutePaths"] = {};

  if (staged.indexHtml && staged.zipFile) {
    const dstIndex = path.join(interactiveDir, "index.html");
    writeFileAtomic(dstIndex, fs.readFileSync(staged.indexHtml, "utf8"));
    linkOrCopy(fullMp4, path.join(interactiveDir, staged.fullName));
    const dstZip = path.join(variantDir, "interactive.zip");
    fs.copyFileSync(staged.zipFile, dstZip);
    files.interactive = "interactive/index.html";
    files.interactiveZip = "interactive.zip";
    absolutePaths.interactive = dstIndex;
    absolutePaths.interactiveZip = dstZip;
  }

  if (staged.standaloneHtml) {
    const dstStandalone = path.join(interactiveDir, "standalone.html");
    writeFileAtomic(dstStandalone, fs.readFileSync(staged.standaloneHtml, "utf8"));
    files.interactiveStandalone = "interactive/standalone.html";
    absolutePaths.interactiveStandalone = dstStandalone;
  }

  return {
    version,
    variantKey: variant.key,
    mode: staged.mode,
    files,
    absolutePaths,
    warnings: staged.warnings,
  };
}

/**
 * Build interactive deliverable(s) directly inside an in-progress `runRender` variant
 * (stage in tmpdir, then publish cleanly into `variantDir`).
 */
export async function buildInteractiveIntoVariant(opts: {
  root: string;
  projectDir: string;
  appDir: string;
  record: RenderRecord;
  variant: RenderVariantRec;
  mode: Exclude<InteractiveMode, "none">;
  signal?: AbortSignal;
  onProgress?: (p: InteractiveProgress) => void;
}): Promise<BuildInteractiveResult> {
  const staged = await stageVariantBuild(opts);
  try {
    return publishStagedBuild(opts.projectDir, opts.record.version, opts.variant, staged);
  } finally {
    fs.rmSync(staged.stageDir, { recursive: true, force: true });
  }
}

/**
 * On-demand builder for an existing completed FINAL render version (no MP4 re-encode).
 * Stages outputs in temp directories BEFORE taking `withRenderLock`, then validates
 * the render has not been deleted/pruned before publishing files or saving `render/vN.json`.
 */
export async function buildInteractiveForRender(opts: {
  projectDir: string;
  appDir: string;
  config: DemoRecConfig;
  version: number;
  variantKey?: string;
  mode: Exclude<InteractiveMode, "none">;
  signal?: AbortSignal;
  onProgress?: (p: InteractiveProgress) => void;
}): Promise<BuildInteractiveResult[]> {
  const rec = readRender(opts.projectDir, opts.version);
  if (!rec) throw new Error(`render v${opts.version} not found`);
  if (rec.kind !== "final") {
    throw new Error(
      `render v${opts.version} is a ${rec.kind} render — interactive walkthroughs require a final render`,
    );
  }
  if (rec.status !== "done") {
    throw new Error(`render v${opts.version} is not finished (status: ${rec.status})`);
  }
  if (rec.deleted || rec.pruned) {
    throw new Error(`render v${opts.version}'s video files are no longer on disk`);
  }
  const exactMatches = opts.variantKey
    ? rec.variants.filter((v) => v.key === opts.variantKey)
    : rec.variants;
  const targets =
    opts.variantKey && exactMatches.length === 0
      ? rec.variants.filter((v) => v.brand === opts.variantKey)
      : exactMatches;
  if (!targets.length) {
    throw new Error(
      opts.variantKey
        ? `variant "${opts.variantKey}" not found in render v${opts.version}`
        : `render v${opts.version} has no variants`,
    );
  }

  // Stage outside `variantDir` so a concurrent delete can never have its directory recreated.
  const stagedList: StagedVariantBuild[] = [];
  try {
    // Precompute exact per-variant step counts so multi-variant progress totals are stable and monotonic.
    const variantTotals = targets.map((v) =>
      countVariantSteps(resolveChapterSpans(opts.projectDir, rec, v).length, opts.mode),
    );
    const grandTotal = Math.max(
      1,
      variantTotals.reduce((acc, n) => acc + n, 0),
    );
    let offset = 0;
    for (const [i, variant] of targets.entries()) {
      if (!variantPresent(opts.projectDir, variant)) {
        throw new Error(
          `video files missing for variant "${variant.key}" in render v${opts.version}`,
        );
      }
      const baseOffset = offset;
      const myTotal = variantTotals[i] ?? 1;
      stagedList.push(
        await stageVariantBuild({
          root: opts.config.root,
          projectDir: opts.projectDir,
          appDir: opts.appDir,
          record: rec,
          variant,
          mode: opts.mode,
          signal: opts.signal,
          ...(opts.onProgress
            ? {
                onProgress: (p) => {
                  const clamped = Math.min(myTotal, Math.max(0, p.done));
                  opts.onProgress?.({
                    done: baseOffset + clamped,
                    total: grandTotal,
                    label: p.label,
                  });
                },
              }
            : {}),
        }),
      );
      offset += myTotal;
    }

    // Publish and save atomically under per-version lock after re-verifying the render still exists.
    return await withRenderLock(opts.projectDir, opts.version, () => {
      const results: BuildInteractiveResult[] = [];
      updateRenderRecord(opts.projectDir, opts.version, (latest) => {
        if (latest.deleted || latest.pruned) {
          throw new Error(
            `render v${opts.version}'s files were removed while building interactive output`,
          );
        }
        for (const staged of stagedList) {
          const v = latest.variants.find((x) => x.key === staged.variantKey);
          if (!v || !variantPresent(opts.projectDir, v)) {
            throw new Error(
              `render v${opts.version}'s variant "${staged.variantKey}" was removed while building interactive output`,
            );
          }
          const published = publishStagedBuild(opts.projectDir, opts.version, v, staged);
          v.files = { ...v.files, ...published.files };
          v.bytes = dirBytes(path.join(opts.projectDir, v.dir));
          if (published.warnings.length) {
            v.warnings = [...(v.warnings ?? []), ...published.warnings];
          }
          results.push(published);
        }
      });
      return results;
    });
  } finally {
    for (const s of stagedList) {
      fs.rmSync(s.stageDir, { recursive: true, force: true });
    }
  }
}
