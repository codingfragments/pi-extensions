/**
 * Pipeline wall-time profiler (item 31, R4-9): aggregates live `profile.jsonl` spans with
 * retroactive on-disk artifacts (`session.json` + `calls.jsonl`, `take.json` + `scenes.json`,
 * `render/v*.json`, `diagnostics/previews.jsonl`) to measure where wall-time actually goes
 * and estimate the potential speedup from S6 (parallel discovery) and S6b (parallel recording).
 */

import fs from "node:fs";
import path from "node:path";
import { listSessions } from "../discovery/state.ts";
import { replayHazards } from "../recorder/replay-guard.ts";
import { readStoryboard } from "../storyboard/store.ts";
import { type ProfileEntry, type ProfileStage, readProfile } from "./store.ts";

export interface StageSummary {
  stage: ProfileStage;
  label: string;
  runs: number;
  failed: number;
  ms: number;
  /** Share of total non-overlapping pipeline wall-time (0..100). */
  pct: number;
  source: "live" | "retroactive" | "mixed";
}

export interface DiscoveryProfile {
  sessions: number;
  totalMs: number;
  /** Time spent inside Playwright calls (`calls.jsonl`), when logged. */
  browserCallMs: number;
  /** Time outside browser calls (LLM thinking / planning between calls). */
  thinkMs: number;
  calls: number;
}

export interface RecordingProfile {
  takes: number;
  completeTakes: number;
  failedTakes: number;
  totalMs: number;
  captureMs: number;
  encodeMs: number;
  resumes: number;
  stalls: number;
  /** Parallelizability of the newest complete take (for S6b planning). */
  latestTake?: {
    take: string;
    storyboardVersion: number;
    scenes: number;
    parallelSafeScenes: number;
    captureMs: number;
    encodeMs: number;
    /** Longest single scene in ms (lower bound for parallel capture). */
    longestSceneMs: number;
    /** Estimated wall-time (capture + encode) with 1, 2, 3, 4 workers (greedy LPT scheduling of parallel-safe scenes). */
    estimatedMs: { w1: number; w2: number; w3: number; w4: number };
  };
}

export interface PipelineProfile {
  project: string;
  /** Sum of non-director stage wall-times (discovery + recording + analysis + tts + edit + design + render + qa). */
  pipelineMs: number;
  /** Sum of Director LLM turn wall-times (reported separately because discovery turns overlap discovery wall-time). */
  directorMs: number;
  stages: StageSummary[];
  discovery: DiscoveryProfile;
  recording: RecordingProfile;
  /** Plain-English verdict answering whether discovery & recording dominate wall-time. */
  verdict: string;
}

const LABELS: Record<ProfileStage, string> = {
  discovery: "Discovery",
  recording: "Recording",
  analysis: "Take analysis",
  tts: "Voice (TTS)",
  edit: "Edit & sync",
  design: "Annotation designer",
  render: "Render",
  qa: "Quality check (QA)",
  director: "Director turns (LLM)",
};

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function spanMs(startIso?: string, endIso?: string): number | undefined {
  if (!startIso || !endIso) return undefined;
  const a = Date.parse(startIso);
  const b = Date.parse(endIso);
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : undefined;
}

/** Longest-processing-time-first greedy schedule of independent durations across `workers` parallel browsers. */
export function scheduleParallelMs(durationsMs: readonly number[], workers: number): number {
  if (!durationsMs.length) return 0;
  const w = Math.max(1, Math.min(workers, durationsMs.length));
  const bins = new Array<number>(w).fill(0);
  for (const d of [...durationsMs].sort((a, b) => b - a)) {
    let minIdx = 0;
    for (let i = 1; i < w; i++) if ((bins[i] as number) < (bins[minIdx] as number)) minIdx = i;
    bins[minIdx] = (bins[minIdx] as number) + d;
  }
  return Math.max(...bins);
}

/**
 * Estimate recording wall-time (capture + encode) with `workers` parallel browsers:
 * scenes that have `deep_link` and zero `replayHazards` run in parallel; serial scenes stay sequential;
 * `encodeMs` stays serial at the end.
 */
export function estimateParallelTakeMs(
  scenes: readonly { ms: number; parallelSafe: boolean }[],
  encodeMs: number,
  workers: number,
): number {
  const parallel = scenes.filter((s) => s.parallelSafe).map((s) => s.ms);
  const serial = scenes.filter((s) => !s.parallelSafe).reduce((n, s) => n + s.ms, 0);
  return serial + scheduleParallelMs(parallel, workers) + encodeMs;
}

function readCallsDuration(sessionDir: string): { calls: number; ms: number } {
  const file = path.join(sessionDir, "calls.jsonl");
  if (!fs.existsSync(file)) return { calls: 0, ms: 0 };
  let calls = 0;
  let ms = 0;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as { ms?: number; durationMs?: number };
      const d = r.ms ?? r.durationMs;
      if (typeof d === "number" && d >= 0) {
        calls++;
        ms += d;
      }
    } catch {
      // ignore
    }
  }
  return { calls, ms: Math.round(ms) };
}

/** Build a full wall-time profile for a project, merging live `profile.jsonl` with retroactive on-disk artifacts. */
export function profileProject(projectDir: string, appDir?: string): PipelineProfile {
  const slug = path.basename(projectDir);
  const live = readProfile(projectDir);
  const seenRef = new Set<string>();
  const buckets = new Map<
    ProfileStage,
    { runs: number; failed: number; ms: number; live: boolean; retro: boolean }
  >();
  const add = (
    stage: ProfileStage,
    ms: number,
    failed: boolean,
    from: "live" | "retro",
    ref?: string,
  ) => {
    if (!Number.isFinite(ms) || ms <= 0) return;
    if (ref) {
      const k = `${stage}|${ref}`;
      if (seenRef.has(k)) return;
      seenRef.add(k);
    }
    const b = buckets.get(stage) ?? { runs: 0, failed: 0, ms: 0, live: false, retro: false };
    b.runs++;
    if (failed) b.failed++;
    b.ms += Math.round(ms);
    if (from === "live") b.live = true;
    else b.retro = true;
    buckets.set(stage, b);
  };

  for (const e of live) {
    // Nested parallel-lane span is already inside its parent discovery session's wall-time; keep it in profile.jsonl for diagnostics without double-counting totals.
    if (e.stage === "discovery" && e.op === "lanes") continue;
    add(e.stage, e.ms, e.status !== "ok", "live", e.ref);
  }

  // Retroactive: discovery sessions
  const discovery: DiscoveryProfile = {
    sessions: 0,
    totalMs: 0,
    browserCallMs: 0,
    thinkMs: 0,
    calls: 0,
  };
  if (appDir && fs.existsSync(appDir)) {
    for (const s of listSessions(appDir, projectDir)) {
      const ms =
        spanMs(s.startedAt, s.closedAt) ??
        (typeof s.minutes === "number" && s.minutes > 0 ? Math.round(s.minutes * 60_000) : 0);
      discovery.sessions++;
      discovery.totalMs += ms;
      const calls = readCallsDuration(path.join(appDir, "discovery", s.id));
      discovery.calls += calls.calls;
      discovery.browserCallMs += calls.ms;
      add("discovery", ms, false, "retro", s.id);
    }
    discovery.thinkMs = Math.max(0, discovery.totalMs - discovery.browserCallMs);
  }

  // Retroactive: takes (capture, encode, retries, stalls, parallelizability of newest complete take)
  const recording: RecordingProfile = {
    takes: 0,
    completeTakes: 0,
    failedTakes: 0,
    totalMs: 0,
    captureMs: 0,
    encodeMs: 0,
    resumes: 0,
    stalls: 0,
  };
  const takesDir = path.join(projectDir, "takes");
  if (fs.existsSync(takesDir)) {
    const ids = fs
      .readdirSync(takesDir)
      .filter((d) => /^take-\d{3,}$/.test(d))
      .sort();
    for (const id of ids) {
      const dir = path.join(takesDir, id);
      const meta = readJson<{
        status?: string;
        storyboardVersion?: number;
        durationMs?: number;
        encodeMs?: number;
        stalls?: number;
        segments?: { resumedAfter?: unknown }[];
      }>(path.join(dir, "take.json"));
      if (!meta) continue;
      recording.takes++;
      const ok = meta.status === "ok" || meta.status === "captured";
      if (ok) recording.completeTakes++;
      else recording.failedTakes++;
      const cap = meta.durationMs ?? 0;
      const enc = meta.encodeMs ?? 0;
      const total = cap + enc;
      recording.captureMs += cap;
      recording.encodeMs += enc;
      recording.totalMs += total;
      recording.stalls += meta.stalls ?? 0;
      recording.resumes += (meta.segments ?? []).filter((g) => g.resumedAfter).length;
      add("recording", total, !ok, "retro", id);

      if (ok && cap > 0) {
        const spans =
          readJson<{ id: string; start: number; end: number }[]>(path.join(dir, "scenes.json")) ??
          [];
        const sb = meta.storyboardVersion
          ? readStoryboard(projectDir, meta.storyboardVersion)?.storyboard
          : undefined;
        const sceneInfo = spans.map((sp, idx) => {
          const sc = sb?.scenes[idx];
          const hasDeepLink = !!sc?.deep_link;
          const hazards = sb ? replayHazards(sb.scenes, idx) : [];
          return {
            ms: Math.max(0, sp.end - sp.start),
            parallelSafe: hasDeepLink && hazards.length === 0,
          };
        });
        if (sceneInfo.length) {
          const longestSceneMs = Math.max(...sceneInfo.map((s) => s.ms));
          recording.latestTake = {
            take: id,
            storyboardVersion: meta.storyboardVersion ?? 0,
            scenes: sceneInfo.length,
            parallelSafeScenes: sceneInfo.filter((s) => s.parallelSafe).length,
            captureMs: cap,
            encodeMs: enc,
            longestSceneMs,
            estimatedMs: {
              w1: estimateParallelTakeMs(sceneInfo, enc, 1),
              w2: estimateParallelTakeMs(sceneInfo, enc, 2),
              w3: estimateParallelTakeMs(sceneInfo, enc, 3),
              w4: estimateParallelTakeMs(sceneInfo, enc, 4),
            },
          };
        }
      }
    }
  }

  // Retroactive: renders & QA
  const renderDir = path.join(projectDir, "render");
  if (fs.existsSync(renderDir)) {
    for (const f of fs
      .readdirSync(renderDir)
      .filter((x) => /^v\d+\.json$/.test(x))
      .sort()) {
      const rec = readJson<{
        version: number;
        status?: string;
        createdAt?: string;
        finishedAt?: string;
        qa?: { ranAt?: string; status?: string };
      }>(path.join(renderDir, f));
      if (!rec) continue;
      const rMs = spanMs(rec.createdAt, rec.finishedAt);
      if (rMs) add("render", rMs, rec.status !== "done", "retro", `render-v${rec.version}`);
      const qMs = spanMs(rec.finishedAt, rec.qa?.ranAt);
      if (qMs && qMs < 30 * 60_000)
        add("qa", qMs, rec.qa?.status === "error", "retro", `qa-v${rec.version}`);
    }
  }

  const directorMs = buckets.get("director")?.ms ?? 0;
  let pipelineMs = 0;
  for (const [st, b] of buckets) if (st !== "director") pipelineMs += b.ms;

  const stages: StageSummary[] = [...buckets.entries()]
    .map(([stage, b]) => ({
      stage,
      label: LABELS[stage],
      runs: b.runs,
      failed: b.failed,
      ms: b.ms,
      pct: stage === "director" ? 0 : pipelineMs > 0 ? Math.round((b.ms / pipelineMs) * 100) : 0,
      source: (b.live && b.retro
        ? "mixed"
        : b.live
          ? "live"
          : "retroactive") as StageSummary["source"],
    }))
    .sort((a, b) => (a.stage === "director" ? 1 : b.stage === "director" ? -1 : b.ms - a.ms));

  const discMs = buckets.get("discovery")?.ms ?? 0;
  const recMs = buckets.get("recording")?.ms ?? 0;
  const combinedPct = pipelineMs > 0 ? Math.round(((discMs + recMs) / pipelineMs) * 100) : 0;
  const verdict =
    pipelineMs === 0
      ? "No timed pipeline runs recorded yet."
      : `Discovery (${Math.round((discMs / pipelineMs) * 100)} %) + Recording (${Math.round((recMs / pipelineMs) * 100)} %) account for ${combinedPct} % of measured pipeline wall-time (${fmtMs(pipelineMs)} total).${recording.latestTake && recording.latestTake.parallelSafeScenes >= 2 ? ` Latest take (${recording.latestTake.take}): ${recording.latestTake.parallelSafeScenes}/${recording.latestTake.scenes} scenes are parallel-safe — 3 workers would cut it from ${fmtMs(recording.latestTake.estimatedMs.w1)} to ~${fmtMs(recording.latestTake.estimatedMs.w3)}.` : recording.latestTake ? ` Latest take (${recording.latestTake.take}): only ${recording.latestTake.parallelSafeScenes}/${recording.latestTake.scenes} scenes have deep_link without state hazards (add deep_links before S6b).` : ""}`;

  return { project: slug, pipelineMs, directorMs, stages, discovery, recording, verdict };
}

export function fmtMs(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? `${m}m ${String(r).padStart(2, "0")}s` : `${m}m`;
}

/** Format a wall-time profile as readable text for `/demo profile`. */
export function formatProfile(p: PipelineProfile): string {
  const lines = [`Wall-time profile: ${p.project}`, p.verdict, ""];
  if (p.stages.length) {
    lines.push("Stage                 Time      Share  Runs  Source");
    lines.push("-----------------------------------------------------");
    for (const s of p.stages) {
      const pct = s.stage === "director" ? "  (ov)" : `${String(s.pct).padStart(4)} %`;
      lines.push(
        `${s.label.padEnd(21)} ${fmtMs(s.ms).padStart(8)} ${pct}  ${String(s.runs).padStart(4)}${s.failed ? ` (${s.failed} fail)` : ""}  ${s.source}`,
      );
    }
  }
  if (p.discovery.sessions) {
    const callInfo = p.discovery.calls
      ? ` (browser calls ${fmtMs(p.discovery.browserCallMs)} across ${p.discovery.calls} calls; think/wait ${fmtMs(p.discovery.thinkMs)})`
      : "";
    lines.push(
      "",
      `Discovery: ${p.discovery.sessions} session(s), ${fmtMs(p.discovery.totalMs)} total${callInfo}`,
    );
  }
  if (p.recording.takes) {
    lines.push(
      `Recording: ${p.recording.takes} take(s) (${p.recording.completeTakes} complete, ${p.recording.failedTakes} failed), capture ${fmtMs(p.recording.captureMs)}, encode ${fmtMs(p.recording.encodeMs)}, ${p.recording.resumes} resume(s), ${p.recording.stalls} stall(s)`,
    );
    const lt = p.recording.latestTake;
    if (lt) {
      lines.push(
        `Parallel estimate (${lt.take}, ${lt.parallelSafeScenes}/${lt.scenes} parallel-safe scenes, longest scene ${fmtMs(lt.longestSceneMs)}, encode ${fmtMs(lt.encodeMs)}): 1w ${fmtMs(lt.estimatedMs.w1)} → 2w ${fmtMs(lt.estimatedMs.w2)} → 3w ${fmtMs(lt.estimatedMs.w3)} → 4w ${fmtMs(lt.estimatedMs.w4)}`,
      );
    }
  }
  return lines.join("\n");
}
