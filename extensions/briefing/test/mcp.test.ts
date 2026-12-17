import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { BriefingHub } from "../src/hub.ts";
import { matchClientProfile, resolveHoldStrategy } from "../src/mcp-server.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const MCP_BIN = join(TEST_DIR, "..", "bin", "briefing-mcp");

function sampleArgs(title = "MCP Briefing") {
  return {
    title,
    goal: "Verify MCP end-to-end flow.",
    chunks: [
      {
        title: "Decision",
        mainPoint: "Pick a deployment track.",
        questions: [
          {
            question: "Which track?",
            options: [{ label: "Fast track", recommended: true }, { label: "Phased rollout" }],
          },
        ],
      },
    ],
  };
}

describe("MCP client hold profiles", () => {
  it("resolves Codex elicitation, Claude Code progress, and fallback profiles", () => {
    assert.equal(matchClientProfile("codex-cli").name, "codex");
    assert.equal(matchClientProfile("claude-code").name, "claude-code");
    assert.equal(matchClientProfile("Claude Desktop Cowork").name, "claude-cowork");
    assert.equal(matchClientProfile("antithesis-agent").name, "default");

    const codexWithElicit = resolveHoldStrategy({
      clientName: "codex-cli",
      supportsElicitation: true,
    });
    assert.equal(codexWithElicit.hold, "elicitation");
    assert.equal(codexWithElicit.maxWaitSecs, 14_400);

    const codexWithoutElicit = resolveHoldStrategy({
      clientName: "codex-cli",
      supportsElicitation: false,
    });
    assert.equal(codexWithoutElicit.hold, "progress");
    assert.equal(codexWithoutElicit.maxWaitSecs, 280);

    const claude = resolveHoldStrategy({
      clientName: "claude-code",
      supportsElicitation: false,
    });
    assert.equal(claude.hold, "progress");
    assert.equal(claude.maxWaitSecs, 86_400);

    // Caller-provided waitSeconds must be clamped to client's safe ceiling!
    const cowClamped = resolveHoldStrategy({
      clientName: "Claude Desktop Cowork",
      supportsElicitation: false,
      requestedWaitSecs: 3600,
    });
    assert.equal(cowClamped.maxWaitSecs, 50);

    const cowShorter = resolveHoldStrategy({
      clientName: "Claude Desktop Cowork",
      supportsElicitation: false,
      requestedWaitSecs: 15,
    });
    assert.equal(cowShorter.maxWaitSecs, 15);
  });
});

describe("Streamable HTTP MCP (/mcp) integration", () => {
  it("supports brief_user, get_briefing_result, await_briefing, and cancel_briefing", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-mcp-http-"));
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: true,
    });

    const client = new Client({ name: "claude-code", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${hub.meta.origin}/mcp`));

    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        "await_briefing",
        "brief_user",
        "cancel_briefing",
        "get_briefing_result",
      ]);

      // 1. brief_user returns link immediately
      const createdRes = await client.callTool({
        name: "brief_user",
        arguments: sampleArgs("HTTP MCP 1"),
      });
      const created = JSON.parse((createdRes.content as Array<{ text: string }>)[0].text) as {
        briefingId: string;
        url: string;
        status: string;
      };
      assert.equal(created.status, "active");
      assert.ok(created.url.includes(created.briefingId));

      // 2. Non-blocking get_briefing_result shows pending
      const pendingRes = await client.callTool({
        name: "get_briefing_result",
        arguments: { briefingId: created.briefingId },
      });
      const pending = JSON.parse((pendingRes.content as Array<{ text: string }>)[0].text) as {
        status: string;
      };
      assert.equal(pending.status, "pending");

      // 3. await_briefing wakes when browser submits
      const awaitPromise = client.callTool({
        name: "await_briefing",
        arguments: { briefingId: created.briefingId, waitSeconds: 10 },
      });

      setTimeout(() => {
        hub.store.complete(created.briefingId, {
          questions: [
            { question: "Which track?", section: "Decision", selected: ["Fast track"], answer: "" },
          ],
          annotations: [],
          notes: ["Approved over HTTP MCP"],
        });
      }, 60);

      const awaitedRes = await awaitPromise;
      const awaited = JSON.parse((awaitedRes.content as Array<{ text: string }>)[0].text) as {
        status: string;
        feedback: { notes: string[] };
      };
      assert.equal(awaited.status, "completed");
      assert.equal(awaited.feedback.notes[0], "Approved over HTTP MCP");

      // 4. cancel_briefing cancels an active briefing
      const created2Res = await client.callTool({
        name: "brief_user",
        arguments: sampleArgs("HTTP MCP 2"),
      });
      const created2 = JSON.parse((created2Res.content as Array<{ text: string }>)[0].text) as {
        briefingId: string;
      };
      const cancelRes = await client.callTool({
        name: "cancel_briefing",
        arguments: { briefingId: created2.briefingId },
      });
      const cancelled = JSON.parse((cancelRes.content as Array<{ text: string }>)[0].text) as {
        status: string;
      };
      assert.equal(cancelled.status, "cancelled");

      // 5. Protocol compliance: missing session ID returns 400; unknown/stale session ID returns 404
      const missingSidRes = await fetch(`${hub.meta.origin}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} }),
      });
      assert.equal(missingSidRes.status, 400);

      const staleSidRes = await fetch(`${hub.meta.origin}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "mcp-session-id": "stale-session-id" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 100, method: "tools/list", params: {} }),
      });
      assert.equal(staleSidRes.status, 404);
    } finally {
      await client.close();
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("handles Codex form elicitation (browser-first completion and decline-to-cancel) and idle exit after abandoned HTTP session", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-mcp-elicit-"));
    let idleExited = false;
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: true,
      onDemand: true,
      idleExitMs: 350,
      onIdleShutdown: () => {
        idleExited = true;
      },
    });

    const codexClient = new Client(
      { name: "codex-cli", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    let elicitCount = 0;
    let elicitAction: "accept" | "decline" = "decline";
    codexClient.setRequestHandler(ElicitRequestSchema, async () => {
      elicitCount += 1;
      if (elicitAction === "decline") {
        return { action: "decline" };
      }
      await new Promise((r) => setTimeout(r, 200));
      return { action: "accept", content: { submitted: true } };
    });

    const transport = new StreamableHTTPClientTransport(new URL(`${hub.meta.origin}/mcp`));
    try {
      await codexClient.connect(transport);

      // Decline elicitation -> cancels the briefing cleanly
      const c1 = JSON.parse(
        (
          (
            await codexClient.callTool({
              name: "brief_user",
              arguments: sampleArgs("Elicit Decline"),
            })
          ).content as Array<{ text: string }>
        )[0].text,
      ) as { briefingId: string };
      elicitAction = "decline";
      const r1 = JSON.parse(
        (
          (
            await codexClient.callTool({
              name: "await_briefing",
              arguments: { briefingId: c1.briefingId },
            })
          ).content as Array<{ text: string }>
        )[0].text,
      ) as { status: string };
      assert.equal(r1.status, "cancelled");
      assert.ok(elicitCount >= 1);

      // Browser-first completion while elicitation is pending -> returns completed feedback immediately
      const c2 = JSON.parse(
        (
          (
            await codexClient.callTool({
              name: "brief_user",
              arguments: sampleArgs("Elicit Browser First"),
            })
          ).content as Array<{ text: string }>
        )[0].text,
      ) as { briefingId: string };
      elicitAction = "accept";
      const waitP = codexClient.callTool({
        name: "await_briefing",
        arguments: { briefingId: c2.briefingId },
      });
      setTimeout(() => {
        hub.store.complete(c2.briefingId, {
          questions: [
            {
              question: "Which track?",
              section: "Decision",
              selected: ["Fast track"],
              answer: "Browser won",
            },
          ],
          annotations: [],
          notes: ["Submitted in browser"],
        });
      }, 40);
      const r2 = JSON.parse(((await waitP).content as Array<{ text: string }>)[0].text) as {
        status: string;
        feedback: { notes: string[] };
      };
      assert.equal(r2.status, "completed");
      assert.equal(r2.feedback.notes[0], "Submitted in browser");

      // Close client WITHOUT calling terminateSession() (abandoned session) -> on-demand daemon must still idle-exit!
      await codexClient.close();
      const deadline = Date.now() + 2_500;
      while (!idleExited && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(idleExited, true);
    } finally {
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("Stdio MCP (bin/briefing-mcp) integration", () => {
  it("connects over stdio to a live hub and delivers submitted feedback", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-mcp-stdio-"));
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: false,
    });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MCP_BIN],
      env: {
        ...process.env,
        BRIEFING_HUB: hub.meta.origin,
        BRIEFING_OPEN: "false",
        CLAUDE_CODE_SESSION_ID: "claude-sess-42",
      },
    });
    const client = new Client({ name: "claude-code", version: "1.0.0" });

    try {
      await client.connect(transport);
      const createdRes = await client.callTool({
        name: "brief_user",
        arguments: sampleArgs("Stdio MCP"),
      });
      const created = JSON.parse((createdRes.content as Array<{ text: string }>)[0].text) as {
        briefingId: string;
        status: string;
      };
      assert.equal(created.status, "active");

      // Session ID should be tagged on the hub
      const stored = hub.store.get(created.briefingId);
      assert.equal(stored?.sessionId, "claude-sess-42");

      // Submit directly and read back via get_briefing_result
      hub.store.complete(created.briefingId, {
        questions: [
          {
            question: "Which track?",
            section: "Decision",
            selected: ["Phased rollout"],
            answer: "",
          },
        ],
        annotations: [],
        notes: ["Stdio OK"],
      });

      const fetchedRes = await client.callTool({
        name: "get_briefing_result",
        arguments: { briefingId: created.briefingId },
      });
      const fetched = JSON.parse((fetchedRes.content as Array<{ text: string }>)[0].text) as {
        status: string;
        feedback: { notes: string[] };
      };
      assert.equal(fetched.status, "completed");
      assert.equal(fetched.feedback.notes[0], "Stdio OK");
    } finally {
      await client.close();
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("enforces strict wait deadline against a stalled HTTP wait endpoint", async () => {
    const { createServer } = await import("node:http");
    const { HubClient } = await import("../src/hub-client.ts");
    const { loadConfig } = await import("../src/config.ts");

    // Deliberately stalled server that never finishes /wait
    const stalled = createServer((_req, _res) => {
      // Hold connection open indefinitely
    });
    await new Promise<void>((resolve) => stalled.listen(0, "127.0.0.1", () => resolve()));
    const addr = stalled.address();
    assert.ok(addr && typeof addr !== "string");
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-stalled-"));
    try {
      const client = new HubClient(
        loadConfig({
          stateDir,
          hubUrl: `http://127.0.0.1:${addr.port}`,
          openBrowser: false,
          env: {},
        }),
      );
      const t0 = Date.now();
      const outcome = await client.wait("any-id-1234567890", 250);
      const elapsed = Date.now() - t0;
      assert.equal(outcome.status, "pending");
      assert.ok(elapsed < 1_000, `Expected bounded wait (<1000ms), got ${elapsed}ms`);

      // Hub discovery failures (e.g. incompatible hub protocol) must propagate, never silently become pending
      const failingClient = new HubClient(loadConfig({ stateDir, openBrowser: false, env: {} }));
      failingClient.ensureHub = async () => {
        throw new Error("Running briefing hub protocol 2.0.0 is incompatible");
      };
      await assert.rejects(() => failingClient.wait("any-id-1234567890", 500), /incompatible/);
    } finally {
      stalled.closeAllConnections?.();
      await new Promise<void>((resolve) => stalled.close(() => resolve()));
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
