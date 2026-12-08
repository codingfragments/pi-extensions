import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { QuickCommand } from "./bridge.ts";
import type { TutorRuntime } from "./runtime.ts";
import type { SseEvent } from "./types.ts";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const HOST = "127.0.0.1";
const PORT_ATTEMPTS = 25;
const MAX_BODY = 256 * 1024;
const VALID_COMMANDS = new Set<QuickCommand>([
  "progress",
  "harder",
  "easier",
  "just_tell_me",
  "save_state",
  "review",
]);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

export interface ServerOptions {
  runtime: TutorRuntime;
  port?: number;
  token?: string;
}

export interface ServerHandle {
  url: string;
  port: number;
  token: string;
  close: () => Promise<void>;
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function tokenFrom(req: http.IncomingMessage, url: URL): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return header.slice(7);
  return url.searchParams.get("token") ?? undefined;
}

function safeEqual(a: string | undefined, b: string): boolean {
  if (a === undefined) return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": MIME[".json"],
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("Expected JSON object"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function serveStatic(res: http.ServerResponse, pathname: string): void {
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const file = path.resolve(PUBLIC_DIR, rel);
  if (
    !file.startsWith(PUBLIC_DIR + path.sep) ||
    !fs.existsSync(file) ||
    !fs.statSync(file).isFile()
  ) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
    "cache-control": "no-store",
  });
  fs.createReadStream(file).pipe(res);
}

function listenOnFreePort(server: http.Server, preferredPort: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryListen = (port: number) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener("listening", onListening);
        if (err.code === "EADDRINUSE" && preferredPort > 0 && attempt < PORT_ATTEMPTS) {
          attempt += 1;
          tryListen(preferredPort + attempt);
          return;
        }
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        const addr = server.address() as AddressInfo | null;
        resolve(addr?.port ?? port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, HOST);
    };
    tryListen(preferredPort);
  });
}

export async function startTutorServer(opts: ServerOptions): Promise<ServerHandle> {
  const { runtime } = opts;
  const token = opts.token ?? crypto.randomBytes(32).toString("hex");
  const sseClients = new Set<http.ServerResponse>();

  const broadcast = (event: SseEvent) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const unsubscribe = runtime.subscribe(broadcast);
  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(": ping\n\n");
      } catch {
        sseClients.delete(res);
      }
    }
  }, 20_000);
  heartbeat.unref();

  const server = http.createServer(async (req, res) => {
    if (!isLoopbackHost(req.headers.host)) {
      sendJson(res, 403, { error: "Loopback host required" });
      return;
    }

    const url = new URL(req.url ?? "/", `http://${HOST}`);
    const method = req.method ?? "GET";

    if (url.pathname === "/events" && method === "GET") {
      if (!safeEqual(tokenFrom(req, url), token)) {
        sendJson(res, 401, { error: "Invalid token" });
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      sseClients.add(res);
      const initial: SseEvent = {
        type: "state",
        session: runtime.getActiveSession(),
        sessions: runtime.listSessions(),
        agent: runtime.getAgentActivity(),
      };
      res.write(`data: ${JSON.stringify(initial)}\n\n`);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      if (!safeEqual(tokenFrom(req, url), token)) {
        sendJson(res, 401, { error: "Invalid token" });
        return;
      }

      try {
        if (method === "GET" && url.pathname === "/api/state") {
          sendJson(res, 200, {
            session: runtime.getActiveSession(),
            sessions: runtime.listSessions(),
            agent: runtime.getAgentActivity(),
          });
          return;
        }

        if (method === "GET" && url.pathname === "/api/sessions/export") {
          sendJson(res, 200, runtime.exportCurrentState());
          return;
        }

        if (method === "POST") {
          const body = await readJsonBody(req);

          if (url.pathname === "/api/sessions/start") {
            const topic = String(body.topic ?? "").trim();
            const target = body.targetLevel === 5 ? 5 : 4;
            const session = runtime.startSessionFromUi(topic, target);
            sendJson(res, 200, { ok: true, session });
            return;
          }

          if (url.pathname === "/api/sessions/select") {
            const sessionId = String(body.sessionId ?? "");
            const session = runtime.selectSession(sessionId);
            sendJson(res, 200, { ok: true, session });
            return;
          }

          if (url.pathname === "/api/sessions/delete") {
            const sessionId = String(body.sessionId ?? "");
            const deleted = runtime.deleteSession(sessionId);
            sendJson(res, 200, { ok: true, deleted });
            return;
          }

          if (url.pathname === "/api/sessions/import") {
            const text = String(body.text ?? "");
            const session = runtime.importStateBlock(text);
            sendJson(res, 200, { ok: true, session });
            return;
          }

          if (url.pathname === "/api/reply") {
            const text = String(body.text ?? "");
            runtime.handleLearnerReply(text);
            sendJson(res, 200, { ok: true });
            return;
          }

          if (url.pathname === "/api/command") {
            const command = String(body.command ?? "") as QuickCommand;
            if (!VALID_COMMANDS.has(command)) {
              sendJson(res, 400, { error: `Unknown command: ${command}` });
              return;
            }
            const extra = typeof body.extra === "string" ? body.extra : undefined;
            runtime.handleQuickCommand(command, extra);
            sendJson(res, 200, { ok: true });
            return;
          }

          if (url.pathname === "/api/focus") {
            const conceptId = String(body.conceptId ?? "");
            runtime.handleFocusConcept(conceptId);
            sendJson(res, 200, { ok: true });
            return;
          }

          if (url.pathname === "/api/split") {
            const nodeId = String(body.nodeId ?? "");
            const isSplitPoint = Boolean(body.isSplitPoint);
            const reason = typeof body.reason === "string" ? body.reason : undefined;
            const node = runtime.handleToggleSplitPoint(nodeId, isSplitPoint, reason);
            sendJson(res, 200, { ok: true, node });
            return;
          }

          if (url.pathname === "/api/pivot") {
            const targetNodeId = String(body.targetNodeId ?? "");
            const branchName = typeof body.branchName === "string" ? body.branchName : undefined;
            const pivotPrompt = typeof body.pivotPrompt === "string" ? body.pivotPrompt : undefined;
            const result = runtime.handlePivot({ targetNodeId, branchName, pivotPrompt });
            sendJson(res, 200, { ok: true, ...result });
            return;
          }

          if (url.pathname === "/api/branch") {
            const branchId = String(body.branchId ?? "");
            runtime.handleSwitchBranch(branchId);
            sendJson(res, 200, { ok: true });
            return;
          }
        }

        sendJson(res, 404, { error: "Route not found" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { error: message });
      }
      return;
    }

    if (method === "GET") {
      serveStatic(res, url.pathname);
      return;
    }

    res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
    res.end("Method not allowed");
  });

  const port = await listenOnFreePort(server, opts.port ?? 48720);
  const url = `http://${HOST}:${port}/?token=${token}`;

  const close = () =>
    new Promise<void>((resolve) => {
      clearInterval(heartbeat);
      unsubscribe();
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      server.close(() => resolve());
    });

  return { url, port, token, close };
}
