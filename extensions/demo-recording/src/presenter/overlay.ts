/**
 * Toggleable Live DOM Overlays for the Managed Presenter Browser (Item 36 PR 3, R4-7).
 *
 * Strictly independent from timeline logging:
 * - When `overlays === false` (default!), `clearPresenterOverlay(page)` guarantees ZERO
 *   injected DOM nodes in the target app so OBS / Screen Studio / QuickTime captures a
 *   100% clean browser window, while exact target bounding boxes & timestamps STILL go
 *   into `timeline.json`.
 * - When `overlays === true`, paints a non-destructive closed Shadow DOM highlight ring +
 *   optional callout pill (`pointer-events: none`, zero `innerHTML`, zero app state mutation).
 */

import type { Page } from "playwright";
import type { Box } from "../recorder/events.ts";
import { locate } from "../recorder/targets.ts";
import type { PresenterCue } from "./model.ts";

const HOST_ID = "__demo_rec_presenter_overlay__";

export async function clearPresenterOverlay(page: Page): Promise<void> {
  if (page.isClosed()) return;
  try {
    await page.evaluate(`(() => {
      const el = document.getElementById(${JSON.stringify(HOST_ID)});
      if (el) el.remove();
    })()`);
  } catch {
    // ignore during navigation / teardown
  }
}

export async function paintPresenterOverlay(
  page: Page,
  opts: { box: Box; label?: string; accent?: string },
): Promise<void> {
  if (page.isClosed()) return;
  const accent =
    opts.accent && /^#[0-9a-fA-F]{3,8}$/.test(opts.accent.trim()) ? opts.accent.trim() : "#6366f1";
  const label = (opts.label ?? "").replace(/\s+/g, " ").trim().slice(0, 72);
  const payload = JSON.stringify({ id: HOST_ID, box: opts.box, text: label, color: accent });
  try {
    await page.evaluate(`(() => {
      const { id, box, text, color } = ${payload};
      const old = document.getElementById(id);
      if (old) old.remove();
      const host = document.createElement("div");
      host.id = id;
      host.dataset.box = box.x + "," + box.y + "," + box.w + "," + box.h;
      host.style.cssText =
        "position:fixed;inset:0;pointer-events:none;z-index:2147483647;margin:0;padding:0;";
      const shadow = host.attachShadow({ mode: "closed" });

      const style = document.createElement("style");
      style.textContent =
        ".ring{position:fixed;box-sizing:border-box;border:3px solid " + color +
        ";border-radius:10px;box-shadow:0 0 0 4px rgba(99,102,241,0.22),0 8px 24px rgba(0,0,0,0.28);pointer-events:none;transition:all 140ms ease;}" +
        ".pill{position:fixed;max-width:320px;padding:5px 10px;border-radius:999px;background:#111827;color:#f9fafb;border:1.5px solid " + color +
        ";font:600 12px/1.3 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;box-shadow:0 6px 18px rgba(0,0,0,0.35);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none;}";
      shadow.appendChild(style);

      const pad = 4;
      const ring = document.createElement("div");
      ring.className = "ring";
      ring.style.left = Math.max(0, box.x - pad) + "px";
      ring.style.top = Math.max(0, box.y - pad) + "px";
      ring.style.width = Math.max(12, box.w + pad * 2) + "px";
      ring.style.height = Math.max(12, box.h + pad * 2) + "px";
      shadow.appendChild(ring);

      if (text) {
        const pill = document.createElement("div");
        pill.className = "pill";
        pill.textContent = text;
        const above = box.y >= 40;
        pill.style.left = Math.max(8, Math.min(window.innerWidth - 220, box.x)) + "px";
        pill.style.top = (above ? Math.max(6, box.y - 34) : Math.min(window.innerHeight - 32, box.y + box.h + 10)) + "px";
        shadow.appendChild(pill);
      }

      const mount = document.documentElement || document.body;
      if (mount) mount.appendChild(host);
    })()`);
  } catch {
    // ignore transient navigation race
  }
}

/**
 * Pure read-only target geometry lookup (ZERO DOM mutation!) so callers can validate
 * generation counters before painting or clearing overlays.
 */
export async function resolvePresenterTargetBox(
  page: Page,
  cue: PresenterCue,
): Promise<Box | undefined> {
  if (page.isClosed() || !cue.target) return undefined;
  try {
    const loc = locate(page, cue.target);
    if (await loc.isVisible({ timeout: 300 }).catch(() => false)) {
      const bb = await loc.boundingBox({ timeout: 500 }).catch(() => null);
      if (bb && bb.width > 0 && bb.height > 0) {
        return {
          x: Math.round(bb.x),
          y: Math.round(bb.y),
          w: Math.round(bb.width),
          h: Math.round(bb.height),
        };
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Resolve the active cue's target box without mutating page state, and either paint the
 * overlay (when `overlaysEnabled` is true) or clear it (when false).
 */
export async function syncPresenterOverlay(
  page: Page,
  cue: PresenterCue,
  opts: { overlaysEnabled: boolean; accent?: string },
): Promise<Box | undefined> {
  if (page.isClosed()) return undefined;
  const box = await resolvePresenterTargetBox(page, cue);
  if (!opts.overlaysEnabled || !box) {
    await clearPresenterOverlay(page);
  } else {
    const label = cue.emphasis || (cue.mark ? `@${cue.mark}` : cue.title);
    await paintPresenterOverlay(page, { box, label, accent: opts.accent });
  }
  return box;
}
