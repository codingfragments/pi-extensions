/**
 * Item 31 — Pipeline wall-time profiling (R4-9):
 *   - Live recording into `profile.jsonl` via `Runtime` bus listener (`profileEntryFromEvent`).
 *   - Retroactive profiling from on-disk artifacts (`session.json` + `calls.jsonl`, `take.json` + `scenes.json`, `render/v*.json`),
 *     deduplicated cleanly against live entries.
 *   - Parallel speedup scheduling (`scheduleParallelMs`, `estimateParallelTakeMs`).
 *   - Panel route `GET /api/profile` and Project History tab `Wall-time profile` card.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { writeSessionRecord } from "../src/discovery/state.ts";
import {
  estimateParallelTakeMs,
  fmtMs,
  formatProfile,
  profileProject,
  scheduleParallelMs,
} from "../src/profile/report.ts";
import { appendProfile, profileEntryFromEvent, readProfile } from "../src/profile/store.ts";
import { Runtime } from "../src/runtime.ts";
import { appDir } from "../src/workdir/layout.ts";
import { seedPanelProject } from "./helpers/panel-seed.ts";

test("scheduleParallelMs and estimateParallelTakeMs compute greedy LPT parallel speedup", () => {
  assert.equal(scheduleParallelMs([60_000, 40_000, 30_000, 20_000], 1), 150_000);
  assert.equal(scheduleParallelMs([60_000, 40_000, 30_000, 20_000], 2), 80_000);
  assert.equal(scheduleParallelMs([60_000, 40_000, 30_000, 20_000], 3), 60_000);
  assert.equal(scheduleParallelMs([], 3), 0);

  // Serial scenes + parallel scenes + serial encode
  const est = estimateParallelTakeMs(
    [
      { ms: 30_000, parallelSafe: false },
      { ms: 40_000, parallelSafe: true },
      { ms: 40_000, parallelSafe: true },
    ],
    10_000,
    2,
  );
  assert.equal(est, 30_000 + 40_000 + 10_000);
  assert.equal(fmtMs(45_000), "45s");
  assert.equal(fmtMs(125_000), "2m 05s");
});

test("profileEntryFromEvent maps bus events cleanly and Runtime writes them to profile.jsonl", async () => {
  process.env.DEMO_REC_NO_OPEN = "1";
  const seed = seedPanelProject();
  const cfg = path.join(seed.root, "c.json");
  fs.writeFileSync(cfg, "{}");
  const rt = new Runtime(() => ({
    ...resolveConfig({ env: { DEMO_REC_CONFIG: cfg } }),
    root: seed.root,
    panelPort: 0,
  }));
  rt.setActiveProject(seed.slug);
  try {
    assert.equal(
      profileEntryFromEvent({
        seq: 1,
        at: "2026-11-15T10:00:00Z",
        type: "take.progress",
        data: {},
      }),
      undefined,
    );
    rt.bus.publish(
      "tts.finished",
      { status: "done", durationMs: 14_200, version: 1, message: "tts done" },
      seed.slug,
    );
    rt.bus.publish(
      "director.settled",
      { task: "write vo", aborted: false, ms: 9_500, message: "Director finished" },
      seed.slug,
    );
    const rows = readProfile(seed.dir);
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((r) => [r.stage, r.ms, r.status]),
      [
        ["tts", 14_200, "ok"],
        ["director", 9_500, "ok"],
      ],
    );
  } finally {
    await rt.shutdown();
    fs.rmSync(seed.root, { recursive: true, force: true });
  }
});

test("profileProject merges live profile.jsonl with retroactive discovery/take/render artifacts without double-counting", () => {
  const seed = seedPanelProject();
  try {
    const app = appDir(seed.root, "keycraft");
    const sessDir = path.join(app, "discovery", "20261115-100000");
    fs.mkdirSync(sessDir, { recursive: true });
    writeSessionRecord(app, {
      id: "20261115-100000",
      startedAt: "2026-11-15T10:00:00.000Z",
      closedAt: "2026-11-15T10:05:00.000Z",
      usage: { screens: 10, actions: 20, minutes: 5 },
      exhausted: false,
    });
    fs.writeFileSync(
      path.join(sessDir, "calls.jsonl"),
      `${JSON.stringify({ ms: 30_000 })}\n${JSON.stringify({ ms: 45_000 })}\n`,
    );

    // Seed already has take-001; give it capture + encode + scenes + a matching live entry to verify dedupe
    const takeDir = path.join(seed.dir, "takes", "take-001");
    fs.writeFileSync(
      path.join(takeDir, "take.json"),
      JSON.stringify({
        schema: 2,
        take: "take-001",
        storyboardVersion: 1,
        status: "ok",
        durationMs: 120_000,
        encodeMs: 20_000,
        stalls: 1,
        segments: [{ index: 0, start: 0, end: 120_000 }],
      }),
    );
    fs.writeFileSync(
      path.join(takeDir, "scenes.json"),
      JSON.stringify([
        { id: "01-dash", title: "Dash", start: 0, end: 60_000 },
        { id: "02-search", title: "Search", start: 60_000, end: 120_000 },
      ]),
    );
    appendProfile(seed.dir, {
      at: "2026-11-15T10:10:00.000Z",
      stage: "recording",
      op: "record",
      ref: "take-001",
      ms: 140_000,
      status: "ok",
    });

    const prof = profileProject(seed.dir, app);
    assert.equal(prof.discovery.sessions, 1);
    assert.equal(prof.discovery.totalMs, 300_000);
    assert.equal(prof.discovery.browserCallMs, 75_000);
    assert.equal(prof.discovery.thinkMs, 225_000);
    // Recording is NOT double-counted despite having both live entry and take.json
    const recStage = prof.stages.find((s) => s.stage === "recording");
    assert.equal(recStage?.runs, 1);
    assert.equal(recStage?.ms, 140_000);
    assert.equal(prof.recording.stalls, 1);
    assert.ok(prof.recording.latestTake);
    assert.match(prof.verdict, /Discovery .* \+ Recording .* account for/);
    const formatted = formatProfile(prof);
    assert.match(formatted, /Wall-time profile: keycraft/);
    assert.match(formatted, /Discovery\s+5m/);
    assert.match(formatted, /Parallel estimate/);
  } finally {
    fs.rmSync(seed.root, { recursive: true, force: true });
  }
});

test("GET /api/profile returns the project wall-time profile", async () => {
  process.env.DEMO_REC_NO_OPEN = "1";
  const seed = seedPanelProject();
  const cfg = path.join(seed.root, "c.json");
  fs.writeFileSync(cfg, "{}");
  const rt = new Runtime(() => ({
    ...resolveConfig({ env: { DEMO_REC_CONFIG: cfg } }),
    root: seed.root,
    panelPort: 0,
  }));
  rt.setActiveProject(seed.slug);
  try {
    const panel = await rt.ensurePanel();
    const res = await fetch(`http://127.0.0.1:${panel.port}/api/profile?token=${panel.token}`);
    assert.equal(res.status, 200);
    const json = (await res.json()) as { project: string; stages: unknown[]; verdict: string };
    assert.equal(json.project, seed.slug);
    assert.ok(Array.isArray(json.stages));
    assert.equal(typeof json.verdict, "string");
  } finally {
    await rt.shutdown();
    fs.rmSync(seed.root, { recursive: true, force: true });
  }
});
