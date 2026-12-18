import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MacOsSckSession,
  ensureMacOsSckBinary,
  probeSckCapability,
  resolvePresenterBackend,
} from "../src/presenter/capture-macos.ts";
import { swiftcPath } from "../src/presenter/hotkey-macos.ts";

test("resolvePresenterBackend selects ScreenCaptureKit when ready and falls back cleanly to CDP", () => {
  const ready = { available: true, screenRecordingGranted: true, osVersion: "15.2.0" };
  const denied = {
    available: true,
    screenRecordingGranted: false,
    reason: "macOS Screen Recording permission not granted",
  };
  const linux = { available: false, screenRecordingGranted: false, reason: "macOS-only" };

  // auto + headed + pid + granted -> screencapturekit
  assert.deepEqual(resolvePresenterBackend("auto", { headed: true, pid: 1234, probe: ready }), {
    backend: "screencapturekit",
  });
  // auto + headless -> cdp with clear fallbackReason
  const hl = resolvePresenterBackend("auto", { headed: false, pid: 1234, probe: ready });
  assert.equal(hl.backend, "cdp");
  assert.match(hl.fallbackReason ?? "", /headless/);
  // auto + denied TCC -> cdp with clear fallbackReason
  const dn = resolvePresenterBackend("auto", { headed: true, pid: 1234, probe: denied });
  assert.equal(dn.backend, "cdp");
  assert.match(dn.fallbackReason ?? "", /Screen Recording/);
  // explicit screencapturekit + denied -> throws actionable error
  assert.throws(
    () => resolvePresenterBackend("screencapturekit", { headed: true, pid: 1234, probe: denied }),
    /Screen Recording/,
  );
  // explicit screencapturekit + non-macOS -> throws
  assert.throws(
    () => resolvePresenterBackend("screencapturekit", { headed: true, pid: 1234, probe: linux }),
    /macOS-only/,
  );
  // explicit cdp -> always cdp
  assert.deepEqual(resolvePresenterBackend("cdp", { headed: true, pid: 1234, probe: ready }), {
    backend: "cdp",
  });
});

test("MacOsSckSession lifecycle (cross-platform mock): READY/STOP/DONE handshake & output validation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-sck-mock-"));
  const outMp4 = path.join(tmp, "raw.mp4");
  const outAppAudio = path.join(tmp, "app-audio.wav");
  let capturedArgs: string[] = [];
  try {
    const sess = new MacOsSckSession();
    const started = await sess.start({
      pid: 4242,
      outFile: outMp4,
      fps: 30,
      crop: { x: 0, y: 88, w: 1280, h: 720 },
      width: 2560,
      height: 1440,
      showCursor: true,
      appAudioFile: outAppAudio,
      spawnOverride: (args) => {
        capturedArgs = args;
        return spawn(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs");
             fs.writeFileSync(${JSON.stringify(outMp4)}, Buffer.alloc(1024, 1));
             fs.writeFileSync(${JSON.stringify(outAppAudio)}, Buffer.alloc(128, 2));
             process.stdout.write("READY 1700000000000 2560 1440\\n");
             process.stdin.on("data", (d) => {
               if (d.toString().includes("STOP")) {
                 process.stdout.write("DONE 1700000002500 75\\n");
                 process.exit(0);
               }
             });`,
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        );
      },
    });
    assert.deepEqual(started, { t0: 1700000000000, width: 2560, height: 1440 });
    assert.ok(capturedArgs.includes("--crop"));
    assert.ok(capturedArgs.includes("0,88,1280,720"));
    assert.ok(capturedArgs.includes("--cursor"));
    assert.ok(capturedArgs.includes("--app-audio"));

    const stopped = await sess.stop();
    assert.equal(stopped.endTs, 1700000002500);
    assert.equal(stopped.frames, 75);
    assert.equal(stopped.rawVideo, outMp4);
    assert.equal(stopped.appAudioFile, outAppAudio);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  "ScreenCaptureKit Swift helper compiles cleanly and answers --check non-intrusively (Darwin only)",
  { skip: (process.platform !== "darwin" || !swiftcPath()) && "macOS swiftc unavailable" },
  () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-sck-swift-"));
    try {
      const bin = ensureMacOsSckBinary(tmp);
      assert.ok(fs.existsSync(bin));
      const probe = probeSckCapability({ cacheDir: tmp });
      assert.equal(probe.available, true);
      assert.equal(typeof probe.screenRecordingGranted, "boolean");
      assert.ok(probe.osVersion && /^\d+\.\d+\.\d+$/.test(probe.osVersion));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);
