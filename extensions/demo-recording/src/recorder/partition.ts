/**
 * S6b parallel recording schedule planner:
 * - Partitions a storyboard into contiguous scene chains split at every scene
 *   that declares a `deep_link` (preserving UI continuity for scenes without
 *   `deep_link`).
 * - Classifies each chain using `stateChanges()` from `replay-guard.ts`.
 * - Groups consecutive read-only chains into parallel waves (scheduled longest
 *   estimated duration first across up to `workers` browsers) while keeping
 *   every mutating chain as an exclusive serial barrier in storyboard order so
 *   concurrent workers never race on shared app/server state.
 */

import type { Scene, Storyboard } from "../storyboard/types.ts";
import { estimateStepMs } from "./progress.ts";
import { type ReplayHazard, stateChanges } from "./replay-guard.ts";

export interface RecordingChain {
  /** 0-based chain index in exact storyboard order (used for stitching). */
  index: number;
  /** 0-based indices into `storyboard.scenes`. */
  sceneIndices: number[];
  scenes: Scene[];
  /** Entry URL for this chain (first scene's `deep_link`, or `storyboard.start_url` for chain 0). */
  startUrl: string;
  /** True when any scene in this chain contains a state-changing step (runs as a serial barrier). */
  mutating: boolean;
  hazards: ReplayHazard[];
  /** Static estimated recording time (ms) for LPT scheduling. */
  estimatedMs: number;
}

export interface RecordingWave {
  index: number;
  mode: "parallel" | "serial";
  /** Chains to execute in this wave (parallel waves ordered longest-first for LPT scheduling). */
  chains: RecordingChain[];
}

export interface RecordingSchedule {
  requestedWorkers: number;
  effectiveWorkers: number;
  headedDowngraded: boolean;
  canParallelize: boolean;
  chains: RecordingChain[];
  waves: RecordingWave[];
}

export function estimateSceneMs(scene: Scene): number {
  const stepSum = scene.steps.reduce((acc, s) => acc + estimateStepMs(s), 0);
  return Math.max(stepSum, scene.time ?? 0);
}

/**
 * Partition `storyboard` into ordered execution waves for up to `workers`
 * concurrent browsers. Pure and deterministic.
 */
export function planRecordingSchedule(
  storyboard: Storyboard,
  workers: number,
  opts: { headed?: boolean } = {},
): RecordingSchedule {
  const requestedWorkers = Math.min(4, Math.max(1, Math.floor(workers || 1)));
  const headedDowngraded = Boolean(opts.headed && requestedWorkers > 1);
  const effectiveWorkers = headedDowngraded ? 1 : requestedWorkers;

  const chains: RecordingChain[] = [];
  for (let i = 0; i < storyboard.scenes.length; i++) {
    const scene = storyboard.scenes[i] as Scene;
    const startsNew = i === 0 || Boolean(scene.deep_link?.trim());
    if (startsNew || !chains.length) {
      chains.push({
        index: chains.length,
        sceneIndices: [i],
        scenes: [scene],
        startUrl: scene.deep_link?.trim() || storyboard.start_url,
        mutating: false,
        hazards: [],
        estimatedMs: 0,
      });
    } else {
      const cur = chains[chains.length - 1] as RecordingChain;
      cur.sceneIndices.push(i);
      cur.scenes.push(scene);
    }
  }

  for (const chain of chains) {
    chain.hazards = chain.scenes.flatMap(stateChanges);
    chain.mutating = chain.hazards.length > 0;
    chain.estimatedMs = chain.scenes.reduce((acc, s) => acc + estimateSceneMs(s), 0);
  }

  // Group consecutive read-only chains into parallel waves; mutating chains are exclusive serial barriers.
  const waves: RecordingWave[] = [];
  let pendingReadOnly: RecordingChain[] = [];

  const flushReadOnly = () => {
    if (!pendingReadOnly.length) return;
    const isParallel = effectiveWorkers > 1 && pendingReadOnly.length >= 2;
    const ordered = isParallel
      ? [...pendingReadOnly].sort((a, b) => b.estimatedMs - a.estimatedMs || a.index - b.index)
      : [...pendingReadOnly];
    waves.push({
      index: waves.length,
      mode: isParallel ? "parallel" : "serial",
      chains: ordered,
    });
    pendingReadOnly = [];
  };

  for (const chain of chains) {
    if (chain.mutating) {
      flushReadOnly();
      waves.push({
        index: waves.length,
        mode: "serial",
        chains: [chain],
      });
    } else {
      pendingReadOnly.push(chain);
    }
  }
  flushReadOnly();

  const canParallelize =
    effectiveWorkers > 1 && waves.some((w) => w.mode === "parallel" && w.chains.length >= 2);

  return {
    requestedWorkers,
    effectiveWorkers,
    headedDowngraded,
    canParallelize,
    chains,
    waves,
  };
}

/** Build a self-contained sub-storyboard containing only one chain's scenes. */
export function subStoryboardForChain(storyboard: Storyboard, chain: RecordingChain): Storyboard {
  return {
    ...storyboard,
    start_url: chain.startUrl,
    scenes: chain.scenes.map((s) => structuredClone(s)),
  };
}

/** Deterministic per-chain RNG seed derived from the take's base seed + chain index. */
export function chainSeed(baseSeed: number, chainIndex: number): number {
  return (baseSeed ^ Math.imul(chainIndex + 1, 0x9e3779b1)) >>> 0 || 1;
}
