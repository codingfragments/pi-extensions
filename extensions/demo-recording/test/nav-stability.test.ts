/**
 * Item 30 (R3-23) — Adaptive stability check after navigation / state-changing steps:
 *   - Config `recording.settleMaxMs` (default 2500, 0..15000) & docs
 *   - Storyboard `settle: false | <duration>` escape hatch on scene & step
 *   - Centralized `effectiveStepSettleMs` & `stepDeadlineMs` integration
 *   - Deterministic fake-page tests: zero abort-listener leaks, prompt abort during
 *     context-destroyed load recovery, and strict host-side hard cap
 *   - Real Playwright Chromium tests: quiet fast-exit, hidden/zero-opacity-ancestor/offscreen
 *     busy ignoring, visible busy wait, slow-header full-page navigation, text-only
 *     characterData streaming, SPA pushState quiet-window reset, hard cap on endless spinner,
 *     and end-to-end `recordTake()` persisting `settled` events in `events.jsonl`
 */

import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Page } from "playwright";
import { CONFIG_DOCS } from "../src/config-edit.ts";
import { resolveConfig } from "../src/config.ts";
import { readEvents } from "../src/recorder/events.ts";
import { recordTake, stepDeadlineMs } from "../src/recorder/runner.ts";
import {
  DEFAULT_SETTLE_MAX_MS,
  MAX_SETTLE_MS,
  effectiveStepSettleMs,
  resolveSettleMs,
  waitForStability,
} from "../src/recorder/settle.ts";
import { parseStoryboard } from "../src/storyboard/parse.ts";
import type { Step } from "../src/storyboard/types.ts";
import { ensureProject } from "../src/workdir/layout.ts";

async function chromium() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const browserType = await chromium();

test("Item 30 config, storyboard parsing, precedence & stepDeadlineMs accounting", () => {
  const def = resolveConfig({ env: {}, home: "/h", readFile: () => undefined });
  assert.equal(def.recording.settleMaxMs, DEFAULT_SETTLE_MAX_MS);
  assert.ok(CONFIG_DOCS["recording.settleMaxMs"]);

  const off = resolveConfig({
    env: { DEMO_REC_CONFIG: "/c.json" },
    home: "/h",
    readFile: () => JSON.stringify({ recording: { settleMaxMs: 0 } }),
  });
  assert.equal(off.recording.settleMaxMs, 0);

  assert.throws(
    () =>
      resolveConfig({
        env: { DEMO_REC_CONFIG: "/c.json" },
        home: "/h",
        readFile: () => JSON.stringify({ recording: { settleMaxMs: 99_999 } }),
      }),
    /recording\.settleMaxMs/,
  );

  // Precedence: step > scene > config
  assert.equal(resolveSettleMs(false, 4000, 2500), 0);
  assert.equal(resolveSettleMs(800, false, 2500), 800);
  assert.equal(resolveSettleMs(undefined, false, 2500), 0);
  assert.equal(resolveSettleMs(undefined, 3500, 2500), 3500);
  assert.equal(resolveSettleMs(undefined, undefined, 2500), 2500);
  assert.equal(resolveSettleMs(undefined, undefined, 0), 0);
  assert.equal(resolveSettleMs(50_000, undefined, 2500), MAX_SETTLE_MS);

  // Eligibility + stepDeadlineMs accounting (including inherited scene settle & long waits!)
  const pressStep: Step = { do: "press", key: "Enter" };
  const pauseStep: Step = { do: "pause", ms: 200 };
  const explicitPause: Step = { do: "pause", ms: 200, settle: 4000 };
  const longWait: Step = { do: "wait", for: { text: "Done" }, timeout: 120_000, settle: 15_000 };

  assert.equal(effectiveStepSettleMs(pressStep, 15_000, 2500), 15_000);
  assert.equal(effectiveStepSettleMs(pauseStep, 15_000, 2500), 0, "ineligible non-nav step is 0");
  assert.equal(
    effectiveStepSettleMs(explicitPause, false, 2500),
    4000,
    "explicit step settle wins",
  );
  assert.equal(
    stepDeadlineMs(pressStep, 5000, 0, effectiveStepSettleMs(pressStep, 15_000, 2500)),
    20_000,
    "minMs branch includes inherited scene settle budget",
  );
  assert.equal(
    stepDeadlineMs(longWait, 60_000, 30_000, effectiveStepSettleMs(longWait, undefined, 2500)),
    150_000,
    "explicit wait timeout branch includes step settle budget",
  );
  assert.equal(stepDeadlineMs(pressStep, 0, 0, 15_000), 0, "disabled watchdog stays 0");

  // Storyboard YAML parsing for scene & step `settle:`
  const sb = parseStoryboard(
    [
      "version: 1",
      'start_url: "/"',
      "scenes:",
      "  - id: 01-hydrate",
      '    title: "Hydrate"',
      "    settle: 3s",
      "    steps:",
      "      - do: goto",
      '        url: "/slow"',
      "      - do: click",
      "        target: { role: button, name: Refresh }",
      "        settle: false",
      "      - do: pause",
      "        ms: 100ms",
      "        settle: 400ms",
    ].join("\n"),
  );
  assert.equal(sb.scenes[0]?.settle, 3000);
  assert.equal(sb.scenes[0]?.steps[1]?.settle, false);
  assert.equal(sb.scenes[0]?.steps[2]?.settle, 400);

  assert.throws(
    () =>
      parseStoryboard(
        `version: 1\nstart_url: "/"\nscenes:\n  - id: 01-bad\n    title: "Bad"\n    settle: true\n    steps:\n      - do: pause\n        ms: 100ms\n`,
      ),
    /settle/,
  );
  assert.throws(
    () =>
      parseStoryboard(
        `version: 1\nstart_url: "/"\nscenes:\n  - id: 01-bad\n    title: "Bad"\n    steps:\n      - do: goto\n        url: "/"\n        settle: 30s\n`,
      ),
    /settle/,
  );
});

test("Item 30 deterministic fake-page: zero abort-listener leaks, prompt abort during context-destroyed recovery & strict host cap", async () => {
  // 1. Zero abort listener accumulation across repeated successful probes on one shared AbortController
  const sharedAc = new AbortController();
  const fastFakePage = {
    url: () => "http://127.0.0.1/ok",
    evaluate: async () => ({
      reason: "unchanged",
      mutations: 0,
      busySeen: false,
      hrefChanged: false,
    }),
    waitForLoadState: async () => {},
  } as unknown as Page;

  for (let i = 0; i < 12; i++) {
    const r = await waitForStability(fastFakePage, {
      maxMs: 2500,
      signal: sharedAc.signal,
    });
    assert.equal(r.reason, "unchanged");
  }
  assert.equal(
    getEventListeners(sharedAc.signal, "abort").length,
    0,
    "abort listener removed unconditionally after every completed probe",
  );

  // 2. Abort during context-destroyed waitForLoadState recovery returns promptly with "aborted"
  const navAc = new AbortController();
  const stuckNavPage = {
    url: () => "http://127.0.0.1/nav",
    evaluate: async () => {
      throw new Error("Execution context was destroyed, most likely because of a navigation");
    },
    waitForLoadState: () => new Promise(() => {}), // hangs forever unless raced against signal!
  } as unknown as Page;
  setTimeout(() => navAc.abort(), 60);
  const t0 = Date.now();
  const navRes = await waitForStability(stuckNavPage, {
    maxMs: 10_000,
    signal: navAc.signal,
  });
  const navElapsed = Date.now() - t0;
  assert.equal(navRes.reason, "aborted");
  assert.equal(navRes.urlChanged, true);
  assert.ok(navElapsed < 500, `aborted promptly during load recovery (${navElapsed}ms)`);
  assert.equal(getEventListeners(navAc.signal, "abort").length, 0);

  // 3. Strict host-side hard cap on a never-resolving evaluate() (no +250ms overshoot!)
  const hungPage = {
    url: () => "http://127.0.0.1/hung",
    evaluate: () => new Promise(() => {}),
    waitForLoadState: async () => {},
  } as unknown as Page;
  const t1 = Date.now();
  const capRes = await waitForStability(hungPage, { maxMs: 120 });
  const capElapsed = Date.now() - t1;
  assert.equal(capRes.reason, "cap");
  assert.ok(
    capElapsed >= 100 && capElapsed < 260,
    `strict host cap enforced near 120ms (got ${capElapsed}ms)`,
  );
});

async function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const u = req.url ?? "/";
    if (u === "/slow-hydrate") {
      // Delay response headers by 450 ms, then hydrate with a visible spinner for 300 ms!
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <h1>Slow Destination</h1>
          <div id="busy" aria-busy="true" role="progressbar" style="width:120px;height:24px;background:#333;color:#fff">Loading…</div>
          <div id="content"></div>
          <script>
            setTimeout(() => {
              document.getElementById("busy").remove();
              document.getElementById("content").innerHTML = '<button id="ready-btn">Ready Action</button>';
            }, 300);
          </script>
        </body></html>`);
      }, 450);
      return;
    }

    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (u === "/quiet") {
      res.end(`<!doctype html><html><body>
        <h1>Quiet Page</h1>
        <div class="spinner" style="display:none">Hidden Display</div>
        <div style="opacity:0"><div class="spinner" style="width:80px;height:24px">Hidden Ancestor Opacity</div></div>
        <div class="spinner" style="position:fixed;top:-9999px;left:0;width:80px;height:24px">Offscreen</div>
        <button id="noop">Noop</button>
      </body></html>`);
      return;
    }
    if (u === "/text-stream") {
      res.end(`<!doctype html><html><body>
        <p id="stream">step 0</p>
        <script>
          const node = document.getElementById("stream").firstChild;
          let n = 0;
          const id = setInterval(() => {
            n += 1;
            node.data = "step " + n;
            if (n >= 7) clearInterval(id);
          }, 55);
        </script>
      </body></html>`);
      return;
    }
    if (u === "/spa") {
      res.end(`<!doctype html><html><body>
        <h1>SPA</h1>
        <div id="view">initial</div>
        <script>
          setTimeout(() => {
            history.pushState({}, "", "/spa/details");
            setTimeout(() => {
              document.getElementById("view").textContent = "hydrated-after-pushState";
            }, 180);
          }, 120);
        </script>
      </body></html>`);
      return;
    }
    if (u === "/endless") {
      res.end(`<!doctype html><html><body>
        <h1>Endless Spinner</h1>
        <div class="spinner" aria-busy="true" style="width:80px;height:24px;background:#c33">Spinning</div>
      </body></html>`);
      return;
    }
    res.end(`<!doctype html><html><body>
      <h1>Home</h1>
      <a href="/slow-hydrate">Open Slow Hydrating Dashboard</a>
      <button id="async-nav" onclick="setTimeout(() => { location.href = '/slow-hydrate'; }, 60)">Async Redirect</button>
      <button id="quiet-btn">Quiet Click</button>
    </body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test(
  "Item 30 (Playwright): invisible/offscreen busy ignore, text-only stream, SPA pushState reset, slow-header nav & persisted events.jsonl",
  { skip: !browserType && "needs Playwright Chromium", timeout: 90_000 },
  async () => {
    if (!browserType) return;
    const srv = await startFixtureServer();
    const browser = await browserType.launch({ headless: true });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-settle-"));
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 600 } });

      // 1. Quiet page with display:none, opacity:0 ancestor, and offscreen spinners exits fast as "unchanged"
      await page.goto(`${srv.url}/quiet`, { waitUntil: "load" });
      const quiet = await waitForStability(page, {
        maxMs: 2500,
        urlBefore: page.url(),
        forceCheck: false,
      });
      assert.equal(quiet.reason, "unchanged");
      assert.equal(quiet.busySeen, false);
      assert.ok(quiet.waitedMs < 600, `unchanged page exits quickly (${quiet.waitedMs}ms)`);

      // 2. Text-only characterData mutations (node.data updates) keep extending quiet window until streaming stops!
      await page.goto(`${srv.url}/text-stream`, { waitUntil: "load" });
      const streamed = await waitForStability(page, { maxMs: 2500, forceCheck: false });
      assert.equal(streamed.reason, "quiet");
      assert.ok(
        streamed.mutations >= 5,
        `observed characterData mutations (${streamed.mutations})`,
      );
      assert.equal(await page.locator("#stream").textContent(), "step 7");

      // 3. SPA history.pushState() mid-probe restarts the quiet window and catches post-pushState render!
      await page.goto(`${srv.url}/spa`, { waitUntil: "load" });
      const spa = await waitForStability(page, { maxMs: 2500, forceCheck: false });
      assert.equal(spa.reason, "quiet");
      assert.equal(spa.urlChanged, true);
      assert.equal(await page.locator("#view").textContent(), "hydrated-after-pushState");

      // 4. Endless visible spinner hits tight cap cleanly
      await page.goto(`${srv.url}/endless`, { waitUntil: "load" });
      const capped = await waitForStability(page, { maxMs: 350, forceCheck: true });
      assert.equal(capped.reason, "cap");
      assert.equal(capped.busySeen, true);
      assert.ok(capped.waitedMs >= 300 && capped.waitedMs < 650);
      await page.close();

      // 5. End-to-end recordTake: goto + slow-header full-page link click + explicit pause settle + settle:false escape hatch
      const proj = ensureProject(root, {
        project: "settle-e2e",
        appName: "SettleApp",
        appUrl: srv.url,
      });
      const sb = parseStoryboard(
        [
          "version: 1",
          'start_url: "/"',
          "scenes:",
          "  - id: 01-nav",
          '    title: "Slow full-page nav and hydrate"',
          "    steps:",
          "      - do: goto",
          '        url: "/"',
          "      - do: click",
          '        target: { role: button, name: "Async Redirect" }',
          "      - do: click",
          '        target: { role: button, name: "Ready Action" }',
          "        settle: false",
          "      - do: pause",
          "        ms: 80ms",
          "        settle: 400ms",
        ].join("\n"),
      );
      const take = await recordTake({
        projectDir: proj.dir,
        storyboard: sb,
        storyboardVersion: 1,
        baseUrl: srv.url,
        viewport: { width: 800, height: 500, dpr: 1 },
        fps: 5,
        settleMaxMs: 3000,
      });
      // Read persisted events.jsonl from disk (not just in-memory take.events)
      const persisted = readEvents(path.join(take.takeDir, "events.jsonl"));
      const settledEvents = persisted.filter((e) => e.type === "settled");
      assert.equal(
        settledEvents.length,
        3,
        "goto (step 0) + slow link click (step 1) + explicit pause settle (step 3); step 2 skipped via settle:false",
      );
      const clickSettle = settledEvents.find((e) => e.step === 1);
      assert.equal(
        clickSettle?.data?.reason,
        "quiet",
        "waited for slow-header destination hydration",
      );
      assert.equal(clickSettle?.data?.busySeen, true, "saw destination busy spinner");
      assert.equal(clickSettle?.data?.urlChanged, true, "tracked slow full-page nav");
      assert.equal(
        settledEvents.some((e) => e.step === 2),
        false,
        "step 2 skipped settle:false",
      );
      assert.equal(
        settledEvents.some((e) => e.step === 3),
        true,
        "step 3 honored explicit pause settle",
      );
    } finally {
      await browser.close().catch(() => {});
      await srv.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
