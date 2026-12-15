/**
 * S6 parallel discovery fanout orchestrator: runs 2–6 read-only explorer lanes
 * concurrently against an open parent `DiscoverySession`, publishes per-lane
 * progress events on the bus, and merges screens, targets, measured coverage,
 * and deduplicated findings back into the parent session and project.
 */

import fs from "node:fs";
import path from "node:path";
import type { EventBus } from "../bus.ts";
import type { ModelAccess } from "../recorder/improvise.ts";
import type { Target } from "../storyboard/types.ts";
import type { AppInfo } from "../workdir/layout.ts";
import {
  type LaneProgressUpdate,
  type LaneResult,
  type LaneTask,
  pickVisionModel,
  runDiscoveryLane,
} from "./lane-worker.ts";
import {
  type FanoutResult,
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

  // Validate vision-capable model up front before opening any lane browsers.
  const picked = pickVisionModel(opts.modelSpecs, opts.access);

  const budgets = opts.parentSession.configuredBudgets();
  const usage = opts.parentSession.usageCounts();
  const remaining = {
    screens: Math.max(opts.lanes.length, budgets.discoveryScreens - usage.screens),
    actions: Math.max(opts.lanes.length, budgets.discoveryActions - usage.actions),
    minutes: Math.max(1, budgets.discoveryMinutes - usage.elapsedMin),
  };
  const slices = sliceLaneBudgets(
    remaining,
    opts.lanes.length,
    opts.lanes.map((l) => l.budget),
  );

  const tasks: LaneTask[] = opts.lanes.map((spec, i) => ({
    index: i + 1,
    area: spec.area.trim(),
    goal: spec.goal.trim(),
    ...(spec.startUrl ? { startUrl: spec.startUrl } : {}),
    ...(spec.routes?.length ? { routes: spec.routes } : {}),
    budget: slices[i] as DiscoveryBudgets,
  }));

  const sampleBudget = tasks[0]?.budget;
  opts.bus.publish(
    "discovery.lanes-announced",
    {
      session: opts.parentSession.id,
      laneCount: tasks.length,
      model: picked.spec,
      areas: tasks.map((t) => t.area),
      perLaneBudget: sampleBudget,
      message: `started ${tasks.length} read-only discovery lanes on ${picked.spec} (${tasks.map((t) => t.area).join(" · ")}; ~${sampleBudget?.discoveryScreens ?? 0} screens/lane)`,
    },
    opts.projectSlug,
  );

  const startedAt = Date.now();
  const onLaneProgress = (u: LaneProgressUpdate) => {
    opts.bus.publish(
      "discovery.lane-progress",
      {
        session: opts.parentSession.id,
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
      model: picked.spec,
      summary: `Lane crashed: ${msg}`,
      screens: [],
      findings: [],
      verifiedTargets: {},
      seenTargets: [],
      blockedActions: [],
      actionRecords: [],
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

  // Merge lane action logs, seen/verified targets, and completed area flags into the parent session.
  const allRecords = laneResults.flatMap((l) => l.actionRecords);
  const allSeen = new Set<string>();
  const allVerified = new Map<string, Target>();
  const doneAreas: string[] = [];
  for (const l of laneResults) {
    for (const k of l.seenTargets) allSeen.add(k);
    for (const [k, t] of Object.entries(l.verifiedTargets)) allVerified.set(k, t);
    if (l.status === "done" && l.screens.length > 0) doneAreas.push(l.area);
  }
  if (!opts.parentSession.isClosed) {
    opts.parentSession.ingestLaneResults(allRecords, allSeen, allVerified, doneAreas);
  }

  // Deduplicate & persist findings across all lanes into findings.jsonl.
  const rawFindings = laneResults.flatMap((l) =>
    l.findings.map((finding) => ({ lane: l.lane, area: l.area, finding })),
  );
  const { merged, dedupedCount } = dedupeLaneFindings(rawFindings);
  const mergedFindings = persistMergedFindings(opts.projectDir, merged);

  const wallMs = Math.max(1, Date.now() - startedAt);
  const sumLaneMs = laneResults.reduce((acc, l) => acc + l.durationMs, 0);
  const speedup = sumLaneMs > 0 ? Math.max(1, sumLaneMs / wallMs) : 1;
  const cancelled =
    Boolean(opts.signal?.aborted) || laneResults.some((l) => l.status === "cancelled");

  const result: FanoutResult = {
    sessionId: opts.parentSession.id,
    model: picked.spec,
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
    fs.writeFileSync(
      path.join(lanesDir, "merge.json"),
      `${JSON.stringify(
        {
          sessionId: result.sessionId,
          model: result.model,
          laneCount: result.laneCount,
          wallMs: result.wallMs,
          sumLaneMs: result.sumLaneMs,
          speedup: +result.speedup.toFixed(2),
          dedupedCount: result.dedupedCount,
          cancelled: result.cancelled,
          lanes: laneResults.map((l) => ({
            lane: l.lane,
            area: l.area,
            status: l.status,
            screens: l.screens,
            findings: l.findings.length,
            blockedActions: l.blockedActions.length,
            durationMs: l.durationMs,
            summary: l.summary,
          })),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  } catch {
    // non-fatal artifact write
  }

  opts.bus.publish(
    "discovery.lanes-finished",
    {
      session: opts.parentSession.id,
      laneCount: result.laneCount,
      model: result.model,
      wallMs: result.wallMs,
      sumLaneMs: result.sumLaneMs,
      speedup: +result.speedup.toFixed(2),
      findings: mergedFindings.length,
      dedupedCount,
      cancelled,
      message: `parallel discovery (${result.laneCount} lanes) ${cancelled ? "cancelled" : "finished"} in ${(wallMs / 1000).toFixed(1)}s · ${mergedFindings.length} finding(s)${dedupedCount ? ` (${dedupedCount} deduped)` : ""}`,
    },
    opts.projectSlug,
  );

  return result;
}
