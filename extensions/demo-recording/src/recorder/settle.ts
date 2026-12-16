/**
 * Adaptive stability check after navigation / state-changing steps (Item 30, R3-23).
 *
 * Waits for the DOM to go quiet and visible busy indicators (spinners, progressbars,
 * aria-busy regions) to clear within a tight cap — without blocking forever on apps
 * that poll over the network, and with an adaptive fast-exit when nothing changed.
 *
 * Precedence for the time cap: `step.settle` → `scene.settle` → `recording.settleMaxMs`.
 * Setting `settle: false` (or `0`) disables the check for that step, scene, or project.
 */

import type { Page } from "playwright";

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

/** Resolve the effective stability cap (ms) from step → scene → config default. */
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
 * Wait adaptively for DOM quietness + visible busy indicators to clear within `maxMs`.
 *
 * - If `maxMs <= 0`, returns immediately (`reason: "skipped"`).
 * - If `!forceCheck` and the URL did not change, observes for `detectMs` (default 150 ms):
 *   when zero DOM mutations occur and no visible busy indicator is active, exits early
 *   (`reason: "unchanged"`) so quiet interactions pay minimal cost.
 * - Otherwise waits until the DOM has been mutation-free for `quietMs` (default 250 ms)
 *   AND no visible busy indicator is present, strictly capped at `maxMs` (`reason: "cap"`).
 * - Survives mid-flight full-page navigations that destroy the JS context by waiting for
 *   `"load"` within the remaining budget and continuing the settle pass.
 */
export async function waitForStability(
  page: Page,
  opts: {
    maxMs: number;
    quietMs?: number;
    detectMs?: number;
    urlBefore?: string;
    forceCheck?: boolean;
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
  const quietMs = Math.max(50, Math.min(opts.quietMs ?? SETTLE_QUIET_MS, maxMs));
  const detectMs = Math.max(50, Math.min(opts.detectMs ?? SETTLE_DETECT_MS, maxMs));
  let urlChanged = opts.urlBefore !== undefined && page.url() !== opts.urlBefore;
  let totalMutations = 0;
  let anyBusy = false;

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
    const remaining = maxMs - (Date.now() - startedAt);
    if (remaining <= 20) {
      return {
        waitedMs: Date.now() - startedAt,
        reason: "cap",
        mutations: totalMutations,
        busySeen: anyBusy,
        urlChanged,
      };
    }

    const forceThisPass = Boolean(opts.forceCheck || urlChanged || pass > 0);
    const abortPromise = opts.signal
      ? new Promise<"aborted">((resolve) => {
          if (opts.signal?.aborted) return resolve("aborted");
          opts.signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
        })
      : undefined;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const capFallback = new Promise<"cap-fallback">((resolve) => {
      timer = setTimeout(() => resolve("cap-fallback"), remaining + 250);
    });

    try {
      const evalPromise = page.evaluate(
        ({ budgetMs, qMs, dMs, force }) =>
          new Promise<ProbeOut>((resolve) => {
            // Browser globals (project tsconfig targets Node without lib.dom)
            const g = globalThis as unknown as {
              location: { href: string };
              document: {
                documentElement: unknown;
                body: unknown;
                querySelectorAll: (sel: string) => Iterable<{
                  getBoundingClientRect: () => { width: number; height: number };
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
            let mutations = 0;
            let lastActivity = t0;
            let busySeen = false;
            let done = false;

            const BUSY_SELECTOR =
              '[aria-busy="true"], [role="progressbar"], [data-loading="true"], .spinner, .loading-spinner';

            const hasVisibleBusy = () => {
              const nodes = g.document.querySelectorAll(BUSY_SELECTOR);
              for (const el of nodes) {
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) continue;
                const cs = g.getComputedStyle(el);
                if (cs.display === "none" || cs.visibility === "hidden") continue;
                if (Number.parseFloat(cs.opacity || "1") <= 0.05) continue;
                return true;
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
              resolve({
                reason,
                mutations,
                busySeen,
                hrefChanged: g.location.href !== startHref,
              });
            };

            const hardCap = setTimeout(() => finish("cap"), budgetMs);

            const poll = setInterval(() => {
              const now = performance.now();
              const hrefChanged = g.location.href !== startHref;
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
            }, 35);
          }),
        {
          budgetMs: remaining,
          qMs: Math.min(quietMs, remaining),
          dMs: Math.min(detectMs, remaining),
          force: forceThisPass,
        },
      );

      const racers: Promise<ProbeOut | "cap-fallback" | "aborted">[] = [evalPromise, capFallback];
      if (abortPromise) racers.push(abortPromise);
      const outcome = await Promise.race(racers);
      if (timer) clearTimeout(timer);

      if (outcome === "aborted") {
        return {
          waitedMs: Date.now() - startedAt,
          reason: "aborted",
          mutations: totalMutations,
          busySeen: anyBusy,
          urlChanged,
        };
      }
      if (outcome === "cap-fallback") {
        return {
          waitedMs: Date.now() - startedAt,
          reason: "cap",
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
      return {
        waitedMs: Date.now() - startedAt,
        reason: outcome.reason,
        mutations: totalMutations,
        busySeen: anyBusy,
        urlChanged,
      };
    } catch (err) {
      if (timer) clearTimeout(timer);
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
        // Full-page navigation destroyed the context mid-probe: wait briefly for load within budget and re-check.
        urlChanged = true;
        const left = maxMs - (Date.now() - startedAt);
        if (left > 50) {
          await page.waitForLoadState("load", { timeout: left }).catch(() => {});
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
      // Page closed or detached unexpectedly: stop waiting without masking caller errors.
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
}
