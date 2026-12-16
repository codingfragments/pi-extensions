/**
 * User-granted, time-bounded Autopilot run lease ("One Clean Run").
 *
 * Security & lifecycle invariants:
 * - Stored atomically at `<project>/autopilot.json` and serialized across processes via a
 *   `node:sqlite` `BEGIN EXCLUSIVE` transaction lock (`<project>/.autopilot.tx.sqlite`) so
 *   concurrent workers/sessions never lose counter updates or race expiry/stop transitions.
 * - Strictly validated on read (granter, ISO timestamps, `expiresAt > startedAt`, integer caps
 *   and counters, known status) — malformed or inconsistent records fail closed (`undefined`).
 * - Can ONLY be created by user-triggered surfaces (`grantedBy: "panel" | "cli"`). Agent tools
 *   expose read-only `status` only. (As with `src/grants.ts`, this guards against unasked agent
 *   actions, not a hostile agent with arbitrary shell access.)
 * - Every mutating operation accepts `expectedLeaseId` so a stale job/callback from an earlier
 *   lease can NEVER debit, approve, block, or complete a replacement lease.
 * - `render` is NEVER auto-approved: final deliverables always remain unapproved for human review.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
const LOCK_DB_FILE = ".autopilot.tx.sqlite";

const VALID_STATUSES = new Set<AutopilotStatus>([
  "active",
  "stopped",
  "expired",
  "completed",
  "blocked",
]);

/** Stages that an active Autopilot lease may auto-advance (NEVER `render` — final deliverable stays human-gated). */
export const AUTOPILOT_ADVANCE_STAGES: readonly Exclude<Stage, "render">[] = [
  "storyboard",
  "recording",
  "vo",
  "annotations",
];

export const autopilotPath = (projectDir: string) => path.join(projectDir, AUTOPILOT_FILE);

/** Cross-process exclusive lock using Node's built-in `node:sqlite` (`BEGIN EXCLUSIVE` + busy_timeout). */
function withLeaseLock<T>(projectDir: string, fn: () => T): T {
  fs.mkdirSync(projectDir, { recursive: true });
  const db = new DatabaseSync(path.join(projectDir, LOCK_DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("CREATE TABLE IF NOT EXISTS lease_lock (id INTEGER PRIMARY KEY CHECK (id = 1));");
    db.exec("BEGIN EXCLUSIVE;");
    try {
      const out = fn();
      db.exec("COMMIT;");
      return out;
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // already rolled back
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function validateLease(raw: unknown, nowMs?: number): AutopilotLease | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1) return undefined;
  if (typeof r.id !== "string" || !/^ap-[0-9a-f]{8,}$/.test(r.id)) return undefined;
  if (typeof r.project !== "string" || !r.project.trim()) return undefined;
  if (r.grantedBy !== "panel" && r.grantedBy !== "cli") return undefined;
  if (typeof r.startedAt !== "string" || typeof r.expiresAt !== "string") return undefined;
  const startMs = Date.parse(r.startedAt);
  const expMs = Date.parse(r.expiresAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(expMs) || expMs <= startMs) return undefined;
  if (!isNonNegInt(r.maxWallMin) || r.maxWallMin < 5 || r.maxWallMin > 120) return undefined;
  // Wall-time expiry must match the granted duration (prevents forged extended expiry timestamps).
  if (expMs - startMs !== r.maxWallMin * 60_000) return undefined;
  if (nowMs !== undefined && r.status === "active" && startMs > nowMs) return undefined;
  if (!isNonNegInt(r.maxTtsChars) || r.maxTtsChars > 200_000) return undefined;
  if (!isNonNegInt(r.maxAutoHeals) || r.maxAutoHeals > 5) return undefined;
  if (!isNonNegInt(r.maxQaFixPasses) || r.maxQaFixPasses > 5) return undefined;
  if (typeof r.status !== "string" || !VALID_STATUSES.has(r.status as AutopilotStatus)) {
    return undefined;
  }
  const c = r.counters as Record<string, unknown> | undefined;
  if (!c || typeof c !== "object" || Array.isArray(c)) return undefined;
  if (
    !isNonNegInt(c.takesStarted) ||
    !isNonNegInt(c.ttsCharsSpent) ||
    !isNonNegInt(c.autoHeals) ||
    !isNonNegInt(c.qaFixPasses) ||
    !isNonNegInt(c.autoApprovals)
  ) {
    return undefined;
  }
  if (
    c.ttsCharsSpent > r.maxTtsChars ||
    c.autoHeals > r.maxAutoHeals ||
    c.qaFixPasses > r.maxQaFixPasses
  ) {
    return undefined;
  }
  return r as unknown as AutopilotLease;
}

function readLeaseUnlocked(projectDir: string, now: Date): AutopilotLease | undefined {
  const file = autopilotPath(projectDir);
  if (!fs.existsSync(file)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const lease = validateLease(parsed, now.getTime());
  if (!lease) return undefined;
  if (lease.status === "active" && now.getTime() >= Date.parse(lease.expiresAt)) {
    lease.status = "expired";
    lease.stoppedAt = now.toISOString();
    lease.stopReason = `wall-time limit reached (${lease.maxWallMin} min)`;
    writeFileAtomic(file, `${JSON.stringify(lease, null, 2)}\n`);
  }
  return lease;
}

function writeLeaseUnlocked(projectDir: string, lease: AutopilotLease): AutopilotLease {
  writeFileAtomic(autopilotPath(projectDir), `${JSON.stringify(lease, null, 2)}\n`);
  return lease;
}

function matchActiveUnlocked(
  projectDir: string,
  projectSlug: string,
  now: Date,
  expectedLeaseId?: string,
): AutopilotLease | undefined {
  const lease = readLeaseUnlocked(projectDir, now);
  if (!lease || lease.status !== "active" || lease.project !== projectSlug) return undefined;
  if (expectedLeaseId !== undefined && lease.id !== expectedLeaseId) return undefined;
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
    /** When true (panel confirmation modal), refuse to silently overwrite an already-active lease. */
    rejectIfActive?: boolean;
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
  return withLeaseLock(projectDir, () => {
    const now = opts.now ?? new Date();
    if (opts.rejectIfActive) {
      const existing = matchActiveUnlocked(projectDir, projectSlug, now);
      if (existing) {
        throw new Error(
          `Autopilot lease "${existing.id}" is already active — stop it first before starting another`,
        );
      }
    }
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
    return writeLeaseUnlocked(projectDir, lease);
  });
}

/**
 * Read `<project>/autopilot.json` with full validation. If an active lease has passed `expiresAt`,
 * transitions it atomically under lock to `status: "expired"` before returning.
 */
export function readAutopilotLease(projectDir: string, now?: Date): AutopilotLease | undefined {
  if (!fs.existsSync(autopilotPath(projectDir))) return undefined;
  return withLeaseLock(projectDir, () => readLeaseUnlocked(projectDir, now ?? new Date()));
}

/** Returns the lease ONLY when valid, active, unexpired, and bound to `projectSlug` (and optional `expectedLeaseId`). */
export function activeAutopilotLease(
  projectDir: string,
  projectSlug: string,
  now?: Date,
  expectedLeaseId?: string,
): AutopilotLease | undefined {
  if (!fs.existsSync(autopilotPath(projectDir))) return undefined;
  return withLeaseLock(projectDir, () =>
    matchActiveUnlocked(projectDir, projectSlug, now ?? new Date(), expectedLeaseId),
  );
}

/** Remaining wall-time in ms for an active lease (0 when expired or inactive). */
export function remainingAutopilotMs(lease: AutopilotLease | undefined, now = new Date()): number {
  if (!lease || lease.status !== "active") return 0;
  return Math.max(0, Date.parse(lease.expiresAt) - now.getTime());
}

/**
 * Stop, complete, or block the current lease under the exclusive lock, reporting explicitly
 * whether an actual `active -> terminal` transition occurred (`changed: true`) vs a no-op/mismatch.
 */
export function stopAutopilotLeaseWithTransition(
  projectDir: string,
  opts: {
    status?: Exclude<AutopilotStatus, "active">;
    reason?: string;
    expectedLeaseId?: string;
    projectSlug?: string;
    now?: Date;
  } = {},
): { changed: boolean; lease: AutopilotLease | undefined } {
  if (!fs.existsSync(autopilotPath(projectDir))) return { changed: false, lease: undefined };
  return withLeaseLock(projectDir, () => {
    const now = opts.now ?? new Date();
    const lease = readLeaseUnlocked(projectDir, now);
    if (!lease) return { changed: false, lease: undefined };
    if (opts.projectSlug !== undefined && lease.project !== opts.projectSlug) {
      return { changed: false, lease: undefined };
    }
    if (opts.expectedLeaseId !== undefined && lease.id !== opts.expectedLeaseId) {
      return { changed: false, lease };
    }
    if (lease.status !== "active") return { changed: false, lease };
    lease.status = opts.status ?? "stopped";
    lease.stoppedAt = now.toISOString();
    if (opts.reason) lease.stopReason = opts.reason;
    return { changed: true, lease: writeLeaseUnlocked(projectDir, lease) };
  });
}

/** Stop, complete, or block the current lease idempotently (optionally requiring `expectedLeaseId`). */
export function stopAutopilotLease(
  projectDir: string,
  opts: {
    status?: Exclude<AutopilotStatus, "active">;
    reason?: string;
    expectedLeaseId?: string;
    now?: Date;
  } = {},
): AutopilotLease | undefined {
  const res = stopAutopilotLeaseWithTransition(projectDir, opts);
  if (opts.expectedLeaseId !== undefined && res.lease && res.lease.id !== opts.expectedLeaseId) {
    return undefined;
  }
  return res.lease;
}

/** Consume one recording start under an active lease (optionally bound to `expectedLeaseId`). */
export function consumeAutopilotTake(
  projectDir: string,
  projectSlug: string,
  opts: { expectedLeaseId?: string; now?: Date } | Date = {},
): { ok: true; lease: AutopilotLease } | { ok: false; reason: string } {
  const o = opts instanceof Date ? { now: opts } : opts;
  return withLeaseLock(projectDir, () => {
    const now = o.now ?? new Date();
    const lease = matchActiveUnlocked(projectDir, projectSlug, now, o.expectedLeaseId);
    if (!lease) return { ok: false as const, reason: "no active matching autopilot lease" };
    lease.counters.takesStarted += 1;
    writeLeaseUnlocked(projectDir, lease);
    return { ok: true as const, lease };
  });
}

/**
 * Atomically check and consume exact uncached TTS characters under an active lease.
 * If `chars` would exceed `maxTtsChars`, fails closed and blocks that lease without debiting.
 */
export function consumeAutopilotTts(
  projectDir: string,
  projectSlug: string,
  chars: number,
  opts: { expectedLeaseId?: string; now?: Date } | Date = {},
): { ok: true; lease: AutopilotLease } | { ok: false; reason: string; blocked?: boolean } {
  const o = opts instanceof Date ? { now: opts } : opts;
  const needed = Math.max(0, Math.round(chars));
  return withLeaseLock(projectDir, () => {
    const now = o.now ?? new Date();
    const lease = matchActiveUnlocked(projectDir, projectSlug, now, o.expectedLeaseId);
    if (!lease) return { ok: false as const, reason: "no active matching autopilot lease" };
    if (lease.counters.ttsCharsSpent + needed > lease.maxTtsChars) {
      const reason = `TTS spend (${lease.counters.ttsCharsSpent + needed} chars) would exceed Autopilot cap (${lease.maxTtsChars} chars)`;
      lease.status = "blocked";
      lease.stoppedAt = now.toISOString();
      lease.stopReason = reason;
      writeLeaseUnlocked(projectDir, lease);
      return { ok: false as const, reason, blocked: true };
    }
    lease.counters.ttsCharsSpent += needed;
    writeLeaseUnlocked(projectDir, lease);
    return { ok: true as const, lease };
  });
}

/** Consume one recording auto-heal slot (capped by `maxAutoHeals`, default 3). */
export function consumeAutopilotHeal(
  projectDir: string,
  projectSlug: string,
  opts: { expectedLeaseId?: string; now?: Date } | Date = {},
): { ok: true; lease: AutopilotLease } | { ok: false; reason: string; exhausted?: boolean } {
  const o = opts instanceof Date ? { now: opts } : opts;
  return withLeaseLock(projectDir, () => {
    const now = o.now ?? new Date();
    const lease = matchActiveUnlocked(projectDir, projectSlug, now, o.expectedLeaseId);
    if (!lease) return { ok: false as const, reason: "no active matching autopilot lease" };
    if (lease.counters.autoHeals >= lease.maxAutoHeals) {
      const reason = `Autopilot auto-heal cap reached (${lease.counters.autoHeals}/${lease.maxAutoHeals})`;
      lease.status = "blocked";
      lease.stoppedAt = now.toISOString();
      lease.stopReason = reason;
      writeLeaseUnlocked(projectDir, lease);
      return { ok: false as const, reason, exhausted: true };
    }
    lease.counters.autoHeals += 1;
    writeLeaseUnlocked(projectDir, lease);
    return { ok: true as const, lease };
  });
}

/** Consume one QA auto-fix pass (capped by `maxQaFixPasses`, default 2). */
export function consumeAutopilotQaFix(
  projectDir: string,
  projectSlug: string,
  opts: { expectedLeaseId?: string; now?: Date } | Date = {},
): { ok: true; lease: AutopilotLease } | { ok: false; reason: string; exhausted?: boolean } {
  const o = opts instanceof Date ? { now: opts } : opts;
  return withLeaseLock(projectDir, () => {
    const now = o.now ?? new Date();
    const lease = matchActiveUnlocked(projectDir, projectSlug, now, o.expectedLeaseId);
    if (!lease) return { ok: false as const, reason: "no active matching autopilot lease" };
    if (lease.counters.qaFixPasses >= lease.maxQaFixPasses) {
      const reason = `Autopilot QA fix-pass cap reached (${lease.counters.qaFixPasses}/${lease.maxQaFixPasses})`;
      lease.status = "blocked";
      lease.stoppedAt = now.toISOString();
      lease.stopReason = reason;
      writeLeaseUnlocked(projectDir, lease);
      return { ok: false as const, reason, exhausted: true };
    }
    lease.counters.qaFixPasses += 1;
    writeLeaseUnlocked(projectDir, lease);
    return { ok: true as const, lease };
  });
}

/**
 * Auto-advance an intermediate stage gate (`storyboard`, `recording`, `vo`, `annotations`) when
 * an active, unexpired Autopilot lease exists for `projectSlug` (and optional `expectedLeaseId`).
 * NEVER accepts `render` — the final deliverable always waits for explicit human review.
 */
export function autoAdvanceStage(
  projectDir: string,
  projectSlug: string,
  stage: Exclude<Stage, "render">,
  version: number,
  opts: { expectedLeaseId?: string; now?: Date } | Date = {},
): { advanced: boolean; lease?: AutopilotLease; reason?: string } {
  if (!(AUTOPILOT_ADVANCE_STAGES as readonly string[]).includes(stage)) {
    return { advanced: false, reason: `stage "${stage}" cannot be auto-approved` };
  }
  const o = opts instanceof Date ? { now: opts } : opts;
  return withLeaseLock(projectDir, () => {
    const now = o.now ?? new Date();
    const lease = matchActiveUnlocked(projectDir, projectSlug, now, o.expectedLeaseId);
    if (!lease) return { advanced: false, reason: "no active matching autopilot lease" };
    acceptStage(projectDir, stage, version, { by: "autopilot", leaseId: lease.id });
    lease.counters.autoApprovals += 1;
    writeLeaseUnlocked(projectDir, lease);
    return { advanced: true, lease };
  });
}

/** Human-readable status summary for `/demo autopilot status`, tools, and handoff. */
export function formatAutopilotStatus(lease: AutopilotLease | undefined, now = new Date()): string {
  if (!lease) {
    return "Autopilot: off (standard human-gated mode). Start one with `/demo autopilot start`.";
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
