/**
 * Strictly Read-Only Follow Mode Auto-Proceed Observer (Item 36 PR 3, R4-7).
 *
 * Zero DOM/history monkey-patching — uses Playwright-native `framenavigated` + `page.url()`
 * polling + edge-triggered ARIA milestone checks:
 * 1. URL / SPA route matching (origin + pathname + query + hash) — strictly forward-only.
 * 2. Edge-triggered ARIA milestone matching for single-URL SPAs (only when the immediate next
 *    cue has no `expectedUrl`), revalidating observer generation + cue identity after await so
 *    stale visibility checks can never corrupt baselines or double-advance.
 * 3. Conservative guardrails: 1.5 s cooldown, forward-only, disabled when paused / Drive / off.
 */

import type { Frame, Page } from "playwright";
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
  search: string;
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
    // Canonicalize query param order for deterministic matching while preserving all meaningful params
    const sp = new URLSearchParams(u.search);
    sp.sort();
    const qs = sp.toString();
    const search = qs ? `?${qs}` : "";
    const hash = u.hash.replace(/\/+$/, "");
    return { origin: u.origin, pathname, search, hash };
  } catch {
    return undefined;
  }
}

export function urlsMatch(a: NormalizedUrlKey, b: NormalizedUrlKey): boolean {
  return (
    a.origin === b.origin && a.pathname === b.pathname && a.search === b.search && a.hash === b.hash
  );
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
        reason: `navigated to ${curNorm.pathname}${curNorm.search}${curNorm.hash}`,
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

export class PresenterFollowObserver {
  private readonly getState: () => ObserverStateView | undefined;
  private readonly onAdvance: (targetIdx: number, reason: string) => void;
  private readonly cooldownMs: number;
  private readonly pollMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Bumped ONLY on attach()/detach() so the native `framenavigated` listener stays live across steps! */
  private attachGen = 0;
  /** Bumped on noteStep()/attach()/detach()/advance to invalidate stale async visibility polls. */
  private pollGen = 0;
  private lastAdvanceAt = 0;
  private lastObservedUrl = "";
  private lastViewportKey: string | undefined;
  private prevNextCueId: string | undefined;
  private prevNextTargetVisible: boolean | undefined;
  private readonly onResize: (() => void) | undefined;
  private ticking = false;
  private detached = false;
  private navListener: ((frame: Frame) => void) | undefined;
  private page: Page | undefined;

  constructor(
    getState: () => ObserverStateView | undefined,
    onAdvance: (targetIdx: number, reason: string) => void,
    opts: { cooldownMs?: number; pollMs?: number; onResize?: () => void } = {},
  ) {
    this.getState = getState;
    this.onAdvance = onAdvance;
    this.cooldownMs = opts.cooldownMs ?? 1500;
    this.pollMs = opts.pollMs ?? 350;
    this.onResize = opts.onResize;
  }

  /** Record a manual or assisted step; invalidates any in-flight visibility poll! */
  noteStep(now = Date.now()): void {
    this.pollGen += 1;
    this.lastAdvanceAt = now;
    this.prevNextCueId = undefined;
    this.prevNextTargetVisible = undefined;
  }

  attach(page: Page): void {
    this.detach();
    this.attachGen += 1;
    this.pollGen += 1;
    this.detached = false;
    this.page = page;
    this.lastObservedUrl = page.url();
    this.lastViewportKey = undefined;
    this.prevNextCueId = undefined;
    this.prevNextTargetVisible = undefined;

    const myAttachGen = this.attachGen;
    this.navListener = (frame: Frame) => {
      if (this.detached || this.attachGen !== myAttachGen || this.page !== page) return;
      if (frame !== page.mainFrame()) return;
      this.consumeUrl(frame.url(), myAttachGen);
    };
    page.on("framenavigated", this.navListener);

    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollMs);
  }

  detach(): void {
    this.attachGen += 1;
    this.pollGen += 1;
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

  /** Unified URL consumption shared by both `framenavigated` and `tick()`. */
  private consumeUrl(url: string, expectedAttachGen: number): boolean {
    if (this.detached || this.attachGen !== expectedAttachGen || !url) return false;
    if (url === this.lastObservedUrl) return false;
    this.lastObservedUrl = url;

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
    this.pollGen += 1;
    this.lastAdvanceAt = now;
    this.prevNextCueId = undefined;
    this.prevNextTargetVisible = undefined;
    this.onAdvance(hit.targetIdx, hit.reason);
    return true;
  }

  private async readViewportKey(page: Page): Promise<string | undefined> {
    return page
      .evaluate(() => {
        const w = globalThis as unknown as {
          innerWidth?: number;
          innerHeight?: number;
          screenX?: number;
          screenY?: number;
        };
        return `${w.innerWidth ?? 0}x${w.innerHeight ?? 0}@${w.screenX ?? 0},${w.screenY ?? 0}`;
      })
      .catch(() => undefined);
  }

  /** Capture the current viewport dimensions synchronously before the first overlay paint so early resizes are never missed. */
  async seedViewport(page: Page): Promise<void> {
    const k = await this.readViewportKey(page);
    if (k && this.page === page && !this.detached) {
      this.lastViewportKey = k;
    }
  }

  private async tick(): Promise<void> {
    if (this.detached || this.ticking || !this.page || this.page.isClosed()) return;
    this.ticking = true;
    const myAttachGen = this.attachGen;
    const myPollGen = this.pollGen;
    const page = this.page;
    try {
      const st = this.getState();
      if (!st) return;

      // 1. Check live URL (catches SPA pushState/replaceState/hashchange transitions cleanly)
      const liveUrl = page.url();
      if (this.consumeUrl(liveUrl, myAttachGen)) return;

      // 1b. Detect real window/viewport resize (works with `viewport: null` too!):
      //     reset ARIA milestone baseline (so responsive breakpoints never false-trigger!)
      //     and notify `onResize` so any active live overlay realigns cleanly.
      const vpBefore = await this.readViewportKey(page);
      if (
        this.detached ||
        this.attachGen !== myAttachGen ||
        this.pollGen !== myPollGen ||
        this.page !== page
      ) {
        return;
      }
      if (vpBefore) {
        if (this.lastViewportKey !== undefined && this.lastViewportKey !== vpBefore) {
          this.lastViewportKey = vpBefore;
          this.prevNextCueId = undefined;
          this.prevNextTargetVisible = undefined;
          this.onResize?.();
          return;
        }
        this.lastViewportKey = vpBefore;
      }

      // 2. Edge-triggered ARIA milestone for single-URL SPAs (only when immediate next cue has NO URL change!)
      const nextIdx = st.globalCueIdx + 1;
      const nextCue = st.flatCues[nextIdx]?.cue;
      if (!nextCue || nextCue.expectedUrl || !nextCue.target) {
        if (this.pollGen === myPollGen) {
          this.prevNextCueId = undefined;
          this.prevNextTargetVisible = undefined;
        }
        return;
      }
      const visible = await locate(page, nextCue.target)
        .isVisible({ timeout: 150 })
        .catch(() => false);

      // Re-validate generation, viewport size & live state AFTER await so mid-check resizes or steps never false-trigger!
      const vpAfter = await this.readViewportKey(page);
      if (
        this.detached ||
        this.attachGen !== myAttachGen ||
        this.pollGen !== myPollGen ||
        this.page !== page
      ) {
        return;
      }
      if (vpAfter && this.lastViewportKey !== undefined && vpAfter !== this.lastViewportKey) {
        this.lastViewportKey = vpAfter;
        this.prevNextCueId = undefined;
        this.prevNextTargetVisible = undefined;
        this.onResize?.();
        return;
      }
      const fresh = this.getState();
      if (!fresh || fresh.globalCueIdx !== st.globalCueIdx) return;

      if (this.prevNextCueId !== nextCue.id) {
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
          paused: fresh.paused,
          autoProceed: fresh.autoProceed,
          mode: fresh.mode,
        })
      ) {
        return;
      }
      this.pollGen += 1;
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
