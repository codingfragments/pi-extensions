/**
 * Item 35b PR 2 — Panel API, Project tab Onboard & Autopilot UI, pinned top-bar Stop banner,
 * cross-project modal safety, stale Stop mismatch protection, and Autopilot draft badge tests.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  autoAdvanceStage,
  readAutopilotLease,
  startAutopilotLease,
} from "../src/autopilot/lease.ts";
import { defaultConfig } from "../src/config.ts";
import { reconPath } from "../src/onboarding/recon.ts";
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

test("Item 35b PR 2: cost classification for onboard-start, autopilot-start, autopilot-stop", () => {
  assert.deepEqual(ROUTE_COST["onboard-start"], ["turn"]);
  assert.deepEqual(ROUTE_COST["autopilot-start"], ["turn"]);
  assert.deepEqual(ROUTE_COST["autopilot-stop"], ["none"]);
});

test("Item 35b PR 2 API: strict identity validation, concurrent grant rejection, stale/repeated stop no-op, malformed recon resilience", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-ap-api-"));
  const cfg = defaultConfig(root);
  cfg.root = root;
  cfg.panelPort = 0;
  cfg.autopilot.defaultWallMin = 90; // non-preset value to verify defaults exposure
  const projA = ensureProject(root, {
    project: "proj-a",
    appName: "PulseA",
    appUrl: "http://127.0.0.1:9000",
  });
  // Verify strict readRecon() validation: valid baseline passes, removing/corrupting individual fields fails closed!
  const validRecon = {
    schema: 1,
    project: projA.slug,
    appName: "PulseA",
    baseUrl: "http://127.0.0.1:9000",
    mode: "full",
    webSearchAllowed: true,
    startedAt: "2026-12-16T10:00:00Z",
    finishedAt: "2026-12-16T10:00:01Z",
    elapsedMs: 500,
    maxMs: 60_000,
    timedOut: false,
    access: { state: "ok", url: "http://127.0.0.1:9000", reason: "ok", hasSavedLogin: false },
    sources: {
      briefPresent: true,
      briefHasTodos: true,
      files: [],
      urls: [],
      inputSources: [],
      findingsCount: 0,
    },
    crawl: {
      ran: true,
      pagesVisited: 0,
      pages: [],
      skippedUnsafeLinks: 0,
      cappedByDeadline: false,
    },
    recommendations: { suggestedFocusAreas: [], warnings: [], nextAction: "grill" },
  };
  fs.mkdirSync(path.dirname(reconPath(projA.dir)), { recursive: true });
  // Write corrupted baseline (`mode: "invalid"`) to prove GET /api/autopilot returns recon: null
  fs.writeFileSync(reconPath(projA.dir), JSON.stringify({ ...validRecon, mode: "invalid" }));

  const notified: string[] = [];
  const busEvents: { type: string; data: Record<string, unknown> }[] = [];
  const rt = new Runtime(() => cfg, { sendUserMessage: (text) => notified.push(text) });
  const unsub = rt.bus.subscribe((e) =>
    busEvents.push({ type: e.type, data: (e.data ?? {}) as Record<string, unknown> }),
  );
  rt.setActiveProject(projA.slug);

  try {
    const panel = await rt.ensurePanel();
    const base = `http://127.0.0.1:${panel.port}`;
    const auth = { authorization: `Bearer ${panel.token}`, "content-type": "application/json" };

    // 1. GET /api/autopilot returns defaults (90m) & null for malformed recon.json
    const initJson = (await (await fetch(`${base}/api/autopilot`, { headers: auth })).json()) as {
      project: string;
      defaults: { defaultWallMin: number };
      lease: unknown;
      recon: unknown;
    };
    assert.equal(initJson.defaults.defaultWallMin, 90);
    assert.equal(initJson.recon, null, "malformed recon.json filtered out");

    // 2. Strict identity validation across all 3 POST routes (missing, wrong, non-string, whitespace)
    for (const bad of [
      {},
      { project: 42 },
      { project: null },
      { project: "wrong-slug" },
      { project: projA.slug, maxMin: 99 },
    ]) {
      const r = await fetch(`${base}/api/onboard-start`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify(bad),
      });
      assert.equal(r.status, 400, `onboard-start rejects ${JSON.stringify(bad)}`);
    }

    for (const bad of [
      {},
      { project: "wrong-slug", maxWallMin: 30 },
      { project: projA.slug, maxWallMin: 2 },
      { project: projA.slug, maxAutoHeals: 9 },
    ]) {
      const r = await fetch(`${base}/api/autopilot-start`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify(bad),
      });
      assert.equal(r.status, 400, `autopilot-start rejects ${JSON.stringify(bad)}`);
    }

    for (const bad of [
      {},
      { project: projA.slug },
      { project: null, leaseId: false },
      { project: projA.slug, leaseId: "   " },
      { project: "wrong-slug", leaseId: "ap-1234567890ab" },
    ]) {
      const r = await fetch(`${base}/api/autopilot-stop`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify(bad),
      });
      assert.equal(r.status, 400, `autopilot-stop rejects ${JSON.stringify(bad)}`);
    }

    // 3. Valid onboard-start emits quiet `onboarding.requested` (NEVER `onboarding.progress`!)
    const obRes = await fetch(`${base}/api/onboard-start`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        project: projA.slug,
        maxMin: 5,
        sourcesOnly: true,
        notes: "Focus on traces",
      }),
    });
    assert.equal(obRes.status, 200);
    assert.equal(
      busEvents.some((e) => e.type === "onboarding.requested"),
      true,
    );
    assert.equal(
      busEvents.some((e) => e.type === "onboarding.progress"),
      false,
    );

    // 4. Valid autopilot-start creates lease; a concurrent second start while active is REJECTED (400)!
    const startRes = await fetch(`${base}/api/autopilot-start`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        project: projA.slug,
        maxWallMin: 90,
        maxTtsChars: 25_000,
        maxAutoHeals: 3,
        maxQaFixPasses: 2,
      }),
    });
    assert.equal(startRes.status, 200);
    const { lease: lease1 } = (await startRes.json()) as {
      lease: { id: string; maxWallMin: number };
    };
    assert.equal(lease1.maxWallMin, 90);

    const dupStart = await fetch(`${base}/api/autopilot-start`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ project: projA.slug, maxWallMin: 30 }),
    });
    assert.equal(dupStart.status, 400, "cannot overwrite an already-active lease from panel");

    // 5. Stale leaseId stop returns { stopped: false, lease: lease1 } and leaves lease1 ACTIVE!
    const staleStop = await fetch(`${base}/api/autopilot-stop`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ project: projA.slug, leaseId: "ap-deadbeef0000" }),
    });
    assert.equal(staleStop.status, 200);
    const staleJson = (await staleStop.json()) as {
      stopped: boolean;
      lease: { id: string; status: string };
    };
    assert.equal(staleJson.stopped, false);
    assert.equal(staleJson.lease.id, lease1.id);
    assert.equal(staleJson.lease.status, "active");

    // 6. Matching Stop transitions once (stopped: true) and repeated Stop is a quiet no-op (stopped: false, 1 event)!
    const stop1 = (await (
      await fetch(`${base}/api/autopilot-stop`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: projA.slug, leaseId: lease1.id }),
      })
    ).json()) as { stopped: boolean };
    assert.equal(stop1.stopped, true);
    const stop2 = (await (
      await fetch(`${base}/api/autopilot-stop`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: projA.slug, leaseId: lease1.id }),
      })
    ).json()) as { stopped: boolean };
    assert.equal(stop2.stopped, false, "repeated stop on terminal lease is a no-op");
    assert.equal(
      busEvents.filter((e) => e.type === "autopilot.stopped").length,
      1,
      "only real active->stopped transition publishes autopilot.stopped",
    );
  } finally {
    unsub();
    await rt.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Item 35b PR 2 (Chromium E2E): custom 90m wall-time, project-switch modal invalidation, pinned banner, stale-stop warning & Autopilot draft badge",
  { skip: !browserType && "needs Playwright Chromium", timeout: 90_000 },
  async () => {
    if (!browserType) return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-ap-e2e-"));
    const cfg = defaultConfig(root);
    cfg.root = root;
    cfg.panelPort = 0;
    cfg.autopilot.defaultWallMin = 90;
    cfg.onboarding.webSearch = false;

    const projA = ensureProject(root, {
      project: "proj-a",
      appName: "PulseA",
      appUrl: "http://127.0.0.1:9000",
    });
    const projB = ensureProject(root, {
      project: "proj-b",
      appName: "PulseB",
      appUrl: "http://127.0.0.1:9001",
    });
    writeStoryboard(
      projA.dir,
      `version: 1\nstart_url: "/"\nscenes:\n  - id: 01-home\n    title: "Home"\n    steps:\n      - do: goto\n        url: "/"\n`,
    );

    const rt = new Runtime(() => cfg, { sendUserMessage: () => {} });
    rt.setActiveProject(projA.slug);
    let browser: import("playwright").Browser | undefined;

    try {
      const panel = await rt.ensurePanel();
      browser = await browserType.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1400, height: 850 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));

      // 1. Project A: verify no literal `&amp;`, webSearch=false wording, and custom 90m wall-time option in modal!
      await page.goto(`${panel.url}#/project?group=autopilot`);
      await page.waitForSelector('button[data-act="open-autopilot-modal"]');
      const panelText = await page.locator("[data-autopilot-panel]").innerText();
      assert.equal(panelText.includes("&amp;"), false, "no literal &amp; in UI text");
      assert.match(panelText, /web search disabled/i, "reflects onboarding.webSearch=false");
      await page.fill('textarea[data-field="onboard-notes"]', "Secret notes for Project A");
      await page.click('button[data-act="open-autopilot-modal"]');
      await page.waitForSelector("[data-autopilot-modal]");
      assert.equal(
        await page.locator('select[data-field="ap-wall-min"]').inputValue(),
        "90",
        "non-preset configured defaultWallMin=90 is displayed and selected",
      );

      // 2. External project switch A -> B while modal is open MUST close modal, show explicit warning toast & clear Project A notes!
      rt.setActiveProject(projB.slug);
      await page.waitForFunction("!document.querySelector('[data-autopilot-modal]')");
      await page.waitForFunction(
        'document.body.innerText.includes("Autopilot confirmation closed")',
      );
      assert.equal(
        await page.locator('textarea[data-field="onboard-notes"]').inputValue(),
        "",
        "Project A notes cleared on switch to Project B",
      );

      // Switch back to Project A, open modal with 90m, then change config defaultWallMin -> 30 while modal is open:
      // select MUST keep 90 visible and selected, and submitting MUST grant 90m!
      rt.setActiveProject(projA.slug);
      await page.waitForSelector('[data-autopilot-panel][data-project="proj-a"]');
      await page.click('button[data-act="open-autopilot-modal"]');
      await page.waitForSelector("[data-autopilot-modal]");
      cfg.autopilot.defaultWallMin = 30;
      const cfgReloaded = page.waitForResponse(async (resp) => {
        if (!resp.url().includes("/api/autopilot") || resp.status() !== 200) return false;
        const j = (await resp.json().catch(() => null)) as {
          defaults?: { defaultWallMin?: number };
        } | null;
        return j?.defaults?.defaultWallMin === 30;
      });
      rt.bus.publish("config.changed", { message: "config changed" }, projA.slug);
      await cfgReloaded;
      await page.waitForFunction(
        'Array.from(document.querySelectorAll(\'select[data-field="ap-wall-min"] option\')).some((o) => o.value === "90")',
      );
      assert.equal(
        await page.locator('select[data-field="ap-wall-min"]').inputValue(),
        "90",
        "open modal retains displayed 90m option even after config default changes to 30",
      );
      await page.click('button[data-act="confirm-autopilot"]');
      await page.waitForSelector(".ds-hwrap [data-autopilot-banner]");
      const leaseA = readAutopilotLease(projA.dir);
      assert.equal(leaseA?.status, "active");
      assert.equal(leaseA?.maxWallMin, 90);

      // 3. Auto-advance storyboard v1 -> Storyboard tab shows "Autopilot draft" badge!
      autoAdvanceStage(projA.dir, projA.slug, "storyboard", 1, { expectedLeaseId: leaseA.id });
      await page.goto(`${panel.url}#/storyboard/v1`);
      await page.waitForSelector("[data-autopilot-draft]");
      assert.match(await page.locator("[data-autopilot-draft]").innerText(), /Autopilot draft/);

      // 4. External CLI replaces leaseA with leaseB silently on disk (without bus event):
      //    Clicking stale banner Stop MUST NOT stop leaseB and MUST warn the user!
      const leaseB = startAutopilotLease(projA.dir, projA.slug, {
        grantedBy: "cli",
        maxWallMin: 30,
      });
      await page.click('button[data-act="banner-stop-autopilot"]');
      await page.waitForFunction('document.body.innerText.includes("Displayed lease changed")');
      assert.equal(
        readAutopilotLease(projA.dir)?.id,
        leaseB.id,
        "stale banner Stop did not overwrite or stop replacement leaseB",
      );
      assert.equal(readAutopilotLease(projA.dir)?.status, "active");

      // 5. Clicking Stop now (after refresh) stops leaseB cleanly and hides the banner!
      await page.click('button[data-act="banner-stop-autopilot"]');
      await page.waitForFunction("!document.querySelector('[data-autopilot-banner]')");
      assert.equal(readAutopilotLease(projA.dir)?.status, "stopped");

      assert.deepEqual(errors, [], "zero page errors");
      await page.close();
    } finally {
      await browser?.close().catch(() => {});
      await rt.shutdown().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
