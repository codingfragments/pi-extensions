/**
 * S6 parallel discovery fanout orchestrator: runs 2–6 read-only explorer lanes
 * concurrently against an open parent `DiscoverySession`, publishes per-lane
 * progress events on the bus, debits actual lane budget to the parent, and
 * merges screens, targets, measured coverage, and deduplicated findings back
 * into the parent session and project.
 */

import fs from "node:fs";
import path from "node:path";
import type { EventBus } from "../bus.ts";
import type { RegistryLike } from "../models.ts";
import type { ModelAccess } from "../recorder/improvise.ts";
import type { Target } from "../storyboard/types.ts";
import type { AppInfo } from "../workdir/layout.ts";
import {
  type LaneProgressUpdate,
  type LaneResult,
  type LaneTask,
  pickVisionModels,
  runDiscoveryLane,
} from "./lane-worker.ts";
import {
  type FanoutResult,
  type FanoutStatus,
  dedupeLaneFindings,
  persistMergedFindings,
  sliceLaneBudgets,
} from "./merge.ts";
import type { DiscoveryBudgets, DiscoverySession } from "./session.ts";

export interface FanoutLaneSpec {
  area: string;
  goal: string;
  startUrl?: string;
  routes?: string[];
  budget?: Partial<DiscoveryBudgets>;
}

export interface RunFanoutOptions {
  parentSession: DiscoverySession;
  root: string;
  projectDir: string;
  projectSlug: string;
  app: AppInfo;
  viewport: { width: number; height: number };
  briefSummary?: string;
  lanes: FanoutLaneSpec[];
  access: ModelAccess;
  registry?: RegistryLike;
  modelSpecs: string[];
  bus: EventBus;
  callTimeoutSec?: number;
  browserLog?: boolean;
  browserMemoryMb?: number;
  settleMaxMs?: number;
  signal?: AbortSignal;
}

export async function runDiscoveryFanout(opts: RunFanoutOptions): Promise<FanoutResult> {
  if (opts.lanes.length < 2 || opts.lanes.length > 6) {
    throw new Error(
      `parallel discovery fanout takes 2 to 6 lanes (got ${opts.lanes.length}); for 1 area use serial look/act`,
    );
  }

  // Validate declared plan areas when a plan exists so lanes map cleanly to real areas.
  const currentMeasure = opts.parentSession.measure();
  if (currentMeasure.planned) {
    const valid = new Map(currentMeasure.areas.map((a) => [a.name.toLowerCase(), a.name]));
    for (const l of opts.lanes) {
      if (!valid.has(l.area.trim().toLowerCase())) {
        throw new Error(
          `lane area "${l.area}" is not in the declared discovery plan (${currentMeasure.areas.map((a) => a.name).join(", ")})`,
        );
      }
    }
  }

  // Validate at least one authenticated vision-capable model up front before opening any lane browsers.
  const eligible = pickVisionModels(opts.modelSpecs, opts.access, opts.registry);
  const primarySpec = eligible[0]?.spec as string;

  // Compute exact remaining chargeable budget and shared absolute deadline (throws if exhausted).
  const remaining = opts.parentSession.remainingBudget();
  const slices = sliceLaneBudgets(
    remaining,
    opts.lanes.length,
    opts.lanes.map((l) => l.budget),
  );

  // Reserve the parent session so concurrent serial browser calls cannot overspend the sliced budget.
  opts.parentSession.beginFanout();
  try {
    return await runReservedFanout(opts, primarySpec, remaining, slices);
  } finally {
    opts.parentSession.endFanout();
  }
}

async function runReservedFanout(
  opts: RunFanoutOptions,
  primarySpec: string,
  remaining: { screens: number; actions: number; remainingMs: number; deadlineAt: number },
  slices: DiscoveryBudgets[],
): Promise<FanoutResult> {
  // Allocate monotonic lane IDs so sequential fanouts never overwrite earlier lane evidence.
  const { indices, fanoutSeq } = opts.parentSession.allocateLaneIndices(opts.lanes.length);

  const tasks: LaneTask[] = opts.lanes.map((spec, i) => {
    const slice = slices[i] as DiscoveryBudgets;
    const laneDeadline = Math.min(
      remaining.deadlineAt,
      Date.now() + Math.max(1000, Math.floor(slice.discoveryMinutes * 60_000)),
    );
    return {
      index: indices[i] as number,
      area: spec.area.trim(),
      goal: spec.goal.trim(),
      ...(spec.startUrl ? { startUrl: spec.startUrl } : {}),
      ...(spec.routes?.length ? { routes: spec.routes } : {}),
      budget: slice,
      deadlineAt: laneDeadline,
    };
  });

  const sampleBudget = tasks[0]?.budget;
  opts.bus.publish(
    "discovery.lanes-announced",
    {
      session: opts.parentSession.id,
      fanoutSeq,
      laneCount: tasks.length,
      model: primarySpec,
      areas: tasks.map((t) => t.area),
      lanes: tasks.map((t) => ({ lane: `lane-${t.index}`, index: t.index, area: t.area })),
      perLaneBudget: sampleBudget,
      message: `started ${tasks.length} read-only discovery lanes on ${primarySpec} (${tasks.map((t) => t.area).join(" · ")}; ~${sampleBudget?.discoveryScreens ?? 0} screens/lane)`,
    },
    opts.projectSlug,
  );

  const startedAt = Date.now();
  const onLaneProgress = (u: LaneProgressUpdate) => {
    opts.bus.publish(
      "discovery.lane-progress",
      {
        session: opts.parentSession.id,
        fanoutSeq,
        ...u,
        message: `${u.lane} (${u.area}) · ${u.status} · ${u.screens}/${u.maxScreens} screens · ${u.note}`,
      },
      opts.projectSlug,
    );
  };

  const settled = await Promise.allSettled(
    tasks.map((task) =>
      runDiscoveryLane({
        task,
        root: opts.root,
        app: opts.app,
        parentSessionId: opts.parentSession.id,
        parentDir: opts.parentSession.dir,
        viewport: opts.viewport,
        storageState: opts.parentSession.savedStorageState(),
        briefSummary: opts.briefSummary,
        access: opts.access,
        registry: opts.registry,
        modelSpecs: opts.modelSpecs,
        bus: opts.bus,
        project: opts.projectSlug,
        callTimeoutSec: opts.callTimeoutSec,
        browserLog: opts.browserLog,
        browserMemoryMb: opts.browserMemoryMb,
        settleMaxMs: opts.settleMaxMs,
        signal: opts.signal,
        onProgress: onLaneProgress,
      }),
    ),
  );

  const laneResults: LaneResult[] = settled.map((s, i) => {
    if (s.status === "fulfilled") return s.value;
    const task = tasks[i] as LaneTask;
    const msg = (s.reason as Error)?.message ?? String(s.reason);
    return {
      lane: `lane-${task.index}`,
      index: task.index,
      area: task.area,
      status: opts.signal?.aborted ? "cancelled" : "failed",
      model: primarySpec,
      summary: `Lane crashed: ${msg}`,
      screens: [],
      findings: [],
      verifiedTargets: {},
      seenTargets: [],
      blockedActions: [],
      actionRecords: [],
      spentScreens: 0,
      spentActions: 0,
      durationMs: Math.max(0, Date.now() - startedAt),
      error: msg,
      budget: {
        screens: `0/${task.budget.discoveryScreens}`,
        actions: `0/${task.budget.discoveryActions}`,
        minutes: `0.0/${task.budget.discoveryMinutes}`,
        exhausted: false,
      },
    };
  });

  // Merge lane action logs, seen/verified targets, actual spent budget, and verified-done areas into parent session.
  const allRecords = laneResults.flatMap((l) => l.actionRecords);
  const allSeen = new Set<string>();
  const allVerified = new Map<string, Target>();
  const candidateDoneAreas: string[] = [];
  let spentScreens = 0;
  let spentActions = 0;
  for (const l of laneResults) {
    spentScreens += l.spentScreens;
    spentActions += l.spentActions;
    for (const k of l.seenTargets) allSeen.add(k);
    for (const [k, t] of Object.entries(l.verifiedTargets)) allVerified.set(k, t);
    if (l.status === "done" && l.screens.length > 0) candidateDoneAreas.push(l.area);
  }
  if (!opts.parentSession.isClosed) {
    // ingestLaneResults only marks an area done if measureAreas actually attributed >= 1 look to it.
    opts.parentSession.ingestLaneResults(allRecords, allSeen, allVerified, candidateDoneAreas, {
      screens: spentScreens,
      actions: spentActions,
    });
  }

  // Deduplicate & persist findings across distinct lanes into findings.jsonl.
  const rawFindings = laneResults.flatMap((l) =>
    l.findings.map((finding) => ({ lane: l.lane, area: l.area, finding })),
  );
  const { merged, dedupedCount } = dedupeLaneFindings(rawFindings);
  const mergedFindings = persistMergedFindings(opts.projectDir, merged);

  const wallMs = Math.max(1, Date.now() - startedAt);
  const sumLaneMs = laneResults.reduce((acc, l) => acc + l.durationMs, 0);
  const speedup = sumLaneMs > 0 ? Math.max(1, sumLaneMs / wallMs) : 1;
  const failedLanes = laneResults.filter((l) => l.status === "failed").length;
  const cancelled =
    Boolean(opts.signal?.aborted) || laneResults.some((l) => l.status === "cancelled");
  const status: FanoutStatus = cancelled
    ? "cancelled"
    : failedLanes === laneResults.length
      ? "failed"
      : failedLanes > 0
        ? "partial"
        : "done";

  const actualModel = laneResults.find((l) => l.model)?.model ?? primarySpec;

  const result: FanoutResult = {
    sessionId: opts.parentSession.id,
    fanoutSeq,
    model: actualModel,
    status,
    failedLanes,
    laneCount: laneResults.length,
    wallMs,
    sumLaneMs,
    speedup,
    lanes: laneResults,
    mergedFindings,
    dedupedCount,
    cancelled,
  };

  try {
    const lanesDir = path.join(opts.parentSession.dir, "lanes");
    fs.mkdirSync(lanesDir, { recursive: true });
    const summaryPayload = `${JSON.stringify(
      {
        sessionId: result.sessionId,
        fanoutSeq: result.fanoutSeq,
        model: result.model,
        status: result.status,
        failedLanes: result.failedLanes,
        laneCount: result.laneCount,
        wallMs: result.wallMs,
        sumLaneMs: result.sumLaneMs,
        speedup: +result.speedup.toFixed(2),
        dedupedCount: result.dedupedCount,
        cancelled: result.cancelled,
        spentScreens,
        spentActions,
        lanes: laneResults.map((l) => ({
          lane: l.lane,
          area: l.area,
          status: l.status,
          screens: l.screens,
          findings: l.findings.length,
          blockedActions: l.blockedActions.length,
          spentScreens: l.spentScreens,
          spentActions: l.spentActions,
          durationMs: l.durationMs,
          summary: l.summary,
        })),
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(path.join(lanesDir, `merge-${fanoutSeq}.json`), summaryPayload, "utf8");
    fs.writeFileSync(path.join(lanesDir, "merge.json"), summaryPayload, "utf8");
  } catch {
    // non-fatal artifact write
  }

  opts.bus.publish(
    "discovery.lanes-finished",
    {
      session: opts.parentSession.id,
      fanoutSeq,
      laneCount: result.laneCount,
      failedLanes,
      status,
      model: actualModel,
      wallMs: result.wallMs,
      sumLaneMs: result.sumLaneMs,
      speedup: +result.speedup.toFixed(2),
      findings: mergedFindings.length,
      dedupedCount,
      cancelled,
      message: `parallel discovery #${fanoutSeq} (${result.laneCount} lanes) ${status} in ${(wallMs / 1000).toFixed(1)}s · ${mergedFindings.length} finding(s)${dedupedCount ? ` (${dedupedCount} deduped)` : ""}`,
    },
    opts.projectSlug,
  );

  return result;
}
