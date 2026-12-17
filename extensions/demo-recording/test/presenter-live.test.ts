/**
 * Item 36 (PR 2) — Live Presenter Companion UI (Wide Strip ~15% height + Vertical Sidebar),
 * Server-owned PresenterSession & timeline/VTT/notes persistence, authenticated `/api/presenter-nav`,
 * multi-window SSE sync, and macOS Carbon global hotkey helper compile/lifecycle smoke test.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import {
  MacOsHotkeyDaemon,
  ensureMacOsHotkeyBinary,
  hotkeySupportInfo,
} from "../src/presenter/hotkey-macos.ts";
import { buildPresenterDeck } from "../src/presenter/model.ts";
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

const VALID_PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function seedLiveProject(root: string, slug = "live-pres-test") {
  const proj = ensureProject(root, {
    project: slug,
    appName: "PaperGrid",
    appUrl: "http://127.0.0.1:4270/",
  });
  const aDir = appDir(root, proj.app.slug);
  const screensDir = path.join(aDir, "discovery", "20261217-120000", "screens");
  fs.mkdirSync(screensDir, { recursive: true });
  fs.writeFileSync(path.join(screensDir, "s001.png"), VALID_PNG_1X1);

  writeStoryboard(
    proj.dir,
    [
      "version: 1",
      'title: "PaperGrid Live Presenter Demo"',
      'summary: "Live walkthrough of e-paper PDF planner generation."',
      "start_url: http://127.0.0.1:4270/",
      "scenes:",
      "  - id: 01-preset",
      '    title: "Select Device Preset"',
      "    time: 30s",
      '    why: "Generic templates ignore 227 PPI geometry."',
      '    so_what: "Exact margins on first upload."',
      "    screen: 20261217-120000/s001",
      "    steps:",
      '      - { do: click, target: { role: button, name: "Device preset" }, mark: preset }',
      '      - { do: type, target: { label: "Title" }, text: "Q3 Engineering Focus", mark: titled }',
      "  - id: 02-export",
      '    title: "Export PDF"',
      "    time: 20s",
      '    why: "Verify hyperlinked weekly tabs."',
      "    steps:",
      '      - { do: click, target: { role: button, name: "Export PDF" }, mark: exported }',
    ].join("\n"),
  );
  return { proj, aDir };
}

test("Item 36 PR 2 unit: PresenterSession state machine, Undo window, Overlays default OFF & timeline/VTT/notes persistence", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-sess-"));
  try {
    const { proj, aDir } = seedLiveProject(root);
    const deck = buildPresenterDeck(proj.dir, { appDir: aDir, projectSlug: proj.slug });
    const session = new PresenterSession({ projectDir: proj.dir, deck });

    const s0 = session.snapshot();
    assert.equal(s0.runId, "run-0001");
    assert.equal(s0.mode, "follow");
    assert.equal(s0.overlays, false, "overlays default strictly OFF for clean recordings");
    assert.equal(s0.globalCueIdx, 0);
    assert.equal(s0.currentCue.id, "01-preset#c1");
    assert.equal(s0.nextCue?.id, "01-preset#c2");

    // Step forward with undoReason (like auto-proceed) -> Undo window active -> Undo reverts cleanly!
    const s1 = session.navigate("next", { source: "observer", undoReason: "URL match" });
    assert.equal(s1.globalCueIdx, 1);
    assert.ok(s1.undoWindow && s1.undoWindow.prevGlobalCueIdx === 0);
    const sUndo = session.navigate("undo", { source: "ui" });
    assert.equal(sUndo.globalCueIdx, 0);
    assert.equal(sUndo.undoWindow, null);

    // Jump to next scene, log a cut marker, toggle overlays & mode, pause/resume, then stop
    const sScene = session.navigate("next_scene", { source: "hotkey" });
    assert.equal(sScene.sceneIdx, 1);
    assert.equal(sScene.currentScene.id, "02-export");

    session.navigate("mark_cut", { source: "hotkey", note: "Flubbed intro sentence" });
    const sOv = session.navigate("toggle_overlays", { source: "ui" });
    assert.equal(sOv.overlays, true);
    const sMode = session.navigate("set_mode", { mode: "drive" });
    assert.equal(sMode.mode, "drive");
    const sPaused = session.navigate("toggle_pause");
    assert.equal(sPaused.paused, true);
    session.stop("ui");

    // Verify canonical persisted artifacts: timeline.json, chapters.vtt, session-notes.md
    const timeline = JSON.parse(
      fs.readFileSync(path.join(session.runDir, "timeline.json"), "utf8"),
    ) as {
      runId: string;
      events: { type: string; note?: string }[];
    };
    assert.equal(timeline.runId, "run-0001");
    assert.ok(
      timeline.events.some((e) => e.type === "cut_marker" && e.note === "Flubbed intro sentence"),
    );
    assert.ok(timeline.events.some((e) => e.type === "stop"));

    const vtt = fs.readFileSync(path.join(session.runDir, "chapters.vtt"), "utf8");
    assert.match(vtt, /^WEBVTT/);
    assert.match(vtt, /Select Device Preset/);
    assert.match(vtt, /\[CUT\] Flubbed intro sentence/);

    const notes = fs.readFileSync(path.join(session.runDir, "session-notes.md"), "utf8");
    assert.match(notes, /## Cut \/ Retake Markers/);
    assert.match(notes, /Flubbed intro sentence/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Item 36 PR 2 API & Chromium E2E: Wide Strip (1400×160) + Sidebar (440×820) layouts, SSE sync, webhook auth & project-switch stop", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-live-e2e-"));
  const cfg = defaultConfig(root);
  cfg.root = root;
  cfg.panelPort = 0;
  const { proj: projA } = seedLiveProject(root, "proj-live-a");
  const { proj: projB } = seedLiveProject(root, "proj-live-b");
  const rt = new Runtime(() => cfg);
  rt.setActiveProject(projA.slug);

  let browser: import("playwright").Browser | undefined;
  try {
    const panel = await rt.ensurePanel();
    const base = `http://127.0.0.1:${panel.port}`;
    const auth = { authorization: `Bearer ${panel.token}`, "content-type": "application/json" };

    // Unauthenticated POST /api/presenter-nav rejected (401)
    assert.equal(
      (
        await fetch(`${base}/api/presenter-nav`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "next" }),
        })
      ).status,
      401,
    );

    // Start presenter session via API
    const startRes = await fetch(`${base}/api/presenter-start`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ project: projA.slug, mode: "follow", overlays: false }),
    });
    assert.equal(startRes.status, 200);

    // Webhook nav with bearer token advances cleanly & unknown action rejected (400)
    assert.equal(
      (
        await fetch(`${base}/api/presenter-nav`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ action: "bogus" }),
        })
      ).status,
      400,
    );

    if (browserType) {
      browser = await browserType.launch({ headless: true });

      // 1. Open Wide Strip pop-out at 1400×160 (~15% screen height!) -> auto-selects Strip, zero chrome, zero horizontal overflow!
      const stripPage = await browser.newPage({ viewport: { width: 1400, height: 160 } });
      const errors: string[] = [];
      stripPage.on("pageerror", (e) => errors.push(e.message));
      await stripPage.goto(`${panel.url}#/presenter?popout=1`);
      await stripPage.waitForSelector('[data-presenter-layout="strip"]');
      const stripMetrics = (await stripPage.evaluate(`(() => {
        const el = document.querySelector('[data-presenter-layout="strip"]');
        return {
          hasHeader: Boolean(document.querySelector(".ds-hwrap")),
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          rectH: el ? el.getBoundingClientRect().height : 0,
        };
      })()`)) as { hasHeader: boolean; overflowX: boolean; rectH: number };
      assert.equal(stripMetrics.hasHeader, false, "pop-out strip renders chrome-free");
      assert.equal(stripMetrics.overflowX, false, "wide strip has zero horizontal overflow");
      assert.ok(
        stripMetrics.rectH <= 160,
        `strip fits cleanly inside 160px height (${stripMetrics.rectH}px)`,
      );

      // 2. Open Sidebar companion in a second window (440×820) -> verify real-time SSE sync when Strip steps Next!
      const sidePage = await browser.newPage({ viewport: { width: 440, height: 820 } });
      sidePage.on("pageerror", (e) => errors.push(e.message));
      await sidePage.goto(`${panel.url}#/presenter?popout=1&layout=sidebar`);
      await sidePage.waitForSelector('[data-presenter-layout="sidebar"]');

      // Click Next in Strip -> Sidebar updates live over WebSocket/SSE without reload!
      await stripPage.click('button[data-act="nav-next"]');
      await sidePage.waitForFunction('document.body.innerText.includes("Cue 2/2")');

      // Toggle Overlays ON in Sidebar -> Strip reflects Overlays: ON!
      await sidePage.click('button[data-act="toggle-overlays"]');
      await stripPage.waitForFunction(
        'document.querySelector(\'button[data-act="toggle-overlays"]\')?.textContent?.includes("ON")',
      );

      // Log cut marker in Strip -> count updates!
      await stripPage.click('button[data-act="nav-cut"]');
      await sidePage.waitForFunction(
        'document.querySelector(\'button[data-act="nav-cut"]\')?.textContent?.includes("(1)")',
      );

      // 3. Switching active project to projB automatically stops projA's presenter session!
      rt.setActiveProject(projB.slug);
      await stripPage.waitForSelector("[data-presenter-idle]");

      assert.deepEqual(errors, [], "zero page errors in Strip & Sidebar presenter views");
      await sidePage.close();
      await stripPage.close();
    }
  } finally {
    await browser?.close().catch(() => {});
    await rt.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Item 36 PR 2 macOS Carbon hotkey helper: compiles cleanly with swiftc, starts READY & stops cleanly (Darwin only)",
  { skip: !hotkeySupportInfo().available && "macOS /usr/bin/swiftc only", timeout: 45_000 },
  async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-hk-cache-"));
    const daemon = new MacOsHotkeyDaemon();
    try {
      const bin = ensureMacOsHotkeyBinary(cacheDir);
      assert.ok(fs.existsSync(bin));
      // Second call hits cached binary immediately
      assert.equal(ensureMacOsHotkeyBinary(cacheDir), bin);

      await daemon.start({
        navUrl: "http://127.0.0.1:1/api/presenter-nav",
        token: "test-token-never-in-argv",
        cacheDir,
      });
      assert.equal(daemon.isRunning(), true);
      await daemon.stop();
      assert.equal(daemon.isRunning(), false);
    } finally {
      await daemon.stop().catch(() => {});
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  },
);
