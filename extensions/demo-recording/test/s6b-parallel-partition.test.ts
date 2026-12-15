import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { observerBusy } from "../src/analysis/take.ts";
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

  assert.equal(sched.chains.length, 5);
  assert.deepEqual(sched.chains[0]?.sceneIndices, [0, 1]);
  assert.equal(sched.chains[0]?.mutating, false);
  assert.equal(sched.chains[2]?.mutating, true, "Save settings chain flagged as mutating");

  assert.equal(sched.waves.length, 3);
  assert.equal(sched.waves[0]?.mode, "parallel");
  assert.deepEqual(
    sched.waves[0]?.chains.map((c) => c.index),
    [1, 0],
    "Wave 0 ordered longest-first",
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
  );

  const chain1 = sched.chains[1];
  assert.ok(chain1);
  const sub = subStoryboardForChain(sb, chain1);
  assert.equal(sub.start_url, "/analytics");
  assert.deepEqual(
    sub.scenes.map((s) => s.id),
    ["03-analytics"],
  );

  assert.notEqual(chainSeed(42, 0), chainSeed(42, 1));
  assert.equal(chainSeed(42, 1), chainSeed(42, 1));

  const headed = planRecordingSchedule(sb, 3, { headed: true });
  assert.equal(headed.headedDowngraded, true);
  assert.equal(headed.effectiveWorkers, 1);
  assert.equal(headed.canParallelize, false);
  assert.equal(planRecordingSchedule(sb, 1).canParallelize, false);
});

test("S6b stitcher: transfers dom/*.yaml (rejecting collisions), aligns inflight-fix atMs, and resets observerBusy across chains", () => {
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

    const makeChainDir = (idx: number, sceneId: string, mark: string, domBody: string) => {
      const dir = path.join(takeDir, "workers", `chain-${idx}`);
      fs.mkdirSync(path.join(dir, "frames"), { recursive: true });
      fs.mkdirSync(path.join(dir, "dom"), { recursive: true });
      fs.writeFileSync(path.join(dir, "frames", "s1-000001.jpg"), TINY_JPEG);
      fs.writeFileSync(path.join(dir, "frames", "s1-000002.jpg"), TINY_JPEG);
      fs.writeFileSync(path.join(dir, "dom", `${mark}.yaml`), domBody);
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

    const dir0 = makeChainDir(0, "01-a", "m1", '- heading "Alpha 112ms"\n');
    const dir1 = makeChainDir(1, "02-b", "m2", '- heading "Beta $2,400"\n');

    const c0 = sched.chains[0];
    const c1 = sched.chains[1];
    assert.ok(c0 && c1);

    const fixOnChain1 = {
      scene: "02-b",
      step: 0,
      stepDo: "click" as const,
      kind: "deterministic" as const,
      mode: "reshot" as const,
      fromTarget: { role: "button", name: "Old" },
      toTarget: { role: "button", name: "New" },
      reason: "renamed",
      atMs: 50,
    };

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
          inFlightFixes: [fixOnChain1],
          events: [
            { t: 0, type: "take-start", data: { url: "/b" } },
            { t: 50, type: "inflight-fix", scene: "02-b", step: 0, data: { ...fixOnChain1 } },
            { t: 50, type: "scene-start", scene: "02-b" },
            { t: 100, type: "idle-start", scene: "02-b" },
            { t: 350, type: "idle-end", scene: "02-b", data: { textGrowth: 0 } },
            { t: 400, type: "step-end", scene: "02-b", mark: "m2" },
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
            // Unmatched idle-start at end of Chain 0 MUST NOT pair with Chain 1's idle-end!
            { t: 450, type: "idle-start", scene: "01-a" },
            { t: 480, type: "scene-end", scene: "01-a" },
            { t: 500, type: "take-end" },
          ],
          stalls: 1,
          sceneTimes: {},
          diagnostics: [],
        },
      ],
    });

    // DOM snapshots transferred to parent take/dom/
    assert.equal(stitched.domSnapshots, 2);
    assert.match(fs.readFileSync(path.join(takeDir, "dom", "m1.yaml"), "utf8"), /Alpha 112ms/);
    assert.match(fs.readFileSync(path.join(takeDir, "dom", "m2.yaml"), "utf8"), /Beta \$2,400/);

    // Frames strictly monotonic; events & layouts non-decreasing monotonic
    for (let i = 1; i < stitched.frames.length; i++) {
      assert.ok((stitched.frames[i]?.t ?? 0) > (stitched.frames[i - 1]?.t ?? 0));
    }
    for (let i = 1; i < stitched.events.length; i++) {
      assert.ok((stitched.events[i]?.t ?? 0) >= (stitched.events[i - 1]?.t ?? 0));
    }
    const layouts = fs
      .readFileSync(path.join(takeDir, "layout.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { t: number });
    assert.equal(layouts.length, 2);
    assert.ok((layouts[1]?.t ?? 0) > (layouts[0]?.t ?? 0));

    // Shifted inflight-fix metadata and nested event payload agree identically
    const fixEv = stitched.events.find((e) => e.type === "inflight-fix");
    assert.ok(fixEv && stitched.inFlightFixes[0]);
    assert.equal(fixEv.t, stitched.inFlightFixes[0].atMs);
    assert.equal(fixEv.data?.atMs, stitched.inFlightFixes[0].atMs);
    assert.ok(stitched.inFlightFixes[0].atMs > 500, "shifted past chain 0");

    // observerBusy resets at parallelChain stitch: only Chain 1's own [start, end] is reported, NEVER spanning Chain 0!
    const busy = observerBusy(stitched.events);
    assert.equal(busy.length, 1);
    assert.ok(
      (busy[0]?.start ?? 0) >= (stitched.scenes[1]?.start ?? 0),
      "busy range stays strictly inside Chain 1 and never pairs with Chain 0's unmatched idle-start",
    );

    // Duplicate mark DOM collision throws instead of silently overwriting
    fs.writeFileSync(path.join(dir1, "dom", "m1.yaml"), '- heading "Collision"\n');
    assert.throws(
      () =>
        stitchChainCaptures({
          takeDir: path.join(root, "take-002"),
          storyboard: sb,
          fps: 30,
          artifacts: [
            {
              chain: c0,
              chainDir: dir0,
              durationMs: 500,
              segments: [],
              events: [],
              stalls: 0,
              sceneTimes: {},
              diagnostics: [],
            },
            {
              chain: c1,
              chainDir: dir1,
              durationMs: 500,
              segments: [],
              events: [],
              stalls: 0,
              sceneTimes: {},
              diagnostics: [],
            },
          ],
        }),
      /duplicate mark DOM snapshot "m1\.yaml"/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("S6b coordinated SessionGuard: coalesces confirm, handles late arrivals without re-prompting, pauses siblings, and aborts on takeSignal", async () => {
  let confirmCalls = 0;
  let loginCalls = 0;
  let releaseConfirm: ((v: boolean) => void) | undefined;
  let releaseLogin: (() => void) | undefined;
  let waitSignalRef: AbortSignal | undefined;

  const baseGuard = {
    suspect: async () => "redirected to /login",
    confirm: async () => {
      confirmCalls++;
      return new Promise<boolean>((r) => {
        releaseConfirm = r;
      });
    },
    waitForLogin: async (
      _info: { scene: string; step: number; reason: string },
      sig?: AbortSignal,
    ) => {
      loginCalls++;
      waitSignalRef = sig;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(new Error("aborted"));
        if (sig?.aborted) return onAbort();
        sig?.addEventListener("abort", onAbort, { once: true });
        releaseLogin = () => {
          sig?.removeEventListener("abort", onAbort);
          resolve();
        };
      });
    },
  };

  const ac = new AbortController();
  const coord = createCoordinatedSessionGuard(baseGuard, ac.signal);

  // 1. Two staggered concurrent confirm() calls coalesce into ONE probe
  const c1 = coord.confirm(0);
  const c2 = coord.confirm(0);
  assert.equal(confirmCalls, 1, "concurrent confirm() coalesced into one probe");
  releaseConfirm?.(true);
  assert.deepEqual(await Promise.all([c1, c2]), [true, true]);

  // 1b. Gap AFTER confirm() resolved true and BEFORE waitForLogin() starts:
  // a staggered worker's confirm(0) returns true with ZERO extra probes, AND waitIfPaused() already blocks siblings!
  assert.equal(await coord.confirm(0), true);
  assert.equal(confirmCalls, 1, "no second probe during post-confirm discard gap");
  let gapSiblingUnblocked = false;
  const gapWait = coord.waitIfPaused?.(ac.signal).then(() => {
    gapSiblingUnblocked = true;
  });
  await Promise.resolve();
  assert.equal(
    gapSiblingUnblocked,
    false,
    "sibling paused immediately after confirm() before waitForLogin() begins",
  );

  // 2. Two workers enter waitForLogin + a third non-detecting sibling hits waitIfPaused -> ONE prompt
  let siblingUnblocked = false;
  const w1 = coord.waitForLogin({ scene: "01-a", step: 0, reason: "expired" }, ac.signal, 0);
  const w2 = coord.waitForLogin({ scene: "02-b", step: 1, reason: "expired" }, ac.signal, 0);
  const w3 = coord.waitIfPaused?.(ac.signal).then(() => {
    siblingUnblocked = true;
  });
  assert.equal(loginCalls, 1, "only ONE waitForLogin prompt fired");
  assert.equal(siblingUnblocked, false, "non-detecting sibling paused while login is active");

  releaseLogin?.();
  await Promise.all([w1, w2, w3, gapWait]);
  assert.equal(gapSiblingUnblocked, true, "gap-paused sibling resumed once login finished");
  assert.equal(siblingUnblocked, true, "sibling resumed after login finished");
  assert.equal(coord.generation?.(), 1, "generation incremented to 1");

  // 3. Late arrival with stale observedGeneration=0 returns immediately WITHOUT prompting a second time
  assert.equal(await coord.confirm(0), true, "stale browser told to refresh without probing");
  assert.equal(confirmCalls, 1, "no second probe for stale generation");
  await coord.waitForLogin({ scene: "03-c", step: 0, reason: "stale" }, ac.signal, 0);
  assert.equal(loginCalls, 1, "late arrival did NOT prompt user a second time");

  // 4. Take abort (e.g. sibling failure) immediately cancels an active login wait via takeSignal
  const w4 = coord.waitForLogin({ scene: "04-d", step: 0, reason: "expired again" }, ac.signal, 1);
  assert.equal(loginCalls, 2);
  assert.equal(waitSignalRef, ac.signal, "internal take signal forwarded to underlying guard");
  ac.abort();
  await assert.rejects(() => w4, /aborted|cancelled/);
});
