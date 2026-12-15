// Log view helpers (no imports, so tests can load this module in Node).

/** Events that end a progress run of their family ("take.finished" ends the "take.progress" run). */
const RUN_END = /\.(started|finished|opened|closed|failed)$/;

const isProgress = (e) => e.type.endsWith(".progress");
const runKey = (e) => `${e.type}|${e.project ?? ""}|${e.data?.job ?? ""}`;

function closedFamily(type) {
  if (type === "render.interactive") return "interactive.";
  if (RUN_END.test(type)) return `${type.split(".")[0]}.`;
  return null;
}

const INTERACTIVE_TYPES = new Set([
  "interactive.progress",
  "render.interactive",
  "interactive.failed",
]);

/**
 * Pick the active interactive build event for `projectSlug` (if provided):
 * tracks the newest event per (project, job), prioritizes any job still running
 * (`interactive.progress`) so a concurrent build finishing never hides an active sibling,
 * and falls back to the newest terminal event (`render.interactive` / `interactive.failed`).
 */
export function latestInteractiveEvent(events, projectSlug) {
  const byJob = new Map();
  for (const e of events ?? []) {
    if (!INTERACTIVE_TYPES.has(e.type)) continue;
    if (projectSlug && e.project && e.project !== projectSlug) continue;
    const key = `${e.project ?? ""}|${e.data?.job ?? "_default"}`;
    byJob.set(key, e);
  }
  let newestRunning = null;
  let newestTerminal = null;
  for (const e of byJob.values()) {
    if (e.type === "interactive.progress") {
      if (!newestRunning || (e.seq ?? 0) >= (newestRunning.seq ?? 0)) newestRunning = e;
    } else {
      if (!newestTerminal || (e.seq ?? 0) >= (newestTerminal.seq ?? 0)) newestTerminal = e;
    }
  }
  return newestRunning ?? newestTerminal;
}

/**
 * Collapse progress ticks: of each run of the same progress type (same project
 * and job), only the newest tick stays, at its own place, carrying how many
 * ticks it stands for and when the run began (`ticks`, `firstAt`). A run ends
 * at the family's started/finished/opened/closed/failed event (scoped to the exact
 * project+job for interactive terminal events when a job id is present).
 */
export function collapseProgress(events) {
  const out = [];
  /** run key → index in out of the run's current (newest) tick */
  const open = new Map();
  for (const e of events) {
    if (isProgress(e)) {
      const key = runKey(e);
      const at = open.get(key);
      if (at === undefined) {
        open.set(key, out.length);
        out.push({ ...e, ticks: 1, firstAt: e.at });
      } else {
        const prev = out[at];
        out[at] = null;
        open.set(key, out.length);
        out.push({ ...e, ticks: prev.ticks + 1, firstAt: prev.firstAt });
      }
      continue;
    }
    if (e.type === "render.interactive" || e.type === "interactive.failed") {
      if (e.data?.job) {
        open.delete(`interactive.progress|${e.project ?? ""}|${e.data.job}`);
      } else {
        for (const k of [...open.keys()]) {
          if (k.startsWith(`interactive.progress|${e.project ?? ""}|`)) open.delete(k);
        }
      }
    } else {
      const family = closedFamily(e.type);
      if (family) {
        for (const k of [...open.keys()]) if (k.startsWith(family)) open.delete(k);
      }
    }
    out.push(e);
  }
  return out.filter(Boolean);
}
