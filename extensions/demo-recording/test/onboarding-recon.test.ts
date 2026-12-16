/**
 * Item 38 PR 1 — Onboarding Recon & Config tests:
 *   - Config validation for `onboarding.*` and `autopilot.*` + `CONFIG_DOCS`
 *   - Real project source layout (`context/`, active source inputs, default `_TODO_` brief stub)
 *   - Access failure / HTTP 401/500 & login-required pause (`nextAction: "login-or-sources-only"`)
 *   - `webSearchAllowed: false` propagation & sources-only mode
 *   - Real wall-time hard deadline enforcement on a stalled probe (not just simulated clock)
 *   - Real Playwright Chromium crawl: pre-request cross-origin 3xx redirect abort (second server
 *     receives ZERO requests!), pre-navigation unsafe link filtering (Sign Out / Delete skipped),
 *     and same-origin heading/focus extraction persisted to `onboarding/recon.json`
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
import { recordInput } from "../src/workdir/inputs.ts";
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

test("Item 38 recon: default _TODO_ stub, real context/ sources, webSearchAllowed=false, login pause & real wall-time stall cutoff", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-recon-"));
  try {
    // Use ordinary default brief stub from ensureProject() which contains `_TODO_`!
    const proj = ensureProject(root, {
      project: "onboard-test",
      appName: "AcmeDash",
      appUrl: "https://app.acme.example",
    });
    fs.mkdirSync(path.join(proj.dir, "context", "sub"), { recursive: true });
    fs.writeFileSync(path.join(proj.dir, "context", "sub", "deck.md"), "Product deck");
    recordInput(proj.dir, {
      stage: "brief",
      source: "chat",
      kind: "source",
      text: "Product docs reference",
      refs: ["https://docs.acme.example/guide"],
    });
    recordFinding(proj.dir, {
      kind: "value",
      stage: "discovery",
      text: "Cuts triage time in half",
      evidence: [],
    });

    // 1. Login required -> stops cleanly without crawling, detects `_TODO_` & `context/sub/deck.md` & input refs!
    let crawlCalled = false;
    const loginRep = await runOnboardingRecon({
      root,
      projectDir: proj.dir,
      projectSlug: proj.slug,
      app: proj.app,
      maxMin: 5,
      webSearchAllowed: false,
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
    assert.equal(loginRep.webSearchAllowed, false);
    assert.equal(loginRep.recommendations.nextAction, "login-or-sources-only");
    assert.equal(
      loginRep.sources.briefHasTodos,
      true,
      "detects default `_TODO_` brief placeholders",
    );
    assert.deepEqual(loginRep.sources.files, ["context/sub/deck.md"]);
    assert.equal(loginRep.sources.inputSources.length, 1);
    assert.ok(loginRep.sources.urls.includes("https://docs.acme.example/guide"));
    assert.equal(loginRep.sources.findingsCount, 1);
    assert.match(formatReconSummary(loginRep), /webSearch=disabled/);
    assert.match(formatReconSummary(loginRep), /\/demo login/);

    // 2. Sources-only mode skips probe & crawl and surfaces webSearchAllowed=false in next instruction
    const srcRep = await runOnboardingRecon({
      root,
      projectDir: proj.dir,
      projectSlug: proj.slug,
      app: proj.app,
      sourcesOnly: true,
      webSearchAllowed: false,
    });
    assert.equal(srcRep.mode, "sources-only");
    assert.equal(srcRep.access.state, "skipped");
    assert.equal(srcRep.recommendations.nextAction, "grill");
    assert.match(formatReconSummary(srcRep), /do NOT call web_search/);

    // 3. Real wall-time hard cutoff against a permanently stalled probe (0.005 min = 300ms cap)
    const t0 = Date.now();
    const stalledRep = await runOnboardingRecon({
      root,
      projectDir: proj.dir,
      projectSlug: proj.slug,
      app: proj.app,
      maxMin: 0.005, // 300 ms real wall-time cap
      probeFn: () => new Promise(() => {}), // hangs forever unless deadline aborts!
    });
    const elapsed = Date.now() - t0;
    assert.equal(stalledRep.timedOut, true);
    assert.equal(stalledRep.access.state, "unreachable");
    assert.ok(elapsed < 1200, `stalled probe cut off promptly near 300ms (got ${elapsed}ms)`);
    assert.equal(readRecon(proj.dir)?.timedOut, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Item 38 recon (Playwright): pre-request 3xx cross-origin redirect block, unsafe link skip, HTTP 500 probe & same-origin crawl",
  { skip: !browserType && "needs Playwright Chromium", timeout: 60_000 },
  async () => {
    // Second external server: MUST receive ZERO requests even when app issues a 302 redirect to it!
    let externalHits = 0;
    const extServer = http.createServer((_req, res) => {
      externalHits += 1;
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body><h1>External</h1></body></html>");
    });
    await new Promise<void>((resolve) => extServer.listen(0, "127.0.0.1", resolve));
    const extPort = (extServer.address() as { port: number }).port;

    let deleteHits = 0;
    let mutHits = 0;
    const appServer = http.createServer((req, res) => {
      const u = req.url ?? "/";
      if (u === "/err500") {
        res.writeHead(500, { "content-type": "text/html" });
        res.end("<html><body><h1>Server Error</h1></body></html>");
        return;
      }
      if (u === "/redirect-out") {
        res.writeHead(302, { location: `http://127.0.0.1:${extPort}/steal` });
        res.end();
        return;
      }
      if (u === "/redirect-del") {
        res.writeHead(302, { location: "/delete-account" });
        res.end();
        return;
      }
      if (u === "/redirect-mut") {
        res.writeHead(302, { location: "/create-workspace" });
        res.end();
        return;
      }
      if (u === "/create-workspace") {
        mutHits += 1;
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>Created!</body></html>");
        return;
      }
      if (u === "/redirect-sso") {
        res.writeHead(302, { location: "/login" });
        res.end();
        return;
      }
      if (u === "/login") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          '<html><body><h1>Continue with SSO</h1><button>Sign in with Okta</button><iframe src="/widget"></iframe></body></html>',
        );
        return;
      }
      if (u === "/widget") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>Embedded status widget</body></html>");
        return;
      }
      if (u === "/delete-account") {
        deleteHits += 1;
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>Deleted!</body></html>");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (u === "/traces") {
        res.end(
          `<!doctype html><html><head><title>Traces</title></head><body><nav><a href="/">Home</a></nav><h1>Distributed Traces</h1></body></html>`,
        );
        return;
      }
      res.end(`<!doctype html><html><head><title>Acme Pulse</title></head><body>
        <nav>
          <a href="/traces">Traces</a>
          <a href="/redirect-out">Partner Portal</a>
          <a href="/redirect-del">Quick Action</a>
          <a href="/redirect-mut">Workspace Link</a>
          <a href="/delete-account">Delete Account</a>
        </nav>
        <h1>Service Overview</h1>
      </body></html>`);
    });
    await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", resolve));
    const appPort = (appServer.address() as { port: number }).port;

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-recon-pw-"));
    try {
      // 1. HTTP 500 endpoint reported as "unreachable" (never falsely "ok"!)
      const errProj = ensureProject(root, {
        project: "pw-err",
        appName: "ErrApp",
        appUrl: `http://127.0.0.1:${appPort}/err500`,
      });
      const errRep = await runOnboardingRecon({
        root,
        projectDir: errProj.dir,
        projectSlug: errProj.slug,
        app: errProj.app,
        maxMin: 1,
      });
      assert.equal(errRep.access.state, "unreachable");
      assert.match(errRep.access.reason, /500/);

      // 1b. Initial access probe hitting a 302 redirect to extServer MUST abort BEFORE hitting extServer!
      const redirProj = ensureProject(root, {
        project: "pw-probe-redir",
        appName: "RedirApp",
        appUrl: `http://127.0.0.1:${appPort}/redirect-out`,
      });
      const redirRep = await runOnboardingRecon({
        root,
        projectDir: redirProj.dir,
        projectSlug: redirProj.slug,
        app: redirProj.app,
        maxMin: 1,
      });
      assert.equal(redirRep.access.state, "unreachable");
      assert.equal(
        externalHits,
        0,
        "initial access probe blocked 302 cross-origin redirect before hitting second server",
      );

      // 1c. Same-origin redirect to passwordless `/login` preserves effective URL and reports `login-required`!
      const ssoProj = ensureProject(root, {
        project: "pw-sso-redir",
        appName: "SsoApp",
        appUrl: `http://127.0.0.1:${appPort}/redirect-sso`,
      });
      const ssoRep = await runOnboardingRecon({
        root,
        projectDir: ssoProj.dir,
        projectSlug: ssoProj.slug,
        app: ssoProj.app,
        maxMin: 1,
      });
      assert.equal(
        ssoRep.access.state,
        "login-required",
        "passwordless /login redirect detected via effectiveUrl",
      );
      assert.match(ssoRep.access.url, /\/login$/);

      // 2. Main app crawl: visits / and /traces, skips Delete Account AND aborts benign link redirecting to /delete-account!
      const proj = ensureProject(root, {
        project: "pw-recon",
        appName: "Acme Pulse",
        appUrl: `http://127.0.0.1:${appPort}/`,
      });
      const report = await runOnboardingRecon({
        root,
        projectDir: proj.dir,
        projectSlug: proj.slug,
        app: proj.app,
        maxMin: 1,
        maxPages: 8,
      });
      assert.equal(report.access.state, "ok");
      assert.equal(report.crawl.ran, true);
      assert.equal(report.crawl.pagesVisited, 2, "visited only safe same-origin / and /traces");
      assert.equal(
        externalHits,
        0,
        "cross-origin 302 redirect blocked BEFORE reaching second server",
      );
      assert.equal(deleteHits, 0, "blocked Delete Account nav link was NEVER requested");
      assert.equal(
        mutHits,
        0,
        "mutating 302 redirect target /create-workspace was NEVER requested",
      );
      assert.ok(report.crawl.skippedUnsafeLinks >= 1);
      assert.ok(report.recommendations.suggestedFocusAreas.includes("Service Overview"));
      assert.ok(report.recommendations.suggestedFocusAreas.includes("Distributed Traces"));
    } finally {
      await new Promise<void>((resolve) => appServer.close(() => resolve()));
      await new Promise<void>((resolve) => extServer.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
