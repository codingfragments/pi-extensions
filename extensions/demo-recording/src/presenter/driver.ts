/**
 * Assisted Drive / Co-Pilot Step Executor (Item 36 PR 3, R4-7).
 *
 * When presenting in Drive mode, pressing Next cue (or clicking "Run cue") executes the
 * cue's storyboard steps smoothly in the managed Playwright browser and pauses cleanly on
 * the settled result so the presenter can speak/argue over it live in their own voice!
 *
 * Security & reliability guardrails:
 * - Pre-dispatch `classify()` safety gate blocks destructive/financial/sharing actions
 *   before any click/type/goto happens and pauses with an explicit reason.
 * - Same-origin enforcement on `goto` prevents accidental cross-origin navigation.
 * - Uses deterministic `fallback || prompt` on `improvise` steps (never stalls a live talk
 *   waiting on cloud model latency).
 * - Clears any live overlay before interacting so the app never sees injected elements.
 */

import type { Page } from "playwright";
import { classify } from "../browser/safety.ts";
import type { Box } from "../recorder/events.ts";
import { waitForStability } from "../recorder/settle.ts";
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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function extractElementLabel(page: Page, target: Target): Promise<string> {
  const base = describeTarget(target);
  try {
    const loc = locate(page, target);
    const meta = await loc.evaluate((el: unknown) => {
      const node = el as {
        getAttribute?(k: string): string | null;
        innerText?: string;
        textContent?: string | null;
      };
      const aria = node.getAttribute?.("aria-label") ?? "";
      const title = node.getAttribute?.("title") ?? "";
      const txt = node.innerText ?? node.textContent ?? "";
      return [aria, title, txt].filter(Boolean).join(" ").replace(/\s+/g, " ").trim().slice(0, 300);
    });
    return meta ? `${base} ${meta}` : base;
  } catch {
    return base;
  }
}

function checkSameOrigin(targetUrl: string, appOrigin: string): string {
  let resolved: URL;
  try {
    resolved = new URL(targetUrl, appOrigin);
  } catch {
    throw new Error(`invalid navigation URL "${targetUrl}"`);
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    throw new Error(`blocked non-HTTP URL "${targetUrl}"`);
  }
  if (resolved.origin !== appOrigin) {
    throw new Error(
      `blocked cross-origin navigation to "${resolved.origin}" (expected "${appOrigin}")`,
    );
  }
  return resolved.toString();
}

/** Execute all storyboard steps belonging to `cue` in `page`, then pause on the settled state. */
export async function driveCueSteps(
  page: Page,
  scene: Scene,
  cue: PresenterCue,
  opts: { appBaseUrl: string; settleMaxMs?: number } = { appBaseUrl: "http://127.0.0.1/" },
): Promise<DriveCueResult> {
  if (page.isClosed()) {
    return { status: "error", stepsExecuted: 0, error: "presenter browser page is closed" };
  }
  const appOrigin = new URL(opts.appBaseUrl).origin;
  const settleMaxMs = opts.settleMaxMs ?? 2000;

  // Keep page clean while acting
  await clearPresenterOverlay(page);

  let stepsExecuted = 0;
  let lastBox: Box | undefined;

  for (const act of cue.actions) {
    const step: Step | undefined = scene.steps[act.stepIndex];
    if (!step) continue;

    try {
      switch (step.do) {
        case "goto": {
          const safeUrl = checkSameOrigin(step.url, appOrigin);
          const verdict = classify({ action: "goto", name: safeUrl, sameOrigin: true });
          if (verdict.level === "blocked") {
            return {
              status: "blocked",
              stepsExecuted,
              blockedReason: `Blocked goto "${step.url}": ${verdict.reason}`,
              ...(lastBox ? { lastBox } : {}),
            };
          }
          await page.goto(safeUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
          if (settleMaxMs > 0) {
            await waitForStability(page, { maxMs: settleMaxMs }).catch(() => {});
          }
          stepsExecuted++;
          break;
        }
        case "click": {
          const label = await extractElementLabel(page, step.target);
          const verdict = classify({ action: "click", name: label });
          if (verdict.level === "blocked") {
            return {
              status: "blocked",
              stepsExecuted,
              blockedReason: `Blocked click on ${describeTarget(step.target)}: ${verdict.reason}`,
              ...(lastBox ? { lastBox } : {}),
            };
          }
          const { locator, box } = await resolveBox(page, step.target, 8000);
          lastBox = box;
          await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2, { steps: 10 });
          await locator.click({ timeout: 8000 });
          if (settleMaxMs > 0) {
            await waitForStability(page, { maxMs: settleMaxMs }).catch(() => {});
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
            const label = await extractElementLabel(page, step.target);
            const verdict = classify({
              action: "type",
              name: label,
            });
            if (verdict.level === "blocked") {
              return {
                status: "blocked",
                stepsExecuted,
                blockedReason: `Blocked type into ${describeTarget(step.target)}: ${verdict.reason}`,
                ...(lastBox ? { lastBox } : {}),
              };
            }
            const { locator, box } = await resolveBox(page, step.target, 8000);
            lastBox = box;
            await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2, { steps: 8 });
            await locator.click({ timeout: 8000 });
            if (step.clear) await locator.fill("");
          }
          await page.keyboard.type(step.text, { delay: 18 });
          stepsExecuted++;
          break;
        }
        case "improvise": {
          const text = step.fallback || step.prompt;
          const label = await extractElementLabel(page, step.target);
          const verdict = classify({ action: "type", name: label, submit: step.submit });
          if (verdict.level === "blocked") {
            return {
              status: "blocked",
              stepsExecuted,
              blockedReason: `Blocked input in ${describeTarget(step.target)}: ${verdict.reason}`,
              ...(lastBox ? { lastBox } : {}),
            };
          }
          const { locator, box } = await resolveBox(page, step.target, 8000);
          lastBox = box;
          await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2, { steps: 8 });
          await locator.click({ timeout: 8000 });
          await page.keyboard.type(text, { delay: 18 });
          if (step.submit) {
            await page.keyboard.press("Enter");
            if (settleMaxMs > 0) {
              await waitForStability(page, { maxMs: settleMaxMs }).catch(() => {});
            }
          }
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
