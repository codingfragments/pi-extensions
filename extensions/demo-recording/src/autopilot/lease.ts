/**
 * User-granted, time-bounded Autopilot run lease ("One Clean Run").
 *
 * Security & trust model (aligned with P1a F15/F17):
 * - A lease is stored atomically at `<project>/autopilot.json` and can ONLY be granted by the
 *   user (`grantedBy: "panel" | "cli"`). No agent tool can create, renew, or expand a lease.
 * - Every lease has a hard wall-time deadline (`expiresAt`), a TTS character ceiling (`maxTtsChars`),
 *   a recording auto-heal cap (`maxAutoHeals`, default 3), and a QA fix-pass cap (`maxQaFixPasses`,
 *   default 2).
 * - While a lease is active & unexpired for the exact project slug, the engine may auto-advance
 *   intermediate stage gates (`storyboard`, `recording`, `vo`, `annotations`) stamping
 *   `acceptedMeta[stage][v] = { by: "autopilot", leaseId, at }`, and satisfy `take`/`tts` spending
 *   checks within caps.
 * - `render` is NEVER auto-approved: the final deliverable always lands as an unapproved
 *   "Autopilot first cut" for human review.
 * - Unconditional hard stops (expired login, destructive safety blocks, broken files / leaking
 *   redactions, cap exhaustion, wall-time expiry) immediately revoke the lease (`status: "blocked"`
 *   or `"expired"`) and hand control back to the user.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Stage } from "../workdir/stages.ts";
import { acceptStage } from "../workdir/state.ts";
import { writeFileAtomic } from "../workdir/versioning.ts";

export type AutopilotStatus = "active" | "stopped" | "expired" | "completed" | "blocked";
export type AutopilotGranter = "panel" | "cli";

export interface AutopilotCounters {
  takesStarted: number;
  ttsCharsSpent: number;
  autoHeals: number;
  qaFixPasses: number;
  autoApprovals: number;
}

export interface AutopilotLease {
  schema: 1;
  id: string;
  project: string;
  grantedBy: AutopilotGranter;
  startedAt: string;
  expiresAt: string;
  maxWallMin: number;
  maxTtsChars: number;
  maxAutoHeals: number;
  maxQaFixPasses: number;
  status: AutopilotStatus;
  stoppedAt?: string;
  stopReason?: string;
  counters: AutopilotCounters;
}

export const AUTOPILOT_FILE = "autopilot.json";

/** Stages that an active Autopilot lease may auto-advance (NEVER `render` — final deliverable stays human-gated). */
export const AUTOPILOT_ADVANCE_STAGES: readonly Exclude<Stage, "render">[] = [
  "storyboard",
  "recording",
  "vo",
  "annotations",
];

export const autopilotPath = (projectDir: string) => path.join(projectDir, AUTOPILOT_FILE);

function writeLease(projectDir: string, lease: AutopilotLease): AutopilotLease {
  writeFileAtomic(autopilotPath(projectDir), `${JSON.stringify(lease, null, 2)}\n`);
  return lease;
}

/**
 * Start a fresh time-bounded Autopilot lease. Only user-triggered entry points (`panel` or `cli`)
 * may call this; agent tools never have access to it.
 */
export function startAutopilotLease(
  projectDir: string,
  projectSlug: string,
  opts: {
    grantedBy: AutopilotGranter;
    maxWallMin?: number;
    maxTtsChars?: number;
    maxAutoHeals?: number;
    maxQaFixPasses?: number;
    now?: Date;
  },
): AutopilotLease {
  if (opts.grantedBy !== "panel" && opts.grantedBy !== "cli") {
    throw new Error('autopilot lease must be granted by "panel" or "cli"');
  }
  const maxWallMin = opts.maxWallMin ?? 30;
  if (!Number.isInteger(maxWallMin) || maxWallMin < 5 || maxWallMin > 120) {
    throw new Error('"maxWallMin" must be a whole number of minutes from 5 to 120');
  }
  const maxTtsChars = opts.maxTtsChars ?? 25_000;
  if (!Number.isInteger(maxTtsChars) || maxTtsChars < 0 || maxTtsChars > 200_000) {
    throw new Error('"maxTtsChars" must be a whole number from 0 to 200000');
  }
  const maxAutoHeals = opts.maxAutoHeals ?? 3;
  if (!Number.isInteger(maxAutoHeals) || maxAutoHeals < 0 || maxAutoHeals > 5) {
    throw new Error('"maxAutoHeals" must be a whole number from 0 to 5');
  }
  const maxQaFixPasses = opts.maxQaFixPasses ?? 2;
  if (!Number.isInteger(maxQaFixPasses) || maxQaFixPasses < 0 || maxQaFixPasses > 5) {
    throw new Error('"maxQaFixPasses" must be a whole number from 0 to 5');
  }
  const now = opts.now ?? new Date();
  const expires = new Date(now.getTime() + maxWallMin * 60_000);
  const lease: AutopilotLease = {
    schema: 1,
    id: `ap-${crypto.randomBytes(6).toString("hex")}`,
    project: projectSlug,
    grantedBy: opts.grantedBy,
    startedAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    maxWallMin,
    maxTtsChars,
    maxAutoHeals,
    maxQaFixPasses,
    status: "active",
    counters: {
      takesStarted: 0,
      ttsCharsSpent: 0,
      autoHeals: 0,
      qaFixPasses: 0,
      autoApprovals: 0,
    },
  };
  return writeLease(projectDir, lease);
}

/**
 * Read `<project>/autopilot.json`. If an active lease has passed `expiresAt`, transitions it
 * atomically to `status: "expired"` before returning.
 */
export function readAutopilotLease(
  projectDir: string,
  now = new Date(),
): AutopilotLease | undefined {
  const file = autopilotPath(projectDir);
  if (!fs.existsSync(file)) return undefined;
  let parsed: AutopilotLease;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8")) as AutopilotLease;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || parsed.schema !== 1) return undefined;
  if (parsed.status === "active" && now.getTime() >= Date.parse(parsed.expiresAt)) {
    parsed.status = "expired";
    parsed.stoppedAt = now.toISOString();
    parsed.stopReason = `wall-time limit reached (${parsed.maxWallMin} min)`;
    writeLease(projectDir, parsed);
  }
  return parsed;
}

/** Returns the lease ONLY when active, unexpired, and bound to `projectSlug`. */
export function activeAutopilotLease(
  projectDir: string,
  projectSlug: string,
  now = new Date(),
): AutopilotLease | undefined {
  const lease = readAutopilotLease(projectDir, now);
  if (!lease || lease.status !== "active" || lease.project !== projectSlug) return undefined;
  return lease;
}

/** Remaining wall-time in ms for an active lease (0 when expired or inactive). */
export function remainingAutopilotMs(lease: AutopilotLease | undefined, now = new Date()): number {
  if (!lease || lease.status !== "active") return 0;
  return Math.max(0, Date.parse(lease.expiresAt) - now.getTime());
}

/** Stop, complete, or block the current lease idempotently. */
export function stopAutopilotLease(
  projectDir: string,
  opts: { status?: Exclude<AutopilotStatus, "active">; reason?: string; now?: Date } = {},
): AutopilotLease | undefined {
  const now = opts.now ?? new Date();
  const lease = readAutopilotLease(projectDir, now);
  if (!lease) return undefined;
  if (lease.status !== "active") return lease;
  lease.status = opts.status ?? "stopped";
  lease.stoppedAt = now.toISOString();
  if (opts.reason) lease.stopReason = opts.reason;
  return writeLease(projectDir, lease);
}

/** Consume one recording start under an active lease (returns `{ ok: false }` if none active). */
export function consumeAutopilotTake(
  projectDir: string,
  projectSlug: string,
  now = new Date(),
): { ok: true; lease: AutopilotLease } | { ok: false; reason: string } {
  const lease = activeAutopilotLease(projectDir, projectSlug, now);
  if (!lease) return { ok: false, reason: "no active autopilot lease" };
  lease.counters.takesStarted += 1;
  writeLease(projectDir, lease);
  return { ok: true, lease };
}

/**
 * Check and consume TTS characters under an active lease. If `chars` would exceed `maxTtsChars`,
 * fails closed and blocks the lease so the user can review spend before continuing.
 */
export function consumeAutopilotTts(
  projectDir: string,
  projectSlug: string,
  chars: number,
  now = new Date(),
): { ok: true; lease: AutopilotLease } | { ok: false; reason: string; blocked?: boolean } {
  const lease = activeAutopilotLease(projectDir, projectSlug, now);
  if (!lease) return { ok: false, reason: "no active autopilot lease" };
  const needed = Math.max(0, Math.round(chars));
  if (lease.counters.ttsCharsSpent + needed > lease.maxTtsChars) {
    const reason = `TTS spend (${lease.counters.ttsCharsSpent + needed} chars) would exceed Autopilot cap (${lease.maxTtsChars} chars)`;
    stopAutopilotLease(projectDir, { status: "blocked", reason, now });
    return { ok: false, reason, blocked: true };
  }
  lease.counters.ttsCharsSpent += needed;
  writeLease(projectDir, lease);
  return { ok: true, lease };
}

/** Consume one recording auto-heal slot (capped by `maxAutoHeals`, default 3). */
export function consumeAutopilotHeal(
  projectDir: string,
  projectSlug: string,
  now = new Date(),
): { ok: true; lease: AutopilotLease } | { ok: false; reason: string; exhausted?: boolean } {
  const lease = activeAutopilotLease(projectDir, projectSlug, now);
  if (!lease) return { ok: false, reason: "no active autopilot lease" };
  if (lease.counters.autoHeals >= lease.maxAutoHeals) {
    const reason = `Autopilot auto-heal cap reached (${lease.counters.autoHeals}/${lease.maxAutoHeals})`;
    stopAutopilotLease(projectDir, { status: "blocked", reason, now });
    return { ok: false, reason, exhausted: true };
  }
  lease.counters.autoHeals += 1;
  writeLease(projectDir, lease);
  return { ok: true, lease };
}

/** Consume one QA auto-fix pass (capped by `maxQaFixPasses`, default 2). */
export function consumeAutopilotQaFix(
  projectDir: string,
  projectSlug: string,
  now = new Date(),
): { ok: true; lease: AutopilotLease } | { ok: false; reason: string; exhausted?: boolean } {
  const lease = activeAutopilotLease(projectDir, projectSlug, now);
  if (!lease) return { ok: false, reason: "no active autopilot lease" };
  if (lease.counters.qaFixPasses >= lease.maxQaFixPasses) {
    const reason = `Autopilot QA fix-pass cap reached (${lease.counters.qaFixPasses}/${lease.maxQaFixPasses})`;
    stopAutopilotLease(projectDir, { status: "blocked", reason, now });
    return { ok: false, reason, exhausted: true };
  }
  lease.counters.qaFixPasses += 1;
  writeLease(projectDir, lease);
  return { ok: true, lease };
}

/**
 * Auto-advance an intermediate stage gate (`storyboard`, `recording`, `vo`, `annotations`) when
 * an active, unexpired Autopilot lease exists for `projectSlug`. NEVER accepts `render` — the
 * final video always waits for explicit human review.
 */
export function autoAdvanceStage(
  projectDir: string,
  projectSlug: string,
  stage: Exclude<Stage, "render">,
  version: number,
  now = new Date(),
): { advanced: boolean; lease?: AutopilotLease; reason?: string } {
  const lease = activeAutopilotLease(projectDir, projectSlug, now);
  if (!lease) return { advanced: false, reason: "no active autopilot lease" };
  if (!(AUTOPILOT_ADVANCE_STAGES as readonly string[]).includes(stage)) {
    return { advanced: false, reason: `stage "${stage}" cannot be auto-approved` };
  }
  acceptStage(projectDir, stage, version, { by: "autopilot", leaseId: lease.id });
  lease.counters.autoApprovals += 1;
  writeLease(projectDir, lease);
  return { advanced: true, lease };
}

/** Human-readable status summary for `/demo autopilot status`, tools, and panel handoff. */
export function formatAutopilotStatus(lease: AutopilotLease | undefined, now = new Date()): string {
  if (!lease) {
    return "Autopilot: off (standard human-gated mode). Start one with `/demo autopilot start` or in the Project tab.";
  }
  const remMin = Math.ceil(remainingAutopilotMs(lease, now) / 60_000);
  const head =
    lease.status === "active"
      ? `Autopilot: ACTIVE (${lease.id} · ${remMin} min left of ${lease.maxWallMin} min · granted via ${lease.grantedBy})`
      : `Autopilot: ${lease.status.toUpperCase()} (${lease.id}${lease.stopReason ? ` — ${lease.stopReason}` : ""})`;
  const c = lease.counters;
  return [
    head,
    `- Auto-approvals: ${c.autoApprovals} (intermediate stages only; final render stays human-reviewed)`,
    `- Takes started: ${c.takesStarted} · Auto-heals: ${c.autoHeals}/${lease.maxAutoHeals} · QA fix passes: ${c.qaFixPasses}/${lease.maxQaFixPasses}`,
    `- TTS spend: ${c.ttsCharsSpent.toLocaleString()} / ${lease.maxTtsChars.toLocaleString()} chars`,
  ].join("\n");
}
