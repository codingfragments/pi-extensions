/**
 * Voice-over script (IMPLEMENTATION_PLAN §3.4, S4).
 *
 *   ---
 *   take: take-003
 *   ---
 *   ## _intro
 *   Churn looks fine on Acme Pulse — until you split it by region.
 *
 *   ## 02-search
 *   Natural-language search, so I'll just ask. [@type-start] Churn by region…
 *   [@results-visible] and EMEA jumps out at {{dom:results-visible|EMEA\s+([\d.]+%)}}.
 *
 *   ## _bridge:03-assistant      (full video only, spoken before that scene)
 *   ## _outro
 *
 * - `[@mark]`: the text after the anchor starts at that event (the editor syncs it).
 * - `{{dom:<mark>|<regex>}}`: a value from the page text captured at <mark>;
 *   capture group 1 (or the whole match) is frozen into the text before TTS.
 * Validation is against the take's analysis: scenes, marks (order), bindings,
 * and speech time vs. usable scene time.
 */

import fs from "node:fs";
import path from "node:path";
import type { TakeAnalysis } from "../analysis/take.ts";
import type { AgentConfidence } from "../storyboard/types.ts";
import { readingWarning, readsTheScreen } from "./lint.ts";

export type SectionKind = "scene" | "intro" | "outro" | "bridge";

export interface VoSegment {
  /** Mark the segment is anchored to; undefined = starts with the scene. */
  anchor?: string;
  /** Text as written (bindings unresolved). */
  text: string;
  /**
   * Timing hint (Q6, D-QA-5): `[@mark +300ms]` = the narration after the mark starts 300 ms AFTER its event (negative: before).
   * It is never spoken and never part of what is synthesised or cached, so changing it costs no audio.
   */
  hintMs?: number;
}

export interface VoSection {
  key: string;
  kind: SectionKind;
  /** Scene id (scene sections and bridges). */
  scene?: string;
  /** Section body as written. */
  body: string;
  segments: VoSegment[];
  /** The agent's own view (D77): a `<!-- confidence: 2 — why -->` line in the section. */
  confidence?: AgentConfidence;
}

export interface VoScript {
  take: string;
  /** Optional `"recorded"` marker for voice-overs transcribed from a live manual recording (Item 36b). */
  kind?: "recorded";
  sections: VoSection[];
}

export interface VoIssue {
  level: "error" | "warning";
  section: string;
  message: string;
}

/** How far narration may run past a scene's usable footage (item 23, D-R3-24-7): the edit holds frames to explain, within the length budget. */
export const MAX_SPEECH_RATIO = 2;

/** ~155 wpm (D18) → seconds of speech. */
export const WORDS_PER_SECOND = 155 / 60;

export const BANNED = [
  "seamless",
  "seamlessly",
  "powerful",
  "robust",
  "cutting-edge",
  "revolutionary",
  "game-changer",
  "game changer",
  "best-in-class",
  "world-class",
  "leverage",
  "synergy",
  "next-generation",
  "state-of-the-art",
  "unlock",
  "supercharge",
];

/** `<!-- confidence: 2 — the number may have changed -->` (score 1–5, optional reason after —, -, or :). */
const CONFIDENCE_RE = /<!--\s*confidence:\s*([1-5])\s*(?:[—–:-]\s*([\s\S]*?))?\s*-->/g;
/** `[@mark]` or `[@mark +300ms]` / `[@mark -0.3s]` (a sign is required on a hint; − is accepted). */
const ANCHOR_RE =
  /\[@([a-z0-9][a-z0-9-]*)(?:[ \t]+([+\-\u2212])(\d+(?:\.\d+)?)[ \t]*(ms|s))?[ \t]*\]/g;
/** Anything that looks like an anchor, to say so when it is not one (it would be spoken as words). */
const ANYTHING_ANCHOR_RE = /\[@[^\]\n]*\]/g;
/** The most a hint may move the narration (ms), and the size above which it is only a warning. */
export const HINT_MAX_MS = 3000;
export const HINT_BIG_MS = 1500;

/** The hint of one anchor match, in ms (undefined without one). */
function hintOf(m: RegExpMatchArray): number | undefined {
  if (!m[2]) return undefined;
  const n = Number(m[3]) * (m[4] === "s" ? 1000 : 1);
  return Math.round(m[2] === "+" ? n : -n);
}

/** `[@mark]` with its hint written back in the canonical form: `[@mark +300ms]`. */
export const anchorToken = (mark: string, hintMs?: number): string =>
  hintMs === undefined ? `[@${mark}]` : `[@${mark} ${hintMs < 0 ? "-" : "+"}${Math.abs(hintMs)}ms]`;

/** The timing hints of a script, by scene then mark. */
export function hintsOf(script: VoScript): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const s of script.sections)
    for (const seg of s.segments)
      if (s.scene && seg.anchor && seg.hintMs !== undefined && seg.hintMs !== 0) {
        const scene = out[s.scene] ?? {};
        scene[seg.anchor] = seg.hintMs;
        out[s.scene] = scene;
      }
  return out;
}
const BINDING_RE = /\{\{dom:([a-z0-9][a-z0-9-]*)\|(.+?)\}\}/g;

export function parseVo(text: string): VoScript {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) throw new Error("voice-over: missing front matter (---\\ntake: take-NNN\\n---)");
  const take = /^take:\s*(take-\d+)\s*$/m.exec(m[1] as string)?.[1];
  if (!take) throw new Error("voice-over: front matter needs `take: take-NNN`");
  const kindRaw = /^kind:\s*([a-z-]+)\s*$/m.exec(m[1] as string)?.[1];
  const kind = kindRaw === "recorded" ? ("recorded" as const) : undefined;
  // HTML comments are notes for the writer (e.g. from the template), never spoken —
  // except `<!-- confidence: N — why -->`, the agent's view of its section (D77).
  const rest = text
    .slice(m[0].length)
    .replace(
      CONFIDENCE_RE,
      (_w, n: string, why: string) =>
        `\uE000conf:${n}:${(why ?? "").trim().replace(/\s+/g, " ")}\uE000`,
    )
    .replace(/<!--[\s\S]*?-->/g, "");
  const sections: VoSection[] = [];
  const parts = rest.split(/^## +/m).slice(1);
  if (!parts.length)
    throw new Error("voice-over: no sections (use `## <scene-id>`, `## _intro`, `## _outro`)");
  for (const part of parts) {
    const nl = part.indexOf("\n");
    const heading = (nl < 0 ? part : part.slice(0, nl)).trim();
    let confidence: AgentConfidence | undefined;
    const body = (nl < 0 ? "" : part.slice(nl + 1))
      .replace(/\uE000conf:(\d):([^\uE000]*)\uE000/g, (_w, n: string, why: string) => {
        confidence = { score: Number(n), ...(why ? { why } : {}) };
        return "";
      })
      .trim();
    const key = heading.split(/\s+—\s+|\s+-\s+/)[0]?.trim() ?? "";
    let kind: SectionKind;
    let scene: string | undefined;
    if (key === "_intro") kind = "intro";
    else if (key === "_outro") kind = "outro";
    else if (key.startsWith("_bridge:")) {
      kind = "bridge";
      scene = key.slice(8);
    } else if (/^[a-z0-9][a-z0-9-]*$/.test(key)) {
      kind = "scene";
      scene = key;
    } else
      throw new Error(
        `voice-over: unknown section "## ${heading}" (scene id, _intro, _outro, or _bridge:<scene-id>)`,
      );
    if (sections.some((s) => s.key === key))
      throw new Error(`voice-over: duplicate section "${key}"`);
    sections.push({
      key,
      kind,
      ...(scene ? { scene } : {}),
      body,
      segments: splitSegments(body),
      ...(confidence ? { confidence } : {}),
    });
  }
  return { take, ...(kind ? { kind } : {}), sections };
}

export function splitSegments(body: string): VoSegment[] {
  const segs: VoSegment[] = [];
  let last = 0;
  let anchor: string | undefined;
  let hint: number | undefined;
  const push = (text: string) => {
    if (text || anchor)
      segs.push({
        ...(anchor ? { anchor } : {}),
        ...(anchor && hint !== undefined ? { hintMs: hint } : {}),
        text,
      });
  };
  for (const m of body.matchAll(ANCHOR_RE)) {
    push(clean(body.slice(last, m.index)));
    anchor = m[1];
    hint = hintOf(m);
    last = (m.index as number) + m[0].length;
  }
  push(clean(body.slice(last)));
  return segs.filter((s) => s.text || s.anchor);
}

function clean(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function wordCount(text: string): number {
  return text
    .replace(BINDING_RE, "x")
    .split(/\s+/)
    .filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

export function speechSeconds(text: string, wordsPerSecond = WORDS_PER_SECOND): number {
  return +(wordCount(text) / wordsPerSecond).toFixed(1);
}

/** Resolve `{{dom:mark|regex}}` against page-text snapshots. */
export function resolveBindings(
  text: string,
  domFor: (mark: string) => string | undefined,
  onError: (msg: string) => void,
): string {
  return text.replace(BINDING_RE, (whole, mark: string, pattern: string) => {
    const dom = domFor(mark);
    if (dom === undefined) {
      onError(`binding ${whole}: no page text captured at @${mark}`);
      return whole;
    }
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch (err) {
      onError(`binding ${whole}: invalid regex (${(err as Error).message})`);
      return whole;
    }
    const m = re.exec(dom);
    if (!m) {
      onError(`binding ${whole}: pattern not found in the page text at @${mark}`);
      return whole;
    }
    return (m[1] ?? m[0]).trim();
  });
}

export interface SceneTiming {
  section: string;
  speechSec: number;
  usableSec: number;
  /** speech / usable — > 1 needs freezes, < 0.5 leaves long silence. */
  ratio: number;
}

export interface ValidatedVo {
  script: VoScript;
  /** Sections with bindings frozen (what TTS speaks). */
  resolved: VoSection[];
  issues: VoIssue[];
  timing: SceneTiming[];
}

export function validateVo(
  script: VoScript,
  analysis: TakeAnalysis,
  domDir: string,
  /** The voice's speed: 155 wpm until this project's voice has been measured (item 22, D-R3-25-13). */
  wordsPerSecond = WORDS_PER_SECOND,
): ValidatedVo {
  const issues: VoIssue[] = [];
  const err = (section: string, message: string) =>
    issues.push({ level: "error", section, message });
  const warn = (section: string, message: string) =>
    issues.push({ level: "warning", section, message });
  if (script.take !== analysis.take)
    err("(front matter)", `script is for ${script.take}, analysis is ${analysis.take}`);

  const sceneById = new Map(analysis.scenes.map((s) => [s.id, s]));
  const domCache = new Map<string, string | undefined>();
  const domFor = (mark: string) => {
    if (!domCache.has(mark)) {
      const f = path.join(domDir, `${mark}.yaml`);
      domCache.set(mark, fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined);
    }
    return domCache.get(mark);
  };

  const resolved: VoSection[] = [];
  const timing: SceneTiming[] = [];
  for (const section of script.sections) {
    if (section.scene && !sceneById.has(section.scene)) {
      err(
        section.key,
        `scene "${section.scene}" is not in ${analysis.take} (scenes: ${[...sceneById.keys()].join(", ")})`,
      );
    }
    const scene = section.scene ? sceneById.get(section.scene) : undefined;
    // a token that looks like an anchor but is not one would be SPOKEN as words: say so
    for (const t of section.body.matchAll(ANYTHING_ANCHOR_RE)) {
      if (!new RegExp(`^${ANCHOR_RE.source}$`).test(t[0]))
        err(
          section.key,
          `"${t[0]}" is not an anchor: write [@mark], or a timing hint like [@mark +300ms] or [@mark -0.5s] (a sign, a number, ms or s)`,
        );
    }
    for (const seg of section.segments) {
      if (seg.hintMs === undefined || !seg.anchor) continue;
      if (Math.abs(seg.hintMs) > HINT_MAX_MS)
        err(
          section.key,
          `[@${seg.anchor} ${seg.hintMs > 0 ? "+" : "-"}${Math.abs(seg.hintMs)}ms]: a timing hint is at most ±${HINT_MAX_MS} ms (move the anchor instead)`,
        );
      else if (Math.abs(seg.hintMs) > HINT_BIG_MS)
        warn(
          section.key,
          `[@${seg.anchor}] ${seg.hintMs > 0 ? "+" : "-"}${Math.abs(seg.hintMs)} ms is a big shift: the scene gets longer, or the video waits`,
        );
    }
    if (section.kind !== "scene" && section.segments.some((s) => s.anchor)) {
      err(section.key, "anchors are only allowed in scene sections");
    }
    if (section.kind === "scene" && scene) {
      const marks = new Map(scene.marks.map((m) => [m.mark, m.t]));
      let prevT = -1;
      for (const seg of section.segments) {
        if (!seg.anchor) continue;
        const t = marks.get(seg.anchor);
        if (t === undefined) {
          err(
            section.key,
            `[@${seg.anchor}] is not a mark of ${scene.id} (marks: ${[...marks.keys()].map((m) => `@${m}`).join(", ") || "none"})`,
          );
          continue;
        }
        if (t < prevT)
          err(
            section.key,
            `[@${seg.anchor}] is out of order (anchors must follow the take's timeline)`,
          );
        prevT = t;
      }
    }
    const segments = section.segments.map((seg) => ({
      ...seg,
      text: resolveBindings(seg.text, domFor, (m) => err(section.key, m)),
    }));
    const lower = section.body.toLowerCase();
    for (const word of BANNED) {
      if (new RegExp(`\\b${word.replace(/-/g, "[- ]")}\\b`, "i").test(lower))
        warn(section.key, `avoid "${word}" (marketing filler, D18)`);
    }
    const full = segments.map((s) => s.text).join(" ");
    if (!full.trim()) warn(section.key, "empty section");
    resolved.push({ ...section, body: full, segments });
    // "mostly reads the screen" (item 23 PR 4): against the page text at the section's anchors (else at the scene's marks); a warning, never an error
    if (section.kind === "scene" && scene && full.trim()) {
      const anchors = section.segments.flatMap((g) => (g.anchor ? [g.anchor] : []));
      const page = (anchors.length ? anchors : scene.marks.map((m) => m.mark))
        .map((m) => domFor(m) ?? "")
        .join("\n");
      const r = readsTheScreen(full, page);
      if (r.signals.length) warn(section.key, readingWarning(r));
    }
    if (section.kind === "scene" && scene) {
      const dead = scene.idle.reduce((n, r) => n + (r.end - r.start), 0);
      const usableSec = +((scene.end - scene.start - dead) / 1000).toFixed(1);
      const speechSec = speechSeconds(full, wordsPerSecond);
      const ratio = usableSec > 0 ? +(speechSec / usableSec).toFixed(2) : 99;
      timing.push({ section: section.key, speechSec, usableSec, ratio });
      // narration may run up to 2× the footage to explain (item 23, D-R3-24-7): the edit holds frames; past that the scene is too thin for it
      if (ratio > MAX_SPEECH_RATIO)
        warn(
          section.key,
          `~${speechSec}s of speech for ~${usableSec}s of footage (×${ratio}, more than ×${MAX_SPEECH_RATIO}) — too much for the scene: say less, or ask for a longer scene (its time:)`,
        );
      if (ratio < 0.35 && usableSec > 6)
        warn(
          section.key,
          `only ~${speechSec}s of speech for ~${usableSec}s of footage — long silences`,
        );
    }
  }
  for (const scene of analysis.scenes) {
    if (!script.sections.some((s) => s.kind === "scene" && s.scene === scene.id))
      warn(scene.id, "no narration for this scene (it will be silent)");
  }
  return { script, resolved, issues, timing };
}

export function formatIssues(v: ValidatedVo): string {
  const lines: string[] = [];
  for (const t of v.timing)
    lines.push(`- ${t.section}: speech ~${t.speechSec}s / footage ~${t.usableSec}s (×${t.ratio})`);
  for (const i of v.issues) lines.push(`- ${i.level.toUpperCase()} ${i.section}: ${i.message}`);
  return lines.join("\n");
}
