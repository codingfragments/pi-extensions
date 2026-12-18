/**
 * Configuration resolution (S0).
 *
 * Precedence (lowest → highest): built-in defaults → config file → environment.
 *
 * Config file: `$DEMO_REC_CONFIG`, else `~/.config/demo-recording/config.json`.
 * The file is optional; a malformed file is a hard error (silently ignoring a
 * typo in e.g. the root directory would scatter recordings somewhere else).
 *
 * The resolver is a pure function over injected env/home/readFile so tests can
 * exercise precedence without touching the real home directory.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ANNOTATION_TYPES } from "./annotations/types.ts";

export type TtsEngine = "elevenlabs" | "openai" | "kokoro" | "say";
export const INTERACTIVE_MODES = ["none", "bundle", "standalone", "both"] as const;
export type InteractiveMode = (typeof INTERACTIVE_MODES)[number];
export const PRESENTER_CAPTURE_BACKENDS = ["auto", "screencapturekit", "cdp"] as const;
export type PresenterCaptureBackend = (typeof PRESENTER_CAPTURE_BACKENDS)[number];

export interface DemoRecConfig {
  /** Working directory root holding `apps/` and `projects/`. */
  root: string;
  /** Capture viewport in CSS pixels plus device scale factor (D15). */
  viewport: { width: number; height: number; dpr: number };
  /** Render frame rate (D15). */
  fps: number;
  /**
   * Screencast capture (D2). Default: full device pixels (viewport × dpr).
   * Set maxWidth/maxHeight (e.g. 2560×1440) to downscale on weaker machines
   * (docs/spikes/S1-capture.md).
   */
  capture: { quality: number; maxWidth?: number; maxHeight?: number };
  /** Render output size (D15). */
  output: { width: number; height: number };
  /** Preferred panel port; the next free port is used if taken. */
  panelPort: number;
  /** TTS provider chain in priority order (D12). */
  ttsChain: TtsEngine[];
  /** ElevenLabs voice, resolved by name (D12). Empty = ask at brief time. */
  voiceName: string;
  /**
   * Roles that may run as a separate model call (S5 part 12, D85–D90; docs/ACTORS.md).
   * Unset = the Director plays the role on the session model. The Operator's model is
   * `improvise.models`; the Cutter and the QA reviewer are engine roles (no model).
   */
  roles: {
    annotationDesigner?: { model: string[] };
    researcher?: { model: string[] };
  };
  /** Live input generation for `improvise` steps (S3): model chain, hesitation budget. */
  improvise: { models: string[]; hesitateMs: number; timeoutMs: number };
  /** Recording behaviour (S3): retries per scene, typo rate (0 = none). */
  recording: {
    maxRetriesPerScene: number;
    typoRate: number;
    keepFrames: boolean;
    /** The least a step may run before the browser is judged frozen (seconds; 0 = no deadline). A step's own allowance is three times its estimate plus 30 s. */
    stepDeadlineMinSec: number;
    /** Frozen browsers a take survives before it fails. */
    maxStalls: number;
    /** Minor target/nav mismatches repaired in-flight per take before stopping and asking for discovery (0..10, 0 = off). */
    maxInFlightFixes: number;
    /** Opt-in parallel browser workers for recording independent scenes (1..4, default 1 = serial; S6b). */
    workers: number;
    /** Max ms to wait for DOM/busy-indicator stability after navigation or state-changing steps (0..15000, default 2500; 0 = off; Item 30, R3-23). */
    settleMaxMs: number;
    /** Cap for one page's JavaScript heap in the recording browser, MB (0 = Chromium's own). */
    browserMemoryMb: number;
  };
  /** Voice engines (S4). The chain order is `ttsChain`; keys come from the environment. */
  tts: {
    elevenlabs: { model: string; fallbackModel: string; stability?: number; similarity?: number };
    openai: { model: string; voice: string; instructions: string };
    kokoro: { voice: string };
    say: { voice?: string };
    /**
     * Cost estimate before synthesis (D84): money per 1,000 billing units —
     * ElevenLabs credits (flash/turbo models: 0.5 per character), characters
     * for the others. Defaults are list prices (check your plan).
     */
    pricePer1kChars: { elevenlabs: number; openai: number; kokoro: number; say: number };
    currency: string;
  };
  /** Word-timing alignment for engines without provider timings (S4, Q4). */
  align: { model: string };
  /** Brand package used for rendering (S5): built-in `neutral` or a user brand in <root>/brands/. */
  brand: string;
  /** Annotations stage (S5 part 8): suggest automatically after the sync edit (D53). */
  /** Annotations: auto-suggest after the sync edit, and the zoom limits (zooms per minute of the demo and per scene; item 12b). */
  annotations: { autoSuggest: boolean; zoomsPerMinute: number; zoomsPerScene: number };
  /** Render stage (S5 part 9): how many drafts keep their video files (D64). */
  /**
   * Rendering: how many draft renders keep their video files, and the choices a FINAL render starts from (a draft always uses `brand`, no subtitles): the brands (a list;
   * several give one variant each; empty = just `brand`), burned-in subtitles, the logo bug, and which annotation types to include ("all" or a list). The Render tab starts
   * from them, a render request that names its own choice wins, and the Director does not ask for any of them.
   */
  render: {
    keepDrafts: number;
    brands: string[];
    subtitles: boolean;
    logoBug: boolean;
    annotationTypes: "all" | string[];
    interactive: InteractiveMode;
  };
  /** Child tools (ffmpeg, uv/Python): how long one command may run before it is diagnosed and killed, in minutes (0 = never). */
  media: { toolTimeoutMin: number };
  /** The length budget's default window around the target length (item 22): how far under and over the target still fits, in percent. */
  length: { toleranceUnderPct: number; toleranceOverPct: number };
  /** Discovery budgets (S2). */
  budgets: { discoveryScreens: number; discoveryActions: number; discoveryMinutes: number };
  /**
   * Discovery behaviour: how often a quiet session says it is alive (seconds; 0 = never), how long one browser call may take before the browser is judged frozen and
   * restarted (seconds; 0 = no deadline), whether to keep a deep browser log, the page memory cap (MB; 0 = Chromium's own), and the longest a page may take to settle
   * after an action (milliseconds).
   */
  discovery: {
    lanes: number;
    heartbeatSec: number;
    callTimeoutSec: number;
    browserLog: boolean;
    browserMemoryMb: number;
    settleMaxMs: number;
  };
  /** Detailed onboarding pass settings (Item 38): hard recon wall-time cap and optional public web search. */
  onboarding: { reconMaxMin: number; webSearch: boolean };
  /** Autopilot ("One Clean Run") default caps for user-granted leases (Item 38). */
  autopilot: {
    defaultWallMin: number;
    maxAutoHeals: number;
    maxQaFixPasses: number;
    maxTtsChars: number;
  };
  /** Live Presenter manual recording defaults (Item 36b). */
  presenter: {
    recording: {
      backend: PresenterCaptureBackend;
      normalizeAudio: boolean;
      showCursor: boolean;
      captureAppAudio: boolean;
    };
  };
  /** Where the resolved config came from, for `/demo status` and doctor. */
  sources: string[];
}

/** The roles the config can move to a separate model call, and why the others can't. */
export const SEPARABLE_ROLES = ["annotationDesigner", "researcher"] as const;
const NOT_SEPARABLE: Record<string, string> = {
  director: "the Director is the session model itself (pick it in pi)",
  storyboardWriter: "writing the storyboard needs the discovery context — the Director plays it",
  operator: 'its model is "improvise.models"',
  voiceWriter: "not separable yet (the direction loop needs the Director's context)",
  cutter: "an engine role: deterministic, no model",
  brandDesigner: "the Director plays it (the brand skill needs a conversation with you)",
  qa: "an engine role: deterministic checks, no model (D69)",
  privacyOfficer:
    "its scan is an engine step; the designer's judgement is part of the Annotation designer",
};

/** "provider/id" or a list of them → a non-empty list. */
export function parseModelChain(v: unknown, field: string): string[] {
  const list =
    typeof v === "string"
      ? v
          .split(",")
          .map((m) => m.trim())
          .filter(Boolean)
      : v;
  if (
    !Array.isArray(list) ||
    !list.length ||
    list.some((m) => typeof m !== "string" || !/^[^/\s]+\/\S+$/.test(m))
  )
    throw new Error(
      `demo-recording config: "${field}" must be "provider/id" or a non-empty list of them`,
    );
  return list as string[];
}

function parseRoles(raw: unknown): DemoRecConfig["roles"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error('demo-recording config: "roles" must be an object');
  const out: DemoRecConfig["roles"] = {};
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    if (name.startsWith("_")) continue;
    if (!(SEPARABLE_ROLES as readonly string[]).includes(name))
      throw new Error(
        `demo-recording config: "roles.${name}" ${NOT_SEPARABLE[name] ? `can't run separately: ${NOT_SEPARABLE[name]}` : `is not a role (separable: ${SEPARABLE_ROLES.join(", ")})`}`,
      );
    const m = (v as Record<string, unknown> | undefined)?.model;
    if (m !== undefined) {
      const chain = parseModelChain(m, `roles.${name}.model`);
      if (name === "annotationDesigner") out.annotationDesigner = { model: chain };
      else if (name === "researcher") out.researcher = { model: chain };
    }
  }
  return out;
}

export interface ResolveInput {
  env?: NodeJS.ProcessEnv;
  home?: string;
  readFile?: (file: string) => string | undefined;
  /** Per-project overrides (`projects/<p>/config.json`), applied after the global file. */
  projectConfigFile?: string;
}

const TTS_ENGINES: readonly TtsEngine[] = ["elevenlabs", "openai", "kokoro", "say"];

export function defaultConfig(home: string): DemoRecConfig {
  return {
    root: path.join(home, "DemoRecordings"),
    viewport: { width: 1600, height: 900, dpr: 2 },
    fps: 30,
    capture: { quality: 92 },
    output: { width: 1920, height: 1080 },
    panelPort: 3777,
    ttsChain: ["elevenlabs", "openai", "kokoro"],
    voiceName: "",
    roles: {},
    improvise: {
      models: ["anthropic/claude-haiku-4-5", "openai/gpt-5.4-mini"],
      hesitateMs: 3000,
      timeoutMs: 6000,
    },
    recording: {
      maxRetriesPerScene: 2,
      typoRate: 0,
      keepFrames: false,
      stepDeadlineMinSec: 60,
      maxStalls: 3,
      maxInFlightFixes: 3,
      workers: 1,
      settleMaxMs: 2500,
      browserMemoryMb: 4096,
    },
    tts: {
      elevenlabs: { model: "eleven_v4", fallbackModel: "eleven_multilingual_v2" },
      openai: {
        model: "gpt-4o-mini-tts",
        voice: "ash",
        instructions:
          "Expert product guide: calm, confident, conversational; crisp on numbers; no hype.",
      },
      kokoro: { voice: "am_michael" },
      say: {},
      // ElevenLabs Creator ≈ $22 / 100k credits; OpenAI gpt-4o-mini-tts ≈ $0.015/min ≈ tts-1's $15 / 1M chars.
      pricePer1kChars: { elevenlabs: 0.22, openai: 0.015, kokoro: 0, say: 0 },
      currency: "$",
    },
    align: { model: "base.en" },
    brand: "neutral",
    annotations: { autoSuggest: true, zoomsPerMinute: 1.5, zoomsPerScene: 1 },
    render: {
      keepDrafts: 3,
      brands: [],
      subtitles: false,
      logoBug: true,
      annotationTypes: "all",
      interactive: "none",
    },
    length: { toleranceUnderPct: 15, toleranceOverPct: 10 },
    budgets: { discoveryScreens: 40, discoveryActions: 150, discoveryMinutes: 20 },
    media: { toolTimeoutMin: 30 },
    discovery: {
      lanes: 1,
      heartbeatSec: 30,
      callTimeoutSec: 25,
      browserLog: false,
      browserMemoryMb: 2048,
      settleMaxMs: 2500,
    },
    onboarding: { reconMaxMin: 5, webSearch: true },
    autopilot: {
      defaultWallMin: 30,
      maxAutoHeals: 3,
      maxQaFixPasses: 2,
      maxTtsChars: 25_000,
    },
    presenter: {
      recording: {
        backend: "auto",
        normalizeAudio: true,
        showCursor: true,
        captureAppAudio: false,
      },
    },
    sources: ["defaults"],
  };
}

export function configFilePath(env: NodeJS.ProcessEnv, home: string): string {
  return env.DEMO_REC_CONFIG || path.join(home, ".config", "demo-recording", "config.json");
}

function readFileIfExists(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

function positiveInt(value: unknown, field: string): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) {
    throw new Error(
      `demo-recording config: "${field}" must be a positive integer, got ${JSON.stringify(value)}`,
    );
  }
  return n;
}

function parseChain(value: unknown, field: string): TtsEngine[] {
  const list = typeof value === "string" ? value.split(",").map((s) => s.trim()) : value;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`demo-recording config: "${field}" must be a non-empty list of TTS engines`);
  }
  for (const item of list) {
    if (!TTS_ENGINES.includes(item as TtsEngine)) {
      throw new Error(
        `demo-recording config: unknown TTS engine "${item}" in "${field}" (known: ${TTS_ENGINES.join(", ")})`,
      );
    }
  }
  return list as TtsEngine[];
}

/** Apply a parsed (untrusted) object onto a config, validating each known field. */
function applyFile(cfg: DemoRecConfig, raw: Record<string, unknown>, home: string): void {
  if (raw.root !== undefined) {
    if (typeof raw.root !== "string" || !raw.root)
      throw new Error('demo-recording config: "root" must be a string');
    cfg.root = path.resolve(expandHome(raw.root, home));
  }
  const vp = raw.viewport as Record<string, unknown> | undefined;
  if (vp !== undefined) {
    if (vp.width !== undefined) cfg.viewport.width = positiveInt(vp.width, "viewport.width");
    if (vp.height !== undefined) cfg.viewport.height = positiveInt(vp.height, "viewport.height");
    if (vp.dpr !== undefined) cfg.viewport.dpr = positiveInt(vp.dpr, "viewport.dpr");
  }
  const out = raw.output as Record<string, unknown> | undefined;
  if (out !== undefined) {
    if (out.width !== undefined) cfg.output.width = positiveInt(out.width, "output.width");
    if (out.height !== undefined) cfg.output.height = positiveInt(out.height, "output.height");
  }
  if (raw.fps !== undefined) cfg.fps = positiveInt(raw.fps, "fps");
  const cap = raw.capture as Record<string, unknown> | undefined;
  if (cap !== undefined) {
    if (cap.quality !== undefined) {
      const q = positiveInt(cap.quality, "capture.quality");
      if (q > 100) throw new Error('demo-recording config: "capture.quality" must be 1..100');
      cfg.capture.quality = q;
    }
    if (cap.maxWidth !== undefined)
      cfg.capture.maxWidth = positiveInt(cap.maxWidth, "capture.maxWidth");
    if (cap.maxHeight !== undefined)
      cfg.capture.maxHeight = positiveInt(cap.maxHeight, "capture.maxHeight");
  }
  if (raw.panelPort !== undefined) cfg.panelPort = positiveInt(raw.panelPort, "panelPort");
  if (raw.ttsChain !== undefined) cfg.ttsChain = parseChain(raw.ttsChain, "ttsChain");
  if (raw.voiceName !== undefined) {
    if (typeof raw.voiceName !== "string")
      throw new Error('demo-recording config: "voiceName" must be a string');
    cfg.voiceName = raw.voiceName;
  }
  if (raw.roles !== undefined) {
    const parsed = parseRoles(raw.roles);
    cfg.roles = { ...cfg.roles, ...parsed };
  }
  const imp = raw.improvise as Record<string, unknown> | undefined;
  if (imp !== undefined) {
    if (imp.models !== undefined) {
      if (
        !Array.isArray(imp.models) ||
        !imp.models.length ||
        imp.models.some((m) => typeof m !== "string" || !/^[^/]+\/.+$/.test(m))
      ) {
        throw new Error(
          'demo-recording config: "improvise.models" must be a non-empty list of "provider/id"',
        );
      }
      cfg.improvise.models = imp.models as string[];
    }
    if (imp.hesitateMs !== undefined)
      cfg.improvise.hesitateMs = positiveInt(imp.hesitateMs, "improvise.hesitateMs");
    if (imp.timeoutMs !== undefined)
      cfg.improvise.timeoutMs = positiveInt(imp.timeoutMs, "improvise.timeoutMs");
  }
  const rec = raw.recording as Record<string, unknown> | undefined;
  if (rec !== undefined) {
    if (rec.maxRetriesPerScene !== undefined) {
      const n = rec.maxRetriesPerScene;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 5)
        throw new Error('demo-recording config: "recording.maxRetriesPerScene" must be 0..5');
      cfg.recording.maxRetriesPerScene = n;
    }
    if (rec.typoRate !== undefined) {
      const r = rec.typoRate;
      if (typeof r !== "number" || r < 0 || r > 0.1)
        throw new Error('demo-recording config: "recording.typoRate" must be 0..0.1');
      cfg.recording.typoRate = r;
    }
    if (rec.keepFrames !== undefined) cfg.recording.keepFrames = rec.keepFrames === true;
    for (const [key, min, max, unit] of [
      ["stepDeadlineMinSec", 0, 3600, "seconds (0 = no deadline)"],
      ["maxStalls", 0, 10, ""],
      ["maxInFlightFixes", 0, 10, ""],
      ["workers", 1, 4, "parallel recording workers (1 = serial)"],
      ["settleMaxMs", 0, 15_000, "ms (0 = off)"],
      ["browserMemoryMb", 0, 65536, "megabytes (0 = Chromium's own limit)"],
    ] as const) {
      const v = rec[key];
      if (v === undefined) continue;
      if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)
        throw new Error(
          `demo-recording config: "recording.${key}" must be a whole number${unit ? ` of ${unit}` : ""} from ${min} to ${max}`,
        );
      cfg.recording[key] = v;
    }
  }
  const tts = raw.tts as Record<string, Record<string, unknown> | undefined> | undefined;
  if (tts !== undefined) {
    const str = (v: unknown, field: string) => {
      if (typeof v !== "string" || !v.trim())
        throw new Error(`demo-recording config: "${field}" must be a non-empty string`);
      return v.trim();
    };
    const unit = (v: unknown, field: string) => {
      if (typeof v !== "number" || v < 0 || v > 1)
        throw new Error(`demo-recording config: "${field}" must be 0..1`);
      return v;
    };
    const el = tts.elevenlabs;
    if (el?.model !== undefined) cfg.tts.elevenlabs.model = str(el.model, "tts.elevenlabs.model");
    if (el?.fallbackModel !== undefined)
      cfg.tts.elevenlabs.fallbackModel = str(el.fallbackModel, "tts.elevenlabs.fallbackModel");
    if (el?.stability !== undefined)
      cfg.tts.elevenlabs.stability = unit(el.stability, "tts.elevenlabs.stability");
    if (el?.similarity !== undefined)
      cfg.tts.elevenlabs.similarity = unit(el.similarity, "tts.elevenlabs.similarity");
    const oa = tts.openai;
    if (oa?.model !== undefined) cfg.tts.openai.model = str(oa.model, "tts.openai.model");
    if (oa?.voice !== undefined) cfg.tts.openai.voice = str(oa.voice, "tts.openai.voice");
    if (oa?.instructions !== undefined)
      cfg.tts.openai.instructions = str(oa.instructions, "tts.openai.instructions");
    if (tts.kokoro?.voice !== undefined)
      cfg.tts.kokoro.voice = str(tts.kokoro.voice, "tts.kokoro.voice");
    if (tts.say?.voice !== undefined) cfg.tts.say.voice = str(tts.say.voice, "tts.say.voice");
    const pr = tts.pricePer1kChars as Record<string, unknown> | undefined;
    if (pr !== undefined)
      for (const k of ["elevenlabs", "openai", "kokoro", "say"] as const) {
        if (pr[k] === undefined) continue;
        if (typeof pr[k] !== "number" || (pr[k] as number) < 0 || (pr[k] as number) > 100)
          throw new Error(
            `demo-recording config: "tts.pricePer1kChars.${k}" must be a number 0..100 (money per 1,000 characters/credits)`,
          );
        cfg.tts.pricePer1kChars[k] = pr[k] as number;
      }
    const cur = (raw.tts as Record<string, unknown>).currency;
    if (cur !== undefined) {
      if (typeof cur !== "string" || !cur.trim() || cur.length > 4)
        throw new Error(
          'demo-recording config: "tts.currency" must be a short symbol like "$" or "€"',
        );
      cfg.tts.currency = cur.trim();
    }
  }
  const al = raw.align as Record<string, unknown> | undefined;
  if (al?.model !== undefined) {
    if (
      typeof al.model !== "string" ||
      !/^(tiny|base|small|medium)(\.en)?$|^large-v3(-turbo)?$/.test(al.model)
    ) {
      throw new Error(
        'demo-recording config: "align.model" must be a faster-whisper model like base.en or small.en',
      );
    }
    cfg.align.model = al.model;
  }
  if (raw.brand !== undefined) {
    if (typeof raw.brand !== "string" || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(raw.brand)) {
      throw new Error(
        'demo-recording config: "brand" must be a brand name like "neutral" (lowercase, digits, dashes)',
      );
    }
    cfg.brand = raw.brand;
  }
  const an = raw.annotations as Record<string, unknown> | undefined;
  if (an !== undefined) {
    if (an.autoSuggest !== undefined) {
      if (typeof an.autoSuggest !== "boolean")
        throw new Error('demo-recording config: "annotations.autoSuggest" must be true or false');
      cfg.annotations.autoSuggest = an.autoSuggest;
    }
    for (const [key, max, whole] of [
      ["zoomsPerMinute", 20, false],
      ["zoomsPerScene", 5, true],
    ] as const) {
      const v = an[key];
      if (v === undefined) continue;
      if (
        typeof v !== "number" ||
        !Number.isFinite(v) ||
        v < 0 ||
        v > max ||
        (whole && !Number.isInteger(v))
      )
        throw new Error(
          `demo-recording config: "annotations.${key}" must be ${whole ? "a whole number" : "a number"} from 0 to ${max} (0 = no zooms)`,
        );
      cfg.annotations[key] = v;
    }
  }
  const rd = raw.render as Record<string, unknown> | undefined;
  if (rd !== undefined && rd.keepDrafts !== undefined) {
    if (
      !Number.isInteger(rd.keepDrafts) ||
      (rd.keepDrafts as number) < 0 ||
      (rd.keepDrafts as number) > 100
    )
      throw new Error('demo-recording config: "render.keepDrafts" must be a whole number 0..100');
    cfg.render.keepDrafts = rd.keepDrafts as number;
  }
  if (rd !== undefined) {
    if (rd.brands !== undefined) {
      if (
        !Array.isArray(rd.brands) ||
        rd.brands.length > 12 ||
        rd.brands.some((b) => typeof b !== "string" || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(b))
      )
        throw new Error(
          'demo-recording config: "render.brands" must be a list of brand names like ["neutral", "acme"] (lowercase, digits, dashes; at most 12; [] = just "brand")',
        );
      cfg.render.brands = [...new Set(rd.brands as string[])];
    }
    for (const key of ["subtitles", "logoBug"] as const) {
      const v = rd[key];
      if (v === undefined) continue;
      if (typeof v !== "boolean")
        throw new Error(`demo-recording config: "render.${key}" must be true or false`);
      cfg.render[key] = v;
    }
    if (rd.annotationTypes !== undefined) {
      const t = rd.annotationTypes;
      if (
        t !== "all" &&
        (!Array.isArray(t) || t.some((x) => !(ANNOTATION_TYPES as readonly string[]).includes(x)))
      )
        throw new Error(
          `demo-recording config: "render.annotationTypes" must be "all" or a list of ${ANNOTATION_TYPES.join(", ")}`,
        );
      cfg.render.annotationTypes = t === "all" ? "all" : [...new Set(t as string[])].sort();
    }
    if (rd.interactive !== undefined) {
      const m = rd.interactive;
      if (typeof m !== "string" || !(INTERACTIVE_MODES as readonly string[]).includes(m)) {
        throw new Error(
          `demo-recording config: "render.interactive" must be one of ${INTERACTIVE_MODES.join(" | ")}`,
        );
      }
      cfg.render.interactive = m as InteractiveMode;
    }
  }
  const ln = raw.length as Record<string, unknown> | undefined;
  if (ln !== undefined) {
    for (const key of ["toleranceUnderPct", "toleranceOverPct"] as const) {
      const v = ln[key];
      if (v === undefined) continue;
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 50)
        throw new Error(
          `demo-recording config: "length.${key}" must be a number of percent from 0 to 50`,
        );
      cfg.length[key] = v;
    }
  }
  const b = raw.budgets as Record<string, unknown> | undefined;
  if (b !== undefined) {
    if (b.discoveryScreens !== undefined)
      cfg.budgets.discoveryScreens = positiveInt(b.discoveryScreens, "budgets.discoveryScreens");
    if (b.discoveryActions !== undefined)
      cfg.budgets.discoveryActions = positiveInt(b.discoveryActions, "budgets.discoveryActions");
    if (b.discoveryMinutes !== undefined)
      cfg.budgets.discoveryMinutes = positiveInt(b.discoveryMinutes, "budgets.discoveryMinutes");
  }
  const md = raw.media as Record<string, unknown> | undefined;
  if (md !== undefined && md.toolTimeoutMin !== undefined) {
    const v = md.toolTimeoutMin;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 600)
      throw new Error(
        'demo-recording config: "media.toolTimeoutMin" must be a whole number of minutes from 0 to 600 (0 = never)',
      );
    cfg.media.toolTimeoutMin = v;
  }
  const dc = raw.discovery as Record<string, unknown> | undefined;
  if (dc !== undefined) {
    const whole = (
      key: "lanes" | "heartbeatSec" | "callTimeoutSec" | "browserMemoryMb" | "settleMaxMs",
      min: number,
      max: number,
      unit: string,
    ) => {
      const v = dc[key];
      if (v === undefined) return;
      if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)
        throw new Error(
          `demo-recording config: "discovery.${key}" must be a whole number of ${unit} from ${min} to ${max}`,
        );
      cfg.discovery[key] = v;
    };
    whole("lanes", 1, 6, "parallel discovery lanes (1 = serial)");
    whole("heartbeatSec", 0, 300, "seconds (0 = no heartbeat)");
    whole("callTimeoutSec", 0, 600, "seconds (0 = no deadline)");
    whole("browserMemoryMb", 0, 65536, "megabytes (0 = Chromium's own limit)");
    whole("settleMaxMs", 500, 15000, "milliseconds");
    if (dc.browserLog !== undefined) {
      if (typeof dc.browserLog !== "boolean")
        throw new Error('demo-recording config: "discovery.browserLog" must be true or false');
      cfg.discovery.browserLog = dc.browserLog;
    }
  }
  const ob = raw.onboarding as Record<string, unknown> | undefined;
  if (ob !== undefined) {
    if (ob.reconMaxMin !== undefined) {
      const v = ob.reconMaxMin;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 15)
        throw new Error(
          'demo-recording config: "onboarding.reconMaxMin" must be a whole number of minutes from 1 to 15',
        );
      cfg.onboarding.reconMaxMin = v;
    }
    if (ob.webSearch !== undefined) {
      if (typeof ob.webSearch !== "boolean")
        throw new Error('demo-recording config: "onboarding.webSearch" must be true or false');
      cfg.onboarding.webSearch = ob.webSearch;
    }
  }
  const ap = raw.autopilot as Record<string, unknown> | undefined;
  if (ap !== undefined) {
    for (const [key, min, max, unit] of [
      ["defaultWallMin", 5, 120, "minutes"],
      ["maxAutoHeals", 0, 5, ""],
      ["maxQaFixPasses", 0, 5, ""],
      ["maxTtsChars", 0, 200_000, "characters"],
    ] as const) {
      const v = ap[key];
      if (v === undefined) continue;
      if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)
        throw new Error(
          `demo-recording config: "autopilot.${key}" must be a whole number${unit ? ` of ${unit}` : ""} from ${min} to ${max}`,
        );
      cfg.autopilot[key] = v;
    }
  }
  const pr = raw.presenter as Record<string, unknown> | undefined;
  if (pr !== undefined) {
    if (!pr || typeof pr !== "object" || Array.isArray(pr)) {
      throw new Error('demo-recording config: "presenter" must be an object');
    }
    const prRec = pr.recording as Record<string, unknown> | undefined;
    if (prRec !== undefined) {
      if (!prRec || typeof prRec !== "object" || Array.isArray(prRec)) {
        throw new Error('demo-recording config: "presenter.recording" must be an object');
      }
      if (prRec.backend !== undefined) {
        const b = prRec.backend;
        if (
          typeof b !== "string" ||
          !(PRESENTER_CAPTURE_BACKENDS as readonly string[]).includes(b)
        ) {
          throw new Error(
            `demo-recording config: "presenter.recording.backend" must be one of ${PRESENTER_CAPTURE_BACKENDS.join(" | ")}`,
          );
        }
        cfg.presenter.recording.backend = b as PresenterCaptureBackend;
      }
      for (const key of ["normalizeAudio", "showCursor", "captureAppAudio"] as const) {
        const v = prRec[key];
        if (v === undefined) continue;
        if (typeof v !== "boolean") {
          throw new Error(
            `demo-recording config: "presenter.recording.${key}" must be true or false`,
          );
        }
        cfg.presenter.recording[key] = v;
      }
    }
  }
}

/** Parse a config file's text into an object (hard error on malformed JSON). */
export function parseConfigText(text: string, file: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`demo-recording config: ${file} is not valid JSON (${(err as Error).message})`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`demo-recording config: ${file} must contain a JSON object`);
  }
  return raw as Record<string, unknown>;
}

export function resolveConfig(input: ResolveInput = {}): DemoRecConfig {
  const env = input.env ?? process.env;
  const home = input.home ?? os.homedir();
  const readFile = input.readFile ?? readFileIfExists;
  const cfg = defaultConfig(home);

  for (const file of [configFilePath(env, home), input.projectConfigFile].filter(
    (f): f is string => !!f,
  )) {
    const text = readFile(file);
    if (text === undefined) continue;
    applyFile(cfg, parseConfigText(text, file), home);
    cfg.sources.push(file);
  }

  const envSources: string[] = [];
  if (env.DEMO_REC_ROOT) {
    cfg.root = path.resolve(expandHome(env.DEMO_REC_ROOT, home));
    envSources.push("DEMO_REC_ROOT");
  }
  if (env.DEMO_REC_PANEL_PORT) {
    cfg.panelPort = positiveInt(env.DEMO_REC_PANEL_PORT, "DEMO_REC_PANEL_PORT");
    envSources.push("DEMO_REC_PANEL_PORT");
  }
  if (env.DEMO_REC_TTS_CHAIN) {
    cfg.ttsChain = parseChain(env.DEMO_REC_TTS_CHAIN, "DEMO_REC_TTS_CHAIN");
    envSources.push("DEMO_REC_TTS_CHAIN");
  }
  if (env.DEMO_REC_IMPROVISE_MODELS) {
    cfg.improvise.models = env.DEMO_REC_IMPROVISE_MODELS.split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    envSources.push("DEMO_REC_IMPROVISE_MODELS");
  }
  if (env.DEMO_REC_ANNOTATION_MODEL?.trim()) {
    cfg.roles = {
      ...cfg.roles,
      annotationDesigner: {
        model: parseModelChain(env.DEMO_REC_ANNOTATION_MODEL, "DEMO_REC_ANNOTATION_MODEL"),
      },
    };
    envSources.push("DEMO_REC_ANNOTATION_MODEL");
  }
  if (env.DEMO_REC_RESEARCHER_MODEL?.trim()) {
    cfg.roles = {
      ...cfg.roles,
      researcher: {
        model: parseModelChain(env.DEMO_REC_RESEARCHER_MODEL, "DEMO_REC_RESEARCHER_MODEL"),
      },
    };
    envSources.push("DEMO_REC_RESEARCHER_MODEL");
  }
  if (env.DEMO_REC_BRAND) {
    cfg.brand = env.DEMO_REC_BRAND.trim();
    envSources.push("DEMO_REC_BRAND");
  }
  if (env.DEMO_REC_VOICE) {
    cfg.voiceName = env.DEMO_REC_VOICE;
    envSources.push("DEMO_REC_VOICE");
  }
  if (envSources.length) cfg.sources.push(`env(${envSources.join(",")})`);
  return cfg;
}
