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
