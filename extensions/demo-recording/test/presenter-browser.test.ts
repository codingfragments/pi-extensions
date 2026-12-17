/**
 * Item 36 (PR 3) — Managed Playwright Presenter Browser:
 *   1. Pure Follow-mode URL/SPA normalization & cooldown unit tests
 *   2. Follow mode E2E on a local fixture SPA (URL/hash route auto-proceed + 5 s Undo +
 *      single-URL SPA edge-triggered ARIA milestone without runaway jumps)
 *   3. Drive / Assist mode E2E (assisted click + clear+type + settle + safety gate blocking
 *      destructive click BEFORE dispatch)
 *   4. Independent Live Overlays toggle (OFF = 100% clean DOM with zero overlay host while
 *      timeline.json STILL records exact target boxes; ON = closed Shadow DOM highlight ring;
 *      toggle OFF removes it cleanly)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import {
  findForwardUrlMatch,
  normalizeUrlForMatch,
  shouldAutoAdvance,
} from "../src/presenter/observer.ts";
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

const FIXTURE_SPA_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>PaperGrid Fixture SPA</title></head>
<body style="font-family:system-ui;padding:24px;background:#0f172a;color:#f8fafc">
  <h1>PaperGrid Studio</h1>
  <nav style="display:flex;gap:12px;margin-bottom:20px">
    <button id="btn-preset" type="button">Device preset</button>
    <button id="btn-tab-grid" type="button">Open Grid Tab</button>
    <a id="link-export" href="#export">Go Export</a>
    <button id="btn-delete" type="button">Delete account</button>
  </nav>
  <label for="subtitle">Planner subtitle</label>
  <input id="subtitle" type="text" value="Old draft" />
  <div id="status" style="margin-top:12px">idle</div>
  <section id="grid-panel" style="display:none;margin-top:16px">
    <h2 id="grid-heading">227 PPI Grid Ready</h2>
  </section>
  <section id="export-panel" style="display:none;margin-top:16px">
    <h2>Export Hyperlinked PDF</h2>
  </section>
  <script>
    window.__deleted = false;
    document.getElementById("btn-preset").addEventListener("click", () => {
      document.getElementById("status").textContent = "preset-selected";
    });
    document.getElementById("btn-tab-grid").addEventListener("click", () => {
      document.getElementById("grid-panel").style.display = "block";
    });
    document.getElementById("btn-delete").addEventListener("click", () => {
      window.__deleted = true;
      document.getElementById("status").textContent = "DELETED";
    });
    const syncHash = () => {
      document.getElementById("export-panel").style.display =
        location.hash === "#export" ? "block" : "none";
    };
    window.addEventListener("hashchange", syncHash);
    syncHash();
  </script>
</body>
</html>`;

async function startFixtureSpa(): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(FIXTURE_SPA_HTML);
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

test("Item 36 PR 3 unit: URL/SPA route normalization, forward-only matching & cooldown guardrails", () => {
  const base = "http://127.0.0.1:4270/";
  assert.deepEqual(normalizeUrlForMatch("/settings/", base), {
    origin: "http://127.0.0.1:4270",
    pathname: "/settings",
    hash: "",
  });
  assert.deepEqual(normalizeUrlForMatch("/#export/", base), {
    origin: "http://127.0.0.1:4270",
    pathname: "/",
    hash: "#export",
  });
  assert.equal(normalizeUrlForMatch("javascript:alert(1)", base), undefined);

  const mkCue = (id: string, expectedUrl?: string) => ({
    scene: {
      id,
      index: 0,
      title: id,
      estimatedMs: 5000,
      narrationOutline: [],
      findings: [],
      cues: [],
    },
    cue: {
      id,
      index: 0,
      globalIndex: 0,
      sceneId: id,
      sceneIndex: 0,
      title: id,
      beats: [],
      rawBeats: [],
      actions: [],
      ...(expectedUrl ? { expectedUrl } : {}),
      estimatedMs: 5000,
    },
  });
  const cues = [
    mkCue("s1#c1", "http://127.0.0.1:4270/"),
    mkCue("s2#c1", "http://127.0.0.1:4270/#export"),
    mkCue("s3#c1", "http://127.0.0.1:4270/done"),
  ];

  // Forward match finds s2#c1 from idx 0
  assert.equal(findForwardUrlMatch(cues, 0, "http://127.0.0.1:4270/#export", base)?.targetIdx, 1);
  // NEVER rewinds backward from idx 2 to idx 0 or idx 1!
  assert.equal(findForwardUrlMatch(cues, 2, "http://127.0.0.1:4270/", base), undefined);
  assert.equal(findForwardUrlMatch(cues, 2, "http://127.0.0.1:4270/#export", base), undefined);

  // Cooldown & mode guardrails
  assert.equal(
    shouldAutoAdvance({
      now: 5000,
      lastAdvanceAt: 4000,
      cooldownMs: 1500,
      paused: false,
      autoProceed: true,
      mode: "follow",
    }),
    false,
    "blocked during 1500ms cooldown",
  );
  assert.equal(
    shouldAutoAdvance({
      now: 6000,
      lastAdvanceAt: 4000,
      cooldownMs: 1500,
      paused: false,
      autoProceed: true,
      mode: "drive",
    }),
    false,
    "disabled in drive mode",
  );
  assert.equal(
    shouldAutoAdvance({
      now: 6000,
      lastAdvanceAt: 4000,
      cooldownMs: 1500,
      paused: false,
      autoProceed: true,
      mode: "follow",
    }),
    true,
  );
});

test(
  "Item 36 PR 3 Chromium E2E: Follow observer (SPA milestone + hash route + Undo), Drive co-pilot + safety block, & Clean vs ON Overlays",
  { skip: !browserType && "needs Playwright Chromium", timeout: 90_000 },
  async () => {
    if (!browserType) return;
    const spa = await startFixtureSpa();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-browser-"));
    const cfg = defaultConfig(root);
    cfg.root = root;
    cfg.panelPort = 0;

    const proj = ensureProject(root, {
      project: "spa-pres",
      appName: "PaperGrid",
      appUrl: spa.url,
    });
    writeStoryboard(
      proj.dir,
      [
        "version: 1",
        'title: "PaperGrid Follow & Drive Demo"',
        `start_url: ${spa.url}`,
        "scenes:",
        "  - id: 01-setup",
        '    title: "Select Preset & Title"',
        "    time: 20s",
        "    steps:",
        '      - { do: click, target: { role: button, name: "Device preset" }, mark: preset }',
        '      - { do: type, target: { label: "Planner subtitle" }, text: "Q3 Engineering Focus", clear: true, mark: titled }',
        "  - id: 02-grid",
        '    title: "Verify 227 PPI Grid"',
        "    time: 15s",
        "    steps:",
        '      - { do: wait, for: { text: "227 PPI Grid Ready" }, timeout: 5s, mark: grid }',
        "  - id: 03-export",
        '    title: "Export Route"',
        "    time: 15s",
        `    deep_link: ${spa.url}#export`,
        "    steps:",
        '      - { do: hover, target: { text: "Export Hyperlinked PDF" }, mark: export }',
        "  - id: 04-danger",
        '    title: "Safety Gate Check"',
        "    time: 10s",
        "    steps:",
        '      - { do: click, target: { role: button, name: "Delete account" }, mark: danger }',
      ].join("\n"),
    );

    const rt = new Runtime(() => cfg);
    rt.setActiveProject(proj.slug);
    try {
      const panel = await rt.ensurePanel();
      const base = `http://127.0.0.1:${panel.port}`;
      const auth = { authorization: `Bearer ${panel.token}`, "content-type": "application/json" };

      // 1. Start presenter session in Drive mode with Overlays strictly OFF!
      assert.equal(
        (
          await fetch(`${base}/api/presenter-start`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ project: proj.slug, mode: "drive", overlays: false }),
          })
        ).status,
        200,
      );

      // 2. Launch managed presenter browser (headless for test)
      const launchRes = await fetch(`${base}/api/presenter-browser`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "launch", headless: true }),
      });
      assert.equal(launchRes.status, 200);
      const page = rt.presenterBrowser.currentPage();
      assert.ok(page, "presenter browser page is active");

      // 3. Drive cue 0 (`01-setup#c1`: click "Device preset") with Overlays OFF -> app mutates, DOM stays 100% CLEAN (zero overlay host)!
      const drv0 = (await (
        await fetch(`${base}/api/presenter-drive`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: proj.slug }),
        })
      ).json()) as {
        driveResult: { status: string; stepsExecuted: number; lastBox?: { w: number } };
      };
      assert.equal(drv0.driveResult.status, "ok");
      assert.equal(drv0.driveResult.stepsExecuted, 1);
      assert.ok((drv0.driveResult.lastBox?.w ?? 0) > 0, "target box resolved & logged");
      assert.equal(await page.locator("#status").innerText(), "preset-selected");
      assert.equal(
        await page.evaluate("Boolean(document.getElementById('__demo_rec_presenter_overlay__'))"),
        false,
        "Overlays OFF leaves ZERO injected DOM nodes in the recorded browser!",
      );

      // 4. Press Next via `/api/presenter-nav` in Drive mode -> auto-drives cue 1 (`clear: true` + type "Q3 Engineering Focus")!
      const nav1 = (await (
        await fetch(`${base}/api/presenter-nav`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: proj.slug, action: "next", source: "hotkey" }),
        })
      ).json()) as { driveResult?: { status: string } };
      assert.equal(nav1.driveResult?.status, "ok");
      assert.equal(await page.locator("#subtitle").inputValue(), "Q3 Engineering Focus");

      // 5. Toggle Overlays ON -> closed Shadow DOM overlay host appears; toggle OFF -> removed completely!
      await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "set_overlays", overlays: true }),
      });
      assert.equal(
        await page.evaluate("Boolean(document.getElementById('__demo_rec_presenter_overlay__'))"),
        true,
        "Overlays ON paints non-destructive overlay host",
      );
      await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "set_overlays", overlays: false }),
      });
      assert.equal(
        await page.evaluate("Boolean(document.getElementById('__demo_rec_presenter_overlay__'))"),
        false,
        "Overlays OFF removes overlay host immediately",
      );

      // 6. Switch to FOLLOW mode -> click single-URL SPA tab ("Open Grid Tab") -> ARIA milestone auto-proceeds to 02-grid!
      await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "set_mode", mode: "follow" }),
      });
      // Wait for observer baseline + cooldown, then click tab in the app directly (simulating live presenter!)
      await page.waitForTimeout(1650);
      await page.click("#btn-tab-grid");
      // Poll until observer auto-advances to scene 02-grid
      const deadline1 = Date.now() + 5000;
      while (
        Date.now() < deadline1 &&
        rt.presenter.active()?.snapshot().currentScene.id !== "02-grid"
      ) {
        await page.waitForTimeout(100);
      }
      assert.equal(
        rt.presenter.active()?.snapshot().currentScene.id,
        "02-grid",
        "single-URL SPA ARIA milestone auto-advanced to 02-grid",
      );
      assert.ok(
        rt.presenter.active()?.snapshot().undoWindow,
        "Undo window offered after auto-advance",
      );

      // 7. Navigate to `#export` hash route -> URL observer auto-advances to 03-export!
      await page.waitForTimeout(1650);
      await page.click("#link-export");
      const deadline2 = Date.now() + 5000;
      while (
        Date.now() < deadline2 &&
        rt.presenter.active()?.snapshot().currentScene.id !== "03-export"
      ) {
        await page.waitForTimeout(100);
      }
      assert.equal(
        rt.presenter.active()?.snapshot().currentScene.id,
        "03-export",
        "SPA hash route change auto-advanced to 03-export",
      );

      // 8. Switch back to Drive mode & jump to 04-danger ("Delete account") -> safety gate BLOCKS before clicking!
      await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "set_mode", mode: "drive" }),
      });
      const dangerRes = (await (
        await fetch(`${base}/api/presenter-nav`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: proj.slug, action: "goto_scene", sceneIndex: 3 }),
        })
      ).json()) as { driveResult?: { status: string; blockedReason?: string } };
      assert.equal(dangerRes.driveResult?.status, "blocked");
      assert.match(dangerRes.driveResult?.blockedReason ?? "", /Blocked click/);
      assert.equal(
        await page.evaluate("window.__deleted"),
        false,
        "destructive button was NEVER clicked",
      );

      // 9. Verify timeline.json captured targetBox timestamps even while Overlays were OFF!
      const runDir = rt.presenter.active()?.runDir;
      assert.ok(runDir);
      await rt.presenter.stop("ui");
      assert.equal(
        rt.presenterBrowser.isOpen(),
        false,
        "stopping presenter closes managed browser",
      );
      const tl = JSON.parse(fs.readFileSync(path.join(runDir, "timeline.json"), "utf8")) as {
        events: { targetBox?: { w: number } }[];
      };
      assert.ok(
        tl.events.some((e) => (e.targetBox?.w ?? 0) > 0),
        "timeline.json captured target geometry even with Overlays OFF",
      );
    } finally {
      await rt.shutdown().catch(() => {});
      await spa.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
