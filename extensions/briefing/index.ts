import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { extractLocalAttachments } from "./src/attachments.ts";
import { buildSetupGuide } from "./src/cli.ts";
import { loadConfig, type BriefingConfig } from "./src/config.ts";
import { HubClient, openInSystemBrowser } from "./src/hub-client.ts";
import {
  BRIEFING_JSON_SCHEMA,
  buildPiGuidelines,
  summarizeFeedback,
  validateBriefingSpec,
  type BriefingFeedback,
} from "./src/schema.ts";
import type { BriefingEvent } from "./src/store.ts";

const EXT_DIR = dirname(fileURLToPath(import.meta.url));
const DEMO_PATH = join(EXT_DIR, "src", "ui", "demo.json");

export const PENDING_ENTRY = "briefing-pending";
export const DELIVERED_ENTRY = "briefing-delivered";
export const FEEDBACK_MESSAGE_TYPE = "briefing-feedback";
export const CANCELLED_MESSAGE_TYPE = "briefing-cancelled";
export const COMMAND_PROMPT_SECTION = "briefing_command";
const STATUS_KEY = "briefing";
const WIDGET_KEY = "briefing";

export type OpenBriefingRecord = {
  id: string;
  title: string;
  url: string;
  sessionId: string;
};

export function pendingBriefingsFromEntries(
  entries: SessionEntry[],
  currentSessionId: string,
): OpenBriefingRecord[] {
  const open = new Map<string, OpenBriefingRecord>();
  const delivered = new Set<string>();

  for (const entry of entries) {
    if (entry.type !== "custom") continue;
    const data = entry.data as { id?: unknown; title?: unknown; url?: unknown; sessionId?: unknown } | undefined;
    if (!data || typeof data.id !== "string") continue;

    if (entry.customType === DELIVERED_ENTRY) {
      delivered.add(data.id);
      open.delete(data.id);
      continue;
    }

    if (entry.customType === PENDING_ENTRY) {
      // Strictly match sessionId so forked sessions never reattach to parent briefings.
      if (typeof data.sessionId === "string" && data.sessionId !== currentSessionId) continue;
      if (delivered.has(data.id)) continue;
      open.set(data.id, {
        id: data.id,
        title: typeof data.title === "string" ? data.title : "Briefing",
        url: typeof data.url === "string" ? data.url : "",
        sessionId: currentSessionId,
      });
    }
  }

  return Array.from(open.values());
}

export function formatFeedbackForModel(
  briefingId: string,
  title: string,
  feedback: BriefingFeedback,
): string {
  const lines: string[] = [
    `[briefing-feedback] The user submitted feedback for briefing "${title}" (${briefingId}).`,
    "Respond ONLY to this feedback (do not repeat the briefing). Treat every `unresolved` question as still open, never as approval.",
    "",
  ];

  if (feedback.questions.length > 0) {
    lines.push("## Question Answers");
    for (const q of feedback.questions) {
      const prefix = q.section ? `[${q.section}] ` : "";
      lines.push(`- **${prefix}${q.question}** (${q.status})`);
      if (q.selected.length > 0) {
        lines.push(`  - Selected: ${q.selected.join(", ")}`);
      }
      if (q.answer) {
        lines.push(`  - Answer: ${q.answer}`);
      }
    }
    lines.push("");
  }

  if (feedback.annotations.length > 0) {
    lines.push("## Inline Comments");
    for (const ann of feedback.annotations) {
      lines.push(`- **${ann.location}**`);
      lines.push(`  - Quote: "${ann.quote}"`);
      lines.push(`  - Comment: ${ann.comment}`);
    }
    lines.push("");
  }

  if (feedback.notes.length > 0) {
    lines.push("## Free-standing Notes");
    for (const note of feedback.notes) {
      lines.push(`- ${note}`);
    }
    lines.push("");
  }

  lines.push("Raw JSON:");
  lines.push("```json");
  lines.push(JSON.stringify({ status: "completed", briefingId, title, feedback }));
  lines.push("```");
  return lines.join("\n");
}

export type BriefingExtensionDeps = {
  config?: BriefingConfig;
  hubClient?: HubClient;
  openBrowser?: (url: string) => boolean;
};

export function createBriefingExtension(deps: BriefingExtensionDeps = {}) {
  return function briefingExtension(pi: ExtensionAPI) {
    const config = deps.config ?? loadConfig();
    const hubClient = deps.hubClient ?? new HubClient(config);
    const openBrowserFn = deps.openBrowser ?? openInSystemBrowser;

    const openBriefings = new Map<string, OpenBriefingRecord>();
    const deliveredIds = new Set<string>();
    let currentSessionId: string | undefined;
    let latestCtx: ExtensionContext | undefined;
    let stopSse: (() => void) | undefined;
    let forcedCommandPrompt: string | undefined;

    function refreshChrome(ctx: ExtensionContext | undefined = latestCtx): void {
      if (!ctx || !ctx.hasUI) return;
      const items = Array.from(openBriefings.values());
      if (items.length === 0) {
        ctx.ui.setStatus(STATUS_KEY, undefined);
        ctx.ui.setWidget(WIDGET_KEY, undefined);
        return;
      }
      const latest = items[items.length - 1];
      ctx.ui.setStatus(
        STATUS_KEY,
        items.length === 1 ? `Briefing: 1 open` : `Briefing: ${items.length} open`,
      );
      const widgetLine =
        items.length === 1
          ? `Briefing open: ${latest.url}  (/brief-open · /brief-cancel)`
          : `${items.length} briefings open · latest: ${latest.url}  (/brief-status · /brief-cancel)`;
      ctx.ui.setWidget(WIDGET_KEY, [widgetLine]);
    }

    function ensureSseConnected(): void {
      if (stopSse || !currentSessionId) return;
      const sid = currentSessionId;
      stopSse = hubClient.subscribeEvents(sid, (event) => {
        handleHubEvent(event);
      });
    }

    function stopSseIfIdle(): void {
      if (openBriefings.size > 0) return;
      if (stopSse) {
        stopSse();
        stopSse = undefined;
      }
    }

    function deliverCompleted(id: string, title: string, feedback: BriefingFeedback): void {
      if (deliveredIds.has(id)) return;
      deliveredIds.add(id);
      openBriefings.delete(id);
      pi.appendEntry(DELIVERED_ENTRY, { id, status: "completed", sessionId: currentSessionId });
      refreshChrome();
      stopSseIfIdle();

      pi.sendMessage(
        {
          customType: FEEDBACK_MESSAGE_TYPE,
          content: formatFeedbackForModel(id, title, feedback),
          display: true,
          details: { briefingId: id, title, status: "completed", feedback },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    }

    function deliverCancelled(id: string, title: string): void {
      if (deliveredIds.has(id)) return;
      deliveredIds.add(id);
      openBriefings.delete(id);
      pi.appendEntry(DELIVERED_ENTRY, { id, status: "cancelled", sessionId: currentSessionId });
      refreshChrome();
      stopSseIfIdle();

      pi.sendMessage(
        {
          customType: CANCELLED_MESSAGE_TYPE,
          content: `[briefing-cancelled] Briefing "${title}" (${id}) was cancelled.`,
          display: true,
          details: { briefingId: id, title, status: "cancelled" },
        },
        { triggerTurn: false },
      );
    }

    function handleHubEvent(event: BriefingEvent & { url?: string }): void {
      if (!currentSessionId) return;
      if (event.sessionId && event.sessionId !== currentSessionId) return;
      const tracked = openBriefings.get(event.briefingId);
      const title = tracked?.title ?? event.title ?? "Briefing";

      if (event.type === "completed" && event.feedback) {
        deliverCompleted(event.briefingId, title, event.feedback);
      } else if (event.type === "cancelled") {
        deliverCancelled(event.briefingId, title);
      }
    }

    function trackPendingBriefing(rec: OpenBriefingRecord): void {
      openBriefings.set(rec.id, rec);
      pi.appendEntry(PENDING_ENTRY, {
        id: rec.id,
        title: rec.title,
        url: rec.url,
        sessionId: rec.sessionId,
      });
      ensureSseConnected();
      refreshChrome();
    }

    async function reconcilePendingOnResume(ctx: ExtensionContext): Promise<void> {
      const sid = ctx.sessionManager.getSessionId();
      const pending = pendingBriefingsFromEntries(ctx.sessionManager.getBranch(), sid);
      if (pending.length === 0) return;

      for (const item of pending) {
        try {
          const outcome = await hubClient.getOutcome(item.id);
          if (outcome.status === "completed") {
            deliverCompleted(item.id, item.title, outcome.feedback);
          } else if (outcome.status === "cancelled") {
            deliverCancelled(item.id, item.title);
          } else {
            openBriefings.set(item.id, {
              ...item,
              url: outcome.url ?? item.url,
            });
          }
        } catch {
          // Briefing expired or hub unavailable — leave session clean.
        }
      }

      if (openBriefings.size > 0) {
        ensureSseConnected();
        refreshChrome(ctx);
      }
    }

    // Custom message renderers for feedback and quiet cancel notices
    pi.registerMessageRenderer(FEEDBACK_MESSAGE_TYPE, (message, { expanded }, theme) => {
      const details = message.details as { title?: string; feedback?: BriefingFeedback } | undefined;
      const title = details?.title ?? "Briefing";
      const feedback = details?.feedback;
      const header =
        theme.fg("success", "✓ Briefing submitted: ") +
        theme.bold(title) +
        (feedback ? theme.fg("muted", ` — ${summarizeFeedback(feedback)}`) : "");
      if (!expanded || !feedback) {
        return new Text(header, 0, 0);
      }
      const lines = [header];
      for (const q of feedback.questions) {
        const ans = [q.selected.join(", "), q.answer].filter(Boolean).join(" — ") || "(unresolved)";
        lines.push(`  • ${q.question}: ${ans}`);
      }
      for (const a of feedback.annotations) {
        lines.push(`  ✎ [${a.location}] "${a.quote.slice(0, 60)}": ${a.comment}`);
      }
      for (const n of feedback.notes) {
        lines.push(`  § Note: ${n}`);
      }
      return new Text(lines.join("\n"), 0, 0);
    });

    pi.registerMessageRenderer(CANCELLED_MESSAGE_TYPE, (message, _options, theme) => {
      const details = message.details as { title?: string } | undefined;
      const title = details?.title ?? "Briefing";
      return new Text(theme.fg("muted", `• Briefing cancelled: ${title}`), 0, 0);
    });

    // Primary non-blocking tool
    pi.registerTool({
      name: "brief_user",
      exposure: "model-only",
      label: "Brief the user",
      description:
        "Open a paced browser briefing with semantic chunks, optional Context panel, diagrams/charts, inline commenting, and structured questions. Returns immediately with the URL so Pi stays interactive; submitted feedback wakes Pi automatically in a follow-up turn.",
      promptSnippet: "Open a non-blocking paced browser briefing when requested by the user",
      promptGuidelines: buildPiGuidelines(config.proactive),
      parameters: BRIEFING_JSON_SCHEMA as any,

      async execute(_toolCallId, params, _signal, _onUpdate, toolCtx) {
        latestCtx = toolCtx;
        const sid = toolCtx.sessionManager.getSessionId();
        currentSessionId = sid;

        const validated = validateBriefingSpec(params);
        const { spec, attachments } = extractLocalAttachments(validated, toolCtx.cwd);

        const created = await hubClient.create(spec, {
          sessionId: sid,
          harness: "pi",
          attachments,
          openBrowser: config.openBrowser,
        });

        trackPendingBriefing({
          id: created.briefingId,
          title: validated.title,
          url: created.url,
          sessionId: sid,
        });

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "active",
                briefingId: created.briefingId,
                url: created.url,
                title: validated.title,
                openedBrowser: created.openedBrowser,
                instruction:
                  "Briefing is now open in the browser. Share the link in one short sentence and stop — do not repeat the briefing content or act on unanswered questions. Submitted feedback will arrive automatically.",
              }),
            },
          ],
          details: {
            status: "active",
            briefingId: created.briefingId,
            url: created.url,
            title: validated.title,
            chunkCount: validated.chunks.length,
          },
        };
      },

      renderCall(args, theme) {
        const input = args as { title?: unknown; chunks?: unknown };
        const title = typeof input.title === "string" ? input.title : "briefing";
        const count = Array.isArray(input.chunks) ? input.chunks.length : 0;
        return new Text(
          theme.fg("toolTitle", theme.bold("brief_user ")) + theme.fg("muted", `${title} (${count} chunks)`),
          0,
          0,
        );
      },

      renderResult(result, _options, theme) {
        const details = result.details as { title?: string; url?: string; briefingId?: string } | undefined;
        if (!details?.url) {
          const fallback = result.content[0]?.type === "text" ? result.content[0].text : "";
          return new Text(fallback, 0, 0);
        }
        return new Text(
          theme.fg("success", "✓ Briefing open: ") +
            theme.fg("accent", details.url) +
            theme.fg("muted", " (Pi stays interactive; feedback wakes automatically)"),
          0,
          0,
        );
      },
    });

    pi.on("session_start", async (event, ctx) => {
      latestCtx = ctx;
      currentSessionId = ctx.sessionManager.getSessionId();
      openBriefings.clear();
      deliveredIds.clear();

      // Pre-populate deliveredIds from branch so duplicates are impossible
      for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type === "custom" && entry.customType === DELIVERED_ENTRY) {
          const id = (entry.data as { id?: unknown } | undefined)?.id;
          if (typeof id === "string") deliveredIds.add(id);
        }
      }

      if (event.reason !== "new" && event.reason !== "fork") {
        await reconcilePendingOnResume(ctx);
      }
    });

    pi.on("before_agent_start", async (event) => {
      if (forcedCommandPrompt) {
        event.systemPromptOptions.sections[COMMAND_PROMPT_SECTION] = forcedCommandPrompt;
      } else {
        delete event.systemPromptOptions.sections[COMMAND_PROMPT_SECTION];
      }
    });

    pi.on("agent_settled", async () => {
      forcedCommandPrompt = undefined;
    });

    pi.on("session_shutdown", async () => {
      forcedCommandPrompt = undefined;
      if (stopSse) {
        stopSse();
        stopSse = undefined;
      }
      if (latestCtx?.hasUI) {
        latestCtx.ui.setStatus(STATUS_KEY, undefined);
        latestCtx.ui.setWidget(WIDGET_KEY, undefined);
      }
    });

    // Slash commands
    pi.registerCommand("brief", {
      description: "Ask Pi to present the answer as a non-blocking browser briefing",
      handler: async (args, ctx) => {
        latestCtx = ctx;
        const prompt = args.trim();
        if (!prompt) {
          ctx.ui.notify("Usage: /brief <request>", "warning");
          return;
        }
        if (!ctx.isIdle()) {
          ctx.ui.notify("Pi is busy; wait for the current turn to finish", "warning");
          return;
        }
        forcedCommandPrompt =
          "The user explicitly requested a browser briefing via /brief. Finish your research first, then call brief_user once for the presentation instead of writing a long chat reply. After brief_user returns the URL, share the link in one short sentence and wait for feedback.";
        pi.sendUserMessage(prompt);
      },
    });

    pi.registerCommand("brief-demo", {
      description: "Open the bundled interactive demo briefing in your browser",
      handler: async (_args, ctx) => {
        latestCtx = ctx;
        const sid = ctx.sessionManager.getSessionId();
        currentSessionId = sid;
        try {
          const spec = validateBriefingSpec(JSON.parse(readFileSync(DEMO_PATH, "utf8")));
          const created = await hubClient.create(spec, {
            sessionId: sid,
            harness: "pi",
            openBrowser: config.openBrowser,
          });
          trackPendingBriefing({
            id: created.briefingId,
            title: spec.title,
            url: created.url,
            sessionId: sid,
          });
          ctx.ui.notify(`Demo briefing open: ${created.url}`, "info");
        } catch (err) {
          ctx.ui.notify(`Failed to open demo: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
      },
    });

    pi.registerCommand("brief-status", {
      description: "List this session's briefings (active, completed, cancelled)",
      handler: async (_args, ctx) => {
        latestCtx = ctx;
        const sid = ctx.sessionManager.getSessionId();
        try {
          const list = await hubClient.list({ sessionId: sid });
          if (list.length === 0) {
            ctx.ui.notify("No briefings in this session", "info");
            return;
          }
          const lines = list.slice(0, 10).map((b) => `[${b.status}] ${b.title} — ${b.url}`);
          ctx.ui.notify(lines.join("\n"), "info");
        } catch (err) {
          ctx.ui.notify(`Status error: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
      },
    });

    pi.registerCommand("brief-open", {
      description: "Re-open the latest (or specified) active briefing in your browser",
      handler: async (args, ctx) => {
        latestCtx = ctx;
        const id = args.trim();
        const target = id
          ? openBriefings.get(id)
          : Array.from(openBriefings.values()).at(-1);
        if (!target) {
          ctx.ui.notify("No open briefing in this session", "warning");
          return;
        }
        openBrowserFn(target.url);
        ctx.ui.notify(`Briefing: ${target.url}`, "info");
      },
    });

    pi.registerCommand("brief-cancel", {
      description: "Cancel the latest (or specified) active briefing",
      handler: async (args, ctx) => {
        latestCtx = ctx;
        const id = args.trim();
        const target = id
          ? openBriefings.get(id)
          : Array.from(openBriefings.values()).at(-1);
        if (!target) {
          ctx.ui.notify("No open briefing to cancel", "warning");
          return;
        }
        try {
          await hubClient.cancel(target.id);
          deliverCancelled(target.id, target.title);
          ctx.ui.notify(`Cancelled briefing: ${target.title}`, "info");
        } catch (err) {
          ctx.ui.notify(`Cancel failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
      },
    });

    pi.registerCommand("brief-setup", {
      description: "Show MCP setup snippets for Claude Code, Codex, Cowork, and HTTP clients",
      handler: async (_args, ctx) => {
        latestCtx = ctx;
        ctx.ui.notify(buildSetupGuide(config.port), "info");
      },
    });
  };
}

export default createBriefingExtension();
