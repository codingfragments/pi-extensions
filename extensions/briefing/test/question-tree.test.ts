import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createBriefingExtension, formatFeedbackForModel } from "../index.ts";
import { loadConfig } from "../src/config.ts";
import { HubClient } from "../src/hub-client.ts";
import { BriefingHub } from "../src/hub.ts";
import {
  type BriefingSpec,
  ValidationError,
  summarizeFeedback,
  validateBriefingSpec,
} from "../src/schema.ts";
import {
  applyLlmExpansion,
  collectTreePath,
  expandTreeNodeWithPiModel,
  initDecisionTreeState,
  parseLlmTreeResponse,
  resolveSynthesisForNode,
} from "../src/tree-expander.ts";

function sampleTreeBriefing(
  mode: "dynamic" | "static" | "hybrid" = "hybrid",
  maxDepth = 4,
): BriefingSpec {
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
      maxDepth,
      rootId: "root",
      nodes: [
        {
          id: "root",
          title: "Auth Model",
          question: "Which auth approach fits best?",
          options: [
            { label: "OAuth2 PKCE", recommended: true, nextNodeId: "token-store" },
            { label: "API Keys", nextNodeId: "key-rotation" },
          ],
        },
        {
          id: "token-store",
          title: "Token Storage",
          question: "Where should tokens live?",
          options: [{ label: "OS Keychain", recommended: true }, { label: "Encrypted file" }],
        },
        {
          id: "key-rotation",
          title: "Key Rotation",
          question: "How often should API keys rotate?",
          options: [{ label: "Every 30 days", recommended: true }, { label: "On demand" }],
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

describe("Decision tree schema, cycle detection, and LLM parser", () => {
  it("validates specs, rejects broken references and static cycles, and counts only answered decisions", () => {
    const ok = validateBriefingSpec(sampleTreeBriefing());
    assert.equal(ok.decisionTree?.rootId, "root");
    assert.equal(ok.decisionTree?.nodes.length, 3);

    // Reject missing rootId
    const badRoot = sampleTreeBriefing();
    badRoot.decisionTree = {
      rootId: "missing-root",
      nodes: badRoot.decisionTree?.nodes ?? [],
    };
    assert.throws(() => validateBriefingSpec(badRoot), ValidationError);

    // Reject unknown nextNodeId
    const badNext = sampleTreeBriefing();
    if (badNext.decisionTree?.nodes[0].options) {
      badNext.decisionTree.nodes[0].options[0].nextNodeId = "does-not-exist";
    }
    assert.throws(() => validateBriefingSpec(badNext), ValidationError);

    // Reject static cycle (root -> token-store -> root)
    const cyclic = sampleTreeBriefing("static");
    if (cyclic.decisionTree?.nodes[1].options) {
      cyclic.decisionTree.nodes[1].options[0].nextNodeId = "root";
    }
    assert.throws(() => validateBriefingSpec(cyclic), /Static cycle detected/);

    // summarizeFeedback counts ONLY answered tree path steps
    const sumUntouched = summarizeFeedback({
      questions: [],
      annotations: [],
      notes: [],
      decisionTree: {
        activePath: [{ nodeId: "root", title: "Root", question: "Q?", selected: [], answer: "" }],
        exploredNodes: [],
      },
    });
    assert.doesNotMatch(sumUntouched, /tree decision/);
  });

  it("parses valid fenced JSON, rejects malformed/ambiguous LLM payloads, and exercises streamSimple adapter", async () => {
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

    // Reject empty object, wrong `done` type, and missing nextNode.question
    assert.throws(() => parseLlmTreeResponse("{}"), /must provide `nextNode`/);
    assert.throws(
      () => parseLlmTreeResponse(JSON.stringify({ done: "false" })),
      /must be a boolean/,
    );
    assert.throws(
      () =>
        parseLlmTreeResponse(JSON.stringify({ done: false, nextNode: { title: "Only title" } })),
      /requires non-empty `title` and `question`/,
    );

    // Real expandTreeNodeWithPiModel against stubbed modelRegistry.streamSimple
    let capturedReasoning: string | undefined;
    const fakeCtx = {
      model: { id: "fast-model", provider: "test" },
      modelRegistry: {
        streamSimple: (_model: unknown, _context: unknown, opts?: { reasoning?: string }) => {
          capturedReasoning = opts?.reasoning;
          return {
            result: async () => ({
              stopReason: "stop",
              content: [{ type: "text", text: fenced }],
            }),
          };
        },
      },
    } as unknown as ExtensionContext;

    const adapterRes = await expandTreeNodeWithPiModel(fakeCtx, {
      requestId: "r1",
      briefingId: "b1",
      briefingTitle: "T",
      briefingGoal: "G",
      maxDepth: 4,
      nodeId: "root",
      currentDepth: 0,
      activePath: [],
      currentNode: { id: "root", title: "Root", question: "Q?" },
      selected: ["OAuth2 PKCE"],
      answer: "",
      existingSiblingLabels: [],
    });
    assert.equal(capturedReasoning, "low");
    assert.equal(adapterRes.ok, true);
    assert.equal(adapterRes.nextNode?.title, "Refresh Rotation");

    // Branch synthesis isolation: a sibling branch without synthesis must NEVER inherit a sibling's synthesis!
    const spec = validateBriefingSpec(sampleTreeBriefing("dynamic"));
    const treeSpec = spec.decisionTree;
    assert.ok(treeSpec);
    const seedTree = initDecisionTreeState(treeSpec);
    const branchA = applyLlmExpansion(treeSpec, seedTree, "root", ["OAuth2 PKCE"], "", {
      ok: true,
      decisionSummary: "PKCE",
      synthesis: "Branch A synthesis only",
      done: false,
      nextNode: { title: "Child A", question: "QA?" },
    });
    const branchB = applyLlmExpansion(treeSpec, branchA.tree, "root", ["API Keys"], "", {
      ok: true,
      decisionSummary: "Keys",
      done: false,
      nextNode: { title: "Child B", question: "QB?" },
    });
    assert.equal(
      resolveSynthesisForNode(branchB.tree, branchA.nextNodeId),
      "Branch A synthesis only",
    );
    assert.equal(
      resolveSynthesisForNode(branchB.tree, branchB.nextNodeId),
      undefined,
      "Sibling without synthesis must not leak Branch A synthesis",
    );
  });
});

describe("Live Decision Tree expansion, ownership isolation, cancellation, concurrency, and static limits", () => {
  it("isolates expansion strictly to owning Pi session, keeps unscoped MCP offline, and supports multi-branch static trees & maxDepth", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-tree-iso-"));
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: false,
      treeExpandTimeoutMs: 500,
    });
    const { origin } = hub.meta;
    const config = loadConfig({ stateDir, hubUrl: origin, openBrowser: false, env: {} });

    const hostA = createMockPiForTree("pi-sess-A");
    const hostB = createMockPiForTree("pi-sess-B");
    let callsA = 0;
    let callsB = 0;

    // Also attach an unscoped non-expander SSE observer (no expand=1) to prove it never steals requests!
    const observerClient = new HubClient(config);
    let observerReady = false;
    const stopObserver = observerClient.subscribeEvents(undefined, () => {}, {
      onReady: () => {
        observerReady = true;
      },
    });

    try {
      // Wait for observer SSE to be connected
      const obsDeadline = Date.now() + 2_000;
      while (!observerReady && Date.now() < obsDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }

      // Connect two independent Pi sessions
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
        expandTreeNode: async (_ctx, req) => {
          callsA += 1;
          return {
            ok: true,
            decisionSummary: `A:${req.selected.join(",") || req.answer}`,
            synthesis: `Synthesis A (${req.selected.join(",") || req.answer})`,
            done: false,
            nextNode: {
              title: `A-child-${callsA}`,
              question: `A follow-up ${callsA}?`,
              options: [{ label: "A1" }, { label: "A2" }],
            },
          };
        },
      })(hostA.pi);

      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
        expandTreeNode: async (_ctx, req) => {
          callsB += 1;
          return {
            ok: true,
            decisionSummary: `B:${req.selected.join(",") || req.answer}`,
            synthesis: `Synthesis B (${req.selected.join(",") || req.answer})`,
            done: false,
            nextNode: {
              title: `B-child-${callsB}`,
              question: `B follow-up ${callsB}?`,
              options: [{ label: "B1" }, { label: "B2" }],
            },
          };
        },
      })(hostB.pi);

      await hostA.emit("session_start", { reason: "new" });
      await hostB.emit("session_start", { reason: "new" });

      const toolA = hostA.tools.get("brief_user") as {
        execute: (...args: unknown[]) => Promise<{ details: { briefingId: string } }>;
      };
      const toolB = hostB.tools.get("brief_user") as typeof toolA;

      const createdA = await toolA.execute(
        "ca",
        sampleTreeBriefing("dynamic"),
        undefined,
        undefined,
        hostA.ctx,
      );
      const createdB = await toolB.execute(
        "cb",
        sampleTreeBriefing("dynamic"),
        undefined,
        undefined,
        hostB.ctx,
      );
      await new Promise((r) => setTimeout(r, 120));

      // 1. Unscoped MCP briefing (no sessionId) MUST return mode="offline" without invoking Pi A or B!
      const mcpRec = hub.store.create(sampleTreeBriefing("dynamic"), { harness: "mcp" });
      const mcpRes = await fetch(`${origin}/api/briefings/${mcpRec.id}/tree/expand`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ nodeId: "root", selected: ["OAuth2 PKCE"], answer: "" }),
      });
      assert.equal(mcpRes.status, 200);
      const mcpData = (await mcpRes.json()) as { mode: string };
      assert.equal(mcpData.mode, "offline");
      assert.equal(callsA, 0);
      assert.equal(callsB, 0);

      // 2. Session A briefing expands ONLY via Session A; Session B ONLY via Session B!
      const resA1 = await fetch(
        `${origin}/api/briefings/${createdA.details.briefingId}/tree/expand`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ nodeId: "root", selected: ["OAuth2 PKCE"], answer: "SPA flow" }),
        },
      );
      assert.equal(resA1.status, 200);
      const dataA1 = (await resA1.json()) as {
        mode: string;
        nextNodeId: string;
        tree: Parameters<typeof collectTreePath>[0];
      };
      assert.equal(dataA1.mode, "llm");
      assert.equal(callsA, 1);
      assert.equal(callsB, 0);

      // Fork root in Session A with "API Keys" -> then revisit child 1 and verify Branch 1's historical decision & synthesis!
      const resA2 = await fetch(
        `${origin}/api/briefings/${createdA.details.briefingId}/tree/expand`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({
            nodeId: "root",
            selected: ["API Keys"],
            answer: "M2M flow",
            expectedTreeUpdatedAt: dataA1.tree.updatedAt,
          }),
        },
      );
      assert.equal(resA2.status, 200);
      const dataA2 = (await resA2.json()) as {
        nextNodeId: string;
        tree: Parameters<typeof collectTreePath>[0];
      };
      assert.equal(callsA, 2);

      // Reconstruct Branch 1 path: root MUST still reflect "OAuth2 PKCE" + "SPA flow" (NOT overwritten by "API Keys"!)
      const branch1Path = collectTreePath(dataA2.tree, dataA1.nextNodeId);
      assert.deepEqual(branch1Path[0].selected, ["OAuth2 PKCE"]);
      assert.equal(branch1Path[0].answer, "SPA flow");
      assert.match(resolveSynthesisForNode(dataA2.tree, dataA1.nextNodeId) ?? "", /OAuth2 PKCE/);

      const branch2Path = collectTreePath(dataA2.tree, dataA2.nextNodeId);
      assert.deepEqual(branch2Path[0].selected, ["API Keys"]);
      assert.equal(branch2Path[0].answer, "M2M flow");
      assert.match(resolveSynthesisForNode(dataA2.tree, dataA2.nextNodeId) ?? "", /API Keys/);

      // Session B expands via Session B only
      const resB = await fetch(
        `${origin}/api/briefings/${createdB.details.briefingId}/tree/expand`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ nodeId: "root", selected: ["API Keys"], answer: "" }),
        },
      );
      assert.equal(resB.status, 200);
      assert.equal(callsB, 1);

      // 3. Purely static tree forks to BOTH predefined branches (A -> token-store, B -> key-rotation) with ZERO SSE!
      const staticRec = hub.store.create(sampleTreeBriefing("static"), { harness: "mcp" });
      const st1 = (await (
        await fetch(`${origin}/api/briefings/${staticRec.id}/tree/expand`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ nodeId: "root", selected: ["OAuth2 PKCE"], answer: "" }),
        })
      ).json()) as { mode: string; nextNodeId: string };
      assert.equal(st1.mode, "static");
      assert.equal(st1.nextNodeId, "token-store");

      const st2 = (await (
        await fetch(`${origin}/api/briefings/${staticRec.id}/tree/expand`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ nodeId: "root", selected: ["API Keys"], answer: "" }),
        })
      ).json()) as { mode: string; nextNodeId: string; tree: { nodes: Record<string, unknown> } };
      assert.equal(st2.mode, "static");
      assert.equal(st2.nextNodeId, "key-rotation");
      assert.equal(Object.keys(st2.tree.nodes).length, 3);

      // 4. Static maxDepth: 1 enforces depth limit cleanly without creating children
      const depthRec = hub.store.create(sampleTreeBriefing("static", 1), { harness: "mcp" });
      const depthRes = (await (
        await fetch(`${origin}/api/briefings/${depthRec.id}/tree/expand`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ nodeId: "root", selected: ["OAuth2 PKCE"], answer: "" }),
        })
      ).json()) as { done: boolean; nextNodeId: string; tree: { nodes: Record<string, unknown> } };
      assert.equal(depthRes.done, true);
      assert.equal(depthRes.nextNodeId, "root");
      assert.equal(Object.keys(depthRes.tree.nodes).length, 1);

      // 5. Optimistic concurrency conflict (stale expectedTreeUpdatedAt returns 409 tree_conflict)
      const conflictRes = await fetch(
        `${origin}/api/briefings/${createdA.details.briefingId}/tree/expand`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({
            nodeId: "root",
            selected: ["OAuth2 PKCE"],
            answer: "stale",
            expectedTreeUpdatedAt: 1,
          }),
        },
      );
      assert.equal(conflictRes.status, 409);
      const conflictBody = (await conflictRes.json()) as { code?: string };
      assert.equal(conflictBody.code, "tree_conflict");
    } finally {
      stopObserver();
      await hostA.emit("session_shutdown");
      await hostB.emit("session_shutdown");
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("aborts the Pi model call when the browser cancels or hub times out, and formats feedback cleanly", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-tree-abort-"));
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: false,
      treeExpandTimeoutMs: 300,
    });
    const { origin } = hub.meta;
    const config = loadConfig({ stateDir, hubUrl: origin, openBrowser: false, env: {} });
    const host = createMockPiForTree("pi-abort-sess");

    let observedAborts = 0;
    try {
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
        expandTreeNode: async (_ctx, _req, signal) => {
          return await new Promise((resolve) => {
            const onAbort = () => {
              observedAborts += 1;
              resolve({ ok: false, error: "aborted" });
            };
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
          });
        },
      })(host.pi);

      await host.emit("session_start", { reason: "new" });
      const tool = host.tools.get("brief_user") as {
        execute: (...args: unknown[]) => Promise<{ details: { briefingId: string } }>;
      };
      const created = await tool.execute(
        "c-abort",
        sampleTreeBriefing("dynamic"),
        undefined,
        undefined,
        host.ctx,
      );
      const bid = created.details.briefingId;
      await new Promise((r) => setTimeout(r, 120));

      // 1. Client disconnects/aborts mid-expansion -> hub sends tree_expand_cancel -> Pi model signal aborts!
      const browserAbort = new AbortController();
      const abortReq = fetch(`${origin}/api/briefings/${bid}/tree/expand`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        signal: browserAbort.signal,
        body: JSON.stringify({ nodeId: "root", selected: ["OAuth2 PKCE"], answer: "" }),
      }).catch(() => {});
      await new Promise((r) => setTimeout(r, 60));
      browserAbort.abort();
      await abortReq;

      const deadline1 = Date.now() + 2_000;
      while (observedAborts < 1 && Date.now() < deadline1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(observedAborts, 1, "Browser cancel must propagate AbortSignal to Pi model call");

      // 2. Hub timeout (300ms) -> returns 504 AND propagates tree_expand_cancel to Pi!
      const timeoutRes = await fetch(`${origin}/api/briefings/${bid}/tree/expand`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ nodeId: "root", selected: ["API Keys"], answer: "" }),
      });
      assert.equal(timeoutRes.status, 504);

      const deadline2 = Date.now() + 2_000;
      while (observedAborts < 2 && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(observedAborts, 2, "Hub timeout must propagate AbortSignal to Pi model call");

      // Tree must remain untouched at 1 root node after both failed/cancelled expansions
      const recAfter = hub.store.get(bid);
      assert.equal(Object.keys(recAfter?.draft.decisionTree?.nodes ?? {}).length, 1);

      // Model feedback formatting marks unresolved steps cleanly
      const formatted = formatFeedbackForModel(bid, "Abort Spec", {
        questions: [],
        annotations: [],
        notes: [],
        decisionTree: {
          synthesis: "Partial brainstorm",
          activePath: [
            {
              nodeId: "root",
              title: "Auth Model",
              question: "Which auth approach?",
              selected: ["OAuth2 PKCE"],
              answer: "",
              decisionSummary: "OAuth2 PKCE",
            },
            {
              nodeId: "n-2",
              title: "Next Step",
              question: "Unanswered follow-up?",
              selected: [],
              answer: "",
            },
          ],
          exploredNodes: [],
        },
      });
      assert.match(formatted, /## Interactive Decision Tree/);
      assert.match(formatted, /\(unresolved\)/);
    } finally {
      await host.emit("session_shutdown");
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
