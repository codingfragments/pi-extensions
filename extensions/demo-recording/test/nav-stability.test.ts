/**
 * Item 30 (R3-23) — Adaptive stability check after navigation / state-changing steps:
 *   - Config `recording.settleMaxMs` (default 2500, 0..15000) & docs
 *   - Storyboard `settle: false | <duration>` escape hatch on scene & step
 *   - `waitForStability()` adaptive fast-exit, visible busy-spinner waiting, hidden busy ignoring,
 *     hard cap on endless spinners, and mid-probe full-page navigation survival
 *   - End-to-end `recordTake()` emitting `settled` events in `events.jsonl`
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CONFIG_DOCS } from "../src/config-edit.ts";
import { resolveConfig } from "../src/config.ts";
import { recordTake } from "../src/recorder/runner.ts";
import {
  DEFAULT_SETTLE_MAX_MS,
  MAX_SETTLE_MS,
  resolveSettleMs,
  waitForStability,
} from "../src/recorder/settle.ts";
import { parseStoryboard } from "../src/storyboard/parse.ts";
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

test("Item 30 config & storyboard settle parsing and precedence", () => {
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

  // Invalid `settle: true` or > 15s rejected cleanly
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

async function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const u = req.url ?? "/";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (u === "/quiet") {
      res.end(
        `<!doctype html><html><body><h1>Quiet Page</h1><div class="spinner" style="display:none">Hidden</div><button id="noop">Noop</button></body></html>`,
      );
      return;
    }
    if (u === "/hydrate") {
      res.end(`<!doctype html><html><body>
        <h1>Dashboard</h1>
        <div id="busy" aria-busy="true" role="progressbar" style="width:120px;height:24px;background:#333;color:#fff;padding:4px">Loading data…</div>
        <div id="content"></div>
        <script>
          setTimeout(() => {
            document.getElementById("busy").remove();
            document.getElementById("content").innerHTML = '<button id="ready-btn">Ready Action</button><p id="kpi">99.98% uptime</p>';
          }, 420);
        </script>
      </body></html>`);
      return;
    }
    if (u === "/endless") {
      res.end(`<!doctype html><html><body>
        <h1>Endless Spinner</h1>
        <div class="spinner" aria-busy="true" style="width:80px;height:24px;background:#c33">Spinning forever</div>
      </body></html>`);
      return;
    }
    res.end(`<!doctype html><html><body>
      <h1>Home</h1>
      <a href="/hydrate">Open Hydrating Dashboard</a>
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
  "Item 30 (Playwright): adaptive fast-exit, visible busy wait, hidden busy ignore, cap & recordTake settled events",
  { skip: !browserType && "needs Playwright Chromium", timeout: 90_000 },
  async () => {
    if (!browserType) return;
    const srv = await startFixtureServer();
    const browser = await browserType.launch({ headless: true });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-settle-"));
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 600 } });

      // 1. Quiet page with a hidden `.spinner` exits fast with reason "unchanged" (does not stall on display:none!)
      await page.goto(`${srv.url}/quiet`, { waitUntil: "load" });
      const quiet = await waitForStability(page, {
        maxMs: 2500,
        urlBefore: page.url(),
        forceCheck: false,
      });
      assert.equal(quiet.reason, "unchanged");
      assert.equal(quiet.busySeen, false);
      assert.ok(quiet.waitedMs < 600, `unchanged page exits quickly (got ${quiet.waitedMs}ms)`);

      // 2. Hydrating page with visible [aria-busy="true"] waits until spinner clears + DOM settles, then hydrated button is ready!
      const beforeUrl = page.url();
      await page.goto(`${srv.url}/hydrate`, { waitUntil: "load" });
      const hydrated = await waitForStability(page, {
        maxMs: 3000,
        urlBefore: beforeUrl,
        forceCheck: true,
      });
      assert.equal(hydrated.reason, "quiet");
      assert.equal(hydrated.busySeen, true);
      assert.equal(hydrated.urlChanged, true);
      assert.ok(hydrated.mutations > 0);
      assert.equal(await page.locator("#ready-btn").isVisible(), true);

      // 3. Endless spinner hits tight cap cleanly without hanging
      await page.goto(`${srv.url}/endless`, { waitUntil: "load" });
      const capped = await waitForStability(page, {
        maxMs: 450,
        forceCheck: true,
      });
      assert.equal(capped.reason, "cap");
      assert.equal(capped.busySeen, true);
      assert.ok(capped.waitedMs >= 400 && capped.waitedMs < 1200);

      // 4. `maxMs: 0` (settle: false) returns immediately
      const skipped = await waitForStability(page, { maxMs: 0 });
      assert.equal(skipped.reason, "skipped");
      assert.equal(skipped.waitedMs, 0);
      await page.close();

      // 5. End-to-end recordTake logs `settled` events and waits for hydrated button after clicking link!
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
          '    title: "Navigate and hydrate"',
          "    steps:",
          "      - do: click",
          '        target: { role: link, name: "Open Hydrating Dashboard" }',
          "      - do: click",
          '        target: { role: button, name: "Ready Action" }',
          "        settle: false",
        ].join("\n"),
      );
      const take = await recordTake({
        projectDir: proj.dir,
        storyboard: sb,
        storyboardVersion: 1,
        baseUrl: srv.url,
        viewport: { width: 800, height: 500, dpr: 1 },
        fps: 5,
        settleMaxMs: 2500,
      });
      const settledEvents = take.events.filter((e) => e.type === "settled");
      assert.equal(
        settledEvents.length,
        1,
        "only step 0 settled; step 1 skipped via settle: false escape hatch",
      );
      assert.equal(settledEvents[0]?.data?.reason, "quiet");
      assert.equal(settledEvents[0]?.data?.busySeen, true);
      assert.equal(settledEvents[0]?.data?.urlChanged, true);
    } finally {
      await browser.close().catch(() => {});
      await srv.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
