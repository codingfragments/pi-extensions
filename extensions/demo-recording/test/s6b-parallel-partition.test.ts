import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CONFIG_DOCS, planChange } from "../src/config-edit.ts";
import { defaultConfig, resolveConfig } from "../src/config.ts";
import { createCoordinatedSessionGuard } from "../src/recorder/parallel.ts";
import {
  chainSeed,
  planRecordingSchedule,
  subStoryboardForChain,
} from "../src/recorder/partition.ts";
import { stitchChainCaptures } from "../src/recorder/stitch.ts";
import type { Storyboard } from "../src/storyboard/types.ts";

const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

function sampleStoryboard(): Storyboard {
  return {
    version: 1,
    title: "Parallel Test",
    app: "Acme",
    start_url: "http://127.0.0.1:9/",
    scenes: [
      {
        id: "01-dash",
        title: "Dashboard",
        deep_link: "/dash",
        steps: [{ do: "pause", ms: 1000, mark: "dash" }],
      },
      {
        id: "02-dash-detail",
        title: "Dashboard detail (no deep_link -> stays in chain 0)",
        steps: [{ do: "pause", ms: 2000, mark: "detail" }],
      },
      {
        id: "03-analytics",
        title: "Analytics",
        deep_link: "/analytics",
        steps: [{ do: "pause", ms: 4000, mark: "analytics" }],
      },
      {
        id: "04-save",
        title: "Save settings (mutating barrier)",
        deep_link: "/settings",
        steps: [{ do: "click", target: { role: "button", name: "Save settings" }, mark: "saved" }],
      },
      {
        id: "05-billing",
        title: "Billing",
        deep_link: "/billing",
        steps: [{ do: "pause", ms: 1500, mark: "billing" }],
      },
      {
        id: "06-team",
        title: "Team",
        deep_link: "/team",
        steps: [{ do: "pause", ms: 3000, mark: "team" }],
      },
    ],
  };
}

test("S6b config: recording.workers default, validation, and config-edit", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6b-cfg-"));
  try {
    assert.equal(defaultConfig(home).recording.workers, 1);
    assert.ok(CONFIG_DOCS["recording.workers"]);

    const cfgFile = path.join(home, "config.json");
    fs.writeFileSync(cfgFile, JSON.stringify({ recording: { workers: 3 } }));
    assert.equal(resolveConfig({ env: { DEMO_REC_CONFIG: cfgFile }, home }).recording.workers, 3);

    for (const bad of [0, 5, 2.5, "3"]) {
      fs.writeFileSync(cfgFile, JSON.stringify({ recording: { workers: bad } }));
      assert.throws(
        () => resolveConfig({ env: { DEMO_REC_CONFIG: cfgFile }, home }),
        /recording\.workers/,
      );
    }

    fs.writeFileSync(cfgFile, "{}\n");
    const planned = planChange({ global: cfgFile }, "global", "recording.workers", 2, {
      env: { DEMO_REC_CONFIG: cfgFile },
      home,
    });
    assert.equal(planned.after, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("S6b partition planner: contiguous chains, LPT parallel waves, mutating serial barriers, and headed downgrade", () => {
  const sb = sampleStoryboard();
  const sched = planRecordingSchedule(sb, 3);

  assert.equal(sched.requestedWorkers, 3);
  assert.equal(sched.effectiveWorkers, 3);
  assert.equal(sched.headedDowngraded, false);
  assert.equal(sched.canParallelize, true);

  // 6 scenes -> 5 chains (scenes 0+1 grouped together because scene 1 lacks deep_link)
  assert.equal(sched.chains.length, 5);
  assert.deepEqual(sched.chains[0]?.sceneIndices, [0, 1]);
  assert.equal(sched.chains[0]?.mutating, false);
  assert.equal(sched.chains[2]?.mutating, true, "Save settings chain flagged as mutating");

  // 3 waves: Wave 0 (parallel: chains 0 & 1, LPT sorted) -> Wave 1 (serial barrier: chain 2) -> Wave 2 (parallel: chains 3 & 4, LPT sorted)
  assert.equal(sched.waves.length, 3);
  assert.equal(sched.waves[0]?.mode, "parallel");
  assert.deepEqual(
    sched.waves[0]?.chains.map((c) => c.index),
    [1, 0],
    "Wave 0 ordered longest-first (chain 1 = 4000ms > chain 0 = 3000ms)",
  );
  assert.equal(sched.waves[1]?.mode, "serial");
  assert.deepEqual(
    sched.waves[1]?.chains.map((c) => c.index),
    [2],
  );
  assert.equal(sched.waves[2]?.mode, "parallel");
  assert.deepEqual(
    sched.waves[2]?.chains.map((c) => c.index),
    [4, 3],
    "Wave 2 ordered longest-first (chain 4 = 3000ms > chain 3 = 1500ms)",
  );

  // Sub-storyboard uses chain's entry URL and preserves its scenes
  const chain1 = sched.chains[1];
  assert.ok(chain1);
  const sub = subStoryboardForChain(sb, chain1);
  assert.equal(sub.start_url, "/analytics");
  assert.deepEqual(
    sub.scenes.map((s) => s.id),
    ["03-analytics"],
  );

  // Deterministic distinct seeds per chain
  assert.notEqual(chainSeed(42, 0), chainSeed(42, 1));
  assert.equal(chainSeed(42, 1), chainSeed(42, 1));

  // Headed mode downgrades workers to 1 cleanly
  const headed = planRecordingSchedule(sb, 3, { headed: true });
  assert.equal(headed.headedDowngraded, true);
  assert.equal(headed.effectiveWorkers, 1);
  assert.equal(headed.canParallelize, false);

  // Workers = 1 stays serial
  assert.equal(planRecordingSchedule(sb, 1).canParallelize, false);
});

test("S6b stitcher: merges out-of-order chains into monotonic frames, events, layouts, scenes, and patched storyboard", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6b-stitch-"));
  try {
    const sb: Storyboard = {
      version: 1,
      title: "Two Chain",
      app: "Acme",
      start_url: "http://127.0.0.1:9/",
      scenes: [
        { id: "01-a", title: "A", deep_link: "/a", steps: [{ do: "pause", ms: 500, mark: "m1" }] },
        { id: "02-b", title: "B", deep_link: "/b", steps: [{ do: "pause", ms: 500, mark: "m2" }] },
      ],
    };
    const sched = planRecordingSchedule(sb, 2);
    const takeDir = path.join(root, "take-001");
    fs.mkdirSync(takeDir, { recursive: true });

    const makeChainDir = (idx: number, sceneId: string, mark: string) => {
      const dir = path.join(takeDir, "workers", `chain-${idx}`);
      fs.mkdirSync(path.join(dir, "frames"), { recursive: true });
      fs.writeFileSync(path.join(dir, "frames", "s1-000001.jpg"), TINY_JPEG);
      fs.writeFileSync(path.join(dir, "frames", "s1-000002.jpg"), TINY_JPEG);
      fs.writeFileSync(
        path.join(dir, "frames.jsonl"),
        `${JSON.stringify({ file: "s1-000001.jpg", ts: 0, t: 0, segment: 1 })}\n` +
          `${JSON.stringify({ file: "s1-000002.jpg", ts: 500, t: 500, segment: 1 })}\n`,
      );
      fs.writeFileSync(
        path.join(dir, "layout.jsonl"),
        `${JSON.stringify({ t: 200, reason: "mark", mark, scene: sceneId, url: `/${sceneId}`, scroll: { x: 0, y: 0 }, viewport: { w: 1280, h: 800 }, els: [] })}\n`,
      );
      return dir;
    };

    const dir0 = makeChainDir(0, "01-a", "m1");
    const dir1 = makeChainDir(1, "02-b", "m2");

    const c0 = sched.chains[0];
    const c1 = sched.chains[1];
    assert.ok(c0 && c1);
    // Supply artifacts out of order [chain 1, chain 0] -> stitcher MUST assemble in storyboard order [0, 1]
    const stitched = stitchChainCaptures({
      takeDir,
      storyboard: sb,
      fps: 30,
      artifacts: [
        {
          chain: c1,
          chainDir: dir1,
          durationMs: 600,
          segments: [{ index: 1, start: 0, end: 600, frames: 2 }],
          events: [
            { t: 0, type: "take-start", data: { url: "/b" } },
            { t: 50, type: "scene-start", scene: "02-b" },
            { t: 200, type: "step-end", scene: "02-b", mark: "m2" },
            { t: 550, type: "scene-end", scene: "02-b" },
            { t: 600, type: "take-end" },
          ],
          stalls: 0,
          sceneTimes: {},
          diagnostics: [],
        },
        {
          chain: c0,
          chainDir: dir0,
          durationMs: 500,
          segments: [{ index: 1, start: 0, end: 500, frames: 2 }],
          events: [
            { t: 0, type: "take-start", data: { url: "/a" } },
            { t: 20, type: "scene-start", scene: "01-a" },
            { t: 250, type: "step-end", scene: "01-a", mark: "m1" },
            { t: 480, type: "scene-end", scene: "01-a" },
            { t: 500, type: "take-end" },
          ],
          stalls: 1,
          sceneTimes: {},
          diagnostics: [],
        },
      ],
    });

    assert.equal(stitched.frames.length, 4);
    assert.deepEqual(
      stitched.frames.map((f) => f.file),
      ["s1-000001.jpg", "s1-000002.jpg", "s2-000001.jpg", "s2-000002.jpg"],
    );
    for (let i = 1; i < stitched.frames.length; i++) {
      assert.ok(
        (stitched.frames[i]?.t ?? 0) > (stitched.frames[i - 1]?.t ?? 0),
        "frame timestamps are strictly monotonic",
      );
    }
    assert.equal(stitched.scenes[0]?.id, "01-a");
    assert.equal(stitched.scenes[1]?.id, "02-b");
    assert.ok(
      (stitched.scenes[1]?.start ?? 0) > (stitched.scenes[0]?.end ?? 0),
      "scene 02-b starts strictly after scene 01-a ends",
    );
    assert.equal(stitched.events.filter((e) => e.type === "take-start").length, 1);
    assert.equal(stitched.events.filter((e) => e.type === "take-end").length, 1);
    assert.equal(stitched.layoutSnapshots, 2);
    assert.equal(stitched.stalls, 1);
    assert.ok(fs.existsSync(path.join(takeDir, "scenes.json")));
    assert.ok(fs.existsSync(path.join(takeDir, "frames.jsonl")));
    assert.ok(fs.existsSync(path.join(takeDir, "events.jsonl")));
    assert.ok(fs.existsSync(path.join(takeDir, "layout.jsonl")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("S6b coordinated SessionGuard: concurrent login expiry asks user ONCE and resumes all workers together", async () => {
  let loginCalls = 0;
  let releaseLogin: (() => void) | undefined;
  const baseGuard = {
    suspect: async () => "redirected to /login",
    confirm: async () => true,
    waitForLogin: async () => {
      loginCalls++;
      await new Promise<void>((r) => {
        releaseLogin = r;
      });
    },
  };
  const coord = createCoordinatedSessionGuard(baseGuard);

  const p1 = coord.waitForLogin({ scene: "01-a", step: 0, reason: "expired" });
  const p2 = coord.waitForLogin({ scene: "02-b", step: 1, reason: "expired" });
  assert.equal(loginCalls, 1, "only ONE waitForLogin call started across both workers");
  assert.equal(
    await coord.confirm(),
    true,
    "confirm returns true without redundant probe during active login",
  );

  releaseLogin?.();
  await Promise.all([p1, p2]);
  assert.equal(loginCalls, 1);
});
