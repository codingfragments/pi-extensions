/**
 * Item 36b (PR 1) — Live Presenter Manual Recording Pipeline tests:
 *   1. Deterministic unit tests:
 *      - `canonicalizeSceneSpans` (forward + revisited scenes collapse to unique monotonic spans)
 *      - `sanitizeSpokenWord` & `buildRecordedVoArtifacts` (0-based words, `[@mark]` ordering, `kind: recorded`)
 *      - `cut-trim-core.js` pure helpers (`formatTrimClock`, `parseTrimClock`, overlap `totalCutMs`)
 *   2. Full Chromium + ffmpeg E2E against a local fixture SPA:
 *      - Start presenter with `overlays: true`, launch browser, start manual recording
 *      - Assert ZERO `#__demo_rec_presenter_overlay__` DOM nodes while recording
 *      - Stream real synthetic WAV audio chunks, click/scroll/advance scenes, drop `[CUT]` marker
 *      - Stop → verify standard `takes/take-001/` (`raw.mp4`, `mic.wav`, `scenes/*.wav`,
 *        `events.jsonl`, `layout.jsonl`, `cursor.jsonl`, `take.json`, `analysis.json`,
 *        `vo/script.v1.md`, `vo/audio/v1.json`)
 *      - Verify `GET /api/recordings` exposes `manual` metadata
 *      - Call `POST /api/presenter-record-build-edit` with confirmed `[CUT]` trim range
 *        → verify coupled `edit/timeline.v1.json` + Draft `render/v1/` MP4
 *      - Verify `resolveAnnotations` resolves `{ mark }`, `{ text }`, and `{ word }` targets
 *        accurately on the manual take + coupled edit timeline
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TakeAnalysis } from "../src/analysis/take.ts";
import { annotationContext } from "../src/annotations/context.ts";
import { writeAnnotations } from "../src/annotations/file.ts";
import { resolveAnnotations } from "../src/annotations/resolve.ts";
import type { AnnotationFile } from "../src/annotations/types.ts";
import { defaultConfig } from "../src/config.ts";
import { buildEdit } from "../src/edit/pipeline.ts";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import {
  addCutAround,
  formatTrimClock,
  parseTrimClock,
  removeCutAt,
  totalCutMs,
  updateCutAt,
} from "../src/panel/public/cut-trim-core.js";
import { assertApprovable } from "../src/panel/version-actions.ts";
import {
  buildRecordedVoArtifacts,
  canonicalizeSceneSpans,
  canonicalizeTakeEvents,
  sanitizeSpokenWord,
} from "../src/presenter/recorder.ts";
import { checkIntegrity } from "../src/qa/integrity.ts";
import { readEvents } from "../src/recorder/events.ts";
import { readLayout } from "../src/recorder/layout.ts";
import { Runtime } from "../src/runtime.ts";
import { writeStoryboard } from "../src/storyboard/store.ts";
import { listTakes } from "../src/tools/take.ts";
import { readManifest } from "../src/tts/synthesize.ts";
import { editVoSection, readVo, voVersions } from "../src/vo/store.ts";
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

const FIXTURE_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Manual Record Fixture</title></head>
<body style="font-family:system-ui;padding:24px;min-height:1400px;background:#0f172a;color:#f8fafc">
  <h1>Acme Pulse Dashboard</h1>
  <div style="display:flex;gap:12px;margin:16px 0">
    <button id="btn-filter" type="button">Filter EMEA</button>
    <button id="btn-export" type="button">Export Report</button>
  </div>
  <div id="kpi-box" style="padding:16px;background:#1e293b;border-radius:8px">
    <h2 id="kpi-title">EMEA Churn 14.2%</h2>
    <p id="status">Overview ready</p>
  </div>
  <script>
    document.getElementById("btn-filter").addEventListener("click", () => {
      document.getElementById("status").textContent = "Filtered to EMEA";
      document.getElementById("kpi-title").textContent = "EMEA Churn 14.2% (Filtered)";
    });
    document.getElementById("btn-export").addEventListener("click", () => {
      document.getElementById("status").textContent = "Report exported";
    });
  </script>
</body>
</html>`;

const STORYBOARD_YAML = `title: "Manual Recording E2E"
start_url: "/"
scenes:
  - id: 01-overview
    title: "Dashboard overview"
    goal: "Show EMEA churn on the main dashboard"
    steps:
      - do: click
        target: { role: button, name: "Filter EMEA" }
        mark: emea-filtered
  - id: 02-export
    title: "Export report"
    goal: "Export the filtered report"
    steps:
      - do: click
        target: { role: button, name: "Export Report" }
        mark: report-exported
`;

test("canonicalizeSceneSpans handles forward runs and revisited scenes cleanly", () => {
  const forward = canonicalizeSceneSpans(
    [
      { id: "01-a", title: "A", start: 0, end: 3000 },
      { id: "02-b", title: "B", start: 3000, end: 8000 },
    ],
    8000,
  );
  assert.deepEqual(forward, [
    { id: "01-a", title: "A", start: 0, end: 3000 },
    { id: "02-b", title: "B", start: 3000, end: 8000 },
  ]);

  // Revisited S1 then back to S2 collapses to strictly unique monotonic spans covering [0..12000]
  const revisited = canonicalizeSceneSpans(
    [
      { id: "01-a", title: "A", start: 0, end: 3000 },
      { id: "02-b", title: "B", start: 3000, end: 5000 },
      { id: "01-a", title: "A", start: 5000, end: 8000 },
      { id: "02-b", title: "B", start: 8000, end: 12_000 },
    ],
    12_000,
  );
  assert.deepEqual(revisited, [
    { id: "01-a", title: "A", start: 0, end: 8000 },
    { id: "02-b", title: "B", start: 8000, end: 12_000 },
  ]);
  // Tight sub-50ms pass-throughs (0, 1000, 1020) stay strictly non-overlapping & sum to total!
  const tight = canonicalizeSceneSpans(
    [
      { id: "01-a", title: "A", start: 0 },
      { id: "02-b", title: "B", start: 1000 },
      { id: "03-c", title: "C", start: 1020 },
    ],
    2000,
  );
  assert.equal(tight[0]?.start, 0);
  assert.equal(tight.at(-1)?.end, 2000);
  for (let i = 1; i < tight.length; i++) {
    assert.equal(tight[i - 1]?.end, tight[i]?.start, "spans must be strictly contiguous");
    assert.ok((tight[i]?.end ?? 0) > (tight[i]?.start ?? 0));
  }
  const sum = tight.reduce((n, s) => n + (s.end - s.start), 0);
  assert.equal(sum, 2000);
});

test("canonicalizeTakeEvents drops out-of-span marks and keeps last occurrence of repeated marks", () => {
  const spans = [
    { id: "01-a", title: "A", start: 0, end: 5000 },
    { id: "02-b", title: "B", start: 5000, end: 10_000 },
  ];
  const evs = canonicalizeTakeEvents(
    [
      { t: 1000, type: "mark", scene: "01-a", mark: "m1" },
      { t: 2000, type: "mark", scene: "01-a", mark: "m2" },
      { t: 3000, type: "mark", scene: "01-a", mark: "m1" },
      { t: 2500, type: "mark", scene: "02-b", mark: "early" },
      { t: 7000, type: "mark", scene: "02-b", mark: "ok" },
    ],
    spans,
  );
  const marks = evs.filter((e) => e.mark).map((e) => `${e.scene}:${e.mark}@${e.t}`);
  assert.deepEqual(marks, ["01-a:m2@2000", "01-a:m1@3000", "02-b:ok@7000"]);
});

test("sanitizeSpokenWord and buildRecordedVoArtifacts defeat nested control tokens and exact-boundary duplication", () => {
  assert.equal(
    sanitizeSpokenWord("[[@@bad] {{dom:x|y}} <!--c-->\nhello"),
    "@@bad dom:x|y !--c-- hello",
  );
  assert.equal(sanitizeSpokenWord("## Heading"), "Heading");

  const analysis: TakeAnalysis = {
    take: "take-002",
    takeDir: "/tmp/take-002",
    storyboardVersion: 1,
    durationMs: 10_000,
    viewport: { width: 1280, height: 720, dpr: 1 },
    createdAt: "2026-12-18T00:00:00.000Z",
    scenes: [
      {
        id: "01-overview",
        title: "Overview",
        start: 0,
        end: 5000,
        marks: [
          { mark: "m1", t: 1000, type: "mark" },
          { mark: "m2", t: 2500, type: "mark" },
          { mark: "m1", t: 3800, type: "mark" },
        ],
        typed: [],
        alerts: [],
        idle: [],
        streaming: [],
        motion: [],
        protected: [],
        keyframes: [],
      },
      {
        id: "02-export",
        title: "Export",
        start: 5000,
        end: 10_000,
        marks: [],
        typed: [],
        alerts: [],
        idle: [],
        streaming: [],
        motion: [],
        protected: [],
        keyframes: [],
      },
    ],
  };

  const built = buildRecordedVoArtifacts({
    takeId: "take-002",
    analysis,
    words: [
      { w: "Here", s: 0.4, e: 0.7 },
      { w: "EMEA", s: 2.6, e: 3.1 },
      { w: "Boundary", s: 4.8, e: 5.2 },
      { w: "Exporting", s: 6.2, e: 6.8 },
    ],
    sceneAudioFiles: {
      "01-overview": { file: "takes/take-002/scenes/01-overview.wav", durationSec: 5 },
      "02-export": { file: "takes/take-002/scenes/02-export.wav", durationSec: 5 },
    },
  });

  assert.match(built.markdown, /^---\ntake: take-002\nkind: recorded\n---/);
  assert.match(built.markdown, /Here \[@m2\] EMEA \[@m1\]/);
  assert.match(built.markdown, /## 02-export — Export\nBoundary Exporting/);
  assert.deepEqual(
    built.sections["01-overview"]?.alignment.words.map((x) => x.w),
    ["Here", "EMEA"],
  );
  assert.deepEqual(
    built.sections["02-export"]?.alignment.words.map((x) => x.w),
    ["Boundary", "Exporting"],
  );
});

test("cut-trim-core pure helpers format, parse, edit, and merge overlapping cuts", () => {
  assert.equal(formatTrimClock(64_240), "1:04.2");
  assert.equal(parseTrimClock("1:04.2"), 64_200);
  assert.equal(parseTrimClock("12.5"), 12_500);
  assert.equal(parseTrimClock("1:75"), null);
  assert.equal(parseTrimClock("nope"), null);

  let cuts = addCutAround([], 5000, 20_000, "flub");
  assert.deepEqual(cuts, [{ startMs: 3000, endMs: 5500, note: "flub" }]);
  cuts = addCutAround(cuts, 6000, 20_000, "pause");
  // [3000..5500] and [4000..6500] overlap -> merged total = 3500ms
  assert.equal(totalCutMs(cuts, 20_000), 3500);
  cuts = updateCutAt(cuts, 0, { startMs: 3500 }, 20_000);
  assert.equal(cuts[0]?.startMs, 3500);
  cuts = removeCutAt(cuts, 0);
  assert.equal(cuts.length, 1);
});

test(
  "Item 36b PR 1 Chromium E2E: manual recording hides DOM overlays, captures video+mic+layout, builds coupled edit + draft, and resolves annotations",
  { skip: (!browserType || !hasFfmpeg) && "needs Playwright Chromium + ffmpeg" },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-manual-e2e-"));
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(FIXTURE_HTML);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const appPort = (srv.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${appPort}`;

    const cfg = defaultConfig(tmp);
    cfg.root = path.join(tmp, "root");
    cfg.panelPort = 0;
    cfg.fps = 15;
    cfg.output = { width: 960, height: 540 };
    const rt = new Runtime(() => cfg);

    try {
      const proj = ensureProject(cfg.root, {
        project: "manual-e2e",
        appName: "ManualApp",
        appUrl: baseUrl,
      });
      writeStoryboard(proj.dir, STORYBOARD_YAML);
      rt.setActiveProject("manual-e2e");

      // Inject deterministic Whisper words so E2E never downloads HF models in CI.
      rt.presenterRecorder.transcribeSeam = async () => [
        { w: "Welcome", s: 0.05, e: 0.18 },
        { w: "EMEA", s: 0.85, e: 1.05 },
        { w: "stumble", s: 0.25, e: 0.4 },
        { w: "Exporting", s: 1.6, e: 1.9 },
      ];

      const panel = await rt.ensurePanel();
      const auth = {
        Authorization: `Bearer ${panel.token}`,
        "Content-Type": "application/json",
      };
      const apiPost = async (route: string, body: Record<string, unknown>) => {
        const res = await fetch(new URL(`/api/${route}`, panel.url), {
          method: "POST",
          headers: auth,
          body: JSON.stringify(body),
        });
        const text = await res.text();
        const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        if (!res.ok) throw new Error(`${route} failed (${res.status}): ${text}`);
        return json;
      };
      const apiGet = async (route: string) => {
        const res = await fetch(new URL(`/api/${route}`, panel.url), { headers: auth });
        const text = await res.text();
        const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        if (!res.ok) throw new Error(`${route} failed (${res.status}): ${text}`);
        return json;
      };

      // 1. Start Presenter session with overlays: true AND launch headless browser
      await apiPost("presenter-start", {
        project: "manual-e2e",
        storyboardVersion: 1,
        mode: "follow",
        overlays: true,
      });
      await apiPost("presenter-browser", {
        project: "manual-e2e",
        action: "launch",
        headless: true,
      });

      const page = rt.presenterBrowser.currentPage();
      assert.ok(page);
      // Before recording, overlays: true painted the DOM overlay host
      const hasOverlayBefore = await page.evaluate(
        "Boolean(document.getElementById('__demo_rec_presenter_overlay__'))",
      );
      assert.equal(hasOverlayBefore, true);

      // Stale presenter runId MUST be rejected on start!
      await assert.rejects(
        () =>
          apiPost("presenter-record-start", {
            project: "manual-e2e",
            runId: "stale-run-id-999",
          }),
        /presenter session changed/,
      );

      // 2. Start manual recording -> DOM overlay MUST be cleared and stay absent!
      const started = await apiPost("presenter-record-start", {
        project: "manual-e2e",
        viewport: { width: 1280, height: 720 },
      });
      assert.equal((started.recording as { state: string }).state, "recording");
      const takeId = (started.recording as { takeId: string }).takeId;
      assert.equal(takeId, "take-001");

      const hasOverlayDuring = await page.evaluate(
        "Boolean(document.getElementById('__demo_rec_presenter_overlay__'))",
      );
      assert.equal(hasOverlayDuring, false, "DOM overlay must be removed when recording starts");

      // 3. Generate a 3-second synthetic WAV and stream it in 2 chunks
      const wavFile = path.join(tmp, "mic-sample.wav");
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=3",
        "-ac",
        "1",
        "-ar",
        "48000",
        "-c:a",
        "pcm_s16le",
        wavFile,
      ]);
      const wavBuf = fs.readFileSync(wavFile);
      const half = Math.floor(wavBuf.length / 2);
      await assert.rejects(
        () =>
          apiPost("presenter-record-audio-chunk", {
            project: "manual-e2e",
            takeId: "take-999",
            seq: 0,
            data: wavBuf.subarray(0, 64).toString("base64"),
            mimeType: "audio/wav",
          }),
        /belongs to .*take-999/,
      );
      await assert.rejects(
        () =>
          apiPost("presenter-browser", {
            project: "manual-e2e",
            action: "launch",
            headless: true,
          }),
        /stop the active manual recording/,
      );

      await apiPost("presenter-record-audio-chunk", {
        project: "manual-e2e",
        takeId,
        seq: 0,
        data: wavBuf.subarray(0, half).toString("base64"),
        mimeType: "audio/wav",
        startedAtMs: Date.now(),
      });

      // 4. Perform real user interactions: click, scroll, drop [CUT] marker, advance scene
      await page.getByRole("button", { name: "Filter EMEA" }).click();
      await page.waitForTimeout(1200);

      // Drop a [CUT] marker
      await apiPost("presenter-nav", {
        project: "manual-e2e",
        action: "mark_cut",
        source: "ui",
        note: "brief stumble",
      });

      // Advance to scene 2 — overlays are still ON in session, yet DOM must remain 100% clean!
      await apiPost("presenter-nav", {
        project: "manual-e2e",
        action: "next_scene",
        source: "ui",
      });
      await page.waitForTimeout(300);
      const hasOverlayAfterNav = await page.evaluate(
        "Boolean(document.getElementById('__demo_rec_presenter_overlay__'))",
      );
      assert.equal(
        hasOverlayAfterNav,
        false,
        "DOM overlay must stay suppressed on cue/scene transitions during recording",
      );

      await page.getByRole("button", { name: "Export Report" }).click();
      await page.waitForTimeout(700);

      // Upload 2nd audio chunk right before stopping
      await apiPost("presenter-record-audio-chunk", {
        project: "manual-e2e",
        takeId,
        seq: 1,
        data: wavBuf.subarray(half).toString("base64"),
        mimeType: "audio/wav",
      });

      // 5. Stop & finalize manual take (bound to takeId)
      const stopped = await apiPost("presenter-record-stop", { project: "manual-e2e", takeId });
      const res = stopped.result as {
        takeId: string;
        voVersion: number;
        hasAudio: boolean;
        durationMs: number;
        cutMarkers: unknown[];
        layoutSnapshots: number;
        wordsTranscribed: number;
      };
      assert.equal(res.takeId, "take-001");
      assert.equal(res.hasAudio, true);
      assert.equal(res.voVersion, 1);
      assert.equal(res.cutMarkers.length, 1);
      assert.ok(res.layoutSnapshots >= 1, `expected layout snapshots, got ${res.layoutSnapshots}`);
      assert.equal(res.wordsTranscribed, 4);

      const takeDir = path.join(proj.dir, "takes", "take-001");
      assert.ok(fs.existsSync(path.join(takeDir, "raw.mp4")));
      assert.ok(fs.existsSync(path.join(takeDir, "mic.wav")));
      assert.ok(fs.existsSync(path.join(takeDir, "scenes", "01-overview.wav")));
      assert.ok(fs.existsSync(path.join(takeDir, "scenes", "02-export.wav")));
      assert.ok(fs.existsSync(path.join(takeDir, "analysis", "analysis.json")));
      assert.ok(fs.existsSync(path.join(takeDir, "cursor.jsonl")));

      const events = readEvents(path.join(takeDir, "events.jsonl"));
      assert.ok(events.some((e) => e.type === "click"));
      assert.ok(events.some((e) => e.type === "cut-marker"));
      assert.ok(events.some((e) => e.type === "mark"));

      const snaps = readLayout(takeDir);
      assert.ok(snaps.length >= 1);

      // Verify recorded VO + manifest
      const storedVo = readVo(proj.dir, 1);
      assert.ok(storedVo);
      assert.equal(storedVo.validated.script.kind, "recorded");
      const manifest = readManifest(proj.dir, 1);
      assert.ok(manifest);
      assert.equal(manifest.engine, "human-mic");

      // 6. Verify GET /api/recordings exposes manual metadata
      const recs = (await apiGet("recordings?storyboard=1")) as {
        takes: {
          id: string;
          manual?: { voVersion: number; audio: string; cutMarkers: unknown[] };
        }[];
      };
      const row = recs.takes.find((x) => x.id === "take-001");
      assert.ok(row?.manual);
      assert.equal(row.manual.voVersion, 1);
      assert.equal(row.manual.audio, "takes/take-001/mic.wav");
      assert.equal(row.manual.cutMarkers.length, 1);

      // 7. Build coupled 1:1 edit: missing project MUST be rejected; TTS overwrite MUST be refused!
      await assert.rejects(
        () => apiPost("presenter-record-build-edit", { take: "take-001", cuts: [] }),
        /project.*is required/,
      );
      await assert.rejects(
        () => apiPost("vo-generate", { version: 1, confirm: true }),
        /live manual recording/,
      );

      const cutStart = Math.max(200, Math.min(400, Math.round(res.durationMs * 0.1)));
      const cutEnd = cutStart + 250;
      const built = (await apiPost("presenter-record-build-edit", {
        project: "manual-e2e",
        take: "take-001",
        voVersion: 1,
        cuts: [{ startMs: cutStart, endMs: cutEnd, note: "trim stumble" }],
        renderDraft: true,
      })) as {
        timelineVersion: number;
        timeline: import("../src/edit/timeline.ts").Timeline;
        draft?: { version: number; variants: { dir: string; files: { full: string } }[] };
      };
      assert.equal(built.timelineVersion, 1);
      assert.equal(built.timeline.coupled, true);
      assert.ok(built.timeline.totals.cutMs >= 200);
      assert.ok(built.draft, "draft render should be produced");
      const v0 = built.draft.variants[0];
      assert.ok(v0 && fs.existsSync(path.join(proj.dir, v0.dir, v0.files.full)));

      // Ordinary buildEdit() on an accepted recorded VO MUST dispatch to coupled builder (preserving cuts!)
      acceptStage(proj.dir, "storyboard", 1);
      acceptStage(proj.dir, "recording", 1);
      acceptStage(proj.dir, "vo", 1);
      const rebuilt = buildEdit({ projectDir: proj.dir, config: cfg, voVersion: 1 });
      assert.equal(rebuilt.timeline.coupled, true);
      assert.ok(rebuilt.timeline.totals.cutMs >= 200);

      // 8. Verify Annotations context & resolver work seamlessly on the manual take + coupled edit!
      const ctxText = annotationContext({
        projectDir: proj.dir,
        timeline: built.timeline,
        timelineVersion: built.timelineVersion,
      });
      assert.match(ctxText, /01-overview/);
      assert.match(ctxText, /Filter EMEA/);

      const wordsByScene = Object.fromEntries(
        Object.entries(manifest.sections).map(([k, v]) => [k, v.alignment.words]),
      );
      const annFile: AnnotationFile = {
        version: 1,
        take: "take-001",
        basedOn: { vo: 1 },
        items: [
          {
            id: "a1",
            type: "highlight",
            scene: "01-overview",
            anchor: { mark: "emea-filtered" },
            target: { text: "Filter EMEA", role: "button" },
            durMs: 1200,
            weight: { value: 5, noise: 2 },
            reason: "highlight clicked filter button",
            enabled: true,
          },
          {
            id: "a2",
            type: "callout",
            scene: "01-overview",
            anchor: { word: "EMEA" },
            text: "EMEA regional churn",
            durMs: 1000,
            weight: { value: 4, noise: 2 },
            reason: "anchor callout to spoken word",
            enabled: true,
          },
        ],
      };
      const resolved = resolveAnnotations(annFile, {
        timeline: built.timeline,
        takeDir,
        source: { w: 1280, h: 720 },
        viewport: { width: 1280, height: 720 },
        words: wordsByScene,
      });
      assert.equal(
        resolved.warnings.length,
        0,
        `unexpected warnings: ${resolved.warnings.join("; ")}`,
      );
      assert.equal(resolved.items.length, 2);
      assert.ok(resolved.items[0]?.box && resolved.items[0].box.w > 20);

      // Put an approved annotation v1 for take-001 on the production line to verify cross-take draft compatibility (#4)!
      const storedAnn1 = writeAnnotations(proj.dir, {
        basedOn: { vo: 1 },
        take: "take-001",
        items: annFile.items,
      });
      acceptStage(proj.dir, "annotations", storedAnn1.version);

      // Editing a recorded VO strips `kind: recorded` so the new copy is TTS-ready while v1 stays immutable (#8)!
      const editedVo = editVoSection(
        proj.dir,
        1,
        "01-overview",
        "Revoiced overview [@emea-filtered] filtered to EMEA.",
      );
      assert.equal(readVo(proj.dir, 1)?.validated.script.kind, "recorded");
      assert.equal(editedVo.validated.script.kind, undefined);

      // 9. Video-only (no mic) manual recording -> coupled edit -> Draft -> QA integrity passes cleanly!
      const s2Start = await apiPost("presenter-record-start", {
        project: "manual-e2e",
        viewport: { width: 1280, height: 720 },
      });
      const take2 = (s2Start.recording as { takeId: string }).takeId;
      assert.equal(take2, "take-002");
      await page.waitForTimeout(500);
      const s2Stop = await apiPost("presenter-record-stop", {
        project: "manual-e2e",
        takeId: take2,
      });
      const res2 = s2Stop.result as {
        takeId: string;
        hasAudio: boolean;
        voVersion: number;
        transcriptionStatus: string;
      };
      assert.equal(res2.hasAudio, false);
      assert.equal(res2.transcriptionStatus, "skipped");
      const built2 = (await apiPost("presenter-record-build-edit", {
        project: "manual-e2e",
        take: take2,
        voVersion: res2.voVersion,
        cuts: [],
        renderDraft: true,
      })) as {
        timeline: import("../src/edit/timeline.ts").Timeline;
        draft: import("../src/render/store.ts").RenderRecord;
      };
      assert.equal(built2.timeline.scenes[0]?.audioFile, null);
      const v2 = built2.draft.variants[0];
      assert.ok(v2);
      const qaItems = await checkIntegrity({
        projectDir: proj.dir,
        rec: built2.draft,
        full: path.join(proj.dir, v2.dir, v2.files.full),
        expectedMs: built2.timeline.totals.fullMs,
        expectsAudio: built2.timeline.scenes.some((s) => s.audio.length > 0),
      });
      assert.deepEqual(
        qaItems.filter((x) => x.level === "blocking"),
        [],
        `video-only manual draft should have zero QA integrity blockers, got: ${JSON.stringify(qaItems)}`,
      );

      // 10. Provisional `status: "finalizing"` cannot be approved mid-transcription (#3), AND Whisper failure reports cleanly!
      let releaseTranscribe!: () => void;
      let reachedTranscribe!: () => void;
      const enteredTranscribe = new Promise<void>((r) => {
        reachedTranscribe = r;
      });
      const gateTranscribe = new Promise<void>((r) => {
        releaseTranscribe = r;
      });
      rt.presenterRecorder.transcribeSeam = async () => {
        reachedTranscribe();
        await gateTranscribe;
        throw new Error("simulated faster-whisper failure");
      };
      const s3Start = await apiPost("presenter-record-start", {
        project: "manual-e2e",
        viewport: { width: 1280, height: 720 },
      });
      const take3 = (s3Start.recording as { takeId: string }).takeId;
      await apiPost("presenter-record-audio-chunk", {
        project: "manual-e2e",
        takeId: take3,
        seq: 0,
        data: wavBuf.toString("base64"),
        mimeType: "audio/wav",
        startedAtMs: Date.now(),
      });
      await page.waitForTimeout(400);
      const stopPromise = apiPost("presenter-record-stop", {
        project: "manual-e2e",
        takeId: take3,
      });
      try {
        await Promise.race([
          enteredTranscribe,
          stopPromise.then(
            () => {
              throw new Error("stop finished before entering transcribeSeam");
            },
            (err) => {
              throw err;
            },
          ),
        ]);
        const liveMeta3 = listTakes(proj.dir).find((t) => t.id === take3);
        assert.equal(liveMeta3?.status, "finalizing");
        assert.throws(() => assertApprovable(proj.dir, "recording", 3));
      } finally {
        releaseTranscribe();
      }
      const s3Stop = await stopPromise;
      const res3 = s3Stop.result as {
        hasAudio: boolean;
        voVersion: number;
        transcriptionStatus: string;
        transcriptionError?: string;
      };
      assert.equal(res3.hasAudio, true);
      assert.equal(res3.transcriptionStatus, "failed");
      assert.match(res3.transcriptionError ?? "", /simulated faster-whisper failure/);
      const manifest3 = readManifest(proj.dir, res3.voVersion);
      assert.deepEqual(manifest3?.models, ["whisper-failed"]);

      // 10b. Explicit abort mode (`abort: true`) cancels without creating a completed take or consuming a VO version (#7)!
      const voCountBeforeAbort = voVersions(proj.dir).length;
      const abortStart = await apiPost("presenter-record-start", {
        project: "manual-e2e",
        viewport: { width: 1280, height: 720 },
      });
      const abortedTake = (abortStart.recording as { takeId: string }).takeId;
      await page.waitForTimeout(250);
      const abortedRes = await apiPost("presenter-record-stop", {
        project: "manual-e2e",
        takeId: abortedTake,
        abort: true,
        reason: "startup rollback test",
      });
      assert.equal(abortedRes.aborted, true);
      assert.equal(voVersions(proj.dir).length, voCountBeforeAbort);
      assert.equal(listTakes(proj.dir).find((t) => t.id === abortedTake)?.status, "failed");

      // 11. Real Companion browser UI with live WebAudio MediaStream: Record -> real MediaRecorder WebM/Opus chunks -> VU meter visible -> sidebar End session & Close app disabled -> Stop & save -> Recording tab Cut-Trim builds coupled edit!
      rt.presenterRecorder.transcribeSeam = async () => [{ w: "Live", s: 0.1, e: 0.4 }];
      const uiBrowser = await browserType?.launch({ headless: true });
      assert.ok(uiBrowser);
      try {
        const uiCtx = await uiBrowser.newContext({ viewport: { width: 640, height: 820 } });
        await uiCtx.addInitScript(`(() => {
          const fakeGetUserMedia = async () => {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            const ac = new Ctx();
            const osc = ac.createOscillator();
            osc.frequency.value = 440;
            const dest = ac.createMediaStreamDestination();
            osc.connect(dest);
            osc.start();
            window.__lastMicTrack = dest.stream.getAudioTracks()[0];
            return dest.stream;
          };
          if (!navigator.mediaDevices) {
            Object.defineProperty(navigator, "mediaDevices", { value: {} });
          }
          navigator.mediaDevices.getUserMedia = fakeGetUserMedia;
        })()`);
        const uiPage = await uiCtx.newPage();
        await uiPage.goto(`${panel.url}#/presenter`, { waitUntil: "domcontentloaded" });
        await uiPage.waitForSelector('[data-act="record-start"]', { timeout: 10_000 });
        await uiPage.click('[data-act="record-start"]');
        await uiPage.waitForSelector('[data-act="record-stop"]', { timeout: 10_000 });
        await uiPage.waitForSelector("[data-presenter-vu]", { timeout: 5000 });
        // Sidebar End session & Close app window MUST be disabled while recording!
        assert.equal(await uiPage.isDisabled('[data-act="presenter-stop"]'), true);
        assert.equal(await uiPage.isDisabled('[data-act="toggle-browser"]'), true);
        // Navigate away via hash route and return — mic stream & ownership MUST survive (#1)!
        await uiPage.evaluate("window.location.hash = '#/recording'");
        await uiPage.waitForTimeout(500);
        await uiPage.evaluate("window.location.hash = '#/presenter'");
        await uiPage.waitForSelector('[data-act="record-stop"]', { timeout: 5000 });
        await uiPage.waitForSelector("[data-presenter-vu]", { timeout: 5000 });
        assert.equal(await uiPage.isDisabled('[data-act="record-stop"]'), false);
        await uiPage.waitForTimeout(1000); // let real MediaRecorder emit WebM/Opus chunk(s)
        await uiPage.click('[data-act="record-stop"]');
        await uiPage.waitForSelector("[data-manual-take-ready]", { timeout: 20_000 });
        const take5 = await uiPage.getAttribute(
          "[data-manual-take-ready]",
          "data-manual-take-ready",
        );
        assert.equal(take5, "take-005");
        // Verify real WebM/Opus chunks were transcoded into mic.wav with hasAudio: true!
        const meta5 = JSON.parse(
          fs.readFileSync(path.join(proj.dir, "takes", "take-005", "take.json"), "utf8"),
        ) as { hasAudio: boolean; status: string };
        assert.equal(meta5.status, "ok");
        assert.equal(meta5.hasAudio, true);
        // Navigate to Recording tab Cut-Trim UI and build coupled edit from the real button!
        await uiPage.goto(`${panel.url}#/recording/v5`, { waitUntil: "domcontentloaded" });
        await uiPage.waitForSelector('[data-manual-cut-trim="take-005"]', { timeout: 10_000 });
        await uiPage.click('[data-act="build-coupled-edit"]');
        await uiPage.waitForSelector("[data-coupled-edit-built]", { timeout: 20_000 });

        // 12. Off-route external abort: start recording -> navigate to #/recording -> abort on server -> assert mic track ends WITHOUT returning to #/presenter!
        await uiPage.evaluate("window.location.hash = '#/presenter'");
        await uiPage.waitForSelector('[data-act="record-start"]', { timeout: 10_000 });
        await uiPage.click('[data-act="record-start"]');
        await uiPage.waitForSelector('[data-act="record-stop"]', { timeout: 10_000 });
        await uiPage.evaluate("window.location.hash = '#/recording'");
        await uiPage.waitForTimeout(300);
        const trackStateBefore = await uiPage.evaluate("window.__lastMicTrack?.readyState");
        assert.equal(trackStateBefore, "live");
        const activeTake6 = rt.presenterRecorder.activeTakeId();
        assert.ok(activeTake6);
        await apiPost("presenter-record-stop", {
          project: "manual-e2e",
          takeId: activeTake6,
          abort: true,
          reason: "external abort while off-route",
        });
        await uiPage.waitForFunction("window.__lastMicTrack?.readyState === 'ended'", undefined, {
          timeout: 5000,
        });

        // 13. Delayed pre-start status response MUST NOT terminate a freshly started healthy recording!
        await uiPage.evaluate("window.location.hash = '#/presenter'");
        await uiPage.waitForSelector('[data-act="record-start"]', { timeout: 10_000 });
        let releaseDelayedStatus!: () => void;
        let sawPreStartPoll!: () => void;
        const preStartPollSeen = new Promise<void>((r) => {
          sawPreStartPoll = r;
        });
        const delayedStatusGate = new Promise<void>((r) => {
          releaseDelayedStatus = r;
        });
        let delayedOnce = false;
        await uiPage.route("**/api/presenter-record-status", async (route) => {
          if (!delayedOnce) {
            delayedOnce = true;
            const resp = await route.fetch();
            const body = await resp.text();
            sawPreStartPoll();
            await delayedStatusGate;
            await route.fulfill({ response: resp, body });
            return;
          }
          await route.continue();
        });
        // Delay getUserMedia slightly (> 1300 ms) so the background status poller fires during `starting`!
        await uiPage.evaluate(`(() => {
          const orig = navigator.mediaDevices.getUserMedia;
          let once = false;
          navigator.mediaDevices.getUserMedia = async (c) => {
            if (!once) {
              once = true;
              await new Promise((r) => setTimeout(r, 1500));
            }
            return orig(c);
          };
        })()`);
        await uiPage.click('[data-act="record-start"]');
        await preStartPollSeen;
        await uiPage.waitForSelector('[data-act="record-stop"]', { timeout: 10_000 });
        // Now release the stale `idle` response captured during `starting`!
        releaseDelayedStatus();
        await uiPage.waitForTimeout(300);
        assert.equal(await uiPage.evaluate("window.__lastMicTrack?.readyState"), "live");
        assert.equal(await uiPage.isVisible('[data-act="record-stop"]'), true);
        assert.equal(await uiPage.isDisabled('[data-act="record-stop"]'), false);
        await uiPage.unroute("**/api/presenter-record-status");
        // Cleanly abort take-007 so teardown is spotless
        const activeTake7 = rt.presenterRecorder.activeTakeId();
        assert.ok(activeTake7);
        await apiPost("presenter-record-stop", {
          project: "manual-e2e",
          takeId: activeTake7,
          abort: true,
          reason: "test cleanup",
        });
      } finally {
        await uiBrowser.close();
      }
    } finally {
      await rt.shutdown();
      await new Promise<void>((r) => srv.close(() => r()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);
