/**
 * S6 parallel discovery merge & budget slicing:
 * - Splits remaining discovery budgets fairly across N parallel lanes.
 * - Deduplicates findings across lanes, collapsing duplicates into one finding
 *   carrying combined screen evidence from every matching lane.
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

export interface FanoutResult {
  sessionId: string;
  model: string;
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
 * Slice a session's remaining budget across `laneCount` parallel lanes with
 * practical floors so every lane can take at least a few looks and actions.
 */
export function sliceLaneBudgets(
  remaining: { screens: number; actions: number; minutes: number },
  laneCount: number,
  overrides?: (Partial<DiscoveryBudgets> | undefined)[],
): DiscoveryBudgets[] {
  const n = Math.max(1, Math.floor(laneCount));
  const baseScreens = Math.max(1, Math.floor(Math.max(1, remaining.screens) / n));
  const baseActions = Math.max(1, Math.floor(Math.max(1, remaining.actions) / n));
  // Wall-clock minutes run concurrently across lanes, so each lane gets up to the remaining minutes.
  const baseMinutes = Math.max(1, Math.ceil(Math.max(1, remaining.minutes)));

  const out: DiscoveryBudgets[] = [];
  for (let i = 0; i < n; i++) {
    const ov = overrides?.[i];
    out.push({
      discoveryScreens:
        ov?.discoveryScreens && ov.discoveryScreens >= 1
          ? Math.min(Math.max(1, Math.floor(remaining.screens)), Math.floor(ov.discoveryScreens))
          : Math.max(1, baseScreens),
      discoveryActions:
        ov?.discoveryActions && ov.discoveryActions >= 1
          ? Math.min(Math.max(1, Math.floor(remaining.actions)), Math.floor(ov.discoveryActions))
          : Math.max(1, baseActions),
      discoveryMinutes:
        ov?.discoveryMinutes && ov.discoveryMinutes >= 1
          ? Math.min(baseMinutes, Math.ceil(ov.discoveryMinutes))
          : baseMinutes,
    });
  }
  return out;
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
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokensOf(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of normalizeText(s).split(" ")) {
    if (w.length >= 3 && !STOP_WORDS.has(w)) out.add(w);
  }
  return out;
}

function areSimilarFindings(a: string, b: string): boolean {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 16 && nb.length >= 16 && (na.includes(nb) || nb.includes(na))) return true;
  const ta = tokensOf(a);
  const tb = tokensOf(b);
  if (ta.size === 0 || tb.size === 0) return false;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  const union = ta.size + tb.size - inter;
  return union > 0 && inter / union >= 0.55;
}

/**
 * Collapse duplicate findings across parallel lanes into single findings whose
 * evidence combines screens from every matching lane.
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
    const hit = merged.find((m) => m.kind === finding.kind && areSimilarFindings(m.text, text));
    if (hit) {
      dedupedCount++;
      // Keep the more descriptive text while combining unique evidence & lane tags.
      if (text.length > hit.text.length) hit.text = text;
      if (!hit.suggestion && finding.suggestion) hit.suggestion = finding.suggestion;
      if (!hit.lanes.includes(lane)) hit.lanes.push(lane);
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
  const lines: string[] = [
    `Parallel discovery fanout (${r.laneCount} lanes on ${r.model}) ${r.cancelled ? "cancelled (partial results kept)" : "finished"} in ${wallSec}s (sum of lane work: ${sumSec}s, ~${r.speedup.toFixed(1)}× concurrency).`,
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
    "All lane screens, action logs, and verified targets have been merged into this discovery session's measured coverage. Run any state-changing flows serially if needed, then write the discovery report and storyboard.",
  );

  return lines.join("\n");
}
