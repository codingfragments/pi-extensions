/**
 * Item 35 — The run-3 long tail (R3-16, R3-21, R3-25):
 *   1. Live ffmpeg progress for take encode (`encodeMaster` + `formatProgress`) & Quality Check (`runQa`)
 *   2. Fail-closed Discard for unfinished takes (numeric sorting, active-recording veto, cross-project &
 *      startedAt guards, monotonic high-water take IDs, unsent-note confirmation, valid take.json required)
 *   3. Direct `time:` editing on the Storyboard tab (exact-minute `2min` & fractional `1.5s` round-trips,
 *      YAML anchor protection, stale-base guard, `vN.length.json` + `vN.checks.json` preservation)
 *   4. QA `length` check (explicit `coverage.length.evaluated`, finding-scope ignore lifecycle with
 *      tolerance-aware `contentKey` invalidation, QA cancellation preserving prior valid report)
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { encodeMaster } from "../src/browser/capture/screencast.ts";
import { plannedFor } from "../src/budget/project.ts";
import { readStoryboardChecks, writeStoryboardChecks } from "../src/confidence/storyboard.ts";
import { defaultConfig } from "../src/config.ts";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import { ROUTE_COST } from "../src/panel/cost.ts";
import { discardUnfinishedTake, runState } from "../src/panel/stage-routes.ts";
import { contentKey, sameFinding } from "../src/qa/identity.ts";
import { addIgnore, listIgnores, removeIgnore } from "../src/qa/ignores.ts";
import { checkLength, qaFile, readQa, runQa, runQaSafe } from "../src/qa/run.ts";
import { formatProgress } from "../src/recorder/progress.ts";
import { addNote } from "../src/recording/notes.ts";
import { saveRecord, startRecord } from "../src/render/store.ts";
import { Runtime } from "../src/runtime.ts";
import {
  formatSceneTime,
  readStoryboard,
  updateSceneTime,
  writeStoryboard,
} from "../src/storyboard/store.ts";
import { listTakes } from "../src/tools/take.ts";
import { parseDuration } from "../src/util/duration.ts";
import { ensureProject } from "../src/workdir/layout.ts";
import { acceptStage } from "../src/workdir/state.ts";
import { createNextNumberedDir } from "../src/workdir/versioning.ts";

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

test("Item 35 cost classes, lossless formatSceneTime round-trips, formatProgress encode & tolerance-aware length contentKey", () => {
  assert.deepEqual(ROUTE_COST["take-discard"], ["none"]);
  assert.deepEqual(ROUTE_COST["storyboard-scene-time"], ["none"]);

  // Every formatted duration round-trips EXACTLY through parseDuration!
  for (const ms of [1000, 1500, 2750, 45_000, 60_000, 75_000, 120_000, 1_800_000]) {
    const formatted = formatSceneTime(ms);
    assert.equal(
      parseDuration(formatted, "time"),
      ms,
      `formatSceneTime(${ms}) -> "${formatted}" round-trips losslessly`,
    );
  }
  assert.equal(formatSceneTime(1500), "1.5s");
  assert.equal(formatSceneTime(120_000), "2min");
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

  // contentKey reflects configured tolerances (not just raw brief text!)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-len-ck-"));
  try {
    fs.writeFileSync(path.join(dir, "brief.md"), "- **Target length:** 10 min\n");
    const c1 = { length: { toleranceUnderPct: 15, toleranceOverPct: 10 } };
    const c2 = { length: { toleranceUnderPct: 5, toleranceOverPct: 5 } };
    const k1 = contentKey(dir, { voVersion: 1, take: "take-001" }, "length", undefined, c1);
    const k2 = contentKey(dir, { voVersion: 1, take: "take-001" }, "length", undefined, c2);
    assert.notEqual(k1, k2, "changing configured length tolerances invalidates length contentKey");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Item 35 backend: fail-closed discard guards, numeric 999/1000 sort, monotonic highwater, exact-min/anchor/stale storyboard edits & checkLength", () => {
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

    // 1. updateSceneTime: exact minutes ("2:00" -> 2min), fractional ("1.5s"), comments, stale base, YAML anchor protection!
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

    const v2 = updateSceneTime(proj.dir, 1, "01-intro", "2:00");
    assert.equal(v2.version, 2);
    assert.equal(
      v2.storyboard.scenes[0]?.time,
      120_000,
      "exact 2:00 minute parses & writes validly",
    );
    assert.match(v2.text, /# Keep this header comment/);
    assert.match(v2.text, /# scene comment/);

    // Stale base version v1 MUST be rejected once v2 exists!
    assert.throws(
      () => updateSceneTime(proj.dir, 1, "01-intro", "45s"),
      /no longer the latest version/,
    );

    const v3 = updateSceneTime(proj.dir, 2, "01-intro", "1.5s");
    assert.equal(v3.storyboard.scenes[0]?.time, 1500, "fractional 1.5s preserved losslessly");

    const v4 = updateSceneTime(proj.dir, 3, "02-detail", null);
    assert.equal(v4.storyboard.scenes[1]?.time, undefined, "null clears time:");

    // Anchored YAML scalar MUST be refused rather than silently mutating sibling scene!
    writeStoryboard(
      proj.dir,
      [
        "version: 5",
        'start_url: "/"',
        "scenes:",
        "  - id: 01-a",
        '    title: "A"',
        "    time: &shared 45s",
        "    steps:",
        "      - do: pause",
        "        ms: 1s",
        "  - id: 02-b",
        '    title: "B"',
        "    time: *shared",
        "    steps:",
        "      - do: pause",
        "        ms: 1s",
      ].join("\n"),
    );
    assert.throws(() => updateSceneTime(proj.dir, 5, "01-a", "60s"), /anchor\/alias/);
    assert.throws(() => updateSceneTime(proj.dir, 5, "02-b", "60s"), /anchor\/alias/);

    // 2. Numeric take sorting (take-999 < take-1000) & fail-closed discardUnfinishedTake guards!
    const mkTake = (id: string, meta: Record<string, unknown> | null) => {
      const d = path.join(proj.dir, "takes", id);
      fs.mkdirSync(d, { recursive: true });
      if (meta !== null) fs.writeFileSync(path.join(d, "take.json"), JSON.stringify(meta));
      return d;
    };
    const d999 = mkTake("take-999", {
      take: "take-999",
      storyboardVersion: 1,
      status: "ok",
      startedAt: "2026-12-15T10:00:00Z",
    });
    const d1000 = mkTake("take-1000", {
      take: "take-1000",
      storyboardVersion: 1,
      status: "recording",
      startedAt: "2026-12-15T10:05:00Z",
    });
    const takesSorted = listTakes(proj.dir);
    assert.deepEqual(
      takesSorted.map((t) => t.id),
      ["take-999", "take-1000"],
      "listTakes sorts numerically so take-1000 comes AFTER take-999",
    );
    // discardUnfinishedTake fails closed while ANY recording job is active or beingRecorded is true (even on terminal metadata!)
    assert.equal(runState("cancelled", true), "cancelled");
    assert.throws(
      () => discardUnfinishedTake(proj.dir, "take-1000", { recordingActive: true }),
      /while a recording is running/,
    );
    assert.throws(
      () => discardUnfinishedTake(proj.dir, "take-1000", { beingRecorded: true }),
      /while a recording is running/,
    );
    // Missing / corrupt / unrecognized status rejected
    mkTake("take-1001", null);
    assert.throws(() => discardUnfinishedTake(proj.dir, "take-1001"), /no take\.json/);
    const dBad = path.join(proj.dir, "takes", "take-1002");
    fs.mkdirSync(dBad, { recursive: true });
    fs.writeFileSync(path.join(dBad, "take.json"), "{not-json");
    assert.throws(() => discardUnfinishedTake(proj.dir, "take-1002"), /damaged take\.json/);
    mkTake("take-1003", { take: "take-1003", storyboardVersion: 1, status: "weird-state" });
    assert.throws(() => discardUnfinishedTake(proj.dir, "take-1003"), /unrecognized status/);

    // Stale startedAt mismatch rejected
    assert.throws(
      () =>
        discardUnfinishedTake(proj.dir, "take-1000", {
          expectedStartedAt: "2020-01-01T00:00:00Z",
        }),
      /changed since confirmation/,
    );

    // Unsent notes require explicit confirmLoseNotes: true
    addNote(proj.dir, "take-1000", { t: 1000, scene: "01-intro", text: "Fix button target" });
    assert.throws(() => discardUnfinishedTake(proj.dir, "take-1000"), /unsent recommendation/);

    // Discard with matching startedAt + confirmLoseNotes succeeds AND records monotonic high-water!
    const res1000 = discardUnfinishedTake(proj.dir, "take-1000", {
      expectedStartedAt: "2026-12-15T10:05:00Z",
      confirmLoseNotes: true,
    });
    assert.equal(res1000.state, "interrupted");
    assert.equal(res1000.discardedNotes, 1);
    assert.equal(fs.existsSync(d1000), false);
    assert.equal(fs.existsSync(d999), true);

    // Clean up fake 1001..1003 so highest on disk is 999, then verify createNextNumberedDir allocates 1001 (NEVER reuses 1000!)
    for (const id of ["take-1001", "take-1002", "take-1003"]) {
      fs.rmSync(path.join(proj.dir, "takes", id), { recursive: true, force: true });
    }
    const nextAlloc = createNextNumberedDir(path.join(proj.dir, "takes"), "take-");
    assert.equal(
      nextAlloc.version,
      1001,
      "monotonic highwater prevents reusing discarded take-1000",
    );

    // Accepted / production-line guard exercised independently (even if take status were non-ok)
    mkTake("take-1005", { take: "take-1005", storyboardVersion: 1, status: "ok" });
    acceptStage(proj.dir, "storyboard", 1);
    acceptStage(proj.dir, "recording", 1005);
    fs.writeFileSync(
      path.join(proj.dir, "takes", "take-1005", "take.json"),
      JSON.stringify({ take: "take-1005", storyboardVersion: 1, status: "failed" }),
    );
    assert.throws(
      () => discardUnfinishedTake(proj.dir, "take-1005"),
      /approved or in the production line/,
    );

    // 3. checkLength against 5 min target (4:15 to 5:30 window)
    const fakeCtx = (durationSec: number) =>
      ({
        projectDir: proj.dir,
        config: cfg,
        rec: { variants: [{ durationSec }] },
        t: { totals: { fullMs: durationSec * 1000 } },
      }) as Parameters<typeof checkLength>[0];

    assert.equal(checkLength(fakeCtx(180))[0]?.identity?.kind, "short");
    assert.equal(checkLength(fakeCtx(300)).length, 0);
    assert.equal(checkLength(fakeCtx(420))[0]?.identity?.kind, "long");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Item 35 (ffmpeg): monotonic encode & QA progress (6/6), coverage.length, finding-scope length ignore & QA cancel preservation",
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

      const takeDir = path.join(proj.dir, "takes", "take-001");
      const framesDir = path.join(takeDir, "frames");
      fs.mkdirSync(framesDir, { recursive: true });
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=320x180:d=1",
        "-frames:v",
        "1",
        "-y",
        path.join(framesDir, "f1.jpg"),
      ]);
      const encodeUpdates: number[] = [];
      const rawMp4 = path.join(takeDir, "raw.mp4");
      await encodeMaster(
        takeDir,
        { frames: [{ index: 0, file: "f1.jpg", ts: 0, bytes: 100 }], t0: 0, endTs: 2000 },
        rawMp4,
        { fps: 10, onProgress: (p) => encodeUpdates.push(p.fraction) },
      );
      assert.ok(encodeUpdates.length >= 1 && encodeUpdates.at(-1) === 1);
      for (let i = 1; i < encodeUpdates.length; i++) {
        assert.ok(
          (encodeUpdates[i] ?? 0) >= (encodeUpdates[i - 1] ?? 0),
          "encode progress monotonic",
        );
      }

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
      await runQa({
        projectDir: proj.dir,
        config: cfg,
        rec,
        onProgress: (p) => qaProgress.push(p),
      });
      assert.equal(qaProgress.at(-1)?.done, 6, "runQa finishes at 6/6");
      for (let i = 1; i < qaProgress.length; i++) {
        assert.ok(
          (qaProgress[i]?.done ?? 0) >= (qaProgress[i - 1]?.done ?? 0),
          "QA progress monotonic",
        );
      }

      const report = readQa(proj.dir, rec.version);
      assert.equal(report?.coverage?.length?.evaluated, true);
      assert.equal(report?.coverage?.length?.verdict, "short");
      const lenItem = report?.items.find((it) => it.check === "length");
      assert.ok(lenItem);

      // Default UI choice: scope "finding" works for sceneless length finding under custom tolerances,
      // survives removing an unrelated ignore, AND expires when brief Target length changes!
      cfg.length.toleranceUnderPct = 5;
      cfg.length.toleranceOverPct = 5;
      const ig = addIgnore(proj.dir, {
        version: rec.version,
        itemId: lenItem.id,
        scope: "finding",
        reason: "Short teaser is fine for now",
        by: "panel",
        config: cfg,
      });
      assert.equal(ig.ignore.scope, "finding");
      // Add & remove an unrelated project ignore using custom config: length ignore MUST stay active!
      const otherIg = addIgnore(proj.dir, {
        version: rec.version,
        itemId: lenItem.id,
        scope: "project",
        reason: "Temp rule to remove",
        by: "panel",
        config: cfg,
      });
      removeIgnore(proj.dir, otherIg.ignore.id, rec.version, new Date(), cfg);
      assert.equal(
        readQa(proj.dir, rec.version)?.items.find((i) => i.check === "length")?.ignored?.id,
        ig.ignore.id,
        "removing an unrelated ignore under custom tolerances does not prematurely expire length ignore",
      );

      // Changing target length in brief invalidates the finding-scope length ignore on next QA run!
      fs.writeFileSync(path.join(proj.dir, "brief.md"), "- **Target length:** 10 min\n");
      await runQa({ projectDir: proj.dir, config: cfg, rec });
      assert.equal(
        readQa(proj.dir, rec.version)?.items.find((i) => i.check === "length")?.ignored,
        undefined,
        "length ignore expired when brief target changed",
      );
      const ended = listIgnores(proj.dir).find((x) => x.id === ig.ignore.id);
      assert.match(ended?.endedWhy ?? "", /target length budget changed/);

      // Without a target length in brief, coverage.length.evaluated is false (never claims green pass!)
      fs.writeFileSync(path.join(proj.dir, "brief.md"), "# Demo brief\n");
      await runQa({ projectDir: proj.dir, config: cfg, rec });
      assert.equal(readQa(proj.dir, rec.version)?.coverage?.length?.evaluated, false);

      // Late cancellation at progress 5.2 (before integrity & write) rejects AND preserves previous qa.json byte-for-byte!
      const beforeBytes = fs.readFileSync(qaFile(proj.dir, rec.version), "utf8");
      const lateAc = new AbortController();
      await assert.rejects(() =>
        runQaSafe({
          projectDir: proj.dir,
          config: cfg,
          rec,
          signal: lateAc.signal,
          onProgress: (p) => {
            if (p.done >= 5.2) lateAc.abort();
          },
        }),
      );
      assert.equal(
        fs.readFileSync(qaFile(proj.dir, rec.version), "utf8"),
        beforeBytes,
        "late QA cancellation preserves prior qa.json byte-for-byte",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "Item 35 (Playwright E2E): Storyboard inline time edit (with metadata preservation), cross-project discard guard & Recording Discard",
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
    writeStoryboardChecks(proj.dir, 1, {
      discovery: true,
      unknownTargets: [{ scene: "01-home", step: 0, target: { role: "button", name: "fake-btn" } }],
    });
    acceptStage(proj.dir, "storyboard", 1);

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
      const base = `http://127.0.0.1:${panel.port}`;
      const auth = { authorization: `Bearer ${panel.token}`, "content-type": "application/json" };

      // Fail-closed discard identity guards: omitted project, omitted startedAt, wrong project, wrong startedAt all 400!
      for (const badBody of [
        { take: "take-002" },
        { take: "take-002", project: proj.slug },
        { take: "take-002", startedAt: "2026-12-15T10:00:00Z" },
        { take: "take-002", project: "other-project", startedAt: "2026-12-15T10:00:00Z" },
        { take: "take-002", project: proj.slug, startedAt: 12345 },
      ]) {
        const res = await fetch(`${base}/api/take-discard`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify(badBody),
        });
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
      }
      assert.equal(
        fs.existsSync(t2Dir),
        true,
        "none of the invalid discard calls deleted take-002",
      );
      const missingTime = await fetch(`${base}/api/storyboard-scene-time`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ version: 1, scene: "01-home" }),
      });
      assert.equal(missingTime.status, 400);

      browser = await browserType.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1400, height: 850 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));

      // 1. Storyboard inline `Edit time` writes v2, preserves v2.length.json & v2.checks.json, and round-trips "2min"!
      await page.goto(`${panel.url}#/storyboard/v1`);
      await page.waitForSelector('button[data-act="edit-scene-time"]');
      await page.click('button[data-act="edit-scene-time"]');
      await page.fill('input[data-field="scene-time"]', "2:00");
      await page.click('button[data-act="save-scene-time"]');
      await page.waitForFunction('location.hash.includes("/storyboard/v2")');
      await page.waitForSelector("[data-scene-time]");
      assert.equal(readStoryboard(proj.dir, 2)?.storyboard.scenes[0]?.time, 120_000);
      assert.ok(plannedFor(proj.dir, 2), "v2.length.json planned-for metadata persisted");
      assert.deepEqual(
        readStoryboardChecks(proj.dir, 2)?.unknownTargets,
        [{ scene: "01-home", step: 0, target: { role: "button", name: "fake-btn" } }],
        "v2.checks.json discovery confidence checks carried forward",
      );
      await page.click('button[data-act="edit-scene-time"]');
      assert.equal(await page.locator('input[data-field="scene-time"]').inputValue(), "2min");
      // Type an abandoned draft value, hit Cancel, reopen -> MUST reset back to "2min"!
      await page.fill('input[data-field="scene-time"]', "99s");
      await page.click('button[data-act="cancel-scene-time"]');
      await page.click('button[data-act="edit-scene-time"]');
      assert.equal(
        await page.locator('input[data-field="scene-time"]').inputValue(),
        "2min",
        "Cancel resets abandoned scene-time draft",
      );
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
