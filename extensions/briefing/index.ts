import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { extractLocalAttachments } from "./src/attachments.ts";
import { buildSetupGuide } from "./src/cli.ts";
import { type BriefingConfig, loadConfig } from "./src/config.ts";
import { HubClient, HubNotFoundError, openInSystemBrowser } from "./src/hub-client.ts";
import {
  BRIEFING_JSON_SCHEMA,
  type BriefingFeedback,
  buildPiGuidelines,
  summarizeFeedback,
  validateBriefingSpec,
} from "./src/schema.ts";
import type { BriefingEvent } from "./src/store.ts";
import {
  type TreeExpandRequestPayload,
  type TreeExpandResponsePayload,
  expandTreeNodeWithPiModel,
} from "./src/tree-expander.ts";

const EXT_DIR = dirname(fileURLToPath(import.meta.url));
const DEMO_PATH = join(EXT_DIR, "src", "ui", "demo.json");

export const PENDING_ENTRY = "briefing-pending";
export const EXPIRED_ENTRY = "briefing-expired";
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

/**
 * Collects briefing ids that have durably reached the session log:
 * - a persisted `custom_message` from `briefing-feedback` or `briefing-cancelled`
 * - an explicit `briefing-expired` cleanup entry (TTL sweep / 404)
 */
export function deliveredIdsFromEntries(entries: SessionEntry[]): Set<string> {
  const delivered = new Set<string>();
  for (const entry of entries) {
    if (entry.type === "custom_message") {
      if (entry.customType !== FEEDBACK_MESSAGE_TYPE && entry.customType !== CANCELLED_MESSAGE_TYPE)
        continue;
      const bid = (entry.details as { briefingId?: unknown } | undefined)?.briefingId;
      if (typeof bid === "string") delivered.add(bid);
      continue;
    }
    if (entry.type === "custom" && entry.customType === EXPIRED_ENTRY) {
      const id = (entry.data as { id?: unknown } | undefined)?.id;
      if (typeof id === "string") delivered.add(id);
    }
  }
  return delivered;
}

export function pendingBriefingsFromEntries(
  entries: SessionEntry[],
  currentSessionId: string,
): OpenBriefingRecord[] {
  const delivered = deliveredIdsFromEntries(entries);
  const open = new Map<string, OpenBriefingRecord>();

  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== PENDING_ENTRY) continue;
    const data = entry.data as
      | { id?: unknown; title?: unknown; url?: unknown; sessionId?: unknown }
      | undefined;
    if (!data || typeof data.id !== "string") continue;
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

  return Array.from(open.values());
}

const MAX_INLINE_FEEDBACK_IMAGES = 6;
const MAX_INLINE_IMAGE_BYTES = 6 * 1024 * 1024;

type InlineImageAttachmentPlan = {
  images: Array<{ type: "image"; data: string; mimeType: string }>;
  inlineIndexByMarkup: Map<number, number>;
  omissionReasonByMarkup: Map<number, string>;
};

function collectInlineImages(feedback: BriefingFeedback): InlineImageAttachmentPlan {
  const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
  const inlineIndexByMarkup = new Map<number, number>();
  const omissionReasonByMarkup = new Map<number, string>();
  const markups = feedback.visualMarkups ?? [];

  markups.forEach((vm, idx) => {
    if (!vm.annotatedImagePath) return;
    if (images.length >= MAX_INLINE_FEEDBACK_IMAGES) {
      omissionReasonByMarkup.set(
        idx,
        `omitted from inline images due to ${MAX_INLINE_FEEDBACK_IMAGES}-image limit; read from disk path above`,
      );
      return;
    }
    if (!existsSync(vm.annotatedImagePath)) {
      omissionReasonByMarkup.set(idx, "snapshot file not found on disk");
      return;
    }
    try {
      const stat = statSync(vm.annotatedImagePath);
      if (stat.size === 0 || stat.size > MAX_INLINE_IMAGE_BYTES) {
        omissionReasonByMarkup.set(
          idx,
          "snapshot exceeds inline image size limit; read from disk path above",
        );
        return;
      }
      const data = readFileSync(vm.annotatedImagePath).toString("base64");
      images.push({ type: "image", data, mimeType: "image/png" });
      inlineIndexByMarkup.set(idx, images.length);
    } catch {
      omissionReasonByMarkup.set(idx, "snapshot unreadable; read from disk path above");
    }
  });

  return { images, inlineIndexByMarkup, omissionReasonByMarkup };
}

export function formatFeedbackForModel(
  briefingId: string,
  title: string,
  feedback: BriefingFeedback,
  attachmentPlan?: InlineImageAttachmentPlan,
): string {
  const plan = attachmentPlan ?? collectInlineImages(feedback);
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
    lines.push("## Inline & Context-Rooted Comments");
    for (const ann of feedback.annotations) {
      const ctxParts: string[] = [];
      if (ann.context?.targetMode) ctxParts.push(ann.context.targetMode);
      if (ann.context?.elementKind) ctxParts.push(ann.context.elementKind);
      if (ann.context?.headingPath && ann.context.headingPath.length > 0) {
        ctxParts.push(ann.context.headingPath.join(" > "));
      }
      const ctxLabel = ctxParts.length > 0 ? ` (${ctxParts.join(" · ")})` : "";
      lines.push(`- **${ann.location}**${ctxLabel}`);
      lines.push(`  - Quote: "${ann.quote}"`);
      if (ann.context?.surroundingText) {
        lines.push(`  - Surrounding context: "${ann.context.surroundingText}"`);
      }
      lines.push(`  - Comment: ${ann.comment}`);
    }
    lines.push("");
  }

  if (feedback.visualMarkups && feedback.visualMarkups.length > 0) {
    lines.push("## Visual Markups (Images & Mermaid Diagrams)");
    feedback.visualMarkups.forEach((vm, idx) => {
      const subject = vm.sourceAlt ? ` — ${vm.sourceAlt}` : "";
      lines.push(`- **${vm.location}** [${vm.mediaKind}]${subject}`);
      if (vm.annotatedImagePath) {
        const attachedIdx = plan.inlineIndexByMarkup.get(idx);
        const omissionReason = plan.omissionReasonByMarkup.get(idx);
        const inlineNote = attachedIdx
          ? ` (attached inline as image #${attachedIdx})`
          : omissionReason
            ? ` (${omissionReason})`
            : "";
        lines.push(`  - Annotated snapshot PNG: ${vm.annotatedImagePath}${inlineNote}`);
      }
      for (const item of vm.items) {
        const targetKind = item.kind === "mermaid-edge" ? "edge" : "node";
        const nodeMeta =
          item.nodeLabel || item.nodeId
            ? ` [${targetKind}: ${item.nodeLabel ?? item.nodeId}${item.nodeId && item.nodeLabel ? ` (${item.nodeId})` : ""}]`
            : "";
        const commentText = item.comment || "(visual highlight without text)";
        lines.push(`  - #${item.number} (${item.kind}, ${item.color})${nodeMeta}: ${commentText}`);
      }
    });
    lines.push("");
  }

  if (feedback.decisionTree && feedback.decisionTree.activePath.length > 0) {
    lines.push("## Interactive Decision Tree");
    if (feedback.decisionTree.synthesis) {
      lines.push(`**Synthesis:** ${feedback.decisionTree.synthesis}`);
      lines.push("");
    }
    lines.push("### Chosen Path");
    feedback.decisionTree.activePath.forEach((step, idx) => {
      const answered = step.selected.length > 0 || step.answer.trim().length > 0;
      const choice = answered
        ? [step.selected.join(", "), step.answer].filter(Boolean).join(" — ")
        : "(unresolved)";
      const sum = step.decisionSummary ? ` (${step.decisionSummary})` : "";
      lines.push(`${idx + 1}. **${step.title}** — ${step.question}`);
      lines.push(`   - Decision: ${choice}${sum}`);
    });
    const activeIds = new Set(feedback.decisionTree.activePath.map((p) => p.nodeId));
    const alternates = feedback.decisionTree.exploredNodes.filter(
      (n) => !activeIds.has(n.nodeId) && n.status === "answered",
    );
    if (alternates.length > 0) {
      lines.push("");
      lines.push("### Alternate Explored Branches");
      for (const alt of alternates) {
        const choice = [alt.selected.join(", "), alt.answer].filter(Boolean).join(" — ");
        lines.push(
          `- **${alt.title}**${alt.branchLabel ? ` (via "${alt.branchLabel}")` : ""}: ${choice}`,
        );
      }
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

export function buildFeedbackMessageContent(
  briefingId: string,
  title: string,
  feedback: BriefingFeedback,
):
  | string
  | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> {
  const plan = collectInlineImages(feedback);
  const text = formatFeedbackForModel(briefingId, title, feedback, plan);
  if (plan.images.length === 0) return text;
  return [{ type: "text", text }, ...plan.images];
}

export type BriefingExtensionDeps = {
  config?: BriefingConfig;
  hubClient?: HubClient;
  openBrowser?: (url: string) => boolean;
  expandTreeNode?: (
    ctx: ExtensionContext,
    request: TreeExpandRequestPayload,
    signal?: AbortSignal,
  ) => Promise<TreeExpandResponsePayload>;
};

export function createBriefingExtension(deps: BriefingExtensionDeps = {}) {
  return function briefingExtension(pi: ExtensionAPI) {
    const config = deps.config ?? loadConfig();
    const hubClient = deps.hubClient ?? new HubClient(config);
    const openBrowserFn = deps.openBrowser ?? openInSystemBrowser;
    const expandTreeNodeFn = deps.expandTreeNode ?? expandTreeNodeWithPiModel;

    const openBriefings = new Map<string, OpenBriefingRecord>();
    const deliveredIds = new Set<string>();
    const activeTreeExpansions = new Map<string, AbortController>();
    let currentSessionId: string | undefined;
    let latestCtx: ExtensionContext | undefined;
    let stopSse: (() => void) | undefined;
    let forcedCommandPrompt: string | undefined;
    let reconcilingGen: number | undefined;
    let reconcileQueued = false;
    let reconcileRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMs = 1_000;
    let isShutDown = false;
    let sessionGen = 0;

    function clearReconcileRetry(): void {
      if (reconcileRetryTimer) {
        clearTimeout(reconcileRetryTimer);
        reconcileRetryTimer = undefined;
      }
    }

    function scheduleReconcileRetry(): void {
      if (isShutDown || openBriefings.size === 0 || reconcileRetryTimer) return;
      const delay = retryDelayMs;
      retryDelayMs = Math.min(8_000, retryDelayMs * 2);
      reconcileRetryTimer = setTimeout(() => {
        reconcileRetryTimer = undefined;
        if (!isShutDown && openBriefings.size > 0) {
          void reconcileTrackedBriefings();
        }
      }, delay);
      reconcileRetryTimer.unref?.();
    }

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
        items.length === 1 ? "Briefing: 1 open" : `Briefing: ${items.length} open`,
      );
      const widgetLine =
        items.length === 1
          ? `Briefing open: ${latest.url}  (/brief-open · /brief-cancel)`
          : `${items.length} briefings open · latest: ${latest.url}  (/brief-status · /brief-cancel)`;
      ctx.ui.setWidget(WIDGET_KEY, [widgetLine]);
    }

    async function handleTreeExpandRequest(req: TreeExpandRequestPayload): Promise<void> {
      if (isShutDown || !latestCtx || !currentSessionId) return;
      // Strict ownership: require exact sessionId match AND that this session tracks the briefing.
      if (!req.sessionId || req.sessionId !== currentSessionId) return;
      if (!openBriefings.has(req.briefingId)) return;
      const gen = sessionGen;
      const abort = new AbortController();
      activeTreeExpansions.set(req.requestId, abort);
      try {
        const result = await expandTreeNodeFn(latestCtx, req, abort.signal);
        if (isShutDown || gen !== sessionGen || abort.signal.aborted) return;
        await hubClient.replyTreeExpand(req.briefingId, req.requestId, result);
      } catch (err) {
        if (isShutDown || gen !== sessionGen || abort.signal.aborted) return;
        await hubClient
          .replyTreeExpand(req.briefingId, req.requestId, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
          .catch(() => {});
      } finally {
        activeTreeExpansions.delete(req.requestId);
      }
    }

    function ensureSseConnected(): void {
      if (stopSse || !currentSessionId) return;
      const sid = currentSessionId;
      stopSse = hubClient.subscribeEvents(
        sid,
        (event) => {
          handleHubEvent(event);
        },
        {
          onReady: () => {
            void reconcileTrackedBriefings();
          },
          onTreeExpandRequest: (req) => {
            void handleTreeExpandRequest(req);
          },
          onTreeExpandCancel: (cancel) => {
            const ctrl = activeTreeExpansions.get(cancel.requestId);
            if (ctrl) {
              ctrl.abort();
              activeTreeExpansions.delete(cancel.requestId);
            }
          },
        },
      );
    }

    function stopSseIfIdle(): void {
      if (openBriefings.size > 0) return;
      clearReconcileRetry();
      retryDelayMs = 1_000;
      if (stopSse) {
        stopSse();
        stopSse = undefined;
      }
    }

    function deliverCompleted(id: string, title: string, feedback: BriefingFeedback): void {
      if (deliveredIds.has(id)) return;
      deliveredIds.add(id);
      openBriefings.delete(id);
      refreshChrome();
      stopSseIfIdle();

      // Durable delivery proof is the persisted custom_message entry itself, so we never
      // suppress feedback prematurely if Pi exits while a followUp is still queued.
      pi.sendMessage(
        {
          customType: FEEDBACK_MESSAGE_TYPE,
          content: buildFeedbackMessageContent(id, title, feedback),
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

    function dropExpired(id: string): void {
      if (deliveredIds.has(id)) return;
      deliveredIds.add(id);
      openBriefings.delete(id);
      pi.appendEntry(EXPIRED_ENTRY, { id, sessionId: currentSessionId });
      refreshChrome();
      stopSseIfIdle();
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
      } else if (event.type === "expired") {
        dropExpired(event.briefingId);
      }
    }

    async function reconcileTrackedBriefings(): Promise<void> {
      if (isShutDown) return;
      const gen = sessionGen;
      if (reconcilingGen === gen) {
        // Coalesce overlapping triggers within the same session generation into a trailing pass.
        reconcileQueued = true;
        return;
      }
      if (openBriefings.size === 0) return;
      reconcilingGen = gen;
      clearReconcileRetry();
      let hadTransientError = false;
      try {
        do {
          reconcileQueued = false;
          hadTransientError = false;
          const snapshot = Array.from(openBriefings.values());
          for (const item of snapshot) {
            if (isShutDown || gen !== sessionGen) return;
            if (deliveredIds.has(item.id)) {
              openBriefings.delete(item.id);
              continue;
            }
            try {
              const outcome = await hubClient.getOutcome(item.id);
              if (isShutDown || gen !== sessionGen) return;
              if (outcome.status === "completed") {
                deliverCompleted(item.id, item.title, outcome.feedback);
              } else if (outcome.status === "cancelled") {
                deliverCancelled(item.id, item.title);
              } else if (outcome.url && item.url !== outcome.url) {
                openBriefings.set(item.id, { ...item, url: outcome.url });
              }
            } catch (err) {
              if (isShutDown || gen !== sessionGen) return;
              if (err instanceof HubNotFoundError) {
                dropExpired(item.id);
              } else {
                hadTransientError = true;
              }
            }
          }
        } while (reconcileQueued && !isShutDown && gen === sessionGen && openBriefings.size > 0);

        if (isShutDown || gen !== sessionGen) return;
        if (!hadTransientError) {
          retryDelayMs = 1_000;
        } else if (openBriefings.size > 0) {
          scheduleReconcileRetry();
        }
        refreshChrome();
        stopSseIfIdle();
      } finally {
        if (reconcilingGen === gen) {
          reconcilingGen = undefined;
        }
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

      // Populate openBriefings BEFORE querying hub so transient failures remain tracked
      // and automatically reconcile once SSE connects.
      for (const item of pending) {
        openBriefings.set(item.id, item);
      }
      refreshChrome(ctx);
      await reconcileTrackedBriefings();

      if (openBriefings.size > 0) {
        ensureSseConnected();
        refreshChrome(ctx);
      }
    }

    // Custom message renderers for feedback and quiet cancel notices
    pi.registerMessageRenderer(FEEDBACK_MESSAGE_TYPE, (message, { expanded }, theme) => {
      const details = message.details as
        | { title?: string; feedback?: BriefingFeedback }
        | undefined;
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
      for (const vm of feedback.visualMarkups ?? []) {
        lines.push(`  🎨 [${vm.location}] ${vm.mediaKind} (${vm.items.length} markups)`);
      }
      if (feedback.decisionTree && feedback.decisionTree.activePath.length > 0) {
        const pathTitles = feedback.decisionTree.activePath.map((p) => p.title).join(" → ");
        lines.push(`  🌳 Decision tree: ${pathTitles}`);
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
      parameters: BRIEFING_JSON_SCHEMA as never,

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
          theme.fg("toolTitle", theme.bold("brief_user ")) +
            theme.fg("muted", `${title} (${count} chunks)`),
          0,
          0,
        );
      },

      renderResult(result, _options, theme) {
        const details = result.details as
          | { title?: string; url?: string; briefingId?: string }
          | undefined;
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
      sessionGen += 1;
      reconcilingGen = undefined;
      reconcileQueued = false;
      isShutDown = false;
      clearReconcileRetry();
      latestCtx = ctx;
      currentSessionId = ctx.sessionManager.getSessionId();
      openBriefings.clear();
      deliveredIds.clear();

      // Pre-populate deliveredIds from persisted custom_message / expired entries on the branch
      for (const id of deliveredIdsFromEntries(ctx.sessionManager.getBranch())) {
        deliveredIds.add(id);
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
      sessionGen += 1;
      isShutDown = true;
      forcedCommandPrompt = undefined;
      clearReconcileRetry();
      for (const ctrl of activeTreeExpansions.values()) {
        ctrl.abort();
      }
      activeTreeExpansions.clear();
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
          const validated = validateBriefingSpec(JSON.parse(readFileSync(DEMO_PATH, "utf8")));
          const { spec, attachments } = extractLocalAttachments(validated, dirname(DEMO_PATH));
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
          ctx.ui.notify(`Demo briefing open: ${created.url}`, "info");
        } catch (err) {
          ctx.ui.notify(
            `Failed to open demo: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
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
          ctx.ui.notify(
            `Status error: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
        }
      },
    });

    pi.registerCommand("brief-open", {
      description: "Re-open the latest (or specified) active briefing in your browser",
      handler: async (args, ctx) => {
        latestCtx = ctx;
        const id = args.trim();
        const target = id ? openBriefings.get(id) : Array.from(openBriefings.values()).at(-1);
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
        const target = id ? openBriefings.get(id) : Array.from(openBriefings.values()).at(-1);
        if (!target) {
          ctx.ui.notify("No open briefing to cancel", "warning");
          return;
        }
        try {
          const outcome = await hubClient.cancel(target.id);
          if (outcome.status === "completed") {
            // Submission beat cancel: deliver the real feedback instead of discarding it!
            deliverCompleted(target.id, target.title, outcome.feedback);
            ctx.ui.notify(
              `Briefing "${target.title}" was already submitted — delivered feedback instead`,
              "info",
            );
          } else {
            deliverCancelled(target.id, target.title);
            ctx.ui.notify(`Cancelled briefing: ${target.title}`, "info");
          }
        } catch (err) {
          if (err instanceof HubNotFoundError) {
            dropExpired(target.id);
            ctx.ui.notify(`Briefing "${target.title}" had already expired`, "info");
          } else {
            ctx.ui.notify(
              `Cancel failed: ${err instanceof Error ? err.message : String(err)}`,
              "error",
            );
          }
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
