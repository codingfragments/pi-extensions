/**
 * Item 32 PR 2 (S6 Parallel discovery lanes — panel UI):
 * - Pure helpers: laneSnapshots (including 2 -> 3 sequential fanout, project.active & discovery.forgotten reset),
 *   stallOf suppressing stall > 60s during active fanout, checkLanes rejecting booleans/arrays
 * - Request override precedence in demo_rec_browser (Config=1 + req=2 allows; Config=3 + req=1 disables)
 * - Browser E2E: continuous 1..6 Lanes picker when Config=6, explicit 1 · serial pending notice,
 *   live lane cards before merge.json exists, Activity "Parallel discovery" row + real Cancel POST { kind: "lanes" },
 *   per-lane live thumbnails with live-updating enlarged modal & exact lane-1 focus restoration,
 *   Project thumbnail lightbox, post-fanout serial look replacing finished lane grid, persisted merge.json
 *   after reload, and zero horizontal overflow (page + drawer) at 1400 px & 900 px in Macchiato & Latte
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import extension from "../index.ts";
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

test("S6 panel pure helpers: 2->3 sequential fanout, project/forget reset, >60s stall suppression, strict checkLanes", () => {
  const t0 = "2026-12-15T14:00:00.000Z";
  const t1 = "2026-12-15T14:00:10.000Z";
  const t2 = "2026-12-15T14:00:20.000Z";

  // Full 2 -> 3 sequential fanout: fanout 1 runs lane-1 & lane-2 to completion, then fanout 2 allocates lane-3, lane-4, lane-5
  const seqEvs = [
    { seq: 1, at: t0, type: "discovery.opened", data: { session: "20261215-140000" } },
    {
      seq: 2,
      at: t0,
      type: "discovery.lanes-announced",
      data: {
        session: "20261215-140000",
        fanoutSeq: 1,
        laneCount: 2,
        model: "anthropic/claude-sonnet-4-5",
        areas: ["Home", "Settings"],
        lanes: [
          { lane: "lane-1", index: 1, area: "Home" },
          { lane: "lane-2", index: 2, area: "Settings" },
        ],
        perLaneBudget: { discoveryScreens: 6, discoveryActions: 15, discoveryMinutes: 5 },
      },
    },
    {
      seq: 3,
      at: t0,
      type: "discovery.lanes-finished",
      data: { session: "20261215-140000", fanoutSeq: 1, status: "done", message: "2 lanes done" },
    },
    {
      seq: 4,
      at: t1,
      type: "discovery.lanes-announced",
      data: {
        session: "20261215-140000",
        fanoutSeq: 2,
        laneCount: 3,
        model: "anthropic/claude-sonnet-4-5",
        areas: ["A", "B", "C"],
        lanes: [
          { lane: "lane-3", index: 3, area: "A" },
          { lane: "lane-4", index: 4, area: "B" },
          { lane: "lane-5", index: 5, area: "C" },
        ],
        perLaneBudget: { discoveryScreens: 8, discoveryActions: 20, discoveryMinutes: 5 },
      },
    },
    {
      seq: 5,
      at: t2,
      type: "discovery.lane-progress",
      data: {
        session: "20261215-140000",
        fanoutSeq: 2,
        lane: "lane-3",
        index: 3,
        area: "A",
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

  // Even 85s after latest lane-progress (> 60s STALL_MS), an active fanout NEVER triggers a false stall warning
  assert.equal(stallOf(seqEvs, Date.parse("2026-12-15T14:01:45.000Z")), null);

  const snap = laneSnapshots(seqEvs);
  assert.ok(snap);
  assert.equal(snap.running, true);
  assert.equal(snap.lanes.length, 3, "exact 3 lanes with zero phantom placeholders");
  assert.deepEqual(
    snap.lanes.map((l) => l.lane),
    ["lane-3", "lane-4", "lane-5"],
  );
  assert.equal(snap.lanes[0]?.screens, 2);

  // Project switch and Forget discovery both clear stale lane snapshots cleanly
  assert.equal(
    laneSnapshots([
      ...seqEvs,
      { seq: 4, at: t2, type: "project.active", data: { project: "other" } },
    ]),
    null,
  );
  assert.equal(
    laneSnapshots([...seqEvs, { seq: 4, at: t2, type: "discovery.forgotten", data: {} }]),
    null,
  );

  // Strict checkLanes rejects booleans, arrays, objects, out-of-range numbers
  assert.equal(checkLanes(undefined), undefined);
  assert.equal(checkLanes(3), 3);
  assert.equal(checkLanes("4"), 4);
  for (const bad of [0, 7, 2.5, "abc", true, false, [3], { lanes: 2 }]) {
    assert.throws(() => checkLanes(bad), /lanes must be a whole number from 1 to 6/);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-req-"));
  try {
    const req3 = addRequest(tmp, {
      mode: "start",
      budget: { discoveryScreens: 20, discoveryActions: 50, discoveryMinutes: 10 },
      preset: "standard",
      lanes: 3,
    });
    const msg3 = requestMessage(
      "[demo-panel · You]",
      { slug: "acme", name: "Acme", url: "https://acme.example" },
      req3,
      { sessions: 0, findings: 0 },
    );
    assert.match(msg3, /3 PARALLEL DISCOVERY LANES/);

    const req1 = addRequest(tmp, {
      mode: "start",
      budget: { discoveryScreens: 20, discoveryActions: 50, discoveryMinutes: 10 },
      preset: "standard",
      lanes: 1,
    });
    const msg1 = requestMessage(
      "[demo-panel · You]",
      { slug: "acme", name: "Acme", url: "https://acme.example" },
      req1,
      { sessions: 0, findings: 0 },
    );
    assert.match(msg1, /serial discovery \(1 lane\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  "S6 demo_rec_browser request-override precedence: Config=1 + req=2 allows; Config=3 + req=1 disables",
  { skip: !browserType && "needs Playwright Chromium", timeout: 90_000 },
  async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<h1>Hi</h1>");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const appUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-ovr-"));
    const cfgFile = path.join(root, "config.json");
    fs.writeFileSync(cfgFile, JSON.stringify({ root, discovery: { lanes: 1 } }));
    const prevCfg = process.env.DEMO_REC_CONFIG;
    process.env.DEMO_REC_CONFIG = cfgFile;

    const tools = new Map<
      string,
      { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }
    >();
    const handlers = new Map<string, () => Promise<void> | void>();
    const pi = {
      on: (name: string, fn: () => Promise<void> | void) => handlers.set(name, fn),
      registerTool: (t: {
        name: string;
        execute: (id: string, params: Record<string, unknown>) => Promise<unknown>;
      }) => tools.set(t.name, t),
      registerCommand: () => {},
      registerMessageRenderer: () => {},
      sendUserMessage: () => {},
      sendMessage: () => {},
      appendEntry: () => {},
    };

    try {
      extension(pi as never);
      const projTool = tools.get("demo_rec_project");
      const browserTool = tools.get("demo_rec_browser");
      const cfgTool = tools.get("demo_rec_config");
      assert.ok(projTool && browserTool && cfgTool);

      await projTool.execute("1", {
        action: "create",
        project: "ovr-proj",
        app_name: "OvrApp",
        app_url: appUrl,
      });
      const projDir = path.join(root, "projects", "ovr-proj");

      // Case A: Config lanes=1, but Start Discovery request picked lanes=2 -> bypasses opt-in refusal (reaches model-access check)
      addRequest(projDir, {
        mode: "start",
        budget: { discoveryScreens: 10, discoveryActions: 20, discoveryMinutes: 5 },
        preset: "standard",
        lanes: 2,
      });
      await browserTool.execute("2", { action: "open" });
      await assert.rejects(
        () =>
          browserTool.execute("3", {
            action: "fanout",
            lanes: [
              { area: "A", goal: "A" },
              { area: "B", goal: "B" },
            ],
          }),
        /model access isn't available yet/,
        "req lanes=2 overrode Config lanes=1 and passed opt-in gate",
      );
      await assert.rejects(
        () =>
          browserTool.execute("4", {
            action: "fanout",
            lanes: [
              { area: "A", goal: "A" },
              { area: "B", goal: "B" },
              { area: "C", goal: "C" },
            ],
          }),
        /Start discovery request is capped at 2/,
      );
      await browserTool.execute("5", { action: "close" });

      // Case B: Config lanes=3, but Start Discovery request explicitly picked lanes=1 (serial) -> fanout refused!
      await cfgTool.execute("6", {
        action: "set",
        key: "discovery.lanes",
        value: "3",
        confirm: true,
      });
      addRequest(projDir, {
        mode: "start",
        budget: { discoveryScreens: 10, discoveryActions: 20, discoveryMinutes: 5 },
        preset: "standard",
        lanes: 1,
      });
      await browserTool.execute("7", { action: "open" });
      await assert.rejects(
        () =>
          browserTool.execute("8", {
            action: "fanout",
            lanes: [
              { area: "A", goal: "A" },
              { area: "B", goal: "B" },
            ],
          }),
        /disabled for this run \(Start discovery selected 1 · serial\)/,
      );
      await browserTool.execute("9", { action: "close" });
    } finally {
      await handlers.get("session_shutdown")?.();
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
      if (prevCfg === undefined) Reflect.deleteProperty(process.env, "DEMO_REC_CONFIG");
      else process.env.DEMO_REC_CONFIG = prevCfg;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "S6 panel E2E: continuous 1..6 picker, serial pending notice, live cards before merge.json, Cancel POST, lightbox, post-fanout serial preview & overflow",
  { skip: !browserType && "needs Playwright Chromium", timeout: 150_000 },
  async () => {
    process.env.DEMO_REC_NO_OPEN = "1";
    const seed = seedPanelProject();
    const sentToAgent: string[] = [];

    // Seed with Config defaultLanes = 6 to prove continuous 1..6 range (including 5!)
    const rt = new Runtime(
      () => ({
        ...resolveConfig({ env: { DEMO_REC_CONFIG: path.join(seed.root, "none.json") } }),
        root: seed.root,
        panelPort: 0,
        discovery: {
          lanes: 6,
          heartbeatSec: 0,
          callTimeoutSec: 25,
          browserLog: false,
          browserMemoryMb: 2048,
          settleMaxMs: 2500,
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

      await page.goto(`${panel.url}#/project?group=discovery`);
      await page.waitForSelector(".ds-discovery");

      // 1. Open Start/Enhance modal: verify continuous 1..6 choices (including 5!) and check modal overflow at 900px
      const openBtn =
        (await page.locator("[data-act=enhance-discovery]").count()) > 0
          ? "[data-act=enhance-discovery]"
          : "[data-act=start-discovery]";
      await page.click(openBtn);
      await page.waitForSelector("[data-lanes='6']");
      assert.deepEqual(
        await page
          .locator("[data-lanes]")
          .evaluateAll((els) => els.map((e) => e.getAttribute("data-lanes"))),
        ["1", "2", "3", "4", "5", "6"],
        "continuous 1..6 range rendered when Config discovery.lanes = 6",
      );
      for (const width of [1400, 900]) {
        await page.setViewportSize({ width, height: 900 });
        const check = (await page.evaluate(`(() => {
          const body = document.querySelector(".modal-body");
          return {
            hasBody: Boolean(body),
            docOver: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            bodyOver: body ? body.scrollWidth > body.clientWidth : true,
          };
        })()`)) as { hasBody: boolean; docOver: boolean; bodyOver: boolean };
        assert.equal(check.hasBody, true, `.modal-body exists at ${width}px`);
        assert.equal(check.docOver, false, `document does not overflow at ${width}px`);
        assert.equal(
          check.bodyOver,
          false,
          `.modal-body scrollWidth <= clientWidth with 6-lane picker at ${width}px`,
        );
      }
      await page.setViewportSize({ width: 1400, height: 900 });

      // Pick explicit 1 · Serial override and verify pending notice shows "1 lane · serial"
      await page.click("[data-lanes='1']");
      await page.click("[data-act=ask-discovery]");
      await page.waitForSelector("[data-pending]");
      assert.match(await page.locator("[data-pending]").innerText(), /1 lane · serial/);
      assert.ok(sentToAgent.some((m) => m.includes("serial discovery (1 lane)")));

      // 2. Write session.json + lane JPEGs (NO merge.json yet!) and stream live lane events
      const appSlug = rt.activeProject()?.app.slug as string;
      const appPath = appDir(seed.root, appSlug);
      const sessionId = "20261215-140000";
      const screensDir = path.join(appPath, "discovery", sessionId, "screens");
      const lanesDir = path.join(appPath, "discovery", sessionId, "lanes");
      fs.mkdirSync(screensDir, { recursive: true });
      for (const f of ["l1-s001.jpg", "l1-s002.jpg", "l2-s001.jpg", "l3-s001.jpg", "s009.jpg"]) {
        fs.writeFileSync(path.join(screensDir, f), TINY_JPEG);
      }
      fs.writeFileSync(
        path.join(appPath, "discovery", sessionId, "session.json"),
        JSON.stringify({
          id: sessionId,
          startedAt: "2026-12-15T14:00:00.000Z",
          budgets: { discoveryScreens: 20, discoveryActions: 60, discoveryMinutes: 10 },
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
          lanes: [
            { lane: "lane-1", index: 1, area: "Analytics" },
            { lane: "lane-2", index: 2, area: "Billing" },
            { lane: "lane-3", index: 3, area: "Team" },
          ],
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
            note: `live-note-${idx}`,
            message: `lane-${idx} (${area}) · running · 1/6 screens`,
          },
          seed.slug,
        );
      }

      // Live lane cards render on Project -> Discovery BEFORE merge.json exists on disk
      await page.waitForSelector("[data-discovery-lanes] [data-lane=lane-1]");
      assert.match(await page.locator("[data-lane=lane-1]").innerText(), /live-note-1/);
      // Click Project lane thumbnail lightbox and close with Escape
      await page.click("[data-lane=lane-1] [data-act=enlarge-lane]");
      await page.waitForSelector("[data-lane-big]");
      await page.keyboard.press("Escape");
      await page.waitForSelector("[data-lane-big]", { state: "detached" });

      // Open Activity drawer, verify Parallel discovery row + 3 live previews + zero drawer/page overflow at 1400 & 900px
      await page.click(".ds-strip button[aria-controls=activity]");
      await page.waitForSelector("[data-row=lanes]");
      await page.waitForSelector("[data-lane-previews]");
      assert.equal(await page.locator("[data-lane-preview]").count(), 3);

      for (const width of [1400, 900]) {
        await page.setViewportSize({ width, height: 900 });
        for (const theme of ["macchiato", "latte"]) {
          await page.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
          const overflow = (await page.evaluate(
            `document.documentElement.scrollWidth > document.documentElement.clientWidth || (document.querySelector('#activity')?.scrollWidth ?? 0) > (document.querySelector('#activity')?.clientWidth ?? 0) + 1`,
          )) as boolean;
          assert.equal(
            overflow,
            false,
            `no page or drawer overflow while lanes active at ${width}px (${theme})`,
          );
        }
      }
      await page.setViewportSize({ width: 1400, height: 900 });

      // Verify Cancel button actually POSTs /api/job-cancel with { kind: "lanes" }
      let cancelBody: Record<string, unknown> | null = null;
      await page.route("**/api/job-cancel", async (route) => {
        cancelBody = route.request().postDataJSON() as Record<string, unknown>;
        await route.continue();
      });
      await page.click("[data-row=lanes] [data-stop=lanes]");
      await page.waitForTimeout(100);
      assert.deepEqual(cancelBody, { kind: "lanes" }, "Cancel button POSTed { kind: 'lanes' }");

      // Click lane-1 preview -> enlarged live modal updates live when l1-s002 arrives -> Escape restores focus to exact lane-1 button
      await page.click("[data-lane-preview=lane-1] [data-act=enlarge-lane-preview]");
      await page.waitForSelector("[data-live-big]");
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
          note: "live-updated",
          message: "lane-1 (Analytics) · running · 2/6 screens",
        },
        seed.slug,
      );
      await page.waitForFunction(
        "document.querySelector('[data-live-big]')?.textContent?.includes('l1-s002')",
      );
      await page.keyboard.press("Escape");
      await page.waitForSelector("[data-live-big]", { state: "detached" });
      assert.equal(
        await page.evaluate("document.activeElement?.dataset?.laneOpener"),
        "lane-1",
        "Escape restores focus to exact lane-1 opener",
      );

      // 3. Finish fanout, then publish a post-fanout serial discovery.look -> FramePreview switches to serial frame!
      fs.mkdirSync(lanesDir, { recursive: true });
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
      rt.bus.publish(
        "discovery.look",
        {
          screen: `${sessionId}/s009`,
          url: "http://127.0.0.1/checkout",
          title: "Serial Checkout Follow-up",
          media: `discovery/${sessionId}/screens/s009.jpg`,
          message: `look ${sessionId}/s009`,
        },
        seed.slug,
      );
      await page.waitForSelector("[data-lane-previews]", { state: "detached" });
      await page.waitForFunction(
        "document.querySelector('#activity')?.textContent?.includes('Serial Checkout Follow-up')",
      );

      // 4. Reload verifies persisted merge.json cards render with blocked count
      await page.reload();
      await page.waitForSelector("[data-discovery-lanes] [data-lane=lane-2]");
      assert.match(await page.locator("[data-lane=lane-2]").innerText(), /1 blocked/);

      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await rt.shutdown();
      fs.rmSync(seed.root, { recursive: true, force: true });
    }
  },
);
