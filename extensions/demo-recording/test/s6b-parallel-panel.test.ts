/**
 * Item 33 PR 2 (S6b Parallel recording — panel UI):
 * - Pure helpers: strict checkWorkers validation, take-request.json TTL expiry & round-trip
 * - API & tool guards: invalid POST workers leaves zero side effects (no grant/log/notify/file);
 *   headed:true + workers:3 omits workers from disk/prompt/event; explicit serial override;
 *   demo_rec_record pre-grant validation & superseded take-request protection
 * - Browser E2E: Recording tab Workers selector initialized from Config recording.workers, live
 *   update on config.changed, headed disable, take-request persistence, 1.0× parallel badge,
 *   Activity concurrent segments + snapshot-then-notice preservation, and zero horizontal overflow
 *   at 1400 px & 900 px in Macchiato & Latte
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { registerRecordTool } from "../src/tools/record.ts";
import { readInputs } from "../src/workdir/inputs.ts";
import {
  TAKE_REQUEST_TTL_MS,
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

test("S6b take-request: strict checkWorkers, TTL expiry, and persistence round-trip", () => {
  assert.equal(checkWorkers(undefined), undefined);
  assert.equal(checkWorkers(1), 1);
  assert.equal(checkWorkers(4), 4);
  assert.equal(checkWorkers("3"), 3);
  for (const bad of [0, 5, 2.5, "abc", true, false, [2], { workers: 2 }]) {
    assert.throws(() => checkWorkers(bad), /"workers" must be a whole number from 1 to 4/);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6b-tr-"));
  try {
    const t0 = new Date("2026-12-15T15:00:00.000Z");
    writeTakeRequest(dir, { storyboard: 2, headed: false, workers: 3 }, t0);
    const fresh = readTakeRequest(dir, 2, { now: t0.getTime() + 60_000 });
    assert.equal(fresh?.workers, 3);
    assert.equal(fresh?.headed, false);
    assert.equal(readTakeRequest(dir, 1, { now: t0.getTime() + 1000 }), undefined);

    // Expired request (> 15 min TTL) is ignored so abandoned overrides never leak into later takes
    assert.equal(
      readTakeRequest(dir, 2, { now: t0.getTime() + TAKE_REQUEST_TTL_MS + 1000 }),
      undefined,
      "expired take-request.json is ignored",
    );
    clearTakeRequest(dir);
    assert.equal(readTakeRequest(dir, 2, { now: t0.getTime() + 1000 }), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("S6b /api/rerecord & demo_rec_record: invalid input has zero side effects, headed omits workers, and superseded requests are protected", async () => {
  const seed = seedPanelProject();
  const sentToAgent: string[] = [];
  const busEvents: { type: string; data: Record<string, unknown> }[] = [];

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
        settleMaxMs: 2500,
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
  rt.bus.subscribe((e) =>
    busEvents.push({ type: e.type, data: (e.data ?? {}) as Record<string, unknown> }),
  );
  const panel = await rt.ensurePanel();
  const headers = {
    authorization: `Bearer ${panel.token}`,
    "content-type": "application/json",
  };

  try {
    const inputsBefore = readInputs(seed.dir).length;

    // 1. Invalid workers=9 returns 400 with ZERO side effects (no grant, no file, no input log, no notify)
    const badRes = await fetch(`http://127.0.0.1:${panel.port}/api/rerecord`, {
      method: "POST",
      headers,
      body: JSON.stringify({ storyboard: 1, workers: 9 }),
    });
    assert.equal(badRes.status, 400);
    assert.equal(
      rt.grants.has("take", seed.slug, "storyboard:1"),
      false,
      "no grant issued on invalid workers",
    );
    assert.equal(
      readTakeRequest(seed.dir),
      undefined,
      "no take-request written on invalid workers",
    );
    assert.equal(readInputs(seed.dir).length, inputsBefore, "no input logged on invalid workers");
    assert.equal(sentToAgent.length, 0, "no Director notification on invalid workers");

    // 2. headed: true + workers: 3 omits workers from disk, prompt, and recording.requested event
    const headedRes = await fetch(`http://127.0.0.1:${panel.port}/api/rerecord`, {
      method: "POST",
      headers,
      body: JSON.stringify({ storyboard: 1, headed: true, workers: 3 }),
    });
    assert.equal(headedRes.status, 200);
    const headedReq = readTakeRequest(seed.dir, 1);
    assert.equal(headedReq?.headed, true);
    assert.equal(headedReq?.workers, undefined, "headed request omits workers on disk");
    assert.doesNotMatch(sentToAgent.at(-1) ?? "", /workers=/, "headed prompt omits workers=");
    const headedEv = busEvents.filter((e) => e.type === "recording.requested").at(-1);
    assert.equal(headedEv?.data.workers, undefined, "headed event omits workers");

    // 3. Explicit serial workers: 1 overriding Config workers=2 records "(1 serial worker)", workers: 1 in event, and workers=1 in prompt
    const serialRes = await fetch(`http://127.0.0.1:${panel.port}/api/rerecord`, {
      method: "POST",
      headers,
      body: JSON.stringify({ storyboard: 1, headed: false, workers: 1 }),
    });
    assert.equal(serialRes.status, 200);
    assert.equal(readTakeRequest(seed.dir, 1)?.workers, 1);
    assert.match(sentToAgent.at(-1) ?? "", /1 SERIAL WORKER/);
    assert.match(sentToAgent.at(-1) ?? "", /workers=1/);
    assert.match(readInputs(seed.dir).at(-1)?.text ?? "", /\(1 serial worker\)/);
    assert.equal(busEvents.filter((e) => e.type === "recording.requested").at(-1)?.data.workers, 1);

    // 4. demo_rec_record rejects invalid workers BEFORE consuming grant, AND protects a superseded take-request!
    let recordTool:
      | { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }
      | undefined;
    registerRecordTool(
      {
        registerTool: (t: {
          execute: (id: string, params: Record<string, unknown>) => Promise<unknown>;
        }) => {
          recordTool = t;
        },
      } as never,
      rt,
    );
    assert.ok(recordTool);

    await assert.rejects(
      () =>
        recordTool?.execute("1", {
          action: "start",
          storyboard: 1,
          workers: 9,
        }) as Promise<unknown>,
      /whole number from 1 to 4/,
    );
    assert.equal(
      rt.grants.has("take", seed.slug, "storyboard:1"),
      true,
      "grant stayed intact after invalid workers rejection",
    );

    // Simulate a newer /api/rerecord arriving DURING async closeDiscovery() inside demo_rec_record
    const origClose = rt.closeDiscovery.bind(rt);
    rt.closeDiscovery = async () => {
      await origClose();
      writeTakeRequest(
        seed.dir,
        { storyboard: 1, headed: false, workers: 4 },
        new Date(Date.now() + 5000),
      );
    };
    await assert.rejects(
      () => recordTool?.execute("2", { action: "start", storyboard: 1 }) as Promise<unknown>,
      /newer take request arrived/,
    );
    assert.equal(
      rt.grants.has("take", seed.slug, "storyboard:1"),
      true,
      "superseded start did NOT consume the newer grant",
    );
    assert.equal(
      readTakeRequest(seed.dir, 1)?.workers,
      4,
      "superseded start did NOT delete the newer take-request.json",
    );

    // Also test a newer default-serial /api/rerecord that CLEARS take-request.json during closeDiscovery()
    rt.closeDiscovery = async () => {
      await origClose();
      clearTakeRequest(seed.dir);
    };
    await assert.rejects(
      () =>
        recordTool?.execute("3", {
          action: "start",
          storyboard: 1,
          workers: 4,
        }) as Promise<unknown>,
      /newer take request arrived/,
    );
    assert.equal(
      rt.grants.has("take", seed.slug, "storyboard:1"),
      true,
      "superseded start did NOT consume the replacement grant when a newer default-serial request cleared take-request.json",
    );
  } finally {
    await rt.shutdown();
    fs.rmSync(seed.root, { recursive: true, force: true });
  }
});

test(
  "S6b panel E2E: live config.changed update, 1.0x badge, headed disable, take-request persistence, snapshot->notice preservation & overflow",
  { skip: !browserType && "needs Playwright Chromium", timeout: 150_000 },
  async () => {
    process.env.DEMO_REC_NO_OPEN = "1";
    const seed = seedPanelProject();
    const sentToAgent: string[] = [];

    // Annotate seeded take-001 with parallel speedup === 1.0 to verify 1.0× renders!
    const take1MetaPath = path.join(seed.dir, "takes", "take-001", "take.json");
    if (fs.existsSync(take1MetaPath)) {
      const m = JSON.parse(fs.readFileSync(take1MetaPath, "utf8")) as Record<string, unknown>;
      m.parallel = {
        workers: 2,
        waves: 2,
        chains: 3,
        captureWallMs: 30_000,
        sumWorkerMs: 30_000,
        speedup: 1.0,
      };
      fs.writeFileSync(take1MetaPath, `${JSON.stringify(m, null, 2)}\n`);
    }

    let cfgWorkers = 2;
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
          workers: cfgWorkers,
          settleMaxMs: 2500,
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

      // 1. Parallel badge renders finite 1.0× speedup cleanly
      await page.waitForSelector("[data-parallel-badge]");
      assert.match(await page.locator("[data-parallel-badge]").innerText(), /2w · 1\.0×/);

      // 2. Untouched Workers select initializes to 2 AND updates live when Config changes 2 -> 1!
      assert.equal(await page.locator("[data-field=workers]").inputValue(), "2");
      cfgWorkers = 1;
      rt.getConfig(true);
      rt.bus.publish(
        "config.changed",
        { key: "recording.workers", before: 2, after: 1, message: "recording.workers: 2 → 1" },
        seed.slug,
      );
      await page.waitForFunction("document.querySelector('[data-field=workers]')?.value === '1'");

      // Checking headed disables Workers select and shows note; unchecking re-enables
      await page.check("[data-field=headed]");
      assert.equal(await page.locator("[data-field=workers]").isDisabled(), true);
      await page.waitForSelector("[data-workers-headed-note]");
      await page.uncheck("[data-field=headed]");
      assert.equal(await page.locator("[data-field=workers]").isDisabled(), false);

      // Pick 3 workers and submit
      await page.selectOption("[data-field=workers]", "3");
      await page.click("[data-request-take] button.ds-btn--primary");
      await page.waitForSelector(".modal.dialog [data-confirm]");
      await page.click(".modal.dialog [data-confirm]");
      await page.waitForSelector(".modal.dialog", { state: "detached" });
      await page.waitForSelector("[data-request-take] .flash");

      assert.equal(readTakeRequest(seed.dir)?.workers, 3);
      assert.ok(
        sentToAgent.some((m) => m.includes("3 PARALLEL WORKERS") && m.includes("workers=3")),
      );

      // 3. Activity drawer: snapshot followed by notice-only take.progress preserves segments, fraction & 3w title!
      await page.click(".ds-strip button[aria-controls=activity]");
      rt.bus.publish("take.started", { job: "record-1", message: "recording started" }, seed.slug);
      rt.bus.publish(
        "take.progress",
        {
          job: "record-1",
          message: "recording 2/3w",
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
      assert.equal(await page.locator("[data-row=take] .seg.current").count(), 2);

      // Follow with a notice-only take.progress -> must preserve 40%, 3w title, and 2 current segments!
      rt.bus.publish(
        "take.progress",
        { job: "record-1", message: "retrying scene 02-b cleanly" },
        seed.slug,
      );
      await page.waitForFunction(
        "document.querySelector('[data-row=take]')?.textContent?.includes('retrying scene 02-b cleanly')",
      );
      assert.match(await page.locator("[data-row=take] .prow-head").innerText(), /Recording · 3w/);
      assert.match(await page.locator("[data-row=take] .prow-head").innerText(), /40%/);
      assert.equal(await page.locator("[data-row=take] .seg.current").count(), 2);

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
