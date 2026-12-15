/**
 * S6 parallel discovery merge & budget slicing:
 * - Splits remaining chargeable discovery budgets across N parallel lanes
 *   without ever exceeding the parent session's remaining allowance.
 * - Deduplicates findings conservatively across DISTINCT lanes, collapsing true
 *   duplicates into one finding with combined screen evidence while preserving
 *   conflicting numeric values as distinct findings.
 * - Persists merged findings into `findings.jsonl` and formats a compact report
 *   for the Director.
 */

import { type Evidence, type Finding, recordFinding } from "../workdir/findings.ts";
import type { LaneFinding, LaneResult } from "./lane-worker.ts";
import type { DiscoveryBudgets } from "./session.ts";

export interface MergedFinding {
  kind: LaneFinding["kind"];
  text: string;
  suggestion?: string;
  evidence: Evidence[];
  lanes: string[];
  areas: string[];
}

export type FanoutStatus = "done" | "partial" | "cancelled" | "failed";

export interface FanoutResult {
  sessionId: string;
  fanoutSeq: number;
  model: string;
  status: FanoutStatus;
  failedLanes: number;
  laneCount: number;
  wallMs: number;
  sumLaneMs: number;
  speedup: number;
  lanes: LaneResult[];
  mergedFindings: { finding: Finding; lanes: string[] }[];
  dedupedCount: number;
  cancelled: boolean;
}

/**
 * Slice a session's exact remaining budget across `laneCount` parallel lanes.
 * Rejects fanout when insufficient remaining budget exists; guarantees the sum
 * of allocated screens and actions across all lanes NEVER exceeds `remaining`,
 * even when per-lane overrides are supplied.
 */
export function sliceLaneBudgets(
  remaining: { screens: number; actions: number; remainingMs: number },
  laneCount: number,
  overrides?: (Partial<DiscoveryBudgets> | undefined)[],
): DiscoveryBudgets[] {
  const n = Math.max(1, Math.floor(laneCount));
  const totalScreens = Math.floor(remaining.screens);
  const totalActions = Math.floor(remaining.actions);
  if (totalScreens < n) {
    throw new Error(
      `insufficient remaining screen budget for ${n} parallel lanes (${totalScreens} screen(s) left)`,
    );
  }
  if (totalActions < n) {
    throw new Error(
      `insufficient remaining action budget for ${n} parallel lanes (${totalActions} action(s) left)`,
    );
  }
  if (remaining.remainingMs <= 0) {
    throw new Error("discovery time budget is exhausted — extend the budget before fanning out");
  }

  const remainingMin = +(remaining.remainingMs / 60_000).toFixed(2);
  const allocatePool = (total: number, requested: (number | undefined)[]): number[] => {
    const out = new Array<number>(n).fill(1);
    let left = total - n; // guarantee >= 1 per lane first
    // Honor explicit overrides bounded by remaining pool.
    const unspecified: number[] = [];
    for (let i = 0; i < n; i++) {
      const req = requested[i];
      if (req !== undefined && Number.isFinite(req) && req >= 1) {
        const extra = Math.min(left, Math.max(0, Math.floor(req) - 1));
        out[i] = 1 + extra;
        left -= extra;
      } else {
        unspecified.push(i);
      }
    }
    if (unspecified.length > 0 && left > 0) {
      const share = Math.floor(left / unspecified.length);
      let rem = left - share * unspecified.length;
      for (const idx of unspecified) {
        const add = share + (rem > 0 ? 1 : 0);
        if (rem > 0) rem--;
        out[idx] = (out[idx] ?? 1) + add;
      }
    }
    return out;
  };

  const screenSlices = allocatePool(
    totalScreens,
    Array.from({ length: n }, (_, i) => overrides?.[i]?.discoveryScreens),
  );
  const actionSlices = allocatePool(
    totalActions,
    Array.from({ length: n }, (_, i) => overrides?.[i]?.discoveryActions),
  );

  return Array.from({ length: n }, (_, i) => {
    const reqMin = overrides?.[i]?.discoveryMinutes;
    const min =
      reqMin !== undefined && Number.isFinite(reqMin) && reqMin > 0
        ? Math.min(remainingMin, reqMin)
        : remainingMin;
    return {
      discoveryScreens: screenSlices[i] as number,
      discoveryActions: actionSlices[i] as number,
      discoveryMinutes: Math.max(0.05, min),
    };
  });
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "onto",
  "have",
  "has",
  "are",
  "was",
  "were",
  "shows",
  "show",
  "page",
  "screen",
]);

function normalizeText(s: string): string {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokensOf(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of normalizeText(s).split(" ")) {
    if (!w) continue;
    // Always retain numeric tokens even if < 3 chars (e.g. "14", "24", "98").
    if (/^\p{N}+$/u.test(w) || (w.length >= 3 && !STOP_WORDS.has(w))) out.add(w);
  }
  return out;
}

function numbersOf(s: string): string[] {
  const matches = s.match(/[+-]?\d+(?:[.,]\d+)?/g) ?? [];
  return [...new Set(matches.map((m) => m.replace(/,/g, "")))].sort();
}

function compatibleNumbers(a: string, b: string): boolean {
  const na = numbersOf(a);
  const nb = numbersOf(b);
  if (na.length === 0 && nb.length === 0) return true;
  if (na.length !== nb.length) return false;
  return na.every((v, i) => v === nb[i]);
}

function areSimilarFindings(kind: LaneFinding["kind"], a: string, b: string): boolean {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return false;
  // Check signed numeric compatibility BEFORE normalized equality so "+14%" and "-14%" never collapse.
  if (!compatibleNumbers(a, b)) return false;
  if (na === nb) return true;
  if (
    kind !== "value" &&
    na.length >= 16 &&
    nb.length >= 16 &&
    (na.includes(nb) || nb.includes(na))
  ) {
    return true;
  }
  const ta = tokensOf(a);
  const tb = tokensOf(b);
  if (ta.size === 0 || tb.size === 0) return false;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  const union = ta.size + tb.size - inter;
  const threshold = kind === "value" ? 0.72 : 0.6;
  return union > 0 && inter / union >= threshold;
}

/**
 * Collapse duplicate findings ACROSS DISTINCT parallel lanes into single findings
 * whose evidence combines screens from every matching lane. Never collapses
 * distinct findings within the same lane or findings with conflicting numbers.
 */
export function dedupeLaneFindings(
  entries: { lane: string; area: string; finding: LaneFinding }[],
): { merged: MergedFinding[]; dedupedCount: number } {
  const merged: MergedFinding[] = [];
  let dedupedCount = 0;

  for (const { lane, area, finding } of entries) {
    const text = finding.text.trim();
    if (!text) continue;
    const screenEv: Evidence[] = finding.screen ? [{ type: "screen", id: finding.screen }] : [];
    const hit = merged.find(
      (m) =>
        m.kind === finding.kind &&
        !m.lanes.includes(lane) &&
        areSimilarFindings(finding.kind, m.text, text),
    );
    if (hit) {
      dedupedCount++;
      // Keep the more descriptive text while combining unique evidence & lane tags.
      if (text.length > hit.text.length) hit.text = text;
      if (!hit.suggestion && finding.suggestion) hit.suggestion = finding.suggestion;
      hit.lanes.push(lane);
      if (!hit.areas.includes(area)) hit.areas.push(area);
      for (const ev of screenEv) {
        if (
          ev.type === "screen" &&
          !hit.evidence.some((e) => e.type === "screen" && e.id === ev.id)
        ) {
          hit.evidence.push(ev);
        }
      }
    } else {
      merged.push({
        kind: finding.kind,
        text,
        ...(finding.suggestion ? { suggestion: finding.suggestion } : {}),
        evidence: screenEv,
        lanes: [lane],
        areas: [area],
      });
    }
  }

  return { merged, dedupedCount };
}

/** Record merged findings into the project's `findings.jsonl`. */
export function persistMergedFindings(
  projectDir: string,
  merged: MergedFinding[],
): { finding: Finding; lanes: string[] }[] {
  const out: { finding: Finding; lanes: string[] }[] = [];
  for (const m of merged) {
    const f = recordFinding(projectDir, {
      stage: "discovery",
      kind: m.kind,
      text: m.text,
      evidence: m.evidence,
      ...(m.suggestion ? { suggestion: m.suggestion } : {}),
    });
    out.push({ finding: f, lanes: m.lanes });
  }
  return out;
}

/** Concise summary returned to the Director when parallel fanout completes. */
export function formatFanoutReport(r: FanoutResult): string {
  const wallSec = (r.wallMs / 1000).toFixed(1);
  const sumSec = (r.sumLaneMs / 1000).toFixed(1);
  const statusWord =
    r.status === "cancelled"
      ? "cancelled (partial results kept)"
      : r.status === "failed"
        ? "failed (all lanes failed)"
        : r.status === "partial"
          ? `finished with ${r.failedLanes} failed lane(s)`
          : "finished";
  const lines: string[] = [
    `Parallel discovery fanout #${r.fanoutSeq} (${r.laneCount} lanes on ${r.model}) ${statusWord} in ${wallSec}s (sum of lane work: ${sumSec}s, ~${r.speedup.toFixed(1)}× concurrency).`,
    "",
    "Lanes:",
  ];

  for (const l of r.lanes) {
    lines.push(
      `- ${l.lane} · ${l.area} [${l.status}] · ${l.screens.length} screen(s), ${l.findings.length} finding(s), ${(l.durationMs / 1000).toFixed(1)}s — ${l.summary}`,
    );
    if (l.screens.length) {
      lines.push(`  screens: ${l.screens.join(", ")}`);
    }
    if (l.blockedActions.length) {
      lines.push(
        `  blocked state-changing action(s) (handle in serial phase if needed): ${l.blockedActions.map((b) => `${b.action}${b.target ? ` ${b.target}` : ""} (${b.reason})`).join("; ")}`,
      );
    }
  }

  lines.push("");
  if (r.mergedFindings.length) {
    lines.push(
      `Merged findings recorded (${r.mergedFindings.length}${r.dedupedCount ? `, ${r.dedupedCount} cross-lane duplicate(s) collapsed` : ""}):`,
    );
    for (const { finding, lanes } of r.mergedFindings) {
      const ev = finding.evidence
        .map((e) => (e.type === "screen" ? e.id : ""))
        .filter(Boolean)
        .join(", ");
      lines.push(
        `- ${finding.id} [${finding.kind}] ${finding.text} (${lanes.join("+")}${ev ? `; screens: ${ev}` : ""})`,
      );
    }
  } else {
    lines.push("Merged findings recorded: none.");
  }

  lines.push(
    "",
    "All lane screens, action logs, and verified targets have been merged into this discovery session's measured coverage and budget. Run any state-changing flows serially if needed, then write the discovery report and storyboard.",
  );

  return lines.join("\n");
}
