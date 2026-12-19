import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultConfig } from "../src/config.ts";
import { defaultProbes, runDoctor } from "../src/doctor.ts";
import { ffmpeg, ffprobe, run } from "../src/media/ffmpeg.ts";
import {
  MacOsSckSession,
  ensureMacOsSckBinary,
  parseSckDoneLine,
  parseSckReadyLine,
  probeSckCapability,
  resolvePresenterBackend,
  windowTitleMatchesHint,
} from "../src/presenter/capture-macos.ts";
import { swiftcPath } from "../src/presenter/hotkey-macos.ts";
import { buildPresenterDeck } from "../src/presenter/model.ts";
import { PresenterRecorderManager, buildManualTakeEdit } from "../src/presenter/recorder.ts";
import { PresenterSession } from "../src/presenter/session.ts";
import { writeStoryboard } from "../src/storyboard/store.ts";
import { ensureProject } from "../src/workdir/layout.ts";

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
      windowBounds: { x: 100, y: 60, w: 1280, h: 808 },
      titleHint: "Acme Pulse",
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
             // Split READY across two chunks to verify newline-delimited framing!
             process.stdout.write("READY 1700000000000 2560 14");
             setTimeout(() => process.stdout.write("40\\n"), 20);
             process.stdin.on("data", (d) => {
               if (d.toString().includes("STOP")) {
                 process.stdout.write("DONE 1700000002500 75 2500 180\\n");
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
    assert.ok(capturedArgs.includes("--window-bounds"));
    assert.ok(capturedArgs.includes("100,60,1280,808"));
    assert.ok(capturedArgs.includes("--title"));
    assert.ok(capturedArgs.includes("--cursor"));
    assert.ok(capturedArgs.includes("--app-audio"));

    const stopped = await sess.stop();
    assert.equal(stopped.endTs, 1700000002500);
    assert.equal(stopped.frames, 75);
    assert.equal(stopped.durationMs, 2500);
    assert.equal(stopped.appAudioOffsetMs, 180);
    assert.equal(stopped.rawVideo, outMp4);
    assert.equal(stopped.appAudioFile, outAppAudio);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("windowTitleMatchesHint rejects contradictory substring sibling titles and >120-char differences", () => {
  assert.equal(windowTitleMatchesHint("Dashboard — Chromium", "Dashboard"), true);
  assert.equal(windowTitleMatchesHint("Dashboard - Google Chrome for Testing", "Dashboard"), true);
  // Contradictory sibling containing "Dashboard" as a substring MUST be rejected!
  assert.equal(windowTitleMatchesHint("Private Dashboard — Chromium", "Dashboard"), false);
  // Missing/blank candidate window title MUST be rejected when a non-empty hint is supplied (fail-closed)!
  assert.equal(windowTitleMatchesHint(undefined, "Dashboard"), false);
  assert.equal(windowTitleMatchesHint("", "Dashboard"), false);
  assert.equal(windowTitleMatchesHint("   ", "Dashboard"), false);
  // Empty hint stays optional
  assert.equal(windowTitleMatchesHint(undefined, ""), true);
  // Titles differing only beyond character 120 MUST be rejected (no truncation)!
  const prefix = "A".repeat(130);
  assert.equal(windowTitleMatchesHint(`${prefix} Secret — Chromium`, `${prefix} Managed`), false);
  assert.equal(windowTitleMatchesHint(`${prefix} Managed — Chromium`, `${prefix} Managed`), true);
});

test("MacOsSckSession rejects post-READY crash, missing DONE, 0 frames, and malformed protocol lines", async () => {
  assert.equal(parseSckReadyLine("READY 1700 1920"), undefined);
  assert.equal(parseSckReadyLine("READY 1700 0 1080"), undefined);
  // Strict 4-field DONE required (rejects truncated/legacy 2-field DONE!)
  assert.equal(parseSckDoneLine("DONE 1700001000 30"), undefined);
  assert.equal(parseSckDoneLine("DONE 1700001000 30 0 0"), undefined);
  assert.deepEqual(parseSckDoneLine("DONE 1700001000 30 1000 -45"), {
    endTs: 1700001000,
    frames: 30,
    durationMs: 1000,
    appAudioOffsetMs: -45,
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-sck-fail-"));
  const outMp4 = path.join(tmp, "partial.mp4");
  try {
    // 1. Post-READY crash fires onUnexpectedExit and stop() rejects!
    let unexpected = "";
    const s1 = new MacOsSckSession();
    await s1.start({
      pid: 1,
      outFile: outMp4,
      fps: 30,
      crop: { x: 0, y: 0, w: 640, h: 360 },
      width: 640,
      height: 360,
      showCursor: true,
      onUnexpectedExit: (r) => {
        unexpected = r;
      },
      spawnOverride: () =>
        spawn(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs");
             fs.writeFileSync(${JSON.stringify(outMp4)}, Buffer.alloc(1024, 1));
             process.stdout.write("READY 1700000000000 640 360\\n");
             setTimeout(() => { process.stderr.write("stream lost\\n"); process.exit(1); }, 40);`,
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        ),
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.match(unexpected, /stream lost/);
    await assert.rejects(() => s1.stop(), /stopped unexpectedly/);

    // 2. Exit 0 without DONE rejects even though partial.mp4 exists!
    const s2 = new MacOsSckSession();
    await s2.start({
      pid: 1,
      outFile: outMp4,
      fps: 30,
      crop: { x: 0, y: 0, w: 640, h: 360 },
      width: 640,
      height: 360,
      showCursor: true,
      spawnOverride: () =>
        spawn(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs");
             fs.writeFileSync(${JSON.stringify(outMp4)}, Buffer.alloc(1024, 1));
             process.stdout.write("READY 1700000000000 640 360\\n");
             process.stdin.on("data", () => process.exit(0));`,
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        ),
    });
    await assert.rejects(() => s2.stop(), /without DONE confirmation/);

    // 3. DONE with 0 frames rejects!
    const s3 = new MacOsSckSession();
    await s3.start({
      pid: 1,
      outFile: outMp4,
      fps: 30,
      crop: { x: 0, y: 0, w: 640, h: 360 },
      width: 640,
      height: 360,
      showCursor: true,
      spawnOverride: () =>
        spawn(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs");
             fs.writeFileSync(${JSON.stringify(outMp4)}, Buffer.alloc(1024, 1));
             process.stdout.write("READY 1700000000000 640 360\\n");
             process.stdin.on("data", () => { process.stdout.write("DONE 1700000001000 0 1000 0\\n"); process.exit(0); });`,
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        ),
    });
    await assert.rejects(() => s3.stop(), /captured 0 frames/);
    // 4. Unterminated DONE without trailing newline rejects!
    const s4 = new MacOsSckSession();
    await s4.start({
      pid: 1,
      outFile: outMp4,
      fps: 30,
      crop: { x: 0, y: 0, w: 640, h: 360 },
      width: 640,
      height: 360,
      showCursor: true,
      spawnOverride: () =>
        spawn(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs");
             fs.writeFileSync(${JSON.stringify(outMp4)}, Buffer.alloc(1024, 1));
             process.stdout.write("READY 1700000000000 640 360\\n");
             process.stdin.on("data", () => { process.stdout.write("DONE 1700000001000 30 1000 0"); process.exit(0); });`,
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        ),
    });
    await assert.rejects(() => s4.stop(), /without DONE confirmation/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("doctor reports macOS native capture status accurately via sckProbe", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-doctor-sck-"));
  try {
    const cfg = defaultConfig(tmp);
    cfg.root = path.join(tmp, "root");
    const baseProbes = {
      ...defaultProbes,
      ensureWritable: () => {},
      chromiumPath: async () => "/fake/chromium",
    };
    const granted = await runDoctor(cfg, {
      ...baseProbes,
      sckProbe: () => ({ available: true, screenRecordingGranted: true, osVersion: "15.2.0" }),
    });
    assert.equal(granted.find((c) => c.name === "macOS native capture")?.status, "pass");

    const denied = await runDoctor(cfg, {
      ...baseProbes,
      sckProbe: () => ({
        available: true,
        screenRecordingGranted: false,
        reason: "Screen Recording permission not granted",
      }),
    });
    assert.equal(denied.find((c) => c.name === "macOS native capture")?.status, "warn");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

test(
  "PresenterRecorderManager wires ScreenCaptureKit backend (mocked native MP4 + app-audio mix) and auto-falls back to CDP on startup failure",
  { skip: !hasFfmpeg && "needs ffmpeg" },
  async () => {
    const pw = await import("playwright").catch(() => undefined);
    if (!pw || !fs.existsSync(pw.chromium.executablePath())) return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-sck-e2e-"));
    const cfg = defaultConfig(tmp);
    cfg.root = path.join(tmp, "root");
    cfg.fps = 15;
    cfg.output = { width: 960, height: 540 };
    const browser = await pw.chromium.launch({ headless: true });
    try {
      const proj = ensureProject(cfg.root, {
        project: "sck-e2e",
        appName: "SckApp",
        appUrl: "http://127.0.0.1:9",
      });
      writeStoryboard(
        proj.dir,
        `title: "SCK E2E"\nstart_url: "/"\nscenes:\n  - id: 01-main\n    title: "Main"\n    goal: "Show main"\n    steps:\n      - do: click\n        target: { role: button, name: "Go" }\n        mark: go-clicked\n`,
      );
      const deck = buildPresenterDeck(proj.dir, {
        appDir: path.join(cfg.root, "apps", "sckapp"),
        storyboardVersion: 1,
        projectSlug: "sck-e2e",
      });
      const session = new PresenterSession({ projectDir: proj.dir, deck });
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      await page.setContent("<html><body><h1>SCK Test</h1><button>Go</button></body></html>");

      // Prepare a genuinely SPARSE VFR H.264 MP4 (frames ONLY at t=0s and t=4s, mimicking a 4s static screen!)
      // plus a 48 kHz WAV app-audio fixture so we verify CFR normalization + coupled cut inside the static period!
      const png0 = path.join(tmp, "f0.png");
      const png1 = path.join(tmp, "f1.png");
      await ffmpeg(["-f", "lavfi", "-i", "color=c=navy:s=1280x720:d=0.1", "-frames:v", "1", png0]);
      await ffmpeg(["-f", "lavfi", "-i", "color=c=teal:s=1280x720:d=0.1", "-frames:v", "1", png1]);
      const ffconcat = path.join(tmp, "vfr.ffconcat");
      fs.writeFileSync(
        ffconcat,
        `ffconcat version 1.0\nfile '${png0}'\nduration 4.0\nfile '${png1}'\nduration 0.1\nfile '${png1}'\n`,
      );
      const fixtureMp4 = path.join(tmp, "fixture-vfr.mp4");
      const fixtureAppWav = path.join(tmp, "fixture-app.wav");
      await ffmpeg([
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        ffconcat,
        "-fps_mode",
        "vfr",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        fixtureMp4,
      ]);
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=520:duration=3.5",
        "-ac",
        "1",
        "-ar",
        "48000",
        "-c:a",
        "pcm_s16le",
        fixtureAppWav,
      ]);

      const recorder = new PresenterRecorderManager();
      const grantedProbe = () => ({
        available: true,
        screenRecordingGranted: true,
        osVersion: "15.2.0",
      });

      // 1. Happy path: backend "auto" selects ScreenCaptureKit, mixes app-audio, produces valid coupled edit!
      const st = await recorder.start({
        projectDir: proj.dir,
        session,
        page,
        config: cfg,
        backend: "auto",
        headed: true,
        chromiumPid: 9999,
        captureAppAudio: true,
        windowMetrics: {
          screenX: 50,
          screenY: 50,
          outerWidth: 1280,
          outerHeight: 800,
          innerWidth: 1280,
          innerHeight: 720,
          dpr: 1,
        },
        probeSck: grantedProbe,
        transcribe: async () => [{ w: "Hello", s: 0.2, e: 0.6 }],
        sckSpawnOverride: (cliArgs) => {
          const outIdx = cliArgs.indexOf("--out");
          const audioIdx = cliArgs.indexOf("--app-audio");
          const outPath = cliArgs[outIdx + 1] as string;
          const appAudioPath = audioIdx >= 0 ? (cliArgs[audioIdx + 1] as string) : "";
          const t0 = Date.now();
          return spawn(
            process.execPath,
            [
              "-e",
              `const fs = require("node:fs");
               fs.copyFileSync(${JSON.stringify(fixtureMp4)}, ${JSON.stringify(outPath)});
               if (${JSON.stringify(appAudioPath)}) fs.copyFileSync(${JSON.stringify(fixtureAppWav)}, ${JSON.stringify(appAudioPath)});
               process.stdout.write("READY ${t0} 1280 720\\n");
               process.stdin.on("data", (d) => {
                 if (d.toString().includes("STOP")) {
                   process.stdout.write("DONE ${t0 + 4000} 2 4000 250\\n");
                   process.exit(0);
                 }
               });`,
            ],
            { stdio: ["pipe", "pipe", "pipe"] },
          );
        },
      });
      assert.equal(st.backend, "screencapturekit");
      const fin = await recorder.stop();
      assert.equal(fin.backend, "screencapturekit");
      assert.equal(fin.hasAudio, true);
      const meta1 = JSON.parse(fs.readFileSync(path.join(fin.takeDir, "take.json"), "utf8")) as {
        captureBackend: string;
        mixedAppAudio: boolean;
        status: string;
      };
      assert.equal(meta1.captureBackend, "screencapturekit");
      assert.equal(meta1.mixedAppAudio, true);
      assert.equal(meta1.status, "ok");

      // Build coupled edit WITH A CUT INSIDE THE 0..4s STATIC PERIOD ([1000..2000]) AND ACTUALLY RENDER DRAFT!
      const editRes = await buildManualTakeEdit({
        projectDir: proj.dir,
        config: cfg,
        takeId: fin.takeId,
        cuts: [{ startMs: 1000, endMs: 2000, note: "cut inside static period" }],
        renderDraft: true,
      });
      assert.equal(editRes.timeline.coupled, true);
      assert.equal(editRes.timeline.totals.fullMs, 3000);
      assert.ok(editRes.draft);
      const v0 = editRes.draft.variants[0];
      assert.ok(v0);
      const draftMp4 = path.join(proj.dir, v0.dir, v0.files.full);
      assert.ok(fs.existsSync(draftMp4));
      // Verify CFR raw.mp4 is exact 4.0s AND has dense decoded video frames (~60 frames at 15 fps)!
      const countVideoFrames = async (file: string): Promise<number> => {
        const { stdout } = await run("ffprobe", [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-count_frames",
          "-show_entries",
          "stream=nb_read_frames",
          "-of",
          "default=noprint_wrappers=1:nokey=1",
          file,
        ]);
        return Number.parseInt(stdout.trim(), 10);
      };
      const rawPath = path.join(fin.takeDir, "raw.mp4");
      const rawProbed = await ffprobe(rawPath);
      assert.ok(
        rawProbed.duration >= 3.85 && rawProbed.duration <= 4.15,
        `expected CFR raw.mp4 ~4.0s, got ${rawProbed.duration}s`,
      );
      const rawFrames = await countVideoFrames(rawPath);
      assert.ok(
        rawFrames >= 55 && rawFrames <= 65,
        `expected ~60 CFR frames in 4.0s@15fps raw.mp4 (not sparse VFR), got ${rawFrames}`,
      );
      const probed = await ffprobe(draftMp4);
      // Neutral brand title card (~3.3s) + 3.0s retained coupled footage = ~6.3s (1.0s excised from 4.0s static period!)
      assert.ok(
        probed.duration >= 5.5 && probed.duration <= 7.0,
        `expected rendered draft ~6.3s (title card + 3.0s cut from 4.0s sparse VFR), got ${probed.duration}s`,
      );
      const draftFrames = await countVideoFrames(draftMp4);
      assert.ok(
        draftFrames >= 80 && draftFrames <= 110,
        `expected ~95 decoded video frames in ~6.3s@15fps draft MP4, got ${draftFrames}`,
      );

      // 2. Runtime auto-fallback: SCK helper crashes at startup -> `auto` falls back cleanly to CDP!
      const st2 = await recorder.start({
        projectDir: proj.dir,
        session,
        page,
        config: cfg,
        backend: "auto",
        headed: true,
        chromiumPid: 9999,
        windowMetrics: {
          screenX: 50,
          screenY: 50,
          outerWidth: 1280,
          outerHeight: 800,
          innerWidth: 1280,
          innerHeight: 720,
          dpr: 1,
        },
        probeSck: grantedProbe,
        sckSpawnOverride: () =>
          spawn(
            process.execPath,
            ["-e", 'process.stderr.write("window minimized\\n"); process.exit(1);'],
            {
              stdio: ["pipe", "pipe", "pipe"],
            },
          ),
      });
      assert.equal(st2.backend, "cdp");
      assert.match(st2.fallbackReason ?? "", /window minimized/);
      await recorder.abort("test done");

      // 3. Missing windowMetrics under explicit `screencapturekit` refuses instead of fabricating chrome=0!
      await assert.rejects(
        () =>
          recorder.start({
            projectDir: proj.dir,
            session,
            page,
            config: cfg,
            backend: "screencapturekit",
            headed: true,
            chromiumPid: 9999,
            probeSck: grantedProbe,
          }),
        /could not measure Chromium outer window bounds/,
      );
    } finally {
      await browser.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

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
