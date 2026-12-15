/**
 * Item 33 PR 2 (S6b Parallel recording — panel UI):
 * - Pure helpers: strict checkWorkers validation & take-request.json round-trip
 * - Browser E2E: Recording tab Workers selector (1..4, initialized from Config recording.workers,
 *   disabled with note when headed checked), persisted in take-request.json & forwarded to Director
 *   prompt, completed parallel take speedup badge (`3w · 2.4×`), Activity drawer multi-worker
 *   concurrent `current` segments + notice-only `take.progress` safety, and zero horizontal overflow
 *   at 1400 px & 900 px in Macchiato & Latte
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import {
  checkWorkers,
  clearTakeRequest,
  readTakeRequest,
  writeTakeRequest,
} from "../src/workdir/take-request.ts";
import { seedPanelProject } from "./helpers/panel-seed.ts";

async function chromium() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const browserType = await chromium();

test("S6b take-request: strict checkWorkers and persistence round-trip", () => {
  assert.equal(checkWorkers(undefined), undefined);
  assert.equal(checkWorkers(1), 1);
  assert.equal(checkWorkers(4), 4);
  assert.equal(checkWorkers("3"), 3);
  for (const bad of [0, 5, 2.5, "abc", true, false, [2], { workers: 2 }]) {
    assert.throws(() => checkWorkers(bad), /"workers" must be a whole number from 1 to 4/);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6b-tr-"));
  try {
    writeTakeRequest(dir, { storyboard: 2, headed: false, workers: 3 });
    const read = readTakeRequest(dir, 2);
    assert.equal(read?.workers, 3);
    assert.equal(read?.headed, false);
    assert.equal(readTakeRequest(dir, 1), undefined, "scoped to matching storyboard version");
    clearTakeRequest(dir);
    assert.equal(readTakeRequest(dir, 2), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "S6b panel E2E: Recording tab Workers picker, headed disable, take-request persistence, parallel badge, Activity concurrent segments & overflow",
  { skip: !browserType && "needs Playwright Chromium", timeout: 150_000 },
  async () => {
    process.env.DEMO_REC_NO_OPEN = "1";
    const seed = seedPanelProject();
    const sentToAgent: string[] = [];

    // Annotate seeded take-001 with parallel metadata so TakeRow displays its parallel badge
    const take1MetaPath = path.join(seed.dir, "takes", "take-001", "take.json");
    if (fs.existsSync(take1MetaPath)) {
      const m = JSON.parse(fs.readFileSync(take1MetaPath, "utf8")) as Record<string, unknown>;
      m.parallel = {
        workers: 3,
        waves: 2,
        chains: 5,
        captureWallMs: 30_000,
        sumWorkerMs: 72_000,
        speedup: 2.4,
      };
      fs.writeFileSync(take1MetaPath, `${JSON.stringify(m, null, 2)}\n`);
    }

    const rt = new Runtime(
      () => ({
        ...resolveConfig({ env: { DEMO_REC_CONFIG: path.join(seed.root, "none.json") } }),
        root: seed.root,
        panelPort: 0,
        recording: {
          maxRetriesPerScene: 2,
          typoRate: 0,
          keepFrames: false,
          stepDeadlineMinSec: 60,
          maxStalls: 3,
          maxInFlightFixes: 3,
          workers: 2,
          browserMemoryMb: 4096,
        },
      }),
      {
        sendUserMessage: (text: string) => sentToAgent.push(text),
        sendMessage: () => undefined,
        appendEntry: () => undefined,
      } as never,
    );
    rt.setActiveProject(seed.slug);
    const panel = await rt.ensurePanel();
    const browser = await (browserType as NonNullable<typeof browserType>).launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));

      await page.goto(`${panel.url}#/recording`);
      await page.waitForSelector("[data-request-take] [data-field=workers]");

      // 1. Parallel badge renders on completed parallel take-001
      await page.waitForSelector("[data-parallel-badge]");
      assert.match(await page.locator("[data-parallel-badge]").innerText(), /3w · 2\.4×/);

      // 2. Workers select initializes from Config recording.workers (2)
      assert.equal(await page.locator("[data-field=workers]").inputValue(), "2");

      // Checking headed disables Workers select and displays "(1 while watching)"
      await page.check("[data-field=headed]");
      assert.equal(await page.locator("[data-field=workers]").isDisabled(), true);
      await page.waitForSelector("[data-workers-headed-note]");

      // Unchecking headed re-enables Workers select; pick 3 workers and submit
      await page.uncheck("[data-field=headed]");
      assert.equal(await page.locator("[data-field=workers]").isDisabled(), false);
      await page.selectOption("[data-field=workers]", "3");
      await page.click("[data-request-take] button.ds-btn--primary");
      // Confirm cost dialog
      await page.waitForSelector(".modal.dialog [data-confirm]");
      await page.click(".modal.dialog [data-confirm]");
      await page.waitForSelector(".modal.dialog", { state: "detached" });
      await page.waitForSelector("[data-request-take] .flash");

      // Verify take-request.json persisted workers=3 and Director prompt carried workers=3
      const savedReq = readTakeRequest(seed.dir);
      assert.equal(savedReq?.workers, 3);
      assert.equal(savedReq?.headed, false);
      assert.ok(
        sentToAgent.some((m) => m.includes("3 PARALLEL WORKERS") && m.includes("workers=3")),
        "Director prompt received workers=3",
      );

      // 3. Activity drawer: notice-only take.progress must NOT crash, and multi-worker snapshot highlights concurrent scenes
      await page.click(".ds-strip button[aria-controls=activity]");
      rt.bus.publish(
        "take.progress",
        { job: "record-1", message: "headed recording requested — running with 1 serial worker" },
        seed.slug,
      );
      await page.waitForSelector("[data-row=take]");
      assert.match(await page.locator("[data-row=take]").innerText(), /1 serial worker/);

      rt.bus.publish(
        "take.progress",
        {
          job: "record-1",
          message: "recording 2/2w",
          progress: {
            scene: { index: 1, total: 3, id: "01-a", title: "Scene A" },
            step: { index: 1, total: 2, label: "clicking Inspect" },
            fraction: 0.4,
            scenes: [
              { id: "01-a", title: "Scene A", weight: 0.34, done: 0.5, attempt: 1 },
              { id: "02-b", title: "Scene B", weight: 0.33, done: 0.4, attempt: 1 },
              { id: "03-c", title: "Scene C", weight: 0.33, done: 0, attempt: 1 },
            ],
            elapsedMs: 4000,
            etaMs: 6000,
            attempt: 1,
            phase: "recording",
            workers: { active: 2, max: 3 },
          },
        },
        seed.slug,
      );
      await page.waitForFunction(
        "document.querySelector('[data-row=take]')?.textContent?.includes('2/3 workers')",
      );
      assert.match(await page.locator("[data-row=take] .prow-head").innerText(), /Recording · 3w/);
      assert.equal(
        await page.locator("[data-row=take] .seg.current").count(),
        2,
        "both actively progressing parallel scenes render as current segments",
      );

      // 4. Zero horizontal overflow at 1400 px & 900 px in Macchiato & Latte
      for (const width of [1400, 900]) {
        await page.setViewportSize({ width, height: 900 });
        for (const theme of ["macchiato", "latte"]) {
          await page.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
          const overflow = (await page.evaluate(
            "document.documentElement.scrollWidth > document.documentElement.clientWidth",
          )) as boolean;
          assert.equal(overflow, false, `no horizontal overflow at ${width}px (${theme})`);
        }
      }

      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await rt.shutdown();
      fs.rmSync(seed.root, { recursive: true, force: true });
    }
  },
);
