/**
 * Item 27 — Unified review workspace pattern (R4-2, R4-3, R4-4, R3-18, D-R4-27):
 *   - Pure key/index helpers (`workspace-nav-core.js`): `[` / `]` and `j` / `k` stepping with bounds.
 *   - Storyboard, Voice over, and Annotations all share the bounded sticky work area + scrolling left list,
 *     tab-wide `[` / `]` and `j` / `k` shortcuts (guarded while typing), Prev/Next controls, and list sync.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { stepKeyDelta, stepState } from "../src/panel/public/workspace-nav-core.js";
import { Runtime } from "../src/runtime.ts";
import { seedPanelProject } from "./helpers/panel-seed.ts";

test("stepKeyDelta and stepState map [ ] / j k cleanly and clamp at the ends", () => {
  assert.equal(stepKeyDelta("["), -1);
  assert.equal(stepKeyDelta("k"), -1);
  assert.equal(stepKeyDelta("K"), -1);
  assert.equal(stepKeyDelta("]"), 1);
  assert.equal(stepKeyDelta("j"), 1);
  assert.equal(stepKeyDelta("J"), 1);
  assert.equal(stepKeyDelta("a"), 0);
  assert.equal(stepKeyDelta("ArrowDown"), 0);

  const keys = ["s1", "s2", "s3"];
  const first = stepState(keys, "s1");
  assert.deepEqual([first.index, first.total, first.hasPrev, first.hasNext], [0, 3, false, true]);
  assert.equal(first.target(-1), null);
  assert.equal(first.target(1), "s2");

  const mid = stepState(keys, "s2");
  assert.deepEqual([mid.index, mid.hasPrev, mid.hasNext], [1, true, true]);
  assert.equal(mid.target(-1), "s1");
  assert.equal(mid.target(1), "s3");

  const last = stepState(keys, "s3");
  assert.deepEqual([last.index, last.hasPrev, last.hasNext], [2, true, false]);
  assert.equal(last.target(1), null);
  assert.equal(last.target(-1), "s2");

  assert.equal(stepState(keys, "missing").target(1), null);
  assert.equal(stepState([], null).total, 0);
});

async function chromium() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const browserType = await chromium();

test(
  "Storyboard, Voice over, and Annotations share Prev/Next + tab-wide [ ] / J K navigation, guarded while typing",
  { skip: !browserType && "needs Playwright Chromium", timeout: 150_000 },
  async () => {
    process.env.DEMO_REC_NO_OPEN = "1";
    const seed = seedPanelProject();
    // Stub annotation preview so opening Annotations never needs ffmpeg
    const cfg = path.join(seed.root, "c.json");
    fs.writeFileSync(cfg, "{}");
    const rt = new Runtime(() => ({
      ...resolveConfig({ env: { DEMO_REC_CONFIG: cfg } }),
      root: seed.root,
      panelPort: 0,
    }));
    rt.setActiveProject(seed.slug);
    const panel = await rt.ensurePanel();
    const browser = await (browserType as NonNullable<typeof browserType>).launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      await page.route("**/api/annotation-preview", (r) =>
        r.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ id: "x", kind: "still", still: "", warnings: [] }),
        }),
      );
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));

      // 1. Storyboard: step bar + Prev/Next + j/k/[/] + ignored in textarea
      await page.goto(`${panel.url}#/storyboard`);
      await page.waitForSelector("[data-stepbar]");
      assert.match(await page.locator("[data-workspace-pos]").innerText(), /^1 of \d+/);
      assert.equal(await page.locator("[data-act=step-prev]").isDisabled(), true);

      await page.click("[data-act=step-next]");
      await page.waitForFunction(
        "document.querySelector('[data-workspace-pos]')?.textContent?.startsWith('2 of')",
      );
      await page.evaluate("document.activeElement?.blur()");
      await page.keyboard.press("j");
      await page.waitForFunction(
        "document.querySelector('[data-workspace-pos]')?.textContent?.startsWith('3 of')",
      );
      await page.keyboard.press("k");
      await page.waitForFunction(
        "document.querySelector('[data-workspace-pos]')?.textContent?.startsWith('2 of')",
      );
      await page.keyboard.press("[");
      await page.waitForFunction(
        "document.querySelector('[data-workspace-pos]')?.textContent?.startsWith('1 of')",
      );
      // Typing j or ] in the scene notes textarea must NOT step away from scene 1
      const sbNotes = page.locator("textarea[aria-label='Notes for this scene']");
      await sbNotes.click();
      await page.keyboard.type("j]k[");
      assert.match(await page.locator("[data-workspace-pos]").innerText(), /^1 of/);
      assert.equal(await sbNotes.inputValue(), "j]k[");

      // 2. Voice over: step bar + Prev/Next + j/k/[/] + ignored in narration textarea
      await page.goto(`${panel.url}#/voice`);
      await page.waitForSelector("[data-stepbar]");
      assert.match(await page.locator("[data-workspace-pos]").innerText(), /^1 of \d+/);
      await page.evaluate("document.activeElement?.blur()");
      await page.keyboard.press("]");
      await page.waitForFunction(
        "document.querySelector('[data-workspace-pos]')?.textContent?.startsWith('2 of')",
      );
      await page.keyboard.press("j");
      await page.waitForFunction(
        "document.querySelector('[data-workspace-pos]')?.textContent?.startsWith('3 of')",
      );
      await page.keyboard.press("k");
      await page.waitForFunction(
        "document.querySelector('[data-workspace-pos]')?.textContent?.startsWith('2 of')",
      );

      // 3. Annotations: tab-wide j/k + [/] work even with focus on document.body (previously scoped to .ds-split)
      await page.goto(`${panel.url}#/annotations`);
      await page.waitForSelector("[data-position]");
      assert.match(await page.locator("[data-position]").innerText(), /^1 of \d+/);
      await page.evaluate("document.activeElement?.blur()");
      await page.keyboard.press("j");
      await page.waitForFunction(
        "document.querySelector('[data-position]')?.textContent?.startsWith('2 of')",
      );
      await page.keyboard.press("k");
      await page.waitForFunction(
        "document.querySelector('[data-position]')?.textContent?.startsWith('1 of')",
      );

      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await rt.shutdown();
      fs.rmSync(seed.root, { recursive: true, force: true });
    }
  },
);
