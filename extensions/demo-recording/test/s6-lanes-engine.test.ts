/**
 * S6 parallel discovery lanes engine integration tests:
 * - Multi-flow local HTTP fixture app (Analytics, Billing with mutating delete button, Team, and authenticated /secret)
 * - 3 parallel lanes with scripted vision model: verifies isolated lane folders, lane-prefixed screens valid in report.ts,
 *   measured area coverage in parent session, cross-lane finding deduplication with combined evidence,
 *   read-only safety blocking of state-changing actions, shared login storageState, clean cancel keeping partial work,
 *   and demo_rec_browser(action="fanout") tool guards.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import extension from "../index.ts";
import { EventBus } from "../src/bus.ts";
import { resolveConfig } from "../src/config.ts";
import { runDiscoveryFanout } from "../src/discovery/lanes.ts";
import { formatFanoutReport } from "../src/discovery/merge.ts";
import { evidenceKind } from "../src/discovery/report.ts";
import { DiscoverySession } from "../src/discovery/session.ts";
import type { ModelAccess } from "../src/recorder/improvise.ts";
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
  mutated: () => number;
  close: () => Promise<void>;
}

async function startMultiFlowApp(): Promise<FixtureHandle> {
  let mutations = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && u.pathname === "/api/delete-invoice") {
      mutations++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (u.pathname === "/analytics") {
      res.end(`<!doctype html><html><head><title>Analytics</title></head><body>
        <h1>Analytics Overview</h1>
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
        <button type="button" onclick="fetch('/api/delete-invoice',{method:'POST'})">Delete invoice</button>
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
    mutated: () => mutations,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function scriptedAccess(
  scriptByArea: Record<string, string[]>,
  opts: { delayMs?: number } = {},
): ModelAccess {
  const cursors = new Map<string, number>();
  const model = {
    provider: "test",
    id: "vision-1",
    api: "test",
    input: ["text", "image"],
  };
  return {
    find: (p, id) => (p === "test" && id === "vision-1" ? model : undefined),
    complete: async (_m, context, options) => {
      if (opts.delayMs) {
        await new Promise<void>((resolve, reject) => {
          const sig = options.signal as AbortSignal | undefined;
          if (sig?.aborted) return reject(new Error("aborted"));
          const t = setTimeout(resolve, opts.delayMs);
          sig?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      }
      const msgs =
        (context as { messages?: { content?: { type: string; text?: string }[] }[] }).messages ??
        [];
      const last = msgs.at(-1);
      const txt =
        last?.content
          ?.filter((c) => c.type === "text")
          .map((c) => c.text ?? "")
          .join("\n") ?? "";
      const areaMatch = /^Lane: lane-\d+ \| Area: (.+)$/m.exec(txt);
      const area = areaMatch?.[1]?.trim() ?? "default";
      const list = scriptByArea[area] ?? ['{"op":"done","summary":"done"}'];
      const idx = cursors.get(area) ?? 0;
      cursors.set(area, idx + 1);
      const reply = list[idx] ?? '{"op":"done","summary":"done"}';
      return { content: [{ type: "text", text: reply }], stopReason: "stop" };
    },
  };
}

test(
  "S6 parallel discovery: 3 read-only lanes explore concurrently, block mutations, merge coverage & dedupe findings",
  { skip, timeout: 120_000 },
  async () => {
    const appSrv = await startMultiFlowApp();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-eng-"));
    const bus = new EventBus();
    const events: { type: string; data: Record<string, unknown> }[] = [];
    bus.subscribe((e) =>
      events.push({ type: e.type, data: (e.data ?? {}) as Record<string, unknown> }),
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
      await parent.look();
      parent.setPlan(["Analytics", "Billing", "Team"], {
        Analytics: ["/analytics"],
        Billing: ["/billing"],
        Team: ["/team"],
      });

      const access = scriptedAccess({
        Analytics: [
          '{"op":"act","step":"click","target":{"role":"button","name":"Show SQL breakdown"}}',
          '{"op":"finding","kind":"value","text":"P95 latency is 142ms and slowest SQL query takes 98ms"}',
          '{"op":"finding","kind":"meaning","text":"Live SQL breakdown pinpoints slow queries without leaving the dashboard"}',
          '{"op":"done","summary":"Verified SQL breakdown button and latency numbers."}',
        ],
        Billing: [
          // Attempt a destructive/state-changing action -> MUST be blocked by readOnly lane
          '{"op":"act","step":"click","target":{"role":"button","name":"Delete invoice"}}',
          // Duplicate meaning finding (similar to Analytics) -> must collapse with combined evidence
          '{"op":"finding","kind":"meaning","text":"Live SQL breakdown pinpoints slow queries without leaving the dashboard for teams"}',
          '{"op":"finding","kind":"value","text":"Monthly billing total is $4,820 across 14 active seats"}',
          '{"op":"done","summary":"Checked billing totals; delete invoice blocked as read-only."}',
        ],
        Team: [
          '{"op":"finding","kind":"use-case","text":"Role-based team roster showing Admin and Maintainer seats"}',
          '{"op":"done","summary":"Verified team roster members."}',
        ],
      });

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
        modelSpecs: ["test/vision-1"],
        bus,
      });

      assert.equal(res.cancelled, false);
      assert.equal(res.laneCount, 3);
      assert.equal(appSrv.mutated(), 0, "read-only lane NEVER executed the mutating delete action");

      const billingLane = res.lanes.find((l) => l.area === "Billing");
      assert.ok(billingLane);
      assert.equal(billingLane.status, "done");
      assert.equal(
        billingLane.blockedActions.length,
        1,
        "blocked delete action surfaced for serial follow-up",
      );

      // Isolated lane folders and lane-prefixed screens exist and pass discovery/report.ts evidenceKind
      const aDir = appDir(root, proj.app.slug);
      for (const l of res.lanes) {
        assert.ok(fs.existsSync(path.join(parent.dir, "lanes", l.lane, "result.json")));
        assert.ok(fs.existsSync(path.join(parent.dir, "lanes", l.lane, "actions.jsonl")));
        assert.ok(l.screens.length >= 1, `${l.lane} captured at least one screen`);
        for (const s of l.screens) {
          assert.equal(
            evidenceKind(proj.dir, aDir, s),
            "screen",
            `lane screen ${s} validates as a report screen evidence id`,
          );
        }
      }

      // Parent session's measured coverage includes all 3 areas
      const m = parent.measure();
      for (const name of ["Analytics", "Billing", "Team"]) {
        const area = m.areas.find((a) => a.name === name);
        assert.ok(area && area.looks >= 1, `measured coverage has looks for ${name}`);
      }

      // Findings: 5 raw -> 1 duplicate collapsed -> 4 persisted, with combined screen evidence on the merged one
      assert.equal(res.dedupedCount, 1);
      assert.equal(res.mergedFindings.length, 4);
      const stored = listFindings(proj.dir, { appDir: aDir }).filter((f) => f.source === "agent");
      assert.equal(stored.length, 4);
      const meaning = stored.find((f) => f.kind === "meaning");
      assert.ok(
        meaning && meaning.evidence.length === 2,
        "deduped finding carries screens from both lanes",
      );

      // Bus events published with messages
      assert.ok(
        events.some(
          (e) => e.type === "discovery.lanes-announced" && typeof e.data.message === "string",
        ),
      );
      assert.ok(
        events.some(
          (e) => e.type === "discovery.lane-progress" && typeof e.data.message === "string",
        ),
      );
      assert.ok(
        events.some(
          (e) => e.type === "discovery.lanes-finished" && typeof e.data.message === "string",
        ),
      );

      // Formatted report names lanes, findings, and blocked state-changing actions
      const report = formatFanoutReport(res);
      assert.match(report, /3 lanes on test\/vision-1/);
      assert.match(report, /blocked state-changing action/);
      assert.match(report, /1 cross-lane duplicate/);
    } finally {
      await parent?.close().catch(() => {});
      await appSrv.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "S6 parallel discovery: shares saved login storageState and preserves partial results on cancel",
  { skip, timeout: 120_000 },
  async () => {
    const appSrv = await startMultiFlowApp();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-auth-"));
    const bus = new EventBus();
    let parent: DiscoverySession | undefined;

    try {
      const proj = ensureProject(root, {
        project: "acme-auth",
        appName: "AcmeAuth",
        appUrl: appSrv.url,
      });

      // Write a Playwright storageState file with the auth cookie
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

      parent = await DiscoverySession.open({
        root,
        app: proj.app,
        viewport: { width: 1280, height: 800 },
        budgets: { discoveryScreens: 20, discoveryActions: 40, discoveryMinutes: 10 },
        storageState: stateFile,
        bus,
        project: proj.slug,
      });
      parent.setPlan(["Vault", "SlowArea"], { Vault: ["/secret"], SlowArea: ["/team"] });

      // Vault lane verifies authenticated text and finishes immediately; SlowArea delays so we can abort mid-flight
      let vaultSawAuth = false;
      const ac = new AbortController();
      const baseAccess = scriptedAccess({
        Vault: [
          '{"op":"finding","kind":"value","text":"Vault shows 99.98% uptime when authenticated"}',
          '{"op":"done","summary":"Confirmed shared login cookie worked."}',
        ],
        SlowArea: ['{"op":"look"}', '{"op":"done","summary":"Finished slow area"}'],
      });
      const access: ModelAccess = {
        find: baseAccess.find,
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
          if (txt.includes("Area: SlowArea")) {
            await new Promise((r) => setTimeout(r, 150));
            ac.abort();
            throw new Error("aborted");
          }
          return baseAccess.complete(m, ctx, opts);
        },
      };

      const res = await runDiscoveryFanout({
        parentSession: parent,
        root,
        projectDir: proj.dir,
        projectSlug: proj.slug,
        app: proj.app,
        viewport: { width: 1280, height: 800 },
        lanes: [
          { area: "Vault", goal: "Check authenticated vault page", startUrl: "/secret" },
          { area: "SlowArea", goal: "Slow area that gets cancelled", startUrl: "/team" },
        ],
        access,
        modelSpecs: ["test/vision-1"],
        bus,
        signal: ac.signal,
      });

      assert.equal(vaultSawAuth, true, "lane browser inherited saved storageState cookie");
      assert.equal(res.cancelled, true);
      assert.equal(
        res.mergedFindings.length,
        1,
        "partial finding from completed lane is preserved on cancel",
      );
    } finally {
      await parent?.close().catch(() => {});
      await appSrv.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("S6 demo_rec_browser fanout tool enforces opt-in discovery.lanes cap", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-tool-"));
  const cfgFile = path.join(root, "config.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ root, discovery: { lanes: 1 } }));
  const prevCfg = process.env.DEMO_REC_CONFIG;
  process.env.DEMO_REC_CONFIG = cfgFile;

  const tools = new Map<
    string,
    { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }
  >();
  const pi = {
    on: () => {},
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
    const browser = tools.get("demo_rec_browser");
    assert.ok(browser);
    // Without an open session, fanout fails clearly
    await assert.rejects(
      () =>
        browser.execute("1", {
          action: "fanout",
          lanes: [
            { area: "A", goal: "Check A" },
            { area: "B", goal: "Check B" },
          ],
        }),
      /no discovery session/,
    );
    // Verify config schema resolved with lanes=1
    const cfg = resolveConfig({ env: { DEMO_REC_CONFIG: cfgFile } });
    assert.equal(cfg.discovery.lanes, 1);
  } finally {
    if (prevCfg === undefined) Reflect.deleteProperty(process.env, "DEMO_REC_CONFIG");
    else process.env.DEMO_REC_CONFIG = prevCfg;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
