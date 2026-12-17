import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractLocalAttachments } from "./attachments.ts";
import { type ConfigOverrides, loadConfig } from "./config.ts";
import { HubClient } from "./hub-client.ts";
import { BriefingHub } from "./hub.ts";
import { type HoldMode, type McpBackend, runStdioMcpServer } from "./mcp-server.ts";
import { BRIEFING_JSON_SCHEMA, validateBriefingSpec } from "./schema.ts";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = dirname(SRC_DIR);
const DEMO_PATH = join(SRC_DIR, "ui", "demo.json");

type ParsedArgs = {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
};

function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq >= 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  const [command = "help", ...rest] = positionals;
  return { command, positionals: rest, flags };
}

function flagString(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function flagBool(flags: Record<string, string | boolean>, key: string): boolean | undefined {
  const v = flags[key];
  if (v === undefined) return undefined;
  if (typeof v === "boolean") return v;
  const s = v.toLowerCase();
  if (s === "true" || s === "1" || s === "yes") return true;
  if (s === "false" || s === "0" || s === "no") return false;
  throw new Error(`Invalid boolean for --${key}: ${v}`);
}

function flagInt(flags: Record<string, string | boolean>, key: string): number | undefined {
  const v = flagString(flags, key);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid integer for --${key}: ${v}`);
  return n;
}

function configOverridesFromFlags(flags: Record<string, string | boolean>): ConfigOverrides {
  return {
    ...(flagString(flags, "state-dir") ? { stateDir: flagString(flags, "state-dir") } : {}),
    ...(flagString(flags, "bind") ? { bind: flagString(flags, "bind") } : {}),
    ...(flagInt(flags, "port") !== undefined ? { port: flagInt(flags, "port") } : {}),
    ...(flagString(flags, "hub") ? { hubUrl: flagString(flags, "hub") } : {}),
    ...(flagString(flags, "public-origin")
      ? { publicOrigin: flagString(flags, "public-origin") }
      : {}),
    ...(flagBool(flags, "open") !== undefined ? { openBrowser: flagBool(flags, "open") } : {}),
    ...(flagBool(flags, "proactive") !== undefined
      ? { proactive: flagBool(flags, "proactive") }
      : {}),
    ...(flagInt(flags, "idle-exit-ms") !== undefined
      ? { idleExitMs: flagInt(flags, "idle-exit-ms") }
      : {}),
  };
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (c) => chunks.push(Buffer.from(c)));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

export function buildSetupGuide(port: number): string {
  const mcpBin = join(EXT_ROOT, "bin", "briefing-mcp");
  const cliBin = join(EXT_ROOT, "bin", "briefing");
  const httpUrl = `http://127.0.0.1:${port}/mcp`;
  return [
    "# Briefing MCP & Harness Setup",
    "",
    "## Claude Code (stdio — recommended, tags sessions automatically)",
    `claude mcp add --scope user briefing -- ${mcpBin}`,
    "",
    "## Codex CLI (~/.codex/config.toml)",
    "[mcp_servers.briefing]",
    `command = "${mcpBin}"`,
    "tool_timeout_sec = 14400",
    "",
    "## Streamable HTTP MCP (Claude Cowork / Antithesis / remote HTTP clients)",
    `# Start or keep hub running: ${cliBin} serve`,
    `# Connect MCP client to:     ${httpUrl}`,
    "",
    "## Standalone CLI",
    `${cliBin} demo`,
    `${cliBin} present spec.json --json`,
    `${cliBin} status`,
  ].join("\n");
}

function printHelp(): void {
  console.log(
    [
      "pi-briefing — paced browser briefings for Pi and MCP harnesses",
      "",
      "Commands:",
      "  serve      Run the local HTTP hub (browser UI, SSE events, /mcp Streamable HTTP)",
      "  mcp        Run the stdio MCP server (for Claude Code, Codex, etc.)",
      "  present    Create a briefing from a JSON file or stdin",
      "  demo       Open the bundled demo briefing",
      "  await      Wait for a briefing id to settle and print feedback",
      "  status     List briefings on the hub",
      "  cancel     Cancel an active briefing by id",
      "  schema     Print the canonical Briefing JSON Schema",
      "  setup      Print copy-paste MCP setup snippets for Claude Code, Codex & HTTP clients",
    ].join("\n"),
  );
}

export async function runCli(argv: string[]): Promise<void> {
  const { command, positionals, flags } = parseArgv(argv);
  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  const config = loadConfig(configOverridesFromFlags(flags));

  if (command === "schema") {
    console.log(JSON.stringify(BRIEFING_JSON_SCHEMA, null, 2));
    return;
  }

  if (command === "setup") {
    console.log(buildSetupGuide(config.port));
    return;
  }

  if (command === "serve") {
    const onDemand = Boolean(flags["on-demand"]);
    const enableMcp = !flags["no-mcp"];
    const holdRaw = flagString(flags, "hold") ?? process.env.BRIEFING_HOLD ?? "auto";
    const holdMode = (
      ["auto", "progress", "elicitation", "none"].includes(holdRaw) ? holdRaw : "auto"
    ) as HoldMode;
    const maxWaitSecs =
      flagInt(flags, "max-wait-secs") ??
      (process.env.BRIEFING_MAX_WAIT_SECS ? Number(process.env.BRIEFING_MAX_WAIT_SECS) : undefined);

    const hub = await BriefingHub.start({
      stateDir: config.stateDir,
      bind: config.bind,
      port: config.port,
      publicOrigin: config.publicOrigin,
      proactive: config.proactive,
      onDemand,
      idleExitMs: config.idleExitMs,
      enableMcp,
      holdMode,
      maxWaitSecs,
      onIdleShutdown: () => process.exit(0),
    });

    if (!onDemand) {
      console.error(`Briefing hub listening at ${hub.meta.origin} (MCP: ${hub.meta.origin}/mcp)`);
    }

    const shutdown = () => {
      void hub.close().finally(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "mcp") {
    const client = new HubClient(config);
    const holdRaw = flagString(flags, "hold") ?? process.env.BRIEFING_HOLD ?? "auto";
    const holdMode = (
      ["auto", "progress", "elicitation", "none"].includes(holdRaw) ? holdRaw : "auto"
    ) as HoldMode;
    const maxWaitSecs =
      flagInt(flags, "max-wait-secs") ??
      (process.env.BRIEFING_MAX_WAIT_SECS ? Number(process.env.BRIEFING_MAX_WAIT_SECS) : undefined);

    const backend: McpBackend = {
      async create(spec, meta) {
        const res = await client.create(spec, {
          ...meta,
          openBrowser: config.openBrowser,
        });
        return { briefingId: res.briefingId, url: res.url, status: "active" };
      },
      async wait(id, timeoutMs, signal) {
        return client.wait(id, timeoutMs, signal);
      },
      async getOutcome(id) {
        return client.getOutcome(id);
      },
      async cancel(id) {
        return client.cancel(id);
      },
    };

    await runStdioMcpServer({
      backend,
      proactive: config.proactive,
      holdMode,
      maxWaitSecs,
      cwd: process.cwd(),
    });
    return;
  }

  const client = new HubClient(config);
  const asJson = Boolean(flags.json);
  const sessionId = flagString(flags, "session") ?? process.env.BRIEFING_SESSION;
  const harness = process.env.BRIEFING_HARNESS ?? "cli";

  if (command === "demo") {
    const raw = JSON.parse(readFileSync(DEMO_PATH, "utf8")) as unknown;
    const spec = validateBriefingSpec(raw);
    const { spec: rewritten, attachments } = extractLocalAttachments(spec, dirname(DEMO_PATH));
    const created = await client.create(rewritten, { sessionId, harness, attachments });
    if (asJson) {
      console.log(JSON.stringify(created));
    } else {
      console.log(`Briefing (${created.briefingId}): ${created.url}`);
    }
    return;
  }

  if (command === "present") {
    const fileArg = positionals[0];
    const resolvedFile = fileArg && fileArg !== "-" ? resolve(fileArg) : undefined;
    const rawText = resolvedFile ? readFileSync(resolvedFile, "utf8") : await readStdin();
    const spec = validateBriefingSpec(JSON.parse(rawText));
    const mediaBaseDir = resolvedFile ? dirname(resolvedFile) : process.cwd();
    const { spec: rewritten, attachments } = extractLocalAttachments(spec, mediaBaseDir);
    const created = await client.create(rewritten, { sessionId, harness, attachments });
    if (asJson) {
      console.log(JSON.stringify(created));
    } else {
      console.log(`Briefing (${created.briefingId}): ${created.url}`);
    }
    return;
  }

  if (command === "await") {
    const id = positionals[0];
    if (!id) throw new Error("Usage: briefing await <briefingId>");
    const waitSecs = flagInt(flags, "wait-seconds") ?? 86_400;
    const info = await client.getOutcome(id);
    if (info.url && asJson) {
      process.stderr.write(
        `${JSON.stringify({ event: "ready", briefingId: id, url: info.url })}\n`,
      );
    }
    const outcome = await client.wait(id, waitSecs * 1000);
    if (asJson) {
      console.log(JSON.stringify(outcome));
    } else {
      console.log(JSON.stringify(outcome, null, 2));
    }
    return;
  }

  if (command === "status") {
    const showAll = Boolean(flags.all);
    const list = await client.list({ sessionId: showAll ? undefined : sessionId });
    if (asJson) {
      console.log(JSON.stringify({ briefings: list }));
    } else if (list.length === 0) {
      console.log("No briefings.");
    } else {
      for (const b of list) {
        console.log(`${b.briefingId}  [${b.status}]  ${b.title}  ${b.url}`);
      }
    }
    return;
  }

  if (command === "cancel") {
    const id = positionals[0];
    if (!id) throw new Error("Usage: briefing cancel <briefingId>");
    const outcome = await client.cancel(id);
    if (asJson) {
      console.log(JSON.stringify(outcome));
    } else {
      console.log(`Briefing ${id}: ${outcome.status}`);
    }
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

const isDirectRun =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectRun) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
