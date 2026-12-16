/**
 * Storyboard runner: records one continuous take (D8) of a storyboard.
 *
 *   takes/take-NNN/
 *     frames/ s1-000001.jpg … frames.ffconcat
 *     frames.jsonl  events.jsonl  attempts.jsonl  take.json  scenes.json  raw.mp4
 *
 * S3:
 * - human motion/typing (cursor/motion.ts, cursor/typing.ts), idle drift on dwell
 * - page observers → route / alert / idle-start|end / console-error events
 * - `improvise` steps: a fast model invents the input while the cursor travels
 * - resume: a failing scene is cut at its start, the app is restored off-camera
 *   (deep_link, or a fast replay of the previous scenes), and capture resumes
 *   as a new SEGMENT stitched at that boundary — previous good footage is kept
 * - progress snapshots for the panel/footer, cancellation via AbortSignal
 */

import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import {
  type CaptureResult,
  type FrameRecord,
  Screencast,
  type ScreencastOptions,
  computeStats,
  encodeMaster,
} from "../browser/capture/screencast.ts";
import { Cursor, type Point, aimPoint } from "../browser/cursor/motion.ts";
import { typeHuman } from "../browser/cursor/typing.ts";
import { installObservers } from "../browser/observers.ts";
import { killMarker, newMarker } from "../browser/processes.ts";
import { waitForDomQuiet } from "../browser/quiet.ts";
import { EMPTY_POLICY, type Policy, classify } from "../browser/safety.ts";
import { type BrowserSession, openSession } from "../browser/session.ts";
import { holdAt, holdPoints } from "../budget/holds.ts";
import { CallStalledError, withDeadline } from "../discovery/watchdog.ts";
import type { Scene, Step, Storyboard, Target } from "../storyboard/types.ts";
import { sleep } from "../util/duration.ts";
import { type Rng, createRng, randomSeed } from "../util/rng.ts";
import { createNextNumberedDir } from "../workdir/versioning.ts";
import { type DiagInfo, type DiagKind, collectDiagnostics } from "./diagnostics.ts";
import { EventLog, type TakeEvent } from "./events.ts";
import type { TakeFailure } from "./failure.ts";
import type { Improviser } from "./improvise.ts";
import {
  type InFlightFixRecord,
  type ModelFixer,
  attemptInFlightFix,
  isFixableStepError,
  patchSceneStep,
  stepTargetOf,
  withStepTarget,
} from "./inflight-fix.ts";
import { LayoutRecorder, captureLayout } from "./layout.ts";
import { recordTakeParallel } from "./parallel.ts";
import { planRecordingSchedule } from "./partition.ts";
import {
  DEFAULT_DWELL,
  LEAD_IN_MS,
  type ProgressSnapshot,
  ProgressTracker,
  TAIL_MS,
  estimateStepMs,
} from "./progress.ts";
import { replayHazards } from "./replay-guard.ts";
import {
  DEFAULT_SETTLE_MAX_MS,
  effectiveStepSettleMs,
  isNavigationCapableStep,
  trackMainFrameNav,
  waitForStability,
} from "./settle.ts";
import { describeTarget, locate, resolveBox } from "./targets.ts";

export interface FaultInjection {
  scene: string;
  step: number;
  /** Attempt numbers (1-based) on which to fail. Default [1]. */
  attempts?: number[];
  /** error: throw; crash: close the browser (simulates a renderer crash); freeze: stop every browser process (a wedged Chromium: nothing answers, nothing fails). */
  kind?: "error" | "crash" | "freeze";
}

/**
 * A session that expires in the middle of a take (S7, D147). After every step the guard says whether the page looks like a login (`suspect`, cheap); only then is it
 * confirmed in a fresh browser (`confirm`, so a scene that legitimately shows a password field does not stop the take). A confirmed expiry cuts the scene like a failed
 * attempt (without counting against the retries), `waitForLogin` waits until you have logged in again (it rejects to give up), the browser is reopened with the new
 * login, the app restored to the start of that scene, and the recording goes on as a new segment.
 */
export interface SessionGuard {
  suspect: (page: Page) => Promise<string | undefined>;
  confirm: (observedGeneration?: number) => Promise<boolean>;
  waitForLogin: (
    info: { scene: string; step: number; reason: string },
    signal?: AbortSignal,
    observedGeneration?: number,
  ) => Promise<void>;
  /** Optional (S6b): current take-wide login generation so stale browsers refresh without re-prompting. */
  generation?: () => number;
  /** Optional (S6b): pause at step/chain boundaries while another worker is handling login expiry. */
  waitIfPaused?: (signal?: AbortSignal) => Promise<void>;
}

class SessionExpiredError extends Error {
  scene: string;
  step: number;
  reason: string;
  observedGeneration: number;
  constructor(scene: string, step: number, reason: string, observedGeneration = 0) {
    super(`the login expired in scene ${scene}, step ${step}: ${reason}`);
    this.scene = scene;
    this.step = step;
    this.reason = reason;
    this.observedGeneration = observedGeneration;
  }
}

export interface SharedFixBudget {
  used: number;
  max: number;
}

export interface SharedStallBudget {
  used: number;
  max: number;
}

export interface ParallelTakeSummary {
  workers: number;
  waves: number;
  chains: number;
  captureWallMs: number;
  sumWorkerMs: number;
  speedup: number;
}

export interface RecordOptions {
  projectDir: string;
  storyboard: Storyboard;
  storyboardVersion: number;
  /** Base URL that relative storyboard URLs resolve against. */
  baseUrl: string;
  viewport: { width: number; height: number; dpr: number };
  fps: number;
  capture?: ScreencastOptions;
  headed?: boolean;
  seed?: number;
  storageState?: string;
  /** Encode raw.mp4 after capture (default true). */
  encode?: boolean;
  onEvent?: (e: TakeEvent) => void;
  onProgress?: (p: ProgressSnapshot) => void;
  signal?: AbortSignal;
  /** Live input generation for `improvise` steps. */
  improviser?: Improviser;
  /** Short brief context passed to the improviser. */
  improviseContext?: string;
  /** How long the cursor may "hesitate" waiting for an improvised input (ms). */
  hesitateMs?: number;
  /** Retries per scene before the take fails (default 2). */
  maxRetriesPerScene?: number;
  /** Expiry of the saved login inside the take (only given when the app has a saved login). */
  sessionGuard?: SessionGuard;
  /** Typo-and-correct probability per letter (default 0). */
  typoRate?: number;
  /** Resume by replaying even when earlier scenes change state (default false). */
  allowUnsafeReplay?: boolean;
  /** Keep the raw JPEG frames after a successful encode (default false: raw.mp4 is the master). */
  keepFrames?: boolean;
  /** The least a step may run before the browser is judged frozen, in ms (default 60000; 0 = no deadline). See `stepDeadlineMs`. */
  stepDeadlineMinMs?: number;
  /** Added to three times a step's estimate to get its allowance, in ms (default 30000; tests use less). */
  stepDeadlineSlackMs?: number;
  /** Frozen browsers a take survives (each is diagnosed, killed and replaced; the scene is shot again) before it fails (default 3). A stall does not use up the scene's retries. */
  maxStalls?: number;
  /** Minor target/nav mismatches repaired in-flight per take (default 3; 0 = off). */
  maxInFlightFixes?: number;
  /** Adaptive post-navigation stability cap in ms (default 2500; 0 = off; Item 30, R3-23). */
  settleMaxMs?: number;
  /** App safety policy for gating in-flight target replacements (and original steps when `enforceSafety` is true). */
  policy?: Policy;
  /** Enforce destructive-action & origin safety checks on original storyboard steps before dispatch (enabled under Autopilot). */
  enforceSafety?: boolean;
  /** Optional fast 1-step model fallback for in-flight target repair when deterministic ARIA matching finds nothing. */
  modelFixer?: ModelFixer;
  /** Cap for one page's JavaScript heap in MB (0 or unset = Chromium's own). */
  browserMemoryMb?: number;
  /** Told after a stall, an interrupt or a failed scene has been diagnosed. */
  onDiagnosis?: (d: {
    kind: DiagKind;
    scene?: string;
    step?: number;
    dir: string;
    verdict: string;
    message: string;
  }) => void;
  /** Opt-in parallel browser workers for independent scenes (1..4, default 1 = serial; S6b). */
  workers?: number;
  /** Internal (S6b): write chain capture into an explicit directory instead of allocating a new take-NNN. */
  overrideTakeDir?: string;
  /** Internal (S6b): shared atomic counter capping in-flight fixes across all parallel workers. */
  sharedFixBudget?: SharedFixBudget;
  /** Internal (S6b): shared atomic counter enforcing `maxStalls` take-wide across all parallel workers. */
  sharedStallBudget?: SharedStallBudget;
  /** Internal (S6b): omit initial lead-in pause on non-first chains. */
  skipLeadIn?: boolean;
  /** Internal (S6b): omit final tail pause on non-last chains. */
  skipTail?: boolean;
  /** Informational notice (e.g. when headed mode automatically falls back to 1 worker). */
  onNotice?: (message: string) => void;
  /** Test hook. */
  faultInjection?: FaultInjection;
}

export interface SceneSpan {
  id: string;
  title: string;
  start: number;
  end: number;
}

export interface SegmentInfo {
  index: number;
  /** Take time where this segment starts. */
  start: number;
  end: number;
  frames: number;
  /** Why the previous segment ended (absent for the first). */
  resumedAfter?: { scene: string; attempt: number; error: string };
}

export interface TakeResult {
  takeId: string;
  takeDir: string;
  events: TakeEvent[];
  scenes: SceneSpan[];
  segments: SegmentInfo[];
  capture: CaptureResult["stats"];
  rawVideo?: string;
  encodeMs?: number;
  durationMs: number;
  /** Minor target/nav repairs applied during the take (item 29, R4-8); absent when none were needed. */
  inFlightFixes?: InFlightFixRecord[];
  /** Working copy of the storyboard with in-flight repairs applied (written as an unapproved bugfix draft by the caller). */
  patchedStoryboard?: Storyboard;
  /** S6b parallel recording metrics (absent for serial 1-worker takes). */
  parallel?: ParallelTakeSummary;
}

class CancelledError extends Error {}

/** Enforce same-origin + policy checks on ANY navigation URL (start_url, deep_link, or goto) when `enforceSafety` is enabled. */
function checkNavUrlSafety(
  url: string,
  baseUrl: string,
  policy: Policy,
  scene: string,
  stepIndex: number,
): void {
  const baseOrigin = new URL(baseUrl).origin;
  const allowedOrigins = new Set<string>([baseOrigin]);
  for (const o of policy.allowOrigins) {
    try {
      allowedOrigins.add(new URL(o).origin);
    } catch {
      // ignore invalid origin
    }
  }
  const dest = new URL(url, baseUrl);
  const sameOrigin = allowedOrigins.has(dest.origin);
  const v = classify({ action: "goto", name: dest.toString(), sameOrigin }, policy);
  if (v.level === "blocked") throw new SafetyBlockedError(scene, stepIndex, v.reason);
  // Also reject destructive paths even on same-origin navigations (e.g. deep_link: "/delete-account")
  const clickV = classify(
    { action: "click", name: `${dest.pathname}${dest.search}`, sameOrigin },
    policy,
  );
  if (clickV.level === "blocked") throw new SafetyBlockedError(scene, stepIndex, clickV.reason);
}
export class SafetyBlockedError extends Error {
  readonly scene: string;
  readonly step: number;
  readonly reason: string;
  constructor(scene: string, step: number, reason: string) {
    super(`safety blocked scene ${scene} step ${step + 1}: ${reason}`);
    this.scene = scene;
    this.step = step;
    this.reason = reason;
  }
}

/** An in-flight minor target fix succeeded and the scene is safe to re-shot cleanly (does not consume a retry). */
class InFlightReshotError extends Error {
  record: InFlightFixRecord;
  constructor(record: InFlightFixRecord) {
    super(record.reason);
    this.record = record;
  }
}

/** A step did not finish in the time it was allowed: the browser is frozen. Cut like a failed scene, but it does not use up the scene's retries. */
class StepStalledError extends Error {
  scene: string;
  step: number;
  constructor(scene: string, step: number, message: string) {
    super(message);
    this.scene = scene;
    this.step = step;
  }
}

/** How long a step may run before the browser is judged frozen: three times what it should take plus 30 s, an explicit wait timeout plus 15 s, never less than `minMs`, plus any effective post-step stability budget. */
export function stepDeadlineMs(step: Step, minMs: number, slackMs = 30_000, settleMs = 0): number {
  if (!(minMs > 0)) return 0;
  const margin = Math.max(0, settleMs);
  const own = step.do === "wait" && step.timeout ? step.timeout + 15_000 + margin : 0;
  return Math.max(minMs + margin, estimateStepMs(step) * 3 + slackMs + margin, own);
}

function boxOf(
  bb: { x: number; y: number; width: number; height: number } | null,
): TakeEvent["box"] | undefined {
  return bb
    ? {
        x: Math.round(bb.x),
        y: Math.round(bb.y),
        w: Math.round(bb.width),
        h: Math.round(bb.height),
      }
    : undefined;
}

interface RunCtx {
  page: Page;
  cursor: Cursor;
  rng: Rng;
  log: EventLog;
  /** Fast off-camera replay: no animation, no dwell, nothing logged. */
  fast: boolean;
}

class StepRunner {
  private readonly opts: RecordOptions;
  /** Improvised inputs by `scene:step`, reused verbatim on replay. */
  readonly improvised = new Map<string, string>();
  /** Pending page-text snapshots at marks (awaited at take end). */
  readonly snapshots: Promise<void>[] = [];
  /** Where mark snapshots go (`<take>/dom/<mark>.yaml`). */
  domDir?: string;
  /** Layout snapshots (S5 part 6): after each step settles and at marks. */
  layout?: LayoutRecorder;
  /** Background settle work (layout + settled target boxes); flushed at scene end. */
  private pending: Promise<void>[] = [];

  /** Wait for the background settle work (bounded), so its events stay inside the scene. */
  async flush(maxMs = 2000): Promise<void> {
    const all = this.pending.splice(0);
    if (!all.length) return;
    await Promise.race([Promise.all(all), sleep(maxMs)]);
  }

  private captureLayout(
    c: RunCtx,
    reason: "settle" | "mark",
    fields: { scene?: string; step?: number; mark?: string },
  ): Promise<void> {
    const layout = this.layout;
    if (!layout) return Promise.resolve();
    return captureLayout(c.page).then((snap) => {
      if (!snap) return;
      const t = c.log.toTake(Date.now());
      if (!layout.allow(reason, t)) return;
      layout.write({ t, reason, ...fields, ...snap });
    });
  }

  /**
   * After a step, once the page is quiet (≤ 1.5 s): a layout snapshot, and the
   * step target's box again — elements often move just after an action (a
   * banner appears, a list re-sorts). Runs in the background; the cursor goes on.
   */
  private afterStep(
    c: RunCtx,
    scene: string,
    step: number,
    target: Target | undefined,
    box: TakeEvent["box"] | undefined,
    mark?: string,
  ): void {
    if (c.fast || !this.layout) return;
    this.pending.push(
      (async () => {
        await waitForDomQuiet(c.page, 250, 1500);
        if (target) {
          const settled = boxOf(
            await locate(c.page, target)
              .first()
              .boundingBox({ timeout: 500 })
              .catch(() => null),
          );
          if (settled) {
            const moved =
              !box ||
              Math.abs(settled.x - box.x) > 2 ||
              Math.abs(settled.y - box.y) > 2 ||
              Math.abs(settled.w - box.w) > 2 ||
              Math.abs(settled.h - box.h) > 2;
            c.log.log("target-settled", {
              scene,
              step,
              box: settled,
              // Not a top-level mark: marks are VO anchors and must stay unique per take.
              data: { moved, target: describeTarget(target), ...(mark ? { forMark: mark } : {}) },
            });
          }
        }
        await this.captureLayout(c, "settle", { scene, step });
      })().catch(() => {}),
    );
  }

  constructor(opts: RecordOptions) {
    this.opts = opts;
  }

  private emit(c: RunCtx, type: string, fields: Omit<TakeEvent, "t" | "type"> = {}): void {
    if (c.fast) return;
    c.log.log(type, fields);
    // Exact on-screen values for the voice-over (D4: DOM as the precision layer).
    // Fire-and-forget so the cursor never waits on it.
    if (fields.mark && this.layout) {
      this.pending.push(
        this.captureLayout(c, "mark", {
          mark: fields.mark,
          ...(fields.scene ? { scene: fields.scene } : {}),
          ...(fields.step !== undefined ? { step: fields.step } : {}),
        }).catch(() => {}),
      );
    }
    if (fields.mark && this.domDir) {
      const file = path.join(this.domDir, `${fields.mark}.yaml`);
      const dir = this.domDir;
      this.snapshots.push(
        c.page
          .locator("body")
          .ariaSnapshot({ timeout: 3000 })
          .then((snap) => {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(file, snap);
          })
          .catch(() => {}),
      );
    }
  }

  /** Stay on the result to meet the scene's time (item 22): the cursor drifts as a reader's would, and the hold is logged. */
  async hold(
    c: RunCtx,
    scene: string,
    index: number,
    h: { ms: number; wantedMs: number; capped: boolean },
  ): Promise<void> {
    if (c.fast || h.ms <= 0) return;
    this.emit(c, "hold", {
      scene,
      step: index,
      data: { ms: h.ms, wantedMs: h.wantedMs, capped: h.capped },
    });
    await c.cursor.drift(h.ms);
  }

  private async dwell(c: RunCtx, ms: number): Promise<void> {
    if (c.fast || ms <= 0) return;
    await c.cursor.drift(Math.round(ms * c.rng.range(0.9, 1.1)));
  }

  private async moveTo(
    c: RunCtx,
    target: Parameters<typeof resolveBox>[1],
  ): Promise<NonNullable<TakeEvent["box"]>> {
    const { box } = await resolveBox(c.page, target);
    await c.cursor.moveTo(aimPoint(box, c.rng), box.w);
    return box;
  }

  private async checkStepSafety(
    c: RunCtx,
    step: Step,
    scene: string,
    index: number,
  ): Promise<void> {
    if (!this.opts.enforceSafety) return;
    const policy = this.opts.policy ?? EMPTY_POLICY;
    const baseOrigin = new URL(this.opts.baseUrl).origin;
    const allowedOrigins = new Set<string>([baseOrigin]);
    for (const o of policy.allowOrigins) {
      try {
        allowedOrigins.add(new URL(o).origin);
      } catch {
        // ignore invalid origin
      }
    }

    if (step.do === "goto") {
      checkNavUrlSafety(step.url, this.opts.baseUrl, policy, scene, index);
      return;
    }

    if (step.do === "click" || step.do === "type" || step.do === "improvise") {
      const tgt = step.target;
      const role = tgt && "role" in tgt ? tgt.role : undefined;
      const descName = tgt
        ? "name" in tgt && tgt.name
          ? tgt.name
          : "text" in tgt && tgt.text
            ? tgt.text
            : "label" in tgt && tgt.label
              ? tgt.label
              : describeTarget(tgt)
        : "";
      // Also inspect the resolved live DOM element's accessible label/text when available
      let liveName = descName;
      if (tgt) {
        try {
          const loc = locate(c.page, tgt);
          const extra = await loc
            .first()
            .evaluate((el) => {
              const e = el as unknown as {
                tagName?: string;
                type?: string;
                value?: string;
                id?: string;
                getAttribute?: (k: string) => string | null;
                textContent?: string | null;
                labels?: Iterable<{ textContent?: string | null }>;
              };
              const parts: string[] = [];
              const aria = e.getAttribute?.("aria-label");
              if (aria) parts.push(aria);
              const title = e.getAttribute?.("title");
              if (title) parts.push(title);
              const labelledBy = e.getAttribute?.("aria-labelledby");
              if (labelledBy) {
                const doc = (
                  globalThis as unknown as {
                    document?: {
                      getElementById: (id: string) => { textContent?: string | null } | null;
                    };
                  }
                ).document;
                for (const id of labelledBy.split(/\s+/)) {
                  const t = doc?.getElementById(id)?.textContent?.trim();
                  if (t) parts.push(t);
                }
              }
              if (e.labels) {
                for (const lb of e.labels) {
                  if (lb.textContent?.trim()) parts.push(lb.textContent.trim());
                }
              }
              const tag = (e.tagName || "").toUpperCase();
              if (tag === "INPUT" && typeof e.value === "string" && e.value.trim()) {
                parts.push(e.value.trim());
              }
              if (e.textContent?.trim()) parts.push(e.textContent.trim());
              return parts.join(" ").trim().slice(0, 160);
            })
            .catch(() => "");
          if (extra) liveName = `${descName} ${extra}`.trim();
        } catch {
          // ignore if locator cannot be read yet; descName still checked
        }
      }
      // Every physical click — including focus clicks before `type` and `improvise` — must pass click denylist!
      if (tgt) {
        const clickVerdict = classify(
          { action: "click", ...(role ? { role } : {}), name: liveName },
          policy,
        );
        if (clickVerdict.level === "blocked") {
          throw new SafetyBlockedError(scene, index, clickVerdict.reason);
        }
      }
      if (step.do !== "click") {
        const submit = step.do === "improvise" ? step.submit : undefined;
        const typeVerdict = classify(
          {
            action: "type",
            ...(role ? { role } : {}),
            name: liveName,
            ...(submit !== undefined ? { submit } : {}),
          },
          policy,
        );
        if (typeVerdict.level === "blocked") {
          throw new SafetyBlockedError(scene, index, typeVerdict.reason);
        }
      }
    }
  }

  async run(
    c: RunCtx,
    step: Step,
    scene: string,
    index: number,
    sceneSettle?: false | number,
  ): Promise<void> {
    await this.checkStepSafety(c, step, scene, index);
    const at = { scene, step: index };
    const mark = step.mark ? { mark: step.mark } : {};
    const urlBefore = c.page.url();
    // For the settled-box check after the step (steps that act on a target).
    let target: Target | undefined;
    let actedBox: TakeEvent["box"] | undefined;
    const settleMs = effectiveStepSettleMs(
      step,
      sceneSettle,
      this.opts.settleMaxMs ?? DEFAULT_SETTLE_MAX_MS,
    );
    // Track main-frame document navigations started by click/press/type/improvise BEFORE dispatch
    // so slow response headers never fool waitForStability() into returning "unchanged" on the old page.
    const navTracker =
      !c.fast && step.do !== "goto" && settleMs > 0 && isNavigationCapableStep(step)
        ? trackMainFrameNav(c.page)
        : undefined;
    try {
      switch (step.do) {
        case "goto": {
          await c.page.goto(new URL(step.url, this.opts.baseUrl).toString(), { waitUntil: "load" });
          if (!c.fast && settleMs > 0) {
            const res = await waitForStability(c.page, {
              maxMs: settleMs,
              urlBefore,
              forceCheck: true,
              ...(this.opts.signal ? { signal: this.opts.signal } : {}),
            });
            this.emit(c, "settled", { ...at, data: { ...res } });
            if (res.reason === "aborted") return;
          }
          this.emit(c, "navigate", { ...at, ...mark, data: { url: c.page.url() } });
          break;
        }
        case "move":
        case "hover": {
          const box = await this.moveTo(c, step.target);
          target = step.target;
          actedBox = box;
          this.emit(c, step.do, {
            ...at,
            ...mark,
            box,
            data: { target: describeTarget(step.target) },
          });
          break;
        }
        case "click": {
          const box = await this.moveTo(c, step.target);
          target = step.target;
          actedBox = box;
          this.emit(c, "click", {
            ...at,
            ...mark,
            box,
            data: { target: describeTarget(step.target) },
          });
          await c.cursor.click();
          break;
        }
        case "type": {
          let box: TakeEvent["box"];
          if (step.target) {
            box = await this.moveTo(c, step.target);
            target = step.target;
            actedBox = box;
            this.emit(c, "click", {
              ...at,
              box,
              data: { target: describeTarget(step.target), for: "focus" },
            });
            await c.cursor.click();
            if (!c.fast) await sleep(c.rng.range(180, 320));
          }
          if (step.clear) {
            await c.page.keyboard.press("ControlOrMeta+A");
            await c.page.keyboard.press("Backspace");
          }
          this.emit(c, "type-start", {
            ...at,
            ...mark,
            ...(box ? { box } : {}),
            data: { text: step.text },
          });
          await typeHuman(c.page, step.text, c.rng, { typoRate: this.opts.typoRate ?? 0 }, c.fast);
          this.emit(c, "type-end", { ...at });
          break;
        }
        case "improvise": {
          await this.improvise(c, step, scene, index);
          break;
        }
        case "press": {
          this.emit(c, "press", { ...at, ...mark, data: { key: step.key } });
          await c.page.keyboard.press(step.key);
          break;
        }
        case "wait": {
          if ("ms" in step.for) {
            if (!c.fast) await sleep(step.for.ms);
            this.emit(c, "wait-satisfied", { ...at, ...mark });
            break;
          }
          const locator = locate(c.page, step.for);
          try {
            await locator.waitFor({ state: "visible", timeout: step.timeout });
          } catch {
            throw new Error(
              `wait timed out after ${step.timeout} ms for ${describeTarget(step.for)}`,
            );
          }
          const box = boxOf(await locator.boundingBox());
          target = step.for;
          actedBox = box;
          this.emit(c, "wait-satisfied", {
            ...at,
            ...mark,
            ...(box ? { box } : {}),
            data: { for: describeTarget(step.for) },
          });
          break;
        }
        case "pause":
          if (!c.fast) await sleep(step.ms);
          break;
        case "scroll": {
          let dy = step.dy ?? 0;
          if (step.target) {
            const locator = locate(c.page, step.target);
            await locator.waitFor({ state: "attached", timeout: 10000 });
            const bb = await locator.boundingBox();
            const vh = c.page.viewportSize()?.height ?? 900;
            if (bb) dy = Math.round(bb.y + bb.height / 2 - vh * 0.45);
          }
          this.emit(c, "scroll-start", { ...at, ...mark, data: { dy } });
          await c.cursor.scrollBy(dy);
          this.emit(c, "scroll-end", { ...at });
          break;
        }
      }
      // Adaptive post-step stability check (Item 30, R3-23) for eligible steps.
      const explicitStepSettle = typeof step.settle === "number" && step.settle > 0;
      if (!c.fast && step.do !== "goto" && settleMs > 0) {
        const res = await waitForStability(c.page, {
          maxMs: settleMs,
          urlBefore,
          forceCheck: explicitStepSettle,
          ...(navTracker ? { navTracker } : {}),
          ...(this.opts.signal ? { signal: this.opts.signal } : {}),
        });
        this.emit(c, "settled", { ...at, data: { ...res } });
        if (res.reason === "aborted") return;
      }
    } finally {
      navTracker?.dispose();
    }
    this.afterStep(c, scene, index, target, actedBox, step.mark);
    await this.dwell(c, step.dwell ?? DEFAULT_DWELL[step.do]);
  }

  private async improvise(
    c: RunCtx,
    step: Extract<Step, { do: "improvise" }>,
    scene: string,
    index: number,
  ): Promise<void> {
    const at = { scene, step: index };
    const key = `${scene}:${index}`;
    const known = this.improvised.get(key);
    const { box } = await resolveBox(c.page, step.target);

    // Start generation BEFORE the cursor moves: latency hides behind the travel.
    let pending: Promise<{ text: string; model: string; ms: number }> | undefined;
    if (known === undefined && this.opts.improviser) {
      const digest = (
        await c.page
          .locator("body")
          .ariaSnapshot({ timeout: 3000 })
          .catch(() => "")
      ).slice(0, 6000);
      const screenshot = step.vision
        ? await c.page
            .screenshot({ type: "jpeg", quality: 60, scale: "css" })
            .catch(() => undefined)
        : undefined;
      pending = this.opts.improviser.generate({
        prompt: step.prompt,
        maxChars: step.max_chars,
        target: describeTarget(step.target),
        digest,
        ...(screenshot ? { screenshot } : {}),
        ...(this.opts.improviseContext ? { context: this.opts.improviseContext } : {}),
      });
      pending.catch(() => {}); // handled below
      this.emit(c, "improvise-start", { ...at, data: { prompt: step.prompt } });
    }

    await c.cursor.moveTo(aimPoint(box, c.rng), box.w);
    this.emit(c, "click", {
      ...at,
      box,
      data: { target: describeTarget(step.target), for: "focus" },
    });
    await c.cursor.click();

    let text = known;
    let source = known !== undefined ? "replay" : "model";
    if (text === undefined && pending) {
      let settled:
        | { ok: true; v: { text: string; model: string; ms: number } }
        | { ok: false; e: Error }
        | undefined;
      pending.then(
        (v) => {
          settled = { ok: true, v };
        },
        (e: Error) => {
          settled = { ok: false, e };
        },
      );
      const waitStart = Date.now();
      const deadline = waitStart + (this.opts.hesitateMs ?? 3000);
      // A human pause while "thinking" — small hand drift, no dead stop.
      while (!settled && Date.now() < deadline)
        await c.cursor.drift(Math.min(120, deadline - Date.now()));
      const waited = Date.now() - waitStart;
      if (settled?.ok) {
        text = settled.v.text;
        this.emit(c, "improvise-ready", {
          ...at,
          data: { text, model: settled.v.model, ms: settled.v.ms, hesitatedMs: waited },
        });
      } else {
        const reason = settled
          ? settled.e.message
          : `no input within ${this.opts.hesitateMs ?? 3000} ms`;
        this.emit(c, "improvise-failed", { ...at, data: { reason } });
        if (step.fallback) {
          text = step.fallback;
          source = "fallback";
        } else throw new Error(`improvise: ${reason} (add a fallback: to the step to keep going)`);
      }
    } else if (text === undefined) {
      if (!step.fallback)
        throw new Error("improvise: no model access configured and no fallback text");
      text = step.fallback;
      source = "fallback";
    }

    this.improvised.set(key, text);
    this.emit(c, "type-start", {
      ...at,
      ...(step.mark ? { mark: step.mark } : {}),
      box,
      data: { text, improvised: true, source },
    });
    await typeHuman(c.page, text, c.rng, { typoRate: this.opts.typoRate ?? 0 }, c.fast);
    this.emit(c, "type-end", { ...at });
    if (step.submit) {
      if (!c.fast) await sleep(c.rng.range(150, 300));
      this.emit(c, "press", { ...at, data: { key: "Enter" } });
      await c.page.keyboard.press("Enter");
    }
  }
}

function sceneSpans(events: TakeEvent[], storyboard: Storyboard): SceneSpan[] {
  return storyboard.scenes.flatMap((s) => {
    const start = events.find((e) => e.type === "scene-start" && e.scene === s.id);
    const end = events.find((e) => e.type === "scene-end" && e.scene === s.id);
    return start && end ? [{ id: s.id, title: s.title, start: start.t, end: end.t }] : [];
  });
}

interface Segment {
  index: number;
  screencast: Screencast;
  /** Take time at segment start. */
  offset: number;
  t0: number;
  resumedAfter?: SegmentInfo["resumedAfter"];
  frames?: FrameRecord[];
  end?: number;
}

export async function recordTake(opts: RecordOptions): Promise<TakeResult> {
  if (!opts.overrideTakeDir && (opts.workers ?? 1) > 1) {
    const schedule = planRecordingSchedule(opts.storyboard, opts.workers ?? 1, {
      headed: opts.headed,
    });
    if (schedule.headedDowngraded) {
      opts.onNotice?.(
        `headed recording requested — running with 1 serial worker instead of ${schedule.requestedWorkers} parallel workers`,
      );
    }
    if (schedule.canParallelize) {
      return recordTakeParallel(opts, schedule);
    }
  }
  return recordTakeSerial(opts);
}

export async function recordTakeSerial(opts: RecordOptions): Promise<TakeResult> {
  const takeDir = opts.overrideTakeDir
    ? (() => {
        fs.mkdirSync(opts.overrideTakeDir, { recursive: true });
        return opts.overrideTakeDir;
      })()
    : createNextNumberedDir(path.join(opts.projectDir, "takes"), "take-").file;
  const takeId = path.basename(takeDir);
  const seed = opts.seed ?? randomSeed();
  const rng = createRng(seed);
  const log = new EventLog(path.join(takeDir, "events.jsonl"), opts.onEvent);
  const attemptsFile = path.join(takeDir, "attempts.jsonl");
  const maxRetries = opts.maxRetriesPerScene ?? 2;
  const maxStalls = opts.maxStalls ?? 3;
  const maxInFlightFixes = opts.maxInFlightFixes ?? 3;
  const policy = opts.policy ?? EMPTY_POLICY;
  const stepDeadlineMinMs = opts.stepDeadlineMinMs ?? 60_000;
  /** Working clone of the storyboard so in-flight repairs never mutate the caller's object. */
  const workingStoryboard: Storyboard = structuredClone(opts.storyboard);
  const inFlightFixes: InFlightFixRecord[] = [];
  const triedFix = new Set<string>();
  const takeMeta: Record<string, unknown> = {
    schema: 2,
    take: takeId,
    storyboardVersion: opts.storyboardVersion,
    baseUrl: opts.baseUrl,
    viewport: opts.viewport,
    fps: opts.fps,
    capture: opts.capture ?? {},
    seed,
    startedAt: new Date().toISOString(),
    status: "recording",
  };
  const writeMeta = () =>
    fs.writeFileSync(path.join(takeDir, "take.json"), `${JSON.stringify(takeMeta, null, 2)}\n`);
  writeMeta();

  const progress = new ProgressTracker(opts.storyboard);
  const report = () => opts.onProgress?.(progress.snapshot());
  const ticker = opts.onProgress ? setInterval(report, 1000) : undefined;
  const checkCancel = () => {
    if (opts.signal?.aborted) throw new CancelledError("recording cancelled");
  };

  let session: BrowserSession | undefined;
  /** Login generation of the currently open browser context (S6b coordinated refresh). */
  let browserAuthGen = opts.sessionGuard?.generation?.() ?? 0;
  /** Marks the processes of the current browser, so a frozen one can be found and killed. */
  let marker = newMarker();
  let capturing = false;
  let stalls = 0;
  /** Per scene with a `time` or a hold: what it should be, what it was, what it held (item 22). The last attempt of a scene wins. */
  const sceneTimes: Record<
    string,
    { timeMs?: number; madeMs: number; heldMs: number; shortMs: number }
  > = {};
  let retriesUsed = 0;
  const diagnostics: string[] = [];
  const diagCounts: Record<DiagKind, number> = { stalled: 0, interrupted: 0, failed: 0 };
  let stepRun:
    | { scene: number; step: number; startedAt: number; expectedMs: number; allowedMs: number }
    | undefined;
  let currentScene: string | undefined;
  const segments: Segment[] = [];
  const runner = new StepRunner(opts);
  runner.domDir = path.join(takeDir, "dom");
  runner.layout = new LayoutRecorder(takeDir);
  let cursor!: Cursor;
  const startPos: Point = {
    x: Math.round(opts.viewport.width * 0.62),
    y: Math.round(opts.viewport.height * 0.58),
  };

  /** (Re)open the browser with the cursor overlay and observers wired to the log. */
  const openBrowser = async (): Promise<BrowserSession> => {
    marker = newMarker();
    browserAuthGen = opts.sessionGuard?.generation?.() ?? 0;
    const s = await openSession({
      viewport: opts.viewport,
      marker,
      ...(opts.browserMemoryMb ? { memoryMb: opts.browserMemoryMb } : {}),
      ...(opts.headed ? { headed: true } : {}),
      ...(opts.storageState ? { storageState: opts.storageState } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    await installObservers(s.context, s.page, (e) => {
      if (!capturing) return;
      const { box, ...data } = e.data as { box?: TakeEvent["box"] } & Record<string, unknown>;
      log.log(
        e.type,
        { ...(currentScene ? { scene: currentScene } : {}), ...(box ? { box } : {}), data },
        e.at,
      );
    });
    return s;
  };

  const startSegment = async (
    offset: number,
    resumedAfter?: SegmentInfo["resumedAfter"],
  ): Promise<void> => {
    if (!session) throw new Error("no browser session");
    const cdp = await session.context.newCDPSession(session.page);
    const index = segments.length + 1;
    const screencast = new Screencast(cdp, path.join(takeDir, "frames"), {
      ...(opts.capture ?? {}),
      prefix: `s${index}-`,
    });
    const t0 = await screencast.start();
    log.setOrigin(t0, offset);
    capturing = true;
    segments.push({ index, screencast, offset, t0, ...(resumedAfter ? { resumedAfter } : {}) });
  };

  /** Stop the current segment and keep only frames before take time `cut`. */
  const endSegment = async (cut?: number): Promise<void> => {
    const seg = segments.at(-1);
    capturing = false;
    if (!seg || seg.frames) return;
    const res = await seg.screencast.stop().catch(() => undefined);
    const toTake = (ts: number) => ts - seg.t0 + seg.offset;
    const all = res?.frames ?? [];
    const end = cut ?? (res ? toTake(res.endTs) : seg.offset);
    seg.frames = all.filter((f) => toTake(f.ts) < end);
    seg.end = end;
    // Drop discarded frame files right away (failed attempts).
    for (const f of all)
      if (toTake(f.ts) >= end) fs.rmSync(path.join(takeDir, "frames", f.file), { force: true });
  };

  /** Write down everything about a step that did not finish, a take that was interrupted or a scene that failed (recorder/diagnostics.ts). */
  const diagnose = async (
    kind: DiagKind,
    where: { scene: number; step?: number },
    error?: string,
  ): Promise<{ dir: string; verdict: string }> => {
    const scene = opts.storyboard.scenes[where.scene];
    const step = where.step !== undefined ? scene?.steps[where.step] : undefined;
    const info: DiagInfo = {
      kind,
      n: ++diagCounts[kind],
      takeDir,
      takeId,
      storyboardVersion: opts.storyboardVersion,
      attempt: progress.snapshot().attempt,
      stallsSoFar: stalls,
      retriesSoFar: retriesUsed,
      takeTimeMs: log.toTake(Date.now()),
      headed: !!opts.headed,
      settings: {
        viewport: opts.viewport,
        fps: opts.fps,
        capture: opts.capture ?? {},
        seed,
        maxRetries,
        maxStalls,
        stepDeadlineMinMs,
        browserMemoryMb: opts.browserMemoryMb ?? 0,
        baseUrl: opts.baseUrl,
        loginSaved: !!opts.storageState,
      },
      events: log.events,
      progress: progress.snapshot(),
      segments: segments.map((g) => ({ index: g.index, offset: g.offset })),
      marker,
      ...(error ? { error } : {}),
      ...(session ? { session } : {}),
      ...(cursor ? { cursor: cursor.pos } : {}),
    };
    const lastFrame = segments.at(-1)?.screencast.lastFrameFile();
    if (lastFrame) info.lastFrame = lastFrame;
    if (scene)
      info.scene = {
        id: scene.id,
        title: scene.title,
        index: where.scene + 1,
        total: opts.storyboard.scenes.length,
      };
    if (step && where.step !== undefined) {
      const ran =
        stepRun && stepRun.scene === where.scene && stepRun.step === where.step
          ? stepRun
          : undefined;
      info.step = {
        index: where.step,
        total: scene?.steps.length ?? 0,
        definition: step,
        expectedMs: ran?.expectedMs ?? estimateStepMs(step),
        allowedMs:
          ran?.allowedMs ??
          stepDeadlineMs(
            step,
            stepDeadlineMinMs,
            opts.stepDeadlineSlackMs,
            effectiveStepSettleMs(step, scene?.settle, opts.settleMaxMs ?? DEFAULT_SETTLE_MAX_MS),
          ),
        ranMs: ran ? Date.now() - ran.startedAt : 0,
      };
    }
    const out = await collectDiagnostics(info);
    diagnostics.push(out.dir);
    log.log(`diagnosis-${kind}`, {
      ...(scene ? { scene: scene.id } : {}),
      ...(where.step !== undefined ? { step: where.step } : {}),
      data: { dir: out.dir, verdict: out.verdict },
    });
    opts.onDiagnosis?.({
      kind,
      ...(scene ? { scene: scene.id } : {}),
      ...(where.step !== undefined ? { step: where.step } : {}),
      dir: out.dir,
      verdict: out.verdict,
      message: `${kind}${scene ? ` · ${scene.id}` : ""}${where.step !== undefined ? ` step ${where.step + 1}` : ""}: ${out.verdict} (${out.dir})`,
    });
    return out;
  };

  const settle = async (page: Page) => {
    await page.waitForLoadState("load").catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await waitForDomQuiet(page, 400, 4000);
  };

  /** Restore the app to the start of scene k, off-camera. */
  const restoreTo = async (k: number, pos: Point, freshBrowser = false): Promise<void> => {
    const scene = workingStoryboard.scenes[k] as Scene;
    if (freshBrowser || !session || !session.browser.isConnected() || session.page.isClosed()) {
      await session?.close();
      session = await openBrowser();
    }
    const page = session.page;
    cursor = new Cursor(page, rng, pos);
    const c: RunCtx = { page, cursor, rng, log, fast: true };
    if (scene.deep_link) {
      if (opts.enforceSafety) {
        checkNavUrlSafety(scene.deep_link, opts.baseUrl, policy, scene.id, -1);
      }
      await page.goto(new URL(scene.deep_link, opts.baseUrl).toString(), { waitUntil: "load" });
      await settle(page);
    } else {
      if (opts.enforceSafety) {
        checkNavUrlSafety(workingStoryboard.start_url, opts.baseUrl, policy, scene.id, -1);
      }
      await page.goto(new URL(workingStoryboard.start_url, opts.baseUrl).toString(), {
        waitUntil: "load",
      });
      await settle(page);
      cursor.fast = true;
      for (const prev of workingStoryboard.scenes.slice(0, k)) {
        for (const [i, step] of prev.steps.entries()) await runner.run(c, step, prev.id, i);
      }
      await settle(page);
    }
    cursor.fast = false;
    await cursor.place(pos);
    await sleep(300);
  };

  /** The step number a "scene X, step N (do): …" message names (the runner's own wording), if it names one. */
  const failedStep = (message: string): number | undefined => {
    const m = /^scene \S+, step (\d+) \(/.exec(message);
    return m ? Number(m[1]) : undefined;
  };
  let faultReached = 0;
  /** Why the take failed, set where the take is given up: the panel and the Director's note read it from take.json. */
  let failureInfo: TakeFailure | undefined;
  const clearedUrls = new Set<string>();
  let failure: Error | undefined;
  try {
    if (opts.enforceSafety) {
      checkNavUrlSafety(opts.storyboard.start_url, opts.baseUrl, policy, "(start_url)", -1);
    }
    session = await openBrowser();
    await session.page.goto(new URL(opts.storyboard.start_url, opts.baseUrl).toString(), {
      waitUntil: "load",
    });
    await settle(session.page);
    cursor = new Cursor(session.page, rng, startPos);
    await cursor.place(startPos);
    await sleep(300);

    await startSegment(0);
    takeMeta.t0 = segments[0]?.t0;
    log.log("take-start", { data: { url: session.page.url() } });
    if (!opts.skipLeadIn) await sleep(LEAD_IN_MS);

    for (let k = 0; k < workingStoryboard.scenes.length; k++) {
      let attempt = 1;
      /** Reshot fixes applied to this scene: re-anchored on every replacement attempt until the scene succeeds. */
      const pendingReshotFixes: InFlightFixRecord[] = [];
      for (;;) {
        const scene = workingStoryboard.scenes[k] as Scene;
        checkCancel();
        currentScene = scene.id;
        const scenePos = { ...cursor.pos };
        const startNow = Date.now();
        const startEvent = log.log(
          "scene-start",
          {
            scene: scene.id,
            data: { title: scene.title, attempt, cursor: scenePos },
          },
          startNow,
        );
        for (const rec of pendingReshotFixes) {
          // Pass the exact same `startNow` so event.t, event.data.atMs, and take.json.inFlightFixes[].atMs are guaranteed equal.
          rec.atMs = startEvent.t;
          log.log(
            "inflight-fix",
            {
              scene: scene.id,
              step: rec.step,
              data: { ...rec },
            },
            startNow,
          );
        }
        try {
          const c: RunCtx = {
            page: (session as BrowserSession).page,
            cursor,
            rng,
            log,
            fast: false,
          };
          // the scene's time (item 22): where it may hold, and what it held so far
          const sceneStartedAt = Date.now();
          const points = holdPoints(scene);
          let heldMs = 0;
          for (const [i, step] of scene.steps.entries()) {
            checkCancel();
            if (opts.sessionGuard?.waitIfPaused) {
              await opts.sessionGuard.waitIfPaused(opts.signal);
              checkCancel();
              const curGen = opts.sessionGuard.generation?.() ?? 0;
              if (curGen > browserAuthGen) {
                throw new SessionExpiredError(
                  scene.id,
                  i,
                  "another worker refreshed the saved login",
                  browserAuthGen,
                );
              }
            }
            progress.startStep(k, i);
            report();
            const f = opts.faultInjection;
            // "attempts" counts the times this step was reached: a retry reaches it again, and so does a scene shot again after a stall
            const reached = f && f.scene === scene.id && f.step === i ? ++faultReached : 0;
            if (f && reached > 0 && (f.attempts ?? [1]).includes(reached)) {
              if (f.kind === "crash") await (session as BrowserSession).browser.close();
              else if (f.kind === "freeze") {
                // a wedged browser: every process stopped, nothing fails and nothing answers
                const { processesOf } = await import("../browser/processes.ts");
                for (const r of processesOf(marker)) process.kill(r.pid, "SIGSTOP");
              } else throw new Error("injected fault");
            }
            const stepSettleMs = effectiveStepSettleMs(
              step,
              scene.settle,
              opts.settleMaxMs ?? DEFAULT_SETTLE_MAX_MS,
            );
            const allowedMs = stepDeadlineMs(
              step,
              stepDeadlineMinMs,
              opts.stepDeadlineSlackMs,
              stepSettleMs,
            );
            stepRun = {
              scene: k,
              step: i,
              startedAt: Date.now(),
              expectedMs: estimateStepMs(step),
              allowedMs,
            };
            try {
              await withDeadline(
                `scene ${scene.id} step ${i + 1} (${step.do})`,
                allowedMs,
                () => runner.run(c, step, scene.id, i, scene.settle),
                opts.signal,
              );
            } catch (err) {
              if (err instanceof SafetyBlockedError) {
                log.log("safety-blocked", {
                  scene: scene.id,
                  step: i,
                  data: { reason: err.reason },
                });
                throw err;
              }
              if (err instanceof CallStalledError) {
                if (err.aborted) {
                  // interrupted while a step ran: write down where it was, then stop as a cancel
                  await diagnose("interrupted", { scene: k, step: i }, err.message);
                  throw new CancelledError("recording cancelled");
                }
                const out = await diagnose("stalled", { scene: k, step: i }, err.message);
                killMarker(marker);
                throw new StepStalledError(
                  scene.id,
                  i,
                  `scene ${scene.id}, step ${i + 1} (${step.do}) did not finish in ${Math.round(err.afterMs / 1000)} s: the browser is frozen (${out.verdict}); see ${out.dir}`,
                );
              }
              // In-flight minor target repair (item 29, R4-8): at most 1 attempt per failing step, capped per take
              const fixKey = `${scene.id}:${i}`;
              const origTarget = stepTargetOf(step);
              const fixBudgetRemaining = () =>
                opts.sharedFixBudget
                  ? opts.sharedFixBudget.used < opts.sharedFixBudget.max
                  : inFlightFixes.length < maxInFlightFixes;
              if (
                origTarget &&
                fixBudgetRemaining() &&
                !triedFix.has(fixKey) &&
                isFixableStepError(step, err)
              ) {
                triedFix.add(fixKey);
                const proposed = await attemptInFlightFix({
                  page: c.page,
                  scene,
                  step,
                  policy,
                  ...(opts.modelFixer ? { modelFixer: opts.modelFixer } : {}),
                  ...(opts.signal ? { signal: opts.signal } : {}),
                });
                if (proposed && fixBudgetRemaining()) {
                  if (opts.sharedFixBudget) opts.sharedFixBudget.used++;
                  const hazards = opts.allowUnsafeReplay
                    ? []
                    : replayHazards(workingStoryboard.scenes, k);
                  const mode: InFlightFixRecord["mode"] = hazards.length ? "in-place" : "reshot";
                  const record: InFlightFixRecord = {
                    scene: scene.id,
                    step: i,
                    stepDo: step.do,
                    kind: proposed.kind,
                    mode,
                    fromTarget: origTarget,
                    toTarget: proposed.target,
                    ...(proposed.prepClick ? { prepClick: proposed.prepClick } : {}),
                    reason: proposed.reason,
                    atMs: log.toTake(Date.now()),
                  };
                  workingStoryboard.scenes[k] = patchSceneStep(scene, i, proposed);
                  inFlightFixes.push(record);
                  if (mode === "reshot") throw new InFlightReshotError(record);
                  // Replay hazard prevents clean re-shot: apply the fix in place and keep rolling
                  log.log("inflight-fix", { scene: scene.id, step: i, data: { ...record } });
                  if (proposed.prepClick) {
                    const prepStep: Step = { do: "click", target: proposed.prepClick as Target };
                    const prepAllowedMs = stepDeadlineMs(
                      prepStep,
                      stepDeadlineMinMs,
                      opts.stepDeadlineSlackMs,
                      effectiveStepSettleMs(
                        prepStep,
                        scene.settle,
                        opts.settleMaxMs ?? DEFAULT_SETTLE_MAX_MS,
                      ),
                    );
                    await withDeadline(
                      `scene ${scene.id} step ${i + 1} (prep click)`,
                      prepAllowedMs,
                      () => runner.run(c, prepStep, scene.id, i, scene.settle),
                      opts.signal,
                    );
                  }
                  const repairedStep = withStepTarget(step, proposed.target);
                  await withDeadline(
                    `scene ${scene.id} step ${i + 1} (${step.do})`,
                    allowedMs,
                    () => runner.run(c, repairedStep, scene.id, i, scene.settle),
                    opts.signal,
                  );
                } else {
                  throw new Error(
                    `scene ${scene.id}, step ${i} (${step.do}): ${(err as Error).message}`,
                  );
                }
              } else {
                throw new Error(
                  `scene ${scene.id}, step ${i} (${step.do}): ${(err as Error).message}`,
                );
              }
            }
            stepRun = undefined;
            // a saved login that has expired shows as a login page: look after every step, confirm only when it does
            if (opts.sessionGuard) {
              const curGen = opts.sessionGuard.generation?.() ?? 0;
              if (curGen > browserAuthGen) {
                throw new SessionExpiredError(
                  scene.id,
                  i,
                  "another worker refreshed the saved login",
                  browserAuthGen,
                );
              }
              const url = c.page.url();
              const why = clearedUrls.has(url)
                ? undefined
                : await opts.sessionGuard.suspect(c.page);
              if (why) {
                if (await opts.sessionGuard.confirm(browserAuthGen))
                  throw new SessionExpiredError(scene.id, i, why, browserAuthGen);
                // Only cache the URL as cleared when login generation did not advance during confirm.
                if ((opts.sessionGuard.generation?.() ?? 0) === browserAuthGen) {
                  clearedUrls.add(url); // a page that looks like a login but is not: not asked again
                }
              }
            }
            const pk = points.indexOf(i);
            if (pk >= 0) {
              const h = holdAt({
                ...(scene.time !== undefined ? { timeMs: scene.time } : {}),
                ...(step.hold !== undefined ? { explicitMs: step.hold } : {}),
                elapsedMs: Date.now() - sceneStartedAt,
                remainingMs: scene.steps.slice(i + 1).reduce((n, s) => n + estimateStepMs(s), 0),
                heldMs,
                pointsLeft: points.length - pk,
              });
              await runner.hold(c, scene.id, i, h);
              heldMs += h.ms;
            }
            progress.finishStep(k, i);
          }
          await runner.flush();
          if (scene.time !== undefined || heldMs > 0) {
            const madeMs = Date.now() - sceneStartedAt;
            sceneTimes[scene.id] = {
              ...(scene.time !== undefined ? { timeMs: scene.time } : {}),
              madeMs,
              heldMs,
              shortMs: scene.time !== undefined ? Math.max(0, scene.time - madeMs) : 0,
            };
            log.log("scene-time", { scene: scene.id, data: sceneTimes[scene.id] });
          }
          log.log("scene-end", { scene: scene.id });
          report();
          break;
        } catch (err) {
          if (err instanceof CancelledError || err instanceof SafetyBlockedError) throw err;
          const scene = workingStoryboard.scenes[k] as Scene;
          const message = (err as Error).message;
          const stalled = err instanceof StepStalledError;
          const inFlightReshot = err instanceof InFlightReshotError;
          // a scene that failed for any other reason is written down too (the browser still answers, so this is quick)
          if (!stalled && !inFlightReshot && !(err instanceof SessionExpiredError))
            await diagnose(
              "failed",
              {
                scene: k,
                ...(failedStep(message) !== undefined
                  ? { step: failedStep(message) as number }
                  : {}),
              },
              message,
            );
          // Cut the failed attempt out of the take at its scene-start.
          const cut = startEvent.t;
          await runner.flush();
          runner.layout?.discardFrom(cut);
          await endSegment(cut);
          const dropped = log.discardFrom(startEvent);
          fs.appendFileSync(
            attemptsFile,
            `${JSON.stringify({ scene: scene.id, attempt, error: message, events: dropped })}\n`,
          );
          if (inFlightReshot) {
            // Re-shot cleanly with the patched scene (no 10s fumble in raw video; does not consume a retry)
            progress.restartScene(k);
            await restoreTo(k, scenePos);
            await startSegment(cut, {
              scene: scene.id,
              attempt,
              error: `in-flight fix: ${message}`,
            });
            log.log("stitch", {
              scene: scene.id,
              data: { attempt, after: message, inFlightFix: true },
            });
            pendingReshotFixes.push(err.record);
            continue;
          }
          const expired = err instanceof SessionExpiredError;
          if (stalled) {
            stalls++;
            const totalStalls = opts.sharedStallBudget ? ++opts.sharedStallBudget.used : stalls;
            const limitStalls = opts.sharedStallBudget ? opts.sharedStallBudget.max : maxStalls;
            if (totalStalls > limitStalls) {
              failureInfo = {
                kind: "stalls",
                scene: scene.id,
                step: (err as StepStalledError).step,
                stalls: totalStalls,
                message,
              };
              throw new Error(
                `${message} (the browser froze ${totalStalls} times: more than the ${limitStalls} a take survives)`,
              );
            }
          } else if (!expired) retriesUsed++;
          if (!expired && !stalled && attempt > maxRetries) {
            const step = failedStep(message);
            failureInfo = {
              kind: "retries",
              scene: scene.id,
              ...(step !== undefined ? { step } : {}),
              attempts: attempt,
              stalls,
              message,
            };
            throw new Error(`${message} (after ${attempt} attempt${attempt > 1 ? "s" : ""})`);
          }
          const hazards = opts.allowUnsafeReplay ? [] : replayHazards(workingStoryboard.scenes, k);
          if (hazards.length) {
            const step = failedStep(message);
            failureInfo = {
              kind: "no-resume",
              scene: scene.id,
              ...(step !== undefined ? { step } : {}),
              attempts: attempt,
              stalls,
              message,
            };
            throw new Error(
              `${message} — not resuming: scene ${scene.id} has no deep_link, and replaying earlier scenes would repeat ` +
                `state changes (${hazards.map((h) => `${h.scene} step ${h.step}: ${h.reason}`).join("; ")}). ` +
                `Add a deep_link to ${scene.id} so it can be re-shot from a URL.`,
            );
          }
          progress.restartScene(k);
          report();
          if (err instanceof SessionExpiredError) {
            // paused, nothing lost: wait for the new login, then the same scene again (not a retry)
            try {
              await (opts.sessionGuard as SessionGuard).waitForLogin(
                {
                  scene: err.scene,
                  step: err.step,
                  reason: err.reason,
                },
                opts.signal,
                err.observedGeneration,
              );
            } catch (waitErr) {
              if (opts.signal?.aborted) throw new CancelledError("recording cancelled");
              throw waitErr;
            }
            checkCancel();
            clearedUrls.clear();
            await restoreTo(k, scenePos, true);
            await startSegment(cut, {
              scene: scene.id,
              attempt,
              error: "the login expired; logged in again",
            });
            log.log("stitch", {
              scene: scene.id,
              data: { attempt, after: "the login expired; logged in again" },
            });
            continue;
          }
          if (stalled) {
            // the frozen browser is already killed: a fresh one, the same scene again (a stall does not use up a retry)
            await restoreTo(k, scenePos, true);
            await startSegment(cut, { scene: scene.id, attempt, error: message });
            log.log("stitch", {
              scene: scene.id,
              data: { attempt, after: message, stalled: true },
            });
            continue;
          }
          attempt++;
          await restoreTo(k, scenePos);
          await startSegment(cut, { scene: scene.id, attempt: attempt - 1, error: message });
          log.log("stitch", { scene: scene.id, data: { attempt, after: message } });
        }
      }
    }
    if (!opts.skipTail) await sleep(TAIL_MS);
    await runner.flush();
    log.log("take-end");
    await endSegment();
    await Promise.race([Promise.all(runner.snapshots), sleep(5000)]);
  } catch (err) {
    failure = err as Error;
    await endSegment().catch(() => {});
  } finally {
    if (ticker) clearInterval(ticker);
    await session?.close();
  }

  // Merge segments onto the take timeline.
  const frames = segments.flatMap((seg) =>
    (seg.frames ?? []).map((f) => ({
      ...f,
      t: Math.round(f.ts - seg.t0 + seg.offset),
      segment: seg.index,
    })),
  );
  frames.sort((a, b) => a.t - b.t);
  fs.writeFileSync(
    path.join(takeDir, "frames.jsonl"),
    frames.map((f) => `${JSON.stringify(f)}\n`).join(""),
  );
  const segmentInfo: SegmentInfo[] = segments.map((s) => ({
    index: s.index,
    start: s.offset,
    end: s.end ?? s.offset,
    frames: s.frames?.length ?? 0,
    ...(s.resumedAfter ? { resumedAfter: s.resumedAfter } : {}),
  }));
  takeMeta.segments = segmentInfo;
  takeMeta.stalls = stalls;
  if (Object.keys(sceneTimes).length) takeMeta.sceneTimes = sceneTimes;
  if (inFlightFixes.length) {
    takeMeta.inFlightFixes = inFlightFixes;
    takeMeta.baseStoryboardVersion = opts.storyboardVersion;
  }
  if (diagnostics.length) takeMeta.diagnostics = diagnostics;
  const durationMs = segmentInfo.at(-1)?.end ?? 0;

  if (failure) {
    progress.phase = "failed";
    report();
    const isCancel = failure instanceof CancelledError || Boolean(opts.signal?.aborted);
    takeMeta.status = isCancel ? "cancelled" : "failed";
    takeMeta.error = isCancel ? "recording cancelled" : failure.message;
    // not a cancel: why it was given up, as data (the failed-take card and the Director's note read it)
    if (takeMeta.status === "failed")
      takeMeta.failure = failureInfo ?? {
        kind: segments.length ? "error" : "setup",
        stalls,
        message: failure.message,
      };
    if (diagnostics.length) takeMeta.diagnostics = diagnostics;
    takeMeta.durationMs = durationMs;
    writeMeta();
    throw failure;
  }
  if (!frames.length) throw new Error("screencast produced no frames");

  const scenes = sceneSpans(log.events, workingStoryboard);
  fs.writeFileSync(path.join(takeDir, "scenes.json"), `${JSON.stringify(scenes, null, 2)}\n`);
  const stats = computeStats(
    frames.map((f) => ({ ...f, ts: f.t })),
    0,
    durationMs,
    [],
    segments[0]?.screencast.frameSize,
  );
  takeMeta.durationMs = durationMs;
  takeMeta.captureStats = stats;
  takeMeta.layout = { snapshots: runner.layout?.count ?? 0, file: "layout.jsonl" };
  takeMeta.status = "captured";
  writeMeta();

  const result: TakeResult = {
    takeId,
    takeDir,
    events: log.events,
    scenes,
    segments: segmentInfo,
    capture: stats,
    durationMs,
    ...(inFlightFixes.length ? { inFlightFixes, patchedStoryboard: workingStoryboard } : {}),
  };
  if (opts.encode !== false) {
    progress.phase = "encoding";
    progress.encodeProgress = { fraction: 0 };
    report();
    const rawVideo = path.join(takeDir, "raw.mp4");
    try {
      result.encodeMs = await encodeMaster(
        takeDir,
        { frames: frames.map((f) => ({ ...f, ts: f.t })), t0: 0, endTs: durationMs },
        rawVideo,
        {
          fps: opts.fps,
          ...(opts.signal ? { signal: opts.signal } : {}),
          onProgress: (ep) => {
            progress.encodeProgress = {
              fraction: ep.fraction,
              ...(ep.etaSec !== undefined ? { etaSec: ep.etaSec } : {}),
            };
            report();
          },
        },
      );
      if (opts.signal?.aborted) throw new CancelledError("recording cancelled");
    } catch (err) {
      const cancelled = opts.signal?.aborted || err instanceof CancelledError;
      takeMeta.status = cancelled ? "cancelled" : "failed";
      takeMeta.finishedAt = new Date().toISOString();
      takeMeta.error = (err as Error).message;
      writeMeta();
      progress.phase = "failed";
      report();
      throw err;
    }
    result.rawVideo = rawVideo;
    takeMeta.encodeMs = result.encodeMs;
    takeMeta.status = "ok";
    if (!opts.keepFrames) {
      // raw.mp4 (CRF 16, capture resolution) is the master; frames are ~2.6 MB/s.
      fs.rmSync(path.join(takeDir, "frames"), { recursive: true, force: true });
      takeMeta.frames = "pruned";
    }
    writeMeta();
  }
  progress.phase = "done";
  report();
  return result;
}
