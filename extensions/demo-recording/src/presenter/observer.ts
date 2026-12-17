/**
 * Read-Only Follow Mode Auto-Proceed Observer (Item 36 PR 3, R4-7).
 *
 * Watches a managed Playwright presenter browser WITHOUT ever clicking, typing, or mutating
 * the page:
 * 1. URL / SPA route matching (`framenavigated` + read-only `history.pushState`/`replaceState`/
 *    `popstate`/`hashchange` listener) — matches forward cues/scenes by normalized URL/path/hash.
 * 2. Edge-triggered ARIA milestone matching for single-URL SPAs (like `cf-diary` where URL stays `/`):
 *    checks only the IMMEDIATE next cue's target (`globalCueIdx + 1`) and advances ONLY on a
 *    false -> true visibility transition (so already-visible elements never trigger runaway jumps!).
 * 3. Conservative anti-jitter guardrails: forward-only, configurable cooldown (default 1500 ms),
 *    strictly disabled when paused, in Drive mode, or when `autoProceed === false`.
 */

import type { BrowserContext, Frame, Page } from "playwright";
import { locate } from "../recorder/targets.ts";
import type { PresenterCue, PresenterScene } from "./model.ts";
import type { PresenterMode } from "./session.ts";

export interface FlatCueRef {
  scene: PresenterScene;
  cue: PresenterCue;
}

export interface NormalizedUrlKey {
  origin: string;
  pathname: string;
  hash: string;
}

export function normalizeUrlForMatch(
  rawUrl: string | undefined,
  baseUrl: string,
): NormalizedUrlKey | undefined {
  if (!rawUrl || !rawUrl.trim()) return undefined;
  try {
    const u = new URL(rawUrl.trim(), baseUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    const pathname = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname;
    const hash = u.hash.replace(/\/+$/, "");
    return { origin: u.origin, pathname, hash };
  } catch {
    return undefined;
  }
}

export function urlsMatch(a: NormalizedUrlKey, b: NormalizedUrlKey): boolean {
  return a.origin === b.origin && a.pathname === b.pathname && a.hash === b.hash;
}

/**
 * Find the earliest STRICTLY FORWARD cue (`idx > currentIdx`) whose `expectedUrl` matches
 * `currentUrl` (and differs from the current cue's own URL so staying on the same route never loops!).
 */
export function findForwardUrlMatch(
  flatCues: readonly FlatCueRef[],
  currentIdx: number,
  currentUrl: string,
  baseUrl: string,
): { targetIdx: number; reason: string } | undefined {
  const curNorm = normalizeUrlForMatch(currentUrl, baseUrl);
  if (!curNorm) return undefined;
  const curCue = flatCues[currentIdx]?.cue;
  const curCueUrl = normalizeUrlForMatch(curCue?.expectedUrl, baseUrl);
  if (curCueUrl && urlsMatch(curNorm, curCueUrl)) {
    return undefined;
  }
  for (let i = currentIdx + 1; i < flatCues.length; i++) {
    const cue = flatCues[i]?.cue;
    if (!cue?.expectedUrl) continue;
    const targetNorm = normalizeUrlForMatch(cue.expectedUrl, baseUrl);
    if (targetNorm && urlsMatch(curNorm, targetNorm)) {
      return {
        targetIdx: i,
        reason: `navigated to ${curNorm.pathname}${curNorm.hash}`,
      };
    }
  }
  return undefined;
}

export function shouldAutoAdvance(opts: {
  now: number;
  lastAdvanceAt: number;
  cooldownMs: number;
  paused: boolean;
  autoProceed: boolean;
  mode: PresenterMode;
}): boolean {
  if (opts.mode !== "follow") return false;
  if (opts.paused || !opts.autoProceed) return false;
  return opts.now - opts.lastAdvanceAt >= opts.cooldownMs;
}

export interface ObserverStateView {
  flatCues: readonly FlatCueRef[];
  globalCueIdx: number;
  baseUrl: string;
  mode: PresenterMode;
  paused: boolean;
  autoProceed: boolean;
}

export const SPA_ROUTE_HOOK_SCRIPT = `(() => {
  if (window.__demoRecRouteHookInstalled) return;
  window.__demoRecRouteHookInstalled = true;
  const bump = () => { window.__demoRecLastRoute = location.href; };
  const wrap = (fn) => function (...args) {
    const r = fn.apply(this, args);
    bump();
    return r;
  };
  try {
    history.pushState = wrap(history.pushState);
    history.replaceState = wrap(history.replaceState);
  } catch {}
  window.addEventListener("popstate", bump);
  window.addEventListener("hashchange", bump);
  bump();
})();`;

export class PresenterFollowObserver {
  private readonly getState: () => ObserverStateView | undefined;
  private readonly onAdvance: (targetIdx: number, reason: string) => void;
  private readonly cooldownMs: number;
  private readonly pollMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastAdvanceAt = 0;
  private lastObservedUrl = "";
  private prevNextCueId: string | undefined;
  private prevNextTargetVisible: boolean | undefined;
  private ticking = false;
  private detached = false;
  private navListener: ((frame: Frame) => void) | undefined;
  private page: Page | undefined;

  constructor(
    getState: () => ObserverStateView | undefined,
    onAdvance: (targetIdx: number, reason: string) => void,
    opts: { cooldownMs?: number; pollMs?: number } = {},
  ) {
    this.getState = getState;
    this.onAdvance = onAdvance;
    this.cooldownMs = opts.cooldownMs ?? 1500;
    this.pollMs = opts.pollMs ?? 350;
  }

  /** Record a manual or assisted step so the observer respects cooldown before auto-advancing again. */
  noteStep(now = Date.now()): void {
    this.lastAdvanceAt = now;
    this.prevNextCueId = undefined;
    this.prevNextTargetVisible = undefined;
  }

  async installOnContext(context: BrowserContext): Promise<void> {
    await context.addInitScript(SPA_ROUTE_HOOK_SCRIPT);
  }

  attach(page: Page): void {
    this.detach();
    this.detached = false;
    this.page = page;
    this.lastObservedUrl = page.url();
    this.prevNextCueId = undefined;
    this.prevNextTargetVisible = undefined;

    this.navListener = (frame: Frame) => {
      if (this.detached || frame !== page.mainFrame()) return;
      void this.checkUrl(frame.url());
    };
    page.on("framenavigated", this.navListener);

    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollMs);
  }

  detach(): void {
    this.detached = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.page && this.navListener) {
      this.page.off("framenavigated", this.navListener);
    }
    this.navListener = undefined;
    this.page = undefined;
  }

  private async checkUrl(url: string): Promise<boolean> {
    const st = this.getState();
    if (!st) return false;
    const now = Date.now();
    if (
      !shouldAutoAdvance({
        now,
        lastAdvanceAt: this.lastAdvanceAt,
        cooldownMs: this.cooldownMs,
        paused: st.paused,
        autoProceed: st.autoProceed,
        mode: st.mode,
      })
    ) {
      return false;
    }
    const hit = findForwardUrlMatch(st.flatCues, st.globalCueIdx, url, st.baseUrl);
    if (!hit) return false;
    this.lastAdvanceAt = now;
    this.prevNextCueId = undefined;
    this.prevNextTargetVisible = undefined;
    this.onAdvance(hit.targetIdx, hit.reason);
    return true;
  }

  private async tick(): Promise<void> {
    if (this.detached || this.ticking || !this.page || this.page.isClosed()) return;
    this.ticking = true;
    try {
      const st = this.getState();
      if (!st) return;

      // 1. Check live URL (catches SPA pushState/hashchange transitions immediately)
      const liveUrl = this.page.url();
      if (liveUrl && liveUrl !== this.lastObservedUrl) {
        this.lastObservedUrl = liveUrl;
        if (await this.checkUrl(liveUrl)) return;
      }

      // 2. Edge-triggered ARIA milestone for single-URL SPAs (only when immediate next cue has NO URL change!)
      const nextIdx = st.globalCueIdx + 1;
      const nextCue = st.flatCues[nextIdx]?.cue;
      if (!nextCue || nextCue.expectedUrl || !nextCue.target) {
        this.prevNextCueId = undefined;
        this.prevNextTargetVisible = undefined;
        return;
      }
      const visible = await locate(this.page, nextCue.target)
        .isVisible({ timeout: 150 })
        .catch(() => false);
      if (this.prevNextCueId !== nextCue.id) {
        // Baseline capture — never advance on an element that was ALREADY visible!
        this.prevNextCueId = nextCue.id;
        this.prevNextTargetVisible = visible;
        return;
      }
      const transitionedVisible = this.prevNextTargetVisible === false && visible === true;
      this.prevNextTargetVisible = visible;
      if (!transitionedVisible) return;

      const now = Date.now();
      if (
        !shouldAutoAdvance({
          now,
          lastAdvanceAt: this.lastAdvanceAt,
          cooldownMs: this.cooldownMs,
          paused: st.paused,
          autoProceed: st.autoProceed,
          mode: st.mode,
        })
      ) {
        return;
      }
      this.lastAdvanceAt = now;
      this.prevNextCueId = undefined;
      this.prevNextTargetVisible = undefined;
      const label = nextCue.expectedText
        ? `"${nextCue.expectedText}" appeared`
        : "milestone appeared";
      this.onAdvance(nextIdx, label);
    } finally {
      this.ticking = false;
    }
  }
}
