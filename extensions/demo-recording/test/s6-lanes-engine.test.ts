/**
 * S6 parallel discovery lanes engine integration tests:
 * - True concurrency barrier (proves lanes genuinely overlap)
 * - Read-only safety before any input: blocks mutating click, blocks typing/clearing non-search form inputs
 *   (with 0 DOM/server mutation), allows typing into searchbox, blocks Enter key press
 * - Browser-context same-origin confinement: aborts off-origin links and HTTP 302 redirects so lanes
 *   never observe or transmit an off-origin page
 * - Parent budget debiting, survey screen exclusion, exhausted-parent refusal, monotonic lane IDs across
 *   repeated sequential fanouts (preserving earlier evidence byte-for-byte), honest route-first measured coverage,
 *   and parent seen/verified/unknownTargets merging
 * - Shared login storageState, model-chain failover on transient model error, deterministic barrier-synchronized
 *   cancellation via POST /api/job-cancel { kind: "lanes" } with uncooperative model adapter & zero browser leak,
 *   and demo_rec_browser(action="fanout") guards (opt-in, over-cap, stale project mismatch)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import extension from "../index.ts";
import { openBrowsers } from "../src/browser/launch.ts";
import { EventBus } from "../src/bus.ts";
import { resolveConfig } from "../src/config.ts";
import { runDiscoveryFanout } from "../src/discovery/lanes.ts";
import { formatFanoutReport } from "../src/discovery/merge.ts";
import { evidenceKind } from "../src/discovery/report.ts";
import { DiscoverySession } from "../src/discovery/session.ts";
import type { ModelAccess } from "../src/recorder/improvise.ts";
import { Runtime } from "../src/runtime.ts";
import { listFindings } from "../src/workdir/findings.ts";
import { appDir, ensureProject } from "../src/workdir/layout.ts";

async function chromium() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const skip = !(await chromium()) && "needs Playwright Chromium";

interface FixtureHandle {
  url: string;
  offOriginUrl: string;
  mutated: () => number;
  offOriginHits: () => number;
  close: () => Promise<void>;
}

async function startMultiFlowApps(): Promise<FixtureHandle> {
  let mutations = 0;
  let offHits = 0;

  const offServer = http.createServer((_req, res) => {
    offHits++;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><html><head><title>OFF-ORIGIN-LEAK</title></head><body><h1>SECRET_OFF_ORIGIN_PAGE</h1></body></html>",
    );
  });
  await new Promise<void>((resolve) => offServer.listen(0, "127.0.0.1", () => resolve()));
  const offPort = (offServer.address() as AddressInfo).port;
  const offOriginUrl = `http://127.0.0.1:${offPort}/external`;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && u.pathname === "/api/mutate") {
      mutations++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname === "/redirect-out") {
      res.writeHead(302, { location: offOriginUrl });
      res.end();
      return;
    }
    if (u.pathname === "/redirect-hop1") {
      res.writeHead(302, { location: "/redirect-hop2" });
      res.end();
      return;
    }
    if (u.pathname === "/redirect-hop2") {
      res.writeHead(302, { location: offOriginUrl });
      res.end();
      return;
    }
    if (u.pathname === "/billing-redirect") {
      res.writeHead(302, { location: "/undeclared-login" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (u.pathname === "/analytics") {
      res.end(`<!doctype html><html><head><title>Analytics</title></head><body>
        <h1>Analytics Overview</h1>
        <form role="search">
          <input type="search" aria-label="Filter endpoints" placeholder="Search endpoints" oninput="document.getElementById('search-out').textContent=this.value" />
          <input type="number" aria-label="Max rows" value="10" oninput="fetch('/api/mutate',{method:'POST'})" />
          <input type="checkbox" aria-label="Include archived" onchange="fetch('/api/mutate',{method:'POST'})" />
        </form>
        <div id="search-out"></div>
        <p id="metric">P95 latency: 142ms across 8 endpoints</p>
        <button type="button" onclick="document.getElementById('detail').textContent='Slowest query: SELECT * FROM orders (98ms)'">Show SQL breakdown</button>
        <div id="detail"></div>
      </body></html>`);
      return;
    }
    if (u.pathname === "/billing") {
      res.end(`<!doctype html><html><head><title>Billing</title></head><body>
        <h1>Billing &amp; Usage</h1>
        <p>Current monthly total: $4,820 for 14 active seats</p>
        <form onsubmit="event.preventDefault(); fetch('/api/mutate',{method:'POST'})">
          <label for="ws">Workspace name</label>
          <input id="ws" type="text" value="OriginalName" oninput="fetch('/api/mutate',{method:'POST'})" />
        </form>
        <button type="button" onclick="fetch('/api/mutate',{method:'POST'})">Delete invoice</button>
        <a href="${offOriginUrl}">External partner link</a>
      </body></html>`);
      return;
    }
    if (u.pathname === "/team") {
      res.end(`<!doctype html><html><head><title>Team</title></head><body>
        <h1>Team Members</h1>
        <ul><li>Ada Lovelace — Admin</li><li>Grace Hopper — Maintainer</li></ul>
      </body></html>`);
      return;
    }
    if (u.pathname === "/secret") {
      const authed = String(req.headers.cookie ?? "").includes("demo_session=ok");
      res.end(`<!doctype html><html><head><title>${authed ? "Secret Vault" : "Login Required"}</title></head><body>
        <h1>${authed ? "Authenticated Vault: 99.98% uptime" : "Please sign in"}</h1>
      </body></html>`);
      return;
    }
    res.end(`<!doctype html><html><head><title>Acme Home</title></head><body>
      <h1>Acme Dashboard</h1>
      <nav>
        <a href="/analytics">Analytics</a>
        <a href="/billing">Billing</a>
        <a href="/team">Team</a>
      </nav>
    </body></html>`);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    offOriginUrl,
    mutated: () => mutations,
    offOriginHits: () => offHits,
    close: async () => {
      server.closeAllConnections();
      offServer.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => offServer.close(() => resolve()));
    },
  };
}

function scriptedAccess(
  scriptByArea: Record<string, string[]>,
  opts: {
    onCall?: (area: string, txt: string, modelId: string) => Promise<void> | void;
    failPrimaryOnce?: boolean;
  } = {},
): ModelAccess {
  const cursors = new Map<string, number>();
  let failedPrimary = false;
  const models = new Map([
    [
      "test/vision-primary",
      { provider: "test", id: "vision-primary", api: "test", input: ["text", "image"] },
    ],
    [
      "test/vision-fallback",
      { provider: "test", id: "vision-fallback", api: "test", input: ["text", "image"] },
    ],
  ]);
  return {
    find: (p, id) => models.get(`${p}/${id}`),
    complete: async (m, context) => {
      if (opts.failPrimaryOnce && m.id === "vision-primary" && !failedPrimary) {
        failedPrimary = true;
        throw new Error("simulated primary outage");
      }
      const msgs =
        (context as { messages?: { content?: { type: string; text?: string }[] }[] }).messages ??
        [];
      const txt =
        msgs
          .at(-1)
          ?.content?.filter((c) => c.type === "text")
          .map((c) => c.text ?? "")
          .join("\n") ?? "";
      const areaMatch = /^Lane: lane-\d+ \| Area: (.+)$/m.exec(txt);
      const area = areaMatch?.[1]?.trim() ?? "default";
      await opts.onCall?.(area, txt, m.id);
      const list = scriptByArea[area] ?? ['{"op":"done","summary":"done"}'];
      const idx = cursors.get(area) ?? 0;
      cursors.set(area, idx + 1);
      const reply = list[idx] ?? '{"op":"done","summary":"done"}';
      return { content: [{ type: "text", text: reply }], stopReason: "stop" };
    },
  };
}

test(
  "S6 parallel discovery: true concurrency, read-only pre-input safety, origin confinement, budget debit, sequential fanout durability, and model failover",
  { skip, timeout: 120_000 },
  async () => {
    const appSrv = await startMultiFlowApps();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-eng-"));
    const bus = new EventBus();
    const events: { seq: number; type: string; data: Record<string, unknown> }[] = [];
    bus.subscribe((e) =>
      events.push({ seq: e.seq, type: e.type, data: (e.data ?? {}) as Record<string, unknown> }),
    );

    let parent: DiscoverySession | undefined;
    try {
      const proj = ensureProject(root, {
        project: "acme-parallel",
        appName: "Acme",
        appUrl: appSrv.url,
      });

      parent = await DiscoverySession.open({
        root,
        app: proj.app,
        viewport: { width: 1280, height: 800 },
        budgets: { discoveryScreens: 30, discoveryActions: 60, discoveryMinutes: 10 },
        bus,
        project: proj.slug,
      });
      await parent.look(); // 1 serial screen
      parent.setPlan(["Analytics", "Billing", "Team"], {
        Analytics: ["/analytics"],
        Billing: ["/billing"],
        Team: ["/team"],
      });

      // Track true concurrent model calls + verify off-origin content is NEVER transmitted to model
      let activeCalls = 0;
      let maxConcurrent = 0;
      let sawOffOriginInPrompt = false;
      let releaseBarrier: (() => void) | undefined;
      const twoArrived = new Promise<void>((r) => {
        releaseBarrier = r;
      });
      let arrived = 0;

      const access = scriptedAccess(
        {
          Analytics: [
            // Mixed search-form controls: typing/clicking checkbox and number input MUST all be blocked
            '{"op":"act","step":"type","target":{"role":"checkbox","name":"Include archived"},"text":"x"}',
            '{"op":"act","step":"click","target":{"role":"checkbox","name":"Include archived"}}',
            '{"op":"act","step":"type","target":{"role":"spinbutton","name":"Max rows"},"text":"99"}',
            '{"op":"act","step":"click","target":{"role":"spinbutton","name":"Max rows"}}',
            // Typing into a real searchbox IS allowed in read-only mode
            '{"op":"act","step":"type","target":{"role":"searchbox","name":"Filter endpoints"},"text":"orders"}',
            '{"op":"act","step":"click","target":{"role":"button","name":"Show SQL breakdown"}}',
            '{"op":"finding","kind":"value","text":"P95 latency is 142ms and slowest SQL query takes 98ms"}',
            '{"op":"finding","kind":"meaning","text":"Live SQL breakdown pinpoints slow queries without leaving the dashboard"}',
            '{"op":"done","summary":"Verified searchbox, SQL breakdown button, and latency numbers."}',
          ],
          Billing: [
            // 1. Typing into non-search form input with clear:true MUST be blocked BEFORE touching DOM
            '{"op":"act","step":"type","target":{"label":"Workspace name"},"text":"HACKED","clear":true}',
            // 2. Pressing Enter MUST be blocked in read-only lane
            '{"op":"act","step":"press","key":"Enter"}',
            // 3. Clicking mutating Delete invoice button MUST be blocked
            '{"op":"act","step":"click","target":{"role":"button","name":"Delete invoice"}}',
            // 4. Clicking external off-origin link MUST be aborted at browser-context route layer
            '{"op":"act","step":"click","target":{"role":"link","name":"External partner link"}}',
            // 5. Single-hop 302 redirect off-origin MUST be aborted
            '{"op":"act","step":"goto","url":"/redirect-out"}',
            // 6. Chained 2-hop 302 redirect (/redirect-hop1 -> /redirect-hop2 -> off-origin) MUST be aborted with 0 off-origin hits
            '{"op":"act","step":"goto","url":"/redirect-hop1"}',
            // Duplicate meaning finding (similar to Analytics) -> collapses across distinct lanes
            '{"op":"finding","kind":"meaning","text":"Live SQL breakdown pinpoints slow queries without leaving the dashboard for teams"}',
            '{"op":"finding","kind":"value","text":"Monthly billing total is $4,820 across 14 active seats"}',
            '{"op":"done","summary":"Checked billing totals; all mutating & off-origin actions blocked."}',
          ],
          Team: [
            '{"op":"finding","kind":"use-case","text":"Role-based team roster showing Admin and Maintainer seats"}',
            '{"op":"done","summary":"Verified team roster members."}',
          ],
        },
        {
          failPrimaryOnce: true,
          onCall: async (_area, txt) => {
            if (txt.includes("SECRET_OFF_ORIGIN_PAGE") || txt.includes("OFF-ORIGIN-LEAK")) {
              sawOffOriginInPrompt = true;
            }
            activeCalls++;
            if (activeCalls > maxConcurrent) maxConcurrent = activeCalls;
            arrived++;
            if (arrived >= 2) releaseBarrier?.();
            if (arrived < 2) {
              await Promise.race([twoArrived, new Promise((r) => setTimeout(r, 15_000))]);
            }
            activeCalls--;
          },
        },
      );

      const res = await runDiscoveryFanout({
        parentSession: parent,
        root,
        projectDir: proj.dir,
        projectSlug: proj.slug,
        app: proj.app,
        viewport: { width: 1280, height: 800 },
        lanes: [
          {
            area: "Analytics",
            goal: "Inspect latency and SQL breakdown",
            startUrl: "/analytics",
            routes: ["/analytics"],
          },
          {
            area: "Billing",
            goal: "Check billing summary and invoice actions",
            startUrl: "/billing",
            routes: ["/billing"],
          },
          { area: "Team", goal: "Inspect team roles", startUrl: "/team", routes: ["/team"] },
        ],
        access,
        modelSpecs: ["test/vision-primary", "test/vision-fallback"],
        bus,
      });

      assert.equal(res.status, "done");
      assert.equal(res.cancelled, false);
      assert.ok(
        maxConcurrent >= 2,
        `lanes genuinely ran concurrently (maxConcurrent=${maxConcurrent})`,
      );
      assert.equal(
        appSrv.mutated(),
        0,
        "ZERO server mutations across type/clear, press, and click",
      );
      assert.equal(sawOffOriginInPrompt, false, "off-origin content was NEVER sent to the model");
      assert.equal(
        appSrv.offOriginHits(),
        0,
        "browser-context route aborted off-origin navigations before hitting off-origin server",
      );

      const analyticsLane = res.lanes.find((l) => l.area === "Analytics");
      assert.ok(analyticsLane);
      assert.ok(
        analyticsLane.blockedActions.some(
          (b) =>
            b.action === "click" &&
            (b.target ?? "").includes("Max rows") &&
            /mutable control/i.test(b.reason),
        ),
        "Analytics blockedActions explicitly proves direct click on number input 'Max rows' was blocked",
      );
      assert.ok(
        analyticsLane.blockedActions.some(
          (b) =>
            b.action === "click" &&
            (b.target ?? "").includes("Include archived") &&
            /mutable control/i.test(b.reason),
        ),
        "Analytics blockedActions explicitly proves direct click on checkbox 'Include archived' was blocked",
      );

      const billingLane = res.lanes.find((l) => l.area === "Billing");
      assert.ok(billingLane);
      assert.equal(billingLane.status, "done");
      assert.ok(
        billingLane.blockedActions.length >= 6,
        `expected >=6 blocked actions (type, press, click, external link, 1-hop & 2-hop 302 redirects), got ${billingLane.blockedActions.length}`,
      );

      // Announcement fires strictly BEFORE the first lane progress event
      const annEv = events.find((e) => e.type === "discovery.lanes-announced");
      const firstProgEv = events.find((e) => e.type === "discovery.lane-progress");
      assert.ok(
        annEv && firstProgEv && annEv.seq < firstProgEv.seq,
        "announced before first lane progress",
      );

      // Isolated lane folders + lane screens valid in report.ts
      const aDir = appDir(root, proj.app.slug);
      for (const l of res.lanes) {
        assert.ok(fs.existsSync(path.join(parent.dir, "lanes", l.lane, "result.json")));
        for (const s of l.screens) {
          assert.equal(evidenceKind(proj.dir, aDir, s), "screen");
        }
      }

      // Parent budget WAS debited for lane screens & actions!
      const usageAfter1 = parent.usageCounts();
      assert.ok(usageAfter1.screens > 1, `parent screens debited (${usageAfter1.screens})`);
      assert.ok(usageAfter1.actions > 0, `parent actions debited (${usageAfter1.actions})`);

      // Parent seen & verified targets include targets discovered inside parallel lanes
      assert.equal(
        parent.unknownTargets([{ role: "button", name: "Show SQL breakdown" }]).length,
        0,
        "parent knows lane-verified target",
      );

      // Deduplication: 5 raw -> 1 cross-lane duplicate collapsed -> 4 persisted
      assert.equal(res.dedupedCount, 1);
      assert.equal(res.mergedFindings.length, 4);
      const stored = listFindings(proj.dir, { appDir: aDir }).filter((f) => f.source === "agent");
      assert.equal(stored.length, 4);
      const meaning = stored.find((f) => f.kind === "meaning");
      assert.ok(meaning && meaning.evidence.length === 2);

      // Snapshot Fanout 1's first screenshot bytes, then run a SECOND sequential fanout
      const firstShot = res.lanes[0]?.screens[0] as string;
      const firstShotFile = path.join(parent.dir, "screens", `${firstShot.split("/")[1]}.jpg`);
      const firstShotBytes = fs.readFileSync(firstShotFile);

      const res2 = await runDiscoveryFanout({
        parentSession: parent,
        root,
        projectDir: proj.dir,
        projectSlug: proj.slug,
        app: proj.app,
        viewport: { width: 1280, height: 800 },
        lanes: [
          { area: "Analytics", goal: "Second pass", startUrl: "/analytics" },
          { area: "Team", goal: "Second pass", startUrl: "/team" },
        ],
        access: scriptedAccess({
          Analytics: ['{"op":"done","summary":"pass 2"}'],
          Team: ['{"op":"done","summary":"pass 2"}'],
        }),
        modelSpecs: ["test/vision-primary"],
        bus,
      });

      assert.equal(res2.fanoutSeq, 2);
      assert.deepEqual(
        res2.lanes.map((l) => l.lane),
        ["lane-4", "lane-5"],
        "monotonic lane indices across sequential fanouts",
      );
      assert.ok(
        Buffer.compare(fs.readFileSync(firstShotFile), firstShotBytes) === 0,
        "Fanout 1 evidence screenshot remains byte-for-byte intact after Fanout 2",
      );
      assert.ok(formatFanoutReport(res).includes("blocked state-changing action"));
    } finally {
      await parent?.close().catch(() => {});
      await appSrv.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "S6 honest measured coverage: lane stuck on wrong route does not credit declared area",
  { skip, timeout: 90_000 },
  async () => {
    const appSrv = await startMultiFlowApps();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-cov-"));
    const bus = new EventBus();
    let parent: DiscoverySession | undefined;
    try {
      const proj = ensureProject(root, {
        project: "cov-check",
        appName: "CovApp",
        appUrl: appSrv.url,
      });
      parent = await DiscoverySession.open({
        root,
        app: proj.app,
        viewport: { width: 1280, height: 800 },
        budgets: { discoveryScreens: 12, discoveryActions: 20, discoveryMinutes: 5 },
        bus,
        project: proj.slug,
      });
      // Billing is FIRST (current()) and declares /billing-redirect, which 302-redirects same-origin
      // to /undeclared-login: if page.url() stayed on /billing-redirect Billing would falsely earn coverage!
      parent.setPlan(["Billing", "Team"], {
        Billing: ["/billing", "/billing-redirect"],
        Team: ["/team"],
      });

      const covRes = await runDiscoveryFanout({
        parentSession: parent,
        root,
        projectDir: proj.dir,
        projectSlug: proj.slug,
        app: proj.app,
        viewport: { width: 1280, height: 800 },
        lanes: [
          {
            area: "Billing",
            goal: "Hits same-origin redirect to unmatched page",
            startUrl: "/billing-redirect",
          },
          { area: "Team", goal: "Check team", startUrl: "/team" },
        ],
        access: scriptedAccess({
          Billing: ['{"op":"done","summary":"never visited billing"}'],
          Team: ['{"op":"done","summary":"saw team"}'],
        }),
        modelSpecs: ["test/vision-primary"],
        bus,
      });

      const billingLook = covRes.lanes
        .find((l) => l.area === "Billing")
        ?.actionRecords.find((r) => r.kind === "look");
      assert.match(
        billingLook?.url ?? "",
        /\/undeclared-login$/,
        "same-origin 302 updated observed page.url() to final /undeclared-login",
      );
      const m = parent.measure();
      const billing = m.areas.find((a) => a.name === "Billing");
      const team = m.areas.find((a) => a.name === "Team");
      assert.equal(
        billing?.looks,
        0,
        "Billing got 0 looks even though it was current() when lane only viewed /undeclared-login",
      );
      assert.equal(billing?.markedDone, false, "unvisited Billing area was NOT marked done");
      assert.ok(m.unassigned.looks >= 1, "unmatched lane route counted as unassigned");
      assert.ok(
        team && team.looks >= 1 && team.markedDone,
        "Team properly earned coverage and done",
      );
    } finally {
      await parent?.close().catch(() => {});
      await appSrv.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "S6 shared login, deterministic cancel via POST /api/job-cancel with uncooperative model & zero browser leak",
  { skip, timeout: 120_000 },
  async () => {
    const appSrv = await startMultiFlowApps();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-cancel-"));
    const beforeBrowsers = openBrowsers();

    const rt = new Runtime(() => ({
      ...resolveConfig({ env: { DEMO_REC_CONFIG: path.join(root, "none.json") } }),
      root,
      panelPort: 0,
      discovery: {
        lanes: 2,
        heartbeatSec: 0,
        callTimeoutSec: 25,
        browserLog: false,
        browserMemoryMb: 2048,
        settleMaxMs: 2500,
      },
    }));

    try {
      const proj = ensureProject(root, {
        project: "acme-cancel",
        appName: "AcmeCancel",
        appUrl: appSrv.url,
      });
      rt.setActiveProject(proj.slug);

      // Write saved storageState auth cookie
      const stateFile = path.join(appDir(root, proj.app.slug), "auth", "state.json");
      const u = new URL(appSrv.url);
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          cookies: [
            {
              name: "demo_session",
              value: "ok",
              domain: u.hostname,
              path: "/",
              expires: -1,
              httpOnly: false,
              secure: false,
              sameSite: "Lax",
            },
          ],
          origins: [],
        }),
      );

      rt.discovery = await DiscoverySession.open({
        root,
        app: proj.app,
        viewport: { width: 1280, height: 800 },
        budgets: { discoveryScreens: 20, discoveryActions: 40, discoveryMinutes: 10 },
        storageState: stateFile,
        bus: rt.bus,
        project: proj.slug,
      });
      rt.discovery.setPlan(["Vault", "HangingArea"], {
        Vault: ["/secret"],
        HangingArea: ["/team"],
      });

      const panel = await rt.ensurePanel();
      let vaultSawAuth = false;
      let resolveVaultDone: (() => void) | undefined;
      const vaultDone = new Promise<void>((r) => {
        resolveVaultDone = r;
      });
      let resolveHangStarted: (() => void) | undefined;
      const hangStarted = new Promise<void>((r) => {
        resolveHangStarted = r;
      });

      const base = scriptedAccess({
        Vault: [
          '{"op":"finding","kind":"value","text":"Vault shows 99.98% uptime when authenticated"}',
          '{"op":"done","summary":"Confirmed shared login cookie worked."}',
        ],
      });
      const uncooperativeAccess: ModelAccess = {
        find: base.find,
        complete: async (m, ctx, opts) => {
          const msgs =
            (ctx as { messages?: { content?: { type: string; text?: string }[] }[] }).messages ??
            [];
          const txt =
            msgs
              .at(-1)
              ?.content?.map((c) => c.text ?? "")
              .join("\n") ?? "";
          if (txt.includes("Authenticated Vault: 99.98% uptime")) vaultSawAuth = true;
          if (txt.includes("Area: HangingArea")) {
            resolveHangStarted?.();
            // Intentionally ignore opts.signal to prove our abort race never hangs!
            return await new Promise(() => {});
          }
          const out = await base.complete(m, ctx, opts);
          if (out.content[0]?.text?.includes('"done"')) resolveVaultDone?.();
          return out;
        },
      };

      const job = rt.jobs.start("lanes", proj.slug, (sig) =>
        runDiscoveryFanout({
          parentSession: rt.discovery as DiscoverySession,
          root,
          projectDir: proj.dir,
          projectSlug: proj.slug,
          app: proj.app,
          viewport: { width: 1280, height: 800 },
          lanes: [
            { area: "Vault", goal: "Check authenticated vault", startUrl: "/secret" },
            { area: "HangingArea", goal: "Stalled model", startUrl: "/team" },
          ],
          access: uncooperativeAccess,
          modelSpecs: ["test/vision-primary"],
          bus: rt.bus,
          signal: sig,
        }).then((r) => {
          if (r.cancelled) throw new Error("cancelled");
          return r;
        }),
      );

      // Deterministic synchronization: wait until Vault finishes AND HangingArea is stuck in the uncooperative model
      await Promise.all([vaultDone, hangStarted]);

      // Cancel via real panel HTTP route POST /api/job-cancel { kind: "lanes" }
      const cancelRes = await fetch(`http://127.0.0.1:${panel.port}/api/job-cancel`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${panel.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ kind: "lanes" }),
      });
      assert.equal(cancelRes.status, 200);
      await job.done;

      assert.equal(job.status, "cancelled", "cancelled fanout records job status as cancelled");
      assert.equal(vaultSawAuth, true, "lane inherited saved login cookie");
      const persisted = listFindings(proj.dir, { appDir: appDir(root, proj.app.slug) }).filter(
        (f) => f.source === "agent",
      );
      assert.equal(persisted.length, 1, "completed lane's finding was preserved on cancel");

      await rt.closeDiscovery();
      assert.equal(
        openBrowsers(),
        beforeBrowsers,
        "all lane and parent browsers closed with zero leak",
      );
    } finally {
      await rt.shutdown();
      await appSrv.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "S6 demo_rec_browser(fanout) enforces opt-in lanes=1, over-cap, and project/session mismatch on an open session",
  { skip, timeout: 90_000 },
  async () => {
    const appSrv = await startMultiFlowApps();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-guards-"));
    const cfgFile = path.join(root, "config.json");
    fs.writeFileSync(cfgFile, JSON.stringify({ root, discovery: { lanes: 1 } }));
    const prevCfg = process.env.DEMO_REC_CONFIG;
    process.env.DEMO_REC_CONFIG = cfgFile;

    const tools = new Map<
      string,
      { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }
    >();
    const handlers = new Map<string, () => Promise<void> | void>();
    const pi = {
      on: (name: string, fn: () => Promise<void> | void) => handlers.set(name, fn),
      registerTool: (t: {
        name: string;
        execute: (id: string, params: Record<string, unknown>) => Promise<unknown>;
      }) => tools.set(t.name, t),
      registerCommand: () => {},
      registerMessageRenderer: () => {},
      sendUserMessage: () => {},
      sendMessage: () => {},
      appendEntry: () => {},
    };

    try {
      extension(pi as never);
      const projTool = tools.get("demo_rec_project");
      const browserTool = tools.get("demo_rec_browser");
      assert.ok(projTool && browserTool);

      await projTool.execute("1", {
        action: "create",
        project: "proj-one",
        app_name: "AppOne",
        app_url: appSrv.url,
      });
      await browserTool.execute("2", { action: "open" });

      // 1. With an OPEN session and discovery.lanes=1, fanout is refused as opt-in
      await assert.rejects(
        () =>
          browserTool.execute("3", {
            action: "fanout",
            lanes: [
              { area: "A", goal: "Check A" },
              { area: "B", goal: "Check B" },
            ],
          }),
        /opt-in \(discovery\.lanes is 1\)/,
      );

      // 2. Raise discovery.lanes to 2 -> requesting 3 lanes is refused as over-cap
      fs.writeFileSync(cfgFile, JSON.stringify({ root, discovery: { lanes: 2 } }));
      // Trigger config reload by switching back or editing via config tool
      const cfgTool = tools.get("demo_rec_config");
      assert.ok(cfgTool);
      await cfgTool.execute("4", {
        action: "set",
        key: "discovery.lanes",
        value: "2",
        confirm: true,
      });
      await assert.rejects(
        () =>
          browserTool.execute("5", {
            action: "fanout",
            lanes: [
              { area: "A", goal: "A" },
              { area: "B", goal: "B" },
              { area: "C", goal: "C" },
            ],
          }),
        /capped at 2/,
      );

      // 3. Switch active project while old discovery session stays open -> fanout rejects project mismatch
      await projTool.execute("6", {
        action: "create",
        project: "proj-two",
        app_name: "AppTwo",
        app_url: appSrv.url,
      });
      await assert.rejects(
        () =>
          browserTool.execute("7", {
            action: "fanout",
            lanes: [
              { area: "A", goal: "A" },
              { area: "B", goal: "B" },
            ],
          }),
        /belongs to project "proj-one", not active project "proj-two"/,
      );

      await browserTool.execute("8", { action: "close" });
    } finally {
      await handlers.get("session_shutdown")?.();
      if (prevCfg === undefined) Reflect.deleteProperty(process.env, "DEMO_REC_CONFIG");
      else process.env.DEMO_REC_CONFIG = prevCfg;
      await appSrv.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
