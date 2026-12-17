import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { HubClient } from "../src/hub-client.ts";
import { BriefingHub } from "../src/hub.ts";
import type { BriefingSpec } from "../src/schema.ts";

function minimalSpec(title = "Hub Test"): BriefingSpec {
  return {
    title,
    goal: "Verify hub HTTP, security headers, media, and SSE push.",
    chunks: [
      {
        title: "Overview",
        mainPoint: "Single chunk for hub test.",
        questions: [
          {
            question: "Proceed?",
            options: [{ label: "Yes", recommended: true }, { label: "No" }],
          },
        ],
      },
    ],
  };
}

function rawHttpGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: "127.0.0.1", port, path, method: "GET", headers },
      (res) => {
        let body = "";
        res.on("data", (d) => {
          body += d;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("BriefingHub HTTP, security, lockfile, and SSE isolation", () => {
  it("enforces Host/Origin/CSP, serves offline assets, isolates SSE by sessionId, and guards lockfile", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-hub-"));
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: false,
    });

    try {
      const { origin, port, controlSecret } = hub.meta;

      // Second hub on same stateDir must refuse due to live lockfile
      await assert.rejects(
        () => BriefingHub.start({ stateDir, bind: "127.0.0.1", port: 0 }),
        /already running/,
      );

      // DNS rebinding defense: bad Host header rejected with 403
      const badHost = await rawHttpGet(port, "/healthz", { Host: "evil.example.com" });
      assert.equal(badHost.status, 403);

      // Valid healthz
      const healthRes = await fetch(`${origin}/healthz`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { ok: boolean; instanceId: string };
      assert.equal(health.ok, true);
      assert.equal(health.instanceId, hub.meta.instanceId);

      // Bundled offline assets serve cleanly
      for (const asset of [
        "page.css",
        "page.js",
        "marked.min.js",
        "purify.min.js",
        "highlight.min.js",
        "mermaid.min.js",
        "vega.min.js",
        "vega-lite.min.js",
        "vega-embed.min.js",
      ]) {
        const res = await fetch(`${origin}/assets/${asset}`);
        assert.equal(res.status, 200, `Asset ${asset} should return 200`);
      }

      // Create briefing with local image attachment
      const pngData = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
      const createRes = await fetch(`${origin}/agent/briefings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          spec: minimalSpec("Session A Briefing"),
          sessionId: "sess-A",
          harness: "pi",
          attachments: [{ name: "0123456789abcdef.png", mime: "image/png", base64: pngData }],
        }),
      });
      assert.equal(createRes.status, 201);
      const createdA = (await createRes.json()) as { briefingId: string; url: string };

      // SPA page has strict per-request CSP nonce without unsafe-eval
      const pageRes = await fetch(createdA.url);
      assert.equal(pageRes.status, 200);
      const csp = pageRes.headers.get("content-security-policy") ?? "";
      assert.match(csp, /script-src 'self' 'nonce-/);
      assert.doesNotMatch(csp, /unsafe-eval/);

      // Staged media attachment serves cleanly
      const mediaRes = await fetch(
        `${origin}/briefing/${createdA.briefingId}/media/0123456789abcdef.png`,
      );
      assert.equal(mediaRes.status, 200);
      assert.equal(mediaRes.headers.get("content-type"), "image/png");

      // CSRF defense: /api write without matching Origin rejected with 403
      const badOriginRes = await fetch(`${origin}/api/briefings/${createdA.briefingId}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://attacker.example" },
        body: JSON.stringify({ questions: [], annotations: [], notes: [] }),
      });
      assert.equal(badOriginRes.status, 403);

      // Subscribe two separate SSE clients (sess-A and sess-B)
      const client = new HubClient(
        loadConfig({ stateDir, hubUrl: origin, openBrowser: false, env: {} }),
      );
      const eventsA: string[] = [];
      const eventsB: string[] = [];
      const stopA = client.subscribeEvents("sess-A", (ev) =>
        eventsA.push(`${ev.type}:${ev.briefingId}`),
      );
      const stopB = client.subscribeEvents("sess-B", (ev) =>
        eventsB.push(`${ev.type}:${ev.briefingId}`),
      );

      await new Promise((r) => setTimeout(r, 120));

      try {
        // Complete Session A's briefing via browser API with valid Origin
        const completeRes = await fetch(`${origin}/api/briefings/${createdA.briefingId}/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({
            questions: [
              { question: "Proceed?", section: "Overview", selected: ["Yes"], answer: "Go" },
            ],
            annotations: [],
            notes: ["Approved"],
          }),
        });
        assert.equal(completeRes.status, 200);

        // Second submission rejected with 409
        const dupRes = await fetch(`${origin}/api/briefings/${createdA.briefingId}/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({
            questions: [
              { question: "Proceed?", section: "Overview", selected: ["Yes"], answer: "Go" },
            ],
            annotations: [],
            notes: [],
          }),
        });
        assert.equal(dupRes.status, 409);

        // Wait briefly for SSE delivery
        await new Promise((r) => setTimeout(r, 120));
        assert.deepEqual(eventsA, [`completed:${createdA.briefingId}`]);
        assert.deepEqual(eventsB, []);
      } finally {
        stopA();
        stopB();
      }

      // Control shutdown rejects wrong secret
      const badSecret = await fetch(`${origin}/control/shutdown`, {
        method: "POST",
        headers: { "X-Briefing-Secret": "wrong-secret" },
      });
      assert.equal(badSecret.status, 403);

      // Control shutdown accepts valid secret
      const goodSecret = await fetch(`${origin}/control/shutdown`, {
        method: "POST",
        headers: { "X-Briefing-Secret": controlSecret },
      });
      assert.equal(goodSecret.status, 200);
      await new Promise((r) => setTimeout(r, 80));
    } finally {
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("auto-exits on idle when running in onDemand mode", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-idle-"));
    let exited = false;
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      onDemand: true,
      idleExitMs: 300,
      onIdleShutdown: () => {
        exited = true;
      },
    });
    try {
      const deadline = Date.now() + 2_500;
      while (!exited && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(exited, true);
    } finally {
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("spawns an on-demand detached hub daemon automatically via HubClient and shuts it down cleanly", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-daemon-"));
    const cfg = loadConfig({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      openBrowser: false,
      idleExitMs: 5_000,
      env: {},
    });
    const client = new HubClient(cfg);
    try {
      const origin = await client.ensureHub();
      assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

      const created = await client.create(minimalSpec("Daemon Test"), {
        sessionId: "daemon-sess",
        harness: "cli",
        openBrowser: false,
      });
      assert.equal(created.status, "active");

      const list = await client.list({ sessionId: "daemon-sess" });
      assert.equal(list.length, 1);
      assert.equal(list[0].briefingId, created.briefingId);

      // Cancel and shut down the spawned daemon via its control secret
      await client.cancel(created.briefingId);
      const { readFileSync } = await import("node:fs");
      const meta = JSON.parse(readFileSync(join(stateDir, ".hub.json"), "utf8")) as {
        controlSecret: string;
        origin: string;
      };
      const shutdownRes = await fetch(`${meta.origin}/control/shutdown`, {
        method: "POST",
        headers: { "X-Briefing-Secret": meta.controlSecret },
      });
      assert.equal(shutdownRes.status, 200);
      await new Promise((r) => setTimeout(r, 150));
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
