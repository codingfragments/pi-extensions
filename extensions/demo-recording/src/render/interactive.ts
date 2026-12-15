/**
 * Builder for Item 34 interactive walkthrough deliverables (Feedback #1):
 *   - `bundle`:     `<variant>/interactive/index.html` + sibling `./<full>.mp4` + `<variant>/interactive.zip`
 *   - `standalone`: `<variant>/interactive/standalone.html` (one self-contained HTML with embedded keyframes + compact audio, zero MP4)
 *   - `both`:       both outputs in one pass
 *
 * Works both automatically at the end of a final render (when `render.interactive !== "none"`)
 * and on-demand for any existing completed final render without re-encoding the MP4.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DemoRecConfig, InteractiveMode } from "../config.ts";
import { ffmpeg } from "../media/ffmpeg.ts";
import { writeZip } from "../util/zip.ts";
import { writeFileAtomic } from "../workdir/versioning.ts";
import { renderInteractiveHtml } from "./interactive-html.ts";
import { buildInteractiveModel } from "./interactive-model.ts";
import {
  type RenderRecord,
  type RenderVariantRec,
  dirBytes,
  readRender,
  saveRecord,
  variantPresent,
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
    // Video without an audio stream or transcode fallback: standalone still works cleanly with silent timer mode.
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

  const model = buildInteractiveModel({ root, projectDir, appDir, record, variant });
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
 * On-demand builder for an existing completed render version (no MP4 re-encode).
 * Updates `render/vN.json` atomically with the new interactive file entries.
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
  const rec = readRender(opts.projectDir, opts.version);
  if (!rec) throw new Error(`render v${opts.version} not found`);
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
    variant.files = { ...variant.files, ...res.files };
    variant.bytes = dirBytes(path.join(opts.projectDir, variant.dir));
    if (res.warnings.length) {
      variant.warnings = [...(variant.warnings ?? []), ...res.warnings];
    }
    results.push(res);
  }
  saveRecord(opts.projectDir, rec);
  return results;
}
