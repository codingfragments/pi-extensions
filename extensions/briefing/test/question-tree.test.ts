import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createBriefingExtension, formatFeedbackForModel } from "../index.ts";
import { loadConfig } from "../src/config.ts";
import { HubClient } from "../src/hub-client.ts";
import { BriefingHub } from "../src/hub.ts";
import { type BriefingSpec, ValidationError, validateBriefingSpec } from "../src/schema.ts";
import { parseLlmTreeResponse } from "../src/tree-expander.ts";

function sampleTreeBriefing(mode: "dynamic" | "static" | "hybrid" = "hybrid"): BriefingSpec {
  return {
    title: "Brainstorm Tree Spec",
    goal: "Decide authentication & storage architecture interactively.",
    chunks: [
      {
        title: "Context",
        mainPoint: "Set up the constraints before entering the interactive decision tree.",
      },
    ],
    decisionTree: {
      title: "Architecture Brainstorm",
      goal: "Walk through dependent auth and storage decisions.",
      mode,
      maxDepth: 4,
      rootId: "root",
      nodes: [
        {
          id: "root",
          title: "Auth Model",
          question: "Which auth approach fits best?",
          options: [
            { label: "OAuth2 PKCE", recommended: true, nextNodeId: "token-store" },
            { label: "API Keys" },
          ],
        },
        {
          id: "token-store",
          title: "Token Storage",
          question: "Where should tokens live?",
          options: [{ label: "OS Keychain", recommended: true }, { label: "Encrypted file" }],
        },
      ],
    },
  };
}

function createMockPiForTree(sessionId: string) {
  const events = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const tools = new Map<string, Record<string, unknown>>();
  const entries: SessionEntry[] = [];
  const sentMessages: Array<{ message: unknown; options?: unknown }> = [];

  const ctx = {
    hasUI: true,
    mode: "tui",
    cwd: process.cwd(),
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => entries,
    },
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {},
    },
  };

  const pi = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      const list = events.get(event) ?? [];
      list.push(handler);
      events.set(event, list);
    },
    registerTool(def: Record<string, unknown>) {
      tools.set(String(def.name), def);
    },
    registerCommand() {},
    registerMessageRenderer() {},
    appendEntry(customType: string, data?: unknown) {
      entries.push({
        type: "custom",
        id: `e-${entries.length}`,
        parentId: null,
        timestamp: new Date().toISOString(),
        customType,
        data,
      } as SessionEntry);
    },
    sendMessage(message: unknown, options?: unknown) {
      sentMessages.push({ message, options });
    },
    sendUserMessage() {},
  } as unknown as ExtensionAPI;

  async function emit(event: string, payload: unknown = {}) {
    for (const h of events.get(event) ?? []) {
      await h(payload, ctx);
    }
  }

  return { pi, ctx, tools, entries, sentMessages, emit };
}

describe("Decision tree schema and LLM response parsing", () => {
  it("validates decisionTree specs and rejects broken rootId/nextNodeId references", () => {
    const ok = validateBriefingSpec(sampleTreeBriefing());
    assert.equal(ok.decisionTree?.rootId, "root");
    assert.equal(ok.decisionTree?.nodes.length, 2);

    const badRoot = sampleTreeBriefing();
    badRoot.decisionTree = {
      rootId: "missing-root",
      nodes: badRoot.decisionTree?.nodes ?? [],
    };
    assert.throws(() => validateBriefingSpec(badRoot), ValidationError);

    const badNext = sampleTreeBriefing();
    if (badNext.decisionTree?.nodes[0].options) {
      badNext.decisionTree.nodes[0].options[0].nextNodeId = "does-not-exist";
    }
    assert.throws(() => validateBriefingSpec(badNext), ValidationError);
  });

  it("parses fenced JSON LLM expansion payloads and clamps/validates options", () => {
    const fenced = [
      "```json",
      JSON.stringify({
        decisionSummary: "Use PKCE with short-lived access tokens",
        synthesis: "OAuth2 PKCE selected; next decide refresh token storage.",
        done: false,
        nextNode: {
          title: "Refresh Rotation",
          question: "Should refresh tokens rotate on every use?",
          options: [
            { label: "Rotate every use", recommended: true, tradeoffs: ["Best replay protection"] },
            { label: "Sliding expiry" },
          ],
        },
      }),
      "```",
    ].join("\n");

    const parsed = parseLlmTreeResponse(fenced);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.done, false);
    assert.equal(parsed.nextNode?.title, "Refresh Rotation");
    assert.equal(parsed.nextNode?.options?.length, 2);
  });
});

describe("Live Decision Tree expansion (Hub <-> SSE <-> Pi) & fallbacks", () => {
  it("expands dynamically via Pi SSE, supports backtracking/forking, handles static & offline fallbacks, and formats feedback", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-tree-"));
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: false,
      treeExpandTimeoutMs: 400,
    });

    const config = loadConfig({ stateDir, hubUrl: hub.meta.origin, openBrowser: false, env: {} });
    const host = createMockPiForTree("tree-sess-1");
    let expandCalls = 0;

    try {
      const { origin } = hub.meta;

      // 1. Offline/static fallback BEFORE any Pi SSE connects
      const offlineRec = hub.store.create(sampleTreeBriefing("hybrid"), {
        sessionId: "offline-sess",
        harness: "mcp",
      });

      // CSRF defense: bad Origin rejected with 403
      const badOrigin = await fetch(`${origin}/api/briefings/${offlineRec.id}/tree/expand`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ nodeId: "root", selected: ["OAuth2 PKCE"], answer: "" }),
      });
      assert.equal(badOrigin.status, 403);

      // Static nextNodeId works cleanly even offline (MCP!)
      const staticRes = await fetch(`${origin}/api/briefings/${offlineRec.id}/tree/expand`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ nodeId: "root", selected: ["OAuth2 PKCE"], answer: "" }),
      });
      assert.equal(staticRes.status, 200);
      const staticData = (await staticRes.json()) as { mode: string; nextNodeId: string };
      assert.equal(staticData.mode, "static");
      assert.equal(staticData.nextNodeId, "token-store");

      // Dynamic path with NO live Pi session returns graceful mode="offline" (saves answer cleanly)
      const offRes = await fetch(`${origin}/api/briefings/${offlineRec.id}/tree/expand`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ nodeId: "token-store", selected: ["OS Keychain"], answer: "" }),
      });
      assert.equal(offRes.status, 200);
      const offData = (await offRes.json()) as { mode: string; notice?: string };
      assert.equal(offData.mode, "offline");
      assert.ok(offData.notice);

      // 2. Live Pi SSE dynamic expansion + backtracking + forking
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
        expandTreeNode: async (_ctx, req) => {
          expandCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          return {
            ok: true,
            decisionSummary: `Chose ${req.selected.join(", ") || req.answer}`,
            synthesis: `Branch #${expandCalls}: ${req.selected.join(", ") || req.answer}`,
            done: false,
            nextNode: {
              title: `Follow-up #${expandCalls}`,
              question: `Next question after ${req.selected.join(", ") || req.answer}?`,
              options: [{ label: "Continue A", recommended: true }, { label: "Continue B" }],
            },
          };
        },
      })(host.pi);

      await host.emit("session_start", { reason: "new" });
      const tool = host.tools.get("brief_user") as {
        execute: (...args: unknown[]) => Promise<{ details: { briefingId: string } }>;
      };
      const created = await tool.execute(
        "c-tree",
        sampleTreeBriefing("dynamic"),
        undefined,
        undefined,
        host.ctx,
      );
      const bid = created.details.briefingId;

      // Allow SSE subscription to establish
      await new Promise((r) => setTimeout(r, 120));

      // Expand root dynamically via Pi
      const dyn1Res = await fetch(`${origin}/api/briefings/${bid}/tree/expand`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ nodeId: "root", selected: ["OAuth2 PKCE"], answer: "SPA client" }),
      });
      assert.equal(dyn1Res.status, 200);
      const dyn1 = (await dyn1Res.json()) as {
        mode: string;
        nextNodeId: string;
        tree: { nodes: Record<string, unknown>; edges: Array<unknown>; synthesis?: string };
      };
      assert.equal(dyn1.mode, "llm");
      assert.equal(Object.keys(dyn1.tree.nodes).length, 2);
      assert.equal(dyn1.tree.edges.length, 1);
      assert.match(dyn1.tree.synthesis ?? "", /Branch #1/);

      // Backtrack to root and FORK a second branch with "API Keys" -> preserves BOTH branches!
      const dyn2Res = await fetch(`${origin}/api/briefings/${bid}/tree/expand`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({
          nodeId: "root",
          selected: ["API Keys"],
          answer: "Machine-to-machine",
          forceFork: true,
        }),
      });
      assert.equal(dyn2Res.status, 200);
      const dyn2 = (await dyn2Res.json()) as {
        mode: string;
        nextNodeId: string;
        tree: { nodes: Record<string, unknown>; edges: Array<unknown> };
      };
      assert.equal(dyn2.mode, "llm");
      assert.equal(Object.keys(dyn2.tree.nodes).length, 3);
      assert.equal(dyn2.tree.edges.length, 2);
      assert.notEqual(dyn2.nextNodeId, dyn1.nextNodeId);
      assert.equal(expandCalls, 2);

      // Format model feedback includes Decision Tree section, synthesis, chosen path, and alternate branches
      const formatted = formatFeedbackForModel(bid, "Brainstorm Tree Spec", {
        questions: [],
        annotations: [],
        notes: [],
        decisionTree: {
          synthesis: "API Keys chosen for M2M.",
          activePath: [
            {
              nodeId: "root",
              title: "Auth Model",
              question: "Which auth approach fits best?",
              selected: ["API Keys"],
              answer: "Machine-to-machine",
              decisionSummary: "Chose API Keys",
            },
          ],
          exploredNodes: [
            {
              nodeId: "root",
              title: "Auth Model",
              question: "Which auth approach fits best?",
              selected: ["API Keys"],
              answer: "Machine-to-machine",
              status: "answered",
            },
            {
              nodeId: "n-alt",
              parentId: "root",
              branchLabel: "OAuth2 PKCE",
              title: "Follow-up #1",
              question: "Next question?",
              selected: ["Continue A"],
              answer: "",
              status: "answered",
            },
          ],
        },
      });
      assert.match(formatted, /## Interactive Decision Tree/);
      assert.match(formatted, /API Keys chosen for M2M/);
      assert.match(formatted, /### Alternate Explored Branches/);
    } finally {
      await host.emit("session_shutdown");
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
