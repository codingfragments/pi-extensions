import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  CANCELLED_MESSAGE_TYPE,
  COMMAND_PROMPT_SECTION,
  FEEDBACK_MESSAGE_TYPE,
  createBriefingExtension,
  pendingBriefingsFromEntries,
} from "../index.ts";
import { loadConfig } from "../src/config.ts";
import { HubClient } from "../src/hub-client.ts";
import { BriefingHub } from "../src/hub.ts";

type RecordedSentMessage = {
  message: { customType: string; content: string; display?: boolean; details?: unknown };
  options?: { triggerTurn?: boolean; deliverAs?: string };
};

function createMockPiHost(
  sessionId: string,
  initialEntries: SessionEntry[] = [],
  options: { persistSentMessages?: boolean } = {},
) {
  const persistSentMessages = options.persistSentMessages ?? true;
  const events = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const tools = new Map<string, Record<string, unknown>>();
  const commands = new Map<
    string,
    { description: string; handler: (args: string, ctx: unknown) => Promise<void> }
  >();
  const renderers = new Map<string, unknown>();
  const entries: SessionEntry[] = [...initialEntries];
  const sentMessages: RecordedSentMessage[] = [];
  const sentUserMessages: string[] = [];
  const notifications: Array<{ msg: string; level: string }> = [];
  const statuses = new Map<string, string | undefined>();
  const widgets = new Map<string, string[] | undefined>();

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
      notify: (msg: string, level = "info") => notifications.push({ msg, level }),
      setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
      setWidget: (key: string, lines: string[] | undefined) => widgets.set(key, lines),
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
    registerCommand(
      name: string,
      def: { description: string; handler: (args: string, ctx: unknown) => Promise<void> },
    ) {
      commands.set(name, def);
    },
    registerMessageRenderer(customType: string, renderer: unknown) {
      renderers.set(customType, renderer);
    },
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
    sendMessage(
      message: RecordedSentMessage["message"],
      msgOptions?: RecordedSentMessage["options"],
    ) {
      sentMessages.push({ message, options: msgOptions });
      if (persistSentMessages) {
        entries.push({
          type: "custom_message",
          id: `m-${entries.length}`,
          parentId: null,
          timestamp: new Date().toISOString(),
          customType: message.customType,
          content: message.content,
          display: Boolean(message.display),
          details: message.details,
        } as unknown as SessionEntry);
      }
    },
    sendUserMessage(text: string) {
      sentUserMessages.push(text);
    },
  } as unknown as ExtensionAPI;

  async function emit(event: string, payload: unknown = {}) {
    for (const handler of events.get(event) ?? []) {
      await handler(payload, ctx);
    }
  }

  return {
    pi,
    ctx,
    tools,
    commands,
    renderers,
    entries,
    sentMessages,
    sentUserMessages,
    notifications,
    statuses,
    widgets,
    emit,
  };
}

function sampleBriefingInput(title = "Non-Blocking Demo") {
  return {
    title,
    goal: "Test Pi extension non-blocking wakeup.",
    chunks: [
      {
        title: "Chunk 1",
        mainPoint: "Pi remains interactive while this briefing is open.",
        questions: [
          {
            question: "Approve?",
            options: [{ label: "Yes", recommended: true }, { label: "No" }],
          },
        ],
      },
    ],
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Pi non-blocking briefing extension", () => {
  it("returns immediately from brief_user, shows status/widget, wakes Pi on submit, and isolates parallel sessions", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-pi-"));
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: false,
    });

    const config = loadConfig({ stateDir, hubUrl: hub.meta.origin, openBrowser: false, env: {} });
    const hostA = createMockPiHost("pi-sess-A");
    const hostB = createMockPiHost("pi-sess-B");

    try {
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
      })(hostA.pi);
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
      })(hostB.pi);

      await hostA.emit("session_start", { reason: "new" });
      await hostB.emit("session_start", { reason: "new" });

      // Opt-in by default guideline check
      const toolA = hostA.tools.get("brief_user") as {
        exposure: string;
        promptGuidelines: string[];
        execute: (
          ...args: unknown[]
        ) => Promise<{ details: { briefingId: string; url: string; status: string } }>;
      };
      assert.equal(toolA.exposure, "model-only");
      assert.match(toolA.promptGuidelines[0], /ONLY when the user explicitly asks/);

      // Open TWO briefings in Session A (concurrent non-blocking!) and ONE in Session B
      const resA1 = await toolA.execute(
        "call-1",
        sampleBriefingInput("A1"),
        undefined,
        undefined,
        hostA.ctx,
      );
      assert.equal(resA1.details.status, "active");
      assert.equal(hostA.statuses.get("briefing"), "Briefing: 1 open");
      assert.ok(hostA.widgets.get("briefing")?.[0].includes(resA1.details.url));

      const resA2 = await toolA.execute(
        "call-2",
        sampleBriefingInput("A2"),
        undefined,
        undefined,
        hostA.ctx,
      );
      assert.equal(hostA.statuses.get("briefing"), "Briefing: 2 open");

      const toolB = hostB.tools.get("brief_user") as typeof toolA;
      const resB1 = await toolB.execute(
        "call-3",
        sampleBriefingInput("B1"),
        undefined,
        undefined,
        hostB.ctx,
      );
      assert.equal(hostB.statuses.get("briefing"), "Briefing: 1 open");

      // Let SSE connections settle
      await new Promise((r) => setTimeout(r, 120));

      // Submit A1 in browser -> wakes ONLY Session A with triggerTurn: true, deliverAs: "followUp"
      hub.store.complete(resA1.details.briefingId, {
        questions: [
          { question: "Approve?", section: "Chunk 1", selected: ["Yes"], answer: "LGTM" },
        ],
        annotations: [],
        notes: ["Ship A1"],
      });

      await waitFor(() => hostA.sentMessages.length === 1);
      assert.equal(hostA.sentMessages[0].message.customType, FEEDBACK_MESSAGE_TYPE);
      assert.equal(hostA.sentMessages[0].options?.triggerTurn, true);
      assert.equal(hostA.sentMessages[0].options?.deliverAs, "followUp");
      assert.match(hostA.sentMessages[0].message.content, /Ship A1/);
      // Session B must NOT have been woken!
      assert.equal(hostB.sentMessages.length, 0);
      // Session A still has A2 open
      assert.equal(hostA.statuses.get("briefing"), "Briefing: 1 open");

      // Cancel A2 in browser -> quiet note with triggerTurn: false, status/widget cleared!
      hub.store.cancel(resA2.details.briefingId);
      await waitFor(() => hostA.sentMessages.length === 2);
      assert.equal(hostA.sentMessages[1].message.customType, CANCELLED_MESSAGE_TYPE);
      assert.equal(hostA.sentMessages[1].options?.triggerTurn, false);
      assert.equal(hostA.statuses.get("briefing"), undefined);
      assert.equal(hostA.widgets.get("briefing"), undefined);

      // Session B still unaffected
      assert.equal(hostB.statuses.get("briefing"), "Briefing: 1 open");
      assert.ok(resB1.details.briefingId);
    } finally {
      await hostA.emit("session_shutdown");
      await hostB.emit("session_shutdown");
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("delivers feedback submitted while offline on resume once, and ignores parent briefings on /fork", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-resume-"));
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: false,
    });
    const config = loadConfig({ stateDir, hubUrl: hub.meta.origin, openBrowser: false, env: {} });

    try {
      // Session 1 creates a briefing and shuts down before submission
      const host1 = createMockPiHost("sess-resume-1");
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
      })(host1.pi);
      await host1.emit("session_start", { reason: "new" });

      const tool = host1.tools.get("brief_user") as {
        execute: (...args: unknown[]) => Promise<{ details: { briefingId: string } }>;
      };
      const created = await tool.execute(
        "c1",
        sampleBriefingInput("Offline Briefing"),
        undefined,
        undefined,
        host1.ctx,
      );
      await host1.emit("session_shutdown");

      // User submits while Pi is closed!
      hub.store.complete(created.details.briefingId, {
        questions: [
          { question: "Approve?", section: "Chunk 1", selected: ["Yes"], answer: "Offline submit" },
        ],
        annotations: [],
        notes: ["Done offline"],
      });

      // Forked session copies parent entries but has a NEW sessionId -> must NOT reattach or deliver!
      const forkedHost = createMockPiHost("sess-forked-2", host1.entries);
      assert.equal(pendingBriefingsFromEntries(host1.entries, "sess-forked-2").length, 0);
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
      })(forkedHost.pi);
      await forkedHost.emit("session_start", { reason: "fork" });
      assert.equal(forkedHost.sentMessages.length, 0);

      // Original session resumes -> delivers stored feedback ONCE!
      const resumedHost = createMockPiHost("sess-resume-1", host1.entries);
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
      })(resumedHost.pi);
      await resumedHost.emit("session_start", { reason: "resume" });
      assert.equal(resumedHost.sentMessages.length, 1);
      assert.equal(resumedHost.sentMessages[0].message.customType, FEEDBACK_MESSAGE_TYPE);
      assert.equal(resumedHost.sentMessages[0].options?.triggerTurn, true);
      assert.match(resumedHost.sentMessages[0].message.content, /Done offline/);

      // Second resume of the same session with delivered entry must NOT deliver a second time!
      const resumedAgain = createMockPiHost("sess-resume-1", resumedHost.entries);
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
      })(resumedAgain.pi);
      await resumedAgain.emit("session_start", { reason: "resume" });
      assert.equal(resumedAgain.sentMessages.length, 0);

      await forkedHost.emit("session_shutdown");
      await resumedHost.emit("session_shutdown");
      await resumedAgain.emit("session_shutdown");
    } finally {
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("handles /brief command prompt lifecycle, /brief-demo, /brief-cancel, and proactive toggle", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-cmd-"));
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: false,
    });
    const config = loadConfig({
      stateDir,
      hubUrl: hub.meta.origin,
      openBrowser: false,
      proactive: true,
      env: {},
    });
    const host = createMockPiHost("sess-cmd");

    try {
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
      })(host.pi);
      await host.emit("session_start", { reason: "new" });

      // Proactive flag reflected in guidelines
      const tool = host.tools.get("brief_user") as { promptGuidelines: string[] };
      assert.match(tool.promptGuidelines[0], /proactively/);

      // /brief sets one-turn command section and clears on agent_settled
      await host.commands.get("brief")?.handler("Explain our caching strategy", host.ctx);
      assert.deepEqual(host.sentUserMessages, ["Explain our caching strategy"]);

      const promptEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
      await host.emit("before_agent_start", promptEvent);
      assert.match(promptEvent.systemPromptOptions.sections[COMMAND_PROMPT_SECTION], /brief_user/);

      await host.emit("agent_settled");
      await host.emit("before_agent_start", promptEvent);
      assert.equal(promptEvent.systemPromptOptions.sections[COMMAND_PROMPT_SECTION], undefined);

      // /brief-demo opens bundled demo directly and /brief-cancel closes it
      await host.commands.get("brief-demo")?.handler("", host.ctx);
      assert.equal(host.statuses.get("briefing"), "Briefing: 1 open");

      await host.commands.get("brief-cancel")?.handler("", host.ctx);
      assert.equal(host.statuses.get("briefing"), undefined);
    } finally {
      await host.emit("session_shutdown");
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("reconciles immediate completions before SSE connects, survives unpersisted followUp on crash, and preserves feedback if submit beats /brief-cancel", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-races-"));
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: false,
    });
    const config = loadConfig({ stateDir, hubUrl: hub.meta.origin, openBrowser: false, env: {} });

    try {
      // 1. Immediate completion right after create (before SSE connects) -> SSE onReady reconciles it!
      const hostFast = createMockPiHost("sess-fast", [], { persistSentMessages: false });
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
      })(hostFast.pi);
      await hostFast.emit("session_start", { reason: "new" });
      const toolFast = hostFast.tools.get("brief_user") as {
        execute: (...args: unknown[]) => Promise<{ details: { briefingId: string } }>;
      };
      const fastCreated = await toolFast.execute(
        "c-fast",
        sampleBriefingInput("Instant"),
        undefined,
        undefined,
        hostFast.ctx,
      );
      // Complete synchronously immediately after execute returns (SSE handshake hasn't finished yet)
      hub.store.complete(fastCreated.details.briefingId, {
        questions: [
          { question: "Approve?", section: "Chunk 1", selected: ["Yes"], answer: "Fast" },
        ],
        annotations: [],
        notes: ["Instant note"],
      });
      await waitFor(() => hostFast.sentMessages.length === 1);
      assert.equal(hostFast.sentMessages[0].message.customType, FEEDBACK_MESSAGE_TYPE);
      await hostFast.emit("session_shutdown");

      // 2. Because hostFast did NOT persist the queued followUp before exiting, resuming sess-fast MUST redeliver it!
      const hostRecovered = createMockPiHost("sess-fast", hostFast.entries, {
        persistSentMessages: true,
      });
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
      })(hostRecovered.pi);
      await hostRecovered.emit("session_start", { reason: "resume" });
      assert.equal(hostRecovered.sentMessages.length, 1);
      assert.equal(hostRecovered.sentMessages[0].message.customType, FEEDBACK_MESSAGE_TYPE);
      await hostRecovered.emit("session_shutdown");

      // 3. Submit beats /brief-cancel -> /brief-cancel must deliver completed feedback, NOT cancel!
      const hostRace = createMockPiHost("sess-race");
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
      })(hostRace.pi);
      await hostRace.emit("session_start", { reason: "new" });
      const toolRace = hostRace.tools.get("brief_user") as typeof toolFast;
      const raceCreated = await toolRace.execute(
        "c-race",
        sampleBriefingInput("Race"),
        undefined,
        undefined,
        hostRace.ctx,
      );
      // Complete on store right before /brief-cancel runs
      hub.store.complete(raceCreated.details.briefingId, {
        questions: [
          { question: "Approve?", section: "Chunk 1", selected: ["Yes"], answer: "Won race" },
        ],
        annotations: [],
        notes: ["Winner"],
      });
      await hostRace.commands
        .get("brief-cancel")
        ?.handler(raceCreated.details.briefingId, hostRace.ctx);
      assert.equal(hostRace.sentMessages.length, 1);
      assert.equal(hostRace.sentMessages[0].message.customType, FEEDBACK_MESSAGE_TYPE);
      assert.match(hostRace.sentMessages[0].message.content, /Winner/);
      await hostRace.emit("session_shutdown");
    } finally {
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("retains pending briefings across transient resume failures and clears widget on TTL expiration", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-transient-"));
    // Start a hub, create a briefing, shut hub down so resume sees a transient failure
    let hub = await BriefingHub.start({ stateDir, bind: "127.0.0.1", port: 0, enableMcp: false });
    const port = hub.meta.port;
    const origin = hub.meta.origin;
    const config = loadConfig({ stateDir, hubUrl: origin, openBrowser: false, env: {} });

    try {
      const host1 = createMockPiHost("sess-transient");
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
      })(host1.pi);
      await host1.emit("session_start", { reason: "new" });
      const tool1 = host1.tools.get("brief_user") as {
        execute: (...args: unknown[]) => Promise<{ details: { briefingId: string } }>;
      };
      const created = await tool1.execute(
        "c-tr",
        sampleBriefingInput("Transient"),
        undefined,
        undefined,
        host1.ctx,
      );
      await host1.emit("session_shutdown");

      // Stop hub so initial resume query fails transiently
      await hub.close();

      const host2 = createMockPiHost("sess-transient", host1.entries);
      createBriefingExtension({
        config,
        hubClient: new HubClient(config),
        openBrowser: () => true,
      })(host2.pi);
      await host2.emit("session_start", { reason: "resume" });
      // Must still keep briefing tracked while hub is unreachable
      assert.equal(host2.statuses.get("briefing"), "Briefing: 1 open");

      // Bring hub back on the same port and complete the briefing -> SSE reconnect reconciles & delivers!
      hub = await BriefingHub.start({ stateDir, bind: "127.0.0.1", port, enableMcp: false });
      hub.store.complete(created.details.briefingId, {
        questions: [
          { question: "Approve?", section: "Chunk 1", selected: ["Yes"], answer: "Back online" },
        ],
        annotations: [],
        notes: ["Recovered after outage"],
      });

      await waitFor(() => host2.sentMessages.length === 1, 3_500);
      assert.equal(host2.sentMessages[0].message.customType, FEEDBACK_MESSAGE_TYPE);
      assert.match(host2.sentMessages[0].message.content, /Recovered after outage/);
      assert.equal(host2.statuses.get("briefing"), undefined);

      // TTL expiration clears active widget without triggering an LLM turn
      const tool2 = host2.tools.get("brief_user") as typeof tool1;
      await tool2.execute(
        "c-exp",
        sampleBriefingInput("Expiring"),
        undefined,
        undefined,
        host2.ctx,
      );
      assert.equal(host2.statuses.get("briefing"), "Briefing: 1 open");
      await new Promise((r) => setTimeout(r, 100));
      hub.store.sweep(Date.now() + 30 * 24 * 60 * 60 * 1000);
      await waitFor(() => host2.statuses.get("briefing") === undefined);
      // Only the first completed feedback triggered a message; expiry stays quiet
      assert.equal(host2.sentMessages.length, 1);

      await host2.emit("session_shutdown");
    } finally {
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("coalesces overlapping SSE onReady reconciliations and retries transient getOutcome failures on a healthy SSE stream", async () => {
    const config = loadConfig({
      stateDir: mkdtempSync(join(tmpdir(), "briefing-coalesce-")),
      hubUrl: "http://127.0.0.1:9",
      openBrowser: false,
      env: {},
    });

    let callNum = 0;
    let triggerReady: (() => void) | undefined;
    let resolveFirstOutcome: ((v: unknown) => void) | undefined;

    const fakeClient = {
      async create() {
        return {
          briefingId: "bid-coalesce-123456",
          url: "http://127.0.0.1:9/briefing/bid-coalesce-123456",
          status: "active" as const,
          openedBrowser: false,
        };
      },
      async getOutcome(id: string) {
        callNum += 1;
        if (callNum === 1) {
          // Slow first outcome check that returns pending while a second onReady fires mid-flight
          return await new Promise((resolve) => {
            resolveFirstOutcome = resolve;
          });
        }
        if (callNum === 2) {
          // Transient error on trailing pass -> triggers bounded backoff retry even with healthy SSE
          throw new Error("temporary 503");
        }
        // Third pass succeeds with completed feedback!
        return {
          briefingId: id,
          status: "completed" as const,
          feedback: {
            questions: [
              {
                question: "Approve?",
                section: "Chunk 1",
                selected: ["Yes"],
                answer: "Coalesced",
                status: "answered" as const,
              },
            ],
            annotations: [],
            notes: ["Coalesced and retried"],
          },
        };
      },
      subscribeEvents(
        _sid: string | undefined,
        _onEvent: unknown,
        opts?: { onReady?: () => void },
      ) {
        triggerReady = opts?.onReady;
        return () => {};
      },
    } as unknown as HubClient;

    const host = createMockPiHost("sess-coalesce");
    try {
      createBriefingExtension({ config, hubClient: fakeClient, openBrowser: () => true })(host.pi);
      await host.emit("session_start", { reason: "new" });
      const tool = host.tools.get("brief_user") as {
        execute: (...args: unknown[]) => Promise<{ details: { briefingId: string } }>;
      };
      await tool.execute("c-coal", sampleBriefingInput("Coalesce"), undefined, undefined, host.ctx);

      // Fire first onReady (starts callNum 1), then fire overlapping onReady while callNum 1 is still pending
      assert.ok(triggerReady);
      triggerReady?.();
      await new Promise((r) => setTimeout(r, 15));
      triggerReady?.();
      // Resolve first call as pending -> queued trailing pass (callNum 2) runs -> fails transiently -> retry timer runs callNum 3 -> delivers!
      resolveFirstOutcome?.({ briefingId: "bid-coalesce-123456", status: "pending" });

      await waitFor(() => host.sentMessages.length === 1, 3_000);
      assert.equal(host.sentMessages[0].message.customType, FEEDBACK_MESSAGE_TYPE);
      assert.match(host.sentMessages[0].message.content, /Coalesced and retried/);
      assert.equal(callNum, 3);
      await host.emit("session_shutdown");
    } finally {
      rmSync(config.stateDir, { recursive: true, force: true });
    }
  });

  it("suppresses stale in-flight reconciliation on shutdown and lets a resumed replacement session reconcile immediately", async () => {
    const config = loadConfig({
      stateDir: mkdtempSync(join(tmpdir(), "briefing-shutdown-race-")),
      hubUrl: "http://127.0.0.1:9",
      openBrowser: false,
      env: {},
    });

    let triggerReady: (() => void) | undefined;
    let resolveOldInFlight: ((v: unknown) => void) | undefined;
    const fakeClient = {
      async create() {
        return {
          briefingId: "bid-old-1234567890",
          url: "http://127.0.0.1:9/briefing/bid-old-1234567890",
          status: "active" as const,
          openedBrowser: false,
        };
      },
      async getOutcome(id: string) {
        if (id === "bid-old-1234567890") {
          return await new Promise((resolve) => {
            resolveOldInFlight = resolve;
          });
        }
        return {
          briefingId: id,
          status: "completed" as const,
          feedback: {
            questions: [
              {
                question: "Approve?",
                section: "Chunk 1",
                selected: ["Yes"],
                answer: "New session OK",
                status: "answered" as const,
              },
            ],
            annotations: [],
            notes: ["New session feedback"],
          },
        };
      },
      subscribeEvents(
        _sid: string | undefined,
        _onEvent: unknown,
        opts?: { onReady?: () => void },
      ) {
        triggerReady = opts?.onReady;
        return () => {};
      },
    } as unknown as HubClient;

    const host = createMockPiHost("sess-inflight");
    try {
      createBriefingExtension({ config, hubClient: fakeClient, openBrowser: () => true })(host.pi);
      await host.emit("session_start", { reason: "new" });
      const tool = host.tools.get("brief_user") as {
        execute: (...args: unknown[]) => Promise<{ details: { briefingId: string } }>;
      };
      await tool.execute(
        "c-inf",
        sampleBriefingInput("OldInFlight"),
        undefined,
        undefined,
        host.ctx,
      );
      triggerReady?.();
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(resolveOldInFlight);

      // Shut down session A, then resume a replacement session carrying a different pending briefing while A's getOutcome is STILL stalled!
      await host.emit("session_shutdown");
      host.entries.length = 0;
      host.entries.push({
        type: "custom",
        id: "e-new",
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "briefing-pending",
        data: {
          id: "bid-new-9876543210",
          title: "NewResumed",
          url: "http://127.0.0.1:9/briefing/bid-new-9876543210",
          sessionId: "sess-inflight",
        },
      } as SessionEntry);

      await host.emit("session_start", { reason: "resume" });
      // New session must reconcile and deliver immediately without being blocked by the stalled old session!
      assert.equal(host.sentMessages.length, 1);
      assert.match(host.sentMessages[0].message.content, /New session feedback/);

      // Now resolve the stale old session's outcome -> must be suppressed completely
      resolveOldInFlight?.({
        briefingId: "bid-old-1234567890",
        status: "completed",
        feedback: {
          questions: [
            {
              question: "Approve?",
              section: "Chunk 1",
              selected: ["Yes"],
              answer: "Late",
              status: "answered",
            },
          ],
          annotations: [],
          notes: ["Stale"],
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(host.sentMessages.length, 1, "Stale old outcome must remain suppressed");
      await host.emit("session_shutdown");
    } finally {
      rmSync(config.stateDir, { recursive: true, force: true });
    }
  });
});
