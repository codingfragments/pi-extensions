import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  type AttachmentPayload,
  MAX_SNAPSHOT_BYTES,
  MAX_TOTAL_ATTACHMENTS_BYTES,
  mimeForAttachmentName,
} from "./attachments.ts";
import { DEFAULT_HUB_BIND, DEFAULT_HUB_PORT, DEFAULT_IDLE_EXIT_MS } from "./config.ts";
import { type HoldMode, type McpBackend, createBriefingMcpServer } from "./mcp-server.ts";
import {
  MAX_BRIEFING_BYTES,
  MAX_SUBMISSION_BYTES,
  MAX_USER_TEXT_CHARS,
  ValidationError,
} from "./schema.ts";
import {
  type BriefingDraft,
  type BriefingEvent,
  BriefingStore,
  DraftConflictError,
} from "./store.ts";
import {
  type TreeExpandRequestPayload,
  type TreeExpandResponsePayload,
  applyLlmExpansion,
  applyStaticBranch,
  collectTreePath,
  findStaticNextNodeSpec,
  initDecisionTreeState,
  isTreeAtLimit,
  summarizeAnswerChoice,
  validateTreeExpandResponsePayload,
} from "./tree-expander.ts";

export const HUB_PROTOCOL_VERSION = "1.2.0";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = dirname(SRC_DIR);
const UI_DIR = join(SRC_DIR, "ui");
const NODE_MODULES_DIR = join(EXT_ROOT, "node_modules");

// Account for base64 expansion (~4/3) of max attachments + briefing spec + JSON envelope overhead.
export const MAX_AGENT_CREATE_BYTES =
  Math.ceil((MAX_TOTAL_ATTACHMENTS_BYTES * 4) / 3) + MAX_BRIEFING_BYTES + 2 * 1024 * 1024;
const MAX_WAIT_SECS = 60;
const DEFAULT_WAIT_SECS = 30;
const SWEEP_INTERVAL_MS = 60_000;
const SSE_KEEPALIVE_MS = 20_000;
const DEFAULT_MCP_SESSION_IDLE_MS = 10 * 60_000;
const DEFAULT_TREE_EXPAND_TIMEOUT_MS = 45_000;

export type HubMetadata = {
  version: string;
  instanceId: string;
  pid: number;
  bind: string;
  port: number;
  origin: string;
  controlSecret: string;
  startedAt: number;
};

export type StartHubOptions = {
  stateDir: string;
  bind?: string;
  port?: number;
  publicOrigin?: string;
  proactive?: boolean;
  onDemand?: boolean;
  idleExitMs?: number;
  enableMcp?: boolean;
  holdMode?: HoldMode;
  maxWaitSecs?: number;
  treeExpandTimeoutMs?: number;
  onIdleShutdown?: () => void;
};

type AssetEntry = {
  path: string;
  contentType: string;
};

function buildAssetMap(): Map<string, AssetEntry> {
  const map = new Map<string, AssetEntry>();
  const register = (name: string, filePath: string, contentType: string) => {
    map.set(name, { path: filePath, contentType });
  };
  register("page.css", join(UI_DIR, "page.css"), "text/css; charset=utf-8");
  register(
    "markup-editor.js",
    join(UI_DIR, "markup-editor.js"),
    "application/javascript; charset=utf-8",
  );
  register(
    "question-tree.js",
    join(UI_DIR, "question-tree.js"),
    "application/javascript; charset=utf-8",
  );
  register("page.js", join(UI_DIR, "page.js"), "application/javascript; charset=utf-8");
  register(
    "marked.min.js",
    join(NODE_MODULES_DIR, "marked", "marked.min.js"),
    "application/javascript; charset=utf-8",
  );
  register(
    "purify.min.js",
    join(NODE_MODULES_DIR, "dompurify", "dist", "purify.min.js"),
    "application/javascript; charset=utf-8",
  );
  register(
    "highlight.min.js",
    join(NODE_MODULES_DIR, "@highlightjs", "cdn-assets", "highlight.min.js"),
    "application/javascript; charset=utf-8",
  );
  register(
    "github.min.css",
    join(NODE_MODULES_DIR, "@highlightjs", "cdn-assets", "styles", "github.min.css"),
    "text/css; charset=utf-8",
  );
  register(
    "github-dark.min.css",
    join(NODE_MODULES_DIR, "@highlightjs", "cdn-assets", "styles", "github-dark.min.css"),
    "text/css; charset=utf-8",
  );
  register(
    "mermaid.min.js",
    join(NODE_MODULES_DIR, "mermaid", "dist", "mermaid.min.js"),
    "application/javascript; charset=utf-8",
  );
  register(
    "vega.min.js",
    join(NODE_MODULES_DIR, "vega", "build", "vega.min.js"),
    "application/javascript; charset=utf-8",
  );
  register(
    "vega-lite.min.js",
    join(NODE_MODULES_DIR, "vega-lite", "build", "vega-lite.min.js"),
    "application/javascript; charset=utf-8",
  );
  register(
    "vega-embed.min.js",
    join(NODE_MODULES_DIR, "vega-embed", "build", "vega-embed.min.js"),
    "application/javascript; charset=utf-8",
  );
  return map;
}

const ASSETS = buildAssetMap();

function isLoopbackBind(bind: string): boolean {
  return bind === "127.0.0.1" || bind === "localhost" || bind === "::1";
}

function buildAllowedHosts(bind: string, port: number, publicOrigin?: string): Set<string> {
  const hosts = new Set<string>();
  const formattedBind = bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind;
  hosts.add(`${formattedBind}:${port}`);
  if (isLoopbackBind(bind)) {
    hosts.add(`127.0.0.1:${port}`);
    hosts.add(`localhost:${port}`);
    hosts.add(`[::1]:${port}`);
  }
  if (publicOrigin) {
    try {
      const u = new URL(publicOrigin);
      hosts.add(u.host);
    } catch {
      // Already validated by config.
    }
  }
  return hosts;
}

function buildAllowedOrigins(bind: string, port: number, publicOrigin?: string): Set<string> {
  const origins = new Set<string>();
  const formattedBind = bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind;
  origins.add(`http://${formattedBind}:${port}`);
  if (isLoopbackBind(bind)) {
    origins.add(`http://127.0.0.1:${port}`);
    origins.add(`http://localhost:${port}`);
    origins.add(`http://[::1]:${port}`);
  }
  if (publicOrigin) {
    try {
      origins.add(new URL(publicOrigin).origin);
    } catch {
      // Already validated.
    }
  }
  return origins;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new BodyTooLargeError(`Request body exceeds ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new ValidationError("Invalid JSON body"));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

class BodyTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BodyTooLargeError";
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendHtml(res: ServerResponse, status: number, html: string, nonce: string): void {
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data: blob:",
    "media-src 'self' https:",
    "connect-src 'self'",
    "font-src 'self' data:",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
  ].join("; ");

  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": csp,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end(html);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireLock(stateDir: string): () => void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lockPath = join(stateDir, ".hub.lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, `${process.pid}\n`, "utf8");
      closeSync(fd);
      return () => {
        try {
          const content = readFileSync(lockPath, "utf8").trim();
          if (content === String(process.pid)) {
            rmSync(lockPath, { force: true });
          }
        } catch {
          // Ignore cleanup errors.
        }
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      try {
        const existingPid = Number(readFileSync(lockPath, "utf8").trim());
        if (existingPid > 0 && isPidAlive(existingPid)) {
          throw new Error(`Another briefing hub is already running (pid ${existingPid})`);
        }
      } catch (readErr) {
        if (readErr instanceof Error && readErr.message.startsWith("Another briefing hub")) {
          throw readErr;
        }
      }
      // Stale lockfile from crashed process.
      rmSync(lockPath, { force: true });
    }
  }
  throw new Error("Could not acquire briefing hub lock");
}

type ManagedMcpSession = {
  transport: StreamableHTTPServerTransport;
  lastUsedAt: number;
  inFlight: number;
};

type SseClient = {
  res: ServerResponse;
  sessionId?: string;
  canExpand: boolean;
};

type PendingTreeExpansion = {
  briefingId: string;
  targetClient: SseClient;
  resolve: (res: TreeExpandResponsePayload) => void;
  cancel: (reason: string) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class BriefingHub {
  readonly store: BriefingStore;
  readonly server: HttpServer;
  readonly meta: HubMetadata;
  private readonly stateDir: string;
  private readonly releaseLock: () => void;
  private readonly sseClients = new Set<SseClient>();
  private readonly mcpTransports = new Map<string, ManagedMcpSession>();
  private readonly pendingTreeExpansions = new Map<string, PendingTreeExpansion>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private readonly keepaliveTimer: ReturnType<typeof setInterval>;
  private readonly idleTimer?: ReturnType<typeof setInterval>;
  private readonly unsubscribeStore: () => void;
  private lastActivityAt = Date.now();
  private closed = false;

  private constructor(
    store: BriefingStore,
    server: HttpServer,
    meta: HubMetadata,
    stateDir: string,
    releaseLock: () => void,
    options: StartHubOptions,
  ) {
    this.store = store;
    this.server = server;
    this.meta = meta;
    this.stateDir = stateDir;
    this.releaseLock = releaseLock;

    this.unsubscribeStore = this.store.subscribe((event) => {
      this.lastActivityAt = Date.now();
      if (event.type === "cancelled" || event.type === "completed" || event.type === "expired") {
        this.cancelTreeExpansionsForBriefing(
          event.briefingId,
          `Briefing ${event.briefingId} ${event.type}`,
        );
      }
      this.broadcastSse(event);
    });

    const idleExitMs = options.onDemand ? (options.idleExitMs ?? DEFAULT_IDLE_EXIT_MS) : 0;
    const mcpIdleTtlMs = idleExitMs > 0 ? idleExitMs : DEFAULT_MCP_SESSION_IDLE_MS;

    this.sweepTimer = setInterval(() => {
      this.store.sweep();
      this.sweepIdleMcpSessions(mcpIdleTtlMs);
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();

    this.keepaliveTimer = setInterval(() => {
      for (const client of this.sseClients) {
        try {
          client.res.write(": keepalive\n\n");
        } catch {
          this.sseClients.delete(client);
        }
      }
    }, SSE_KEEPALIVE_MS);
    this.keepaliveTimer.unref?.();

    if (idleExitMs > 0) {
      this.idleTimer = setInterval(
        () => {
          if (this.closed) return;
          this.sweepIdleMcpSessions(mcpIdleTtlMs);
          let hasActiveMcpCall = false;
          for (const sess of this.mcpTransports.values()) {
            if (sess.inFlight > 0) {
              hasActiveMcpCall = true;
              break;
            }
          }
          const busy = this.store.activeCount() > 0 || this.sseClients.size > 0 || hasActiveMcpCall;
          if (busy) {
            this.lastActivityAt = Date.now();
            return;
          }
          if (Date.now() - this.lastActivityAt >= idleExitMs) {
            void this.close().then(() => {
              options.onIdleShutdown?.();
            });
          }
        },
        Math.min(2_000, Math.max(250, Math.floor(idleExitMs / 4))),
      );
      this.idleTimer.unref?.();
    }
  }

  static async start(options: StartHubOptions): Promise<BriefingHub> {
    const bind = options.bind ?? DEFAULT_HUB_BIND;
    const requestedPort = options.port ?? DEFAULT_HUB_PORT;
    const releaseLock = acquireLock(options.stateDir);
    let hub: BriefingHub | undefined;

    try {
      const store = new BriefingStore(options.stateDir);
      const instanceId = randomUUID();
      const controlSecret = randomBytes(24).toString("hex");

      let allowedHosts = new Set<string>();
      let allowedOrigins = new Set<string>();
      let origin = "";

      const mcpBackend: McpBackend = {
        async create(spec, meta) {
          const rec = store.create(spec, meta);
          return { briefingId: rec.id, url: `${origin}/briefing/${rec.id}`, status: "active" };
        },
        async wait(id, timeoutMs, signal) {
          return store.wait(id, timeoutMs, { origin, signal });
        },
        async getOutcome(id) {
          const rec = store.get(id);
          if (!rec) throw new Error(`Briefing not found: ${id}`);
          return store.outcomeFor(rec, origin);
        },
        async cancel(id) {
          const rec = store.cancel(id);
          return store.outcomeFor(rec, origin);
        },
      };

      const httpServer = createServer((req, res) => {
        void handleRequest(req, res).catch((err) => {
          if (res.headersSent) {
            res.end();
            return;
          }
          if (err instanceof BodyTooLargeError) {
            sendJson(res, 413, { error: err.message });
          } else if (err instanceof ValidationError) {
            sendJson(res, 400, { error: err.message });
          } else {
            sendJson(res, 500, {
              error: err instanceof Error ? err.message : "Internal server error",
            });
          }
        });
      });

      const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (hub) hub.lastActivityAt = Date.now();
        const method = req.method ?? "GET";
        const hostHeader = (req.headers.host ?? "").trim();
        if (!hostHeader || !allowedHosts.has(hostHeader)) {
          sendJson(res, 403, { error: `Forbidden Host header: ${hostHeader || "(missing)"}` });
          return;
        }

        const parsedUrl = new URL(req.url ?? "/", `http://${hostHeader}`);
        const pathname = parsedUrl.pathname;

        // Health & control endpoints
        if (method === "GET" && pathname === "/healthz") {
          sendJson(res, 200, {
            ok: true,
            instanceId,
            version: HUB_PROTOCOL_VERSION,
            origin,
            activeCount: store.activeCount(),
            pid: process.pid,
          });
          return;
        }

        if (method === "POST" && pathname === "/control/shutdown") {
          const provided = String(req.headers["x-briefing-secret"] ?? "");
          if (!provided || !safeEqual(provided, controlSecret)) {
            sendJson(res, 403, { error: "Invalid control secret" });
            return;
          }
          sendJson(res, 200, { ok: true, shuttingDown: true });
          setTimeout(() => {
            void hub?.close();
          }, 20);
          return;
        }

        // Static bundled assets (offline, zero CDN)
        if (method === "GET" && pathname.startsWith("/assets/")) {
          const assetName = pathname.slice("/assets/".length);
          const entry = ASSETS.get(assetName);
          if (!entry || !existsSync(entry.path)) {
            sendJson(res, 404, { error: "Asset not found" });
            return;
          }
          const content = readFileSync(entry.path);
          res.writeHead(200, {
            "Content-Type": entry.contentType,
            "Cache-Control": "public, max-age=3600",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(content);
          return;
        }

        // Dashboard page
        if (method === "GET" && pathname === "/") {
          const nonce = randomBytes(16).toString("base64");
          const rawHtml = readFileSync(join(UI_DIR, "dashboard.html"), "utf8");
          sendHtml(res, 200, rawHtml.replaceAll("__CSP_NONCE__", nonce), nonce);
          return;
        }

        // Local media attachment route: /briefing/:id/media/:name
        const mediaMatch = pathname.match(/^\/briefing\/([^/]+)\/media\/([^/]+)$/);
        if (method === "GET" && mediaMatch) {
          const id = decodeURIComponent(mediaMatch[1]);
          const fileName = decodeURIComponent(mediaMatch[2]);
          const filePath = store.getAttachmentPath(id, fileName);
          const mime = mimeForAttachmentName(fileName);
          if (!filePath || !mime) {
            sendJson(res, 404, { error: "Media not found" });
            return;
          }
          const stat = statSync(filePath);
          const content = readFileSync(filePath);
          res.writeHead(200, {
            "Content-Type": mime,
            "Content-Length": String(stat.size),
            "Cache-Control": "private, max-age=3600",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(content);
          return;
        }

        // Briefing SPA page: /briefing/:id
        const pageMatch = pathname.match(/^\/briefing\/([^/]+)$/);
        if (method === "GET" && pageMatch) {
          const id = decodeURIComponent(pageMatch[1]);
          if (!store.get(id)) {
            sendJson(res, 404, { error: "Briefing not found" });
            return;
          }
          const nonce = randomBytes(16).toString("base64");
          const rawHtml = readFileSync(join(UI_DIR, "page.html"), "utf8");
          const rendered = rawHtml
            .replaceAll("__CSP_NONCE__", nonce)
            .replaceAll("__BRIEFING_ID_JSON__", JSON.stringify(id));
          sendHtml(res, 200, rendered, nonce);
          return;
        }

        // Browser API (/api/*) — enforce Origin header on writes
        if (pathname.startsWith("/api/")) {
          if (method !== "GET" && method !== "HEAD") {
            const originHeader = (req.headers.origin ?? "").trim();
            if (!originHeader || !allowedOrigins.has(originHeader)) {
              sendJson(res, 403, {
                error: `Forbidden Origin header: ${originHeader || "(missing)"}`,
              });
              return;
            }
          }

          if (method === "GET" && pathname === "/api/briefings") {
            const items = store.list().map((r) => store.toSummary(r, origin));
            sendJson(res, 200, { briefings: items });
            return;
          }

          const treeExpandMatch = pathname.match(/^\/api\/briefings\/([^/]+)\/tree\/expand$/);
          if (treeExpandMatch && method === "POST") {
            const id = decodeURIComponent(treeExpandMatch[1]);
            // Read request body BEFORE fetching the authoritative store record so concurrent writes
            // arriving during body parsing are never missed by the expectedTreeUpdatedAt check.
            const body = (await readJsonBody(req, MAX_SUBMISSION_BYTES)) as {
              nodeId?: unknown;
              selected?: unknown;
              answer?: unknown;
              forceDynamic?: unknown;
              expectedTreeUpdatedAt?: unknown;
              mode?: unknown;
            };
            const rec = store.get(id);
            if (!rec) {
              sendJson(res, 404, { error: "Briefing not found" });
              return;
            }
            if (rec.status !== "active") {
              sendJson(res, 409, {
                error: `Briefing is already ${rec.status}`,
                status: rec.status,
              });
              return;
            }
            const treeSpec = rec.spec.decisionTree;
            if (!treeSpec) {
              sendJson(res, 400, { error: "This briefing does not define a decisionTree" });
              return;
            }

            const nodeId = typeof body.nodeId === "string" ? body.nodeId.trim() : "";
            const currentTree = rec.draft.decisionTree ?? initDecisionTreeState(treeSpec);
            const currentNode = currentTree.nodes[nodeId];
            if (!currentNode) {
              sendJson(res, 404, { error: `Tree node not found: ${nodeId}` });
              return;
            }
            if (
              typeof body.expectedTreeUpdatedAt === "number" &&
              Number.isFinite(body.expectedTreeUpdatedAt) &&
              currentTree.updatedAt !== body.expectedTreeUpdatedAt
            ) {
              sendJson(res, 409, {
                error: "Decision tree was updated in another tab",
                code: "tree_conflict",
                tree: currentTree,
                draft: rec.draft,
              });
              return;
            }

            const rawSelected = body.selected ?? [];
            if (!Array.isArray(rawSelected) || rawSelected.some((s) => typeof s !== "string")) {
              throw new ValidationError("selected must be an array of strings");
            }
            const selected = Array.from(new Set(rawSelected as string[]));
            const offered = new Set((currentNode.options ?? []).map((o) => o.label));
            if (offered.size === 0 && selected.length > 0) {
              throw new ValidationError("selected must be empty for an open tree node");
            }
            if (!currentNode.multiSelect && selected.length > 1) {
              throw new ValidationError("selected allows at most one option on this node");
            }
            for (const choice of selected) {
              if (!offered.has(choice)) {
                throw new ValidationError(
                  `Unknown option ${JSON.stringify(choice)} for node ${nodeId}`,
                );
              }
            }

            const rawAnswer = body.answer ?? "";
            if (typeof rawAnswer !== "string" || rawAnswer.length > MAX_USER_TEXT_CHARS) {
              throw new ValidationError(`answer must be a string <= ${MAX_USER_TEXT_CHARS} chars`);
            }
            const answer = rawAnswer.trim();
            if (selected.length === 0 && answer.length === 0) {
              throw new ValidationError("Provide a selection or answer before expanding");
            }

            const actionMode = body.mode === "save" ? "save" : "expand";
            const forceDynamic = Boolean(body.forceDynamic);
            const baseTreeUpdatedAt = currentTree.updatedAt;

            // 1. Save-only mode or terminal node (record answer without expanding next level)
            if (actionMode === "save" || currentNode.terminal) {
              const now = Date.now();
              const branchLabel = summarizeAnswerChoice(selected, answer);
              const nextTree = {
                ...currentTree,
                activeNodeId: nodeId,
                nodes: {
                  ...currentTree.nodes,
                  [nodeId]: {
                    ...currentNode,
                    selected,
                    answer,
                    decisionSummary: branchLabel,
                    status: "answered" as const,
                    updatedAt: now,
                  },
                },
                updatedAt: now,
              };
              const saved = store.updateDecisionTree(id, nextTree);
              sendJson(res, 200, {
                tree: saved.tree,
                draft: saved.draft,
                nextNodeId: nodeId,
                mode: "saved",
                done: Boolean(currentNode.terminal),
              });
              return;
            }

            // 2. Static branch match: ALWAYS honored in static mode; honored in hybrid mode unless forceDynamic
            if (treeSpec.mode === "static" || !forceDynamic) {
              const staticNext = findStaticNextNodeSpec(treeSpec, currentNode, selected, answer);
              if (staticNext) {
                const applied = applyStaticBranch(
                  treeSpec,
                  currentTree,
                  nodeId,
                  selected,
                  answer,
                  staticNext,
                );
                const saved = store.updateDecisionTree(id, applied.tree);
                sendJson(res, 200, {
                  tree: saved.tree,
                  draft: saved.draft,
                  nextNodeId: applied.nextNodeId,
                  mode: "static",
                  done: applied.done,
                  ...(applied.notice ? { notice: applied.notice } : {}),
                });
                return;
              }
            }

            // 3. Static-only tree with no matching nextNodeId -> save cleanly as leaf
            if (treeSpec.mode === "static") {
              const now = Date.now();
              const branchLabel = summarizeAnswerChoice(selected, answer);
              const nextTree = {
                ...currentTree,
                activeNodeId: nodeId,
                nodes: {
                  ...currentTree.nodes,
                  [nodeId]: {
                    ...currentNode,
                    selected,
                    answer,
                    decisionSummary: branchLabel,
                    status: "answered" as const,
                    updatedAt: now,
                  },
                },
                updatedAt: now,
              };
              const saved = store.updateDecisionTree(id, nextTree);
              sendJson(res, 200, {
                tree: saved.tree,
                draft: saved.draft,
                nextNodeId: nodeId,
                mode: "static",
                done: true,
              });
              return;
            }

            // 4. Enforce depth and runtime node limits centrally BEFORE dispatching to LLM
            const limitCheck = isTreeAtLimit(treeSpec, currentTree, currentNode);
            if (limitCheck.atLimit) {
              const now = Date.now();
              const branchLabel = summarizeAnswerChoice(selected, answer);
              const synthesis = `Concluded at ${currentNode.title}: ${branchLabel}`;
              const nextTree = {
                ...currentTree,
                activeNodeId: nodeId,
                nodes: {
                  ...currentTree.nodes,
                  [nodeId]: {
                    ...currentNode,
                    selected,
                    answer,
                    decisionSummary: branchLabel,
                    branchSynthesis: synthesis,
                    status: "answered" as const,
                    updatedAt: now,
                  },
                },
                synthesis,
                updatedAt: now,
              };
              const saved = store.updateDecisionTree(id, nextTree);
              sendJson(res, 200, {
                tree: saved.tree,
                draft: saved.draft,
                nextNodeId: nodeId,
                mode: "saved",
                done: true,
                notice: limitCheck.reason,
              });
              return;
            }

            // 5. Dynamic LLM pass ONLY for Pi-owned briefings with an expansion-capable matching session SSE client
            const expanderClient =
              rec.harness === "pi" && rec.sessionId
                ? hub?.findExpanderClient(rec.sessionId)
                : undefined;
            if (!hub || !expanderClient) {
              const now = Date.now();
              const branchLabel = summarizeAnswerChoice(selected, answer);
              const nextTree = {
                ...currentTree,
                activeNodeId: nodeId,
                nodes: {
                  ...currentTree.nodes,
                  [nodeId]: {
                    ...currentNode,
                    selected,
                    answer,
                    decisionSummary: branchLabel,
                    status: "answered" as const,
                    updatedAt: now,
                  },
                },
                updatedAt: now,
              };
              const saved = store.updateDecisionTree(id, nextTree);
              sendJson(res, 200, {
                tree: saved.tree,
                draft: saved.draft,
                nextNodeId: nodeId,
                mode: "offline",
                notice:
                  "No live Pi session connected for dynamic expansion — answer saved. Connect Pi or submit when ready.",
              });
              return;
            }

            const requestId = randomUUID();
            const activePath = collectTreePath(currentTree, nodeId);
            const existingSiblingLabels = currentTree.edges
              .filter((e) => e.from === nodeId && e.label)
              .map((e) => e.label as string);
            const expandPayload: TreeExpandRequestPayload = {
              requestId,
              briefingId: id,
              sessionId: rec.sessionId,
              briefingTitle: rec.spec.title,
              briefingGoal: rec.spec.goal,
              ...(rec.spec.tray?.runningSummary
                ? { traySummary: rec.spec.tray.runningSummary }
                : {}),
              ...(treeSpec.title ? { treeTitle: treeSpec.title } : {}),
              ...(treeSpec.goal ? { treeGoal: treeSpec.goal } : {}),
              maxDepth: treeSpec.maxDepth ?? 4,
              nodeId,
              currentDepth: currentNode.depth,
              activePath,
              currentNode: {
                id: currentNode.id,
                title: currentNode.title,
                question: currentNode.question,
                ...(currentNode.context ? { context: currentNode.context } : {}),
                ...(currentNode.options ? { options: currentNode.options } : {}),
              },
              selected,
              answer,
              existingSiblingLabels,
            };

            const timeoutMs = options.treeExpandTimeoutMs ?? DEFAULT_TREE_EXPAND_TIMEOUT_MS;
            const reply = await hub.requestTreeExpansion(
              expanderClient,
              expandPayload,
              timeoutMs,
              res,
            );
            if (res.writableEnded || res.destroyed) return;

            if (!reply.ok) {
              const status = reply.error === "Tree expansion timed out" ? 504 : 502;
              sendJson(res, status, { error: reply.error || "Dynamic tree expansion failed" });
              return;
            }

            // Re-read latest record and verify optimistic tree concurrency precondition!
            const freshRec = store.get(id);
            if (!freshRec || freshRec.status !== "active") {
              sendJson(res, 409, {
                error: `Briefing is already ${freshRec?.status ?? "gone"}`,
                status: freshRec?.status,
              });
              return;
            }
            const baseTree = freshRec.draft.decisionTree ?? currentTree;
            if (baseTree.updatedAt !== baseTreeUpdatedAt) {
              sendJson(res, 409, {
                error: "Decision tree changed in another tab while expanding",
                code: "tree_conflict",
                tree: baseTree,
                draft: freshRec.draft,
              });
              return;
            }
            const applied = applyLlmExpansion(treeSpec, baseTree, nodeId, selected, answer, reply);
            const saved = store.updateDecisionTree(id, applied.tree);
            sendJson(res, 200, {
              tree: saved.tree,
              draft: saved.draft,
              nextNodeId: applied.nextNodeId,
              mode: "llm",
              done: applied.done,
              ...(applied.notice ? { notice: applied.notice } : {}),
            });
            return;
          }

          const snapshotMatch = pathname.match(/^\/api\/briefings\/([^/]+)\/markups\/snapshot$/);
          if (snapshotMatch && method === "POST") {
            const id = decodeURIComponent(snapshotMatch[1]);
            const rec = store.get(id);
            if (!rec) {
              sendJson(res, 404, { error: "Briefing not found" });
              return;
            }
            if (rec.status !== "active") {
              sendJson(res, 409, {
                error: `Briefing is already ${rec.status}`,
                status: rec.status,
              });
              return;
            }
            const maxJsonBytes = Math.ceil((MAX_SNAPSHOT_BYTES * 4) / 3) + 64 * 1024;
            const body = (await readJsonBody(req, maxJsonBytes)) as {
              base64?: unknown;
              dataUrl?: unknown;
            };
            const rawStr =
              typeof body.base64 === "string"
                ? body.base64
                : typeof body.dataUrl === "string"
                  ? body.dataUrl
                  : "";
            const cleaned = rawStr.replace(/^data:image\/png;base64,/i, "").trim();
            if (!cleaned) {
              throw new ValidationError("Snapshot base64 PNG data is required");
            }
            const buf = Buffer.from(cleaned, "base64");
            const saved = store.saveSnapshot(id, buf);
            sendJson(res, 201, {
              name: saved.name,
              url: `/briefing/${encodeURIComponent(id)}/media/${encodeURIComponent(saved.name)}`,
            });
            return;
          }

          const apiBriefingMatch = pathname.match(
            /^\/api\/briefings\/([^/]+)(?:\/(draft|complete|cancel))?$/,
          );
          if (apiBriefingMatch) {
            const id = decodeURIComponent(apiBriefingMatch[1]);
            const action = apiBriefingMatch[2];
            const rec = store.get(id);
            if (!rec) {
              sendJson(res, 404, { error: "Briefing not found" });
              return;
            }

            if (!action && method === "GET") {
              sendJson(res, 200, {
                briefingId: rec.id,
                status: rec.status,
                spec: rec.spec,
                draft: rec.draft,
                ...(rec.feedback ? { feedback: rec.feedback } : {}),
                createdAt: rec.createdAt,
                updatedAt: rec.updatedAt,
                ...(rec.finishedAt ? { finishedAt: rec.finishedAt } : {}),
              });
              return;
            }

            if (action === "draft" && method === "PUT") {
              if (rec.status !== "active") {
                sendJson(res, 409, {
                  error: `Briefing is already ${rec.status}`,
                  status: rec.status,
                });
                return;
              }
              const body = (await readJsonBody(
                req,
                MAX_SUBMISSION_BYTES,
              )) as Partial<BriefingDraft>;
              const draft = store.saveDraft(id, body);
              sendJson(res, 200, { draft });
              return;
            }

            if (action === "complete" && method === "POST") {
              if (rec.status !== "active") {
                sendJson(res, 409, {
                  error: `Briefing is already ${rec.status}`,
                  status: rec.status,
                });
                return;
              }
              const revHeader = req.headers["x-briefing-draft-revision"];
              let expectedRevision: number | undefined;
              if (typeof revHeader === "string" && revHeader.trim() !== "") {
                const parsedRev = Number(revHeader.trim());
                if (!Number.isInteger(parsedRev) || parsedRev < 0) {
                  throw new ValidationError("Invalid X-Briefing-Draft-Revision header");
                }
                expectedRevision = parsedRev;
              }
              const body = await readJsonBody(req, MAX_SUBMISSION_BYTES);
              try {
                const updated = store.complete(id, body, origin, expectedRevision);
                sendJson(res, 200, {
                  briefingId: updated.id,
                  status: "completed",
                  feedback: updated.feedback,
                });
              } catch (err) {
                if (err instanceof DraftConflictError) {
                  sendJson(res, 409, {
                    error: err.message,
                    code: "draft_conflict",
                    draft: err.draft,
                  });
                  return;
                }
                throw err;
              }
              return;
            }

            if (action === "cancel" && method === "POST") {
              const updated = store.cancel(id);
              sendJson(res, 200, {
                briefingId: updated.id,
                status: updated.status,
              });
              return;
            }
          }

          sendJson(res, 404, { error: "API route not found" });
          return;
        }

        // Agent API (/agent/*)
        if (pathname.startsWith("/agent/")) {
          if (method === "GET" && pathname === "/agent/events") {
            const sessionFilter = parsedUrl.searchParams.get("sessionId") || undefined;
            const canExpand = parsedUrl.searchParams.get("expand") === "1";
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
              "X-Accel-Buffering": "no",
            });
            res.write(
              `event: ready\ndata: ${JSON.stringify({ ok: true, instanceId, origin })}\n\n`,
            );
            const client: SseClient = { res, sessionId: sessionFilter, canExpand };
            hub?.sseClients.add(client);
            req.on("close", () => {
              hub?.sseClients.delete(client);
            });
            return;
          }

          if (method === "POST" && pathname === "/agent/briefings") {
            const body = (await readJsonBody(req, MAX_AGENT_CREATE_BYTES)) as {
              spec?: unknown;
              sessionId?: string;
              harness?: string;
              attachments?: AttachmentPayload[];
            };
            const rawSpec = body && typeof body === "object" && "spec" in body ? body.spec : body;
            const rec = store.create(rawSpec, {
              sessionId:
                typeof body.sessionId === "string" && body.sessionId.trim()
                  ? body.sessionId.trim()
                  : undefined,
              harness:
                typeof body.harness === "string" && body.harness.trim()
                  ? body.harness.trim()
                  : undefined,
              attachments: Array.isArray(body.attachments) ? body.attachments : undefined,
            });
            sendJson(res, 201, {
              briefingId: rec.id,
              status: "active",
              url: `${origin}/briefing/${rec.id}`,
            });
            return;
          }

          if (method === "GET" && pathname === "/agent/briefings") {
            const sessionId = parsedUrl.searchParams.get("sessionId") || undefined;
            const statusParam = parsedUrl.searchParams.get("status") || undefined;
            const status =
              statusParam === "active" || statusParam === "completed" || statusParam === "cancelled"
                ? statusParam
                : undefined;
            const items = store.list({ sessionId, status }).map((r) => store.toSummary(r, origin));
            sendJson(res, 200, { briefings: items });
            return;
          }

          const agentTreeReplyMatch = pathname.match(
            /^\/agent\/briefings\/([^/]+)\/tree\/expand\/([^/]+)$/,
          );
          if (agentTreeReplyMatch && method === "POST") {
            const id = decodeURIComponent(agentTreeReplyMatch[1]);
            const requestId = decodeURIComponent(agentTreeReplyMatch[2]);
            const rawBody = await readJsonBody(req, MAX_SUBMISSION_BYTES);
            let validatedReply: TreeExpandResponsePayload;
            try {
              validatedReply = validateTreeExpandResponsePayload(rawBody);
            } catch (err) {
              throw new ValidationError(err instanceof Error ? err.message : String(err));
            }
            const matched = hub?.resolveTreeExpansion(id, requestId, validatedReply) ?? false;
            if (!matched) {
              sendJson(res, 404, { error: "Tree expansion request not found or already settled" });
              return;
            }
            sendJson(res, 200, { ok: true });
            return;
          }

          const agentBriefingMatch = pathname.match(
            /^\/agent\/briefings\/([^/]+)(?:\/(wait|cancel))?$/,
          );
          if (agentBriefingMatch) {
            const id = decodeURIComponent(agentBriefingMatch[1]);
            const action = agentBriefingMatch[2];
            const rec = store.get(id);
            if (!rec) {
              sendJson(res, 404, { error: "Briefing not found" });
              return;
            }

            if (!action && method === "GET") {
              sendJson(res, 200, {
                ...store.outcomeFor(rec, origin),
                summary: store.toSummary(rec, origin),
              });
              return;
            }

            if (action === "wait" && method === "GET") {
              const rawTimeout = Number(
                parsedUrl.searchParams.get("timeout_secs") ?? DEFAULT_WAIT_SECS,
              );
              const clampedSecs = Number.isFinite(rawTimeout)
                ? Math.max(1, Math.min(MAX_WAIT_SECS, Math.floor(rawTimeout)))
                : DEFAULT_WAIT_SECS;
              const abort = new AbortController();
              req.on("close", () => abort.abort());
              const outcome = await store.wait(id, clampedSecs * 1000, {
                origin,
                signal: abort.signal,
              });
              if (!res.writableEnded) {
                sendJson(res, 200, outcome);
              }
              return;
            }

            if (action === "cancel" && method === "POST") {
              const updated = store.cancel(id);
              sendJson(res, 200, store.outcomeFor(updated, origin));
              return;
            }
          }

          sendJson(res, 404, { error: "Agent route not found" });
          return;
        }

        // Streamable HTTP MCP endpoint (/mcp)
        if ((options.enableMcp ?? true) && pathname === "/mcp") {
          const sessionHeader = req.headers["mcp-session-id"];
          const mcpSessionId =
            typeof sessionHeader === "string" && sessionHeader.trim()
              ? sessionHeader.trim()
              : undefined;

          if (method === "POST") {
            const body = await readJsonBody(req, MAX_SUBMISSION_BYTES);

            if (mcpSessionId) {
              const managed = hub?.mcpTransports.get(mcpSessionId);
              if (!managed) {
                sendJson(res, 404, {
                  jsonrpc: "2.0",
                  error: { code: -32001, message: "Session not found" },
                  id: null,
                });
                return;
              }
              managed.lastUsedAt = Date.now();
              managed.inFlight += 1;
              try {
                await managed.transport.handleRequest(req, res, body);
              } finally {
                managed.inFlight = Math.max(0, managed.inFlight - 1);
                managed.lastUsedAt = Date.now();
              }
              return;
            }

            if (!isInitializeRequest(body)) {
              sendJson(res, 400, {
                jsonrpc: "2.0",
                error: { code: -32000, message: "Bad Request: missing mcp-session-id" },
                id: null,
              });
              return;
            }

            let managedRef: ManagedMcpSession | undefined;
            const newTransport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => randomUUID(),
              onsessioninitialized: (sid) => {
                managedRef = { transport: newTransport, lastUsedAt: Date.now(), inFlight: 1 };
                hub?.mcpTransports.set(sid, managedRef);
              },
            });
            newTransport.onclose = () => {
              if (newTransport.sessionId) {
                hub?.mcpTransports.delete(newTransport.sessionId);
              }
            };
            const mcpServer = createBriefingMcpServer({
              backend: mcpBackend,
              proactive: options.proactive,
              holdMode: options.holdMode,
              maxWaitSecs: options.maxWaitSecs,
            });
            await mcpServer.connect(newTransport);
            try {
              await newTransport.handleRequest(req, res, body);
            } finally {
              if (managedRef) {
                managedRef.inFlight = Math.max(0, managedRef.inFlight - 1);
                managedRef.lastUsedAt = Date.now();
              }
            }
            return;
          }

          if (method === "GET" || method === "DELETE") {
            if (!mcpSessionId) {
              sendJson(res, 400, { error: "Missing mcp-session-id header" });
              return;
            }
            const managed = hub?.mcpTransports.get(mcpSessionId);
            if (!managed) {
              sendJson(res, 404, { error: "Session not found" });
              return;
            }
            managed.lastUsedAt = Date.now();
            managed.inFlight += 1;
            try {
              await managed.transport.handleRequest(req, res);
            } finally {
              managed.inFlight = Math.max(0, managed.inFlight - 1);
              managed.lastUsedAt = Date.now();
            }
            return;
          }

          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }

        sendJson(res, 404, { error: "Not found" });
      };

      await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(requestedPort, bind, () => {
          httpServer.off("error", reject);
          resolve();
        });
      });

      const addr = httpServer.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Failed to determine bound hub address");
      }
      const actualPort = addr.port;
      const formattedBind = bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind;
      origin = options.publicOrigin ?? `http://${formattedBind}:${actualPort}`;
      allowedHosts = buildAllowedHosts(bind, actualPort, options.publicOrigin);
      allowedOrigins = buildAllowedOrigins(bind, actualPort, options.publicOrigin);

      const meta: HubMetadata = {
        version: HUB_PROTOCOL_VERSION,
        instanceId,
        pid: process.pid,
        bind,
        port: actualPort,
        origin,
        controlSecret,
        startedAt: Date.now(),
      };

      const metaPath = join(options.stateDir, ".hub.json");
      writeFileSync(metaPath, JSON.stringify(meta, null, 2), { encoding: "utf8", mode: 0o600 });

      hub = new BriefingHub(store, httpServer, meta, options.stateDir, releaseLock, options);
      return hub;
    } catch (err) {
      releaseLock();
      throw err;
    }
  }

  private sweepIdleMcpSessions(idleTtlMs: number): void {
    const now = Date.now();
    for (const [sid, managed] of this.mcpTransports.entries()) {
      if (managed.inFlight > 0) continue;
      if (now - managed.lastUsedAt >= idleTtlMs) {
        this.mcpTransports.delete(sid);
        void managed.transport.close().catch(() => {});
      }
    }
  }

  private findExpanderClient(sessionId: string): SseClient | undefined {
    for (const client of this.sseClients) {
      if (client.canExpand && client.sessionId === sessionId) {
        return client;
      }
    }
    return undefined;
  }

  private notifyTreeExpandCancel(client: SseClient, briefingId: string, requestId: string): void {
    try {
      client.res.write(
        `event: tree_expand_cancel\ndata: ${JSON.stringify({ briefingId, requestId })}\n\n`,
      );
    } catch {
      this.sseClients.delete(client);
    }
  }

  private cancelTreeExpansionsForBriefing(briefingId: string, reason: string): void {
    for (const [reqId, entry] of this.pendingTreeExpansions.entries()) {
      if (entry.briefingId !== briefingId) continue;
      entry.cancel(reason);
      this.pendingTreeExpansions.delete(reqId);
    }
  }

  private requestTreeExpansion(
    targetClient: SseClient,
    payload: TreeExpandRequestPayload,
    timeoutMs: number,
    res: ServerResponse,
  ): Promise<TreeExpandResponsePayload> {
    return new Promise<TreeExpandResponsePayload>((resolve) => {
      let settled = false;
      const finish = (result: TreeExpandResponsePayload, notifyAgentCancel: boolean) => {
        if (settled) return;
        settled = true;
        res.off("close", onResponseClose);
        const entry = this.pendingTreeExpansions.get(payload.requestId);
        if (entry) {
          clearTimeout(entry.timer);
          this.pendingTreeExpansions.delete(payload.requestId);
        }
        if (notifyAgentCancel) {
          this.notifyTreeExpandCancel(targetClient, payload.briefingId, payload.requestId);
        }
        resolve(result);
      };

      const onResponseClose = () => {
        if (!res.writableEnded) {
          finish({ ok: false, error: "Client cancelled expansion" }, true);
        }
      };

      const timer = setTimeout(() => {
        finish({ ok: false, error: "Tree expansion timed out" }, true);
      }, timeoutMs);

      this.pendingTreeExpansions.set(payload.requestId, {
        briefingId: payload.briefingId,
        targetClient,
        resolve: (reply) => finish(reply, false),
        cancel: (reason) => finish({ ok: false, error: reason }, true),
        timer,
      });

      res.on("close", onResponseClose);

      try {
        targetClient.res.write(`event: tree_expand_request\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        this.sseClients.delete(targetClient);
        finish({ ok: false, error: "Owning Pi session disconnected" }, false);
      }
    });
  }

  private resolveTreeExpansion(
    briefingId: string,
    requestId: string,
    payload: TreeExpandResponsePayload,
  ): boolean {
    const entry = this.pendingTreeExpansions.get(requestId);
    if (!entry || entry.briefingId !== briefingId) return false;
    entry.resolve(payload);
    return true;
  }

  private broadcastSse(event: BriefingEvent): void {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify({
      ...event,
      url: `${this.meta.origin}/briefing/${event.briefingId}`,
    })}\n\n`;
    for (const client of this.sseClients) {
      if (client.sessionId && client.sessionId !== event.sessionId) continue;
      try {
        client.res.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.sweepTimer);
    clearInterval(this.keepaliveTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.unsubscribeStore();

    for (const pending of this.pendingTreeExpansions.values()) {
      clearTimeout(pending.timer);
      pending.cancel("Briefing hub shutting down");
    }
    this.pendingTreeExpansions.clear();

    for (const client of this.sseClients) {
      try {
        client.res.end();
      } catch {
        // Ignore.
      }
    }
    this.sseClients.clear();

    for (const managed of this.mcpTransports.values()) {
      try {
        await managed.transport.close();
      } catch {
        // Ignore.
      }
    }
    this.mcpTransports.clear();

    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });

    try {
      const metaPath = join(this.stateDir, ".hub.json");
      if (existsSync(metaPath)) {
        const current = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<HubMetadata>;
        if (current.instanceId === this.meta.instanceId) {
          rmSync(metaPath, { force: true });
        }
      }
    } catch {
      // Ignore cleanup errors.
    }

    this.releaseLock();
  }
}
