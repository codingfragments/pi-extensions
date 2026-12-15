/**
 * Live wall-time profiling store (item 31, R4-9): appends one compact JSONL line per completed
 * pipeline operation to `<project>/profile.jsonl`. Never throws or blocks the pipeline.
 */

import fs from "node:fs";
import path from "node:path";
import type { BusEvent } from "../bus.ts";

export type ProfileStage =
  | "discovery"
  | "recording"
  | "analysis"
  | "tts"
  | "edit"
  | "design"
  | "render"
  | "qa"
  | "director";

export interface ProfileEntry {
  at: string;
  stage: ProfileStage;
  op: string;
  /** Stable identifier for deduplicating against retroactive on-disk artifacts (e.g. `take-004`, `render-v5`, session id). */
  ref?: string;
  ms: number;
  status: "ok" | "failed" | "cancelled";
  detail?: Record<string, unknown>;
}

export const PROFILE_FILE = "profile.jsonl";

export function profileFile(projectDir: string): string {
  return path.join(projectDir, PROFILE_FILE);
}

export function appendProfile(projectDir: string, entry: ProfileEntry): void {
  if (!Number.isFinite(entry.ms) || entry.ms < 0) return;
  try {
    fs.mkdirSync(projectDir, { recursive: true });
    fs.appendFileSync(profileFile(projectDir), `${JSON.stringify(entry)}\n`);
  } catch {
    // profiling must never fail a real operation
  }
}

export function readProfile(projectDir: string): ProfileEntry[] {
  const f = profileFile(projectDir);
  if (!fs.existsSync(f)) return [];
  const out: ProfileEntry[] = [];
  for (const line of fs.readFileSync(f, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as ProfileEntry;
      if (e && typeof e.stage === "string" && typeof e.ms === "number") out.push(e);
    } catch {
      // ignore malformed line
    }
  }
  return out;
}

const jobStatus = (s: unknown): ProfileEntry["status"] =>
  s === "done" || s === "ok" ? "ok" : s === "cancelled" ? "cancelled" : "failed";

/** Map a bus event into a ProfileEntry when it marks the end of a timed pipeline operation. */
export function profileEntryFromEvent(e: BusEvent): ProfileEntry | undefined {
  const d = (e.data ?? {}) as Record<string, unknown>;
  const at = e.at || new Date().toISOString();
  switch (e.type) {
    case "discovery.closed": {
      const ms = Number(d.durationMs);
      if (!Number.isFinite(ms) || ms <= 0) return undefined;
      return {
        at,
        stage: "discovery",
        op: "session",
        ...(typeof d.session === "string" ? { ref: d.session } : {}),
        ms: Math.round(ms),
        status: "ok",
        detail: {
          ...(typeof d.screens === "number" ? { screens: d.screens } : {}),
          ...(typeof d.actions === "number" ? { actions: d.actions } : {}),
        },
      };
    }
    case "discovery.lanes-finished": {
      const ms = Number(d.wallMs);
      if (!Number.isFinite(ms) || ms <= 0) return undefined;
      return {
        at,
        stage: "discovery",
        op: "lanes",
        ...(typeof d.session === "string" ? { ref: `${d.session}:lanes` } : {}),
        ms: Math.round(ms),
        status:
          d.status === "failed" || d.status === "partial"
            ? "failed"
            : d.cancelled || d.status === "cancelled"
              ? "cancelled"
              : "ok",
        detail: {
          ...(typeof d.status === "string" ? { outcome: d.status } : {}),
          ...(typeof d.laneCount === "number" ? { laneCount: d.laneCount } : {}),
          ...(typeof d.failedLanes === "number" ? { failedLanes: d.failedLanes } : {}),
          ...(typeof d.speedup === "number" ? { speedup: d.speedup } : {}),
          ...(typeof d.findings === "number" ? { findings: d.findings } : {}),
        },
      };
    }
    case "take.finished": {
      const ms = Number(d.durationMs);
      if (!Number.isFinite(ms) || ms <= 0) return undefined;
      return {
        at,
        stage: "recording",
        op: "record",
        ...(typeof d.take === "string" ? { ref: d.take } : {}),
        ms: Math.round(ms),
        status: jobStatus(d.status),
        detail: {
          ...(typeof d.lengthMs === "number" ? { lengthMs: d.lengthMs } : {}),
          ...(typeof d.storyboard === "number" ? { storyboard: d.storyboard } : {}),
        },
      };
    }
    case "take.analyzed": {
      const ms = Number(d.durationMs);
      if (!Number.isFinite(ms) || ms <= 0) return undefined;
      return {
        at,
        stage: "analysis",
        op: "analyze",
        ...(typeof d.take === "string" ? { ref: d.take } : {}),
        ms: Math.round(ms),
        status: "ok",
      };
    }
    case "tts.finished": {
      const ms = Number(d.durationMs);
      if (!Number.isFinite(ms) || ms <= 0) return undefined;
      return {
        at,
        stage: "tts",
        op: "synthesize",
        ...(typeof d.version === "number" ? { ref: `vo-v${d.version}` } : {}),
        ms: Math.round(ms),
        status: jobStatus(d.status),
      };
    }
    case "edit.finished": {
      const ms = Number(d.durationMs);
      if (!Number.isFinite(ms) || ms <= 0) return undefined;
      return {
        at,
        stage: "edit",
        op: "edit",
        ...(typeof d.version === "number" ? { ref: `edit-v${d.version}` } : {}),
        ms: Math.round(ms),
        status: jobStatus(d.status),
      };
    }
    case "design.finished": {
      const ms = Number(d.durationMs);
      if (!Number.isFinite(ms) || ms <= 0) return undefined;
      return {
        at,
        stage: "design",
        op: "annotations-designer",
        ...(typeof d.version === "number" ? { ref: `ann-v${d.version}` } : {}),
        ms: Math.round(ms),
        status: jobStatus(d.status),
      };
    }
    case "render.finished": {
      const ms = Number(d.durationMs);
      if (!Number.isFinite(ms) || ms <= 0) return undefined;
      return {
        at,
        stage: "render",
        op: typeof d.kind === "string" ? `render-${d.kind}` : "render",
        ...(typeof d.version === "number" ? { ref: `render-v${d.version}` } : {}),
        ms: Math.round(ms),
        status: jobStatus(d.status),
      };
    }
    case "render.qa": {
      const ms = Number(d.durationMs);
      if (!Number.isFinite(ms) || ms <= 0) return undefined;
      return {
        at,
        stage: "qa",
        op: "qa",
        ...(typeof d.version === "number" ? { ref: `qa-v${d.version}` } : {}),
        ms: Math.round(ms),
        status: jobStatus(d.status),
      };
    }
    case "director.settled": {
      const ms = Number(d.ms);
      if (!Number.isFinite(ms) || ms <= 0) return undefined;
      return {
        at,
        stage: "director",
        op: "turn",
        ms: Math.round(ms),
        status: d.aborted === true ? "cancelled" : "ok",
        ...(typeof d.task === "string" && d.task ? { detail: { task: d.task.slice(0, 120) } } : {}),
      };
    }
    default:
      return undefined;
  }
}
