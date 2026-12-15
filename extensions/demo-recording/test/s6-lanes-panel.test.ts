/**
 * Item 32 PR 2 (S6 Parallel discovery lanes — panel UI):
 * - Pure helpers: laneSnapshots (including sequential fanouts & reset on discovery.opened),
 *   stallOf treating lane progress as active, DiscoveryRequest.lanes validation & prompt wording
 * - Browser E2E: Start Discovery Lanes picker (1..4), pending notice & Director message,
 *   Activity drawer "Parallel discovery" row + Cancel button + per-lane live thumbnails with
 *   enlarged live-updating modal & focus restoration, Project -> Discovery lane cards (live &
 *   persisted across reload), and zero horizontal overflow at 1400 px & 900 px (Macchiato & Latte)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { addRequest, checkLanes, requestMessage } from "../src/discovery/requests.ts";
import { laneSnapshots, stallOf } from "../src/panel/public/discovery-core.js";
import { Runtime } from "../src/runtime.ts";
import { appDir } from "../src/workdir/layout.ts";
import { seedPanelProject } from "./helpers/panel-seed.ts";

// Minimal valid 1x1 JPEG
const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

async function chromium() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const browserType = await chromium();

test("S6 panel pure helpers: laneSnapshots, stallOf activity, and DiscoveryRequest.lanes", () => {
  const t0 = "2026-12-15T14:00:00.000Z";
  const t1 = "2026-12-15T14:00:30.000Z";
  const t2 = "2026-12-15T14:00:50.000Z";

  // Lane progress keeps stallOf from falsely reporting a quiet session
  const evs = [
    { seq: 1, at: t0, type: "discovery.opened", data: { session: "20261215-140000" } },
    {
      seq: 2,
      at: t1,
      type: "discovery.lanes-announced",
      data: {
        session: "20261215-140000",
        fanoutSeq: 2,
        laneCount: 2,
        model: "anthropic/claude-sonnet-4-5",
        areas: ["Analytics", "Billing"],
        perLaneBudget: { discoveryScreens: 8, discoveryActions: 20, discoveryMinutes: 5 },
      },
    },
    {
      seq: 3,
      at: t2,
      type: "discovery.lane-progress",
      data: {
        session: "20261215-140000",
        fanoutSeq: 2,
        lane: "lane-3",
        index: 3,
        area: "Analytics",
        status: "running",
        screens: 2,
        maxScreens: 8,
        actions: 1,
        maxActions: 20,
        findings: 1,
        latestScreen: "20261215-140000/l3-s002",
        latestMedia: "discovery/20261215-140000/screens/l3-s002.jpg",
        note: "look l3-s002",
      },
    },
  ];

  // 70s after open, but only 20s after lane-progress -> NOT stalled
  assert.equal(stallOf(evs, Date.parse("2026-12-15T14:01:10.000Z")), null);

  const snap = laneSnapshots(evs);
  assert.ok(snap);
  assert.equal(snap.running, true);
  assert.equal(snap.lanes.length, 2, "sequential lane-3 replaced placeholder lane-1 for Analytics");
  const analytics = snap.lanes.find((l) => l.area === "Analytics");
  assert.equal(analytics?.lane, "lane-3");
  assert.equal(analytics?.screens, 2);
  assert.equal(analytics?.latestMedia, "discovery/20261215-140000/screens/l3-s002.jpg");

  // Finish transitions running lanes to done
  const doneSnap = laneSnapshots([
    ...evs,
    {
      seq: 4,
      at: t2,
      type: "discovery.lanes-finished",
      data: { session: "20261215-140000", status: "done", message: "2 lanes done" },
    },
  ]);
  assert.equal(doneSnap?.running, false);
  assert.equal(doneSnap?.status, "done");
  assert.ok(doneSnap?.lanes.every((l) => l.status === "done"));

  // A fresh discovery.opened clears old lane state
  assert.equal(
    laneSnapshots([...evs, { seq: 5, at: t2, type: "discovery.opened", data: { session: "new" } }]),
    null,
  );

  // checkLanes validation & requestMessage wording
  assert.equal(checkLanes(undefined), undefined);
  assert.equal(checkLanes(3), 3);
  for (const bad of [0, 7, 2.5, "abc"]) {
    assert.throws(() => checkLanes(bad), /lanes must be a whole number from 1 to 6/);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-req-"));
  try {
    const req = addRequest(tmp, {
      mode: "start",
      budget: { discoveryScreens: 20, discoveryActions: 50, discoveryMinutes: 10 },
      preset: "standard",
      lanes: 3,
    });
    assert.equal(req.lanes, 3);
    const msg = requestMessage(
      "[demo-panel · You]",
      { slug: "acme", name: "Acme", url: "https://acme.example" },
      req,
      { sessions: 0, findings: 0 },
    );
    assert.match(msg, /3 PARALLEL DISCOVERY LANES/);
    assert.match(msg, /action="fanout"/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  "S6 panel E2E: Start Discovery Lanes picker, Activity per-lane progress & live previews, persisted cards, and responsive layout",
  { skip: !browserType && "needs Playwright Chromium", timeout: 150_000 },
  async () => {
    process.env.DEMO_REC_NO_OPEN = "1";
    const seed = seedPanelProject();
    const sentToAgent: string[] = [];

    const rt = new Runtime(
      () => ({
        ...resolveConfig({ env: { DEMO_REC_CONFIG: path.join(seed.root, "none.json") } }),
        root: seed.root,
        panelPort: 0,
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

      await page.goto(`${panel.url}#/project?group=discovery`);
      await page.waitForSelector(".ds-discovery");

      // 1. Open Enhance/Start Discovery modal, pick 3 lanes, and submit
      const openBtn =
        (await page.locator("[data-act=enhance-discovery]").count()) > 0
          ? "[data-act=enhance-discovery]"
          : "[data-act=start-discovery]";
      await page.click(openBtn);
      await page.waitForSelector("[data-lanes='3']");
      assert.equal(
        await page.locator("[data-lanes='1']").getAttribute("aria-pressed"),
        "true",
        "defaults to Config discovery.lanes (1)",
      );
      await page.click("[data-lanes='3']");
      assert.equal(await page.locator("[data-lanes='3']").getAttribute("aria-pressed"), "true");
      await page.click("[data-act=ask-discovery]");
      await page.waitForSelector("[data-pending]");
      assert.match(
        await page.locator("[data-pending]").innerText(),
        /3 parallel lanes/,
        "pending notice displays chosen parallel lane count",
      );
      assert.ok(
        sentToAgent.some((m) => m.includes("3 PARALLEL DISCOVERY LANES")),
        "Director prompt received the 3-lane choice",
      );

      // 2. Write real lane JPEGs + persisted merge.json for the latest session and stream live lane events
      const appSlug = rt.activeProject()?.app.slug as string;
      const appPath = appDir(seed.root, appSlug);
      const sessionId = "20261215-140000";
      const screensDir = path.join(appPath, "discovery", sessionId, "screens");
      const lanesDir = path.join(appPath, "discovery", sessionId, "lanes");
      fs.mkdirSync(screensDir, { recursive: true });
      fs.mkdirSync(lanesDir, { recursive: true });
      for (const f of ["l1-s001.jpg", "l1-s002.jpg", "l2-s001.jpg", "l3-s001.jpg"]) {
        fs.writeFileSync(path.join(screensDir, f), TINY_JPEG);
      }
      fs.writeFileSync(
        path.join(appPath, "discovery", sessionId, "session.json"),
        JSON.stringify({
          id: sessionId,
          startedAt: "2026-12-15T14:00:00.000Z",
          closedAt: "2026-12-15T14:01:00.000Z",
          budgets: { discoveryScreens: 20, discoveryActions: 60, discoveryMinutes: 10 },
          usage: { screens: 4, actions: 4, minutes: 1 },
          exhausted: false,
        }),
      );
      fs.writeFileSync(
        path.join(lanesDir, "merge.json"),
        JSON.stringify({
          sessionId,
          fanoutSeq: 1,
          model: "anthropic/claude-sonnet-4-5",
          status: "done",
          laneCount: 3,
          lanes: [
            {
              lane: "lane-1",
              area: "Analytics",
              status: "done",
              screens: [`${sessionId}/l1-s002`],
              findings: 2,
              blockedActions: 0,
              summary: "Analytics checked",
            },
            {
              lane: "lane-2",
              area: "Billing",
              status: "done",
              screens: [`${sessionId}/l2-s001`],
              findings: 1,
              blockedActions: 1,
              summary: "Billing checked",
            },
            {
              lane: "lane-3",
              area: "Team",
              status: "done",
              screens: [`${sessionId}/l3-s001`],
              findings: 1,
              blockedActions: 0,
              summary: "Team checked",
            },
          ],
        }),
      );

      rt.bus.publish(
        "discovery.opened",
        { session: sessionId, url: "http://127.0.0.1/", message: `discovery ${sessionId} opened` },
        seed.slug,
      );
      rt.bus.publish(
        "discovery.lanes-announced",
        {
          session: sessionId,
          fanoutSeq: 1,
          laneCount: 3,
          model: "anthropic/claude-sonnet-4-5",
          areas: ["Analytics", "Billing", "Team"],
          perLaneBudget: { discoveryScreens: 6, discoveryActions: 15, discoveryMinutes: 5 },
          message: "started 3 read-only discovery lanes",
        },
        seed.slug,
      );
      for (const [idx, area] of [
        [1, "Analytics"],
        [2, "Billing"],
        [3, "Team"],
      ] as const) {
        rt.bus.publish(
          "discovery.lane-progress",
          {
            session: sessionId,
            fanoutSeq: 1,
            lane: `lane-${idx}`,
            index: idx,
            area,
            status: "running",
            screens: 1,
            maxScreens: 6,
            actions: 1,
            maxActions: 15,
            findings: idx,
            latestScreen: `${sessionId}/l${idx}-s001`,
            latestMedia: `discovery/${sessionId}/screens/l${idx}-s001.jpg`,
            note: `look ${sessionId}/l${idx}-s001`,
            message: `lane-${idx} (${area}) · running · 1/6 screens`,
          },
          seed.slug,
        );
      }

      // Open Activity drawer and verify Parallel discovery row + Cancel button + 3 live lane previews
      await page.click(".ds-strip button[aria-controls=activity]");
      await page.waitForSelector("[data-row=lanes]");
      assert.equal(await page.locator("[data-row=lanes] [data-stop=lanes]").count(), 1);
      await page.waitForSelector("[data-lane-previews]");
      assert.equal(await page.locator("[data-lane-preview]").count(), 3);

      // Click lane-1 preview to open the enlarged live modal, push a newer frame, and confirm it updates live
      await page.click("[data-lane-preview=lane-1] [data-act=enlarge-lane-preview]");
      await page.waitForSelector("[data-live-big]");
      assert.match(await page.locator("[data-live-big]").innerText(), /l1-s001/);

      rt.bus.publish(
        "discovery.lane-progress",
        {
          session: sessionId,
          fanoutSeq: 1,
          lane: "lane-1",
          index: 1,
          area: "Analytics",
          status: "running",
          screens: 2,
          maxScreens: 6,
          actions: 2,
          maxActions: 15,
          findings: 2,
          latestScreen: `${sessionId}/l1-s002`,
          latestMedia: `discovery/${sessionId}/screens/l1-s002.jpg`,
          note: `look ${sessionId}/l1-s002`,
          message: "lane-1 (Analytics) · running · 2/6 screens",
        },
        seed.slug,
      );
      await page.waitForFunction(
        "document.querySelector('[data-live-big]')?.textContent?.includes('l1-s002')",
      );

      // Escape closes enlarged modal and restores focus to the lane-1 preview button
      await page.keyboard.press("Escape");
      await page.waitForSelector("[data-live-big]", { state: "detached" });
      assert.equal(
        await page.evaluate("document.activeElement?.dataset?.act"),
        "enlarge-lane-preview",
        "Escape restores focus to the lane preview opener",
      );

      // Project -> Discovery shows the 3 live lane cards too
      await page.waitForSelector("[data-discovery-lanes]");
      assert.equal(await page.locator("[data-discovery-lanes] [data-lane]").count(), 3);

      // Finish lanes & reload: verifies persisted merge.json lane cards (including blockedActions) render cleanly
      rt.bus.publish(
        "discovery.lanes-finished",
        {
          session: sessionId,
          fanoutSeq: 1,
          laneCount: 3,
          failedLanes: 0,
          status: "done",
          model: "anthropic/claude-sonnet-4-5",
          wallMs: 2500,
          sumLaneMs: 6000,
          speedup: 2.4,
          findings: 4,
          dedupedCount: 0,
          cancelled: false,
          message: "parallel discovery #1 (3 lanes) done in 2.5s · 4 finding(s)",
        },
        seed.slug,
      );
      await page.reload();
      await page.waitForSelector("[data-discovery-lanes] [data-lane=lane-2]");
      assert.match(await page.locator("[data-lane=lane-2]").innerText(), /1 blocked/);

      // Check zero horizontal overflow at 1400 px and 900 px in Macchiato & Latte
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
