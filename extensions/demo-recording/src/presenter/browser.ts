/**
 * Managed Playwright Presenter Browser Controller (Item 36 PR 3, R4-7).
 *
 * Lifecycle & correctness invariants:
 * - Single idempotent teardown (`teardownHandles`) races `context.close()` against a 2 s cap
 *   and ALWAYS invokes `bounded.close()` — both on explicit close AND unexpected page close
 *   (zero orphaned Chromium processes even if a 2nd tab was opened!).
 * - Generation counters (`browserGen`, `overlayGen`) prevent stale async overlay resolutions
 *   or interrupted drives from painting after OFF or mutating a replacement session/browser.
 * - `syncOverlay()` ALWAYS resolves & records visible target geometry (verified against exact
 *   `expectedCueId`) whether `overlays` is ON or OFF, while guaranteeing zero injected DOM
 *   when `overlays === false`!
 * - Loads per-app `policy.json` (`loadPolicy`) for uniform Drive & start-URL safety.
 */

import type { BrowserContext, Page } from "playwright";
import { hasState, statePath } from "../auth/session.ts";
import { type BoundedBrowser, launchBounded } from "../browser/bounded.ts";
import { MARKER_FLAG, processesOf } from "../browser/processes.ts";
import { type Policy, loadPolicy } from "../browser/safety.ts";
import type { Box } from "../recorder/events.ts";
import { readStoryboard } from "../storyboard/store.ts";
import type { Storyboard } from "../storyboard/types.ts";
import { appDir } from "../workdir/layout.ts";
import { type DriveCueResult, driveCueSteps, evaluatePresenterNavSafety } from "./driver.ts";
import type { WindowMetrics } from "./macos-geometry.ts";
import type { PresenterCue } from "./model.ts";
import { PresenterFollowObserver } from "./observer.ts";
import {
  clearPresenterOverlay,
  paintPresenterOverlay,
  resolvePresenterTargetBox,
} from "./overlay.ts";
import type { PresenterManager, PresenterSession, PresenterStateSnapshot } from "./session.ts";

export interface LaunchPresenterBrowserOptions {
  root: string;
  appSlug: string;
  appBaseUrl: string;
  session: PresenterSession;
  manager: PresenterManager;
  accentColor?: string;
  headless?: boolean;
  settleMaxMs?: number;
  cooldownMs?: number;
  pollMs?: number;
  onClosed?: () => void;
  /** Return true while DOM overlays MUST be suppressed (starting, recording, or stopping). */
  suppressDomOverlay?: () => boolean;
  /** Return true ONLY while a live recording is actively capturing and eligible to show the floating HUD. */
  isHudActive?: () => boolean;
  /**
   * Optional floating HUD callback (macOS capture-excluded NSWindow): invoked when
   * `isHudActive()` is true so the presenter still sees live overlays while
   * the captured page DOM stays 100% clean. Passing `null` hides the HUD.
   */
  onHudOverlay?: (opts: { box: Box; label: string; accent?: string } | null) => void;
  /** Invoked whenever a target box is resolved for the active cue (used by the manual recorder). */
  onTargetBox?: (sceneId: string, cue: PresenterCue, box: Box) => void;
  /** Invoked when Follow observer auto-advances to a new cue/scene (used by the manual recorder). */
  onObserverAdvance?: (snap: PresenterStateSnapshot) => void;
}

async function teardownHandles(
  ctx: BrowserContext | undefined,
  bnd: BoundedBrowser | undefined,
): Promise<void> {
  if (ctx) {
    await Promise.race([
      ctx.close().catch(() => {}),
      new Promise<void>((r) => setTimeout(r, 2000)),
    ]);
  }
  if (bnd) {
    await bnd.close().catch(() => {});
  }
}

export const DEFAULT_PRESENTER_VIEWPORT = { width: 1280, height: 800 } as const;

/**
 * Headed presenter windows MUST use `viewport: null` so resizing/maximizing/tiling the OS
 * browser window dynamically resizes the page viewport instead of locking it at 1280×800!
 * Headless runs (tests) have no OS window and keep a deterministic 1280×800 viewport.
 */
export function presenterContextViewport(
  headless: boolean,
): { width: number; height: number } | null {
  return headless ? { ...DEFAULT_PRESENTER_VIEWPORT } : null;
}

export function presenterLaunchArgs(headless: boolean): string[] {
  return headless
    ? []
    : [`--window-size=${DEFAULT_PRESENTER_VIEWPORT.width},${DEFAULT_PRESENTER_VIEWPORT.height}`];
}

export class PresenterBrowserManager {
  private bounded: BoundedBrowser | undefined;
  private context: BrowserContext | undefined;
  private page: Page | undefined;
  private observer: PresenterFollowObserver | undefined;
  private boundSession: PresenterSession | undefined;
  private boundStoryboard: Storyboard | undefined;
  private policy: Policy | undefined;
  private appBaseUrl = "";
  private accentColor: string | undefined;
  private settleMaxMs = 2500;
  private browserGen = 0;
  private overlayGen = 0;
  private drivingOpId = 0;
  private activeDriveOp = 0;
  private closing = false;
  private headed = false;
  private suppressDomOverlay: (() => boolean) | undefined;
  private isHudActive: (() => boolean) | undefined;
  private onHudOverlay:
    | ((opts: { box: Box; label: string; accent?: string } | null) => void)
    | undefined;
  private onTargetBox: ((sceneId: string, cue: PresenterCue, box: Box) => void) | undefined;
  private onObserverAdvance: ((snap: PresenterStateSnapshot) => void) | undefined;

  isOpen(): boolean {
    return Boolean(this.page && !this.page.isClosed() && this.bounded);
  }

  isHeaded(): boolean {
    return this.isOpen() && this.headed;
  }

  /** OS PID of the root Chromium browser process for this managed presenter window (used by ScreenCaptureKit). */
  chromiumPid(): number | undefined {
    const marker = this.bounded?.marker;
    if (!marker) return undefined;
    const rows = processesOf(marker);
    if (!rows.length) return undefined;
    const root = rows.find(
      (r) => r.command.includes(`${MARKER_FLAG}${marker}`) && !r.command.includes("--type="),
    );
    return (root ?? rows[0])?.pid;
  }

  /** Read outer OS window bounds and CSS viewport size for HUD / ScreenCaptureKit crop math (returns undefined when incomplete). */
  async readWindowMetrics(): Promise<WindowMetrics | undefined> {
    const page = this.page;
    if (!page || page.isClosed()) return undefined;
    try {
      const raw = (await page.evaluate(`(() => ({
        screenX: window.screenX,
        screenY: window.screenY,
        outerWidth: window.outerWidth,
        outerHeight: window.outerHeight,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        dpr: window.devicePixelRatio,
      }))()`)) as Partial<WindowMetrics> | undefined;
      if (!raw) return undefined;
      const nums = [
        raw.screenX,
        raw.screenY,
        raw.outerWidth,
        raw.outerHeight,
        raw.innerWidth,
        raw.innerHeight,
        raw.dpr,
      ];
      if (nums.some((n) => typeof n !== "number" || !Number.isFinite(n))) return undefined;
      if (
        (raw.outerWidth as number) <= 0 ||
        (raw.outerHeight as number) <= 0 ||
        (raw.innerWidth as number) <= 0 ||
        (raw.innerHeight as number) <= 0 ||
        (raw.dpr as number) <= 0
      ) {
        return undefined;
      }
      return raw as WindowMetrics;
    } catch {
      return undefined;
    }
  }

  isDriving(): boolean {
    return this.activeDriveOp !== 0;
  }

  currentPage(): Page | undefined {
    return this.page && !this.page.isClosed() ? this.page : undefined;
  }

  /** Exposed for E2E verification of browser process disconnection on unexpected page close. */
  currentBrowser(): import("playwright").Browser | undefined {
    return this.bounded?.browser;
  }

  async launch(opts: LaunchPresenterBrowserOptions): Promise<{ url: string }> {
    await this.close();
    const stored = readStoryboard(opts.session.projectDir, opts.session.deck.storyboardVersion);
    if (!stored) {
      throw new Error(`storyboard v${opts.session.deck.storyboardVersion} could not be read`);
    }

    const policy = loadPolicy(appDir(opts.root, opts.appSlug));
    const baseUrl = new URL(opts.appBaseUrl).toString();
    const navCheck = evaluatePresenterNavSafety(opts.session.deck.startUrl || "/", baseUrl, policy);
    if (!navCheck.ok) {
      throw new Error(`presenter start URL blocked: ${navCheck.reason}`);
    }
    const startUrl = navCheck.resolvedUrl;

    const headless = opts.headless === true;
    const bounded = await launchBounded({
      headless,
      args: presenterLaunchArgs(headless),
    });
    let context: BrowserContext | undefined;
    try {
      const storageState = hasState(opts.root, opts.appSlug)
        ? statePath(opts.root, opts.appSlug)
        : undefined;
      context = await bounded.browser.newContext({
        viewport: presenterContextViewport(headless),
        ...(storageState ? { storageState } : {}),
      });

      const page = await context.newPage();
      await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });

      const myGen = ++this.browserGen;
      this.overlayGen += 1;
      const observer = new PresenterFollowObserver(
        () => {
          if (this.browserGen !== myGen) return undefined;
          const s = opts.manager.active();
          if (!s || s !== opts.session) return undefined;
          const snap = s.snapshot();
          return {
            flatCues: s.flatCues,
            globalCueIdx: snap.globalCueIdx,
            baseUrl,
            mode: snap.mode,
            paused: snap.paused,
            autoProceed: snap.autoProceed,
          };
        },
        (targetIdx, reason) => {
          if (this.browserGen !== myGen) return;
          const s = opts.manager.active();
          if (!s || s !== opts.session) return;
          try {
            const nextSnap = opts.manager.navigate("goto_cue", {
              source: "observer",
              globalCueIndex: targetIdx,
              undoReason: reason,
            });
            this.onObserverAdvance?.(nextSnap);
            void this.syncOverlay();
          } catch {
            // session stopped concurrently
          }
        },
        {
          cooldownMs: opts.cooldownMs ?? 1500,
          pollMs: opts.pollMs ?? 350,
          onResize: () => {
            if (this.browserGen !== myGen) return;
            // Realign live overlay on viewport resize WITHOUT appending duplicate timeline events!
            void this.syncOverlay({ recordGeometry: false });
          },
        },
      );

      this.bounded = bounded;
      this.context = context;
      this.page = page;
      this.observer = observer;
      this.boundSession = opts.session;
      this.boundStoryboard = stored.storyboard;
      this.policy = policy;
      this.appBaseUrl = baseUrl;
      this.accentColor = opts.accentColor;
      this.settleMaxMs = opts.settleMaxMs ?? 2500;
      this.headed = !headless;
      this.suppressDomOverlay = opts.suppressDomOverlay;
      this.isHudActive = opts.isHudActive;
      this.onHudOverlay = opts.onHudOverlay;
      this.onTargetBox = opts.onTargetBox;
      this.onObserverAdvance = opts.onObserverAdvance;
      this.closing = false;

      let handledClose = false;
      const handleUnexpectedClose = () => {
        if (handledClose || this.closing || this.browserGen !== myGen) return;
        handledClose = true;
        const closedGen = ++this.browserGen;
        this.overlayGen += 1;
        this.activeDriveOp = 0;
        const obs = this.observer;
        const ctxRef = this.context;
        const bndRef = this.bounded;
        this.observer = undefined;
        this.page = undefined;
        this.context = undefined;
        this.bounded = undefined;
        this.boundSession = undefined;
        this.boundStoryboard = undefined;
        this.policy = undefined;
        this.headed = false;
        this.onHudOverlay?.(null);
        obs?.detach();
        // Guard `onClosed` with `closedGen` so a same-session relaunch during teardown is NEVER clobbered!
        void teardownHandles(ctxRef, bndRef).finally(() => {
          if (this.browserGen === closedGen) {
            opts.onClosed?.();
          }
        });
      };
      page.once("close", handleUnexpectedClose);
      bounded.browser.once("disconnected", handleUnexpectedClose);

      observer.attach(page);
      await observer.seedViewport(page);
      opts.session.setBrowserStatus(true, "following");
      await this.syncOverlay();
      return { url: page.url() };
    } catch (err) {
      await teardownHandles(context, bounded);
      throw err;
    }
  }

  /** Notify observer that a manual/assisted cue step happened and sync/clear live DOM overlays. */
  async onManualStep(): Promise<void> {
    this.observer?.noteStep();
    await this.syncOverlay();
  }

  /**
   * Invalidate any in-flight overlay resolution, remove any live DOM overlay host, and verify
   * zero overlay DOM nodes remain before capture starts (Item 36b).
   */
  async prepareCleanCapture(): Promise<void> {
    this.overlayGen += 1;
    const page = this.page;
    if (!page || page.isClosed()) return;
    await clearPresenterOverlay(page);
    const remaining = await page.evaluate(
      "Boolean(document.getElementById('__demo_rec_presenter_overlay__'))",
    );
    if (remaining) {
      throw new Error("failed to clear presenter DOM overlay before starting capture");
    }
  }

  /**
   * Resolve & record visible target geometry INDEPENDENTLY of overlay visibility, and
   * paint ONLY when `overlays === true` (strictly clear when `false`), protected by
   * `overlayGen` & `browserGen` so out-of-order async resolutions never paint stale overlays!
   * Pass `{ recordGeometry: false }` for viewport-resize repaints so timeline.json stays clean.
   */
  async syncOverlay(opts: { recordGeometry?: boolean } = {}): Promise<void> {
    const recordGeometry = opts.recordGeometry !== false;
    const myBrowserGen = this.browserGen;
    const myOverlayGen = ++this.overlayGen;
    const page = this.page;
    const session = this.boundSession;
    if (!page || page.isClosed() || !session) return;

    const snap = session.snapshot();
    const targetCue = snap.currentCue;
    const suppressed = this.suppressDomOverlay?.() === true;
    const hudEligible = this.isHudActive ? this.isHudActive() : suppressed;
    const wantDomOverlay = snap.overlays && !suppressed;
    const wantHudOverlay = snap.overlays && suppressed && hudEligible && Boolean(this.onHudOverlay);

    // Immediately clear any existing DOM overlay when OFF or suppressed during recording.
    // Separate timeline geometry logging (`recordGeometry`) from floating HUD refresh (`wantHudOverlay`)
    // so scroll/resize/window-move refreshes still move or hide the floating HUD!
    if (!wantDomOverlay) {
      await clearPresenterOverlay(page);
      if (
        this.browserGen !== myBrowserGen ||
        this.overlayGen !== myOverlayGen ||
        this.page !== page ||
        this.boundSession !== session ||
        page.isClosed()
      ) {
        return;
      }
      if (!wantHudOverlay) {
        this.onHudOverlay?.(null);
        if (!recordGeometry) return;
      }
    }

    // Pure read-only geometry lookup (ZERO DOM mutation!), then strictly validate generation before ANY write!
    const box = await resolvePresenterTargetBox(page, targetCue);
    if (
      this.browserGen !== myBrowserGen ||
      this.overlayGen !== myOverlayGen ||
      this.page !== page ||
      this.boundSession !== session ||
      page.isClosed()
    ) {
      return;
    }
    const fresh = session.snapshot();
    if (fresh.currentCue.id !== targetCue.id) return;

    if (recordGeometry && box) {
      try {
        session.recordTargetBox(box, "system", targetCue.id);
      } catch {
        // session stopped
      }
      this.onTargetBox?.(fresh.currentScene.id, targetCue, box);
    }
    // Paint directly using the already-resolved box:
    // - While recording (`isSuppressed === true`), NEVER inject DOM overlays; route to floating macOS HUD
    //   ONLY when recording is actively capturing (`isHudActive`) and after revalidating generations!
    // - Outside recording, hide floating HUD and paint/clear DOM normally.
    const isSuppressed = this.suppressDomOverlay?.() === true;
    const label = targetCue.emphasis || (targetCue.mark ? `@${targetCue.mark}` : targetCue.title);
    if (isSuppressed) {
      await clearPresenterOverlay(page);
      // Revalidate generations AND active recording state AFTER the async DOM clear!
      if (
        this.browserGen !== myBrowserGen ||
        this.overlayGen !== myOverlayGen ||
        this.page !== page ||
        this.boundSession !== session ||
        page.isClosed()
      ) {
        return;
      }
      const afterClear = session.snapshot();
      const stillHudEligible = this.isHudActive
        ? this.isHudActive()
        : this.suppressDomOverlay?.() === true;
      if (
        afterClear.currentCue.id === targetCue.id &&
        afterClear.overlays &&
        stillHudEligible &&
        box
      ) {
        this.onHudOverlay?.({
          box,
          label,
          ...(this.accentColor ? { accent: this.accentColor } : {}),
        });
      } else {
        this.onHudOverlay?.(null);
      }
    } else {
      this.onHudOverlay?.(null);
      if (fresh.overlays && box) {
        await paintPresenterOverlay(page, { box, label, accent: this.accentColor });
      } else {
        await clearPresenterOverlay(page);
      }
    }
  }

  /** Execute the current cue's storyboard steps in Drive mode and pause cleanly on the settled screen. */
  async driveCurrentCue(): Promise<DriveCueResult> {
    const myBrowserGen = this.browserGen;
    const page = this.page;
    const session = this.boundSession;
    const sb = this.boundStoryboard;
    const policy = this.policy;
    if (!page || page.isClosed() || !session || !sb) {
      throw new Error("launch the presenter browser before driving cues");
    }
    const snap = session.snapshot();
    if (snap.mode !== "drive") {
      throw new Error("switch to Drive mode to run cue steps automatically");
    }
    if (this.activeDriveOp !== 0) {
      throw new Error("a cue drive step is already running");
    }
    const rawScene = sb.scenes[snap.sceneIdx];
    if (!rawScene) {
      throw new Error(`scene "${snap.currentScene.id}" not found in storyboard`);
    }

    const opId = ++this.drivingOpId;
    this.activeDriveOp = opId;
    const expectedCueId = snap.currentCue.id;
    this.overlayGen += 1;
    this.observer?.noteStep();
    session.setBrowserStatus(true, `driving ${expectedCueId}…`);

    try {
      const res = await driveCueSteps(page, rawScene, snap.currentCue, {
        appBaseUrl: this.appBaseUrl,
        settleMaxMs: this.settleMaxMs,
        policy,
      });
      // Re-verify browser & session identity after async drive!
      if (
        this.browserGen !== myBrowserGen ||
        this.boundSession !== session ||
        this.page !== page ||
        page.isClosed()
      ) {
        return res;
      }
      this.observer?.noteStep();
      if (res.lastBox) {
        try {
          session.recordTargetBox(res.lastBox, "driver", expectedCueId);
        } catch {
          // session stopped
        }
      }
      const statusText =
        res.status === "blocked"
          ? `paused (safety blocked: ${res.blockedReason ?? "unsafe action"})`
          : res.status === "error"
            ? `step error: ${res.error ?? "failed"}`
            : "ready";
      session.setBrowserStatus(true, statusText);
      await this.syncOverlay();
      return res;
    } finally {
      if (this.activeDriveOp === opId) {
        this.activeDriveOp = 0;
      }
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    this.browserGen += 1;
    this.overlayGen += 1;
    this.activeDriveOp = 0;
    const obs = this.observer;
    const ctx = this.context;
    const bnd = this.bounded;
    this.observer = undefined;
    this.page = undefined;
    this.context = undefined;
    this.bounded = undefined;
    this.boundSession = undefined;
    this.boundStoryboard = undefined;
    this.policy = undefined;
    this.headed = false;
    this.onHudOverlay?.(null);
    obs?.detach();
    await teardownHandles(ctx, bnd);
    this.closing = false;
  }
}
