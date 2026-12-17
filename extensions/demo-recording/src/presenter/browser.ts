/**
 * Managed Playwright Presenter Browser Controller (Item 36 PR 3, R4-7).
 *
 * Bridges a live `PresenterSession` with a managed Chromium window (headed by default
 * for live presenting; headless option for automated tests) reusing the app's saved
 * `/demo login` storage state:
 * - Follow mode: attaches read-only `PresenterFollowObserver` (URL/SPA + ARIA milestones).
 * - Drive mode: executes the active cue's storyboard steps via `driveCueSteps()` and
 *   pauses cleanly on the settled screen for live narration.
 * - Independent Overlays toggle: clears all injected DOM when `overlays === false`, or
 *   paints non-destructive closed Shadow DOM highlight rings when `overlays === true`,
 *   while ALWAYS recording exact resolved target bounding boxes into `timeline.json`.
 */

import type { BrowserContext, Page } from "playwright";
import { hasState, statePath } from "../auth/session.ts";
import { type BoundedBrowser, launchBounded } from "../browser/bounded.ts";
import { readStoryboard } from "../storyboard/store.ts";
import type { Storyboard } from "../storyboard/types.ts";
import { type DriveCueResult, driveCueSteps } from "./driver.ts";
import { PresenterFollowObserver } from "./observer.ts";
import { clearPresenterOverlay, syncPresenterOverlay } from "./overlay.ts";
import type { PresenterManager, PresenterSession } from "./session.ts";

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
}

export class PresenterBrowserManager {
  private bounded: BoundedBrowser | undefined;
  private context: BrowserContext | undefined;
  private page: Page | undefined;
  private observer: PresenterFollowObserver | undefined;
  private boundSession: PresenterSession | undefined;
  private boundStoryboard: Storyboard | undefined;
  private appBaseUrl = "";
  private accentColor: string | undefined;
  private settleMaxMs = 2000;
  private driving = false;
  private closing = false;

  isOpen(): boolean {
    return Boolean(this.page && !this.page.isClosed() && this.bounded);
  }

  isDriving(): boolean {
    return this.driving;
  }

  /** Test/diagnostic access to the active page (read-only assertions in E2E tests). */
  currentPage(): Page | undefined {
    return this.page && !this.page.isClosed() ? this.page : undefined;
  }

  async launch(opts: LaunchPresenterBrowserOptions): Promise<{ url: string }> {
    await this.close();
    const stored = readStoryboard(opts.session.projectDir, opts.session.deck.storyboardVersion);
    if (!stored) {
      throw new Error(`storyboard v${opts.session.deck.storyboardVersion} could not be read`);
    }

    const baseUrl = new URL(opts.appBaseUrl).toString();
    const startUrl = new URL(opts.session.deck.startUrl || "/", baseUrl).toString();
    if (new URL(startUrl).origin !== new URL(baseUrl).origin) {
      throw new Error(`presenter start URL "${startUrl}" is outside app origin "${baseUrl}"`);
    }

    const bounded = await launchBounded({ headless: opts.headless === true });
    let context: BrowserContext | undefined;
    try {
      const storageState = hasState(opts.root, opts.appSlug)
        ? statePath(opts.root, opts.appSlug)
        : undefined;
      context = await bounded.browser.newContext({
        viewport: { width: 1280, height: 800 },
        ...(storageState ? { storageState } : {}),
      });

      const observer = new PresenterFollowObserver(
        () => {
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
          const s = opts.manager.active();
          if (!s || s !== opts.session) return;
          try {
            opts.manager.navigate("goto_cue", {
              source: "observer",
              globalCueIndex: targetIdx,
              undoReason: reason,
            });
            void this.syncOverlay();
          } catch {
            // session stopped concurrently
          }
        },
        { cooldownMs: opts.cooldownMs ?? 1500, pollMs: opts.pollMs ?? 350 },
      );

      await observer.installOnContext(context);
      const page = await context.newPage();
      await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });

      this.bounded = bounded;
      this.context = context;
      this.page = page;
      this.observer = observer;
      this.boundSession = opts.session;
      this.boundStoryboard = stored.storyboard;
      this.appBaseUrl = baseUrl;
      this.accentColor = opts.accentColor;
      this.settleMaxMs = opts.settleMaxMs ?? 2000;
      this.closing = false;

      const handleUnexpectedClose = () => {
        if (this.closing || this.page !== page) return;
        this.observer?.detach();
        this.observer = undefined;
        this.page = undefined;
        this.context = undefined;
        this.bounded = undefined;
        this.boundSession = undefined;
        this.boundStoryboard = undefined;
        opts.onClosed?.();
      };
      page.once("close", handleUnexpectedClose);
      bounded.browser.once("disconnected", handleUnexpectedClose);

      observer.attach(page);
      opts.session.setBrowserStatus(true, "following");
      await this.syncOverlay();
      return { url: page.url() };
    } catch (err) {
      await context?.close().catch(() => {});
      await bounded.close().catch(() => {});
      throw err;
    }
  }

  /** Notify observer that a manual/assisted cue step happened and sync/clear live DOM overlays. */
  async onManualStep(): Promise<void> {
    this.observer?.noteStep();
    await this.syncOverlay();
  }

  /** Sync (paint if overlays=ON, strictly clear if overlays=OFF) and record target geometry if visible. */
  async syncOverlay(): Promise<void> {
    const page = this.page;
    const session = this.boundSession;
    if (!page || page.isClosed() || !session) return;
    const snap = session.snapshot();
    if (!snap.overlays) {
      await clearPresenterOverlay(page);
      return;
    }
    const box = await syncPresenterOverlay(page, snap.currentCue, {
      overlaysEnabled: true,
      accent: this.accentColor,
    });
    if (box) {
      try {
        session.recordTargetBox(box, "system");
      } catch {
        // session stopped
      }
    }
  }

  /** Execute the current cue's storyboard steps in Drive/Assist mode and pause cleanly on the result. */
  async driveCurrentCue(): Promise<DriveCueResult> {
    const page = this.page;
    const session = this.boundSession;
    const sb = this.boundStoryboard;
    if (!page || page.isClosed() || !session || !sb) {
      throw new Error("launch the presenter browser before driving cues");
    }
    if (this.driving) {
      throw new Error("a cue drive step is already running");
    }
    const snap = session.snapshot();
    const rawScene = sb.scenes[snap.sceneIdx];
    if (!rawScene) {
      throw new Error(`scene "${snap.currentScene.id}" not found in storyboard`);
    }

    this.driving = true;
    this.observer?.noteStep();
    session.setBrowserStatus(true, `driving ${snap.currentCue.id}…`);
    try {
      const res = await driveCueSteps(page, rawScene, snap.currentCue, {
        appBaseUrl: this.appBaseUrl,
        settleMaxMs: this.settleMaxMs,
      });
      this.observer?.noteStep();
      if (res.lastBox) {
        try {
          session.recordTargetBox(res.lastBox, "driver");
        } catch {
          // ignore if stopped
        }
      }
      // Re-apply overlay ONLY if overlays === true; otherwise strictly guarantee zero DOM traces!
      const fresh = session.snapshot();
      await syncPresenterOverlay(page, fresh.currentCue, {
        overlaysEnabled: fresh.overlays,
        accent: this.accentColor,
      });
      session.setBrowserStatus(
        true,
        res.status === "blocked"
          ? "paused (safety blocked)"
          : res.status === "error"
            ? "step error"
            : "ready",
      );
      return res;
    } finally {
      this.driving = false;
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    this.observer?.detach();
    this.observer = undefined;
    const ctx = this.context;
    const bnd = this.bounded;
    this.page = undefined;
    this.context = undefined;
    this.bounded = undefined;
    this.boundSession = undefined;
    this.boundStoryboard = undefined;
    this.driving = false;
    await ctx?.close().catch(() => {});
    await bnd?.close().catch(() => {});
    this.closing = false;
  }
}
