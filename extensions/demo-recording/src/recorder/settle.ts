/**
 * Adaptive stability check after navigation / state-changing steps (Item 30, R3-23).
 *
 * Waits for the DOM to go quiet (including text-only characterData mutations and SPA
 * route changes) and visible in-viewport busy indicators to clear within a single strict
 * host-enforced cap — without blocking forever on polling apps, leaking abort listeners,
 * or misclassifying pending full-page navigations as "unchanged".
 *
 * Precedence: `step.settle` → `scene.settle` → `recording.settleMaxMs`.
 * Setting `settle: false` (or `0`) disables the check for that step, scene, or project.
 */

import type { Page, Request } from "playwright";
import type { Step } from "../storyboard/types.ts";

export const DEFAULT_SETTLE_MAX_MS = 2500;
export const MAX_SETTLE_MS = 15_000;
export const SETTLE_QUIET_MS = 250;
export const SETTLE_DETECT_MS = 150;

export type SettleReason = "skipped" | "unchanged" | "quiet" | "cap" | "aborted";

export interface SettleResult {
  waitedMs: number;
  reason: SettleReason;
  mutations: number;
  busySeen: boolean;
  urlChanged: boolean;
}

/** Resolve the configured cap (ms) from step → scene → config default. */
export function resolveSettleMs(
  stepSettle: false | number | undefined,
  sceneSettle: false | number | undefined,
  configMaxMs = DEFAULT_SETTLE_MAX_MS,
): number {
  const chosen = stepSettle !== undefined ? stepSettle : sceneSettle;
  if (chosen === false) return 0;
  const raw = chosen !== undefined ? chosen : configMaxMs;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(MAX_SETTLE_MS, Math.round(raw));
}

/** True when a step kind can trigger navigation or async UI hydration by default. */
export function isNavigationCapableStep(step: Step): boolean {
  return (
    step.do === "goto" ||
    step.do === "click" ||
    step.do === "press" ||
    step.do === "type" ||
    step.do === "improvise"
  );
}

/**
 * Single source of truth for the effective stability budget of a step (used by BOTH
 * execution in `StepRunner` AND watchdog allowance in `stepDeadlineMs`).
 * Non-navigation steps (`move`, `hover`, `pause`, `wait`, `scroll`) only settle when
 * given an explicit positive `step.settle`.
 */
export function effectiveStepSettleMs(
  step: Step,
  sceneSettle: false | number | undefined,
  configMaxMs = DEFAULT_SETTLE_MAX_MS,
): number {
  const eligible =
    isNavigationCapableStep(step) || (typeof step.settle === "number" && step.settle > 0);
  if (!eligible) return 0;
  return resolveSettleMs(step.settle, sceneSettle, configMaxMs);
}

export interface MainFrameNavTracker {
  /** Resolves once all currently tracked main-frame document navigations have finished/committed. */
  waitForPending: () => Promise<boolean>;
  /** True if at least one main-frame document navigation is currently in flight. */
  hasPending: () => boolean;
  /** Monotonic count of main-frame document navigations started while tracking. */
  navCount: () => number;
  /** True if at least one main-frame document navigation was started while tracking. */
  sawNavigation: () => boolean;
  /** Detach all listeners cleanly. */
  dispose: () => void;
}

/**
 * Track main-frame document navigation requests initiated during a step (e.g. clicking a link
 * whose server takes 800 ms to send response headers, or an async JS redirect after click),
 * so `waitForStability()` never exits early with `"unchanged"` on the outgoing document.
 */
export function trackMainFrameNav(page: Page): MainFrameNavTracker {
  let pending = 0;
  let count = 0;
  let waiters: (() => void)[] = [];

  const notifyIfClear = () => {
    if (pending > 0) return;
    const list = waiters;
    waiters = [];
    for (const fn of list) fn();
  };

  const onRequest = (req: Request) => {
    try {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        count += 1;
        pending += 1;
      }
    } catch {
      // frame may already be detached
    }
  };
  const onDone = (req: Request) => {
    try {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame() && pending > 0) {
        pending -= 1;
        notifyIfClear();
      }
    } catch {
      if (pending > 0) {
        pending = 0;
        notifyIfClear();
      }
    }
  };

  if (typeof page.on === "function") {
    page.on("request", onRequest);
    page.on("requestfinished", onDone);
    page.on("requestfailed", onDone);
  }

  return {
    sawNavigation: () => count > 0,
    hasPending: () => pending > 0,
    navCount: () => count,
    waitForPending: () => {
      if (pending <= 0) return Promise.resolve(count > 0);
      return new Promise<boolean>((resolve) => {
        waiters.push(() => resolve(true));
      });
    },
    dispose: () => {
      if (typeof page.off === "function") {
        page.off("request", onRequest);
        page.off("requestfinished", onDone);
        page.off("requestfailed", onDone);
      }
      pending = 0;
      notifyIfClear();
    },
  };
}

function isContextDestroyed(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Execution context was destroyed|Cannot find context|Target closed|frame was detached/i.test(
    msg,
  );
}

interface ProbeOut {
  reason: "unchanged" | "quiet" | "cap";
  mutations: number;
  busySeen: boolean;
  hrefChanged: boolean;
}

/**
 * Wait adaptively for DOM quietness + visible in-viewport busy indicators to clear within `maxMs`.
 *
 * Guarantees:
 * - Single absolute host-side deadline (`startedAt + maxMs`) enforced across pending-nav waits,
 *   DOM evaluation, and context-destroyed load recovery.
 * - Single abort subscription cleaned up unconditionally in `finally` (zero listener leaks).
 * - Watches childList, characterData (text-only updates), selected attributes, and SPA `location.href`
 *   changes (resetting the quiet window on route change).
 * - Checks ancestor opacity + viewport intersection so hidden or offscreen spinners never stall.
 */
export async function waitForStability(
  page: Page,
  opts: {
    maxMs: number;
    quietMs?: number;
    detectMs?: number;
    urlBefore?: string;
    forceCheck?: boolean;
    navTracker?: MainFrameNavTracker;
    signal?: AbortSignal;
  },
): Promise<SettleResult> {
  const maxMs = Math.min(MAX_SETTLE_MS, Math.max(0, Math.round(opts.maxMs)));
  if (maxMs <= 0) {
    return { waitedMs: 0, reason: "skipped", mutations: 0, busySeen: false, urlChanged: false };
  }
  if (opts.signal?.aborted) {
    return { waitedMs: 0, reason: "aborted", mutations: 0, busySeen: false, urlChanged: false };
  }

  const startedAt = Date.now();
  const deadline = startedAt + maxMs;
  const quietMs = Math.max(50, Math.min(opts.quietMs ?? SETTLE_QUIET_MS, maxMs));
  const detectMs = Math.max(50, Math.min(opts.detectMs ?? SETTLE_DETECT_MS, maxMs));
  let urlChanged = opts.urlBefore !== undefined && page.url() !== opts.urlBefore;
  let totalMutations = 0;
  let anyBusy = false;

  // Single abort subscription + single host-side absolute deadline timer for the whole call.
  let resolveAbort: (() => void) | undefined;
  const onAbort = () => resolveAbort?.();
  const abortPromise = opts.signal
    ? new Promise<"aborted">((resolve) => {
        resolveAbort = () => resolve("aborted");
        if (opts.signal?.aborted) resolve("aborted");
        else opts.signal?.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadlinePromise = new Promise<"cap">((resolve) => {
    deadlineTimer = setTimeout(() => resolve("cap"), maxMs);
  });

  const raceGuards = <T>(work: Promise<T>): Promise<T | "cap" | "aborted"> => {
    const racers: Promise<T | "cap" | "aborted">[] = [work, deadlinePromise];
    if (abortPromise) racers.push(abortPromise);
    return Promise.race(racers);
  };

  const awaitTrackedNav = async (): Promise<"none" | "loaded" | "cap" | "aborted"> => {
    if (!opts.navTracker) return "none";
    const pendingOutcome = await raceGuards(opts.navTracker.waitForPending());
    if (pendingOutcome === "aborted" || pendingOutcome === "cap") return pendingOutcome;
    if (pendingOutcome === true || opts.navTracker.sawNavigation()) {
      urlChanged = true;
      const left = Math.max(1, deadline - Date.now());
      const loadOutcome = await raceGuards(
        page
          .waitForLoadState("load", { timeout: left })
          .then(() => "loaded" as const)
          .catch(() => "loaded" as const),
      );
      return loadOutcome;
    }
    return "none";
  };

  try {
    // If a main-frame document navigation was initiated before probing, wait for it to commit + load first.
    let handledNavCount = 0;
    if (opts.navTracker && (opts.navTracker.hasPending() || opts.navTracker.sawNavigation())) {
      const navRes = await awaitTrackedNav();
      if (navRes === "aborted" || navRes === "cap") {
        return {
          waitedMs: Date.now() - startedAt,
          reason: navRes,
          mutations: totalMutations,
          busySeen: anyBusy,
          urlChanged: urlChanged || opts.navTracker.sawNavigation(),
        };
      }
      handledNavCount = opts.navTracker.navCount();
    }

    for (let pass = 0; pass < 3; pass++) {
      if (opts.signal?.aborted) {
        return {
          waitedMs: Date.now() - startedAt,
          reason: "aborted",
          mutations: totalMutations,
          busySeen: anyBusy,
          urlChanged,
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 15) {
        return {
          waitedMs: Date.now() - startedAt,
          reason: "cap",
          mutations: totalMutations,
          busySeen: anyBusy,
          urlChanged,
        };
      }

      const forceThisPass = Boolean(opts.forceCheck || urlChanged || pass > 0);
      // Reserve small delivery headroom inside the requested cap so browser-side timeout stays within `maxMs`.
      const innerBudget = Math.max(10, remaining - 20);

      try {
        const evalPromise = page.evaluate(
          ({ budgetMs, qMs, dMs, force }) =>
            new Promise<ProbeOut>((resolve) => {
              // Browser globals (project tsconfig targets Node without lib.dom)
              const g = globalThis as unknown as {
                innerWidth: number;
                innerHeight: number;
                location: { href: string };
                document: {
                  documentElement: unknown;
                  body: unknown;
                  querySelectorAll: (sel: string) => Iterable<{
                    parentElement: unknown;
                    getBoundingClientRect: () => {
                      width: number;
                      height: number;
                      top: number;
                      bottom: number;
                      left: number;
                      right: number;
                    };
                    checkVisibility?: (opts?: {
                      checkOpacity?: boolean;
                      checkVisibilityCSS?: boolean;
                    }) => boolean;
                  }>;
                };
                getComputedStyle: (el: unknown) => {
                  display: string;
                  visibility: string;
                  opacity: string;
                };
                MutationObserver: new (
                  cb: (records: { length: number }) => void,
                ) => {
                  observe: (target: unknown, opts: Record<string, unknown>) => void;
                  disconnect: () => void;
                };
              };
              const t0 = performance.now();
              const startHref = g.location.href;
              let lastHref = startHref;
              let hrefChanged = false;
              let mutations = 0;
              let lastActivity = t0;
              let busySeen = false;
              let done = false;

              const BUSY_SELECTOR =
                '[aria-busy="true"], [role="progressbar"], [data-loading="true"], .spinner, .loading-spinner';

              const isActuallyVisible = (el: {
                parentElement: unknown;
                getBoundingClientRect: () => {
                  width: number;
                  height: number;
                  top: number;
                  bottom: number;
                  left: number;
                  right: number;
                };
                checkVisibility?: (opts?: {
                  checkOpacity?: boolean;
                  checkVisibilityCSS?: boolean;
                }) => boolean;
              }) => {
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return false;
                // Must intersect the visible viewport (offscreen spinners never stall recording).
                if (
                  r.bottom <= 0 ||
                  r.right <= 0 ||
                  r.top >= g.innerHeight ||
                  r.left >= g.innerWidth
                ) {
                  return false;
                }
                if (typeof el.checkVisibility === "function") {
                  if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
                    return false;
                  }
                }
                // Walk ancestors to catch low-opacity containers (<= 0.05) even where checkVisibility only catches exact 0.
                let cur: unknown = el;
                while (cur) {
                  const cs = g.getComputedStyle(cur);
                  if (cs.display === "none" || cs.visibility === "hidden") return false;
                  if (Number.parseFloat(cs.opacity || "1") <= 0.05) return false;
                  cur = (cur as { parentElement?: unknown }).parentElement ?? null;
                }
                return true;
              };

              const hasVisibleBusy = () => {
                const nodes = g.document.querySelectorAll(BUSY_SELECTOR);
                for (const el of nodes) {
                  if (isActuallyVisible(el)) return true;
                }
                return false;
              };

              if (hasVisibleBusy()) {
                busySeen = true;
                lastActivity = performance.now();
              }

              const obs = new g.MutationObserver((records) => {
                mutations += records.length;
                lastActivity = performance.now();
              });
              const root = g.document.documentElement || g.document.body;
              if (root) {
                obs.observe(root, {
                  childList: true,
                  subtree: true,
                  characterData: true,
                  attributes: true,
                  attributeFilter: ["aria-busy", "class", "hidden", "style", "data-loading"],
                });
              }

              const finish = (reason: ProbeOut["reason"]) => {
                if (done) return;
                done = true;
                clearInterval(poll);
                clearTimeout(hardCap);
                obs.disconnect();
                resolve({ reason, mutations, busySeen, hrefChanged });
              };

              const hardCap = setTimeout(() => finish("cap"), budgetMs);

              const poll = setInterval(() => {
                const now = performance.now();
                const curHref = g.location.href;
                if (curHref !== lastHref) {
                  hrefChanged = true;
                  lastHref = curHref;
                  lastActivity = now;
                }
                const busy = hasVisibleBusy();
                if (busy) {
                  busySeen = true;
                  lastActivity = now;
                }
                const elapsed = now - t0;
                if (
                  !force &&
                  !hrefChanged &&
                  !busy &&
                  !busySeen &&
                  mutations === 0 &&
                  elapsed >= dMs
                ) {
                  finish("unchanged");
                  return;
                }
                if (!busy && now - lastActivity >= qMs) {
                  finish("quiet");
                  return;
                }
                if (elapsed >= budgetMs) {
                  finish("cap");
                }
              }, 30);
            }),
          {
            budgetMs: innerBudget,
            qMs: Math.min(quietMs, innerBudget),
            dMs: Math.min(detectMs, innerBudget),
            force: forceThisPass,
          },
        );
        // Prevent unhandled rejection if deadline/abort wins before a context-destroyed evaluate rejects.
        evalPromise.catch(() => {});

        const outcome = await raceGuards(evalPromise);
        if (outcome === "aborted" || outcome === "cap") {
          return {
            waitedMs: Date.now() - startedAt,
            reason: outcome,
            mutations: totalMutations,
            busySeen: anyBusy,
            urlChanged,
          };
        }

        totalMutations += outcome.mutations;
        anyBusy = anyBusy || outcome.busySeen;
        urlChanged =
          urlChanged ||
          outcome.hrefChanged ||
          (opts.urlBefore !== undefined && page.url() !== opts.urlBefore);

        // If an async JS redirect started a new main-frame navigation WHILE the DOM probe was running,
        // wait for that destination document to commit + load and re-probe it instead of settling the old page!
        if (
          opts.navTracker &&
          (opts.navTracker.hasPending() || opts.navTracker.navCount() > handledNavCount)
        ) {
          const navRes = await awaitTrackedNav();
          if (navRes === "aborted" || navRes === "cap") {
            return {
              waitedMs: Date.now() - startedAt,
              reason: navRes,
              mutations: totalMutations,
              busySeen: anyBusy,
              urlChanged: true,
            };
          }
          handledNavCount = opts.navTracker.navCount();
          continue;
        }

        return {
          waitedMs: Date.now() - startedAt,
          reason: outcome.reason,
          mutations: totalMutations,
          busySeen: anyBusy,
          urlChanged,
        };
      } catch (err) {
        if (opts.signal?.aborted) {
          return {
            waitedMs: Date.now() - startedAt,
            reason: "aborted",
            mutations: totalMutations,
            busySeen: anyBusy,
            urlChanged,
          };
        }
        if (isContextDestroyed(err)) {
          urlChanged = true;
          const left = deadline - Date.now();
          if (left > 30) {
            const loadPromise = page
              .waitForLoadState("load", { timeout: left })
              .then(() => "loaded" as const)
              .catch(() => "loaded" as const);
            const loadOutcome = await raceGuards(loadPromise);
            if (loadOutcome === "aborted" || loadOutcome === "cap") {
              return {
                waitedMs: Date.now() - startedAt,
                reason: loadOutcome,
                mutations: totalMutations,
                busySeen: anyBusy,
                urlChanged,
              };
            }
            continue;
          }
          return {
            waitedMs: Date.now() - startedAt,
            reason: "cap",
            mutations: totalMutations,
            busySeen: anyBusy,
            urlChanged,
          };
        }
        return {
          waitedMs: Date.now() - startedAt,
          reason: "cap",
          mutations: totalMutations,
          busySeen: anyBusy,
          urlChanged,
        };
      }
    }

    return {
      waitedMs: Date.now() - startedAt,
      reason: "cap",
      mutations: totalMutations,
      busySeen: anyBusy,
      urlChanged,
    };
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}
