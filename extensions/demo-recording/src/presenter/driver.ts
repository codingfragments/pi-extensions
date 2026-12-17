/**
 * Assisted Drive / Co-Pilot Step Executor (Item 36 PR 3, R4-7).
 *
 * Matches the recorder's full pre-dispatch safety & execution contract:
 * - Loads per-app `policy.json` (`Policy`) and evaluates `classify()` BEFORE every
 *   navigation (`goto` + destructive path check), physical click (including focus clicks
 *   for `type` and `improvise`), targetless `type` (against `document.activeElement`),
 *   and `press` (with form / searchForm / multiline / inputType context).
 * - Preserves `mutating` as allowed while stopping cleanly on `blocked`.
 * - Resolves relative `goto` URLs against the full `appBaseUrl` (preserving subpath mounts).
 * - Preserves targetless `clear: true` and uses `effectiveStepSettleMs()` + `waitForStability()`.
 */

import type { Page } from "playwright";
import { EMPTY_POLICY, type Policy, classify } from "../browser/safety.ts";
import type { Box } from "../recorder/events.ts";
import { effectiveStepSettleMs, trackMainFrameNav, waitForStability } from "../recorder/settle.ts";
import { describeTarget, locate, resolveBox } from "../recorder/targets.ts";
import type { Scene, Step, Target } from "../storyboard/types.ts";
import type { PresenterCue } from "./model.ts";
import { clearPresenterOverlay } from "./overlay.ts";

export interface DriveCueResult {
  status: "ok" | "blocked" | "error";
  stepsExecuted: number;
  blockedReason?: string;
  error?: string;
  lastBox?: Box;
}

export interface ElementSafetyMeta {
  name: string;
  role?: string;
  inputType?: string;
  inForm?: boolean;
  searchForm?: boolean;
  multiline?: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const INSPECT_EL_BODY = `
  const parts = [];
  const aria = el.getAttribute && el.getAttribute("aria-label");
  if (aria) parts.push(aria);
  const title = el.getAttribute && el.getAttribute("title");
  if (title) parts.push(title);
  const lb = el.getAttribute && el.getAttribute("aria-labelledby");
  if (lb && document.getElementById) {
    for (const id of lb.split(/\\s+/)) {
      const t = document.getElementById(id)?.textContent?.trim();
      if (t) parts.push(t);
    }
  }
  if (el.labels) {
    for (const lbl of el.labels) {
      if (lbl.textContent && lbl.textContent.trim()) parts.push(lbl.textContent.trim());
    }
  }
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "INPUT" && typeof el.value === "string" && el.value.trim()) parts.push(el.value.trim());
  const txt = (el.innerText || el.textContent || "").trim();
  if (txt) parts.push(txt);
  const form = el.closest ? el.closest("form") : null;
  const searchForm = Boolean(
    (form && (form.getAttribute("role") === "search" || form.querySelector('input[type="search"]'))) ||
    (el.closest && el.closest('[role="search"]'))
  );
  const inputType = tag === "INPUT" || tag === "BUTTON" ? (el.getAttribute("type") || "").toLowerCase() : undefined;
  const multiline = tag === "TEXTAREA" || Boolean(el.isContentEditable);
  const role = (el.getAttribute && el.getAttribute("role")) ||
    (tag === "BUTTON" ? "button" : tag === "A" ? "link" : tag === "TEXTAREA" || tag === "INPUT" ? "textbox" : undefined);
  return {
    name: parts.join(" ").replace(/\\s+/g, " ").trim().slice(0, 300),
    role,
    inputType: inputType || undefined,
    inForm: Boolean(form),
    searchForm,
    multiline,
  };
`;

async function inspectTarget(page: Page, target: Target): Promise<ElementSafetyMeta> {
  const descName =
    "name" in target && target.name
      ? target.name
      : "text" in target && target.text
        ? target.text
        : "label" in target && target.label
          ? target.label
          : describeTarget(target);
  const explicitRole = "role" in target ? target.role : undefined;
  try {
    const loc = locate(page, target);
    const meta = (await loc
      .evaluate(`(el) => { ${INSPECT_EL_BODY} }` as never)
      .catch(() => null)) as ElementSafetyMeta | null;
    if (!meta) return { name: descName, ...(explicitRole ? { role: explicitRole } : {}) };
    return {
      ...meta,
      role: explicitRole ?? meta.role,
      name: meta.name ? `${descName} ${meta.name}`.trim() : descName,
    };
  } catch {
    return { name: descName, ...(explicitRole ? { role: explicitRole } : {}) };
  }
}

async function inspectFocused(page: Page): Promise<ElementSafetyMeta> {
  try {
    const meta = (await page
      .evaluate(`(() => {
        const el = document.activeElement;
        if (!el || el === document.body || el === document.documentElement) return null;
        ${INSPECT_EL_BODY}
      })()`)
      .catch(() => null)) as ElementSafetyMeta | null;
    return meta ?? { name: "" };
  } catch {
    return { name: "" };
  }
}

/** Validate a navigation URL against `appBaseUrl` (preserving subpath mounts) and per-app `policy`. */
export function evaluatePresenterNavSafety(
  url: string,
  appBaseUrl: string,
  policy: Policy = EMPTY_POLICY,
): { ok: true; resolvedUrl: string } | { ok: false; reason: string } {
  let dest: URL;
  let base: URL;
  try {
    base = new URL(appBaseUrl);
    dest = new URL(url, base);
  } catch {
    return { ok: false, reason: `invalid navigation URL "${url}"` };
  }
  if (dest.protocol !== "http:" && dest.protocol !== "https:") {
    return { ok: false, reason: `non-HTTP navigation URL "${url}" is blocked` };
  }
  const allowedOrigins = new Set<string>([base.origin]);
  for (const o of policy.allowOrigins) {
    try {
      allowedOrigins.add(new URL(o).origin);
    } catch {
      // ignore invalid policy origin
    }
  }
  const sameOrigin = allowedOrigins.has(dest.origin);
  const v = classify({ action: "goto", name: dest.toString(), sameOrigin }, policy);
  if (v.level === "blocked") return { ok: false, reason: v.reason };
  const pathV = classify(
    { action: "click", name: `${dest.pathname}${dest.search}`, sameOrigin },
    policy,
  );
  if (pathV.level === "blocked") return { ok: false, reason: pathV.reason };
  return { ok: true, resolvedUrl: dest.toString() };
}

/** Evaluate pre-dispatch safety for any storyboard step against live element/focus metadata & per-app policy. */
export async function checkPresenterStepSafety(
  page: Page,
  step: Step,
  appBaseUrl: string,
  policy: Policy = EMPTY_POLICY,
): Promise<{ ok: true; resolvedUrl?: string } | { ok: false; reason: string }> {
  if (step.do === "goto") {
    const r = evaluatePresenterNavSafety(step.url, appBaseUrl, policy);
    return r.ok ? { ok: true, resolvedUrl: r.resolvedUrl } : r;
  }

  if (step.do === "click") {
    const meta = await inspectTarget(page, step.target);
    const v = classify({ action: "click", ...meta }, policy);
    return v.level === "blocked"
      ? { ok: false, reason: `Blocked click on ${describeTarget(step.target)}: ${v.reason}` }
      : { ok: true };
  }

  if (step.do === "type" || step.do === "improvise") {
    const meta = step.target ? await inspectTarget(page, step.target) : await inspectFocused(page);
    // Physical focus click on target must pass click safety!
    if (step.target) {
      const clickV = classify({ action: "click", ...meta }, policy);
      if (clickV.level === "blocked") {
        return {
          ok: false,
          reason: `Blocked click on ${describeTarget(step.target)}: ${clickV.reason}`,
        };
      }
    }
    const submit = step.do === "improvise" ? step.submit : undefined;
    const typeV = classify(
      { action: "type", ...meta, ...(submit !== undefined ? { submit } : {}) },
      policy,
    );
    if (typeV.level === "blocked") {
      return { ok: false, reason: `Blocked input: ${typeV.reason}` };
    }
    return { ok: true };
  }

  if (step.do === "press") {
    const meta = await inspectFocused(page);
    const v = classify({ action: "press", key: step.key, ...meta }, policy);
    return v.level === "blocked"
      ? { ok: false, reason: `Blocked key "${step.key}": ${v.reason}` }
      : { ok: true };
  }

  return { ok: true };
}

/** Execute all storyboard steps belonging to `cue` in `page`, then pause on the settled state. */
export async function driveCueSteps(
  page: Page,
  scene: Scene,
  cue: PresenterCue,
  opts: { appBaseUrl: string; settleMaxMs?: number; policy?: Policy } = {
    appBaseUrl: "http://127.0.0.1/",
  },
): Promise<DriveCueResult> {
  if (page.isClosed()) {
    return { status: "error", stepsExecuted: 0, error: "presenter browser page is closed" };
  }
  const policy = opts.policy ?? EMPTY_POLICY;
  const configSettleMaxMs = opts.settleMaxMs ?? 2500;

  await clearPresenterOverlay(page);

  let stepsExecuted = 0;
  let lastBox: Box | undefined;

  for (const act of cue.actions) {
    const step: Step | undefined = scene.steps[act.stepIndex];
    if (!step) continue;

    try {
      const safety = await checkPresenterStepSafety(page, step, opts.appBaseUrl, policy);
      if (!safety.ok) {
        return {
          status: "blocked",
          stepsExecuted,
          blockedReason: safety.reason,
          ...(lastBox ? { lastBox } : {}),
        };
      }

      const settleBudget = effectiveStepSettleMs(step, scene.settle, configSettleMaxMs);
      const urlBefore = page.url();
      const navTracker = settleBudget > 0 ? trackMainFrameNav(page) : undefined;
      try {
        switch (step.do) {
          case "goto": {
            await page.goto(safety.resolvedUrl ?? step.url, {
              waitUntil: "domcontentloaded",
              timeout: 15_000,
            });
            if (settleBudget > 0) {
              await waitForStability(page, {
                maxMs: settleBudget,
                urlBefore,
                forceCheck: true,
                navTracker,
              }).catch(() => {});
            }
            stepsExecuted++;
            break;
          }
          case "click": {
            const { locator, box } = await resolveBox(page, step.target, 8000);
            lastBox = box;
            await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2, { steps: 10 });
            await locator.click({ timeout: 8000 });
            if (settleBudget > 0) {
              await waitForStability(page, {
                maxMs: settleBudget,
                urlBefore,
                navTracker,
              }).catch(() => {});
            }
            stepsExecuted++;
            break;
          }
          case "hover":
          case "move": {
            const { box } = await resolveBox(page, step.target, 8000);
            lastBox = box;
            await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2, { steps: 10 });
            stepsExecuted++;
            break;
          }
          case "type": {
            if (step.target) {
              const { locator, box } = await resolveBox(page, step.target, 8000);
              lastBox = box;
              await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2, { steps: 8 });
              await locator.click({ timeout: 8000 });
              if (step.clear) await locator.fill("");
            } else if (step.clear) {
              await page.keyboard.press("ControlOrMeta+A");
              await page.keyboard.press("Backspace");
            }
            await page.keyboard.type(step.text, { delay: 18 });
            if (settleBudget > 0) {
              await waitForStability(page, {
                maxMs: settleBudget,
                urlBefore,
                navTracker,
              }).catch(() => {});
            }
            stepsExecuted++;
            break;
          }
          case "improvise": {
            const text = step.fallback || step.prompt;
            const { locator, box } = await resolveBox(page, step.target, 8000);
            lastBox = box;
            await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2, { steps: 8 });
            await locator.click({ timeout: 8000 });
            await page.keyboard.type(text, { delay: 18 });
            if (step.submit) await page.keyboard.press("Enter");
            if (settleBudget > 0) {
              await waitForStability(page, {
                maxMs: settleBudget,
                urlBefore,
                navTracker,
              }).catch(() => {});
            }
            stepsExecuted++;
            break;
          }
          case "press": {
            await page.keyboard.press(step.key);
            if (settleBudget > 0) {
              await waitForStability(page, {
                maxMs: settleBudget,
                urlBefore,
                navTracker,
              }).catch(() => {});
            }
            stepsExecuted++;
            break;
          }
          case "scroll": {
            if (step.target) {
              const { box } = await resolveBox(page, step.target, 8000);
              lastBox = box;
            } else {
              await page.mouse.wheel(0, step.dy ?? 320);
            }
            stepsExecuted++;
            break;
          }
          case "wait": {
            if ("ms" in step.for) {
              await sleep(Math.min(step.for.ms, 3000));
            } else {
              const { box } = await resolveBox(page, step.for, Math.min(step.timeout, 8000));
              lastBox = box;
            }
            stepsExecuted++;
            break;
          }
          case "pause": {
            await sleep(Math.min(step.ms, 1500));
            stepsExecuted++;
            break;
          }
        }
      } finally {
        navTracker?.dispose();
      }
    } catch (err) {
      return {
        status: "error",
        stepsExecuted,
        error: (err as Error).message,
        ...(lastBox ? { lastBox } : {}),
      };
    }
  }

  return { status: "ok", stepsExecuted, ...(lastBox ? { lastBox } : {}) };
}
