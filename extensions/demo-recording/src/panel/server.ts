/**
 * Side-panel server (D10). Serves the static panel app and a token-protected
 * API + WebSocket that streams bus events.
 *
 * Security (IMPLEMENTATION_PLAN §7):
 * - binds to 127.0.0.1 only;
 * - every /api and /ws request needs the per-session token (blocks CSRF from
 *   other local web pages, which cannot read the token);
 * - the Host header must be a loopback name (blocks DNS-rebinding attacks);
 * - static files carry no data and are served without a token.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import type { EventBus } from "../bus.ts";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const HOST = "127.0.0.1";
const PORT_ATTEMPTS = 20;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".vtt": "text/vtt; charset=utf-8",
  ".zip": "application/zip",
  ".md": "text/markdown; charset=utf-8",
  ".srt": "application/x-subrip; charset=utf-8",
  ".wav": "audio/wav",
  ".json": "application/json; charset=utf-8",
};
const MEDIA_EXT = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".mp4",
  ".wav",
  ".vtt",
  ".srt",
  ".zip",
]);
const MAX_BODY = 64 * 1024;

export type GetRoute = (query: URLSearchParams) => unknown | Promise<unknown>;
/** What a route may know about its request: `signal` aborts when the client went away before the answer was sent (a tab that left the screen). */
export interface RouteContext {
  signal: AbortSignal;
}
export type PostRoute = (
  body: Record<string, unknown>,
  ctx?: RouteContext,
) => unknown | Promise<unknown>;

export interface InteractiveTarget {
  /** Absolute path to the variant's `interactive/` directory. */
  dir: string;
  /** Exact basename of the variant's rendered MP4 file (the only MP4 allowed beside index.html). */
  fullName: string;
  /** Project slug (used for attachment download filename). */
  slug: string;
}

export interface PresenterExportTarget {
  /** Absolute canonical path to `<project>/presenter/exports/<exportId>`. */
  dir: string;
  /** Project slug (used for safe attachment filenames). */
  slug: string;
}

export interface PanelOptions {
  bus: EventBus;
  /** Preferred port; 0 = ephemeral. Falls back to the next free ports. */
  port: number;
  /** Supplies the payload for GET /api/state (active project, config summary…). */
  getState: () => unknown;
  /** Extra GET /api/<name> routes. */
  get?: Record<string, GetRoute>;
  /** POST /api/<name> routes (JSON body, Bearer token header required). */
  post?: Record<string, PostRoute>;
  /** Optional per-route POST body size limit in bytes (default MAX_BODY = 64 KiB). */
  postMaxBody?: Record<string, number>;
  /** Media roots: GET /media/<root>/<path> serves files below that directory. */
  media?: () => Record<string, string | undefined>;
  /** Resolver for sandboxed interactive HTML walkthrough previews: GET /interactive/<cap>/<slug>/v<N>/<variant>/<file>. */
  interactive?: (
    slug: string,
    version: number,
    variantKey: string,
  ) => InteractiveTarget | undefined;
  /** Resolver for sandboxed presenter storybook exports: GET /presenter-export/<cap>/<slug>/<exportId>/<file>. */
  presenterExport?: (slug: string, exportId: string) => PresenterExportTarget | undefined;
  /** Override the token (tests). Defaults to 32 random bytes, hex. */
  token?: string;
}

/**
 * Scoped 128-bit capability token for `/interactive/<cap>/<slug>/...` previews.
 * Derived via HMAC-SHA256 from the panel session token and project slug so preview URLs
 * NEVER expose the panel bearer token and cannot authenticate to `/api/*`, `/ws`, or `/media/*`.
 */
export function interactivePreviewCap(panelToken: string, projectSlug: string): string {
  return crypto
    .createHmac("sha256", panelToken)
    .update(`interactive-preview-v1:${projectSlug}`)
    .digest("hex")
    .slice(0, 32);
}

/** Scoped 128-bit capability token for `/presenter-export/<cap>/<slug>/<exportId>/<file>`. */
export function presenterExportCap(panelToken: string, projectSlug: string): string {
  return crypto
    .createHmac("sha256", panelToken)
    .update(`presenter-export-v1:${projectSlug}`)
    .digest("hex")
    .slice(0, 32);
}

export interface PanelHandle {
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
  res.writeHead(status, { "content-type": MIME[".json"], "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function serveStatic(res: http.ServerResponse, pathname: string): void {
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const file = path.resolve(PUBLIC_DIR, rel);
  if (
    !file.startsWith(PUBLIC_DIR + path.sep) ||
    !fs.existsSync(file) ||
    !fs.statSync(file).isFile()
  ) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
    "cache-control": "no-store",
  });
  fs.createReadStream(file).pipe(res);
}

function bearer(req: http.IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  return header?.startsWith("Bearer ") ? header.slice(7) : undefined;
}

function readJson(
  req: http.IncomingMessage,
  maxBytes = MAX_BODY,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          throw new Error("body must be a JSON object");
        resolve(parsed as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function pipeFileSafely(
  res: http.ServerResponse,
  file: string,
  streamOpts?: { start?: number; end?: number },
): void {
  const stream = fs.createReadStream(file, streamOpts);
  const cleanup = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.on("close", cleanup);
  stream.on("error", () => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: "failed to read file" });
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  stream.pipe(res);
}

function sendRangeFile(
  res: http.ServerResponse,
  file: string,
  contentType: string,
  range?: string,
  extraHeaders: Record<string, string> = {},
  headOnly = false,
): void {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    if (!res.headersSent) sendJson(res, 404, { error: "not found" });
    return;
  }
  const headers: Record<string, string> = {
    "content-type": contentType,
    "cache-control": "private, max-age=3600",
    "accept-ranges": "bytes",
    ...extraHeaders,
  };
  // Byte ranges: video seeking (Safari won't play MP4 without them).
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(range ?? ""));
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    if (start >= size) {
      res.writeHead(416, { "content-range": `bytes */${size}` });
      res.end();
      return;
    }
    const end = Math.min(m[1] && m[2] ? Number(m[2]) : size - 1, size - 1);
    if (end < start) {
      res.writeHead(416, { "content-range": `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      "content-range": `bytes ${start}-${end}/${size}`,
      "content-length": String(end - start + 1),
    });
    if (headOnly) {
      res.end();
      return;
    }
    pipeFileSafely(res, file, { start, end });
    return;
  }
  res.writeHead(200, { ...headers, "content-length": String(size) });
  if (headOnly) {
    res.end();
    return;
  }
  pipeFileSafely(res, file);
}

function serveMedia(
  res: http.ServerResponse,
  roots: Record<string, string | undefined>,
  pathname: string,
  range?: string,
): void {
  const [, , rootName, ...rest] = pathname.split("/");
  const base = rootName ? roots[rootName] : undefined;
  let rel: string;
  try {
    rel = decodeURIComponent(rest.join("/"));
  } catch {
    sendJson(res, 400, { error: "bad path encoding" });
    return;
  }
  if (!base || !rel) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const root = path.resolve(base);
  const file = path.resolve(root, rel);
  if (
    !file.startsWith(root + path.sep) ||
    !MEDIA_EXT.has(path.extname(file).toLowerCase()) ||
    !fs.existsSync(file)
  ) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  // Mutable rebuilt archives (interactive.zip) must never serve stale cached bytes after a rebuild.
  const extra: Record<string, string> =
    path.basename(file) === "interactive.zip" ? { "cache-control": "no-store" } : {};
  sendRangeFile(
    res,
    file,
    MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    range,
    extra,
  );
}

/**
 * Serve sandboxed interactive walkthrough previews (`index.html`, `standalone.html`, and the
 * variant's exact sibling MP4) under `/interactive/<cap>/<slug>/v<N>/<variant>/<file>`.
 * HTML responses carry `CSP: sandbox allow-scripts allow-downloads` (opaque origin `null`),
 * isolating them completely from the panel origin, `sessionStorage`, and `/api/*`.
 */
function serveInteractive(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  token: string,
  boundPort: () => number,
  resolver?: PanelOptions["interactive"],
): void {
  try {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "content-type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    if (!resolver) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    // Exact 6-segment path: /interactive/<cap>/<slug>/v<N>/<variant>/<file>
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 6 || parts[0] !== "interactive") {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    let cap: string;
    let slug: string;
    let verSeg: string;
    let variantKey: string;
    let fileName: string;
    try {
      cap = decodeURIComponent(parts[1] ?? "");
      slug = decodeURIComponent(parts[2] ?? "");
      verSeg = decodeURIComponent(parts[3] ?? "");
      variantKey = decodeURIComponent(parts[4] ?? "");
      fileName = decodeURIComponent(parts[5] ?? "");
    } catch {
      sendJson(res, 400, { error: "bad path encoding" });
      return;
    }
    if (!slug || !safeEqual(cap, interactivePreviewCap(token, slug))) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const vm = /^v(\d+)$/.exec(verSeg);
    if (!vm) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const version = Number(vm[1]);
    if (
      !fileName ||
      fileName.includes("/") ||
      fileName.includes("\\") ||
      fileName === "." ||
      fileName === ".."
    ) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const target = resolver(slug, version, variantKey);
    if (!target) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const isHtml = fileName === "index.html" || fileName === "standalone.html";
    const isMp4 = fileName === target.fullName;
    if (!isHtml && !isMp4) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    if (!fs.existsSync(target.dir)) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const realDir = fs.realpathSync(target.dir);
    const candidate = path.join(realDir, fileName);
    if (!fs.existsSync(candidate)) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const realFile = fs.realpathSync(candidate);
    if (!realFile.startsWith(realDir + path.sep) || !fs.statSync(realFile).isFile()) {
      sendJson(res, 404, { error: "not found" });
      return;
    }

    if (isMp4) {
      sendRangeFile(
        res,
        realFile,
        "video/mp4",
        req.headers.range,
        {
          "cache-control": "private, max-age=300",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
        },
        req.method === "HEAD",
      );
      return;
    }

    const p = boundPort();
    const mediaSrc =
      fileName === "index.html"
        ? `http://127.0.0.1:${p} http://localhost:${p} data: blob:`
        : "data: blob:";
    const csp = [
      "sandbox allow-scripts allow-downloads",
      "default-src 'none'",
      "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'",
      "img-src data: blob:",
      `media-src ${mediaSrc}`,
      "font-src data:",
      "connect-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join("; ");

    const headers: Record<string, string> = {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": csp,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    };
    if (url.searchParams.get("download") === "1") {
      const safeSlug = target.slug.replace(/[^a-zA-Z0-9._-]+/g, "-") || "demo";
      const safeVar = variantKey.replace(/[^a-zA-Z0-9._-]+/g, "-") || "variant";
      const suffix = fileName === "standalone.html" ? "standalone" : "showcase";
      headers["content-disposition"] =
        `attachment; filename="${safeSlug}-v${version}-${safeVar}-${suffix}.html"`;
    }
    const size = fs.statSync(realFile).size;
    headers["content-length"] = String(size);
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    pipeFileSafely(res, realFile);
  } catch {
    if (!res.headersSent) {
      sendJson(res, 500, { error: "failed to serve interactive preview" });
    } else if (!res.destroyed) {
      res.destroy();
    }
  }
}

function servePresenterExport(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  token: string,
  resolver: PanelOptions["presenterExport"],
): void {
  try {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }
    if (!resolver) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    // Exact 5-segment path: /presenter-export/<cap>/<slug>/<exportId>/<file>
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 5 || parts[0] !== "presenter-export") {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const [, rawCap = "", rawSlug = "", rawExportId = "", rawFileName = ""] = parts;
    let cap: string;
    let slug: string;
    let exportId: string;
    let fileName: string;
    try {
      cap = decodeURIComponent(rawCap);
      slug = decodeURIComponent(rawSlug);
      exportId = decodeURIComponent(rawExportId);
      fileName = decodeURIComponent(rawFileName);
    } catch {
      sendJson(res, 400, { error: "invalid path encoding" });
      return;
    }
    if (!slug || !safeEqual(cap, presenterExportCap(token, slug))) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    if (
      fileName !== "storybook.html" &&
      fileName !== "storybook.md" &&
      fileName !== "storybook-md.zip"
    ) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const target = resolver(slug, exportId);
    if (!target || !fs.existsSync(target.dir)) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const realRoot = fs.realpathSync(target.dir);
    const candidate = path.resolve(realRoot, fileName);
    if (!candidate.startsWith(realRoot + path.sep) || !fs.existsSync(candidate)) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const realFile = fs.realpathSync(candidate);
    if (!realFile.startsWith(realRoot + path.sep) || !fs.statSync(realFile).isFile()) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const ext = path.extname(realFile).toLowerCase();
    const safeSlug = target.slug.replace(/[^a-zA-Z0-9._-]+/g, "-") || "demo";
    const headers: Record<string, string> = {
      "content-type": MIME[ext] ?? "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-length": String(fs.statSync(realFile).size),
    };
    if (ext === ".html") {
      headers["content-security-policy"] =
        "sandbox allow-scripts allow-downloads allow-modals; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'";
      if (url.searchParams.get("download") === "1") {
        headers["content-disposition"] =
          `attachment; filename="${safeSlug}-${exportId}-storybook.html"`;
      }
    } else {
      headers["content-disposition"] = `attachment; filename="${safeSlug}-${exportId}-${fileName}"`;
    }
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    pipeFileSafely(res, realFile);
  } catch {
    if (!res.headersSent) {
      sendJson(res, 500, { error: "failed to serve presenter export" });
    } else if (!res.destroyed) {
      res.destroy();
    }
  }
}

function listen(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, HOST);
  });
}

export async function startPanel(opts: PanelOptions): Promise<PanelHandle> {
  const token = opts.token ?? crypto.randomBytes(32).toString("hex");
  let boundPort = opts.port;

  const server = http.createServer((req, res) => {
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("forbidden host");
      return;
    }
    const url = new URL(req.url ?? "/", `http://${HOST}`);
    if (url.pathname === "/api/health") return sendJson(res, 200, { ok: true });
    if (url.pathname.startsWith("/interactive/")) {
      return serveInteractive(req, res, url, token, () => boundPort, opts.interactive);
    }
    if (url.pathname.startsWith("/presenter-export/")) {
      return servePresenterExport(req, res, url, token, opts.presenterExport);
    }
    if (url.pathname.startsWith("/media/")) {
      if (!safeEqual(tokenFrom(req, url), token))
        return sendJson(res, 401, { error: "unauthorized" });
      return serveMedia(res, opts.media?.() ?? {}, url.pathname, req.headers.range);
    }
    if (url.pathname.startsWith("/api/")) {
      const name = url.pathname.slice(5);
      if (req.method === "POST") {
        // State-changing requests: Bearer header only (never a query token) and JSON only.
        // Cross-origin pages cannot set Authorization without a CORS preflight we never grant.
        if (!safeEqual(bearer(req), token)) return sendJson(res, 401, { error: "unauthorized" });
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
          return sendJson(res, 415, { error: "content-type must be application/json" });
        }
        const route = opts.post?.[name];
        if (!route) return sendJson(res, 404, { error: "not found" });
        const gone = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) gone.abort();
        });
        readJson(req, opts.postMaxBody?.[name] ?? MAX_BODY)
          .then((body) => route(body, { signal: gone.signal }))
          .then(
            (result) => sendJson(res, 200, result ?? { ok: true }),
            (err: Error) => sendJson(res, 400, { error: err.message }),
          );
        return;
      }
      if (!safeEqual(tokenFrom(req, url), token))
        return sendJson(res, 401, { error: "unauthorized" });
      if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
      if (name === "events") {
        const after = Number(url.searchParams.get("after") ?? 0) || 0;
        return sendJson(res, 200, opts.bus.recent(after));
      }
      if (name === "state") return sendJson(res, 200, opts.getState());
      const route = opts.get?.[name];
      if (!route) return sendJson(res, 404, { error: "not found" });
      Promise.resolve()
        .then(() => route(url.searchParams))
        .then(
          (result) => sendJson(res, 200, result),
          (err: Error) => sendJson(res, 400, { error: err.message }),
        );
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    serveStatic(res, url.pathname);
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", `http://${HOST}`);
    if (
      url.pathname !== "/ws" ||
      !isLoopbackHost(req.headers.host) ||
      !safeEqual(tokenFrom(req, url), token)
    ) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const after = Number(url.searchParams.get("after") ?? 0) || 0;
      for (const event of opts.bus.recent(after)) ws.send(JSON.stringify(event));
      const unsubscribe = opts.bus.subscribe((event) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
      });
      ws.on("close", unsubscribe);
      ws.on("error", unsubscribe);
    });
  });

  let port = -1;
  let lastErr: unknown;
  const attempts = opts.port === 0 ? 1 : PORT_ATTEMPTS;
  for (let i = 0; i < attempts; i++) {
    try {
      port = await listen(server, opts.port === 0 ? 0 : opts.port + i);
      boundPort = port;
      break;
    } catch (err) {
      lastErr = err;
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    }
  }
  if (port < 0) throw new Error(`no free panel port from ${opts.port}: ${String(lastErr)}`);

  let closed = false;
  return {
    port,
    token,
    url: `http://${HOST}:${port}/?token=${token}`,
    close: async () => {
      if (closed) return;
      closed = true;
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
