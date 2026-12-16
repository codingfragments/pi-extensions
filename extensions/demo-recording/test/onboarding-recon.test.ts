/**
 * Item 38 PR 1 — Onboarding Recon & Config tests:
 *   - Config validation for `onboarding.*` and `autopilot.*` + `CONFIG_DOCS`
 *   - Local source inspection (brief TODOs, files, URLs, findings)
 *   - Access failure / login-required clean pause (`nextAction: "login-or-sources-only"`)
 *   - Sources-only mode (`sourcesOnly: true`)
 *   - Hard wall-time deadline enforcement (`timedOut` + `cappedByDeadline`)
 *   - Real Playwright Chromium same-origin nav crawl persisting `onboarding/recon.json`
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CONFIG_DOCS } from "../src/config-edit.ts";
import { resolveConfig } from "../src/config.ts";
import { formatReconSummary, readRecon, runOnboardingRecon } from "../src/onboarding/recon.ts";
import { recordFinding } from "../src/workdir/findings.ts";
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

test("Item 38 config: onboarding.* and autopilot.* defaults, validation & CONFIG_DOCS", () => {
  const def = resolveConfig({ env: {}, home: "/h", readFile: () => undefined });
  assert.deepEqual(def.onboarding, { reconMaxMin: 5, webSearch: true });
  assert.deepEqual(def.autopilot, {
    defaultWallMin: 30,
    maxAutoHeals: 3,
    maxQaFixPasses: 2,
    maxTtsChars: 25_000,
  });

  for (const key of [
    "onboarding.reconMaxMin",
    "onboarding.webSearch",
    "autopilot.defaultWallMin",
    "autopilot.maxAutoHeals",
    "autopilot.maxQaFixPasses",
    "autopilot.maxTtsChars",
  ]) {
    assert.ok(CONFIG_DOCS[key], `CONFIG_DOCS documents ${key}`);
  }

  const custom = resolveConfig({
    env: { DEMO_REC_CONFIG: "/c.json" },
    home: "/h",
    readFile: () =>
      JSON.stringify({
        onboarding: { reconMaxMin: 3, webSearch: false },
        autopilot: { defaultWallMin: 45, maxAutoHeals: 2, maxQaFixPasses: 1, maxTtsChars: 10_000 },
      }),
  });
  assert.deepEqual(custom.onboarding, { reconMaxMin: 3, webSearch: false });
  assert.deepEqual(custom.autopilot, {
    defaultWallMin: 45,
    maxAutoHeals: 2,
    maxQaFixPasses: 1,
    maxTtsChars: 10_000,
  });

  assert.throws(
    () =>
      resolveConfig({
        env: { DEMO_REC_CONFIG: "/c.json" },
        home: "/h",
        readFile: () => JSON.stringify({ onboarding: { reconMaxMin: 30 } }),
      }),
    /onboarding\.reconMaxMin/,
  );
  assert.throws(
    () =>
      resolveConfig({
        env: { DEMO_REC_CONFIG: "/c.json" },
        home: "/h",
        readFile: () => JSON.stringify({ autopilot: { maxAutoHeals: 9 } }),
      }),
    /autopilot\.maxAutoHeals/,
  );
});

test("Item 38 recon: auth-required pause, sources-only mode, local source inspection & hard deadline cap", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-recon-"));
  try {
    const proj = ensureProject(root, {
      project: "onboard-test",
      appName: "AcmeDash",
      appUrl: "https://app.acme.example",
      brief: [
        "# Demo brief: onboard-test",
        "",
        "- **App:** AcmeDash",
        "- **URL:** https://app.acme.example",
        "- **Audience:** TODO",
        "- **Docs:** https://docs.acme.example/guide",
      ].join("\n"),
    });
    fs.mkdirSync(path.join(proj.dir, "sources"), { recursive: true });
    fs.writeFileSync(path.join(proj.dir, "sources", "notes.md"), "Product notes");
    recordFinding(proj.dir, {
      kind: "value",
      stage: "discovery",
      text: "Cuts triage time in half",
      evidence: [],
    });

    // 1. Login required -> stops cleanly without crawling, offers login-or-sources-only!
    let crawlCalled = false;
    const loginRep = await runOnboardingRecon({
      root,
      projectDir: proj.dir,
      projectSlug: proj.slug,
      app: proj.app,
      maxMin: 5,
      probeFn: async () => ({
        state: "login-required",
        url: "https://app.acme.example/login",
        reason: "ended on a login address (/login)",
      }),
      crawlFn: async () => {
        crawlCalled = true;
        return { pages: [], cappedByDeadline: false };
      },
    });
    assert.equal(crawlCalled, false, "crawl skipped when login is required");
    assert.equal(loginRep.access.state, "login-required");
    assert.equal(loginRep.recommendations.nextAction, "login-or-sources-only");
    assert.equal(loginRep.sources.briefHasTodos, true);
    assert.deepEqual(loginRep.sources.files, ["sources/notes.md"]);
    assert.equal(loginRep.sources.findingsCount, 1);
    assert.ok(loginRep.sources.urls.includes("https://docs.acme.example/guide"));
    assert.match(formatReconSummary(loginRep), /\/demo login/);

    // 2. Sources-only mode skips app probe & crawl and proceeds straight to grill
    const srcRep = await runOnboardingRecon({
      root,
      projectDir: proj.dir,
      projectSlug: proj.slug,
      app: proj.app,
      sourcesOnly: true,
    });
    assert.equal(srcRep.mode, "sources-only");
    assert.equal(srcRep.access.state, "skipped");
    assert.equal(srcRep.recommendations.nextAction, "grill");

    // 3. Hard deadline enforcement (simulated clock advances past maxMs during probe -> crawl skipped & timedOut: true)
    let fakeNow = 1_700_000_000_000;
    const cappedRep = await runOnboardingRecon({
      root,
      projectDir: proj.dir,
      projectSlug: proj.slug,
      app: proj.app,
      maxMin: 1,
      now: () => fakeNow,
      probeFn: async () => {
        fakeNow += 61_000; // exceeds 1 min cap!
        return { state: "ok", url: proj.app.baseUrl, reason: "accessible" };
      },
    });
    assert.equal(cappedRep.timedOut, true);
    assert.equal(cappedRep.crawl.cappedByDeadline, true);
    assert.equal(cappedRep.crawl.ran, false);
    assert.deepEqual(readRecon(proj.dir)?.timedOut, true, "persisted recon.json matches");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Item 38 recon (Playwright): live read-only nav crawl respects same-origin & extracts headings/focus areas",
  { skip: !browserType && "needs Playwright Chromium", timeout: 60_000 },
  async () => {
    const server = http.createServer((req, res) => {
      const u = req.url ?? "/";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (u === "/traces") {
        res.end(
          `<!doctype html><html><head><title>Traces</title></head><body><nav><a href="/">Home</a></nav><h1>Distributed Traces</h1></body></html>`,
        );
        return;
      }
      if (u === "/alerts") {
        res.end(
          `<!doctype html><html><head><title>Alerts</title></head><body><nav><a href="/">Home</a></nav><h1>Alert Rules</h1></body></html>`,
        );
        return;
      }
      res.end(`<!doctype html><html><head><title>Acme Pulse</title></head><body>
        <nav>
          <a href="/traces">Traces</a>
          <a href="/alerts">Alerts</a>
          <a href="https://external.example/evil">External Link</a>
        </nav>
        <h1>Service Overview</h1>
      </body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-recon-pw-"));
    try {
      const proj = ensureProject(root, {
        project: "pw-recon",
        appName: "Acme Pulse",
        appUrl: `http://127.0.0.1:${port}/`,
      });
      const report = await runOnboardingRecon({
        root,
        projectDir: proj.dir,
        projectSlug: proj.slug,
        app: proj.app,
        maxMin: 1,
        maxPages: 6,
      });
      assert.equal(report.access.state, "ok");
      assert.equal(report.crawl.ran, true);
      assert.equal(report.crawl.pagesVisited, 3, "visited /, /traces, /alerts (skipped external)");
      assert.ok(report.recommendations.suggestedFocusAreas.includes("Service Overview"));
      assert.ok(report.recommendations.suggestedFocusAreas.includes("Distributed Traces"));
      assert.ok(report.recommendations.suggestedFocusAreas.includes("Alert Rules"));
      assert.equal(report.recommendations.nextAction, "grill");
      assert.equal(readRecon(proj.dir)?.crawl.pagesVisited, 3);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
