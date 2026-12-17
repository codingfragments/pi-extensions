import { existsSync, readFileSync, statSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { type AttachmentPayload, extractLocalAttachments } from "./attachments.ts";
import {
  BRIEFING_JSON_SCHEMA,
  type BriefingOutcome,
  buildMcpInstructions,
  validateBriefingSpec,
} from "./schema.ts";

export type HoldMode = "auto" | "progress" | "elicitation" | "none";

export type ClientProfile = {
  name: string;
  needles: string[];
  hold: Exclude<HoldMode, "auto">;
  maxWaitSecs: number;
  elicitationMaxWaitSecs?: number;
};

export const MCP_CLIENT_PROFILES: readonly ClientProfile[] = [
  {
    name: "codex",
    needles: ["codex"],
    hold: "elicitation",
    maxWaitSecs: 280,
    elicitationMaxWaitSecs: 14_400,
  },
  {
    name: "claude-code",
    needles: ["claude-code", "claude code"],
    hold: "progress",
    maxWaitSecs: 86_400,
  },
  {
    name: "claude-cowork",
    needles: ["cowork", "claude-desktop", "claude desktop", "claude-ai"],
    hold: "progress",
    maxWaitSecs: 50,
  },
  {
    name: "gemini",
    needles: ["gemini"],
    hold: "progress",
    maxWaitSecs: 540,
  },
  {
    name: "vscode",
    needles: ["vscode", "visual studio code", "copilot"],
    hold: "progress",
    maxWaitSecs: 280,
  },
  {
    name: "cursor",
    needles: ["cursor", "windsurf"],
    hold: "progress",
    maxWaitSecs: 50,
  },
  {
    name: "default",
    needles: [],
    hold: "progress",
    maxWaitSecs: 50,
  },
];

export function matchClientProfile(clientName: string | undefined): ClientProfile {
  const lower = (clientName ?? "").toLowerCase();
  if (lower) {
    for (const profile of MCP_CLIENT_PROFILES) {
      if (profile.needles.some((needle) => lower.includes(needle))) {
        return profile;
      }
    }
  }
  return MCP_CLIENT_PROFILES[MCP_CLIENT_PROFILES.length - 1];
}

export function resolveHoldStrategy(options: {
  clientName?: string;
  supportsElicitation: boolean;
  configuredHold?: HoldMode;
  configuredMaxWaitSecs?: number;
  requestedWaitSecs?: number;
}): { hold: Exclude<HoldMode, "auto">; maxWaitSecs: number; profile: ClientProfile } {
  const profile = matchClientProfile(options.clientName);
  const requested =
    options.configuredHold && options.configuredHold !== "auto"
      ? options.configuredHold
      : profile.hold;

  let hold: Exclude<HoldMode, "auto"> = requested;
  if (hold === "elicitation" && !options.supportsElicitation) {
    hold = "progress";
  }

  const defaultCeiling =
    hold === "elicitation" && profile.elicitationMaxWaitSecs
      ? profile.elicitationMaxWaitSecs
      : profile.maxWaitSecs;
  const ceiling = options.configuredMaxWaitSecs ?? defaultCeiling;
  const maxWaitSecs =
    options.requestedWaitSecs !== undefined
      ? Math.max(1, Math.min(Math.floor(options.requestedWaitSecs), ceiling))
      : ceiling;
  return { hold, maxWaitSecs, profile };
}

export type McpBackend = {
  create(
    spec: unknown,
    meta: { sessionId?: string; harness?: string; attachments?: AttachmentPayload[] },
  ): Promise<{ briefingId: string; url: string; status: "active" }>;
  wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<BriefingOutcome>;
  getOutcome(id: string): Promise<BriefingOutcome>;
  cancel(id: string): Promise<BriefingOutcome>;
};

export type CreateMcpServerOptions = {
  backend: McpBackend;
  proactive?: boolean;
  holdMode?: HoldMode;
  maxWaitSecs?: number;
  heartbeatIntervalMs?: number;
  cwd?: string;
  sessionId?: string;
  harness?: string;
  onCreated?: (created: { briefingId: string; url: string }) => void;
};

const MAX_MCP_INLINE_IMAGES = 6;
const MAX_MCP_IMAGE_BYTES = 6 * 1024 * 1024;

function buildOutcomeContentBlocks(
  outcome: BriefingOutcome,
  pendingHint?: string,
): Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> {
  const imageBlocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
  const omittedSnapshots: string[] = [];

  if (outcome.status === "completed" && outcome.feedback.visualMarkups) {
    for (const vm of outcome.feedback.visualMarkups) {
      if (!vm.annotatedImagePath) continue;
      if (imageBlocks.length >= MAX_MCP_INLINE_IMAGES) {
        omittedSnapshots.push(vm.annotatedImagePath);
        continue;
      }
      if (!existsSync(vm.annotatedImagePath)) {
        omittedSnapshots.push(vm.annotatedImagePath);
        continue;
      }
      try {
        const stat = statSync(vm.annotatedImagePath);
        if (stat.size === 0 || stat.size > MAX_MCP_IMAGE_BYTES) {
          omittedSnapshots.push(vm.annotatedImagePath);
          continue;
        }
        imageBlocks.push({
          type: "image",
          data: readFileSync(vm.annotatedImagePath).toString("base64"),
          mimeType: "image/png",
        });
      } catch {
        omittedSnapshots.push(vm.annotatedImagePath);
      }
    }
  }

  const payload =
    outcome.status === "pending" && pendingHint
      ? { ...outcome, hint: pendingHint }
      : omittedSnapshots.length > 0
        ? {
            ...outcome,
            inlineImagesAttached: imageBlocks.length,
            omittedSnapshotPaths: omittedSnapshots,
          }
        : outcome;

  return [{ type: "text", text: JSON.stringify(payload) }, ...imageBlocks];
}

export function createBriefingMcpServer(options: CreateMcpServerOptions): Server {
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10_000;
  const server = new Server(
    { name: "pi-briefing", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      instructions: buildMcpInstructions(Boolean(options.proactive)),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "brief_user",
        description:
          "Validate and open a paced browser briefing. Returns `{ briefingId, url, status: 'active' }` immediately so you can show the link to the user, then call `await_briefing` (or `get_briefing_result` later).",
        inputSchema: BRIEFING_JSON_SCHEMA,
      },
      {
        name: "await_briefing",
        description:
          "Wait for an open briefing to be submitted or cancelled and return the user's structured feedback (`completed`, `cancelled`, or `pending` if the client wait budget elapsed — in which case call again or use `get_briefing_result`).",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["briefingId"],
          properties: {
            briefingId: { type: "string", description: "The briefingId returned by brief_user." },
            waitSeconds: {
              type: "number",
              minimum: 1,
              description: "Optional custom wait budget in seconds.",
            },
          },
        },
      },
      {
        name: "get_briefing_result",
        description:
          "Non-blocking check for a briefing's current status and stored feedback (`pending`, `completed`, or `cancelled`). Use this after the user says they submitted on harnesses with strict tool timeouts, or to recover a briefing across sessions.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["briefingId"],
          properties: {
            briefingId: { type: "string", description: "The briefingId to inspect." },
          },
        },
      },
      {
        name: "cancel_briefing",
        description: "Cancel an active briefing by id.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["briefingId"],
          properties: {
            briefingId: { type: "string", description: "The briefingId to cancel." },
          },
        },
      },
    ],
  }));

  async function waitWithProgress(
    briefingId: string,
    maxWaitMs: number,
    sendProgress: boolean,
    progressToken: string | number | undefined,
    sendNotification: (notification: {
      method: "notifications/progress";
      params: { progressToken: string | number; progress: number; message?: string };
    }) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<BriefingOutcome> {
    let tick = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    if (sendProgress && progressToken !== undefined) {
      timer = setInterval(() => {
        tick += 1;
        void sendNotification({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: tick,
            message: `Waiting for briefing ${briefingId} submission...`,
          },
        }).catch(() => {});
      }, heartbeatIntervalMs);
    }
    try {
      return await options.backend.wait(briefingId, maxWaitMs, signal);
    } finally {
      if (timer) clearInterval(timer);
    }
  }

  async function waitWithElicitation(
    briefingId: string,
    url: string | undefined,
    deadlineMs: number,
    fallbackCapMs: number,
    progressToken: string | number | undefined,
    relatedRequestId: string | number | undefined,
    sendNotification: (notification: {
      method: "notifications/progress";
      params: { progressToken: string | number; progress: number; message?: string };
    }) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<BriefingOutcome> {
    const remaining = Math.max(0, deadlineMs - Date.now());
    if (remaining <= 0) {
      return { briefingId, status: "pending", ...(url ? { url } : {}) };
    }

    const waitAbort = new AbortController();
    const elicitAbort = new AbortController();
    const onOuterAbort = () => {
      waitAbort.abort();
      elicitAbort.abort();
    };
    if (signal?.aborted) {
      onOuterAbort();
      return { briefingId, status: "pending", ...(url ? { url } : {}) };
    }
    signal?.addEventListener("abort", onOuterAbort, { once: true });

    const waitPromise = options.backend.wait(briefingId, remaining, waitAbort.signal);
    const elicitPromise = server
      .elicitInput(
        {
          mode: "form",
          message: url
            ? `Briefing is open at ${url}. Review and click Submit in the browser (decline here to cancel the briefing).`
            : `Briefing ${briefingId} is open. Review and click Submit in the browser (decline here to cancel).`,
          requestedSchema: {
            type: "object",
            properties: {
              submitted: {
                type: "boolean",
                title: "Submitted in browser",
                description: "Confirm once you have clicked Submit in the browser.",
              },
            },
          },
        },
        {
          signal: elicitAbort.signal,
          timeout: remaining,
          ...(relatedRequestId !== undefined ? { relatedRequestId } : {}),
        },
      )
      .then((res) => ({ kind: "elicit" as const, res }))
      .catch((err) => ({ kind: "elicit_error" as const, err }));

    try {
      const winner = await Promise.race([
        waitPromise.then((outcome) => ({ kind: "wait" as const, outcome })),
        elicitPromise,
      ]);

      if (winner.kind === "wait") {
        elicitAbort.abort();
        return winner.outcome;
      }

      waitAbort.abort();

      if (signal?.aborted) {
        return { briefingId, status: "pending", ...(url ? { url } : {}) };
      }

      if (winner.kind === "elicit") {
        if (winner.res.action === "decline" || winner.res.action === "cancel") {
          return await options.backend.cancel(briefingId);
        }
        const current = await options.backend.getOutcome(briefingId);
        if (current.status !== "pending") return current;
        const left = Math.max(0, Math.min(deadlineMs - Date.now(), fallbackCapMs));
        if (left <= 0) return current;
        return await waitWithProgress(
          briefingId,
          left,
          true,
          progressToken,
          sendNotification,
          signal,
        );
      }

      // Elicitation failed or timed out — fall back to remaining bounded progress wait.
      const left = Math.max(0, Math.min(deadlineMs - Date.now(), fallbackCapMs));
      if (left <= 0) return { briefingId, status: "pending", ...(url ? { url } : {}) };
      return await waitWithProgress(
        briefingId,
        left,
        true,
        progressToken,
        sendNotification,
        signal,
      );
    } finally {
      waitAbort.abort();
      elicitAbort.abort();
      signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    if (name === "brief_user") {
      try {
        const validated = validateBriefingSpec(args);
        const extracted = options.cwd
          ? extractLocalAttachments(validated, options.cwd)
          : { spec: validated, attachments: [] };
        const clientInfo = server.getClientVersion();
        const harness = options.harness ?? clientInfo?.name ?? "mcp";
        const sessionId =
          options.sessionId ??
          process.env.BRIEFING_SESSION ??
          process.env.CLAUDE_CODE_SESSION_ID ??
          process.env.CODEX_THREAD_ID ??
          undefined;

        const created = await options.backend.create(extracted.spec, {
          sessionId,
          harness,
          attachments: extracted.attachments,
        });
        options.onCreated?.(created);

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ...created,
                nextStep:
                  "Show the URL to the user, then call await_briefing with this briefingId (or get_briefing_result later if your harness enforces short timeouts).",
              }),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    }

    if (name === "await_briefing") {
      const briefingId = typeof args.briefingId === "string" ? args.briefingId.trim() : "";
      if (!briefingId) {
        return { isError: true, content: [{ type: "text", text: "briefingId is required" }] };
      }
      try {
        const existing = await options.backend.getOutcome(briefingId);
        if (existing.status !== "pending") {
          return { content: buildOutcomeContentBlocks(existing) };
        }

        const clientVersion = server.getClientVersion();
        const clientCaps = server.getClientCapabilities();
        const supportsElicitation = Boolean(
          clientCaps &&
            "elicitation" in clientCaps &&
            clientCaps.elicitation &&
            typeof clientCaps.elicitation === "object" &&
            "form" in clientCaps.elicitation &&
            Boolean((clientCaps.elicitation as { form?: unknown }).form),
        );
        const requestedWaitSecs =
          typeof args.waitSeconds === "number" &&
          Number.isFinite(args.waitSeconds) &&
          args.waitSeconds > 0
            ? Math.floor(args.waitSeconds)
            : undefined;

        const strategy = resolveHoldStrategy({
          clientName: clientVersion?.name,
          supportsElicitation,
          configuredHold: options.holdMode,
          configuredMaxWaitSecs: options.maxWaitSecs,
          requestedWaitSecs,
        });

        const progressToken = request.params._meta?.progressToken;
        const maxWaitMs = strategy.maxWaitSecs * 1000;
        const deadlineMs = Date.now() + maxWaitMs;
        const fallbackCapMs = strategy.profile.maxWaitSecs * 1000;

        let outcome: BriefingOutcome;
        if (strategy.hold === "elicitation") {
          outcome = await waitWithElicitation(
            briefingId,
            existing.url,
            deadlineMs,
            fallbackCapMs,
            progressToken,
            extra.requestId,
            (n) => extra.sendNotification(n),
            extra.signal,
          );
        } else {
          outcome = await waitWithProgress(
            briefingId,
            maxWaitMs,
            strategy.hold === "progress",
            progressToken,
            (n) => extra.sendNotification(n),
            extra.signal,
          );
        }

        return {
          content: buildOutcomeContentBlocks(
            outcome,
            "Briefing is still open. Call await_briefing again to keep waiting, or ask the user to tell you when submitted and call get_briefing_result.",
          ),
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    }

    if (name === "get_briefing_result") {
      const briefingId = typeof args.briefingId === "string" ? args.briefingId.trim() : "";
      if (!briefingId) {
        return { isError: true, content: [{ type: "text", text: "briefingId is required" }] };
      }
      try {
        const outcome = await options.backend.getOutcome(briefingId);
        return { content: buildOutcomeContentBlocks(outcome) };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    }

    if (name === "cancel_briefing") {
      const briefingId = typeof args.briefingId === "string" ? args.briefingId.trim() : "";
      if (!briefingId) {
        return { isError: true, content: [{ type: "text", text: "briefingId is required" }] };
      }
      try {
        const outcome = await options.backend.cancel(briefingId);
        return { content: buildOutcomeContentBlocks(outcome) };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    }

    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
    };
  });

  return server;
}

export async function runStdioMcpServer(options: CreateMcpServerOptions): Promise<void> {
  const server = createBriefingMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
