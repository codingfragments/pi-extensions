/**
 * Optional LLM Cue Card Polish (Item 36, R4-7).
 *
 * Refines deterministic storyboard outlines into punchy, spoken teleprompter beats
 * (3–5 short bullets per cue) and persists immutable versioned cue sheets under
 * `<project>/presenter/cues/v<N>.json` so the user can switch back to raw beats
 * or compare versions anytime.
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

export interface PolishedCueSheet {
  schema: 1;
  version: number;
  storyboardVersion: number;
  model: string;
  createdAt: string;
  /** Polished talk-track bullets keyed by `PresenterCue.id` (`<sceneId>#c<n>`). */
  cues: Record<string, string[]>;
}

const CUES_DIR = (projectDir: string) => path.join(projectDir, "presenter", "cues");
const MAX_BEATS_PER_CUE = 5;
const MAX_BEAT_CHARS = 160;

export function listPolishedCueVersions(
  projectDir: string,
  storyboardVersion?: number,
): PolishedCueSheet[] {
  const dir = CUES_DIR(projectDir);
  if (!fs.existsSync(dir)) return [];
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
  const file = path.join(CUES_DIR(projectDir), `v${version}.json`);
  if (!fs.existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<PolishedCueSheet>;
    if (
      raw.schema !== 1 ||
      typeof raw.version !== "number" ||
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

export function writePolishedCues(
  projectDir: string,
  input: Omit<PolishedCueSheet, "schema" | "version" | "createdAt">,
): PolishedCueSheet {
  const dir = CUES_DIR(projectDir);
  fs.mkdirSync(dir, { recursive: true });
  const version = (latestVersion(dir, "v", ".json") ?? 0) + 1;
  const sheet: PolishedCueSheet = {
    schema: 1,
    version,
    storyboardVersion: input.storyboardVersion,
    model: input.model,
    createdAt: new Date().toISOString(),
    cues: input.cues,
  };
  const target = path.join(dir, `v${version}.json`);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(sheet, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, target);
  return sheet;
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

/** Run an explicit LLM cue-polish pass over `deck` and store a new versioned cue sheet. */
export async function polishPresenterDeck(
  projectDir: string,
  deck: PresenterDeck,
  access: ModelAccess,
  specs: string[] = DEFAULT_IMPROVISE_MODELS,
  signal?: AbortSignal,
): Promise<PolishedCueSheet> {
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

  const errors: string[] = [];
  for (const spec of specs) {
    if (signal?.aborted) throw new Error("cue polish cancelled");
    let provider: string;
    let id: string;
    try {
      ({ provider, id } = parseModelSpec(spec));
    } catch (err) {
      errors.push(`${spec}: ${(err as Error).message}`);
      continue;
    }
    const model = access.find(provider, id);
    if (!model) {
      errors.push(`${spec}: model not available`);
      continue;
    }
    try {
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
      if (resp.stopReason === "error") {
        errors.push(`${spec}: ${resp.errorMessage ?? "model error"}`);
        continue;
      }
      const text = resp.content
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
      const parsed = extractJsonObject(text);
      const rawCues = parsed.cues;
      if (!rawCues || typeof rawCues !== "object" || Array.isArray(rawCues)) {
        errors.push(`${spec}: response missing "cues" map`);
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
        errors.push(`${spec}: returned zero valid cue entries`);
        continue;
      }
      return writePolishedCues(projectDir, {
        storyboardVersion: deck.storyboardVersion,
        model: spec,
        cues,
      });
    } catch (err) {
      errors.push(`${spec}: ${(err as Error).message}`);
    }
  }
  throw new Error(`could not polish cue cards (${errors.join("; ") || "no models configured"})`);
}
