/**
 * Item 36 (PR 2) — Comprehensive tests for Live Presenter Companion, deterministic session
 * clocks, non-overlapping VTT, strict undo expiry, canonical run-dir revalidation, serialized
 * concurrent lifecycle, project-switch/delete guards, cross-platform hotkey daemon lifecycle,
 * real token-free pop-out launchers, version propagation, and macOS Swift Carbon helper.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.ts";
import { defaultConfig } from "../src/config.ts";
import {
  MacOsHotkeyDaemon,
  ensureMacOsHotkeyBinary,
  hotkeySupportInfo,
} from "../src/presenter/hotkey-macos.ts";
import { buildPresenterDeck } from "../src/presenter/model.ts";
import { PresenterManager, PresenterSession, renderChaptersVtt } from "../src/presenter/session.ts";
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
      'title: "PaperGrid Live v1"',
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
  // Storyboard v2 so we can test launching historical v1 via the modal launcher!
  writeStoryboard(
    proj.dir,
    [
      "version: 2",
      'title: "PaperGrid Live v2"',
      "start_url: http://127.0.0.1:4270/",
      "scenes:",
      "  - id: 01-new",
      '    title: "Brand New v2 Scene"',
      "    time: 15s",
      "    steps:",
      '      - { do: click, target: { role: button, name: "Go" }, mark: go }',
    ].join("\n"),
  );
  return { proj, aDir };
}

test("Item 36 PR 2 unit: deterministic clocks, monotonic timeline across reset, cross-scene undo & expiry, canonical run-dir check & retryable stop", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-sess-"));
  try {
    const { proj, aDir } = seedLiveProject(root);
    const deck = buildPresenterDeck(proj.dir, {
      appDir: aDir,
      storyboardVersion: 1,
      projectSlug: proj.slug,
    });

    let clock = 1_000_000;
    const session = new PresenterSession({
      projectDir: proj.dir,
      deck,
      now: () => clock,
    });

    assert.equal(session.snapshot().overlays, false, "overlays default strictly OFF");

    // Advance 10 s, pause for 5 s, resume for 3 s -> display = 13 s, monotonic recording = 18 s!
    clock += 10_000;
    session.navigate("toggle_pause");
    clock += 5_000;
    assert.equal(session.elapsedMs(), 10_000, "paused display timer stays frozen");
    session.navigate("toggle_pause");
    clock += 3_000;
    assert.equal(session.elapsedMs(), 13_000, "resumed display timer accumulates cleanly");
    assert.equal(session.recordingElapsedMs(), 18_000, "recording clock stays monotonic");

    // Jump to scene 2 at recording t=18s with undoReason -> cross-scene Undo within 5s restores scene 0 + emits scene event!
    session.navigate("next_scene", { source: "observer", undoReason: "URL match" });
    assert.equal(session.snapshot().sceneIdx, 1);
    clock += 2_000;
    const afterUndo = session.navigate("undo", { source: "ui" });
    assert.equal(afterUndo.sceneIdx, 0, "cross-scene undo restored scene 0");
    assert.equal(afterUndo.sceneElapsedMs, 0, "scene display clock reset on restored scene");
    assert.equal(
      session.getEvents().filter((e) => e.type === "scene").length,
      3,
      "initial scene + jump + cross-scene undo all recorded as scene transitions",
    );

    // Trigger another auto-advance, wait PAST 5s expiry -> undo MUST be a strict no-op (never falls back to prev)!
    session.navigate("next_scene", { source: "observer", undoReason: "Route" });
    assert.equal(session.snapshot().sceneIdx, 1);
    clock += 6_000;
    const afterExpiredUndo = session.navigate("undo", { source: "ui" });
    assert.equal(afterExpiredUndo.sceneIdx, 1, "expired undo does NOT move");

    // P1-9: reset_timer resets display clock to 0, while recording timeline stays STRICTLY monotonic!
    session.navigate("reset_timer");
    assert.equal(session.elapsedMs(), 0);
    clock += 2_000;
    session.navigate("mark_cut", { source: "hotkey", note: "Cut after reset" });
    const events = session.getEvents();
    for (let i = 1; i < events.length; i++) {
      assert.ok(
        (events[i]?.tMs ?? 0) >= (events[i - 1]?.tMs ?? 0),
        `timeline must stay monotonic: ${events[i - 1]?.tMs} <= ${events[i]?.tMs}`,
      );
    }

    // Non-overlapping VTT cues even for coincident markers!
    const vtt = renderChaptersVtt(
      [
        {
          tMs: 1000,
          displayMs: 1000,
          iso: "",
          type: "scene",
          source: "ui",
          sceneId: "s1",
          sceneTitle: "Scene 1",
          mode: "follow",
          overlays: false,
        },
        {
          tMs: 1000,
          displayMs: 1000,
          iso: "",
          type: "cut_marker",
          source: "hotkey",
          sceneId: "s1",
          note: "Same-ms cut",
          mode: "follow",
          overlays: false,
        },
      ],
      3000,
    );
    const spans = [...vtt.matchAll(/(\d{2}:\d{2}:\d{2}\.\d{3}) --> (\d{2}:\d{2}:\d{2}\.\d{3})/g)];
    assert.equal(spans.length, 2);
    assert.ok(
      (spans[0]?.[2] ?? "") <= (spans[1]?.[1] ?? ""),
      "VTT cues never overlap even on coincident timestamps",
    );

    // P1-11 & P2-6: Tampering with runDir mid-run fails closed AND leaves stop() retryable once restored!
    const moved = `${session.runDir}.moved`;
    fs.renameSync(session.runDir, moved);
    assert.throws(() => session.stop("ui"), /missing or no longer canonical/);
    // Restore canonical runDir -> stop succeeds cleanly on retry!
    fs.renameSync(moved, session.runDir);
    session.stop("ui");
    assert.ok(fs.existsSync(path.join(session.runDir, "timeline.json")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Item 36 PR 2 unit: PresenterManager serializes concurrent starts/stops & MacOsHotkeyDaemon lifecycle (cross-platform)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-mgr-"));
  try {
    const { proj, aDir } = seedLiveProject(root);
    const deck = buildPresenterDeck(proj.dir, {
      appDir: aDir,
      storyboardVersion: 1,
      projectSlug: proj.slug,
    });
    const bus = new EventBus();
    const mgr = new PresenterManager(bus);

    // Deferred cleanup hook forces overlap between concurrent start() calls
    let cleanupCount = 0;
    mgr.registerCleanup(async () => {
      cleanupCount++;
      await new Promise((r) => setTimeout(r, 40));
    });

    const [s1, s2] = await Promise.all([
      mgr.start({ projectDir: proj.dir, deck }),
      mgr.start({ projectDir: proj.dir, deck }),
    ]);
    assert.notEqual(s1.runId, s2.runId);
    assert.equal(mgr.active()?.runId, s2.runId);
    // First session MUST have been cleanly stopped with a `stop` event written to disk!
    const tl1 = JSON.parse(
      fs.readFileSync(path.join(proj.dir, s1.runDirRel, "timeline.json"), "utf8"),
    ) as { events: { type: string }[] };
    assert.ok(
      tl1.events.some((e) => e.type === "stop"),
      "superseded session finalized cleanly",
    );
    assert.ok(cleanupCount >= 2);
    await mgr.stop("ui");

    // Cross-platform MacOsHotkeyDaemon tests via injectable spawnOverride (runs on Linux CI too!)
    const daemon = new MacOsHotkeyDaemon();

    // 1. Helper that never prints READY -> isRunning() stays false even AFTER child is live & awaiting READY!
    let markSpawned!: () => void;
    const spawned = new Promise<void>((r) => {
      markSpawned = r;
    });
    const pendingStart = daemon.start({
      navUrl: "http://127.0.0.1:1/api/presenter-nav",
      token: "tok",
      readyTimeoutMs: 180,
      spawnOverride: () => {
        const ch = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        queueMicrotask(markSpawned);
        return ch;
      },
    });
    await spawned;
    assert.equal(
      daemon.isRunning(),
      false,
      "live child awaiting READY MUST report isRunning() === false",
    );
    await assert.rejects(() => pendingStart, /did not become READY/);
    assert.equal(daemon.isRunning(), false);

    // Replacing a session whose runDir is missing MUST reject and preserve the recoverable active session!
    const sKeep = await mgr.start({ projectDir: proj.dir, deck });
    const keepDir = path.join(proj.dir, sKeep.runDirRel);
    const movedDir = `${keepDir}.moved`;
    fs.renameSync(keepDir, movedDir);
    await assert.rejects(
      () => mgr.start({ projectDir: proj.dir, deck }),
      /missing or no longer canonical/,
    );
    assert.equal(mgr.active()?.runId, sKeep.runId, "failed replacement preserves active session");
    fs.renameSync(movedDir, keepDir);
    await mgr.stop("ui");

    // 2. Helper that exits non-zero before READY -> rejects!
    await assert.rejects(
      () =>
        daemon.start({
          navUrl: "http://127.0.0.1:1/api/presenter-nav",
          token: "tok",
          readyTimeoutMs: 1000,
          spawnOverride: () =>
            spawn(process.execPath, ["-e", "console.error('reg fail'); process.exit(4)"], {
              stdio: ["ignore", "pipe", "pipe"],
            }),
        }),
      /reg fail/,
    );

    // 3. Helper that prints READY then crashes unexpectedly -> invokes onUnexpectedExit!
    let crashed = false;
    await daemon.start({
      navUrl: "http://127.0.0.1:1/api/presenter-nav",
      token: "tok",
      readyTimeoutMs: 1000,
      onUnexpectedExit: () => {
        crashed = true;
      },
      spawnOverride: () =>
        spawn(
          process.execPath,
          ["-e", "console.log('READY'); setTimeout(() => process.exit(1), 80);"],
          { stdio: ["ignore", "pipe", "pipe"] },
        ),
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(crashed, true, "unexpected post-READY crash triggers onUnexpectedExit");
    assert.equal(daemon.isRunning(), false);

    // 4. Intentional stop() does NOT invoke onUnexpectedExit!
    let unexpectedOnStop = false;
    await daemon.start({
      navUrl: "http://127.0.0.1:1/api/presenter-nav",
      token: "tok",
      readyTimeoutMs: 1000,
      onUnexpectedExit: () => {
        unexpectedOnStop = true;
      },
      spawnOverride: () =>
        spawn(process.execPath, ["-e", "console.log('READY'); setInterval(() => {}, 1000);"], {
          stdio: ["ignore", "pipe", "pipe"],
        }),
    });
    assert.equal(daemon.isRunning(), true);
    await daemon.stop();
    assert.equal(daemon.isRunning(), false);
    assert.equal(unexpectedOnStop, false, "intentional stop never fires unexpected-exit");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Item 36 PR 2 API & Chromium E2E: strict validation, project guards, token-free modal launcher, version propagation & SSE sync", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-live-e2e-"));
  const cfg = defaultConfig(root);
  cfg.root = root;
  cfg.panelPort = 0;
  const { proj: projA } = seedLiveProject(root, "proj-live-a");
  const { proj: projB } = seedLiveProject(root, "proj-live-b");
  const rt = new Runtime(() => cfg);
  // Regression for P1-5: switchProject() from an empty runtime AND after clearActiveProject() MUST succeed!
  assert.equal(rt.switchProject(projA.slug).slug, projA.slug);
  rt.clearActiveProject();
  assert.equal(rt.switchProject(projA.slug).slug, projA.slug);

  let browser: import("playwright").Browser | undefined;
  try {
    const panel = await rt.ensurePanel();
    const base = `http://127.0.0.1:${panel.port}`;
    const auth = { authorization: `Bearer ${panel.token}`, "content-type": "application/json" };

    // 1. Unauthenticated POST /api/presenter-nav rejected (401)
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

    // 2. Invalid autoProceed string rejected (400)
    assert.equal(
      (
        await fetch(`${base}/api/presenter-start`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: projA.slug, autoProceed: "false" }),
        })
      ).status,
      400,
    );

    // 3. Start on storyboard v1, verify strict index validation & successful webhook progression!
    assert.equal(
      (
        await fetch(`${base}/api/presenter-start`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: projA.slug, storyboardVersion: 1, mode: "follow" }),
        })
      ).status,
      200,
    );
    // Non-integer coerced values MUST be rejected (400) and leave state unchanged!
    for (const badBody of [
      { action: "goto_scene", sceneIndex: false },
      { action: "goto_scene", sceneIndex: "" },
      { action: "goto_cue", globalCueIndex: null },
    ]) {
      assert.equal(
        (
          await fetch(`${base}/api/presenter-nav`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify(badBody),
          })
        ).status,
        400,
      );
    }
    // Authenticated webhook `next` advances from cue 0 -> cue 1!
    const navOk = await fetch(`${base}/api/presenter-nav`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ action: "next", source: "webhook" }),
    });
    assert.equal(navOk.status, 200);
    assert.equal(
      ((await navOk.json()) as { state: { globalCueIdx: number } }).state.globalCueIdx,
      1,
    );

    // P1-5: switchProject() and project-delete REFUSED while live presenter is active!
    assert.throws(() => rt.switchProject(projB.slug), /live presenter session/);
    assert.equal(
      (
        await fetch(`${base}/api/project-delete`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ slug: projA.slug, confirmName: projA.slug }),
        })
      ).status,
      400,
    );

    // Stop presenter -> now state is inactive; clearing active project also returns active: false
    await rt.presenter.stop("ui");

    if (browserType) {
      browser = await browserType.launch({ headless: true });
      const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      const mainPage = await ctx.newPage();
      const errors: string[] = [];
      mainPage.on("pageerror", (e) => errors.push(e.message));

      // Open Storyboard v1 (even though v2 is latest!) -> open Storybook... modal -> launch real Strip pop-out!
      await mainPage.goto(`${panel.url}#/storyboard/v1`);
      await mainPage.waitForSelector('button[data-act="open-storybook"]');
      await mainPage.click('button[data-act="open-storybook"]');
      await mainPage.waitForSelector("[data-storybook-modal]");
      await mainPage.waitForSelector('button[data-act="open-presenter-strip"]:not([disabled])');

      // Capture raw URL passed to window.open BEFORE JS bootstrap can call history.replaceState!
      await mainPage.evaluate(`(() => {
        window.__openedUrls = [];
        const origOpen = window.open.bind(window);
        window.open = function (u, ...rest) {
          window.__openedUrls.push(String(u));
          return origOpen(u, ...rest);
        };
      })()`);

      const [popup] = await Promise.all([
        ctx.waitForEvent("page"),
        mainPage.click('button[data-act="open-presenter-strip"]'),
      ]);
      popup.on("pageerror", (e) => errors.push(e.message));
      await popup.setViewportSize({ width: 1400, height: 160 });
      await popup.waitForSelector("[data-presenter-idle]");

      // P1-1: Raw URL passed to window.open MUST NOT contain `token=` (authenticated via inherited sessionStorage!)
      const openedUrls = (await mainPage.evaluate("window.__openedUrls")) as string[];
      assert.equal(openedUrls.length, 1);
      assert.equal(
        openedUrls[0]?.includes("token="),
        false,
        "raw window.open URL carries no bearer token",
      );
      assert.equal(popup.url().includes("token="), false);
      // P1-2: Historical Storyboard v1 propagated into launch badge and start request!
      assert.match(popup.url(), /sb=1/);
      await popup.click('button[data-act="presenter-start-follow"]');
      await popup.waitForSelector('[data-presenter-layout="strip"]');
      assert.match(
        await popup.locator('[data-presenter-layout="strip"]').innerText(),
        /Select Device Preset/,
        "launched historical Storyboard v1 (not latest v2!)",
      );

      // P1-3: Main panel's remembered last-place MUST NOT have been overwritten by the presenter pop-out!
      const lastPlace = await mainPage.evaluate(
        `localStorage.getItem("demo-rec-last:${projA.slug}")`,
      );
      assert.equal(String(lastPlace ?? "").includes("#/presenter"), false);

      // P2-1: Space while Pause button is focused toggles Pause (does NOT advance cue!), AND repeated ArrowRight is ignored!
      await popup.locator('button[data-act="nav-pause"]').focus();
      await popup.keyboard.press(" ");
      await popup.waitForFunction(
        'document.querySelector(\'button[data-act="nav-pause"]\')?.textContent?.includes("▶")',
      );
      await popup.evaluate(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", repeat: true, bubbles: true }))`,
      );
      await popup.waitForTimeout(80);
      assert.match(await popup.locator('[data-presenter-layout="strip"]').innerText(), /C1\/2/);

      // Second Sidebar window syncs over SSE when Strip steps Next!
      const sidePage = await ctx.newPage();
      await sidePage.setViewportSize({ width: 440, height: 820 });
      await sidePage.goto(`${panel.url}#/presenter?popout=1&layout=sidebar`);
      await sidePage.waitForSelector('[data-presenter-layout="sidebar"]');
      await popup.click('button[data-act="nav-next"]');
      await sidePage.waitForFunction('document.body.innerText.includes("Cue 2/2")');

      assert.deepEqual(errors, [], "zero page errors across main panel, Strip popup & Sidebar");
      await ctx.close();
    }
  } finally {
    await browser?.close().catch(() => {});
    await rt.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Item 36 PR 2 macOS Carbon hotkey helper: compiles cleanly with swiftc, verifies registration READY & stops cleanly (Darwin only)",
  { skip: !hotkeySupportInfo().available && "macOS /usr/bin/swiftc only", timeout: 45_000 },
  async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-hk-cache-"));
    const daemon = new MacOsHotkeyDaemon();
    try {
      const bin = ensureMacOsHotkeyBinary(cacheDir);
      assert.ok(fs.existsSync(bin));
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
