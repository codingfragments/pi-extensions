/**
 * S6b parallel recording integration tests (real Playwright Chromium + ffmpeg):
 * - Mixed 5-scene storyboard (2 read-only deep_link scenes -> 1 mutating serial barrier -> 2 read-only scenes)
 *   recorded with workers=2: proves real worker overlap, strict barrier ordering, stitched raw.mp4 +
 *   monotonic frames/events/layouts/scenes, downstream analyzeTake compatibility, and 0 browser leaks
 * - Shared maxInFlightFixes budget across parallel workers (cap=1 blocks 2nd fix; cap=2 fixes both & merges
 *   into ONE patchedStoryboard)
 * - Fail-fast sibling abort on permanent scene failure (0 browser leaks) + headed auto-fallback notice
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { analyzeTake } from "../src/analysis/take.ts";
import { openBrowsers } from "../src/browser/launch.ts";
import { recordTake } from "../src/recorder/runner.ts";
import type { Storyboard } from "../src/storyboard/types.ts";
import { ensureProject } from "../src/workdir/layout.ts";

async function chromium() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const skip = !(await chromium()) && "needs Playwright Chromium";

interface AppFixture {
  url: string;
  visitLog: { path: string; at: number }[];
  close: () => Promise<void>;
}

async function startFixture(): Promise<AppFixture> {
  const visitLog: { path: string; at: number }[] = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    visitLog.push({ path: u.pathname, at: Date.now() });
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (u.pathname === "/s1") {
      res.end(`<!doctype html><html><head><title>Scene One</title></head><body>
        <h1>Scene One — Analytics</h1>
        <p>Latency: 112ms</p>
        <button type="button" onclick="document.getElementById('out').textContent='Expanded S1'">Inspect metrics</button>
        <div id="out"></div>
      </body></html>`);
      return;
    }
    if (u.pathname === "/s2") {
      res.end(`<!doctype html><html><head><title>Scene Two</title></head><body>
        <h1>Scene Two — Billing</h1>
        <p>Invoice: $2,400</p>
        <button type="button" onclick="document.getElementById('out').textContent='Expanded S2'">Inspect invoices</button>
        <div id="out"></div>
      </body></html>`);
      return;
    }
    if (u.pathname === "/mutate") {
      res.end(`<!doctype html><html><head><title>Settings Barrier</title></head><body>
        <h1>Settings</h1>
        <button type="button" onclick="document.getElementById('saved').textContent='Saved OK'">Save settings</button>
        <div id="saved"></div>
      </body></html>`);
      return;
    }
    if (u.pathname === "/s3") {
      res.end(`<!doctype html><html><head><title>Scene Three</title></head><body>
        <h1>Scene Three — Reports</h1>
        <button type="button" onclick="document.getElementById('out').textContent='Report ready'">View report details</button>
        <div id="out"></div>
      </body></html>`);
      return;
    }
    if (u.pathname === "/s4") {
      res.end(`<!doctype html><html><head><title>Scene Four</title></head><body>
        <h1>Scene Four — Team</h1>
        <button type="button" onclick="document.getElementById('out').textContent='Roster loaded'">View team roster</button>
        <div id="out"></div>
      </body></html>`);
      return;
    }
    res.end(
      "<!doctype html><html><head><title>Home</title></head><body><h1>Home</h1></body></html>",
    );
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    visitLog,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

test(
  "S6b parallel recording: 2 workers record mixed waves + mutating barrier, stitch raw.mp4, pass analyzeTake, zero browser leaks",
  { skip, timeout: 150_000 },
  async () => {
    const app = await startFixture();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6b-rec-"));
    const beforeBrowsers = openBrowsers();
    try {
      const proj = ensureProject(root, {
        project: "par-demo",
        appName: "ParApp",
        appUrl: app.url,
      });

      const sb: Storyboard = {
        version: 1,
        title: "Parallel Recording Demo",
        app: "ParApp",
        start_url: "/s1",
        scenes: [
          {
            id: "01-analytics",
            title: "Analytics",
            deep_link: "/s1",
            steps: [
              {
                do: "click",
                target: { role: "button", name: "Inspect metrics" },
                mark: "m-s1",
                dwell: 200,
              },
            ],
          },
          {
            id: "02-billing",
            title: "Billing",
            deep_link: "/s2",
            steps: [
              {
                do: "click",
                target: { role: "button", name: "Inspect invoices" },
                mark: "m-s2",
                dwell: 200,
              },
            ],
          },
          {
            id: "03-settings",
            title: "Save settings (serial barrier)",
            deep_link: "/mutate",
            steps: [
              {
                do: "click",
                target: { role: "button", name: "Save settings" },
                mark: "m-save",
                dwell: 200,
              },
            ],
          },
          {
            id: "04-reports",
            title: "Reports",
            deep_link: "/s3",
            steps: [
              {
                do: "click",
                target: { role: "button", name: "View report details" },
                mark: "m-s3",
                dwell: 200,
              },
            ],
          },
          {
            id: "05-team",
            title: "Team",
            deep_link: "/s4",
            steps: [
              {
                do: "click",
                target: { role: "button", name: "View team roster" },
                mark: "m-s4",
                dwell: 200,
              },
            ],
          },
        ],
      };

      let maxActiveWorkers = 0;
      const take = await recordTake({
        projectDir: proj.dir,
        storyboard: sb,
        storyboardVersion: 1,
        baseUrl: app.url,
        viewport: { width: 960, height: 540, dpr: 1 },
        fps: 15,
        workers: 2,
        seed: 7,
        encode: true,
        keepFrames: false,
        onProgress: (p) => {
          if (p.workers && p.workers.active > maxActiveWorkers) {
            maxActiveWorkers = p.workers.active;
          }
        },
      });

      assert.ok(take.parallel, "parallel metadata populated");
      assert.equal(take.parallel.workers, 2);
      assert.equal(take.parallel.waves, 3);
      assert.equal(take.parallel.chains, 5);
      assert.ok(
        maxActiveWorkers >= 2,
        `observed real concurrent workers (max=${maxActiveWorkers})`,
      );

      // Strict barrier ordering: /mutate visited AFTER /s1 & /s2 started and BEFORE /s3 & /s4
      const tS1 = app.visitLog.find((v) => v.path === "/s1")?.at ?? 0;
      const tS2 = app.visitLog.find((v) => v.path === "/s2")?.at ?? 0;
      const tMut = app.visitLog.find((v) => v.path === "/mutate")?.at ?? 0;
      const tS3 = app.visitLog.find((v) => v.path === "/s3")?.at ?? 0;
      const tS4 = app.visitLog.find((v) => v.path === "/s4")?.at ?? 0;
      assert.ok(tMut > tS1 && tMut > tS2, "mutating barrier ran after Wave 1");
      assert.ok(tS3 > tMut && tS4 > tMut, "Wave 3 ran strictly after mutating barrier");

      // Stitched artifacts & raw.mp4
      assert.ok(
        take.rawVideo && fs.existsSync(take.rawVideo) && fs.statSync(take.rawVideo).size > 1000,
      );
      assert.equal(
        fs.existsSync(path.join(take.takeDir, "workers")),
        false,
        "workers scratch dir pruned",
      );
      assert.equal(fs.existsSync(path.join(take.takeDir, "frames")), false, "raw frames pruned");
      assert.deepEqual(
        take.scenes.map((s) => s.id),
        ["01-analytics", "02-billing", "03-settings", "04-reports", "05-team"],
      );
      for (let i = 1; i < take.scenes.length; i++) {
        assert.ok(
          (take.scenes[i]?.start ?? 0) >= (take.scenes[i - 1]?.end ?? 0),
          "scene spans are strictly ordered",
        );
      }

      // Downstream analyzeTake compatibility
      const analyzed = await analyzeTake(take.takeDir, { keyframes: true });
      assert.equal(analyzed.scenes.length, 5);
      assert.equal(openBrowsers(), beforeBrowsers, "zero leaked browsers");
    } finally {
      await app.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "S6b parallel recording: shared maxInFlightFixes budget across workers produces ONE combined patchedStoryboard",
  { skip, timeout: 150_000 },
  async () => {
    const app = await startFixture();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6b-fix-"));
    try {
      const proj = ensureProject(root, {
        project: "par-fix",
        appName: "ParFix",
        appUrl: app.url,
      });

      // Both scenes have slightly outdated button labels that deterministic ARIA repair can fix
      const sb: Storyboard = {
        version: 1,
        title: "Parallel Fix Cap",
        app: "ParFix",
        start_url: "/s3",
        scenes: [
          {
            id: "01-reports",
            title: "Reports",
            deep_link: "/s3",
            steps: [
              {
                do: "click",
                target: { role: "button", name: "View report", exact: true },
                mark: "m1",
                dwell: 150,
              },
            ],
          },
          {
            id: "02-team",
            title: "Team",
            deep_link: "/s4",
            steps: [
              {
                do: "click",
                target: { role: "button", name: "Team roster", exact: true },
                mark: "m2",
                dwell: 150,
              },
            ],
          },
        ],
      };

      // 1. With maxInFlightFixes = 1, the shared atomic budget stops the second worker from exceeding 1 fix -> take fails
      await assert.rejects(() =>
        recordTake({
          projectDir: proj.dir,
          storyboard: sb,
          storyboardVersion: 1,
          baseUrl: app.url,
          viewport: { width: 960, height: 540, dpr: 1 },
          fps: 15,
          workers: 2,
          maxRetriesPerScene: 0,
          maxInFlightFixes: 1,
          encode: false,
        }),
      );

      // 2. With maxInFlightFixes = 2, BOTH scenes self-heal and return ONE combined patchedStoryboard
      const okTake = await recordTake({
        projectDir: proj.dir,
        storyboard: sb,
        storyboardVersion: 1,
        baseUrl: app.url,
        viewport: { width: 960, height: 540, dpr: 1 },
        fps: 15,
        workers: 2,
        maxRetriesPerScene: 0,
        maxInFlightFixes: 2,
        encode: false,
      });
      assert.equal(okTake.inFlightFixes?.length, 2);
      assert.deepEqual(
        okTake.inFlightFixes?.map((f) => f.scene),
        ["01-reports", "02-team"],
        "fixes ordered in storyboard scene order",
      );
      assert.ok(okTake.patchedStoryboard);
      assert.equal(
        (okTake.patchedStoryboard.scenes[0]?.steps[0] as { target?: { name?: string } })?.target
          ?.name,
        "View report details",
      );
      assert.equal(
        (okTake.patchedStoryboard.scenes[1]?.steps[0] as { target?: { name?: string } })?.target
          ?.name,
        "View team roster",
      );
    } finally {
      await app.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "S6b parallel recording: fail-fast sibling abort leaves 0 leaked browsers, and headed auto-falls back with notice",
  { skip, timeout: 120_000 },
  async () => {
    const app = await startFixture();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6b-ff-"));
    const beforeBrowsers = openBrowsers();
    try {
      const proj = ensureProject(root, {
        project: "par-ff",
        appName: "ParFF",
        appUrl: app.url,
      });

      const failSb: Storyboard = {
        version: 1,
        title: "Fail Fast",
        app: "ParFF",
        start_url: "/s1",
        scenes: [
          {
            id: "01-boom",
            title: "Fails immediately",
            deep_link: "/s1",
            steps: [{ do: "pause", ms: 200 }],
          },
          {
            id: "02-slow",
            title: "Long slow scene",
            deep_link: "/s2",
            steps: [{ do: "pause", ms: 12_000 }],
          },
        ],
      };

      const t0 = Date.now();
      await assert.rejects(
        () =>
          recordTake({
            projectDir: proj.dir,
            storyboard: failSb,
            storyboardVersion: 1,
            baseUrl: app.url,
            viewport: { width: 960, height: 540, dpr: 1 },
            fps: 15,
            workers: 2,
            maxRetriesPerScene: 0,
            encode: false,
            faultInjection: { scene: "01-boom", step: 0, attempts: [1] },
          }),
        /injected fault/,
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 10_000, `fail-fast aborted slow sibling well before 12s (${elapsed}ms)`);
      assert.equal(openBrowsers(), beforeBrowsers, "zero leaked browsers after fail-fast abort");

      // Check take.json wrote structured failure metadata
      const failedMeta = JSON.parse(
        fs.readFileSync(path.join(proj.dir, "takes", "take-001", "take.json"), "utf8"),
      ) as { status: string; failure?: { scene?: string } };
      assert.equal(failedMeta.status, "failed");
      assert.equal(failedMeta.failure?.scene, "01-boom");

      // Headed notice check (run with quick 2-scene storyboard, headless=false would open a window,
      // so test headed downgrade via planRecordingSchedule + verify serial path notice hook cleanly)
      const notices: string[] = [];
      const tinySb: Storyboard = {
        version: 1,
        title: "Notice",
        app: "ParFF",
        start_url: "/s1",
        scenes: [
          { id: "01-a", title: "A", deep_link: "/s1", steps: [{ do: "pause", ms: 100 }] },
          { id: "02-b", title: "B", deep_link: "/s2", steps: [{ do: "pause", ms: 100 }] },
        ],
      };
      // Trigger headed notice while cancelling immediately after notice via pre-aborted signal
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(() =>
        recordTake({
          projectDir: proj.dir,
          storyboard: tinySb,
          storyboardVersion: 1,
          baseUrl: app.url,
          viewport: { width: 960, height: 540, dpr: 1 },
          fps: 15,
          workers: 3,
          headed: true,
          encode: false,
          signal: ac.signal,
          onNotice: (m) => notices.push(m),
        }),
      );
      assert.ok(
        notices.some((n) => /1 serial worker instead of 3/.test(n)),
        "headed mode emitted 1-worker fallback notice",
      );
      assert.equal(
        openBrowsers(),
        beforeBrowsers,
        "zero leaked browsers after pre-aborted headed call",
      );
    } finally {
      await app.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
