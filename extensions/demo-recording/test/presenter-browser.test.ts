/**
 * Item 36 (PR 3) — Managed Playwright Presenter Browser tests:
 *   1. Deterministic non-browser tests (always run on Linux CI):
 *      - Query-only & hash URL normalization, forward-only matching & cooldown guardrails
 *      - Subpath-preserving nav safety + per-app `policy.json` (allow/deny/allowOrigins)
 *      - `recordTargetBox` cue-identity guard & non-destructive `setBrowserStatus(true)`
 *      - `POST /api/presenter-drive` refusing in Follow mode
 *   2. Full Chromium E2E on a local fixture SPA:
 *      - Follow-only session with Overlays OFF: SPA ARIA milestone + query/hash route
 *        auto-proceed, Undo reverting cleanly, exact targetBox recorded for auto-advanced
 *        cue with ZERO overlay hosts in the DOM
 *      - Drive co-pilot: concurrent Next serialization (no dropped cue / no cross-cue
 *        attribution), backward goto_scene NOT replaying actions, targetless `type` clear,
 *        per-app policy blocking + destructive `click` / `press` Enter safety gate,
 *        `browserStatus` surviving `GET /api/presenter-state`
 *      - Closed Shadow DOM verification (`el.shadowRoot === null`) + clean toggle OFF
 *      - Multi-tab unexpected page close tearing down the managed browser process (`!isConnected()`)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Policy } from "../src/browser/safety.ts";
import { defaultConfig } from "../src/config.ts";
import { presenterContextViewport, presenterLaunchArgs } from "../src/presenter/browser.ts";
import { evaluatePresenterNavSafety } from "../src/presenter/driver.ts";
import { buildPresenterDeck } from "../src/presenter/model.ts";
import {
  findForwardUrlMatch,
  normalizeUrlForMatch,
  shouldAutoAdvance,
} from "../src/presenter/observer.ts";
import { PresenterSession } from "../src/presenter/session.ts";
import { Runtime } from "../src/runtime.ts";
import { writeStoryboard } from "../src/storyboard/store.ts";
import { appDir, ensureProject } from "../src/workdir/layout.ts";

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
  <nav style="display:flex;justify-content:center;gap:12px;margin-bottom:20px">
    <button id="btn-preset" type="button">Device preset</button>
    <button id="btn-tab-grid" type="button">Open Grid Tab</button>
    <a id="link-query" href="?tab=details">Details Tab</a>
    <a id="link-export" href="?tab=details#export">Go Export</a>
    <button id="btn-policy-deny" type="button">Custom Secret Action</button>
    <button id="btn-delete" type="button">Delete account</button>
    <button id="btn-opaque" type="button" aria-label="Delete workspace permanently">Action</button>
    <button id="btn-switch-danger" role="switch" aria-checked="false">Delete billing profile</button>
    <span id="delayed-slot"></span>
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
    window.__presetClicks = 0;
    window.__deleted = false;
    window.__policyDenied = false;
    window.__opaqueDeleted = false;
    window.__switchDeleted = false;
    window.__delayedDeleted = false;
    document.getElementById("btn-preset").addEventListener("click", () => {
      window.__presetClicks += 1;
      document.getElementById("status").textContent = "preset-" + window.__presetClicks;
    });
    document.getElementById("btn-tab-grid").addEventListener("click", () => {
      document.getElementById("grid-panel").style.display = "block";
    });
    document.getElementById("btn-policy-deny").addEventListener("click", () => {
      window.__policyDenied = true;
    });
    document.getElementById("btn-delete").addEventListener("click", () => {
      window.__deleted = true;
      document.getElementById("status").textContent = "DELETED";
    });
    document.getElementById("btn-opaque").addEventListener("click", () => {
      window.__opaqueDeleted = true;
    });
    document.getElementById("btn-switch-danger").addEventListener("click", () => {
      window.__switchDeleted = true;
    });
    window.__spawnDelayedOpaque = () => {
      setTimeout(() => {
        const b = document.createElement("button");
        b.id = "btn-delayed-opaque";
        b.type = "button";
        b.setAttribute("aria-label", "Delete workspace permanently");
        b.textContent = "Go";
        b.addEventListener("click", () => { window.__delayedDeleted = true; });
        document.getElementById("delayed-slot").appendChild(b);
      }, 350);
    };
    const sync = () => {
      document.getElementById("export-panel").style.display =
        location.hash === "#export" ? "block" : "none";
    };
    window.addEventListener("hashchange", sync);
    sync();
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

test("Item 36 PR 3 unit (CI-always): query-only routes, subpath nav safety & policy, cue-box guard & status preservation", () => {
  const base = "http://127.0.0.1:4270/studio/";

  // Headed presenter windows use `viewport: null` + `--window-size` so resizing the OS window resizes the page!
  assert.equal(presenterContextViewport(false), null);
  assert.deepEqual(presenterLaunchArgs(false), ["--window-size=1280,800"]);
  assert.deepEqual(presenterContextViewport(true), { width: 1280, height: 800 });
  assert.deepEqual(presenterLaunchArgs(true), []);

  // P1-8: Query-only SPA routes stay distinct!
  assert.deepEqual(normalizeUrlForMatch("/?tab=overview", base), {
    origin: "http://127.0.0.1:4270",
    pathname: "/",
    search: "?tab=overview",
    hash: "",
  });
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
    mkCue("s1#c1", "http://127.0.0.1:4270/?tab=overview"),
    mkCue("s2#c1", "http://127.0.0.1:4270/?tab=details"),
    mkCue("s3#c1", "http://127.0.0.1:4270/?tab=details#export"),
  ];
  assert.equal(
    findForwardUrlMatch(cues, 0, "http://127.0.0.1:4270/?tab=details", base)?.targetIdx,
    1,
    "query-only SPA route transition matches forward cue",
  );
  assert.equal(
    findForwardUrlMatch(cues, 1, "http://127.0.0.1:4270/?tab=details#export", base)?.targetIdx,
    2,
  );
  assert.equal(
    findForwardUrlMatch(cues, 2, "http://127.0.0.1:4270/?tab=overview", base),
    undefined,
    "never rewinds backward",
  );

  // P1-10 & P0-1: Subpath resolution & per-app policy handling
  const relNav = evaluatePresenterNavSafety("reports", base);
  assert.equal(relNav.ok, true);
  if (relNav.ok) assert.equal(relNav.resolvedUrl, "http://127.0.0.1:4270/studio/reports");

  const crossNav = evaluatePresenterNavSafety("https://evil.example/phish", base);
  assert.equal(crossNav.ok, false);

  const policy: Policy = {
    allow: [],
    deny: ["custom secret"],
    allowOrigins: ["https://docs.partner.test"],
  };
  assert.equal(
    evaluatePresenterNavSafety("https://docs.partner.test/guide", base, policy).ok,
    true,
  );
  assert.equal(evaluatePresenterNavSafety("/delete-account", base, policy).ok, false);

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
  );

  // P0-2 & P1-6: recordTargetBox enforces expectedCueId & setBrowserStatus(true) preserves existing status!
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-bunit-"));
  try {
    const proj = ensureProject(root, { project: "p", appName: "App", appUrl: base });
    writeStoryboard(
      proj.dir,
      [
        "version: 1",
        `start_url: ${base}`,
        "scenes:",
        "  - id: s1",
        '    title: "S1"',
        "    steps:",
        '      - { do: click, target: { role: button, name: "A" }, mark: a }',
        '      - { do: click, target: { role: button, name: "B" }, mark: b }',
      ].join("\n"),
    );
    const deck = buildPresenterDeck(proj.dir, { projectSlug: proj.slug });
    const session = new PresenterSession({ projectDir: proj.dir, deck });
    session.setBrowserStatus(true, "paused (safety blocked)");
    // Non-destructive read refresh `setBrowserStatus(true)` MUST NOT wipe the status text!
    session.setBrowserStatus(true);
    assert.equal(session.snapshot().browserStatus, "paused (safety blocked)");

    // Wrong cue ID rejected!
    assert.equal(session.recordTargetBox({ x: 1, y: 2, w: 30, h: 20 }, "driver", "s1#c2"), false);
    assert.equal(session.recordTargetBox({ x: 1, y: 2, w: 30, h: 20 }, "driver", "s1#c1"), true);
    session.stop("ui");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Item 36 PR 3 API (CI-always): presenter-drive refuses without browser / in Follow mode", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-bapi-"));
  const cfg = defaultConfig(root);
  cfg.root = root;
  cfg.panelPort = 0;
  const proj = ensureProject(root, {
    project: "bapi",
    appName: "App",
    appUrl: "http://127.0.0.1:4270/",
  });
  writeStoryboard(
    proj.dir,
    [
      "version: 1",
      "start_url: http://127.0.0.1:4270/",
      "scenes:",
      "  - id: s1",
      '    title: "S1"',
      "    steps:",
      '      - { do: click, target: { role: button, name: "Go" }, mark: go }',
    ].join("\n"),
  );
  const rt = new Runtime(() => cfg);
  rt.setActiveProject(proj.slug);
  try {
    const panel = await rt.ensurePanel();
    const base = `http://127.0.0.1:${panel.port}`;
    const auth = { authorization: `Bearer ${panel.token}`, "content-type": "application/json" };
    await fetch(`${base}/api/presenter-start`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ project: proj.slug, mode: "follow" }),
    });
    // 1. Missing browser check
    const noBrowserRes = await fetch(`${base}/api/presenter-drive`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ project: proj.slug }),
    });
    assert.equal(noBrowserRes.status, 400);
    const noBrowserBody = (await noBrowserRes.json()) as { error?: string };
    assert.match(noBrowserBody.error ?? "", /launch the presenter browser/i);

    // 2. Simulated open browser in Follow mode -> specifically exercises the Drive-mode refusal guard on CI!
    const origIsOpen = rt.presenterBrowser.isOpen.bind(rt.presenterBrowser);
    rt.presenterBrowser.isOpen = () => true;
    try {
      const followRes = await fetch(`${base}/api/presenter-drive`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug }),
      });
      assert.equal(followRes.status, 400);
      const followBody = (await followRes.json()) as { error?: string };
      assert.match(
        followBody.error ?? "",
        /switch to Drive mode/i,
        "CI-always assertion verifies the exact Follow-mode refusal message",
      );
    } finally {
      rt.presenterBrowser.isOpen = origIsOpen;
    }
  } finally {
    await rt.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Item 36 PR 3 Chromium E2E: Follow-only clean geometry + Undo, Drive serialization + policy/safety + closed shadow + multi-tab browser teardown",
  { skip: !browserType && "needs Playwright Chromium", timeout: 120_000 },
  async () => {
    if (!browserType) return;
    const spa = await startFixtureSpa();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-browser-"));
    const cfg = defaultConfig(root);
    cfg.root = root;
    cfg.panelPort = 0;

    let rt: Runtime | undefined;
    try {
      const proj = ensureProject(root, {
        project: "spa-pres",
        appName: "PaperGrid",
        appUrl: spa.url,
      });
      // Per-app policy.json blocking "Custom Secret Action" (verifies P0-1 policy enforcement!)
      fs.writeFileSync(
        path.join(appDir(root, proj.app.slug), "policy.json"),
        JSON.stringify({ allow: [], deny: ["custom secret action"], allowOrigins: [] }),
      );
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
          "  - id: 03-query",
          '    title: "Query Route Details"',
          "    time: 15s",
          `    deep_link: ${spa.url}?tab=details`,
          "    steps:",
          '      - { do: hover, target: { role: link, name: "Go Export" }, mark: details }',
          "  - id: 04-policy",
          '    title: "Per-App Policy Check"',
          "    time: 10s",
          "    steps:",
          '      - { do: click, target: { role: button, name: "Custom Secret Action" }, mark: custom }',
          "  - id: 05-danger",
          '    title: "Built-In Safety Gate Check"',
          "    time: 10s",
          "    steps:",
          '      - { do: click, target: { role: button, name: "Delete account" }, mark: danger }',
          "  - id: 06-opaque-live-label",
          '    title: "Opaque CSS Target Live Inspection"',
          "    time: 10s",
          "    steps:",
          '      - { do: click, target: { css: "#btn-opaque" }, mark: opaque }',
          "  - id: 07-press-danger",
          '    title: "Keyboard Enter Activation Safety"',
          "    time: 10s",
          "    steps:",
          '      - { do: press, key: "Enter", mark: press-danger }',
          "  - id: 08-targetless-clear",
          '    title: "Targetless Clear & Type"',
          "    time: 10s",
          "    steps:",
          '      - { do: type, text: "Targetless Replaced", clear: true, mark: tclear }',
          "  - id: 09-delayed-opaque",
          '    title: "Delayed Opaque Target Safety"',
          "    time: 10s",
          "    steps:",
          '      - { do: click, target: { css: "#btn-delayed-opaque" }, mark: delayed-opaque }',
        ].join("\n"),
      );

      rt = new Runtime(() => cfg);
      rt.setActiveProject(proj.slug);
      const panel = await rt.ensurePanel();
      const base = `http://127.0.0.1:${panel.port}`;
      const auth = { authorization: `Bearer ${panel.token}`, "content-type": "application/json" };

      // === PHASE A: Pure Follow-mode session with Overlays OFF ===
      assert.equal(
        (
          await fetch(`${base}/api/presenter-start`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ project: proj.slug, mode: "follow", overlays: false }),
          })
        ).status,
        200,
      );
      // P1-7: Explicit Drive route MUST be refused in Follow mode (400)!
      assert.equal(
        (
          await fetch(`${base}/api/presenter-browser`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ project: proj.slug, action: "launch", headless: true }),
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(`${base}/api/presenter-drive`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ project: proj.slug }),
          })
        ).status,
        400,
        "presenter-drive refused while in Follow mode",
      );

      const followPage = rt.presenterBrowser.currentPage();
      assert.ok(followPage);
      // Move to cue 1 (`01-setup#c2`), wait cooldown, then click SPA tab -> ARIA milestone auto-advances to 02-grid!
      await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "next" }),
      });
      await followPage.waitForTimeout(1650);
      await followPage.click("#btn-tab-grid");
      const dl1 = Date.now() + 5000;
      while (Date.now() < dl1 && rt.presenter.active()?.snapshot().currentScene.id !== "02-grid") {
        await followPage.waitForTimeout(80);
      }
      assert.equal(rt.presenter.active()?.snapshot().currentScene.id, "02-grid");
      // Wait briefly for Follow overlay-off geometry sync -> verify ZERO overlay host AND exact `02-grid#c1` targetBox logged!
      await followPage.waitForTimeout(250);
      assert.equal(
        await followPage.evaluate(
          "Boolean(document.getElementById('__demo_rec_presenter_overlay__'))",
        ),
        false,
        "Follow + Overlays OFF keeps target DOM 100% clean",
      );
      const followRunDir = rt.presenter.active()?.runDir;
      assert.ok(followRunDir);
      const followTl = JSON.parse(
        fs.readFileSync(path.join(followRunDir, "timeline.json"), "utf8"),
      ) as { events: { cueId?: string; targetBox?: { w: number } }[] };
      assert.ok(
        followTl.events.some((e) => e.cueId === "02-grid#c1" && (e.targetBox?.w ?? 0) > 0),
        "P1-4: Follow mode with Overlays OFF STILL recorded targetBox for auto-advanced cue 02-grid#c1!",
      );

      // Exercise actual Undo -> reverts back to 01-setup#c2!
      const undoRes = await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "undo" }),
      });
      assert.equal(undoRes.status, 200);
      assert.equal(rt.presenter.active()?.snapshot().currentCue.id, "01-setup#c2");

      // Navigate via query-only link (`?tab=details`) -> URL observer auto-advances to 03-query!
      await followPage.waitForTimeout(1650);
      await followPage.click("#link-query");
      const dl2 = Date.now() + 5000;
      while (Date.now() < dl2 && rt.presenter.active()?.snapshot().currentScene.id !== "03-query") {
        await followPage.waitForTimeout(80);
      }
      assert.equal(rt.presenter.active()?.snapshot().currentScene.id, "03-query");

      // === PHASE B: Switch to Drive mode — serialized concurrent Next, backward no-replay, policy + safety, closed shadow ===
      await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "set_mode", mode: "drive" }),
      });
      // Jump backward to scene 0 -> P1-11: backward jump MUST NOT auto-replay `Device preset` click!
      await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "goto_scene", sceneIndex: 0 }),
      });
      assert.equal(
        await followPage.evaluate("window.__presetClicks"),
        0,
        "backward jump never replays actions",
      );

      // Explicit Run on cue 0 + concurrent Next to cue 1 -> BOTH execute cleanly in serialized order!
      const [runR, nextR] = await Promise.all([
        fetch(`${base}/api/presenter-drive`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: proj.slug }),
        }),
        fetch(`${base}/api/presenter-nav`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: proj.slug, action: "next", source: "hotkey" }),
        }),
      ]);
      assert.equal(runR.status, 200);
      assert.equal(nextR.status, 200);
      assert.equal(await followPage.evaluate("window.__presetClicks"), 1);
      assert.equal(await followPage.locator("#subtitle").inputValue(), "Q3 Engineering Focus");

      // Overlays ON -> closed shadow root (`shadowRoot === null` from page JS!), then OFF -> removed!
      await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "set_overlays", overlays: true }),
      });
      const shadowCheck = (await followPage.evaluate(`(() => {
        const el = document.getElementById('__demo_rec_presenter_overlay__');
        return { present: Boolean(el), exposedShadow: el ? el.shadowRoot !== null : null };
      })()`)) as { present: boolean; exposedShadow: boolean | null };
      assert.equal(shadowCheck.present, true);
      assert.equal(shadowCheck.exposedShadow, false, "Shadow DOM is closed");
      await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "set_overlays", overlays: false }),
      });
      assert.equal(
        await followPage.evaluate(
          "Boolean(document.getElementById('__demo_rec_presenter_overlay__'))",
        ),
        false,
      );

      // P0-1: Per-app `policy.json` blocks "Custom Secret Action" & built-in denylist blocks "Delete account",
      // AND `browserStatus` survives `GET /api/presenter-state`!
      const polRes = (await (
        await fetch(`${base}/api/presenter-nav`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: proj.slug, action: "goto_scene", sceneIndex: 3 }),
        })
      ).json()) as { driveResult?: { status: string } };
      assert.equal(polRes.driveResult?.status, "blocked");
      assert.equal(await followPage.evaluate("window.__policyDenied"), false);

      const dangerRes = (await (
        await fetch(`${base}/api/presenter-nav`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: proj.slug, action: "goto_scene", sceneIndex: 4 }),
        })
      ).json()) as { driveResult?: { status: string } };
      assert.equal(dangerRes.driveResult?.status, "blocked");
      assert.equal(await followPage.evaluate("window.__deleted"), false);

      // P0-1 LIVE DOM INSPECTION: storyboard has ONLY `css: "#btn-opaque"` (zero denied words!),
      // yet live `aria-label="Delete workspace permanently"` MUST be inspected & blocked BEFORE click!
      const opaqueRes = (await (
        await fetch(`${base}/api/presenter-nav`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: proj.slug, action: "goto_scene", sceneIndex: 5 }),
        })
      ).json()) as { driveResult?: { status: string; blockedReason?: string } };
      assert.equal(
        opaqueRes.driveResult?.status,
        "blocked",
        "live DOM aria-label caught on opaque CSS selector",
      );
      assert.equal(await followPage.evaluate("window.__opaqueDeleted"), false);

      // P0-1 KEYBOARD ACTIVATION: focus `#btn-delete` then drive `press: "Enter"` -> blocked!
      await followPage.locator("#btn-delete").focus();
      const pressRes = (await (
        await fetch(`${base}/api/presenter-nav`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: proj.slug, action: "goto_scene", sceneIndex: 6 }),
        })
      ).json()) as { driveResult?: { status: string; blockedReason?: string } };
      assert.equal(pressRes.driveResult?.status, "blocked");
      assert.match(pressRes.driveResult?.blockedReason ?? "", /keyboard activation/i);
      assert.equal(await followPage.evaluate("window.__deleted"), false);

      // P0-1 KEYBOARD ACTIVATION on native `<button role="switch">` (alternate ARIA role!) -> blocked!
      await followPage.locator("#btn-switch-danger").focus();
      const pressSwitchRes = (await (
        await fetch(`${base}/api/presenter-drive`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: proj.slug }),
        })
      ).json()) as { driveResult?: { status: string; blockedReason?: string } };
      assert.equal(pressSwitchRes.driveResult?.status, "blocked");
      assert.match(pressSwitchRes.driveResult?.blockedReason ?? "", /keyboard activation/i);
      assert.equal(await followPage.evaluate("window.__switchDeleted"), false);

      // P1-10 TARGETLESS CLEAR+TYPE: focus `#subtitle`, drive targetless `type` with `clear: true` -> replaces cleanly!
      await followPage.locator("#subtitle").focus();
      const tclearRes = (await (
        await fetch(`${base}/api/presenter-nav`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: proj.slug, action: "goto_scene", sceneIndex: 7 }),
        })
      ).json()) as { driveResult?: { status: string } };
      assert.equal(tclearRes.driveResult?.status, "ok");
      assert.equal(await followPage.locator("#subtitle").inputValue(), "Targetless Replaced");

      // P0-1 DELAYED OPAQUE TARGET: appears 350 ms later -> live inspection waits & blocks BEFORE click!
      await followPage.evaluate("window.__spawnDelayedOpaque()");
      const delayedRes = (await (
        await fetch(`${base}/api/presenter-nav`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: proj.slug, action: "goto_scene", sceneIndex: 8 }),
        })
      ).json()) as { driveResult?: { status: string; blockedReason?: string } };
      assert.equal(delayedRes.driveResult?.status, "blocked");
      assert.equal(await followPage.evaluate("window.__delayedDeleted"), false);

      // Re-trigger blocked status and assert it survives `GET /api/presenter-state`!
      await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "goto_scene", sceneIndex: 4 }),
      });
      await fetch(`${base}/api/presenter-drive`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug }),
      });

      const stateAfterBlock = (await (
        await fetch(`${base}/api/presenter-state`, {
          headers: { authorization: `Bearer ${panel.token}` },
        })
      ).json()) as { browserStatus?: string };
      assert.match(
        stateAfterBlock.browserStatus ?? "",
        /safety blocked/,
        "P1-6: blocked browserStatus survives GET /api/presenter-state",
      );

      // Responsive viewport resize check: centered `#btn-preset` moves when window widens ->
      // live overlay realigns to its new X coordinate WITHOUT appending duplicate timeline events!
      await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "goto_scene", sceneIndex: 0 }),
      });
      await fetch(`${base}/api/presenter-nav`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ project: proj.slug, action: "set_overlays", overlays: true }),
      });
      const boxBefore = (await followPage.evaluate(
        "document.getElementById('__demo_rec_presenter_overlay__')?.dataset.box ?? ''",
      )) as string;
      const eventsBeforeResize = rt.presenter.active()?.getEvents().length ?? 0;
      await followPage.setViewportSize({ width: 1520, height: 860 });
      await followPage.waitForTimeout(600);
      const boxAfter = (await followPage.evaluate(
        "document.getElementById('__demo_rec_presenter_overlay__')?.dataset.box ?? ''",
      )) as string;
      const resizedBb = await followPage.locator("#btn-preset").boundingBox();
      assert.ok(resizedBb, "resized target has bounding box");
      const expectedAfter = `${Math.round(resizedBb.x)},${Math.round(resizedBb.y)},${Math.round(resizedBb.width)},${Math.round(resizedBb.height)}`;
      assert.notEqual(boxBefore, "", "overlay painted before resize");
      assert.notEqual(boxAfter, "", "overlay still present after resize");
      assert.notEqual(boxAfter, boxBefore, "overlay coordinates moved after viewport resize");
      assert.equal(boxAfter, expectedAfter, "overlay box matches exact resized target coordinates");
      assert.equal(
        rt.presenter.active()?.getEvents().length,
        eventsBeforeResize,
        "viewport resize does not append duplicate timeline events",
      );

      // P1-5: Out-of-order overlay sync (ON immediately followed by OFF) leaves ZERO overlay host!
      const onSync = rt.presenter.navigate("set_overlays", { overlays: true });
      assert.equal(onSync.overlays, true);
      const p1 = rt.presenterBrowser.syncOverlay();
      rt.presenter.navigate("set_overlays", { overlays: false });
      const p2 = rt.presenterBrowser.syncOverlay();
      await Promise.all([p1, p2]);
      assert.equal(
        await followPage.evaluate(
          "Boolean(document.getElementById('__demo_rec_presenter_overlay__'))",
        ),
        false,
        "P1-5: concurrent ON->OFF overlay sync leaves zero stale overlay host",
      );

      // P1-3: Open a 2nd tab, then close the managed page -> whole managed Chromium MUST disconnect (zero orphans)!
      const browserRef = rt.presenterBrowser.currentBrowser();
      assert.ok(browserRef);
      const extraTab = await followPage.context().newPage();
      await extraTab.goto(spa.url);
      await followPage.close();
      const closeDl = Date.now() + 5000;
      while (Date.now() < closeDl && browserRef.isConnected()) {
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(
        browserRef.isConnected(),
        false,
        "P1-3: closing managed page tears down Chromium even when a 2nd tab existed",
      );
      assert.equal(rt.presenterBrowser.isOpen(), false);
    } finally {
      await rt?.shutdown().catch(() => {});
      await spa.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
