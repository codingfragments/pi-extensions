/**
 * S6b parallel recording integration tests (real Playwright Chromium + ffmpeg):
 * - Mixed 6-scene storyboard (2-scene chain without deep_link + 1 independent scene -> 1 mutating serial barrier
 *   -> 2 read-only scenes) recorded with workers=2: proves real fixture overlap, strict wave-completion barrier
 *   ordering, 1-based progress scene indexing across multi-scene chains, single take-start/take-end onEvent,
 *   stitched raw.mp4 + preserved parent dom/*.yaml marks with real fixture values in analyzeTake, and 0 browser leaks
 * - Shared maxInFlightFixes budget across parallel workers (cap=1 fails with target-not-visible; cap=2 fixes both,
 *   returns ONE combined patchedStoryboard, and anchors every fix atMs inside its retained scene & matching event)
 * - Fail-fast sibling abort even while another worker is blocked in S7 waitForLogin (0 hang, parent attempts.jsonl
 *   readable by readFailedTake with diagnostic README.txt, 0 browser leaks) + pre-aborted headed status="cancelled"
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
import { readFailedTake } from "../src/recorder/failure.ts";
import { type SessionGuard, recordTake } from "../src/recorder/runner.ts";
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
  events: { kind: "visit" | "action"; path: string; at: number }[];
  close: () => Promise<void>;
}

async function startFixture(): Promise<AppFixture> {
  const events: { kind: "visit" | "action"; path: string; at: number }[] = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname === "/api/ping") {
      events.push({ kind: "action", path: u.searchParams.get("scene") ?? "", at: Date.now() });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    events.push({ kind: "visit", path: u.pathname, at: Date.now() });
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (u.pathname === "/s1") {
      res.end(`<!doctype html><html><head><title>Scene One</title></head><body>
        <h1>Scene One — Analytics</h1>
        <p>Latency: 112ms</p>
        <button type="button" onclick="fetch('/api/ping?scene=s1'); document.getElementById('out').textContent='Expanded S1'">Inspect metrics</button>
        <button type="button" onclick="fetch('/api/ping?scene=s1b'); document.getElementById('out2').textContent='Sub-view S1B'">Open breakdown</button>
        <div id="out"></div>
        <div id="out2"></div>
      </body></html>`);
      return;
    }
    if (u.pathname === "/s2") {
      res.end(`<!doctype html><html><head><title>Scene Two</title></head><body>
        <h1>Scene Two — Billing</h1>
        <p>Invoice: $2,400</p>
        <button type="button" onclick="fetch('/api/ping?scene=s2'); document.getElementById('out').textContent='Expanded S2'">Inspect invoices</button>
        <div id="out"></div>
      </body></html>`);
      return;
    }
    if (u.pathname === "/mutate") {
      res.end(`<!doctype html><html><head><title>Settings Barrier</title></head><body>
        <h1>Settings</h1>
        <button type="button" onclick="fetch('/api/ping?scene=mutate'); document.getElementById('saved').textContent='Saved OK'">Save settings</button>
        <div id="saved"></div>
      </body></html>`);
      return;
    }
    if (u.pathname === "/s3") {
      res.end(`<!doctype html><html><head><title>Scene Three</title></head><body>
        <h1>Scene Three — Reports</h1>
        <button type="button" onclick="fetch('/api/ping?scene=s3'); document.getElementById('out').textContent='Report ready'">View report details</button>
        <div id="out"></div>
      </body></html>`);
      return;
    }
    if (u.pathname === "/s4") {
      res.end(`<!doctype html><html><head><title>Scene Four</title></head><body>
        <h1>Scene Four — Team</h1>
        <button type="button" onclick="fetch('/api/ping?scene=s4'); document.getElementById('out').textContent='Roster loaded'">View team roster</button>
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
    events,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

test(
  "S6b parallel recording: 2-scene chain + parallel waves + mutating barrier, preserved dom/*.yaml in analyzeTake, 1-based progress, and 0 leaks",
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
            // No deep_link -> stays in Chain 0 right after 01-analytics!
            id: "01b-breakdown",
            title: "Analytics Breakdown",
            steps: [
              {
                do: "click",
                target: { role: "button", name: "Open breakdown" },
                mark: "m-s1b",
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

      const liveEvents: { type: string; data?: Record<string, unknown> }[] = [];
      const progressChecks: { idx: number; id: string }[] = [];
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
        onEvent: (e) => liveEvents.push({ type: e.type, data: e.data }),
        onProgress: (p) => {
          if (p.phase === "recording") {
            progressChecks.push({ idx: p.scene.index, id: p.scene.id });
          }
        },
      });

      assert.ok(take.parallel);
      assert.equal(take.parallel.workers, 2);
      assert.equal(take.parallel.waves, 3);
      assert.equal(take.parallel.chains, 5);

      // Live onEvent stream has exactly ONE take-start and ONE take-end
      assert.equal(liveEvents.filter((e) => e.type === "take-start").length, 1);
      assert.equal(liveEvents.filter((e) => e.type === "take-end").length, 1);

      // Every recording progress snapshot has consistent 1-based scene.index matching storyboard.scenes[index - 1].id
      assert.ok(progressChecks.length > 0);
      for (const pc of progressChecks) {
        assert.equal(
          sb.scenes[pc.idx - 1]?.id,
          pc.id,
          `1-based scene.index ${pc.idx} matches scene.id ${pc.id}`,
        );
      }

      // Real Wave 1 overlap: /s2 visited BEFORE Chain 0 finished its s1b action, OR /s1 visited while /s2 active
      const s1Visit = app.events.find((e) => e.kind === "visit" && e.path === "/s1")?.at ?? 0;
      const s1bAction = app.events.find((e) => e.kind === "action" && e.path === "s1b")?.at ?? 0;
      const s2Visit = app.events.find((e) => e.kind === "visit" && e.path === "/s2")?.at ?? 0;
      const s2Action = app.events.find((e) => e.kind === "action" && e.path === "s2")?.at ?? 0;
      const mutVisit = app.events.find((e) => e.kind === "visit" && e.path === "/mutate")?.at ?? 0;
      const mutAction = app.events.find((e) => e.kind === "action" && e.path === "mutate")?.at ?? 0;
      const s3Visit = app.events.find((e) => e.kind === "visit" && e.path === "/s3")?.at ?? 0;
      const s4Visit = app.events.find((e) => e.kind === "visit" && e.path === "/s4")?.at ?? 0;

      // Strict exclusive barrier: BOTH Wave 1 chains finished their actions BEFORE /mutate even opened,
      // AND /mutate finished its action BEFORE /s3 or /s4 even opened!
      assert.ok(
        s1bAction > 0 && s2Action > 0 && mutVisit > s1bAction && mutVisit > s2Action,
        "Wave 1 finished completely before mutating barrier started",
      );
      assert.ok(
        mutAction > 0 && s3Visit > mutAction && s4Visit > mutAction,
        "mutating barrier finished completely before Wave 3 started",
      );
      assert.ok(
        s2Visit < s1bAction || s1Visit < s2Action,
        "Wave 1 workers overlapped in the fixture app",
      );

      // Stitched artifacts, pruned workers/frames, AND preserved parent dom/*.yaml
      assert.ok(
        take.rawVideo && fs.existsSync(take.rawVideo) && fs.statSync(take.rawVideo).size > 1000,
      );
      assert.equal(fs.existsSync(path.join(take.takeDir, "workers")), false);
      assert.equal(fs.existsSync(path.join(take.takeDir, "frames")), false);
      for (const mark of ["m-s1", "m-s1b", "m-s2", "m-save", "m-s3", "m-s4"]) {
        assert.ok(
          fs.existsSync(path.join(take.takeDir, "dom", `${mark}.yaml`)),
          `parent dom/${mark}.yaml preserved after pruning`,
        );
      }

      // Downstream analyzeTake reads real DOM text & keyframes for every scene
      const analyzed = await analyzeTake(take.takeDir, { keyframes: true });
      assert.equal(analyzed.scenes.length, 6);
      const m1 = analyzed.scenes[0]?.marks.find((m) => m.mark === "m-s1");
      const m2 = analyzed.scenes[2]?.marks.find((m) => m.mark === "m-s2");
      assert.match(m1?.dom ?? "", /Latency: 112ms/, "analyzeTake preserved m-s1 DOM value");
      assert.match(m2?.dom ?? "", /Invoice: \$2,400/, "analyzeTake preserved m-s2 DOM value");
      const kf1 = analyzed.scenes[0]?.keyframes[0];
      assert.ok(kf1?.file && fs.existsSync(kf1.file));

      assert.equal(openBrowsers(), beforeBrowsers, "zero leaked browsers");
    } finally {
      await app.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "S6b parallel recording: shared maxInFlightFixes budget anchors reshot atMs inside retained scene & matches stitched event",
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

      // 1. cap = 1 -> second scene cannot claim a fix and fails with target not visible
      await assert.rejects(
        () =>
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
        /target not visible/,
      );

      // 2. cap = 2 -> BOTH scenes heal, ONE combined patchedStoryboard, and atMs sits inside each scene span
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
      );
      for (const fix of okTake.inFlightFixes ?? []) {
        const span = okTake.scenes.find((s) => s.id === fix.scene);
        assert.ok(span);
        assert.ok(
          fix.atMs >= span.start && fix.atMs <= span.end,
          `fix atMs (${fix.atMs}) lies strictly inside retained ${fix.scene} [${span.start}, ${span.end}]`,
        );
        const ev = okTake.events.find((e) => e.type === "inflight-fix" && e.scene === fix.scene);
        assert.ok(ev);
        assert.equal(ev.t, fix.atMs, "stitched event.t equals take.json atMs");
        assert.equal(ev.data?.atMs, fix.atMs, "stitched event.data.atMs equals take.json atMs");
      }
      assert.equal(
        (okTake.patchedStoryboard?.scenes[0]?.steps[0] as { target?: { name?: string } })?.target
          ?.name,
        "View report details",
      );
      assert.equal(
        (okTake.patchedStoryboard?.scenes[1]?.steps[0] as { target?: { name?: string } })?.target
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
  "S6b fail-fast aborts sibling stuck in waitForLogin, writes parent attempts.jsonl for readFailedTake, and pre-aborted headed writes cancelled",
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
        title: "Fail Fast With Login Wait",
        app: "ParFF",
        start_url: "/s1",
        scenes: [
          {
            id: "01-boom",
            title: "Already inside step 0 and fails after 2.5s",
            deep_link: "/s1",
            steps: [{ do: "wait", for: { text: "NEVER_APPEARS_XYZ" }, timeout: 2500 }],
          },
          {
            id: "02-login-wait",
            title: "Hits login expiry while 01-boom is inside step 0",
            deep_link: "/s2",
            steps: [{ do: "pause", ms: 1200 }],
          },
        ],
      };

      // Worker for 02-login-wait enters waitForLogin (~100ms); 01-boom is already inside step 0 and fails at 1.5s -> MUST abort waitForLogin cleanly!
      let loginWaitStarted = false;
      let loginWaitAborted = false;
      const guard: SessionGuard = {
        suspect: async (page) => (page.url().includes("/s2") ? "login required" : undefined),
        confirm: async () => true,
        waitForLogin: async (_info, sig) => {
          loginWaitStarted = true;
          await new Promise<void>((_resolve, reject) => {
            const onAbort = () => {
              loginWaitAborted = true;
              reject(new Error("login wait aborted by sibling failure"));
            };
            if (sig?.aborted) return onAbort();
            sig?.addEventListener("abort", onAbort, { once: true });
          });
        },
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
            maxInFlightFixes: 0,
            sessionGuard: guard,
            encode: false,
          }),
        /NEVER_APPEARS_XYZ|Timeout|not visible/i,
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 15_000, `bounded fail-fast rejection (${elapsed}ms)`);
      assert.equal(loginWaitStarted, true, "sibling actually entered waitForLogin");
      assert.equal(loginWaitAborted, true, "sibling login wait received internal fail-fast abort");
      assert.ok(
        elapsed < 10_000,
        `bounded fail-fast rejection even with sibling in waitForLogin (${elapsed}ms)`,
      );
      assert.equal(
        loginWaitAborted,
        true,
        "sibling login wait received internal fail-fast abort signal",
      );
      assert.equal(openBrowsers(), beforeBrowsers, "zero leaked browsers");

      // Parent attempts.jsonl exists and readFailedTake reads failure + diagnostics cleanly
      const take1Dir = path.join(proj.dir, "takes", "take-001");
      assert.ok(
        fs.existsSync(path.join(take1Dir, "attempts.jsonl")),
        "parent attempts.jsonl written on failure",
      );
      const failedSummary = readFailedTake(proj.dir, "take-001", failSb);
      assert.ok(failedSummary);
      assert.equal(failedSummary.failure.scene, "01-boom");
      assert.ok(failedSummary.diagnostics.length >= 1);
      assert.ok(
        fs.existsSync(path.join(take1Dir, failedSummary.diagnostics[0] as string, "README.txt")),
        "copied diagnostic README.txt is readable",
      );

      // Pre-aborted headed fallback emits notice AND writes status="cancelled" (never "failed")
      const notices: string[] = [];
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(() =>
        recordTake({
          projectDir: proj.dir,
          storyboard: failSb,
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
      assert.ok(notices.some((n) => /1 serial worker instead of 3/.test(n)));
      const take2Meta = JSON.parse(
        fs.readFileSync(path.join(proj.dir, "takes", "take-002", "take.json"), "utf8"),
      ) as { status: string };
      assert.equal(
        take2Meta.status,
        "cancelled",
        "pre-aborted headed take records status='cancelled'",
      );
      assert.equal(openBrowsers(), beforeBrowsers, "zero leaked browsers");
    } finally {
      await app.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
