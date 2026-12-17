/**
 * Optional LLM Cue Card Polish (Item 36, R4-7).
 *
 * Refines deterministic storyboard outlines into punchy, spoken teleprompter beats
 * (2–4 short bullets per cue) and persists immutable versioned cue sheets under
 * `<project>/presenter/cues/v<N>.json` using exclusive file creation (`wx`) with
 * bounded collision retry so concurrent writers NEVER overwrite an existing version.
 */

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_IMPROVISE_MODELS,
  type ModelAccess,
  parseModelSpec,
} from "../recorder/improvise.ts";
import { latestVersion } from "../workdir/versioning.ts";
import type { PresenterDeck } from "./model.ts";
import { resolveCanonicalPresenterDir } from "./paths.ts";

export interface PolishedCueSheet {
  schema: 1;
  version: number;
  storyboardVersion: number;
  model: string;
  createdAt: string;
  /** Polished talk-track bullets keyed by `PresenterCue.id` (`<sceneId>#c<n>`). */
  cues: Record<string, string[]>;
}

const MAX_BEATS_PER_CUE = 5;
const MAX_BEAT_CHARS = 160;
const MAX_ALLOC_RETRIES = 50;

function cuesDir(projectDir: string, create: boolean): string | undefined {
  return resolveCanonicalPresenterDir(projectDir, ["presenter", "cues"], { create });
}

export function listPolishedCueVersions(
  projectDir: string,
  storyboardVersion?: number,
): PolishedCueSheet[] {
  const dir = cuesDir(projectDir, false);
  if (!dir) return [];
  const out: PolishedCueSheet[] = [];
  for (const name of fs.readdirSync(dir)) {
    const m = /^v(\d+)\.json$/.exec(name);
    if (!m) continue;
    const sheet = readPolishedCues(projectDir, Number(m[1]));
    if (!sheet) continue;
    if (storyboardVersion !== undefined && sheet.storyboardVersion !== storyboardVersion) continue;
    out.push(sheet);
  }
  return out.sort((a, b) => a.version - b.version);
}

export function readPolishedCues(
  projectDir: string,
  version: number,
): PolishedCueSheet | undefined {
  if (!Number.isInteger(version) || version < 1) return undefined;
  const dir = cuesDir(projectDir, false);
  if (!dir) return undefined;
  const file = path.join(dir, `v${version}.json`);
  if (!fs.existsSync(file)) return undefined;
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
    const real = fs.realpathSync(file);
    if (!real.startsWith(dir + path.sep)) return undefined;
    const raw = JSON.parse(fs.readFileSync(real, "utf8")) as Partial<PolishedCueSheet>;
    if (
      raw.schema !== 1 ||
      typeof raw.version !== "number" ||
      raw.version !== version ||
      typeof raw.storyboardVersion !== "number" ||
      typeof raw.model !== "string" ||
      !raw.cues ||
      typeof raw.cues !== "object"
    ) {
      return undefined;
    }
    const clean: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(raw.cues)) {
      if (!Array.isArray(v)) continue;
      const lines = v
        .filter((x): x is string => typeof x === "string")
        .map((x) => x.replace(/\s+/g, " ").trim().slice(0, MAX_BEAT_CHARS))
        .filter(Boolean)
        .slice(0, MAX_BEATS_PER_CUE);
      if (lines.length) clean[k] = lines;
    }
    return {
      schema: 1,
      version: raw.version,
      storyboardVersion: raw.storyboardVersion,
      model: raw.model,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
      cues: clean,
    };
  } catch {
    return undefined;
  }
}

export function latestPolishedCuesForStoryboard(
  projectDir: string,
  storyboardVersion: number,
): PolishedCueSheet | undefined {
  const list = listPolishedCueVersions(projectDir, storyboardVersion);
  return list[list.length - 1];
}

/**
 * Atomically allocate & write the next immutable cue sheet `v<N>.json` via exclusive create (`wx`).
 * Guarantees `sheet.version === N` and concurrent writers never clobber each other!
 */
export function writePolishedCues(
  projectDir: string,
  input: Omit<PolishedCueSheet, "schema" | "version" | "createdAt">,
): PolishedCueSheet {
  const dir = cuesDir(projectDir, true);
  if (!dir) throw new Error("could not initialize canonical presenter/cues directory");
  let version = (latestVersion(dir, "v", ".json") ?? 0) + 1;
  for (let attempt = 0; attempt < MAX_ALLOC_RETRIES; attempt++) {
    const target = path.join(dir, `v${version}.json`);
    const sheet: PolishedCueSheet = {
      schema: 1,
      version,
      storyboardVersion: input.storyboardVersion,
      model: input.model,
      createdAt: new Date().toISOString(),
      cues: input.cues,
    };
    let fd: number | undefined;
    try {
      fd = fs.openSync(target, "wx");
      fs.writeFileSync(fd, `${JSON.stringify(sheet, null, 2)}\n`, "utf8");
      fs.closeSync(fd);
      fd = undefined;
      return sheet;
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
        fs.rmSync(target, { force: true });
      }
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        version = Math.max(version + 1, (latestVersion(dir, "v", ".json") ?? version) + 1);
        continue;
      }
      throw err;
    }
  }
  throw new Error("could not allocate an immutable cue sheet version after concurrent retries");
}

const SYSTEM_PROMPT = [
  "You are a live-demo presentation coach writing teleprompter cue cards for an expert presenter.",
  "Convert each cue's verbose outline into 2 to 4 crisp, natural spoken bullets (max 12 words each).",
  "Bullets must remind the speaker WHAT matters (claim, proof, so-what) so they speak in their own voice — never full prose paragraphs, never stage directions like 'Click button X'.",
  'Return ONLY strict JSON matching: {"cues": {"<cueId>": ["bullet 1", "bullet 2"]}} with no markdown fences or commentary.',
].join(" ");

function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("model did not return a JSON object");
  }
  return JSON.parse(unfenced.slice(start, end + 1)) as Record<string, unknown>;
}

function sanitizeErr(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\s+/g, " ").trim().slice(0, 120) || "unknown error";
}

/** Run an explicit LLM cue-polish pass over `deck` and store a new immutable versioned cue sheet. */
export async function polishPresenterDeck(
  projectDir: string,
  deck: PresenterDeck,
  access: ModelAccess,
  specs: string[] = DEFAULT_IMPROVISE_MODELS,
  signal?: AbortSignal,
): Promise<PolishedCueSheet> {
  // Validate canonical presenter root BEFORE spending any model tokens!
  resolveCanonicalPresenterDir(projectDir, ["presenter", "cues"], { create: true });

  const validCueIds = new Set<string>();
  const payload = {
    title: deck.title,
    summary: deck.summary,
    scenes: deck.scenes.map((sc) => ({
      id: sc.id,
      title: sc.title,
      why: sc.why,
      contrast: sc.contrast,
      takeaway: sc.takeaway,
      soWhat: sc.soWhat,
      voExcerpt: sc.voText ? sc.voText.slice(0, 600) : undefined,
      cues: sc.cues.map((c) => {
        validCueIds.add(c.id);
        return {
          id: c.id,
          title: c.title,
          mark: c.mark,
          rawBeats: c.rawBeats,
          emphasis: c.emphasis,
        };
      }),
    })),
  };

  if (!validCueIds.size) {
    throw new Error("deck has no cues to polish");
  }

  let winner: { model: string; cues: Record<string, string[]> } | undefined;
  const errors: string[] = [];

  for (const spec of specs) {
    if (signal?.aborted) throw new Error("cue polish cancelled");
    try {
      const { provider, id } = parseModelSpec(spec);
      const model = access.find(provider, id);
      if (!model) {
        errors.push(`${spec}: unavailable`);
        continue;
      }
      const resp = await access.complete(
        model,
        {
          systemPrompt: SYSTEM_PROMPT,
          messages: [
            {
              role: "user",
              content: JSON.stringify(payload),
              timestamp: Date.now(),
            },
          ],
        },
        { maxTokens: 2400, signal },
      );
      if (signal?.aborted || resp.stopReason === "aborted") {
        throw new Error("cue polish cancelled");
      }
      if (resp.stopReason === "error") {
        errors.push(`${spec}: ${sanitizeErr(resp.errorMessage ?? "model error")}`);
        continue;
      }
      const text = resp.content
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
      const parsed = extractJsonObject(text);
      const rawCues = parsed.cues;
      if (!rawCues || typeof rawCues !== "object" || Array.isArray(rawCues)) {
        errors.push(`${spec}: missing cues map`);
        continue;
      }
      const cues: Record<string, string[]> = {};
      for (const [cid, list] of Object.entries(rawCues as Record<string, unknown>)) {
        if (!validCueIds.has(cid) || !Array.isArray(list)) continue;
        const clean = list
          .filter((x): x is string => typeof x === "string")
          .map((x) =>
            x
              .replace(/^\s*[-*•]\s+/, "")
              .replace(/\s+/g, " ")
              .trim(),
          )
          .filter(Boolean)
          .map((x) => x.slice(0, MAX_BEAT_CHARS))
          .slice(0, MAX_BEATS_PER_CUE);
        if (clean.length) cues[cid] = clean;
      }
      if (!Object.keys(cues).length) {
        errors.push(`${spec}: zero valid cues`);
        continue;
      }
      winner = { model: spec, cues };
      break;
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.message === "cue polish cancelled")) {
        throw new Error("cue polish cancelled");
      }
      errors.push(`${spec}: ${sanitizeErr(err)}`);
    }
  }

  if (!winner) {
    throw new Error(`could not polish cue cards (${errors.join("; ") || "no models configured"})`);
  }
  if (signal?.aborted) {
    throw new Error("cue polish cancelled");
  }
  // Persistence runs strictly OUTSIDE the model loop — a filesystem error NEVER triggers another paid model call!
  return writePolishedCues(projectDir, {
    storyboardVersion: deck.storyboardVersion,
    model: winner.model,
    cues: winner.cues,
  });
}
