import assert from "node:assert/strict";
import test from "node:test";
import type { TakeAnalysis } from "../src/analysis/take.ts";
import { takeToSceneMs, wordOutMs } from "../src/annotations/resolve.ts";
import {
  buildCoupledTimeline,
  normalizeCutRanges,
  subtractCuts,
  suggestCutRanges,
} from "../src/edit/coupled.ts";
import type { VoiceManifest } from "../src/tts/synthesize.ts";

function sampleAnalysis(): TakeAnalysis {
  return {
    take: "take-007",
    takeDir: "/tmp/proj/takes/take-007",
    storyboardVersion: 2,
    durationMs: 20_000,
    viewport: { width: 1280, height: 720, dpr: 2 },
    createdAt: "2026-12-18T00:00:00.000Z",
    scenes: [
      {
        id: "01-overview",
        title: "Overview",
        start: 0,
        end: 10_000,
        marks: [
          { mark: "hero", t: 2000, type: "mark" },
          { mark: "kpi", t: 7500, type: "mark" },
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
        id: "02-search",
        title: "Search",
        start: 10_000,
        end: 20_000,
        marks: [{ mark: "results", t: 15_000, type: "mark" }],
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
}

function sampleVoice(): VoiceManifest {
  return {
    schema: 1,
    voVersion: 3,
    take: "take-007",
    engine: "human-mic",
    voice: { id: "human-mic", name: "Live Microphone" },
    models: ["whisper:base.en"],
    modelFallbacks: [],
    createdAt: "2026-12-18T00:00:00.000Z",
    skipped: [],
    totalSec: 20,
    billedChars: 0,
    sections: {
      "01-overview": {
        key: "01-overview",
        file: "takes/take-007/scenes/01-overview.wav",
        durationSec: 10,
        chars: 60,
        cached: false,
        alignment: {
          source: "transcript",
          durationSec: 10,
          anchors: { hero: 2.0, kpi: 7.5 },
          words: [
            { w: "Welcome", s: 0.5, e: 1.0, seg: 0 },
            { w: "dashboard", s: 2.0, e: 2.6, seg: 1 },
            { w: "stumble", s: 4.5, e: 5.0, seg: 1 },
            { w: "revenue", s: 7.5, e: 8.1, seg: 2 },
          ],
        },
      },
      "02-search": {
        key: "02-search",
        file: "takes/take-007/scenes/02-search.wav",
        durationSec: 10,
        chars: 40,
        cached: false,
        alignment: {
          source: "transcript",
          durationSec: 10,
          anchors: { results: 5.0 },
          words: [
            { w: "Searching", s: 1.0, e: 1.6, seg: 0 },
            { w: "EMEA", s: 5.0, e: 5.4, seg: 1 },
          ],
        },
      },
    },
  };
}

test("normalizeCutRanges clamps, sorts, and merges overlapping or adjacent cuts", () => {
  const res = normalizeCutRanges(
    [
      { startMs: 5000, endMs: 7000, note: "retake" },
      { startMs: -100, endMs: 1200, note: "lead" },
      { startMs: 6995, endMs: 9000, note: "cough" },
      { startMs: 3000, endMs: 3000 }, // empty ignored
      { startMs: 19_500, endMs: 25_000 }, // clamped
    ],
    20_000,
  );
  assert.deepEqual(res, [
    { startMs: 0, endMs: 1200, note: "lead" },
    { startMs: 5000, endMs: 9000, note: "retake; cough" },
    { startMs: 19_500, endMs: 20_000 },
  ]);
});

test("suggestCutRanges converts point markers into merged editable windows", () => {
  const res = suggestCutRanges(
    [
      { tMs: 4000, note: "flub" },
      { tMs: 5200, note: "again" },
    ],
    20_000,
  );
  // [2000..4500] and [3200..5700] overlap -> merged to [2000..5700]
  assert.deepEqual(res, [{ startMs: 2000, endMs: 5700, note: "flub; again" }]);
});

test("subtractCuts drops sub-frame slivers and keeps valid spans", () => {
  assert.deepEqual(
    subtractCuts(0, 10_000, [
      { startMs: 20, endMs: 1000 }, // leaves 20ms sliver at start -> dropped
      { startMs: 4000, endMs: 6000 },
    ]),
    [
      [1000, 4000],
      [6000, 10_000],
    ],
  );
});

test("buildCoupledTimeline locks video and audio 1:1 with zero cuts", () => {
  const t = buildCoupledTimeline(sampleAnalysis(), sampleVoice(), {
    fps: 30,
    size: { width: 1920, height: 1080 },
  });
  assert.equal(t.coupled, true);
  assert.equal(t.totals.fullMs, 20_000);
  assert.equal(t.totals.cutMs, 0);
  assert.equal(t.totals.frozenMs, 0);
  assert.equal(t.totals.worstDriftMs, 0);
  assert.equal(t.scenes.length, 2);
  assert.deepEqual(t.scenes[0]?.pieces, [{ src: [0, 10_000], speed: 1, kind: "protected" }]);
  assert.deepEqual(t.scenes[0]?.audio, [{ at: 0, src: [0, 10_000] }]);
});

test("buildCoupledTimeline excises [CUT] ranges identically from video and audio and keeps annotation anchors accurate", () => {
  const analysis = sampleAnalysis();
  const voice = sampleVoice();
  const t = buildCoupledTimeline(
    analysis,
    voice,
    { fps: 30, size: { width: 1920, height: 1080 } },
    {
      cuts: [
        { startMs: 4000, endMs: 6000, note: "stumble" }, // inside scene 1
        { startMs: 9500, endMs: 11_000, note: "scene boundary pause" }, // crosses boundary!
      ],
    },
  );

  // Scene 1: [0..4000] (4000ms) + [6000..9500] (3500ms) = 7500ms (2500ms cut)
  const s1 = t.scenes[0];
  assert.ok(s1);
  assert.equal(s1.durationMs, 7500);
  assert.equal(s1.stats.cutMs, 2500);
  assert.deepEqual(s1.pieces, [
    { src: [0, 4000], speed: 1, kind: "protected" },
    { src: [6000, 9500], speed: 1, kind: "protected" },
  ]);
  assert.deepEqual(s1.audio, [
    { at: 0, src: [0, 4000] },
    { at: 4000, src: [6000, 9500] },
  ]);

  // Mark @kpi at take time 7500ms -> shifted by -2000ms cut -> output 5500ms
  assert.equal(takeToSceneMs(s1, 7500), 5500);
  const kpiAnchor = s1.anchors.find((a) => a.mark === "kpi");
  assert.equal(kpiAnchor?.out, 5500);
  assert.equal(kpiAnchor?.audioAt, 5500);
  assert.equal(kpiAnchor?.drift, 0);

  // Word timings through resolve.ts wordOutMs:
  const s1Words = voice.sections["01-overview"]?.alignment.words;
  assert.deepEqual(wordOutMs(s1, s1Words, "dashboard", 1), { ms: 2000 });
  assert.deepEqual(wordOutMs(s1, s1Words, "revenue", 1), { ms: 5500 });
  // Excised word "stumble" at 4.5s returns error (not played)
  const excised = wordOutMs(s1, s1Words, "stumble", 1);
  assert.ok("error" in excised);

  // Scene 2: [11000..20000] = 9000ms (1000ms cut from start)
  const s2 = t.scenes[1];
  assert.ok(s2);
  assert.equal(s2.durationMs, 9000);
  assert.deepEqual(s2.audio, [{ at: 0, src: [1000, 10_000] }]);
  const s2Words = voice.sections["02-search"]?.alignment.words;
  // "EMEA" at 5.0s in scene 2 audio -> 4000ms in scene 2 output!
  assert.deepEqual(wordOutMs(s2, s2Words, "EMEA", 1), { ms: 4000 });

  assert.equal(t.totals.fullMs, 16_500);
  assert.equal(t.totals.cutMs, 3500);
});

test("buildCoupledTimeline omits audio clips for intentionally silent takes (QA integrity contract)", () => {
  const voice = sampleVoice();
  voice.models = ["silent"];
  const t = buildCoupledTimeline(
    sampleAnalysis(),
    voice,
    { fps: 30, size: { width: 1920, height: 1080 } },
    { silent: true },
  );
  assert.equal(t.coupled, true);
  assert.equal(t.scenes[0]?.audioFile, null);
  assert.deepEqual(t.scenes[0]?.audio, []);
  assert.equal(t.scenes[1]?.audioFile, null);
  assert.deepEqual(t.scenes[1]?.audio, []);
});

test("buildCoupledTimeline rejects mismatched short scene audio on narrated takes", () => {
  const voice = sampleVoice();
  if (voice.sections["01-overview"]) voice.sections["01-overview"].durationSec = 3;
  assert.throws(
    () =>
      buildCoupledTimeline(sampleAnalysis(), voice, {
        fps: 30,
        size: { width: 1920, height: 1080 },
      }),
    /does not cover retained video/,
  );
});

test("buildCoupledTimeline throws a clear error when a cut removes an entire scene", () => {
  assert.throws(
    () =>
      buildCoupledTimeline(
        sampleAnalysis(),
        sampleVoice(),
        { fps: 30, size: { width: 1920, height: 1080 } },
        { cuts: [{ startMs: 0, endMs: 10_000 }] },
      ),
    /remove all footage from scene "01-overview"/,
  );
});
