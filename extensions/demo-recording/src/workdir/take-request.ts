/**
 * What the Recording tab's "Request a new take" asked for besides the take itself:
 * whether to show the browser window (`headed`) and how many parallel recording
 * workers to use (`workers`, 1..4; S6b). The Director records the take with
 * `demo_rec_record`; this file is how the user's panel choices reach that call
 * even if the Director forgets to pass them on. Consumed when the take starts.
 */

import fs from "node:fs";
import path from "node:path";

export interface TakeRequest {
  storyboard: number;
  headed: boolean;
  /** Optional per-take parallel worker override (1..4; S6b). */
  workers?: number;
  at: string;
}

/** Validate an optional parallel worker count (integer 1..4, rejecting booleans/arrays/objects). */
export function checkWorkers(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  let n: number;
  if (typeof raw === "number") n = raw;
  else if (typeof raw === "string" && /^\s*\d+\s*$/.test(raw)) n = Number(raw.trim());
  else throw new Error('"workers" must be a whole number from 1 to 4');
  if (!Number.isInteger(n) || n < 1 || n > 4) {
    throw new Error(`"workers" must be a whole number from 1 to 4 (got ${n})`);
  }
  return n;
}

const file = (projectDir: string) => path.join(projectDir, "take-request.json");

export function writeTakeRequest(
  projectDir: string,
  r: Omit<TakeRequest, "at">,
  now = new Date(),
): void {
  const workers = checkWorkers(r.workers);
  const payload: TakeRequest = {
    storyboard: r.storyboard,
    headed: Boolean(r.headed),
    ...(workers !== undefined ? { workers } : {}),
    at: now.toISOString(),
  };
  fs.writeFileSync(file(projectDir), `${JSON.stringify(payload, null, 2)}\n`);
}

/** Panel take requests expire with the 15-minute recording grant TTL so abandoned overrides never leak into later takes. */
export const TAKE_REQUEST_TTL_MS = 15 * 60_000;

export function readTakeRequest(
  projectDir: string,
  storyboard?: number,
  opts: { now?: number; maxAgeMs?: number } = {},
): TakeRequest | undefined {
  try {
    const r = JSON.parse(fs.readFileSync(file(projectDir), "utf8")) as TakeRequest;
    if (storyboard !== undefined && r.storyboard !== storyboard) return undefined;
    const maxAge = opts.maxAgeMs ?? TAKE_REQUEST_TTL_MS;
    if (maxAge > 0 && r.at) {
      const ts = Date.parse(r.at);
      if (!Number.isFinite(ts) || (opts.now ?? Date.now()) - ts > maxAge) return undefined;
    }
    return r;
  } catch {
    return undefined;
  }
}

export function clearTakeRequest(projectDir: string): void {
  fs.rmSync(file(projectDir), { force: true });
}
