import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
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
            options: [
              { label: "Fast track", recommended: true },
              { label: "Phased rollout" },
            ],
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
      assert.deepEqual(names, ["await_briefing", "brief_user", "cancel_briefing", "get_briefing_result"]);

      // 1. brief_user returns link immediately
      const createdRes = await client.callTool({ name: "brief_user", arguments: sampleArgs("HTTP MCP 1") });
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
      const pending = JSON.parse((pendingRes.content as Array<{ text: string }>)[0].text) as { status: string };
      assert.equal(pending.status, "pending");

      // 3. await_briefing wakes when browser submits
      const awaitPromise = client.callTool({
        name: "await_briefing",
        arguments: { briefingId: created.briefingId, waitSeconds: 10 },
      });

      setTimeout(() => {
        hub.store.complete(created.briefingId, {
          questions: [{ question: "Which track?", section: "Decision", selected: ["Fast track"], answer: "" }],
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
      const created2Res = await client.callTool({ name: "brief_user", arguments: sampleArgs("HTTP MCP 2") });
      const created2 = JSON.parse((created2Res.content as Array<{ text: string }>)[0].text) as { briefingId: string };
      const cancelRes = await client.callTool({
        name: "cancel_briefing",
        arguments: { briefingId: created2.briefingId },
      });
      const cancelled = JSON.parse((cancelRes.content as Array<{ text: string }>)[0].text) as { status: string };
      assert.equal(cancelled.status, "cancelled");
    } finally {
      await client.close();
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
      const createdRes = await client.callTool({ name: "brief_user", arguments: sampleArgs("Stdio MCP") });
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
        questions: [{ question: "Which track?", section: "Decision", selected: ["Phased rollout"], answer: "" }],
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
});
