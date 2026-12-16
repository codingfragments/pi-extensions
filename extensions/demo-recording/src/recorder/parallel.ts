/**
 * S6b parallel recording orchestrator: executes independent read-only scene
 * chains concurrently across up to `recording.workers` isolated browsers (with
 * mutating chains running as exclusive serial barriers), then stitches all
 * chain captures in exact storyboard order into ONE standard `takes/take-NNN/`
 * (`raw.mp4`, `dom/`, `frames.jsonl`, `events.jsonl`, `layout.jsonl`,
 * `attempts.jsonl`, `scenes.json`).
 *
 * Contracts preserved across parallel workers:
 * - Single shared atomic `maxInFlightFixes` & `maxStalls` budgets across the take.
 * - Fail-fast sibling cancellation (including aborting any worker waiting on login).
 * - Take-scoped generation-aware S7 `SessionGuard` (coalesced confirm + single prompt + global pause/refresh).
 * - Exact Item 18 failed-take metadata (`take.json` `failure`, `attempts.jsonl`, `diagnostics`).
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
  type SharedStallBudget,
  type TakeResult,
  recordTakeSerial,
} from "./runner.ts";
import { type ChainCaptureArtifact, mergeWorkerAttempts, stitchChainCaptures } from "./stitch.ts";

/** Race a shared promise against a per-caller AbortSignal without cancelling the underlying promise for others. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error("recording cancelled"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("recording cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Take-scoped generation-aware coordinator for S7 login-expiry checks across
 * concurrent workers:
 * - Coalesces concurrent `confirm()` probes (at most 1 probe per generation).
 * - Coalesces `waitForLogin()` so only ONE Operator login prompt is shown per expiry.
 * - Rejects stale late-arriving expiry observations (`observedGen < gen`) by letting
 *   the stale worker immediately reopen with the fresh `storageState` without re-prompting.
 * - Exposes `waitIfPaused()` so sibling workers and new chains pause during an active login
 *   and refresh their browser contexts once the new generation is saved.
 * - Propagates `takeSignal` (internal fail-fast abort) into `guard.waitForLogin` so a sibling
 *   failure immediately unblocks any worker waiting for login and cleans up the pending question.
 */
export function createCoordinatedSessionGuard(
  guard: SessionGuard,
  takeSignal?: AbortSignal,
): SessionGuard {
  let gen = 0;
  let inFlightConfirm: { gen: number; promise: Promise<boolean> } | undefined;
  let confirmedExpiry: { gen: number; promise: Promise<void>; release: () => void } | undefined;
  let inFlightLogin: { gen: number; promise: Promise<void> } | undefined;

  const ensurePauseGate = (myGen: number) => {
    if (confirmedExpiry && confirmedExpiry.gen === myGen) return confirmedExpiry;
    let release!: () => void;
    const promise = new Promise<void>((r) => {
      release = r;
    });
    confirmedExpiry = { gen: myGen, promise, release };
    return confirmedExpiry;
  };

  const clearPauseGate = (myGen: number) => {
    if (confirmedExpiry && confirmedExpiry.gen === myGen) {
      const gate = confirmedExpiry;
      confirmedExpiry = undefined;
      gate.release();
    }
  };

  const waitIfPaused = async (signal?: AbortSignal): Promise<void> => {
    const sig = signal ?? takeSignal;
    if (sig?.aborted) throw new Error("recording cancelled");
    if (inFlightLogin) {
      await raceAbort(inFlightLogin.promise, sig);
      return;
    }
    if (confirmedExpiry && confirmedExpiry.gen === gen) {
      await raceAbort(confirmedExpiry.promise, sig);
    }
  };

  return {
    generation: () => gen,
    waitIfPaused,
    suspect: (page) => guard.suspect(page),
    confirm: async (observedGeneration) => {
      if (observedGeneration !== undefined && observedGeneration < gen) {
        // Another worker already refreshed the saved login: this stale browser must reopen without probing.
        return true;
      }
      if (inFlightLogin || (confirmedExpiry && confirmedExpiry.gen === gen)) return true;
      if (inFlightConfirm && inFlightConfirm.gen === gen) {
        return inFlightConfirm.promise;
      }
      const myGen = gen;
      const p = guard
        .confirm(myGen)
        .then((expired) => {
          // Immediately latch pause gate on positive confirmation so no second probe or new step runs during segment cleanup.
          if (expired && gen === myGen) ensurePauseGate(myGen);
          return expired;
        })
        .finally(() => {
          if (inFlightConfirm?.promise === p) inFlightConfirm = undefined;
        });
      inFlightConfirm = { gen: myGen, promise: p };
      return p;
    },
    waitForLogin: async (info, signal, observedGeneration) => {
      const sig = signal ?? takeSignal;
      if (sig?.aborted) throw new Error("recording cancelled");
      if (observedGeneration !== undefined && observedGeneration < gen) {
        // Fresh login already saved for a newer generation: return immediately so worker reopens with new state.
        return;
      }
      if (inFlightLogin) {
        await raceAbort(inFlightLogin.promise, sig);
        return;
      }
      const myGen = gen;
      ensurePauseGate(myGen);
      const p = (async () => {
        await guard.waitForLogin(info, takeSignal ?? signal, myGen);
        if (gen === myGen) gen = myGen + 1;
      })().finally(() => {
        if (inFlightLogin?.promise === p) inFlightLogin = undefined;
        clearPauseGate(myGen);
      });
      inFlightLogin = { gen: myGen, promise: p };
      await raceAbort(p, sig);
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

  // Combined live progress state across all storyboard scenes (1-based scene index matching ProgressTracker).
  const sceneRawWeights = opts.storyboard.scenes.map((s) => Math.max(1000, estimateSceneMs(s)));
  const totalWeight = sceneRawWeights.reduce((a, b) => a + b, 0) || 1;
  const sceneWeights = sceneRawWeights.map((w) => w / totalWeight);
  const sceneDone = new Array<number>(opts.storyboard.scenes.length).fill(0);
  const sceneAttempt = new Array<number>(opts.storyboard.scenes.length).fill(1);
  let activeWorkers = 0;
  let phase: ProgressSnapshot["phase"] = "setup";
  let encodeProgress: { fraction: number; etaSec?: number } | undefined;
  let lastSceneIdx = 0;
  let lastStep = {
    index: 0,
    total: opts.storyboard.scenes[0]?.steps.length ?? 0,
    label: "starting workers",
  };
  let activeSlow: ProgressSnapshot["slow"] | undefined;

  const emitProgress = () => {
    if (!opts.onProgress) return;
    const elapsedMs = Date.now() - startedWallAt;
    const fraction = Math.min(
      1,
      Math.max(
        0,
        sceneWeights.reduce((acc, w, i) => acc + w * (sceneDone[i] ?? 0), 0),
      ),
    );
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
        index: lastSceneIdx + 1,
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
      attempt: sceneAttempt[lastSceneIdx] ?? 1,
      phase,
      ...(phase === "encoding" && encodeProgress ? { encode: encodeProgress } : {}),
      ...(activeSlow ? { slow: activeSlow } : {}),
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

  // Atomic shared take-wide budgets across all workers.
  const sharedFixBudget: SharedFixBudget = {
    used: 0,
    max: opts.maxInFlightFixes ?? 3,
  };
  const sharedStallBudget: SharedStallBudget = {
    used: 0,
    max: opts.maxStalls ?? 3,
  };
  const coordinatedGuard = opts.sessionGuard
    ? createCoordinatedSessionGuard(opts.sessionGuard, takeAc.signal)
    : undefined;

  opts.onEvent?.({
    t: 0,
    type: "take-start",
    data: { url: opts.storyboard.start_url, parallel: true },
  });

  const artifacts: ChainCaptureArtifact[] = [];
  let sumWorkerMs = 0;
  let firstFailure: Error | undefined;
  let firstFailureInfo: TakeFailure | undefined;
  const failedDiagnostics: string[] = [];

  const recordFailure = (err: Error, chain?: RecordingChain, chainDir?: string) => {
    const isOuterCancel = Boolean(opts.signal?.aborted);
    if (!firstFailure && !isOuterCancel) {
      firstFailure = err;
      // Abort sibling workers IMMEDIATELY before best-effort diagnostic copies.
      takeAc.abort();
      if (chain && chainDir) {
        try {
          const chainMeta = readJson<{ failure?: TakeFailure; diagnostics?: string[] }>(
            path.join(chainDir, "take.json"),
          );
          if (chainMeta?.failure) firstFailureInfo = chainMeta.failure;
          for (const relDiag of chainMeta?.diagnostics ?? []) {
            const src = path.join(chainDir, relDiag);
            if (!fs.existsSync(src)) continue;
            const dstRel = path.join(
              "diagnostics",
              `chain-${chain.index}-${path.basename(relDiag)}`,
            );
            const dst = path.join(takeDir, dstRel);
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.cpSync(src, dst, { recursive: true });
            failedDiagnostics.push(dstRel);
          }
        } catch {
          // diagnostic copy is best-effort; sibling abort already fired
        }
      }
    }
  };

  const runChain = async (chain: RecordingChain): Promise<void> => {
    if (takeAc.signal.aborted) return;
    // Pause launching a new chain while another worker is handling an active S7 login expiry.
    if (coordinatedGuard?.waitIfPaused) {
      await coordinatedGuard.waitIfPaused(takeAc.signal);
    }
    if (takeAc.signal.aborted) return;
    const chainDir = path.join(workersRoot, `chain-${chain.index}`);
    const chainStarted = Date.now();
    activeWorkers++;
    try {
      phase = "recording";
      emitProgress();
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
        sharedStallBudget,
        ...(coordinatedGuard ? { sessionGuard: coordinatedGuard } : {}),
        skipLeadIn: chain.index > 0,
        skipTail: chain.index < schedule.chains.length - 1,
        signal: takeAc.signal,
        // Suppress worker-level take-start/take-end wrappers and tag provisional chain-local timestamps.
        onEvent: opts.onEvent
          ? (ev) => {
              if (ev.type === "take-start" || ev.type === "take-end") return;
              opts.onEvent?.({
                ...ev,
                data: { ...(ev.data ?? {}), chain: chain.index, localT: ev.t },
              });
            }
          : undefined,
        onProgress: (snap) => {
          for (let j = 0; j < chain.sceneIndices.length; j++) {
            const gIdx = chain.sceneIndices[j] as number;
            const localScene = snap.scenes[j];
            if (localScene) {
              sceneDone[gIdx] = localScene.done;
              sceneAttempt[gIdx] = localScene.attempt;
            }
          }
          // Serial ProgressTracker uses 1-based scene.index; convert to 0-based before indexing chain.sceneIndices.
          const localIdx = Math.max(
            0,
            Math.min(chain.sceneIndices.length - 1, snap.scene.index - 1),
          );
          const activeGlobal = chain.sceneIndices[localIdx] ?? chain.sceneIndices[0] ?? 0;
          lastSceneIdx = activeGlobal;
          lastStep = snap.step;
          activeSlow = snap.slow;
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
      recordFailure(err as Error, chain, chainDir);
      throw err;
    } finally {
      activeWorkers = Math.max(0, activeWorkers - 1);
      try {
        emitProgress();
      } catch {
        // never mask worker failure inside finally
      }
    }
  };

  const writeTerminalFailure = (err: Error) => {
    const isCancel = Boolean(opts.signal?.aborted);
    phase = "failed";
    try {
      emitProgress();
    } catch {
      // ignore
    }
    try {
      mergeWorkerAttempts(takeDir, workersRoot);
    } catch {
      // best-effort attempt merge
    }
    takeMeta.status = isCancel ? "cancelled" : "failed";
    takeMeta.error = isCancel ? "recording cancelled" : err.message;
    if (!isCancel) {
      takeMeta.failure = firstFailureInfo ?? {
        kind: "error",
        stalls: sharedStallBudget.used,
        message: err.message,
      };
      if (failedDiagnostics.length) takeMeta.diagnostics = failedDiagnostics;
    }
    takeMeta.stalls = sharedStallBudget.used;
    takeMeta.durationMs = 0;
    writeMeta();
  };

  try {
    for (const wave of schedule.waves) {
      if (takeAc.signal.aborted) break;
      if (wave.mode === "serial" || wave.chains.length <= 1) {
        for (const chain of wave.chains) {
          if (takeAc.signal.aborted) break;
          await runChain(chain).catch((err) => {
            recordFailure(err as Error);
          });
        }
      } else {
        const poolResults = await runBoundedPool(
          wave.chains,
          schedule.effectiveWorkers,
          takeAc.signal,
          runChain,
        );
        for (const r of poolResults) {
          if (r.status === "rejected") recordFailure(r.reason as Error);
        }
      }
      if (firstFailure || opts.signal?.aborted) break;
    }

    if (opts.signal?.aborted) {
      const cancelErr = new Error("recording cancelled");
      writeTerminalFailure(cancelErr);
      throw cancelErr;
    }

    if (firstFailure) {
      writeTerminalFailure(firstFailure);
      throw firstFailure;
    }

    if (artifacts.length !== schedule.chains.length) {
      const missingErr = new Error(
        `parallel recording completed with ${artifacts.length} of ${schedule.chains.length} chains`,
      );
      writeTerminalFailure(missingErr);
      throw missingErr;
    }

    // Stitch & encode inside terminal error/cancel protection so take.json never stays stale.
    try {
      const captureWallMs = Math.max(1, Date.now() - startedWallAt);
      const stitched = stitchChainCaptures({
        takeDir,
        storyboard: opts.storyboard,
        fps: opts.fps,
        artifacts,
      });
      if (!stitched.frames.length) throw new Error("screencast produced no frames");

      if (opts.signal?.aborted) throw new Error("recording cancelled");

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
      takeMeta.stalls = sharedStallBudget.used;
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
        encodeProgress = { fraction: 0 };
        activeSlow = undefined;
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
          {
            fps: opts.fps,
            ...(opts.signal ? { signal: opts.signal } : {}),
            onProgress: (ep) => {
              encodeProgress = {
                fraction: ep.fraction,
                ...(ep.etaSec !== undefined ? { etaSec: ep.etaSec } : {}),
              };
              emitProgress();
            },
          },
        );
        // Recheck cancellation before committing success & pruning frames.
        if (opts.signal?.aborted) throw new Error("recording cancelled");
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

      opts.onEvent?.({ t: stitched.durationMs, type: "take-end" });
      phase = "done";
      emitProgress();
      return result;
    } catch (postErr) {
      writeTerminalFailure(postErr as Error);
      throw postErr;
    }
  } finally {
    if (ticker) clearInterval(ticker);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
}
