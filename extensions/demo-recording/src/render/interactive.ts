/**
 * Builder for Item 34 interactive walkthrough deliverables (Feedback #1):
 *   - `bundle`:     `<variant>/interactive/index.html` + sibling `./<full>.mp4` + `<variant>/interactive.zip`
 *   - `standalone`: `<variant>/interactive/standalone.html` (one self-contained HTML with embedded rendered keyframes + compact audio, zero MP4)
 *   - `both`:       both outputs in one pass
 *
 * Security & privacy: scene screenshots are extracted directly from the rendered
 * final MP4 via `ffmpeg`, guaranteeing that all brand framing, annotations, and
 * privacy redactions present in the final video are preserved in the HTML.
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
 * Extract redaction-safe JPEG frames directly from the rendered final MP4 at
 * up to 2 representative timestamps per chapter (capped at 24 frames total).
 */
async function extractRenderedFrames(
  videoFile: string,
  spans: { id: string; start: number; end: number }[],
  signal?: AbortSignal,
): Promise<Map<string, RenderedSceneFrame[]>> {
  const out = new Map<string, RenderedSceneFrame[]>();
  if (!fs.existsSync(videoFile) || !spans.length) return out;
  const perScene = spans.length > 12 ? 1 : 2;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-iframes-"));
  let total = 0;
  try {
    for (const sp of spans) {
      if (total >= 24) break;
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
        if (total >= 24) break;
        const jpg = path.join(tmpDir, `f-${total}.jpg`);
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
            total++;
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

/** Hard-link (or copy) a file safely, replacing any existing target. */
function linkOrCopy(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (fs.existsSync(dst)) fs.unlinkSync(dst);
  try {
    fs.linkSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

/**
 * Build interactive deliverable(s) directly inside an in-memory `variant` folder
 * (used both during `runRender` and by on-demand `buildInteractiveForRender`).
 */
export async function buildInteractiveIntoVariant(opts: {
  root: string;
  projectDir: string;
  appDir: string;
  record: RenderRecord;
  variant: RenderVariantRec;
  mode: Exclude<InteractiveMode, "none">;
  signal?: AbortSignal;
}): Promise<BuildInteractiveResult> {
  const { root, projectDir, appDir, record, variant, mode, signal } = opts;
  const variantDir = path.join(projectDir, variant.dir);
  const fullMp4 = path.join(variantDir, variant.files.full);
  if (!fs.existsSync(fullMp4)) {
    throw new Error(`rendered video missing for ${variant.key} (${variant.files.full})`);
  }

  const interactiveDir = path.join(variantDir, "interactive");
  fs.mkdirSync(interactiveDir, { recursive: true });

  // Extract redaction-safe screenshots directly from the rendered final MP4.
  const spans = resolveChapterSpans(projectDir, record, variant);
  const renderedFramesByScene = await extractRenderedFrames(fullMp4, spans, signal);

  const model = buildInteractiveModel({
    root,
    projectDir,
    appDir,
    record,
    variant,
    renderedFramesByScene,
  });
  const files: BuildInteractiveResult["files"] = {};
  const absolutePaths: BuildInteractiveResult["absolutePaths"] = {};
  const warnings: string[] = [];

  if (mode === "bundle" || mode === "both") {
    if (signal?.aborted) throw new Error("interactive build cancelled");
    const html = renderInteractiveHtml(model, { mode: "bundle" });
    const indexPath = path.join(interactiveDir, "index.html");
    writeFileAtomic(indexPath, html);
    const bundledMp4 = path.join(interactiveDir, variant.files.full);
    linkOrCopy(fullMp4, bundledMp4);

    const zipPath = path.join(variantDir, "interactive.zip");
    await writeZip(zipPath, [
      { name: "index.html", file: indexPath },
      { name: variant.files.full, file: bundledMp4 },
    ]);

    files.interactive = "interactive/index.html";
    files.interactiveZip = "interactive.zip";
    absolutePaths.interactive = indexPath;
    absolutePaths.interactiveZip = zipPath;
  }

  if (mode === "standalone" || mode === "both") {
    if (signal?.aborted) throw new Error("interactive build cancelled");
    const audioDataUrl = await extractCompactAudioDataUrl(fullMp4, signal);
    if (!audioDataUrl) {
      warnings.push("standalone interactive HTML built without embedded audio (silent timer mode)");
    }
    const html = renderInteractiveHtml(model, {
      mode: "standalone",
      ...(audioDataUrl ? { audioDataUrl } : {}),
    });
    const standalonePath = path.join(interactiveDir, "standalone.html");
    writeFileAtomic(standalonePath, html);
    files.interactiveStandalone = "interactive/standalone.html";
    absolutePaths.interactiveStandalone = standalonePath;
  }

  return {
    version: record.version,
    variantKey: variant.key,
    mode,
    files,
    absolutePaths,
    warnings,
  };
}

/**
 * On-demand builder for an existing completed FINAL render version (no MP4 re-encode).
 * Serialized per render version via `withRenderLock` and re-reads/validates the latest
 * `render/vN.json` before merging interactive fields atomically.
 */
export async function buildInteractiveForRender(opts: {
  projectDir: string;
  appDir: string;
  config: DemoRecConfig;
  version: number;
  variantKey?: string;
  mode: Exclude<InteractiveMode, "none">;
  signal?: AbortSignal;
}): Promise<BuildInteractiveResult[]> {
  return withRenderLock(opts.projectDir, opts.version, async () => {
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
    const targets = opts.variantKey
      ? rec.variants.filter((v) => v.key === opts.variantKey || v.brand === opts.variantKey)
      : rec.variants;
    if (!targets.length) {
      throw new Error(
        opts.variantKey
          ? `variant "${opts.variantKey}" not found in render v${opts.version}`
          : `render v${opts.version} has no variants`,
      );
    }

    const results: BuildInteractiveResult[] = [];
    for (const variant of targets) {
      if (!variantPresent(opts.projectDir, variant)) {
        throw new Error(
          `video files missing for variant "${variant.key}" in render v${opts.version}`,
        );
      }
      const res = await buildInteractiveIntoVariant({
        root: opts.config.root,
        projectDir: opts.projectDir,
        appDir: opts.appDir,
        record: rec,
        variant,
        mode: opts.mode,
        signal: opts.signal,
      });
      results.push(res);
    }

    // Re-read the latest render record right before atomic save so concurrent QA/delete state is never clobbered.
    updateRenderRecord(opts.projectDir, opts.version, (latest) => {
      if (latest.deleted || latest.pruned) {
        throw new Error(
          `render v${opts.version}'s files were removed while building interactive output`,
        );
      }
      for (const res of results) {
        const v = latest.variants.find((x) => x.key === res.variantKey);
        if (!v) continue;
        v.files = { ...v.files, ...res.files };
        v.bytes = dirBytes(path.join(opts.projectDir, v.dir));
        if (res.warnings.length) {
          v.warnings = [...(v.warnings ?? []), ...res.warnings];
        }
      }
    });

    return results;
  });
}
