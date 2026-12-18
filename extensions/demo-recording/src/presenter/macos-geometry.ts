/**
 * Pure macOS window/viewport coordinate & crop geometry helpers (Item 36b PR 2).
 *
 * Zero platform or I/O dependencies so unit tests run identically on Linux CI and macOS.
 *
 * Coordinate spaces on macOS:
 * - **CSS viewport px**: origin top-left of web content (`getBoundingClientRect()`).
 * - **Quartz / CG screen points**: origin top-left of the primary display (`window.screenX/Y`).
 * - **AppKit `NSWindow` points**: origin bottom-left of the primary display
 *   (`appKitY = primaryScreenHeight - (quartzY + height)`).
 * - **SCStream `sourceRect`**: window-local top-down points relative to Chromium's `SCWindow`.
 */

import type { Box } from "../recorder/events.ts";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WindowMetrics {
  /** Top-left of browser OS window in Quartz screen points (`window.screenX`). */
  screenX: number;
  /** Top-left of browser OS window in Quartz screen points (`window.screenY`). */
  screenY: number;
  /** Outer OS window width in points (`window.outerWidth`). */
  outerWidth: number;
  /** Outer OS window height in points (`window.outerHeight`). */
  outerHeight: number;
  /** Web viewport width in CSS px (`window.innerWidth`). */
  innerWidth: number;
  /** Web viewport height in CSS px (`window.innerHeight`). */
  innerHeight: number;
  /** Display scale factor (`window.devicePixelRatio`, typically 1 or 2). */
  dpr: number;
}

/** Round to the nearest even positive integer (required by H.264 `AVAssetWriter` / `yuv420p`). */
export function toEvenPx(n: number, min = 2): number {
  const rounded = Math.max(min, Math.round(n));
  return rounded % 2 === 0 ? rounded : rounded + 1;
}

/**
 * Compute Chromium's web-viewport crop rectangle inside its OS window (`SCStreamConfiguration.sourceRect`)
 * in window-local top-down points, excluding the macOS titlebar, tab strip, and URL/toolbar chrome.
 */
export function computeViewportSourceRect(win: WindowMetrics): Rect {
  const innerW = Math.max(1, Math.round(win.innerWidth));
  const innerH = Math.max(1, Math.round(win.innerHeight));
  const outerW = Math.max(innerW, Math.round(win.outerWidth));
  const outerH = Math.max(innerH, Math.round(win.outerHeight));
  // macOS Chromium chrome sits above the viewport; any horizontal frame inset is symmetric.
  const x = Math.max(0, Math.round((outerW - innerW) / 2));
  const y = Math.max(0, outerH - innerH);
  return { x, y, w: innerW, h: innerH };
}

/**
 * Compute even H.264 capture pixel dimensions for `SCStreamConfiguration` from the viewport crop
 * and display DPR, optionally bounded by `maxWidth` / `maxHeight` while preserving aspect ratio.
 */
export function computeSckOutputSize(
  crop: Rect,
  dpr: number,
  bounds: { maxWidth?: number; maxHeight?: number } = {},
): { width: number; height: number } {
  const scale = Number.isFinite(dpr) && dpr > 0 ? Math.min(2, dpr) : 1;
  let w = crop.w * scale;
  let h = crop.h * scale;
  if (bounds.maxWidth && w > bounds.maxWidth) {
    const k = bounds.maxWidth / w;
    w *= k;
    h *= k;
  }
  if (bounds.maxHeight && h > bounds.maxHeight) {
    const k = bounds.maxHeight / h;
    w *= k;
    h *= k;
  }
  return { width: toEvenPx(w), height: toEvenPx(h) };
}

/**
 * Convert a page-local CSS bounding box (`getBoundingClientRect()`) into Quartz top-down
 * screen points for the floating HUD overlay, clamped cleanly inside the visible viewport.
 * Returns `undefined` if the box is completely outside the viewport.
 */
export function cssBoxToQuartzRect(box: Box, win: WindowMetrics): Rect | undefined {
  const innerW = Math.max(1, Math.round(win.innerWidth));
  const innerH = Math.max(1, Math.round(win.innerHeight));
  const left = Math.max(0, Math.min(innerW, box.x));
  const top = Math.max(0, Math.min(innerH, box.y));
  const right = Math.max(0, Math.min(innerW, box.x + box.w));
  const bottom = Math.max(0, Math.min(innerH, box.y + box.h));
  const w = Math.round(right - left);
  const h = Math.round(bottom - top);
  if (w < 2 || h < 2) return undefined;

  const crop = computeViewportSourceRect(win);
  return {
    x: Math.round(win.screenX + crop.x + left),
    y: Math.round(win.screenY + crop.y + top),
    w,
    h,
  };
}

/** Convert a top-down Quartz screen rect into AppKit bottom-left screen coordinates. */
export function quartzRectToAppKitRect(rect: Rect, primaryScreenHeight: number): Rect {
  return {
    x: Math.round(rect.x),
    y: Math.round(primaryScreenHeight - (rect.y + rect.h)),
    w: Math.round(rect.w),
    h: Math.round(rect.h),
  };
}
