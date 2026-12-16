/**
 * Item 35 — The run-3 long tail (R3-16, R3-21, R3-25):
 *   1. Live ffmpeg progress for take encode (`encodeMaster` + `formatProgress`) & Quality Check (`runQa`)
 *   2. Discard unfinished takes (`discardUnfinishedTake` + `POST /api/take-discard` + Recording tab UI)
 *   3. Direct `time:` editing on the Storyboard tab (`updateSceneTime` + `POST /api/storyboard-scene-time` + Storyboard UI)
 *   4. QA `length` check comparing rendered finals against the brief's target budget (`checkLength` + `sameFinding`/`contentKey` + Render tab)
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { encodeMaster } from "../src/browser/capture/screencast.ts";
import { defaultConfig } from "../src/config.ts";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import { ROUTE_COST } from "../src/panel/cost.ts";
import { discardUnfinishedTake } from "../src/panel/stage-routes.ts";
import { contentKey, sameFinding } from "../src/qa/identity.ts";
import { checkLength, readQa, runQa } from "../src/qa/run.ts";
import { formatProgress } from "../src/recorder/progress.ts";
import { saveRecord, startRecord } from "../src/render/store.ts";
import { Runtime } from "../src/runtime.ts";
import {
  formatSceneTime,
  readStoryboard,
  updateSceneTime,
  writeStoryboard,
} from "../src/storyboard/store.ts";
import { ensureProject } from "../src/workdir/layout.ts";
import { acceptStage } from "../src/workdir/state.ts";

async function chromium() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const browserType = await chromium();
const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

test("Item 35 cost classes, formatSceneTime, formatProgress encode & QA length identity/contentKey", () => {
  assert.deepEqual(ROUTE_COST["take-discard"], ["none"]);
  assert.deepEqual(ROUTE_COST["storyboard-scene-time"], ["none"]);

  assert.equal(formatSceneTime(45_000), "45s");
  assert.equal(formatSceneTime(120_000), "2m");
  assert.equal(formatSceneTime(95_000), "1:35");

  const line = formatProgress({
    scene: { index: 2, total: 2, id: "02-end", title: "End" },
    step: { index: 1, total: 1, label: "pause" },
    fraction: 0.99,
    scenes: [],
    elapsedMs: 12_000,
    etaMs: 0,
    attempt: 1,
    phase: "encoding",
    encode: { fraction: 0.42, etaSec: 7 },
  });
  assert.match(line, /42 %/);
  assert.match(line, /~7s left/);

  assert.equal(
    sameFinding(
      { check: "length", identity: { kind: "short" } },
      { check: "length", identity: { kind: "short" } },
    ),
    true,
  );
  assert.equal(
    sameFinding(
      { check: "length", identity: { kind: "short" } },
      { check: "length", identity: { kind: "long" } },
    ),
    false,
  );

  // contentKey for "length" changes when brief Target length changes (invalidating old ignores!)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-len-ck-"));
  try {
    fs.writeFileSync(path.join(dir, "brief.md"), "- **Target length:** 10 min\n");
    const k1 = contentKey(dir, { voVersion: 1, take: "take-001" }, "length", undefined);
    fs.writeFileSync(path.join(dir, "brief.md"), "- **Target length:** 5 min\n");
    const k2 = contentKey(dir, { voVersion: 1, take: "take-001" }, "length", undefined);
    assert.notEqual(k1, k2, "brief Target length edit invalidates old length ignore key");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Item 35 backend: discardUnfinishedTake guards, updateSceneTime comment preservation & checkLength", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-r3lt-"));
  try {
    const cfg = defaultConfig(root);
    cfg.root = root;
    const proj = ensureProject(root, {
      project: "lt-proj",
      appName: "LongTailApp",
      appUrl: "http://127.0.0.1:9000",
      brief: [
        "# Demo brief: lt-proj",
        "",
        "- **App:** LongTailApp",
        "- **URL:** http://127.0.0.1:9000",
        "- **Target length:** 5 min",
      ].join("\n"),
    });

    // 1. updateSceneTime preserves comments, writes immutable v2, clears with null, rejects bad durations
    writeStoryboard(
      proj.dir,
      [
        "# Keep this header comment",
        "version: 1",
        'start_url: "/"',
        "scenes:",
        "  - id: 01-intro",
        '    title: "Intro"',
        "    # scene comment",
        "    steps:",
        "      - do: goto",
        '        url: "/"',
        "  - id: 02-detail",
        '    title: "Detail"',
        "    time: 30s",
        "    steps:",
        "      - do: pause",
        "        ms: 1s",
      ].join("\n"),
    );

    const v2 = updateSceneTime(proj.dir, 1, "01-intro", "1:15");
    assert.equal(v2.version, 2);
    assert.equal(v2.storyboard.scenes[0]?.time, 75_000);
    assert.match(v2.text, /# Keep this header comment/, "top comment preserved");
    assert.match(v2.text, /# scene comment/, "scene comment preserved");
    assert.equal(
      readStoryboard(proj.dir, 1)?.storyboard.scenes[0]?.time,
      undefined,
      "v1 stays immutable",
    );

    const v3 = updateSceneTime(proj.dir, 2, "02-detail", null);
    assert.equal(v3.version, 3);
    assert.equal(v3.storyboard.scenes[1]?.time, undefined, "null clears time:");

    assert.throws(() => updateSceneTime(proj.dir, 3, "01-intro", "0s"), /between "1s" and "1800s"/);
    assert.throws(() => updateSceneTime(proj.dir, 3, "missing", "30s"), /does not exist/);

    // 2. discardUnfinishedTake removes interrupted/failed/cancelled, refuses complete/recording/approved
    const mkTake = (id: string, status: string) => {
      const d = path.join(proj.dir, "takes", id);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(
        path.join(d, "take.json"),
        JSON.stringify({ take: id, storyboardVersion: 1, status }),
      );
      fs.writeFileSync(path.join(d, "events.jsonl"), '{"t":0,"type":"scene-start"}\n');
      return d;
    };
    const d1 = mkTake("take-001", "ok");
    const d2 = mkTake("take-002", "recording"); // interrupted (not actively recording)
    const d3 = mkTake("take-003", "failed");
    const d4 = mkTake("take-004", "recording"); // actively recording

    acceptStage(proj.dir, "storyboard", 1);
    acceptStage(proj.dir, "recording", 1);

    assert.throws(() => discardUnfinishedTake(proj.dir, "take-001"), /complete/);
    assert.throws(
      () => discardUnfinishedTake(proj.dir, "take-004", { beingRecorded: true }),
      /currently recording/,
    );
    assert.throws(() => discardUnfinishedTake(proj.dir, "../evil"), /invalid take id/);

    const r2 = discardUnfinishedTake(proj.dir, "take-002");
    assert.equal(r2.state, "interrupted");
    assert.ok(r2.freedBytes > 0);
    assert.equal(fs.existsSync(d2), false);

    const r3 = discardUnfinishedTake(proj.dir, "take-003");
    assert.equal(r3.state, "failed");
    assert.equal(fs.existsSync(d3), false);
    assert.equal(fs.existsSync(d1), true, "completed take untouched");
    assert.equal(fs.existsSync(d4), true, "recording take untouched");

    // 3. checkLength against 5 min target (4:15 to 5:30 window at -15% / +10%)
    const fakeCtx = (durationSec: number) =>
      ({
        projectDir: proj.dir,
        config: cfg,
        rec: { variants: [{ durationSec }] },
        t: { totals: { fullMs: durationSec * 1000 } },
      }) as Parameters<typeof checkLength>[0];

    const shortItems = checkLength(fakeCtx(180)); // 3:00 < 4:15
    assert.equal(shortItems.length, 1);
    assert.equal(shortItems[0]?.check, "length");
    assert.equal(shortItems[0]?.level, "warning");
    assert.equal(shortItems[0]?.high, true);
    assert.equal(shortItems[0]?.identity?.kind, "short");
    assert.match(shortItems[0]?.message ?? "", /short of the floor/);

    const fitItems = checkLength(fakeCtx(300)); // 5:00 fits
    assert.equal(fitItems.length, 0);

    const longItems = checkLength(fakeCtx(420)); // 7:00 > 5:30
    assert.equal(longItems.length, 1);
    assert.equal(longItems[0]?.identity?.kind, "long");
    assert.match(longItems[0]?.message ?? "", /over the ceiling/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Item 35 (ffmpeg): encodeMaster and runQa stream real progress & runQa reports length finding",
  { skip: !hasFfmpeg && "needs ffmpeg", timeout: 90_000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-r3lt-ff-"));
    try {
      const cfg = defaultConfig(root);
      cfg.root = root;
      const proj = ensureProject(root, {
        project: "ff-proj",
        appName: "FFApp",
        appUrl: "http://127.0.0.1:9000",
        brief: "- **Target length:** 3 min\n",
      });

      // 1. encodeMaster emits onProgress callbacks with 0..1 fraction
      const takeDir = path.join(proj.dir, "takes", "take-001");
      const framesDir = path.join(takeDir, "frames");
      fs.mkdirSync(framesDir, { recursive: true });
      const frameFile = path.join(framesDir, "f1.jpg");
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=320x180:d=1",
        "-frames:v",
        "1",
        "-y",
        frameFile,
      ]);
      const encodeUpdates: number[] = [];
      const rawMp4 = path.join(takeDir, "raw.mp4");
      await encodeMaster(
        takeDir,
        { frames: [{ index: 0, file: "f1.jpg", ts: 0, bytes: 100 }], t0: 0, endTs: 2000 },
        rawMp4,
        {
          fps: 10,
          onProgress: (p) => encodeUpdates.push(p.fraction),
        },
      );
      assert.ok(fs.existsSync(rawMp4));
      assert.ok(encodeUpdates.length >= 1, "encodeMaster emitted progress");
      assert.equal(encodeUpdates.at(-1), 1, "encodeMaster ended at fraction 1");

      // 2. runQa emits multi-stage progress (including ffmpeg media pass) & flags 3s video against 3m target!
      fs.mkdirSync(path.join(proj.dir, "edit"), { recursive: true });
      fs.writeFileSync(
        path.join(proj.dir, "edit", "timeline.v1.json"),
        JSON.stringify({
          version: 1,
          take: "take-001",
          voVersion: 1,
          scenes: [],
          full: [],
          totals: { fullMs: 3000, speechMs: 0, rawMs: 3000, cutMs: 0 },
        }),
      );
      const rec = startRecord(proj.dir, {
        kind: "final",
        basedOn: { annotations: 1 },
        timeline: 1,
        voVersion: 1,
        take: "take-001",
        by: "panel",
        options: { annotationTypes: "all", subtitles: false, logoBug: false },
        brands: ["neutral"],
        size: { width: 320, height: 180 },
      });
      const varDir = path.join(proj.dir, `render/v${rec.version}/neutral`);
      fs.mkdirSync(varDir, { recursive: true });
      const fullMp4 = path.join(varDir, "ff-proj_v1_neutral.mp4");
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=15:duration=3",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=24000:duration=3",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        "-y",
        fullMp4,
      ]);
      rec.status = "done";
      rec.variants = [
        {
          key: "neutral",
          brand: "neutral",
          dir: `render/v${rec.version}/neutral`,
          files: { full: "ff-proj_v1_neutral.mp4", scenes: [] },
          bytes: fs.statSync(fullMp4).size,
          durationSec: 3,
          reuseKey: "k",
        },
      ];
      saveRecord(proj.dir, rec);

      const qaProgress: { done: number; total: number; label: string }[] = [];
      const summary = await runQa({
        projectDir: proj.dir,
        config: cfg,
        rec,
        onProgress: (p) => qaProgress.push(p),
      });
      assert.ok(qaProgress.length >= 4, `runQa emitted step progress (got ${qaProgress.length})`);
      assert.ok(
        qaProgress.some((p) => p.label.includes("scanning picture & audio")),
        "runQa reported ffmpeg media scan progress",
      );
      const report = readQa(proj.dir, rec.version);
      assert.ok(
        report?.items.some((it) => it.check === "length" && it.identity?.kind === "short"),
        "runQa persisted length finding in qa.json",
      );
      assert.ok((summary.high ?? 0) >= 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "Item 35 (Playwright E2E): Storyboard inline time edit & Recording Discard unfinished take",
  { skip: !browserType && "needs Playwright Chromium", timeout: 90_000 },
  async () => {
    if (!browserType) return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-r3lt-ui-"));
    const cfg = defaultConfig(root);
    cfg.root = root;
    cfg.panelPort = 0;
    const proj = ensureProject(root, {
      project: "ui-lt",
      appName: "UiLongTail",
      appUrl: "http://127.0.0.1:9000",
      brief: "- **Target length:** 2 min\n",
    });
    writeStoryboard(
      proj.dir,
      [
        "version: 1",
        'start_url: "/"',
        "scenes:",
        "  - id: 01-home",
        '    title: "Home Overview"',
        "    time: 30s",
        "    steps:",
        "      - do: goto",
        '        url: "/"',
      ].join("\n"),
    );
    acceptStage(proj.dir, "storyboard", 1);

    // Seed one complete take-001 and one interrupted unfinished take-002
    const t1Dir = path.join(proj.dir, "takes", "take-001");
    fs.mkdirSync(t1Dir, { recursive: true });
    fs.writeFileSync(
      path.join(t1Dir, "take.json"),
      JSON.stringify({ take: "take-001", storyboardVersion: 1, status: "ok", durationMs: 4000 }),
    );
    const t2Dir = path.join(proj.dir, "takes", "take-002");
    fs.mkdirSync(t2Dir, { recursive: true });
    fs.writeFileSync(
      path.join(t2Dir, "take.json"),
      JSON.stringify({
        take: "take-002",
        storyboardVersion: 1,
        status: "recording",
        startedAt: "2026-12-15T10:00:00Z",
      }),
    );

    const rt = new Runtime(() => cfg);
    rt.setActiveProject(proj.slug);
    let browser: import("playwright").Browser | undefined;
    try {
      const panel = await rt.ensurePanel();
      browser = await browserType.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1400, height: 850 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));

      // 1. Storyboard inline `Edit time` writes v2 and updates badge live!
      await page.goto(`${panel.url}#/storyboard/v1`);
      await page.waitForSelector('button[data-act="edit-scene-time"]');
      await page.click('button[data-act="edit-scene-time"]');
      await page.fill('input[data-field="scene-time"]', "1:15");
      await page.click('button[data-act="save-scene-time"]');
      await page.waitForFunction('location.hash.includes("/storyboard/v2")');
      await page.waitForSelector("[data-scene-time]");
      assert.match(await page.locator("[data-scene-time]").innerText(), /1 min 15 s/);
      assert.equal(readStoryboard(proj.dir, 2)?.storyboard.scenes[0]?.time, 75_000);
      // Re-opening Edit time pre-fills round-trippable "1:15"
      await page.click('button[data-act="edit-scene-time"]');
      assert.equal(await page.locator('input[data-field="scene-time"]').inputValue(), "1:15");
      await page.click('button[data-act="cancel-scene-time"]');

      // 2. Recording tab: completed take-001 has NO Discard button; interrupted take-002 DOES and removes on confirm!
      await page.goto(`${panel.url}#/recording`);
      await page.waitForSelector('button[data-act="discard-take"][data-take="take-002"]');
      assert.equal(
        await page.locator('button[data-act="discard-take"][data-take="take-001"]').count(),
        0,
        "completed take has no Discard button",
      );
      await page.click('button[data-act="discard-take"][data-take="take-002"]');
      const confirmBtn = page.locator('button[data-confirm="true"]');
      await confirmBtn.waitFor({ state: "visible" });
      await confirmBtn.click();
      await page.waitForFunction("!document.querySelector('[data-take=\"take-002\"]')");
      assert.equal(fs.existsSync(t2Dir), false, "take-002 deleted from disk");
      assert.equal(fs.existsSync(t1Dir), true, "take-001 untouched");

      assert.deepEqual(errors, [], "zero page errors");
      await page.close();
    } finally {
      await browser?.close().catch(() => {});
      await rt.shutdown().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
