import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MacOsHudDaemon,
  ensureMacOsHudBinary,
  hudSupportInfo,
} from "../src/presenter/hud-macos.ts";
import {
  computeSckOutputSize,
  computeViewportSourceRect,
  cssBoxToQuartzRect,
  quartzRectToAppKitRect,
  toEvenPx,
} from "../src/presenter/macos-geometry.ts";

test("macos-geometry computes clean viewport crop, even H.264 sizes, and Quartz/AppKit rects", () => {
  assert.equal(toEvenPx(1279), 1280);
  assert.equal(toEvenPx(720), 720);

  const win = {
    screenX: 100,
    screenY: 60,
    outerWidth: 1280,
    outerHeight: 808,
    innerWidth: 1280,
    innerHeight: 720,
    dpr: 2,
  };
  const crop = computeViewportSourceRect(win);
  assert.deepEqual(crop, { x: 0, y: 88, w: 1280, h: 720 });

  assert.deepEqual(computeSckOutputSize(crop, 2), { width: 2560, height: 1440 });
  assert.deepEqual(computeSckOutputSize(crop, 2, { maxWidth: 1920, maxHeight: 1080 }), {
    width: 1920,
    height: 1080,
  });

  // Button at CSS (40, 20, 120, 36) -> Quartz (100+0+40, 60+88+20) = (140, 168)
  const q = cssBoxToQuartzRect({ x: 40, y: 20, w: 120, h: 36 }, win);
  assert.deepEqual(q, { x: 140, y: 168, w: 120, h: 36 });

  // Off-screen element returns undefined
  assert.equal(cssBoxToQuartzRect({ x: 40, y: 900, w: 100, h: 30 }, win), undefined);

  // Quartz -> AppKit flip on 1080pt primary display
  assert.deepEqual(quartzRectToAppKitRect({ x: 140, y: 168, w: 120, h: 36 }, 1080), {
    x: 140,
    y: 876,
    w: 120,
    h: 36,
  });
});

test("MacOsHudDaemon lifecycle (cross-platform mock): READY handshake, show/hide/quit protocol, crash callback", async () => {
  const lines: string[] = [];
  let unexpectedCode: number | null | undefined;
  const hud = new MacOsHudDaemon();
  await hud.start({
    readyTimeoutMs: 2000,
    onUnexpectedExit: (code) => {
      unexpectedCode = code;
    },
    spawnOverride: () => {
      const ch = spawn(
        process.execPath,
        [
          "-e",
          `process.stdout.write("READY\\n");
           let buf = "";
           process.stdin.on("data", (d) => {
             buf += d.toString();
             for (const l of buf.split("\\n")) {
               if (l.includes('"quit"')) process.exit(0);
             }
           });`,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      const origWrite = ch.stdin.write.bind(ch.stdin);
      ch.stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
        lines.push(String(chunk).trim());
        return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof ch.stdin.write;
      return ch;
    },
  });
  assert.equal(hud.isRunning(), true);
  hud.show({ rect: { x: 10, y: 20, w: 100, h: 40 }, label: "Click Filter", accent: "#6366f1" });
  hud.hide();
  await hud.stop();
  assert.equal(hud.isRunning(), false);
  assert.equal(unexpectedCode, undefined);
  assert.ok(lines.some((l) => l.includes('"action":"show"') && l.includes("Click Filter")));
  assert.ok(lines.some((l) => l.includes('"action":"hide"')));
  assert.ok(lines.some((l) => l.includes('"action":"quit"')));
});

test("MacOsHudDaemon serializes concurrent starts, survives EPIPE, and fires crash callback cleanly", async () => {
  let spawnCount = 0;
  let crashed = false;
  const hud = new MacOsHudDaemon();
  const makeSlowChild = () => {
    spawnCount += 1;
    return spawn(
      process.execPath,
      [
        "-e",
        `setTimeout(() => process.stdout.write("READY\\n"), 80);
         process.stdin.on("data", (d) => {
           if (d.toString().includes("crash")) process.exit(42);
         });`,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
  };
  // Concurrent starts share a single flight -> only 1 child spawned!
  await Promise.all([
    hud.start({
      readyTimeoutMs: 2000,
      spawnOverride: makeSlowChild,
      onUnexpectedExit: (code) => {
        if (code === 42) crashed = true;
      },
    }),
    hud.start({ readyTimeoutMs: 2000, spawnOverride: makeSlowChild }),
  ]);
  assert.equal(spawnCount, 1);
  assert.equal(hud.isRunning(), true);

  // Trigger unexpected crash and verify callback fires & state clears
  hud.show({ rect: { x: 1, y: 2, w: 20, h: 20 }, label: "crash" });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(crashed, true);
  assert.equal(hud.isRunning(), false);
  // Writing after exit / EPIPE must not throw
  hud.show({ rect: { x: 1, y: 2, w: 20, h: 20 }, label: "after-crash" });
});

test("PresenterBrowserManager scroll-only refresh updates floating HUD during recording without DOM injection or duplicate timeline events", async () => {
  const pw = await import("playwright").catch(() => undefined);
  if (!pw || !fs.existsSync(pw.chromium.executablePath())) return;
  const http = await import("node:http");
  const { PresenterBrowserManager } = await import("../src/presenter/browser.ts");
  const { buildPresenterDeck } = await import("../src/presenter/model.ts");
  const { PresenterManager } = await import("../src/presenter/session.ts");
  const { EventBus } = await import("../src/bus.ts");
  const { ensureProject } = await import("../src/workdir/layout.ts");
  const { writeStoryboard } = await import("../src/storyboard/store.ts");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-hud-scroll-"));
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      `<body style="min-height:2000px;padding-top:300px"><button id="b">ScrollTarget</button></body>`,
    );
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address() as import("node:net").AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const bus = new EventBus();
  const mgr = new PresenterManager(bus);
  const bm = new PresenterBrowserManager();

  try {
    const root = path.join(tmp, "root");
    const proj = ensureProject(root, { project: "hud-scroll", appName: "App", appUrl: baseUrl });
    writeStoryboard(
      proj.dir,
      `title: "Scroll HUD"\nstart_url: "/"\nscenes:\n  - id: 01-s\n    title: "S"\n    goal: "G"\n    steps:\n      - do: click\n        target: { role: button, name: "ScrollTarget" }\n`,
    );
    const deck = buildPresenterDeck(proj.dir, {
      appDir: path.join(root, "apps", "app"),
      storyboardVersion: 1,
      projectSlug: "hud-scroll",
    });
    await mgr.start({ projectDir: proj.dir, deck, mode: "follow", overlays: true });
    const session = mgr.active();
    assert.ok(session);

    const hudCalls: ({ box: { x: number; y: number; w: number; h: number } } | null)[] = [];
    let recordingActive = true;
    await bm.launch({
      root,
      appSlug: "app",
      appBaseUrl: baseUrl,
      session,
      manager: mgr,
      headless: true,
      suppressDomOverlay: () => recordingActive,
      isHudActive: () => recordingActive,
      onHudOverlay: (p) => hudCalls.push(p),
    });

    const page = bm.currentPage();
    assert.ok(page);
    const beforeEvents = session.getEvents().length;
    const firstY = hudCalls.at(-1)?.box.y;
    assert.ok(typeof firstY === "number" && firstY > 200);

    // Scroll page down 150px and invoke scroll-only syncOverlay({ recordGeometry: false })!
    await page.evaluate("window.scrollTo(0, 150)");
    await bm.syncOverlay({ recordGeometry: false });
    const afterY = hudCalls.at(-1)?.box.y;
    assert.ok(
      typeof afterY === "number" && afterY < firstY - 100,
      `expected HUD y to move up: ${firstY} -> ${afterY}`,
    );
    // Zero duplicate timeline events AND zero DOM overlay nodes injected!
    assert.equal(session.getEvents().length, beforeEvents);
    const hasDomOverlay = await page.evaluate(
      "Boolean(document.getElementById('__demo_rec_presenter_overlay__'))",
    );
    assert.equal(hasDomOverlay, false);

    // Turning recording off hides HUD cleanly
    recordingActive = false;
    await bm.syncOverlay({ recordGeometry: false });
    assert.equal(hudCalls.at(-1), null);
  } finally {
    await bm.close();
    await mgr.stop();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  "MacOsHudDaemon compiles real Swift HUD binary, prints READY, accepts show/hide/quit (Darwin only)",
  { skip: !hudSupportInfo().available && "macOS swiftc unavailable" },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-hud-swift-"));
    const hud = new MacOsHudDaemon();
    try {
      const bin = ensureMacOsHudBinary(tmp);
      assert.ok(fs.existsSync(bin));
      await hud.start({ cacheDir: tmp, readyTimeoutMs: 5000 });
      assert.equal(hud.isRunning(), true);
      hud.show({ rect: { x: 120, y: 140, w: 180, h: 44 }, label: "HUD Smoke", accent: "#22c55e" });
      await new Promise((r) => setTimeout(r, 150));
      hud.hide();
      await hud.stop();
      assert.equal(hud.isRunning(), false);
    } finally {
      await hud.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);
