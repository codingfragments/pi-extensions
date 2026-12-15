/**
 * S6b deterministic chain stitcher: merges isolated per-chain worker captures
 * (in exact storyboard order) into ONE standard `takes/take-NNN/` directory
 * (`frames/`, `dom/`, `frames.jsonl`, `events.jsonl`, `layout.jsonl`,
 * `attempts.jsonl`, `scenes.json`), ready for `encodeMaster()` and every
 * downstream consumer (`analyzeTake`, voice-over, sync edit, annotations, QA).
 */

import fs from "node:fs";
import path from "node:path";
import type { FrameRecord } from "../browser/capture/screencast.ts";
import type { Storyboard } from "../storyboard/types.ts";
import type { TakeEvent } from "./events.ts";
import type { InFlightFixRecord } from "./inflight-fix.ts";
import { LAYOUT_FILE, type LayoutSnapshot } from "./layout.ts";
import type { RecordingChain } from "./partition.ts";
import type { SceneSpan, SegmentInfo } from "./runner.ts";

export interface StitchedFrame extends FrameRecord {
  t: number;
  segment: number;
}

export interface ChainCaptureArtifact {
  chain: RecordingChain;
  chainDir: string;
  events: TakeEvent[];
  segments: SegmentInfo[];
  durationMs: number;
  frameSize?: { width: number; height: number };
  inFlightFixes?: InFlightFixRecord[];
  patchedStoryboard?: Storyboard;
  stalls: number;
  sceneTimes: Record<string, { timeMs?: number; madeMs: number; heldMs: number; shortMs: number }>;
  diagnostics: string[];
}

export interface StitchedTake {
  frames: StitchedFrame[];
  events: TakeEvent[];
  segments: SegmentInfo[];
  scenes: SceneSpan[];
  durationMs: number;
  layoutSnapshots: number;
  domSnapshots: number;
  stalls: number;
  sceneTimes: Record<string, { timeMs?: number; madeMs: number; heldMs: number; shortMs: number }>;
  inFlightFixes: InFlightFixRecord[];
  patchedStoryboard: Storyboard;
  diagnostics: string[];
  frameSize?: { width: number; height: number };
}

function readJsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  const out: T[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // ignore truncated tail line
    }
  }
  return out;
}

/** Derive scene spans from unified monotonic events (matching runner.ts sceneSpans). */
export function computeSceneSpans(events: TakeEvent[], sb: Storyboard): SceneSpan[] {
  const byId = new Map<string, { start: number; end: number }>();
  for (const e of events) {
    if (!e.scene) continue;
    if (e.type === "scene-start") byId.set(e.scene, { start: e.t, end: e.t });
    if (e.type === "scene-end") {
      const s = byId.get(e.scene);
      if (s) s.end = e.t;
    }
  }
  return sb.scenes.map((s) => {
    const span = byId.get(s.id) ?? { start: 0, end: 0 };
    return { id: s.id, title: s.title, ...span };
  });
}

/**
 * Collect rejected attempts from any worker chain directories into `<takeDir>/attempts.jsonl`
 * (used on failure paths so `readFailedTake`, storyboard confidence, and the panel always find evidence).
 */
export function mergeWorkerAttempts(takeDir: string, workersRoot: string): number {
  if (!fs.existsSync(workersRoot)) return 0;
  const entries = fs
    .readdirSync(workersRoot)
    .filter((d) => /^chain-\d+$/.test(d))
    .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
  const merged: Record<string, unknown>[] = [];
  for (const name of entries) {
    const chainIdx = Number(name.slice(6));
    const file = path.join(workersRoot, name, "attempts.jsonl");
    for (const att of readJsonl<Record<string, unknown>>(file)) {
      merged.push({ ...att, chain: chainIdx, localClock: true });
    }
  }
  if (merged.length) {
    fs.writeFileSync(
      path.join(takeDir, "attempts.jsonl"),
      merged.map((a) => `${JSON.stringify(a)}\n`).join(""),
    );
  }
  return merged.length;
}

/**
 * Stitch ordered per-chain captures into `takeDir`, producing byte-compatible
 * take artifacts (`frames/`, `dom/`, `frames.jsonl`, `events.jsonl`,
 * `layout.jsonl`, `attempts.jsonl`, `scenes.json`).
 */
export function stitchChainCaptures(opts: {
  takeDir: string;
  storyboard: Storyboard;
  fps: number;
  artifacts: ChainCaptureArtifact[];
}): StitchedTake {
  const ordered = [...opts.artifacts].sort((a, b) => a.chain.index - b.chain.index);
  const framesDir = path.join(opts.takeDir, "frames");
  const domDir = path.join(opts.takeDir, "dom");
  fs.mkdirSync(framesDir, { recursive: true });
  fs.mkdirSync(domDir, { recursive: true });

  const frameGapMs = Math.max(1, Math.round(1000 / Math.max(1, opts.fps)));
  const stitchedFrames: StitchedFrame[] = [];
  const stitchedEvents: TakeEvent[] = [];
  const stitchedLayouts: LayoutSnapshot[] = [];
  const stitchedSegments: SegmentInfo[] = [];
  const stitchedAttempts: Record<string, unknown>[] = [];
  const stitchedFixes: InFlightFixRecord[] = [];
  const stitchedDiagnostics: string[] = [];
  const stitchedSceneTimes: Record<
    string,
    { timeMs?: number; madeMs: number; heldMs: number; shortMs: number }
  > = {};
  const mergedStoryboard: Storyboard = structuredClone(opts.storyboard);
  const seenDomMarks = new Set<string>();

  let offset = 0;
  let globalSeg = 0;
  let totalStalls = 0;
  let domSnapshots = 0;
  let frameSize: { width: number; height: number } | undefined;

  const firstStartUrl =
    ordered[0]?.events.find((e) => e.type === "take-start")?.data?.url ?? opts.storyboard.start_url;
  stitchedEvents.push({ t: 0, type: "take-start", data: { url: firstStartUrl, parallel: true } });

  for (const [ordIdx, art] of ordered.entries()) {
    if (ordIdx > 0) {
      offset += frameGapMs;
      stitchedEvents.push({
        t: offset,
        type: "stitch",
        scene: art.chain.scenes[0]?.id,
        data: { parallelChain: art.chain.index },
      });
    }

    if (!frameSize && art.frameSize) frameSize = art.frameSize;
    totalStalls += art.stalls;
    Object.assign(stitchedSceneTimes, art.sceneTimes);

    // Apply any patched scenes from this chain back onto the unified working storyboard.
    if (art.patchedStoryboard) {
      for (let j = 0; j < art.chain.sceneIndices.length; j++) {
        const globalIdx = art.chain.sceneIndices[j] as number;
        const patchedScene = art.patchedStoryboard.scenes[j];
        if (patchedScene) mergedStoryboard.scenes[globalIdx] = structuredClone(patchedScene);
      }
    }

    // Transfer mark DOM accessibility snapshots (`dom/*.yaml`) into parent `<take>/dom/` (reject collisions).
    const chainDomDir = path.join(art.chainDir, "dom");
    if (fs.existsSync(chainDomDir)) {
      for (const file of fs.readdirSync(chainDomDir).filter((f) => f.endsWith(".yaml"))) {
        if (seenDomMarks.has(file)) {
          throw new Error(
            `duplicate mark DOM snapshot "${file}" across parallel chains (marks must be unique across scenes)`,
          );
        }
        seenDomMarks.add(file);
        const src = path.join(chainDomDir, file);
        const dst = path.join(domDir, file);
        fs.copyFileSync(src, dst);
        domSnapshots++;
      }
    }

    // Shift & merge frames, renumbering filenames per global segment so zero collisions occur.
    const chainFrames = readJsonl<StitchedFrame>(path.join(art.chainDir, "frames.jsonl"));
    const segMap = new Map<number, { globalIndex: number; count: number }>();
    const chainSegs = art.segments.length
      ? art.segments
      : [{ index: 1, start: 0, end: art.durationMs, frames: chainFrames.length }];

    for (const seg of chainSegs) {
      globalSeg += 1;
      segMap.set(seg.index, { globalIndex: globalSeg, count: 0 });
      stitchedSegments.push({
        index: globalSeg,
        start: offset + seg.start,
        end: offset + seg.end,
        frames: seg.frames,
        ...(seg.resumedAfter ? { resumedAfter: seg.resumedAfter } : {}),
      });
    }

    let lastT = stitchedFrames.at(-1)?.t ?? -1;
    for (const f of chainFrames) {
      const mapped = segMap.get(f.segment) ?? { globalIndex: globalSeg || 1, count: 0 };
      mapped.count += 1;
      const src = path.join(art.chainDir, "frames", f.file);
      const dstName = `s${mapped.globalIndex}-${String(mapped.count).padStart(6, "0")}.jpg`;
      const dst = path.join(framesDir, dstName);
      if (fs.existsSync(src)) {
        try {
          fs.renameSync(src, dst);
        } catch {
          fs.copyFileSync(src, dst);
        }
      }
      const shiftedT = Math.max(lastT + 1, Math.round(f.t + offset));
      lastT = shiftedT;
      stitchedFrames.push({
        ...f,
        file: dstName,
        t: shiftedT,
        ts: shiftedT,
        segment: mapped.globalIndex,
      });
    }

    const shiftEvent = (ev: TakeEvent): TakeEvent => {
      const shifted: TakeEvent = { ...ev, t: Math.round((ev.t ?? 0) + offset) };
      if (ev.type === "inflight-fix" && ev.data && typeof ev.data.atMs === "number") {
        shifted.data = { ...ev.data, atMs: Math.round(ev.data.atMs + offset) };
      }
      return shifted;
    };

    // Shift & merge events (drop per-chain take-start / take-end wrappers; shift nested inflight-fix atMs too).
    for (const ev of art.events) {
      if (ev.type === "take-start" || ev.type === "take-end") continue;
      stitchedEvents.push(shiftEvent(ev));
    }

    // Shift & merge layout snapshots.
    const chainLayouts = readJsonl<LayoutSnapshot>(path.join(art.chainDir, LAYOUT_FILE));
    for (const snap of chainLayouts) {
      stitchedLayouts.push({
        ...snap,
        t: Math.round(snap.t + offset),
      });
    }

    // Merge attempts.jsonl with chain metadata and shifted event timestamps onto the take clock.
    const chainAttempts = readJsonl<Record<string, unknown>>(
      path.join(art.chainDir, "attempts.jsonl"),
    );
    for (const att of chainAttempts) {
      const shiftedAttemptEvents = Array.isArray(att.events)
        ? (att.events as TakeEvent[]).map(shiftEvent)
        : att.events;
      stitchedAttempts.push({
        ...att,
        ...(shiftedAttemptEvents !== undefined ? { events: shiftedAttemptEvents } : {}),
        chain: art.chain.index,
      });
    }

    // Shift & collect in-flight fixes in storyboard order (consistent with shifted inflight-fix events).
    for (const fix of art.inFlightFixes ?? []) {
      stitchedFixes.push({
        ...fix,
        atMs: Math.round(fix.atMs + offset),
      });
    }

    // Copy any per-chain diagnostics directories under `takeDir/diagnostics/chain-<c>-*`.
    for (const relDiag of art.diagnostics) {
      const srcDiag = path.join(art.chainDir, relDiag);
      if (!fs.existsSync(srcDiag)) continue;
      const dstRel = path.join("diagnostics", `chain-${art.chain.index}-${path.basename(relDiag)}`);
      const dstDiag = path.join(opts.takeDir, dstRel);
      fs.mkdirSync(path.dirname(dstDiag), { recursive: true });
      fs.cpSync(srcDiag, dstDiag, { recursive: true });
      stitchedDiagnostics.push(dstRel);
    }

    // Advance offset by the greater of segment end or actual last frame time inside this chain.
    const chainEnd = Math.max(art.durationMs, lastT >= offset ? lastT - offset : 0);
    offset += chainEnd;
  }

  const durationMs = Math.max(
    offset,
    stitchedFrames.at(-1)?.t ?? 0,
    stitchedSegments.at(-1)?.end ?? 0,
  );
  stitchedEvents.push({ t: durationMs, type: "take-end" });

  // Non-decreasing monotonic order on events and layouts (same-ms boundary events keep insertion order).
  stitchedEvents.sort((a, b) => a.t - b.t);
  stitchedLayouts.sort((a, b) => a.t - b.t);

  // Persist stitched take artifacts.
  fs.writeFileSync(
    path.join(opts.takeDir, "frames.jsonl"),
    stitchedFrames.map((f) => `${JSON.stringify(f)}\n`).join(""),
  );
  fs.writeFileSync(
    path.join(opts.takeDir, "events.jsonl"),
    stitchedEvents.map((e) => `${JSON.stringify(e)}\n`).join(""),
  );
  fs.writeFileSync(
    path.join(opts.takeDir, LAYOUT_FILE),
    stitchedLayouts.map((l) => `${JSON.stringify(l)}\n`).join(""),
  );
  if (stitchedAttempts.length) {
    fs.writeFileSync(
      path.join(opts.takeDir, "attempts.jsonl"),
      stitchedAttempts.map((a) => `${JSON.stringify(a)}\n`).join(""),
    );
  }

  const scenes = computeSceneSpans(stitchedEvents, mergedStoryboard);
  fs.writeFileSync(path.join(opts.takeDir, "scenes.json"), `${JSON.stringify(scenes, null, 2)}\n`);

  return {
    frames: stitchedFrames,
    events: stitchedEvents,
    segments: stitchedSegments,
    scenes,
    durationMs,
    layoutSnapshots: stitchedLayouts.length,
    domSnapshots,
    stalls: totalStalls,
    sceneTimes: stitchedSceneTimes,
    inFlightFixes: stitchedFixes,
    patchedStoryboard: mergedStoryboard,
    diagnostics: stitchedDiagnostics,
    ...(frameSize ? { frameSize } : {}),
  };
}
