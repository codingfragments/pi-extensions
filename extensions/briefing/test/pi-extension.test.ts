import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, it } from "node:test";
import { join } from "node:path";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  CANCELLED_MESSAGE_TYPE,
  COMMAND_PROMPT_SECTION,
  createBriefingExtension,
  FEEDBACK_MESSAGE_TYPE,
  pendingBriefingsFromEntries,
} from "../index.ts";
import { loadConfig } from "../src/config.ts";
import { BriefingHub } from "../src/hub.ts";
import { HubClient } from "../src/hub-client.ts";

type RecordedSentMessage = {
  message: { customType: string; content: string; display?: boolean; details?: unknown };
  options?: { triggerTurn?: boolean; deliverAs?: string };
};

function createMockPiHost(sessionId: string, initialEntries: SessionEntry[] = []) {
  const events = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const tools = new Map<string, Record<string, unknown>>();
  const commands = new Map<string, { description: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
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
    registerCommand(name: string, def: { description: string; handler: (args: string, ctx: unknown) => Promise<void> }) {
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
    sendMessage(message: RecordedSentMessage["message"], options?: RecordedSentMessage["options"]) {
      sentMessages.push({ message, options });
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
      createBriefingExtension({ config, hubClient: new HubClient(config), openBrowser: () => true })(hostA.pi);
      createBriefingExtension({ config, hubClient: new HubClient(config), openBrowser: () => true })(hostB.pi);

      await hostA.emit("session_start", { reason: "new" });
      await hostB.emit("session_start", { reason: "new" });

      // Opt-in by default guideline check
      const toolA = hostA.tools.get("brief_user") as {
        exposure: string;
        promptGuidelines: string[];
        execute: (...args: unknown[]) => Promise<{ details: { briefingId: string; url: string; status: string } }>;
      };
      assert.equal(toolA.exposure, "model-only");
      assert.match(toolA.promptGuidelines[0], /ONLY when the user explicitly asks/);

      // Open TWO briefings in Session A (concurrent non-blocking!) and ONE in Session B
      const resA1 = await toolA.execute("call-1", sampleBriefingInput("A1"), undefined, undefined, hostA.ctx);
      assert.equal(resA1.details.status, "active");
      assert.equal(hostA.statuses.get("briefing"), "Briefing: 1 open");
      assert.ok(hostA.widgets.get("briefing")?.[0].includes(resA1.details.url));

      const resA2 = await toolA.execute("call-2", sampleBriefingInput("A2"), undefined, undefined, hostA.ctx);
      assert.equal(hostA.statuses.get("briefing"), "Briefing: 2 open");

      const toolB = hostB.tools.get("brief_user") as typeof toolA;
      const resB1 = await toolB.execute("call-3", sampleBriefingInput("B1"), undefined, undefined, hostB.ctx);
      assert.equal(hostB.statuses.get("briefing"), "Briefing: 1 open");

      // Let SSE connections settle
      await new Promise((r) => setTimeout(r, 120));

      // Submit A1 in browser -> wakes ONLY Session A with triggerTurn: true, deliverAs: "followUp"
      hub.store.complete(resA1.details.briefingId, {
        questions: [{ question: "Approve?", section: "Chunk 1", selected: ["Yes"], answer: "LGTM" }],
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
      createBriefingExtension({ config, hubClient: new HubClient(config), openBrowser: () => true })(host1.pi);
      await host1.emit("session_start", { reason: "new" });

      const tool = host1.tools.get("brief_user") as {
        execute: (...args: unknown[]) => Promise<{ details: { briefingId: string } }>;
      };
      const created = await tool.execute("c1", sampleBriefingInput("Offline Briefing"), undefined, undefined, host1.ctx);
      await host1.emit("session_shutdown");

      // User submits while Pi is closed!
      hub.store.complete(created.details.briefingId, {
        questions: [{ question: "Approve?", section: "Chunk 1", selected: ["Yes"], answer: "Offline submit" }],
        annotations: [],
        notes: ["Done offline"],
      });

      // Forked session copies parent entries but has a NEW sessionId -> must NOT reattach or deliver!
      const forkedHost = createMockPiHost("sess-forked-2", host1.entries);
      assert.equal(pendingBriefingsFromEntries(host1.entries, "sess-forked-2").length, 0);
      createBriefingExtension({ config, hubClient: new HubClient(config), openBrowser: () => true })(forkedHost.pi);
      await forkedHost.emit("session_start", { reason: "fork" });
      assert.equal(forkedHost.sentMessages.length, 0);

      // Original session resumes -> delivers stored feedback ONCE!
      const resumedHost = createMockPiHost("sess-resume-1", host1.entries);
      createBriefingExtension({ config, hubClient: new HubClient(config), openBrowser: () => true })(resumedHost.pi);
      await resumedHost.emit("session_start", { reason: "resume" });
      assert.equal(resumedHost.sentMessages.length, 1);
      assert.equal(resumedHost.sentMessages[0].message.customType, FEEDBACK_MESSAGE_TYPE);
      assert.equal(resumedHost.sentMessages[0].options?.triggerTurn, true);
      assert.match(resumedHost.sentMessages[0].message.content, /Done offline/);

      // Second resume of the same session with delivered entry must NOT deliver a second time!
      const resumedAgain = createMockPiHost("sess-resume-1", resumedHost.entries);
      createBriefingExtension({ config, hubClient: new HubClient(config), openBrowser: () => true })(resumedAgain.pi);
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
      createBriefingExtension({ config, hubClient: new HubClient(config), openBrowser: () => true })(host.pi);
      await host.emit("session_start", { reason: "new" });

      // Proactive flag reflected in guidelines
      const tool = host.tools.get("brief_user") as { promptGuidelines: string[] };
      assert.match(tool.promptGuidelines[0], /proactively/);

      // /brief sets one-turn command section and clears on agent_settled
      await host.commands.get("brief")!.handler("Explain our caching strategy", host.ctx);
      assert.deepEqual(host.sentUserMessages, ["Explain our caching strategy"]);

      const promptEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
      await host.emit("before_agent_start", promptEvent);
      assert.match(promptEvent.systemPromptOptions.sections[COMMAND_PROMPT_SECTION], /brief_user/);

      await host.emit("agent_settled");
      await host.emit("before_agent_start", promptEvent);
      assert.equal(promptEvent.systemPromptOptions.sections[COMMAND_PROMPT_SECTION], undefined);

      // /brief-demo opens bundled demo directly and /brief-cancel closes it
      await host.commands.get("brief-demo")!.handler("", host.ctx);
      assert.equal(host.statuses.get("briefing"), "Briefing: 1 open");

      await host.commands.get("brief-cancel")!.handler("", host.ctx);
      assert.equal(host.statuses.get("briefing"), undefined);
    } finally {
      await host.emit("session_shutdown");
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
