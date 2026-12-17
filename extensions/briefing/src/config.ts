import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_HUB_PORT = 7789;
export const DEFAULT_HUB_BIND = "127.0.0.1";
export const DEFAULT_IDLE_EXIT_MS = 60_000;
export const ACTIVE_TTL_MS = 28 * 24 * 60 * 60 * 1000; // 28 days
export const FINISHED_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export type BriefingConfig = {
  stateDir: string;
  bind: string;
  port: number;
  hubUrl?: string;
  publicOrigin?: string;
  openBrowser: boolean;
  proactive: boolean;
  idleExitMs: number;
};

type FileConfig = {
  bind?: unknown;
  port?: unknown;
  hubUrl?: unknown;
  publicOrigin?: unknown;
  openBrowser?: unknown;
  proactive?: unknown;
  idleExitMs?: unknown;
  stateDir?: unknown;
};

export function defaultStateDir(): string {
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg?.trim()) return join(xdg.trim(), "pi-briefing");
  return join(homedir(), ".local", "share", "pi-briefing");
}

export function defaultConfigPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg?.trim()) return join(xdg.trim(), "pi-briefing", "config.json");
  return join(homedir(), ".config", "pi-briefing", "config.json");
}

function parseBoolEnv(val: string | undefined): boolean | undefined {
  if (val === undefined) return undefined;
  const v = val.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  throw new Error(`Invalid boolean env value: ${JSON.stringify(val)}`);
}

function parseIntEnv(val: string | undefined, name: string): number | undefined {
  if (val === undefined || val.trim() === "") return undefined;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid integer for ${name}: ${JSON.stringify(val)}`);
  }
  return n;
}

function readConfigFile(filePath: string): FileConfig {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Config file ${filePath} must be a JSON object`);
  }
  const allowed = new Set([
    "bind",
    "port",
    "hubUrl",
    "publicOrigin",
    "openBrowser",
    "proactive",
    "idleExitMs",
    "stateDir",
  ]);
  for (const key of Object.keys(parsed)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown setting ${JSON.stringify(key)} in ${filePath}`);
    }
  }
  return parsed as FileConfig;
}

function validateBind(bind: string): string {
  const trimmed = bind.trim();
  if (!trimmed) throw new Error("bind address must not be empty");
  // Disallow whitespace, paths, or schemes
  if (/\s|\/|:\/\//.test(trimmed)) {
    throw new Error(`Invalid bind address: ${JSON.stringify(bind)}`);
  }
  return trimmed;
}

function validateOrigin(urlStr: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error(`Invalid ${label}: ${JSON.stringify(urlStr)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http or https: ${JSON.stringify(urlStr)}`);
  }
  return parsed.origin;
}

export type ConfigOverrides = Partial<BriefingConfig> & {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
};

export function loadConfig(overrides: ConfigOverrides = {}): BriefingConfig {
  const env = overrides.env ?? process.env;
  const configPath = overrides.configPath ?? env.BRIEFING_CONFIG ?? defaultConfigPath();
  const file = readConfigFile(configPath);

  if (file.bind !== undefined && typeof file.bind !== "string") {
    throw new Error(`Config "bind" in ${configPath} must be a string`);
  }
  if (
    file.port !== undefined &&
    (typeof file.port !== "number" ||
      !Number.isInteger(file.port) ||
      file.port < 0 ||
      file.port > 65535)
  ) {
    throw new Error(`Config "port" in ${configPath} must be an integer 0..65535`);
  }
  if (file.hubUrl !== undefined && typeof file.hubUrl !== "string") {
    throw new Error(`Config "hubUrl" in ${configPath} must be a string`);
  }
  if (file.publicOrigin !== undefined && typeof file.publicOrigin !== "string") {
    throw new Error(`Config "publicOrigin" in ${configPath} must be a string`);
  }
  if (file.openBrowser !== undefined && typeof file.openBrowser !== "boolean") {
    throw new Error(`Config "openBrowser" in ${configPath} must be a boolean`);
  }
  if (file.proactive !== undefined && typeof file.proactive !== "boolean") {
    throw new Error(`Config "proactive" in ${configPath} must be a boolean`);
  }
  if (
    file.idleExitMs !== undefined &&
    (typeof file.idleExitMs !== "number" ||
      !Number.isInteger(file.idleExitMs) ||
      file.idleExitMs < 0)
  ) {
    throw new Error(`Config "idleExitMs" in ${configPath} must be a non-negative integer`);
  }
  if (file.stateDir !== undefined && typeof file.stateDir !== "string") {
    throw new Error(`Config "stateDir" in ${configPath} must be a string`);
  }

  const stateDir =
    overrides.stateDir ??
    env.BRIEFING_STATE_DIR ??
    (file.stateDir as string | undefined) ??
    defaultStateDir();

  const bind = validateBind(
    overrides.bind ?? env.BRIEFING_BIND ?? (file.bind as string | undefined) ?? DEFAULT_HUB_BIND,
  );

  const port =
    overrides.port ??
    parseIntEnv(env.BRIEFING_PORT, "BRIEFING_PORT") ??
    (file.port as number | undefined) ??
    DEFAULT_HUB_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }

  const rawHub = overrides.hubUrl ?? env.BRIEFING_HUB ?? (file.hubUrl as string | undefined);
  const hubUrl = rawHub ? validateOrigin(rawHub, "hubUrl") : undefined;

  const rawPublic =
    overrides.publicOrigin ??
    env.BRIEFING_PUBLIC_ORIGIN ??
    (file.publicOrigin as string | undefined);
  const publicOrigin = rawPublic ? validateOrigin(rawPublic, "publicOrigin") : undefined;

  const openBrowser =
    overrides.openBrowser ??
    parseBoolEnv(env.BRIEFING_OPEN) ??
    (file.openBrowser as boolean | undefined) ??
    true;

  const proactive =
    overrides.proactive ??
    parseBoolEnv(env.BRIEFING_PROACTIVE) ??
    (file.proactive as boolean | undefined) ??
    false;

  const idleExitMs =
    overrides.idleExitMs ??
    parseIntEnv(env.BRIEFING_IDLE_EXIT_MS, "BRIEFING_IDLE_EXIT_MS") ??
    (file.idleExitMs as number | undefined) ??
    DEFAULT_IDLE_EXIT_MS;

  return {
    stateDir,
    bind,
    port,
    hubUrl,
    publicOrigin,
    openBrowser,
    proactive,
    idleExitMs,
  };
}
