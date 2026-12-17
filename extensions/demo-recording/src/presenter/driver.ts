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
  /** True for native keyboard-activatable elements (`<button>`, `<a>`, `<summary>`, submit/button `<input>`) regardless of explicit ARIA role! */
  nativeActionable?: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Self-contained real JS callback invoked inside the browser via `Locator.evaluate(fn)`. */
function extractBrowserElementMeta(rawEl: unknown): ElementSafetyMeta {
  const el = rawEl as {
    tagName?: string;
    value?: string;
    innerText?: string;
    textContent?: string | null;
    isContentEditable?: boolean;
    getAttribute?: (k: string) => string | null;
    closest?: (sel: string) => {
      getAttribute?: (k: string) => string | null;
      querySelector?: (sel: string) => unknown;
    } | null;
    labels?: Iterable<{ textContent?: string | null }>;
  };
  const doc = (
    globalThis as unknown as {
      document?: { getElementById?: (id: string) => { textContent?: string | null } | null };
    }
  ).document;
  const parts: string[] = [];
  const aria = el.getAttribute?.("aria-label");
  if (aria) parts.push(aria);
  const title = el.getAttribute?.("title");
  if (title) parts.push(title);
  const lb = el.getAttribute?.("aria-labelledby");
  if (lb && doc?.getElementById) {
    for (const id of lb.split(/\s+/)) {
      const t = doc.getElementById(id)?.textContent?.trim();
      if (t) parts.push(t);
    }
  }
  if (el.labels) {
    for (const lbl of el.labels) {
      const t = lbl.textContent?.trim();
      if (t) parts.push(t);
    }
  }
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "INPUT" && typeof el.value === "string" && el.value.trim()) {
    parts.push(el.value.trim());
  }
  const txt = (el.innerText || el.textContent || "").trim();
  if (txt) parts.push(txt);
  const form = el.closest?.("form") ?? null;
  const searchForm = Boolean(
    (form &&
      (form.getAttribute?.("role") === "search" ||
        Boolean(form.querySelector?.('input[type="search"]')))) ||
      Boolean(el.closest?.('[role="search"]')),
  );
  const inputType =
    tag === "INPUT" || tag === "BUTTON"
      ? (el.getAttribute?.("type") || "").toLowerCase() || undefined
      : undefined;
  const multiline = tag === "TEXTAREA" || Boolean(el.isContentEditable);
  const role =
    el.getAttribute?.("role") ||
    (tag === "BUTTON"
      ? "button"
      : tag === "A"
        ? "link"
        : tag === "TEXTAREA" || tag === "INPUT"
          ? "textbox"
          : undefined);
  const nativeActionable =
    tag === "BUTTON" ||
    tag === "A" ||
    tag === "SUMMARY" ||
    (tag === "INPUT" &&
      (inputType === "button" ||
        inputType === "submit" ||
        inputType === "reset" ||
        inputType === "image" ||
        inputType === "checkbox" ||
        inputType === "radio"));
  return {
    name: parts.join(" ").replace(/\s+/g, " ").trim().slice(0, 300),
    ...(role ? { role } : {}),
    ...(inputType ? { inputType } : {}),
    inForm: Boolean(form),
    searchForm,
    multiline,
    nativeActionable,
  };
}

/**
 * Inspect the live matched DOM element before any physical click/type/improvise.
 * Fail-closed: returns `{ ok: false }` if the element cannot be inspected so an opaque
 * delayed target is NEVER dispatched without live label classification!
 */
async function inspectTarget(
  page: Page,
  target: Target,
): Promise<{ ok: true; meta: ElementSafetyMeta } | { ok: false; error: string }> {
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
    const meta = await loc.evaluate(extractBrowserElementMeta, undefined, { timeout: 8000 });
    return {
      ok: true,
      meta: {
        ...meta,
        role: explicitRole ?? meta.role,
        name: meta.name ? `${descName} ${meta.name}`.trim() : descName,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: `could not inspect target ${describeTarget(target)} before dispatch: ${(err as Error).message}`,
    };
  }
}

async function inspectFocused(page: Page): Promise<ElementSafetyMeta> {
  try {
    const handle = await page.evaluateHandle(() => {
      const doc = (
        globalThis as unknown as {
          document?: { activeElement?: unknown; body?: unknown; documentElement?: unknown };
        }
      ).document;
      const el = doc?.activeElement;
      if (!el || el === doc?.body || el === doc?.documentElement) return null;
      return el;
    });
    try {
      const isNull = await handle.evaluate((v: unknown) => v === null);
      if (isNull) return { name: "" };
      return await handle.evaluate(extractBrowserElementMeta);
    } finally {
      await handle.dispose().catch(() => {});
    }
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
): Promise<
  { ok: true; resolvedUrl?: string } | { ok: false; kind: "blocked" | "error"; reason: string }
> {
  if (step.do === "goto") {
    const r = evaluatePresenterNavSafety(step.url, appBaseUrl, policy);
    return r.ok
      ? { ok: true, resolvedUrl: r.resolvedUrl }
      : { ok: false, kind: "blocked", reason: r.reason };
  }

  if (step.do === "click") {
    const inspected = await inspectTarget(page, step.target);
    if (!inspected.ok) return { ok: false, kind: "error", reason: inspected.error };
    const v = classify({ action: "click", ...inspected.meta }, policy);
    return v.level === "blocked"
      ? {
          ok: false,
          kind: "blocked",
          reason: `Blocked click on ${describeTarget(step.target)}: ${v.reason}`,
        }
      : { ok: true };
  }

  if (step.do === "type" || step.do === "improvise") {
    let meta: ElementSafetyMeta;
    if (step.target) {
      const inspected = await inspectTarget(page, step.target);
      if (!inspected.ok) return { ok: false, kind: "error", reason: inspected.error };
      meta = inspected.meta;
      // Physical focus click on target must pass click safety!
      const clickV = classify({ action: "click", ...meta }, policy);
      if (clickV.level === "blocked") {
        return {
          ok: false,
          kind: "blocked",
          reason: `Blocked click on ${describeTarget(step.target)}: ${clickV.reason}`,
        };
      }
    } else {
      meta = await inspectFocused(page);
    }
    const submit = step.do === "improvise" ? step.submit : undefined;
    const typeV = classify(
      { action: "type", ...meta, ...(submit !== undefined ? { submit } : {}) },
      policy,
    );
    if (typeV.level === "blocked") {
      return { ok: false, kind: "blocked", reason: `Blocked input: ${typeV.reason}` };
    }
    return { ok: true };
  }

  if (step.do === "press") {
    const meta = await inspectFocused(page);
    const v = classify({ action: "press", key: step.key, ...meta }, policy);
    if (v.level === "blocked") {
      return { ok: false, kind: "blocked", reason: `Blocked key "${step.key}": ${v.reason}` };
    }
    // Keyboard activation (Enter / Space) on any native or ARIA actionable control must ALSO pass the click denylist!
    const isActivationKey = step.key === "Enter" || step.key === " " || step.key === "Space";
    const isActionable =
      Boolean(meta.nativeActionable) ||
      meta.role === "button" ||
      meta.role === "link" ||
      meta.role === "menuitem" ||
      meta.role === "switch" ||
      meta.role === "checkbox" ||
      meta.role === "radio" ||
      meta.inputType === "submit" ||
      meta.inputType === "button" ||
      Boolean(meta.inForm && !meta.multiline);
    if (isActivationKey && isActionable && meta.name) {
      const clickV = classify({ action: "click", ...meta }, policy);
      if (clickV.level === "blocked") {
        return {
          ok: false,
          kind: "blocked",
          reason: `Blocked keyboard activation ("${step.key}" on "${meta.name}"): ${clickV.reason}`,
        };
      }
    }
    return { ok: true };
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
        if (safety.kind === "error") {
          return {
            status: "error",
            stepsExecuted,
            error: safety.reason,
            ...(lastBox ? { lastBox } : {}),
          };
        }
        return {
          status: "blocked",
          stepsExecuted,
          blockedReason: safety.reason,
          ...(lastBox ? { lastBox } : {}),
        };
      }

      const settleBudget = effectiveStepSettleMs(step, scene.settle, configSettleMaxMs);
      const explicitStepSettle = typeof step.settle === "number" && step.settle > 0;
      const urlBefore = page.url();
      const navTracker = settleBudget > 0 ? trackMainFrameNav(page) : undefined;
      try {
        switch (step.do) {
          case "goto": {
            await page.goto(safety.resolvedUrl ?? step.url, {
              waitUntil: "domcontentloaded",
              timeout: 15_000,
            });
            stepsExecuted++;
            break;
          }
          case "click": {
            const { locator, box } = await resolveBox(page, step.target, 8000);
            lastBox = box;
            await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2, { steps: 10 });
            await locator.click({ timeout: 8000 });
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
            stepsExecuted++;
            break;
          }
          case "press": {
            await page.keyboard.press(step.key);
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
        // Unified post-step stability settle honoring both default nav-capable steps AND explicit positive `step.settle`!
        if (settleBudget > 0) {
          await waitForStability(page, {
            maxMs: settleBudget,
            urlBefore,
            forceCheck: step.do === "goto" || explicitStepSettle,
            navTracker,
          }).catch(() => {});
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
