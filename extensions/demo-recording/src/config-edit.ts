/**
 * Conversational config editing (S5, D: config skill).
 *
 * Layers (lowest → highest): built-in defaults → global
 * `~/.config/demo-recording/config.json` → project `projects/<p>/config.json`
 * → environment (DEMO_REC_*). Writes go to the global or project file:
 *  - only KNOWN keys (unknown and secret-looking keys are refused; API keys
 *    live in the environment only);
 *  - the new file is validated with the real resolver BEFORE anything is
 *    written; the `_comment` docs block is kept;
 *  - every change is shown as a diff first (callers confirm).
 */

import fs from "node:fs";
import path from "node:path";
import {
  type DemoRecConfig,
  configFilePath,
  defaultConfig,
  parseConfigText,
  resolveConfig,
} from "./config.ts";
import { writeFileAtomic } from "./workdir/versioning.ts";

export type Scope = "global" | "project";

/** Settings without a default value (not present in defaultConfig). */
export const OPTIONAL_KEYS = [
  "capture.maxWidth",
  "capture.maxHeight",
  "tts.elevenlabs.stability",
  "tts.elevenlabs.similarity",
  "tts.say.voice",
  "roles.annotationDesigner.model",
  "roles.researcher.model",
];

/** One-line docs per key (shown by `show` / `explain`). */
export const CONFIG_DOCS: Record<string, string> = {
  root: "Working directory holding apps/ and projects/ (~ is expanded).",
  "viewport.width": "Browser viewport width in CSS px.",
  "viewport.height": "Browser viewport height in CSS px.",
  "viewport.dpr": "Device pixel ratio for capture (2 → 3200×1800 frames at 1600×900).",
  fps: "Output frame rate.",
  "capture.quality": "Screencast JPEG quality 1..100.",
  "capture.maxWidth": "Optional: downscale capture width (e.g. 2560) on weaker machines.",
  "capture.maxHeight": "Optional: downscale capture height (e.g. 1440).",
  "output.width": "Rendered video width.",
  "output.height": "Rendered video height.",
  panelPort: "Preferred side-panel port (next free port if taken).",
  ttsChain:
    "Voice engines in priority order (elevenlabs | openai | kokoro | say); one engine per video.",
  voiceName:
    "ElevenLabs voice display name (exact, then prefix) or voice id. A project's brief 'Voice:' wins.",
  "improvise.models":
    "The Operator's model: fast-model chain (provider/id) for live improvised inputs.",
  "roles.annotationDesigner.model":
    'Run the Annotation designer as ONE call on this model ("provider/id" or an ordered list) instead of an agent turn on the session model. Unset = the agent turn. Falls back to the agent turn when every model fails.',
  "roles.researcher.model":
    'Vision-capable model chain ("provider/id" or list) for parallel discovery explorer lanes (S6). Unset = uses the active Pi session model when vision-capable.',
  "improvise.hesitateMs":
    "Max cursor hesitation waiting for an improvised input before the fallback text.",
  "improvise.timeoutMs": "Per-request timeout for improvise models.",
  "recording.maxRetriesPerScene": "Retries per failing scene (0..5).",
  "recording.typoRate": "Typo-and-correct probability per letter (0..0.1).",
  "recording.stepDeadlineMinSec":
    "The least a recording step may run before the browser is judged frozen, in seconds (0 to 3600, 0 = no deadline). A step's own allowance is three times what it should take plus 30 s (a wait: its timeout plus 15 s), never less than this. Past it the browser is diagnosed (diagnostics/stalled-N in the take), killed and replaced, and the scene is shot again.",
  "recording.maxStalls":
    "How many frozen browsers a take survives (0 to 10) before it fails. A stall does not use up the scene's retries; a page that always freezes the browser would otherwise loop for ever.",
  "recording.maxInFlightFixes":
    "How many obvious minor target or navigation mismatches a take may repair in-flight (0 to 10, default 3; 0 = off). Past this cap the take fails normally and recommends discovery. Every in-flight fix writes a new unapproved bugfix storyboard draft and warns at the end.",
  "recording.workers":
    "Opt-in parallel browser workers for recording independent scenes (1 to 4, default 1 = serial; S6b). Independent read-only deep_link scenes record concurrently and stitch into one continuous take; state-changing scenes run as serial barriers. Headed takes always run with 1 worker.",
  "recording.settleMaxMs":
    "Adaptive post-navigation stability cap in milliseconds (0 to 15000, default 2500; 0 = off; R3-23). Waits for DOM mutations and visible busy spinners to clear after navigation/state-changing steps; quiet pages exit early. Override per scene or step with `settle: false` or `settle: 3s`.",
  "recording.browserMemoryMb":
    "Cap for one page's JavaScript heap in the recording browser, in megabytes (0 to 65536, 0 = Chromium's own limit).",
  "recording.keepFrames": "Keep raw JPEG frames after encoding (raw.mp4 is the master).",
  "tts.elevenlabs.model": "ElevenLabs model (default eleven_v4).",
  "tts.elevenlabs.fallbackModel":
    "Used when the account rejects the model on the timestamp endpoint.",
  "tts.elevenlabs.stability": "Optional voice stability 0..1.",
  "tts.elevenlabs.similarity": "Optional similarity boost 0..1.",
  "tts.openai.model": "OpenAI TTS model.",
  "tts.openai.voice": "OpenAI voice (alloy, ash, ballad, coral, echo, sage, shimmer, verse …).",
  "tts.openai.instructions": "Tone/delivery instructions for gpt-4o-mini-tts.",
  "tts.kokoro.voice": "Local Kokoro voice (am_michael, am_adam, af_heart, bf_emma …).",
  "tts.say.voice": "Optional macOS say voice (dev only).",
  "tts.pricePer1kChars.elevenlabs":
    "Cost estimate: money per 1,000 ElevenLabs credits (flash/turbo use 0.5 credit per character). Default ≈ Creator plan list price.",
  "tts.pricePer1kChars.openai": "Cost estimate: money per 1,000 characters for OpenAI TTS.",
  "tts.pricePer1kChars.kokoro": "Cost estimate for local Kokoro (free: 0).",
  "tts.pricePer1kChars.say": "Cost estimate for macOS say (free: 0).",
  "tts.currency": "Currency symbol for cost estimates ($, €, £ …).",
  "align.model": "faster-whisper model for word timings: tiny.en | base.en | small.en | medium.en.",
  brand:
    "Brand package for rendering: built-in 'neutral' or a user brand in <root>/brands/ (see /demo brand list).",
  "annotations.autoSuggest":
    "Suggest annotations automatically after each sync edit (an agent turn). Off: use Re-suggest in the Annotations tab.",
  "annotations.zoomsPerMinute":
    "How many zooms a demo may have per minute of its length (0 to 20, 0 = no zooms): 1.5 gives 2 for an 80 s demo and 3 for 2 minutes. Zoom is the loudest annotation, so it is limited.",
  "annotations.zoomsPerScene":
    "How many zooms one scene may have (0 to 5, whole number, 0 = no zooms). Both limits must hold.",
  "render.keepDrafts":
    "How many draft renders keep their video files; older drafts keep only their record (finals are never pruned).",
  "render.brands":
    'The brands a FINAL render makes, as a list of names, e.g. ["neutral", "acme"]: several give one variant each. Empty (the default) = just the "brand" setting. A draft always uses "brand". The Render tab starts from this list; a render request that names its own brands wins.',
  "render.subtitles":
    "Burn subtitles into a FINAL render too (it then also writes *.subtitled.mp4 next to the clean files). Off by default. The Render tab starts from it.",
  "render.logoBug":
    "Show the brand's logo bug in a FINAL render (when the brand has one). On by default. The Render tab starts from it.",
  "render.annotationTypes":
    'Which annotation types a FINAL render includes: "all" (the default) or a list such as ["chapter", "callout"]; the approved annotation version itself is not changed. Leaving out redactions asks for a confirmation at render time.',
  "render.interactive":
    'Interactive HTML walkthrough deliverable for FINAL renders (item 34): "none" (default), "bundle" (branded index.html + sibling MP4 + zip), "standalone" (one self-contained HTML with embedded keyframes + narration audio, zero MP4), or "both".',
  "length.toleranceUnderPct":
    'How far the FINAL video may come out under the brief\'s target length and still fit, in percent (0 to 50; default 15: a 10 min target fits from 8:30). A "No shorter than" in the brief replaces it.',
  "length.toleranceOverPct":
    'How far the FINAL video may come out over the brief\'s target length and still fit, in percent (0 to 50; default 10: a 10 min target fits up to 11:00). A "No longer than" in the brief replaces it.',
  "budgets.discoveryScreens": "Max screenshots per discovery session.",
  "budgets.discoveryActions": "Max actions per discovery session.",
  "budgets.discoveryMinutes": "Max minutes per discovery session.",
  "media.toolTimeoutMin":
    "How long one ffmpeg or uv (Python) command may run before it is diagnosed (its process tree, native stacks on a Mac, the last of its output, in <root>/diagnostics/) and killed with everything it started, in minutes (0 to 600, 0 = never). An encode of a long take is slow on purpose: the default is generous (30). ffprobe gets 60 s, say 10 minutes.",
  "discovery.lanes":
    "Opt-in parallel discovery explorer lanes (1 to 6, default 1 = serial discovery). Above 1, after a short serial identification phase, independent read-only areas explore in parallel; token cost scales with lane count.",
  "discovery.callTimeoutSec":
    "How long one browser call of a discovery session (a look or an action) may take, in seconds (0 to 600, 0 = no deadline). Past it the browser is judged frozen: its processes are sampled for the diagnosis, killed, and reopened on the same page with the saved login, and the Director is told. Pages and waits that are slow on purpose (goto, wait) get a longer one.",
  "discovery.browserLog":
    "Keep a deep log of the discovery browser in the session folder (diagnostics/): Chromium's own log, the page's console errors and dialogs, and a process sample every 2 s. Off by default; a frozen browser always leaves a short diagnosis (diagnostics/stall-N) and a call log (calls.jsonl) either way.",
  "discovery.browserMemoryMb":
    "Cap for one page's JavaScript heap in the discovery browser, in megabytes (0 to 65536, 0 = Chromium's own limit). A page that runs away then crashes (and is recovered) instead of freezing the machine.",
  "discovery.settleMaxMs":
    "The longest a discovery action waits for the page to settle (network idle, then the DOM quiet), in milliseconds (500 to 15000). Apps that never go idle (polling, live data) cost this on every step.",
  "discovery.heartbeatSec":
    "While a discovery session is open and quiet, say that it is still alive every this many seconds (0 to 300, default 30, 0 = never): the time since the last step, what it was, and what the Director is doing. The panel calls a session stalled after 60 s without a step.",
  "onboarding.reconMaxMin":
    "Hard wall-time limit in minutes for the initial onboarding recon pass (1 to 15, default 5). Covers access check + fast read-only nav crawl.",
  "onboarding.webSearch":
    "Allow bounded public web search for product positioning context during onboarding recon (default true; never sends secrets or private URLs).",
  "autopilot.defaultWallMin":
    "Default overall wall-time cap in minutes for a user-granted Autopilot first-cut run (5 to 120, default 30).",
  "autopilot.maxAutoHeals":
    "Maximum recording auto-heals allowed inside one Autopilot lease before pausing for you (0 to 5, default 3).",
  "autopilot.maxQaFixPasses":
    "Maximum QA auto-fix passes allowed inside one Autopilot lease before pausing for you (0 to 5, default 2).",
  "autopilot.maxTtsChars":
    "Default TTS character spend cap for one Autopilot lease (0 to 200000, default 25000). Exceeding it stops Autopilot cleanly.",
  "presenter.recording.backend":
    'Capture backend for Live Presenter manual recordings: "auto" (uses macOS ScreenCaptureKit when headed & Screen Recording permission is granted, else Playwright CDP screencast), "screencapturekit", or "cdp".',
  "presenter.recording.normalizeAudio":
    "Apply gentle high-pass filtering and EBU R128 loudness normalization (ffmpeg loudnorm) to live microphone recordings (default true).",
  "presenter.recording.showCursor":
    "Include the OS cursor when recording a manual Live Presenter run with ScreenCaptureKit (default true).",
  "presenter.recording.captureAppAudio":
    "Also capture browser/app audio alongside the microphone when supported by the native macOS capture backend (default false).",
};

/** Env vars that override keys (highest layer). */
export const ENV_KEYS: Record<string, string> = {
  root: "DEMO_REC_ROOT",
  panelPort: "DEMO_REC_PANEL_PORT",
  ttsChain: "DEMO_REC_TTS_CHAIN",
  voiceName: "DEMO_REC_VOICE",
  "improvise.models": "DEMO_REC_IMPROVISE_MODELS",
  "roles.annotationDesigner.model": "DEMO_REC_ANNOTATION_MODEL",
  "roles.researcher.model": "DEMO_REC_RESEARCHER_MODEL",
  brand: "DEMO_REC_BRAND",
};

const SECRET = /(api[-_]?key|token|secret|password|credential)/i;

function leaves(obj: unknown, prefix = ""): string[] {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return prefix ? [prefix] : [];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    k === "sources"
      ? []
      : v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length
        ? leaves(v, prefix ? `${prefix}.${k}` : k)
        : [prefix ? `${prefix}.${k}` : k],
  );
}

export function knownKeys(): string[] {
  const keys = new Set([...leaves(defaultConfig("~")), ...OPTIONAL_KEYS]);
  keys.delete("tts.say"); // empty object leaf
  keys.delete("roles"); // empty object leaf (its keys are optional)
  return [...keys].sort();
}

export function getPath(obj: unknown, key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>(
      (o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined),
      obj,
    );
}

function setPath(obj: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split(".");
  let o = obj;
  for (const k of parts.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== "object" || Array.isArray(o[k])) o[k] = {};
    o = o[k] as Record<string, unknown>;
  }
  o[parts.at(-1) as string] = value;
}

function deletePath(obj: Record<string, unknown>, key: string): boolean {
  const parts = key.split(".");
  let o: Record<string, unknown> | undefined = obj;
  for (const k of parts.slice(0, -1)) {
    o = o?.[k] && typeof o[k] === "object" ? (o[k] as Record<string, unknown>) : undefined;
  }
  const last = parts.at(-1) as string;
  if (!o || !(last in o)) return false;
  delete o[last];
  return true;
}

export interface LayerFiles {
  global: string;
  project?: string;
}

export function layerFiles(env: NodeJS.ProcessEnv, home: string, projectDir?: string): LayerFiles {
  return {
    global: configFilePath(env, home),
    ...(projectDir ? { project: path.join(projectDir, "config.json") } : {}),
  };
}

function readRaw(file: string | undefined): Record<string, unknown> | undefined {
  if (!file || !fs.existsSync(file)) return undefined;
  return parseConfigText(fs.readFileSync(file, "utf8"), file);
}

export interface EffectiveEntry {
  key: string;
  value: unknown;
  source: "default" | "global" | "project" | "env" | "unset";
  doc: string;
}

/** Effective value + source for every known key (optionally filtered by prefix). */
export function describeConfig(
  files: LayerFiles,
  env: NodeJS.ProcessEnv,
  home: string,
  prefix = "",
): EffectiveEntry[] {
  const cfg = resolveConfig({
    env,
    home,
    ...(files.project ? { projectConfigFile: files.project } : {}),
  });
  const g = readRaw(files.global);
  const pr = readRaw(files.project);
  return knownKeys()
    .filter((k) => !prefix || k === prefix || k.startsWith(`${prefix}.`))
    .map((key) => {
      const value = getPath(cfg, key);
      const envVar = ENV_KEYS[key];
      const source: EffectiveEntry["source"] =
        envVar && env[envVar]
          ? "env"
          : pr && getPath(pr, key) !== undefined
            ? "project"
            : g && getPath(g, key) !== undefined
              ? "global"
              : value === undefined
                ? "unset"
                : "default";
      return { key, value, source, doc: CONFIG_DOCS[key] ?? "" };
    });
}

export function formatEntries(entries: EffectiveEntry[], files: LayerFiles): string {
  const lines = entries.map(
    (e) =>
      `${e.key} = ${e.value === undefined ? "(not set)" : JSON.stringify(e.value)}   [${e.source}]${e.doc ? `\n    ${e.doc}` : ""}`,
  );
  lines.push(
    "",
    `global file:  ${files.global}`,
    `project file: ${files.project ?? "(no active project)"}`,
  );
  return lines.join("\n");
}

/** Parse a user/agent supplied value: JSON if it parses, else a plain string. */
export function parseValue(raw: string): unknown {
  const t = raw.trim();
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

/** Minimal line diff (unchanged lines elided). */
export function lineDiff(before: string, after: string): string {
  const a = before.split("\n");
  const b = after.split("\n");
  // LCS table (config files are small)
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      (dp[i] as number[])[j] =
        a[i] === b[j]
          ? ((dp[i + 1] as number[])[j + 1] as number) + 1
          : Math.max((dp[i + 1] as number[])[j] as number, (dp[i] as number[])[j + 1] as number);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (
      i < a.length &&
      (j >= b.length ||
        ((dp[i + 1] as number[])[j] as number) >= ((dp[i] as number[])[j + 1] as number))
    )
      out.push(`- ${a[i++]}`); // deletions before additions
    else out.push(`+ ${b[j++]}`);
  }
  return out.join("\n") || "(no change)";
}

export interface PlannedChange {
  file: string;
  scope: Scope;
  key: string;
  before: unknown;
  after: unknown;
  diff: string;
  newText: string;
  /** Effective value after the change (other layers considered). */
  effective: unknown;
  /** A higher layer (project/env) overrides this write. */
  shadowedBy?: string;
}

/**
 * Plan a set/unset without writing. Throws on unknown or secret keys and on
 * values the resolver rejects (with the resolver's own message).
 */
export function planChange(
  files: LayerFiles,
  scope: Scope,
  key: string,
  value: unknown,
  opts: { env: NodeJS.ProcessEnv; home: string; unset?: boolean },
): PlannedChange {
  if (SECRET.test(key))
    throw new Error(
      `"${key}" looks like a secret — API keys come from the environment only (export it, then restart pi)`,
    );
  if (!knownKeys().includes(key)) {
    const near = knownKeys().filter((k) => k.split(".").at(-1) === key.split(".").at(-1));
    throw new Error(
      `unknown setting "${key}"${near.length ? ` — did you mean ${near.join(" or ")}?` : ""}`,
    );
  }
  const file = scope === "project" ? files.project : files.global;
  if (!file) throw new Error("no active project — use scope global, or /demo open a project first");
  const raw = readRaw(file) ?? {};
  const beforeText = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "{}\n";
  const before = getPath(raw, key);
  const next = structuredClone(raw);
  if (opts.unset) {
    if (!deletePath(next, key)) throw new Error(`"${key}" is not set in the ${scope} config`);
  } else setPath(next, key, value);
  const newText = `${JSON.stringify(next, null, 2)}\n`;
  // Validate with the real resolver, layering exactly as at runtime.
  const projectFile = files.project;
  const read = (f: string) =>
    f === file ? newText : fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined;
  const cfg: DemoRecConfig = resolveConfig({
    env: opts.env,
    home: opts.home,
    readFile: read,
    ...(projectFile ? { projectConfigFile: projectFile } : {}),
  });
  const effective = getPath(cfg, key);
  const envVar = ENV_KEYS[key];
  const shadowedBy =
    envVar && opts.env[envVar]
      ? `env ${envVar}`
      : scope === "global" && projectFile && getPath(readRaw(projectFile) ?? {}, key) !== undefined
        ? `project ${projectFile}`
        : undefined;
  return {
    file,
    scope,
    key,
    before,
    after: opts.unset ? undefined : value,
    diff: lineDiff(beforeText.trimEnd(), newText.trimEnd()),
    newText,
    effective,
    ...(shadowedBy ? { shadowedBy } : {}),
  };
}

export interface BatchItem {
  scope: Scope;
  key: string;
  value?: unknown;
  unset?: boolean;
}

export interface PlannedBatch {
  /** One entry per file that changes, with its combined diff and the new text. */
  files: { file: string; scope: Scope; diff: string; newText: string }[];
  /** One entry per requested change, in the order given. */
  changes: {
    scope: Scope;
    key: string;
    before: unknown;
    after: unknown;
    /** Effective value once the whole batch is written. */
    effective: unknown;
    shadowedBy?: string;
  }[];
}

/**
 * Plan several changes at once (the panel stages edits and saves them together): the changes are composed per
 * file in memory, validated with the real resolver after EACH one (so a rejection names the setting that caused
 * it), and nothing is written here. Throws on the first problem, so a batch applies completely or not at all.
 * The same scope + key twice is refused (the panel keeps one staged value per setting and scope).
 */
export function planBatch(
  files: LayerFiles,
  items: BatchItem[],
  opts: { env: NodeJS.ProcessEnv; home: string },
): PlannedBatch {
  if (!items.length) throw new Error("no changes to plan");
  const seen = new Set<string>();
  const texts = new Map<string, string>(); // file → composed text so far
  const before = new Map<string, string>(); // file → text on disk
  const raws = new Map<string, Record<string, unknown>>();
  const touched: { file: string; scope: Scope }[] = [];
  const old: unknown[] = [];
  const read = (f: string) =>
    texts.get(f) ?? (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined);
  const resolve = () =>
    resolveConfig({
      env: opts.env,
      home: opts.home,
      readFile: read,
      ...(files.project ? { projectConfigFile: files.project } : {}),
    });
  for (const it of items) {
    const id = `${it.scope}:${it.key}`;
    if (seen.has(id)) throw new Error(`${it.key} is changed twice for the ${it.scope} config`);
    seen.add(id);
    if (SECRET.test(it.key))
      throw new Error(
        `"${it.key}" looks like a secret — API keys come from the environment only (export it, then restart pi)`,
      );
    if (!knownKeys().includes(it.key)) throw new Error(`unknown setting "${it.key}"`);
    if (it.scope === "project" && it.key === "root")
      throw new Error('"root" can only be set globally (it decides where projects live)');
    const file = it.scope === "project" ? files.project : files.global;
    if (!file) throw new Error("no active project — use scope global, or open a project first");
    if (!raws.has(file)) {
      raws.set(file, structuredClone(readRaw(file) ?? {}));
      before.set(file, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "{}\n");
      touched.push({ file, scope: it.scope });
    }
    const raw = raws.get(file) as Record<string, unknown>;
    old.push(getPath(raw, it.key));
    if (it.unset) {
      if (!deletePath(raw, it.key))
        throw new Error(`"${it.key}" is not set in the ${it.scope} config`);
    } else if (it.value === undefined)
      throw new Error(`"${it.key}": a value is required (or unset)`);
    else setPath(raw, it.key, it.value);
    texts.set(file, `${JSON.stringify(raw, null, 2)}\n`);
    try {
      resolve();
    } catch (e) {
      throw new Error(`${it.key}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const cfg = resolve();
  const projectRaw = files.project ? (raws.get(files.project) ?? readRaw(files.project) ?? {}) : {};
  return {
    files: touched.map(({ file, scope }) => ({
      file,
      scope,
      diff: lineDiff((before.get(file) as string).trimEnd(), (texts.get(file) as string).trimEnd()),
      newText: texts.get(file) as string,
    })),
    changes: items.map((it, i) => {
      const envVar = ENV_KEYS[it.key];
      const shadowedBy =
        envVar && opts.env[envVar]
          ? `env ${envVar}`
          : it.scope === "global" && files.project && getPath(projectRaw, it.key) !== undefined
            ? `project ${files.project}`
            : undefined;
      return {
        scope: it.scope,
        key: it.key,
        before: old[i],
        after: it.unset ? undefined : it.value,
        effective: getPath(cfg, it.key),
        ...(shadowedBy ? { shadowedBy } : {}),
      };
    }),
  };
}

/** Write a planned batch: one atomic write per file. */
export function applyBatch(plan: PlannedBatch): void {
  for (const f of plan.files) {
    fs.mkdirSync(path.dirname(f.file), { recursive: true });
    writeFileAtomic(f.file, f.newText);
  }
}

export function applyChange(change: PlannedChange): void {
  fs.mkdirSync(path.dirname(change.file), { recursive: true });
  writeFileAtomic(change.file, change.newText);
}

export function formatChange(c: PlannedChange): string {
  return [
    `${c.scope} config: ${c.file}`,
    `${c.key}: ${c.before === undefined ? "(not set)" : JSON.stringify(c.before)} → ${c.after === undefined ? "(removed)" : JSON.stringify(c.after)}`,
    `effective after the change: ${JSON.stringify(c.effective)}`,
    c.shadowedBy
      ? `⚠ overridden by ${c.shadowedBy} — this write won't take effect until that is removed`
      : "",
    "diff:",
    c.diff,
  ]
    .filter(Boolean)
    .join("\n");
}
