/**
 * Project facts in `brief.md` (S5 part 5a, D48): the brief stays the single
 * source — the agent reads it as prose, the Project tab edits its fields as
 * a form. A field is a bullet line `- **Label:** value`; placeholders
 * (`_TODO_`, `_…_`, `<…>`) count as empty.
 *
 * Depth (poc | showcase | sales) sets defaults for stance and target length;
 * the brief can override both.
 */

import {
  DEFAULT_TOLERANCE,
  type LengthBudget,
  type Tolerance,
  lengthBudget,
  needsTarget,
} from "../budget/length.ts";

export type Depth = "poc" | "showcase" | "sales";
export type Stance = "champion" | "evaluator" | "teacher";

export const DEPTHS: readonly Depth[] = ["poc", "showcase", "sales"];
export const STANCES: readonly Stance[] = ["champion", "evaluator", "teacher"];

/** Depth defaults (D48 grill): stance and target length in seconds. */
export const DEPTH_DEFAULTS: Record<
  Depth,
  { stance: Stance; length: [number, number]; label: string }
> = {
  poc: {
    stance: "evaluator",
    length: [180, 300],
    label: "PoC — depth over breadth, honest limits, numbers",
  },
  showcase: {
    stance: "teacher",
    length: [120, 180],
    label: "Showcase — broad tour of polished features",
  },
  sales: {
    stance: "champion",
    length: [60, 90],
    label: "Sales — few flows tied to outcomes, a call to action",
  },
};

export interface BriefField {
  key: string;
  label: string;
  /** Older labels still read (e.g. Audience → Persona). */
  aliases?: string[];
}

export const BRIEF_FIELDS: BriefField[] = [
  { key: "app", label: "App" },
  { key: "url", label: "URL" },
  { key: "extraUrls", label: "Extra URLs" },
  { key: "title", label: "Title" },
  { key: "subtitle", label: "Subtitle" },
  { key: "persona", label: "Persona", aliases: ["Audience"] },
  /** What the viewer is trying to decide (item 23): the intro states it, the outro answers it. */
  { key: "viewerQuestions", label: "Viewer's questions" },
  /** What they know already: nothing in it gets explained. */
  { key: "alreadyKnows", label: "Already knows" },
  /** The anchor they compare with (their own tool, a competitor, "the way we do it today"): the scenes' contrast. */
  { key: "compareWith", label: "Compare with" },
  { key: "depth", label: "Depth" },
  { key: "stance", label: "Stance" },
  { key: "goal", label: "Goal / key message", aliases: ["Goal"] },
  /** ONE number ("10 min"): the length budget of the final video (item 22). An old range ("3–5 min") still reads: its midpoint, with its edges as the limits. */
  { key: "length", label: "Target length" },
  /** A floor you named ("no shorter than 9 min"): it replaces the tolerance below the target. */
  { key: "noShorterThan", label: "No shorter than" },
  /** A ceiling you named ("not longer than 12 min"): it replaces the tolerance above the target. */
  { key: "noLongerThan", label: "No longer than" },
  { key: "mustShow", label: "Must show" },
  { key: "mustAvoid", label: "Must avoid" },
  { key: "language", label: "Language" },
  { key: "voice", label: "Voice" },
  /** The project's default voice direction (D82): "stance: evaluator · tone: calm · length: same · focus: … · notes: …". */
  { key: "voiceDirection", label: "Voice direction" },
];

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const lineRe = (label: string) =>
  new RegExp(`^([ \\t]*[-*][ \\t]+\\*\\*${esc(label)}:?\\*\\*:?)[ \\t]*(.*)$`, "im");

export const isPlaceholder = (v: string) =>
  !v.trim() || /^_.*_$/.test(v.trim()) || /^<.*>$/.test(v.trim()) || /\btodo\b/i.test(v);

/** One field's value (undefined when missing or a placeholder). */
export function briefFieldValue(
  brief: string,
  label: string,
  aliases: string[] = [],
): string | undefined {
  for (const l of [label, ...aliases]) {
    const v = lineRe(l).exec(brief)?.[2]?.trim();
    if (v !== undefined) return isPlaceholder(v) ? undefined : v;
  }
  return undefined;
}

export type BriefFacts = Partial<Record<string, string>>;

export function readBriefFacts(brief: string): BriefFacts {
  const out: BriefFacts = {};
  for (const f of BRIEF_FIELDS) {
    const v = briefFieldValue(brief, f.label, f.aliases);
    if (v !== undefined) out[f.key] = v;
  }
  return out;
}

export function parseDepth(v: string | undefined): Depth | undefined {
  const s = v?.trim().toLowerCase();
  if (!s) return undefined;
  if (s.startsWith("poc") || s.includes("proof")) return "poc";
  if (s.startsWith("show")) return "showcase";
  if (s.startsWith("sale")) return "sales";
  return undefined;
}

export function parseStance(v: string | undefined): Stance | undefined {
  const s = v?.trim().toLowerCase();
  return STANCES.find((x) => s === x || s?.startsWith(x));
}

/**
 * A target length as the window it allows, in seconds [floor, ceiling]: "3–4 min" (a range: its own edges), "60-90 s", "2:30–3:30", "90s" and "10 min" (one number:
 * the tolerance around it, default −15 % / +10 %). Undefined when it is not a length.
 */
export function parseTargetLength(
  v: string | undefined,
  tolerance: Tolerance = DEFAULT_TOLERANCE,
): [number, number] | undefined {
  const b = lengthBudget({ ...(v ? { length: v } : {}) }, { tolerance });
  return b ? [b.floorSec, b.ceilingSec] : undefined;
}

export const formatLength = ([lo, hi]: [number, number]) => {
  const f = (sec: number) => (sec >= 120 && sec % 30 === 0 ? `${sec / 60} min` : `${sec} s`);
  return lo >= 120 && hi >= 120 && lo % 30 === 0 && hi % 30 === 0
    ? `${lo / 60}–${hi / 60} min`
    : `${f(lo)}–${f(hi)}`;
};

export interface EffectiveFacts {
  facts: BriefFacts;
  depth?: Depth;
  /** Stance from the brief, else the depth default. */
  stance?: Stance;
  stanceFromDepth: boolean;
  /** The window of the target length in seconds [floor, ceiling], from the brief, else the depth default (see `budget` for the target itself). */
  length?: [number, number];
  /** The length budget (item 22): the target, the floor and the ceiling, and where each came from. */
  budget?: LengthBudget;
  /** Only a limit is given ("no longer than 12 min"): ask what to aim for. */
  needsTarget: boolean;
  lengthFromDepth: boolean;
  extraUrls: string[];
}

export function effectiveFacts(
  brief: string,
  tolerance: Tolerance = DEFAULT_TOLERANCE,
): EffectiveFacts {
  const facts = readBriefFacts(brief);
  const depth = parseDepth(facts.depth);
  const explicitStance = parseStance(facts.stance);
  const explicitLength = parseTargetLength(facts.length, tolerance);
  const def = depth ? DEPTH_DEFAULTS[depth] : undefined;
  const budget = lengthBudget(
    {
      ...(facts.length ? { length: facts.length } : {}),
      ...(facts.noShorterThan ? { noShorterThan: facts.noShorterThan } : {}),
      ...(facts.noLongerThan ? { noLongerThan: facts.noLongerThan } : {}),
    },
    { tolerance, ...(def ? { depthDefault: def.length } : {}) },
  );
  return {
    ...(budget ? { budget } : {}),
    needsTarget: needsTarget(facts),
    facts,
    ...(depth ? { depth } : {}),
    ...(explicitStance ? { stance: explicitStance } : def ? { stance: def.stance } : {}),
    stanceFromDepth: !explicitStance && !!def,
    ...(budget
      ? { length: [budget.floorSec, budget.ceilingSec] as [number, number] }
      : explicitLength
        ? { length: explicitLength }
        : {}),
    lengthFromDepth: !explicitLength && !!def,
    extraUrls: (facts.extraUrls ?? "")
      .split(/[\s,]+/)
      .map((u) => u.trim())
      .filter((u) => /^https?:\/\//.test(u)),
  };
}

/**
 * Set fields in the brief text. Existing lines are replaced in place (aliases
 * renamed to the current label); missing ones are inserted after the last
 * field line of the first bullet block (before "## …"). Empty value = remove.
 */
export function setBriefFacts(brief: string, patch: BriefFacts): string {
  let text = brief;
  for (const [key, raw] of Object.entries(patch)) {
    const f = BRIEF_FIELDS.find((x) => x.key === key);
    if (!f)
      throw new Error(
        `unknown brief field "${key}" (known: ${BRIEF_FIELDS.map((x) => x.key).join(", ")})`,
      );
    const value =
      key === "mustShow" || key === "mustAvoid"
        ? (raw ?? "")
            .split(/\r?\n/)
            .map((line) => line.replace(/^\s*[-*•]\s+/, "").trim())
            .filter(Boolean)
            .join("; ")
        : (raw ?? "").replace(/\s*\n\s*/g, " ").trim();
    const labels = [f.label, ...(f.aliases ?? [])];
    const hit = labels.map((l) => ({ l, m: lineRe(l).exec(text) })).find((x) => x.m);
    if (hit?.m) {
      text = value
        ? text.replace(hit.m[0], `- **${f.label}:** ${value}`)
        : text.replace(new RegExp(`${esc(hit.m[0])}\\n?`), "");
      continue;
    }
    if (!value) continue;
    const lines = text.split("\n");
    let insertAt = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*[-*]\s+\*\*[^*]+:?\*\*/.test(lines[i] as string)) insertAt = i;
      else if (insertAt >= 0 && /^##\s/.test(lines[i] as string)) break;
    }
    if (insertAt < 0) {
      const h = lines.findIndex((l) => /^#\s/.test(l));
      lines.splice(h + 1, 0, "", `- **${f.label}:** ${value}`);
    } else lines.splice(insertAt + 1, 0, `- **${f.label}:** ${value}`);
    text = lines.join("\n");
  }
  return text;
}

/** One line of the Project summary (D124). */
export interface BriefSummaryRow {
  key: "persona" | "goal" | "depth" | "length" | "voice" | "url";
  label: string;
  /** The value in human terms, null when there is none. */
  value: string | null;
  /** Where a derived value comes from ("from depth showcase"). */
  note?: string;
  /** One of persona, goal, depth and URL: what the demo-brief skill asks for first. */
  essential: boolean;
  missing: boolean;
}

export interface BriefSummary {
  rows: BriefSummaryRow[];
  /** The labels of the missing essentials, in order. */
  missing: string[];
  /** Nothing essential is filled in yet: a new project. */
  empty: boolean;
}

/**
 * The brief in human terms (D124): audience, goal, depth, length, voice and the app URL, and which of the
 * essentials (persona, goal, depth, URL) are missing. Orientation only: nothing is gated on it. Length and
 * stance are never "missing": they fall back to the depth default and say so.
 */
export function briefSummary(brief: string, app: { baseUrl?: string }): BriefSummary {
  const e = effectiveFacts(brief);
  const f = e.facts;
  const has = (v: string | undefined) => !!v && !isPlaceholder(v);
  const url = has(f.url) ? (f.url as string) : (app.baseUrl ?? "");
  const rows: BriefSummaryRow[] = [
    {
      key: "persona",
      label: "Audience",
      value: has(f.persona) ? (f.persona as string) : null,
      essential: true,
      missing: !has(f.persona),
    },
    {
      key: "goal",
      label: "Goal",
      value: has(f.goal) ? (f.goal as string) : null,
      essential: true,
      missing: !has(f.goal),
    },
    {
      key: "depth",
      label: "Depth",
      value: e.depth ?? null,
      ...(e.depth ? { note: DEPTH_DEFAULTS[e.depth].label.split(" — ")[0] ?? "" } : {}),
      essential: true,
      missing: !e.depth,
    },
    {
      key: "length",
      label: "Length",
      value: e.length ? formatLength(e.length) : null,
      ...(e.length && e.lengthFromDepth && e.depth ? { note: `from depth ${e.depth}` } : {}),
      essential: false,
      missing: false,
    },
    {
      key: "voice",
      label: "Voice",
      value: has(f.voice) && f.voice?.toLowerCase() !== "default" ? (f.voice as string) : null,
      essential: false,
      missing: false,
    },
    { key: "url", label: "App URL", value: url || null, essential: true, missing: !url },
  ];
  const missing = rows.filter((r) => r.missing).map((r) => r.label);
  return {
    rows,
    missing,
    empty: rows.filter((r) => r.essential).every((r) => r.missing || r.key === "url"),
  };
}

export interface BriefProseSection {
  heading: string;
  body: string;
}

/**
 * True ONLY when an entire prose section body is empty or a bare placeholder stub
 * (never matches real prose that merely contains the word "todo" or italic emphasis).
 */
function isProsePlaceholder(body: string): boolean {
  const t = body.trim();
  if (!t) return true;
  if (/^(?:_?TODO_?|TBD|N\/A|<[^>]+>)$/i.test(t)) return true;
  if (/^_TODO:\s*[^_\r\n]+_$/i.test(t)) return true;
  if (/^_Anything the agent should know[^_]*_$/i.test(t)) return true;
  return false;
}

/**
 * Extract all level-2 (`## Heading`) prose sections from `brief.md` (e.g. `## Background`,
 * `## Notes for discovery`), tracking exact opening fence character & length (backticks or tildes)
 * so fenced headings never split sections.
 */
export function extractBriefProse(brief: string): BriefProseSection[] {
  const sections: BriefProseSection[] = [];
  const lines = brief.replace(/\r\n/g, "\n").split("\n");
  let current: { heading: string; lines: string[] } | undefined;
  let fence: { ch: string; len: number } | undefined;
  for (const line of lines) {
    const fm = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fm) {
      const ch = (fm[1] as string)[0] as string;
      const len = (fm[1] as string).length;
      if (!fence) {
        fence = { ch, len };
      } else if (fence.ch === ch && len >= fence.len && !(fm[2] as string).trim()) {
        fence = undefined;
      }
      if (current) current.lines.push(line);
      continue;
    }
    if (!fence) {
      const m = /^##[ \t]+(.+?)[ \t]*$/.exec(line);
      if (m) {
        if (current) {
          const body = current.lines.join("\n").trim();
          if (!isProsePlaceholder(body)) {
            sections.push({ heading: current.heading, body });
          }
        }
        current = { heading: (m[1] as string).trim(), lines: [] };
        continue;
      }
    }
    if (current) current.lines.push(line);
  }
  if (current) {
    const body = current.lines.join("\n").trim();
    if (!isProsePlaceholder(body)) {
      sections.push({ heading: current.heading, body });
    }
  }
  return sections;
}

export interface BriefResourceRef {
  kind: "file" | "url";
  ref: string;
}

/** Trim trailing punctuation from a URL while preserving balanced parentheses (e.g. Wikipedia links). */
function cleanExtractedUrl(raw: string): string {
  let u = raw.replace(/[.,;:!?'"`]+$/, "");
  while (u.endsWith(")")) {
    const opens = (u.match(/\(/g) ?? []).length;
    const closes = (u.match(/\)/g) ?? []).length;
    if (closes > opens) u = u.slice(0, -1).replace(/[.,;:!?'"`]+$/, "");
    else break;
  }
  return u;
}

/**
 * Extract linked resources mentioned anywhere in `brief.md`:
 * - relative `context/...` paths (both backtick-delimited paths with spaces and bare tokens), and
 * - `http://` / `https://` URLs (preserving balanced parentheses).
 */
export function extractBriefResources(brief: string): BriefResourceRef[] {
  const out: BriefResourceRef[] = [];
  const seen = new Set<string>();
  const add = (kind: "file" | "url", raw: string) => {
    const cleaned = raw.trim();
    if (!cleaned) return;
    const key = `${kind}:${cleaned}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, ref: cleaned });
  };

  // 1. Explicitly backtick-delimited or markdown-link `context/...` paths (supports spaces in filenames!)
  for (const m of brief.matchAll(/`(context\/[^`\r\n]+)`/g)) {
    const p = (m[1] as string).trim().replace(/\\/g, "/");
    if (p && !p.includes("..")) add("file", p);
  }
  for (const m of brief.matchAll(/\]\((context\/[^)\r\n]+)\)/g)) {
    const p = (m[1] as string).trim().replace(/\\/g, "/");
    if (p && !p.includes("..")) add("file", p);
  }

  // 2. Bare `context/...` tokens outside backticks
  const withoutBackticks = brief.replace(/`[^`\r\n]+`/g, " ");
  for (const m of withoutBackticks.matchAll(
    /(?:^|[\s("'[])(context\/[A-Za-z0-9._/@+-]+)(?=$|[\s)"'\],;:!?])/g,
  )) {
    const p = (m[1] as string).replace(/[.,;:!?]+$/, "");
    if (p && !p.includes("..")) add("file", p);
  }

  // 3. `http(s)://...` URLs (never javascript:/data:/file:; preserves balanced parentheses)
  for (const m of brief.matchAll(/https?:\/\/[^\s<>"'`[\]]+/g)) {
    const u = cleanExtractedUrl(m[0] as string);
    try {
      const parsed = new URL(u);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") add("url", u);
    } catch {
      // skip malformed URL
    }
  }
  return out;
}
