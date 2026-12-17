import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AttachmentPayload } from "./attachments.ts";
import type { BriefingConfig } from "./config.ts";
import { HUB_PROTOCOL_VERSION, type HubMetadata } from "./hub.ts";
import type { BriefingOutcome, BriefingStatus, BriefingSummary } from "./schema.ts";
import type { BriefingEvent } from "./store.ts";
import type { TreeExpandRequestPayload, TreeExpandResponsePayload } from "./tree-expander.ts";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(SRC_DIR, "cli.ts");

type HealthResponse = {
  ok: boolean;
  instanceId: string;
  version: string;
  origin: string;
  activeCount: number;
  pid: number;
};

export class HubNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HubNotFoundError";
  }
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const m = v.trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
    return m
      ? {
          nums: [Number(m[1]), Number(m[2]), Number(m[3])] as [number, number, number],
          pre: m[4] ? m[4].split(".") : [],
        }
      : { nums: [0, 0, 0] as [number, number, number], pre: [] };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  }
  // Per SemVer 2.0.0: a normal release has higher precedence than a prerelease.
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function isCompatibleHubVersion(
  runningVersion: string,
  clientVersion = HUB_PROTOCOL_VERSION,
): boolean {
  const parseMajor = (v: string) => Number((v.match(/^(\d+)\./) ?? ["", "0"])[1]);
  // Accept same major version as long as running hub is >= client version (never downgrade newer compatible hub).
  return (
    parseMajor(runningVersion) === parseMajor(clientVersion) &&
    compareSemver(runningVersion, clientVersion) >= 0
  );
}

/**
 * Resolves the Node.js executable for spawning the detached hub daemon.
 * Pi 1.8+ ships as a compiled standalone binary (`process.execPath` is `pi`, not `node`),
 * so we only reuse `process.execPath` when it actually points to `node`.
 */
export function resolveNodeExecutable(
  execPath = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.BRIEFING_NODE?.trim()) {
    return env.BRIEFING_NODE.trim();
  }
  const base = basename(execPath).toLowerCase();
  if (base === "node" || base === "node.exe" || /^node(\d+|\.\d+)*(\.exe)?$/.test(base)) {
    return execPath;
  }
  return "node";
}

export function openInSystemBrowser(url: string): boolean {
  try {
    let cmd: string;
    let args: string[];
    if (process.platform === "darwin") {
      cmd = "open";
      args = [url];
    } else if (process.platform === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    } else {
      cmd = "xdg-open";
      args = [url];
    }
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    // Swallow async ENOENT/EACCES spawn errors so headless systems never crash Pi or MCP.
    child.on("error", () => {});
    child.unref();
    return Boolean(child.pid);
  } catch {
    return false;
  }
}

function readHubMeta(stateDir: string): HubMetadata | undefined {
  const metaPath = join(stateDir, ".hub.json");
  if (!existsSync(metaPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as HubMetadata;
    if (parsed && typeof parsed.origin === "string" && typeof parsed.instanceId === "string") {
      return parsed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function probeHealth(origin: string, timeoutMs = 1500): Promise<HealthResponse | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${origin}/healthz`, { signal: controller.signal });
    if (!res.ok) return undefined;
    const data = (await res.json()) as HealthResponse;
    return data?.ok ? data : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class HubClient {
  private readonly config: BriefingConfig;
  private origin?: string;

  constructor(config: BriefingConfig) {
    this.config = config;
    if (config.hubUrl) {
      this.origin = config.hubUrl;
    }
  }

  /**
   * Ensure a live hub is reachable (discover existing, upgrade if older, or spawn on-demand daemon).
   */
  async ensureHub(): Promise<string> {
    if (this.config.hubUrl) {
      this.origin = this.config.hubUrl;
      return this.origin;
    }

    const existing = readHubMeta(this.config.stateDir);
    if (existing) {
      const health = await probeHealth(existing.origin);
      if (health && health.instanceId === existing.instanceId) {
        if (isCompatibleHubVersion(health.version, HUB_PROTOCOL_VERSION)) {
          this.origin = existing.origin;
          return existing.origin;
        }
        if (compareSemver(health.version, HUB_PROTOCOL_VERSION) < 0) {
          // Older hub version: ask it to shut down cleanly so we can start our newer version.
          await fetch(`${existing.origin}/control/shutdown`, {
            method: "POST",
            headers: { "X-Briefing-Secret": existing.controlSecret },
          }).catch(() => {});
          const deadline = Date.now() + 4_000;
          while (Date.now() < deadline) {
            if (!(await probeHealth(existing.origin, 500))) break;
            await sleep(100);
          }
        } else {
          throw new Error(
            `Running briefing hub protocol ${health.version} is incompatible with client ${HUB_PROTOCOL_VERSION}`,
          );
        }
      }
    }

    // Spawn on-demand detached daemon
    const args = [
      CLI_PATH,
      "serve",
      "--on-demand",
      "--state-dir",
      this.config.stateDir,
      "--bind",
      this.config.bind,
      "--port",
      String(this.config.port),
      "--idle-exit-ms",
      String(this.config.idleExitMs),
    ];
    if (this.config.publicOrigin) {
      args.push("--public-origin", this.config.publicOrigin);
    }
    if (this.config.proactive) {
      args.push("--proactive");
    }

    let spawnError: Error | undefined;
    let earlyExitCode: number | null | undefined;
    const nodeBin = resolveNodeExecutable();
    mkdirSync(this.config.stateDir, { recursive: true, mode: 0o700 });
    const logPath = join(this.config.stateDir, ".hub-startup.log");
    const logFd = openSync(logPath, "w", 0o600);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(nodeBin, args, {
        detached: true,
        stdio: ["ignore", "ignore", logFd],
        env: process.env,
      });
    } finally {
      closeSync(logFd);
    }
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("exit", (code) => {
      earlyExitCode = code;
    });
    child.unref();

    const readStartupLog = (): string => {
      try {
        return readFileSync(logPath, "utf8").trim().slice(0, 1000);
      } catch {
        return "";
      }
    };

    const startDeadline = Date.now() + 8_000;
    while (Date.now() < startDeadline) {
      if (spawnError) {
        throw new Error(`Failed to spawn briefing hub daemon (${nodeBin}): ${spawnError.message}`);
      }
      const meta = readHubMeta(this.config.stateDir);
      if (meta) {
        const health = await probeHealth(meta.origin, 800);
        if (
          health &&
          health.instanceId === meta.instanceId &&
          isCompatibleHubVersion(health.version, HUB_PROTOCOL_VERSION)
        ) {
          this.origin = meta.origin;
          return meta.origin;
        }
      }
      if (earlyExitCode !== undefined) {
        const snippet = readStartupLog();
        const detail = snippet ? `: ${snippet}` : "";
        throw new Error(`Briefing hub daemon exited early (code ${earlyExitCode})${detail}`);
      }
      await sleep(80);
    }

    const snippet = readStartupLog();
    const detail = snippet ? ` (${snippet})` : "";
    throw new Error(
      `Timed out waiting for briefing hub daemon to start on ${this.config.bind}:${this.config.port}${detail}`,
    );
  }

  async create(
    spec: unknown,
    meta: {
      sessionId?: string;
      harness?: string;
      attachments?: AttachmentPayload[];
      openBrowser?: boolean;
    } = {},
  ): Promise<{ briefingId: string; url: string; status: "active"; openedBrowser: boolean }> {
    const origin = await this.ensureHub();
    const res = await fetch(`${origin}/agent/briefings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        spec,
        sessionId: meta.sessionId,
        harness: meta.harness,
        attachments: meta.attachments,
      }),
    });
    const data = (await res.json()) as { briefingId?: string; url?: string; error?: string };
    if (!res.ok || !data.briefingId || !data.url) {
      throw new Error(data.error ?? `Hub create failed (${res.status})`);
    }
    const shouldOpen = meta.openBrowser ?? this.config.openBrowser;
    const openedBrowser = shouldOpen ? openInSystemBrowser(data.url) : false;
    return {
      briefingId: data.briefingId,
      url: data.url,
      status: "active",
      openedBrowser,
    };
  }

  async list(
    filter: { sessionId?: string; status?: BriefingStatus } = {},
  ): Promise<BriefingSummary[]> {
    const origin = await this.ensureHub();
    const params = new URLSearchParams();
    if (filter.sessionId) params.set("sessionId", filter.sessionId);
    if (filter.status) params.set("status", filter.status);
    const qs = params.toString();
    const res = await fetch(`${origin}/agent/briefings${qs ? `?${qs}` : ""}`);
    const data = (await res.json()) as { briefings?: BriefingSummary[]; error?: string };
    if (!res.ok || !Array.isArray(data.briefings)) {
      throw new Error(data.error ?? `Hub list failed (${res.status})`);
    }
    return data.briefings;
  }

  async getOutcome(id: string): Promise<BriefingOutcome & { summary?: BriefingSummary }> {
    const origin = await this.ensureHub();
    const res = await fetch(`${origin}/agent/briefings/${encodeURIComponent(id)}`);
    const data = (await res.json()) as BriefingOutcome & {
      summary?: BriefingSummary;
      error?: string;
    };
    if (res.status === 404) {
      throw new HubNotFoundError(data.error ?? `Briefing not found: ${id}`);
    }
    if (!res.ok) {
      throw new Error(data.error ?? `Hub getOutcome failed (${res.status})`);
    }
    return data;
  }

  async cancel(id: string): Promise<BriefingOutcome> {
    const origin = await this.ensureHub();
    const res = await fetch(`${origin}/agent/briefings/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
    });
    const data = (await res.json()) as BriefingOutcome & { error?: string };
    if (res.status === 404) {
      throw new HubNotFoundError(data.error ?? `Briefing not found: ${id}`);
    }
    if (!res.ok) {
      throw new Error(data.error ?? `Hub cancel failed (${res.status})`);
    }
    return data;
  }

  async wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<BriefingOutcome> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    if (timeoutMs <= 0 || signal?.aborted) {
      return { briefingId: id, status: "pending" };
    }

    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(() => deadlineController.abort(), timeoutMs);
    const combinedSignal = signal
      ? AbortSignal.any([signal, deadlineController.signal])
      : deadlineController.signal;

    const sleepBounded = async (maxMs: number): Promise<void> => {
      const left = deadline - Date.now();
      if (left <= 0 || combinedSignal.aborted) return;
      const ms = Math.min(maxMs, left);
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(() => {
          combinedSignal.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        combinedSignal.addEventListener("abort", onAbort, { once: true });
      });
    };

    try {
      while (true) {
        if (combinedSignal.aborted) {
          return { briefingId: id, status: "pending" };
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          return { briefingId: id, status: "pending" };
        }
        const sliceSecs = Math.max(1, Math.min(55, Math.ceil(remainingMs / 1000)));
        let origin: string;
        let onAbortEnsure: (() => void) | undefined;
        try {
          origin = await new Promise<string>((resolve, reject) => {
            if (combinedSignal.aborted) {
              reject(new Error("aborted"));
              return;
            }
            onAbortEnsure = () => reject(new Error("aborted"));
            combinedSignal.addEventListener("abort", onAbortEnsure, { once: true });
            this.ensureHub().then(resolve, reject);
          });
        } catch (err) {
          if (combinedSignal.aborted || Date.now() >= deadline) {
            return { briefingId: id, status: "pending" };
          }
          throw err;
        } finally {
          if (onAbortEnsure) {
            combinedSignal.removeEventListener("abort", onAbortEnsure);
          }
        }

        try {
          const res = await fetch(
            `${origin}/agent/briefings/${encodeURIComponent(id)}/wait?timeout_secs=${sliceSecs}`,
            { signal: combinedSignal },
          );
          if (res.status === 404) {
            const errBody = (await res.json().catch(() => ({}))) as { error?: string };
            throw new HubNotFoundError(errBody.error ?? `Briefing not found: ${id}`);
          }
          if (res.status === 502 || res.status === 503 || res.status === 504) {
            await sleepBounded(500);
            continue;
          }
          const data = (await res.json()) as BriefingOutcome & { error?: string };
          if (!res.ok) {
            throw new Error(data.error ?? `Hub wait failed (${res.status})`);
          }
          if (data.status !== "pending") return data;
        } catch (err) {
          if (err instanceof HubNotFoundError) throw err;
          if (combinedSignal.aborted || Date.now() >= deadline) {
            return { briefingId: id, status: "pending" };
          }
          await sleepBounded(500);
        }
      }
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  async replyTreeExpand(
    briefingId: string,
    requestId: string,
    payload: TreeExpandResponsePayload,
  ): Promise<void> {
    const origin = await this.ensureHub();
    const res = await fetch(
      `${origin}/agent/briefings/${encodeURIComponent(briefingId)}/tree/expand/${encodeURIComponent(requestId)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok && res.status !== 404) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error ?? `Hub replyTreeExpand failed (${res.status})`);
    }
  }

  /**
   * Opens a resilient SSE subscription to `/agent/events` filtered by `sessionId`.
   * Automatically reconnects on transient drops until the returned disposer is called.
   */
  subscribeEvents(
    sessionId: string | undefined,
    onEvent: (event: BriefingEvent & { url?: string }) => void,
    options: {
      onReady?: () => void;
      onTreeExpandRequest?: (req: TreeExpandRequestPayload) => void;
      onTreeExpandCancel?: (cancel: { briefingId: string; requestId: string }) => void;
      onError?: (err: unknown) => void;
    } = {},
  ): () => void {
    let stopped = false;
    let activeAbort: AbortController | undefined;

    const loop = async () => {
      let backoffMs = 300;
      while (!stopped) {
        activeAbort = new AbortController();
        try {
          const origin = await this.ensureHub();
          const params = new URLSearchParams();
          if (sessionId) params.set("sessionId", sessionId);
          if (options.onTreeExpandRequest) params.set("expand", "1");
          const qs = params.toString() ? `?${params.toString()}` : "";
          const res = await fetch(`${origin}/agent/events${qs}`, {
            headers: { Accept: "text/event-stream" },
            signal: activeAbort.signal,
          });
          if (!res.ok || !res.body) {
            throw new Error(`SSE connect failed (${res.status})`);
          }
          backoffMs = 300;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let currentEvent = "message";
          let dataLines: string[] = [];

          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? "";
            for (const line of lines) {
              if (line === "") {
                if (dataLines.length > 0) {
                  if (currentEvent === "ready") {
                    options.onReady?.();
                  } else if (currentEvent === "tree_expand_request") {
                    try {
                      const parsed = JSON.parse(dataLines.join("\n")) as TreeExpandRequestPayload;
                      options.onTreeExpandRequest?.(parsed);
                    } catch {
                      // Ignore malformed tree expand request.
                    }
                  } else if (currentEvent === "tree_expand_cancel") {
                    try {
                      const parsed = JSON.parse(dataLines.join("\n")) as {
                        briefingId: string;
                        requestId: string;
                      };
                      options.onTreeExpandCancel?.(parsed);
                    } catch {
                      // Ignore malformed cancel event.
                    }
                  } else {
                    try {
                      const parsed = JSON.parse(dataLines.join("\n")) as BriefingEvent & {
                        url?: string;
                      };
                      onEvent(parsed);
                    } catch {
                      // Ignore malformed event.
                    }
                  }
                }
                currentEvent = "message";
                dataLines = [];
                continue;
              }
              if (line.startsWith(":")) continue;
              if (line.startsWith("event:")) {
                currentEvent = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trimStart());
              }
            }
          }
        } catch (err) {
          if (stopped) return;
          options.onError?.(err);
        }
        if (stopped) return;
        await sleep(backoffMs);
        backoffMs = Math.min(5_000, backoffMs * 2);
      }
    };

    void loop();

    return () => {
      stopped = true;
      activeAbort?.abort();
    };
  }
}
