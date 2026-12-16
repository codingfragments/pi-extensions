/**
 * Item 38 PR 2 — Panel API, Project tab Onboard & Autopilot UI, live top-bar Stop banner,
 * and Autopilot draft stage provenance badge E2E tests.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { autoAdvanceStage, readAutopilotLease } from "../src/autopilot/lease.ts";
import { defaultConfig } from "../src/config.ts";
import { ROUTE_COST } from "../src/panel/cost.ts";
import { Runtime } from "../src/runtime.ts";
import { writeStoryboard } from "../src/storyboard/store.ts";
import { ensureProject } from "../src/workdir/layout.ts";

async function chromium() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const browserType = await chromium();

test("Item 38 PR 2: cost classification for onboard-start, autopilot-start, autopilot-stop", () => {
  assert.deepEqual(ROUTE_COST["onboard-start"], ["turn"]);
  assert.deepEqual(ROUTE_COST["autopilot-start"], ["turn"]);
  assert.deepEqual(ROUTE_COST["autopilot-stop"], ["none"]);
});

test(
  "Item 38 PR 2: panel API validation & Chromium E2E (Onboard & Autopilot UI, live banner, Autopilot draft badge & Stop)",
  { timeout: 90_000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-ap-panel-"));
    const cfg = defaultConfig(root);
    cfg.root = root;
    cfg.panelPort = 0;
    const proj = ensureProject(root, {
      project: "ap-ui-demo",
      appName: "PulseApp",
      appUrl: "http://127.0.0.1:9000",
    });
    writeStoryboard(
      proj.dir,
      `version: 1\nstart_url: "/"\nscenes:\n  - id: 01-home\n    title: "Home"\n    steps:\n      - do: goto\n        url: "/"\n`,
    );

    const notified: string[] = [];
    const rt = new Runtime(() => cfg, {
      sendUserMessage: (text) => notified.push(text),
    });
    rt.setActiveProject(proj.slug);
    let browser: import("playwright").Browser | undefined;

    try {
      const panel = await rt.ensurePanel();
      const base = `http://127.0.0.1:${panel.port}`;
      const auth = { authorization: `Bearer ${panel.token}`, "content-type": "application/json" };

      // 1. GET /api/autopilot returns defaults & null lease/recon initially
      const initRes = await fetch(`${base}/api/autopilot`, { headers: auth });
      assert.equal(initRes.status, 200);
      const initJson = (await initRes.json()) as {
        project: string;
        defaults: {
          reconMaxMin: number;
          defaultWallMin: number;
          maxAutoHeals: number;
          maxQaFixPasses: number;
        };
        lease: unknown;
      };
      assert.equal(initJson.project, proj.slug);
      assert.equal(initJson.defaults.reconMaxMin, 5);
      assert.equal(initJson.defaults.maxAutoHeals, 3);
      assert.equal(initJson.defaults.maxQaFixPasses, 2);
      assert.equal(initJson.lease, null);

      // 2. Strict validation on POST /api/autopilot-start & POST /api/onboard-start
      for (const bad of [
        {}, // missing project slug
        { project: "wrong-slug", maxWallMin: 30 },
        { project: proj.slug, maxWallMin: 2 }, // < 5
        { project: proj.slug, maxAutoHeals: 9 }, // > 5
      ]) {
        const res = await fetch(`${base}/api/autopilot-start`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify(bad),
        });
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
      }
      const badOnboard = await fetch(`${base}/api/onboard-start`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, maxMin: 99 }),
      });
      assert.equal(badOnboard.status, 400);

      // 3. Valid POST /api/onboard-start triggers Director onboarding prompt
      const obRes = await fetch(`${base}/api/onboard-start`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          project: proj.slug,
          maxMin: 5,
          sourcesOnly: true,
          notes: "Focus on alerts",
        }),
      });
      assert.equal(obRes.status, 200);
      assert.ok(notified.some((m) => m.includes("demo-onboard") && m.includes("Focus on alerts")));

      // 4. Chromium E2E: Grant Autopilot via Project tab modal -> live banner appears -> Autopilot draft badge on Storyboard -> Stop banner revokes lease!
      if (browserType) {
        browser = await browserType.launch({ headless: true });
        const page = await browser.newPage({ viewport: { width: 1400, height: 850 } });
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.message));

        await page.goto(`${panel.url}#/project?group=autopilot`);
        await page.waitForSelector('button[data-act="open-autopilot-modal"]');
        assert.equal(
          await page.locator("[data-autopilot-banner]").count(),
          0,
          "no banner when off",
        );

        // Open Start Autopilot confirmation modal and grant lease
        await page.click('button[data-act="open-autopilot-modal"]');
        await page.waitForSelector("[data-autopilot-modal]");
        await page.selectOption('select[data-field="ap-wall-min"]', "30");
        await page.click('button[data-act="confirm-autopilot"]');

        // Live top-bar Autopilot banner appears immediately!
        await page.waitForSelector("[data-autopilot-banner]");
        const liveLease = readAutopilotLease(proj.dir);
        assert.equal(liveLease?.status, "active");
        assert.equal(liveLease?.grantedBy, "panel");

        // Auto-advance storyboard v1 under the active lease -> Storyboard tab shows "Autopilot draft" badge!
        autoAdvanceStage(proj.dir, proj.slug, "storyboard", 1, { expectedLeaseId: liveLease.id });
        await page.goto(`${panel.url}#/storyboard/v1`);
        await page.waitForSelector("[data-autopilot-draft]");
        assert.match(await page.locator("[data-autopilot-draft]").innerText(), /Autopilot draft/);

        // Click "Stop Autopilot" right on the top banner -> banner disappears & lease is stopped!
        await page.click('button[data-act="banner-stop-autopilot"]');
        await page.waitForFunction("!document.querySelector('[data-autopilot-banner]')");
        assert.equal(readAutopilotLease(proj.dir)?.status, "stopped");

        assert.deepEqual(errors, [], "zero page errors");
        await page.close();
      }
    } finally {
      await browser?.close().catch(() => {});
      await rt.shutdown().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
