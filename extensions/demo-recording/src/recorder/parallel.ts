/**
 * S6b parallel recording orchestrator: executes independent read-only scene
 * chains concurrently across up to `recording.workers` isolated browsers (with
 * mutating chains running as exclusive serial barriers), then stitches all
 * chain captures in exact storyboard order into ONE standard `takes/take-NNN/`
 * (`raw.mp4`, `frames.jsonl`, `events.jsonl`, `layout.jsonl`, `scenes.json`).
 *
 * Contracts preserved across parallel workers:
 * - Single shared atomic `maxInFlightFixes` cap → ONE combined bugfix draft.
 * - Fail-fast sibling cancellation on unrecoverable scene failure (0 leaked browsers).
 * - Coordinated single-flight S7 login-expiry pause (asks user ONCE, all workers resume).
 * - Exact Item 18 failed-take metadata (`take.json` `failure` + `diagnostics`).
 */

import fs from "node:fs";
import path from "node:path";
import { computeStats, encodeMaster } from "../browser/capture/screencast.ts";
import { randomSeed } from "../util/rng.ts";
import { createNextNumberedDir } from "../workdir/versioning.ts";
import type { TakeFailure } from "./failure.ts";
import {
  type RecordingChain,
  type RecordingSchedule,
  chainSeed,
  estimateSceneMs,
  subStoryboardForChain,
} from "./partition.ts";
import type { ProgressSnapshot } from "./progress.ts";
import {
  type ParallelTakeSummary,
  type RecordOptions,
  type SessionGuard,
  type SharedFixBudget,
  type TakeResult,
  recordTakeSerial,
} from "./runner.ts";
import { type ChainCaptureArtifact, stitchChainCaptures } from "./stitch.ts";

/**
 * Single-flight coordinator for S7 login-expiry checks across concurrent workers:
 * if multiple workers detect an expired session, only ONE Operator login prompt
 * is shown; every worker awaits the same login completion and then reopens its
 * own browser with the fresh `storageState`.
 */
export function createCoordinatedSessionGuard(guard: SessionGuard): SessionGuard {
  let inFlightLogin: Promise<void> | undefined;
  let reloginEpoch = 0;

  return {
    suspect: (page) => guard.suspect(page),
    confirm: async () => {
      // If another worker is already waiting for re-login, skip a redundant fresh-browser probe.
      if (inFlightLogin) return true;
      return guard.confirm();
    },
    waitForLogin: async (info) => {
      if (inFlightLogin) {
        await inFlightLogin;
        return;
      }
      const startEpoch = reloginEpoch;
      inFlightLogin = (async () => {
        await guard.waitForLogin(info);
        reloginEpoch = startEpoch + 1;
      })().finally(() => {
        inFlightLogin = undefined;
      });
      await inFlightLogin;
    },
  };
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** Run `items` with at most `concurrency` concurrent executions, aborting cleanly via `signal`. */
async function runBoundedPool<T>(
  items: T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T) => Promise<void>,
): Promise<PromiseSettledResult<void>[]> {
  let cursor = 0;
  const n = Math.min(Math.max(1, concurrency), items.length);
  const runners = Array.from({ length: n }, async () => {
    while (!signal.aborted) {
      const idx = cursor++;
      if (idx >= items.length) break;
      await worker(items[idx] as T);
    }
  });
  return Promise.allSettled(runners);
}

export async function recordTakeParallel(
  opts: RecordOptions,
  schedule: RecordingSchedule,
): Promise<TakeResult> {
  if (opts.signal?.aborted) throw new Error("recording cancelled");

  const { file: takeDir } = createNextNumberedDir(path.join(opts.projectDir, "takes"), "take-");
  const takeId = path.basename(takeDir);
  const workersRoot = path.join(takeDir, "workers");
  fs.mkdirSync(workersRoot, { recursive: true });

  const baseSeed = opts.seed ?? randomSeed();
  const startedWallAt = Date.now();
  const takeMeta: Record<string, unknown> = {
    schema: 2,
    take: takeId,
    storyboardVersion: opts.storyboardVersion,
    baseUrl: opts.baseUrl,
    viewport: opts.viewport,
    fps: opts.fps,
    capture: opts.capture ?? {},
    seed: baseSeed,
    startedAt: new Date().toISOString(),
    status: "recording",
    parallel: {
      workers: schedule.effectiveWorkers,
      waves: schedule.waves.length,
      chains: schedule.chains.length,
    },
  };
  const writeMeta = () =>
    fs.writeFileSync(path.join(takeDir, "take.json"), `${JSON.stringify(takeMeta, null, 2)}\n`);
  writeMeta();

  // Combined live progress state across all storyboard scenes.
  const sceneWeights = opts.storyboard.scenes.map((s) => Math.max(1000, estimateSceneMs(s)));
  const totalWeight = sceneWeights.reduce((a, b) => a + b, 0) || 1;
  const sceneDone = new Array<number>(opts.storyboard.scenes.length).fill(0);
  const sceneAttempt = new Array<number>(opts.storyboard.scenes.length).fill(1);
  let activeWorkers = 0;
  let phase: ProgressSnapshot["phase"] = "setup";
  let lastSceneIdx = 0;
  let lastStep = {
    index: 0,
    total: opts.storyboard.scenes[0]?.steps.length ?? 0,
    label: "starting workers",
  };

  const emitProgress = () => {
    if (!opts.onProgress) return;
    const elapsedMs = Date.now() - startedWallAt;
    const doneWeight = sceneWeights.reduce((acc, w, i) => acc + w * (sceneDone[i] ?? 0), 0);
    const fraction = Math.min(1, Math.max(0, doneWeight / totalWeight));
    const etaMs =
      fraction > 0.05 && fraction < 1
        ? Math.max(0, Math.round((elapsedMs / fraction) * (1 - fraction)))
        : Math.max(
            0,
            Math.round((totalWeight / Math.max(1, schedule.effectiveWorkers)) * (1 - fraction)),
          );
    const curScene = opts.storyboard.scenes[lastSceneIdx] ?? opts.storyboard.scenes[0];
    opts.onProgress({
      scene: {
        index: lastSceneIdx,
        total: opts.storyboard.scenes.length,
        id: curScene?.id ?? "",
        title: curScene?.title ?? "",
      },
      step: lastStep,
      fraction: phase === "done" ? 1 : fraction,
      scenes: opts.storyboard.scenes.map((s, i) => ({
        id: s.id,
        title: s.title,
        weight: sceneWeights[i] as number,
        done: sceneDone[i] ?? 0,
        attempt: sceneAttempt[i] ?? 1,
      })),
      elapsedMs,
      etaMs: phase === "done" || phase === "failed" ? 0 : etaMs,
      attempt: Math.max(1, ...sceneAttempt),
      phase,
      workers: { active: activeWorkers, max: schedule.effectiveWorkers },
    });
  };
  emitProgress();
  const ticker = opts.onProgress ? setInterval(emitProgress, 1000) : undefined;

  // Shared fail-fast AbortController linked to the take's signal.
  const takeAc = new AbortController();
  const onOuterAbort = () => takeAc.abort();
  if (opts.signal?.aborted) takeAc.abort();
  else opts.signal?.addEventListener("abort", onOuterAbort, { once: true });

  // Atomic shared in-flight fix budget across all workers.
  const sharedFixBudget: SharedFixBudget = {
    used: 0,
    max: opts.maxInFlightFixes ?? 3,
  };
  const coordinatedGuard = opts.sessionGuard
    ? createCoordinatedSessionGuard(opts.sessionGuard)
    : undefined;

  const artifacts: ChainCaptureArtifact[] = [];
  let sumWorkerMs = 0;
  let firstFailure: Error | undefined;
  let firstFailureInfo: TakeFailure | undefined;
  const failedDiagnostics: string[] = [];

  const runChain = async (chain: RecordingChain): Promise<void> => {
    if (takeAc.signal.aborted) return;
    const chainDir = path.join(workersRoot, `chain-${chain.index}`);
    const chainStarted = Date.now();
    activeWorkers++;
    phase = "recording";
    emitProgress();
    try {
      const subSb = subStoryboardForChain(opts.storyboard, chain);
      const res = await recordTakeSerial({
        ...opts,
        workers: 1,
        overrideTakeDir: chainDir,
        storyboard: subSb,
        seed: chainSeed(baseSeed, chain.index),
        encode: false,
        keepFrames: true,
        sharedFixBudget,
        ...(coordinatedGuard ? { sessionGuard: coordinatedGuard } : {}),
        skipLeadIn: chain.index > 0,
        skipTail: chain.index < schedule.chains.length - 1,
        signal: takeAc.signal,
        onProgress: (snap) => {
          for (let j = 0; j < chain.sceneIndices.length; j++) {
            const gIdx = chain.sceneIndices[j] as number;
            const localScene = snap.scenes[j];
            if (localScene) {
              sceneDone[gIdx] = localScene.done;
              sceneAttempt[gIdx] = localScene.attempt;
            }
          }
          const activeGlobal = chain.sceneIndices[snap.scene.index] ?? chain.sceneIndices[0] ?? 0;
          lastSceneIdx = activeGlobal;
          lastStep = snap.step;
          if (snap.phase === "recovering") phase = "recovering";
          else if (phase !== "failed") phase = "recording";
          emitProgress();
        },
      });
      sumWorkerMs += Math.max(0, Date.now() - chainStarted);
      for (const gIdx of chain.sceneIndices) sceneDone[gIdx] = 1;
      const chainMeta = readJson<{
        stalls?: number;
        sceneTimes?: Record<
          string,
          { timeMs?: number; madeMs: number; heldMs: number; shortMs: number }
        >;
        diagnostics?: string[];
      }>(path.join(chainDir, "take.json"));
      artifacts.push({
        chain,
        chainDir,
        events: res.events,
        segments: res.segments,
        durationMs: res.durationMs,
        frameSize:
          res.capture.width && res.capture.height
            ? { width: res.capture.width, height: res.capture.height }
            : undefined,
        ...(res.inFlightFixes ? { inFlightFixes: res.inFlightFixes } : {}),
        ...(res.patchedStoryboard ? { patchedStoryboard: res.patchedStoryboard } : {}),
        stalls: chainMeta?.stalls ?? 0,
        sceneTimes: chainMeta?.sceneTimes ?? {},
        diagnostics: chainMeta?.diagnostics ?? [],
      });
    } catch (err) {
      sumWorkerMs += Math.max(0, Date.now() - chainStarted);
      const isOuterCancel = Boolean(opts.signal?.aborted);
      // Preserve the FIRST real scene failure and trigger fail-fast cancellation of sibling workers.
      if (!firstFailure && !isOuterCancel) {
        firstFailure = err as Error;
        const chainMeta = readJson<{ failure?: TakeFailure; diagnostics?: string[] }>(
          path.join(chainDir, "take.json"),
        );
        if (chainMeta?.failure) firstFailureInfo = chainMeta.failure;
        for (const relDiag of chainMeta?.diagnostics ?? []) {
          const src = path.join(chainDir, relDiag);
          if (!fs.existsSync(src)) continue;
          const dstRel = path.join("diagnostics", `chain-${chain.index}-${path.basename(relDiag)}`);
          const dst = path.join(takeDir, dstRel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.cpSync(src, dst, { recursive: true });
          failedDiagnostics.push(dstRel);
        }
        takeAc.abort();
      }
      throw err;
    } finally {
      activeWorkers = Math.max(0, activeWorkers - 1);
      emitProgress();
    }
  };

  try {
    for (const wave of schedule.waves) {
      if (takeAc.signal.aborted) break;
      if (wave.mode === "serial" || wave.chains.length <= 1) {
        for (const chain of wave.chains) {
          if (takeAc.signal.aborted) break;
          await runChain(chain).catch(() => undefined);
        }
      } else {
        await runBoundedPool(wave.chains, schedule.effectiveWorkers, takeAc.signal, runChain);
      }
      if (firstFailure || opts.signal?.aborted) break;
    }

    if (opts.signal?.aborted) {
      phase = "failed";
      emitProgress();
      takeMeta.status = "cancelled";
      takeMeta.error = "recording cancelled";
      takeMeta.durationMs = 0;
      writeMeta();
      throw new Error("recording cancelled");
    }

    if (firstFailure) {
      phase = "failed";
      emitProgress();
      takeMeta.status = "failed";
      takeMeta.error = firstFailure.message;
      takeMeta.failure = firstFailureInfo ?? {
        kind: "error",
        stalls: 0,
        message: firstFailure.message,
      };
      if (failedDiagnostics.length) takeMeta.diagnostics = failedDiagnostics;
      takeMeta.durationMs = 0;
      writeMeta();
      throw firstFailure;
    }

    const captureWallMs = Math.max(1, Date.now() - startedWallAt);
    const stitched = stitchChainCaptures({
      takeDir,
      storyboard: opts.storyboard,
      fps: opts.fps,
      artifacts,
    });
    if (!stitched.frames.length) throw new Error("screencast produced no frames");

    const stats = computeStats(
      stitched.frames.map((f) => ({ ...f, ts: f.t })),
      0,
      stitched.durationMs,
      [],
      stitched.frameSize,
    );
    const parallelSummary: ParallelTakeSummary = {
      workers: schedule.effectiveWorkers,
      waves: schedule.waves.length,
      chains: schedule.chains.length,
      captureWallMs,
      sumWorkerMs,
      speedup: sumWorkerMs > 0 ? Math.max(1, +(sumWorkerMs / captureWallMs).toFixed(2)) : 1,
    };

    takeMeta.segments = stitched.segments;
    takeMeta.stalls = stitched.stalls;
    takeMeta.durationMs = stitched.durationMs;
    takeMeta.captureStats = stats;
    takeMeta.layout = { snapshots: stitched.layoutSnapshots, file: "layout.jsonl" };
    takeMeta.parallel = parallelSummary;
    if (Object.keys(stitched.sceneTimes).length) takeMeta.sceneTimes = stitched.sceneTimes;
    if (stitched.inFlightFixes.length) {
      takeMeta.inFlightFixes = stitched.inFlightFixes;
      takeMeta.baseStoryboardVersion = opts.storyboardVersion;
    }
    if (stitched.diagnostics.length) takeMeta.diagnostics = stitched.diagnostics;
    takeMeta.status = "captured";
    writeMeta();

    const result: TakeResult = {
      takeId,
      takeDir,
      events: stitched.events,
      scenes: stitched.scenes,
      segments: stitched.segments,
      capture: stats,
      durationMs: stitched.durationMs,
      parallel: parallelSummary,
      ...(stitched.inFlightFixes.length
        ? {
            inFlightFixes: stitched.inFlightFixes,
            patchedStoryboard: stitched.patchedStoryboard,
          }
        : {}),
    };

    if (opts.encode !== false) {
      phase = "encoding";
      emitProgress();
      const rawVideo = path.join(takeDir, "raw.mp4");
      result.encodeMs = await encodeMaster(
        takeDir,
        {
          frames: stitched.frames.map((f) => ({ ...f, ts: f.t })),
          t0: 0,
          endTs: stitched.durationMs,
        },
        rawVideo,
        { fps: opts.fps },
      );
      result.rawVideo = rawVideo;
      takeMeta.encodeMs = result.encodeMs;
      takeMeta.status = "ok";
      if (!opts.keepFrames) {
        fs.rmSync(path.join(takeDir, "frames"), { recursive: true, force: true });
        fs.rmSync(workersRoot, { recursive: true, force: true });
        takeMeta.frames = "pruned";
      }
      writeMeta();
    } else if (!opts.keepFrames) {
      fs.rmSync(workersRoot, { recursive: true, force: true });
    }

    phase = "done";
    emitProgress();
    return result;
  } finally {
    if (ticker) clearInterval(ticker);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
}
