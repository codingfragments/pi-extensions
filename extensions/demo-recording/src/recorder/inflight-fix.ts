/**
 * In-flight minor storyboard bugfixes during recording (item 29, R4-8, D-R4-29-1 to -6):
 * when a step fails to find its target because a button/link/heading was renamed or moved behind a
 * menu, inspect the live page, find a safe minor replacement (deterministic ARIA match first,
 * optional fast 1-step model fallback second), verify it is visible and passes `safety.ts` at the
 * same or safer level (never `blocked`), and return the patched storyboard for the take to finish.
 *
 * Scope guard: never changes scene order, takeaway, narrative, or typed content; only repairs
 * target locators (or inserts a single safe menu/nav click before the target).
 */

import type { Page } from "playwright";
import { stringify as stringifyYaml } from "yaml";
import {
  type ActionContext,
  EMPTY_POLICY,
  type Policy,
  type SafetyLevel,
  classify,
} from "../browser/safety.ts";
import type { Scene, Step, Storyboard, Target } from "../storyboard/types.ts";
import { DEFAULT_IMPROVISE_MODELS, type ModelAccess, parseModelSpec } from "./improvise.ts";
import { describeTarget, locate } from "./targets.ts";

export interface InFlightFixRecord {
  scene: string;
  /** 0-based index of the failing step in the original scene. */
  step: number;
  stepDo: Step["do"];
  kind: "deterministic" | "model";
  /** reshot: stalled attempt cut and scene re-shot cleanly; in-place: continued without re-shot due to replay hazard. */
  mode: "reshot" | "in-place";
  fromTarget: Target;
  toTarget: Target;
  /** Optional safe 1-step click inserted right before the repaired step (e.g. opening a collapsed menu). */
  prepClick?: Target;
  reason: string;
  atMs: number;
}

export interface AriaItem {
  role: string;
  name: string;
}

export interface ProposedFix {
  target: Target;
  prepClick?: Target;
  kind: "deterministic" | "model";
  reason: string;
}

export interface ModelFixRequest {
  sceneId: string;
  sceneTitle: string;
  stepDo: Step["do"];
  missingTarget: string;
  url: string;
  ariaDigest: string;
}

export interface ModelFixer {
  propose(
    req: ModelFixRequest,
    signal?: AbortSignal,
  ): Promise<{ target: Target; prepClick?: Target; reason: string } | undefined>;
}

/** Extract the Target of a step that looks up an element on the page (interactive steps + `wait` on a target). */
export function stepTargetOf(step: Step): Target | undefined {
  if (step.do === "wait") return "ms" in step.for ? undefined : step.for;
  if ("target" in step && step.target) return step.target;
  return undefined;
}

/** Return a copy of `step` with its target (or `wait.for`) replaced. */
export function withStepTarget(step: Step, target: Target): Step {
  if (step.do === "wait") return { ...step, for: target };
  if ("target" in step) return { ...step, target } as Step;
  return step;
}

/** True when `err` is a missing-target failure on a step that has a target (never a stall, cancel, or crash). */
export function isFixableStepError(step: Step, err: unknown): boolean {
  if (!stepTargetOf(step)) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (/target not visible within|target has no bounding box/i.test(msg)) return true;
  if (step.do === "wait" && /Timeout \d+ms exceeded|waiting for locator/i.test(msg)) return true;
  return false;
}

/** Parse `{ role, name }` items out of a Playwright `ariaSnapshot()` YAML string. */
export function parseAriaTargets(ariaYaml: string): AriaItem[] {
  const out: AriaItem[] = [];
  const seen = new Set<string>();
  for (const line of ariaYaml.split("\n")) {
    const m = /^\s*-\s+([a-z][a-z0-9-]*)\s+"((?:[^"\\]|\\.)+)"/.exec(line);
    if (!m) continue;
    const role = (m[1] as string).toLowerCase();
    const name = (m[2] as string).replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim();
    if (!name) continue;
    const key = `${role}|${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ role, name });
  }
  return out;
}

const SAFETY_RANK: Record<SafetyLevel, number> = { safe: 0, mutating: 1, blocked: 2 };

function actionForStep(step: Step): ActionContext["action"] {
  if (step.do === "type" || step.do === "improvise") return "type";
  if (step.do === "click") return "click";
  if (step.do === "scroll") return "scroll";
  return "hover";
}

function targetToContext(action: ActionContext["action"], target: Target): ActionContext {
  if ("role" in target)
    return { action, role: target.role, ...(target.name ? { name: target.name } : {}) };
  if ("text" in target) return { action, name: target.text };
  if ("label" in target) return { action, name: target.label };
  return { action, name: target.css };
}

/**
 * Safety gate (D-R4-29-3): a replacement target must never be `blocked` and must never raise the
 * safety level above the original step (e.g. a read-only click cannot turn into a mutating action).
 * An optional 1-step `prepClick` (e.g. opening a menu) must always be strictly `safe`.
 */
export function isSafeReplacement(
  step: Step,
  originalTarget: Target,
  candidateTarget: Target,
  policy: Policy = EMPTY_POLICY,
  prepClick?: Target,
): { ok: true } | { ok: false; reason: string } {
  const action = actionForStep(step);
  const orig = classify(targetToContext(action, originalTarget), policy);
  const next = classify(targetToContext(action, candidateTarget), policy);
  if (next.level === "blocked")
    return { ok: false, reason: `replacement is blocked by safety net: ${next.reason}` };
  if (SAFETY_RANK[next.level] > SAFETY_RANK[orig.level])
    return {
      ok: false,
      reason: `replacement raises safety level from ${orig.level} to ${next.level}: ${next.reason}`,
    };
  if (prepClick) {
    const prep = classify(targetToContext("click", prepClick), policy);
    if (prep.level !== "safe")
      return { ok: false, reason: `prep click must be safe (got ${prep.level}): ${prep.reason}` };
  }
  return { ok: true };
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const tokens = (s: string) => new Set(norm(s).split(" ").filter(Boolean));

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(
        (prev[j] as number) + 1,
        (cur[j - 1] as number) + 1,
        (prev[j - 1] as number) + cost,
      );
    }
    prev = cur;
  }
  return prev[b.length] as number;
}

function nameSimilarity(wanted: string, actual: string): number {
  const a = norm(wanted);
  const b = norm(actual);
  if (!a || !b) return 0;
  if (a === b) return 0.98;
  const dist = levenshtein(a, b);
  const lev = 1 - dist / Math.max(a.length, b.length);
  const ta = tokens(a);
  const tb = tokens(b);
  let overlap = 0;
  for (const t of ta) if (tb.has(t)) overlap++;
  const jaccard = overlap / (ta.size + tb.size - overlap);
  let contain = 0;
  if ((b.includes(a) || a.includes(b)) && Math.min(a.length, b.length) >= 3) {
    const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
    contain = 0.65 + 0.25 * ratio;
  }
  return Math.max(lev, jaccard, contain);
}

const ROLE_GROUPS: readonly (readonly string[])[] = [
  ["button", "link", "tab", "menuitem", "switch", "checkbox", "radio"],
  ["textbox", "searchbox", "combobox"],
  ["heading", "cell", "row", "listitem", "option"],
];

function roleScore(step: Step, wantedRole: string | undefined, actualRole: string): number {
  if (wantedRole) {
    if (wantedRole === actualRole) return 1;
    const sameGroup = ROLE_GROUPS.some((g) => g.includes(wantedRole) && g.includes(actualRole));
    return sameGroup ? 0.88 : 0;
  }
  if (step.do === "type" || step.do === "improvise")
    return ["textbox", "searchbox", "combobox"].includes(actualRole) ? 1 : 0;
  if (step.do === "click")
    return ["button", "link", "tab", "menuitem", "switch", "checkbox", "radio", "option"].includes(
      actualRole,
    )
      ? 0.95
      : 0.7;
  return 0.9;
}

function wantedNameOf(target: Target): string | undefined {
  if ("role" in target) return target.name;
  if ("text" in target) return target.text;
  if ("label" in target) return target.label;
  return undefined;
}

/**
 * Deterministic ARIA matching (free, instant): finds an unambiguous, safe replacement target on the
 * live page when a label/button/heading had minor wording or role drift.
 */
export function findDeterministicFix(
  step: Step,
  ariaItems: readonly AriaItem[],
  policy: Policy = EMPTY_POLICY,
): ProposedFix | undefined {
  const orig = stepTargetOf(step);
  if (!orig) return undefined;
  const wanted = wantedNameOf(orig);
  if (!wanted) return undefined;
  const wantedRole = "role" in orig ? orig.role.toLowerCase() : undefined;

  const scored: { item: AriaItem; score: number }[] = [];
  for (const item of ariaItems) {
    const rScore = roleScore(step, wantedRole, item.role);
    if (rScore === 0) continue;
    const nScore = nameSimilarity(wanted, item.name);
    if (nScore < 0.65) continue;
    const score = nScore * rScore;
    if (score < 0.72) continue;
    const candidate: Target = { role: item.role, name: item.name };
    // Never propose the exact target that just failed
    if (JSON.stringify(candidate) === JSON.stringify(orig)) continue;
    if (!isSafeReplacement(step, orig, candidate, policy).ok) continue;
    scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  if (!top) return undefined;
  const second = scored[1];
  if (second && top.score < 0.92 && top.score - second.score < 0.08) return undefined;
  const target: Target = { role: top.item.role, name: top.item.name };
  return {
    target,
    kind: "deterministic",
    reason: `matched ${describeTarget(orig)} → ${describeTarget(target)} on the live page (${Math.round(top.score * 100)} % match)`,
  };
}

const FIX_SYSTEM =
  "You repair ONE minor missing UI target during an automated demo recording. " +
  "Given the failing step and the live page accessibility snapshot, find the obvious replacement element " +
  "(renamed button/link/tab/heading, or one safe menu/nav button to click first to reveal it). " +
  "NEVER invent elements not in the snapshot. NEVER change the flow or pick destructive/mutating controls. " +
  'If the page is completely wrong or no obvious minor replacement exists, return {"giveUp":true,"reason":"..."}. ' +
  'Otherwise return ONLY JSON: {"target":{"role":"...","name":"..."},"prepClick":null|{"role":"...","name":"..."},"reason":"short reason"}.';

function parseModelTarget(v: unknown): Target | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.role === "string" && o.role.trim()) {
    return {
      role: o.role.trim(),
      ...(typeof o.name === "string" && o.name.trim() ? { name: o.name.trim() } : {}),
    };
  }
  if (typeof o.text === "string" && o.text.trim()) return { text: o.text.trim() };
  if (typeof o.label === "string" && o.label.trim()) return { label: o.label.trim() };
  return undefined;
}

export function parseModelFixJson(
  raw: string,
): { target: Target; prepClick?: Target; reason: string } | undefined {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    if (parsed.giveUp) return undefined;
    const target = parseModelTarget(parsed.target);
    if (!target) return undefined;
    const prepClick = parsed.prepClick ? parseModelTarget(parsed.prepClick) : undefined;
    const reason =
      typeof parsed.reason === "string" && parsed.reason.trim()
        ? parsed.reason.trim().slice(0, 180)
        : "model matched renamed target on the live page";
    return { target, ...(prepClick ? { prepClick } : {}), reason };
  } catch {
    return undefined;
  }
}

/** Fast 1-step model fallback reusing the `improvise.models` chain. */
export function createModelFixer(
  access: ModelAccess,
  specs: string[] = DEFAULT_IMPROVISE_MODELS,
  timeoutMs = 10_000,
): ModelFixer {
  return {
    async propose(req, signal) {
      for (const spec of specs) {
        const { provider, id } = parseModelSpec(spec);
        const model = access.find(provider, id);
        if (!model) continue;
        const options: Record<string, unknown> = { maxTokens: 250 };
        if (model.reasoning && model.api.includes("openai")) options.reasoningEffort = "minimal";
        const timeout = AbortSignal.timeout(timeoutMs);
        options.signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        try {
          const res = await access.complete(
            model,
            {
              systemPrompt: FIX_SYSTEM,
              messages: [
                {
                  role: "user",
                  timestamp: Date.now(),
                  content: [
                    {
                      type: "text",
                      text:
                        `Scene: ${req.sceneId} (${req.sceneTitle})\n` +
                        `URL: ${req.url}\n` +
                        `Failing step: ${req.stepDo} ${req.missingTarget}\n\n` +
                        `Live page accessibility snapshot:\n${req.ariaDigest.slice(0, 8000)}`,
                    },
                  ],
                },
              ],
            },
            options,
          );
          if (res.stopReason === "error" || res.stopReason === "aborted") continue;
          const text = res.content
            .filter((c) => c.type === "text")
            .map((c) => c.text ?? "")
            .join("");
          const parsed = parseModelFixJson(text);
          if (parsed) return parsed;
        } catch {
          if (signal?.aborted) return undefined;
        }
      }
      return undefined;
    },
  };
}

async function isVisibleNow(page: Page, target: Target, timeout = 2000): Promise<boolean> {
  try {
    await locate(page, target).waitFor({ state: "visible", timeout });
    return true;
  } catch {
    return false;
  }
}

/**
 * Inspect the live page and try to find a verified, safe minor replacement for a failing step.
 * Order: deterministic ARIA match first (free, instant), then optional 1-step model fallback.
 */
export async function attemptInFlightFix(o: {
  page: Page;
  scene: Scene;
  step: Step;
  policy?: Policy;
  modelFixer?: ModelFixer;
  signal?: AbortSignal;
}): Promise<ProposedFix | undefined> {
  const orig = stepTargetOf(o.step);
  if (!orig) return undefined;
  const policy = o.policy ?? EMPTY_POLICY;
  let ariaYaml = "";
  try {
    ariaYaml = await o.page.locator("body").ariaSnapshot({ timeout: 5000 });
  } catch {
    return undefined;
  }
  const items = parseAriaTargets(ariaYaml);

  // 1. Deterministic ARIA match
  const det = findDeterministicFix(o.step, items, policy);
  if (det && (await isVisibleNow(o.page, det.target))) return det;

  // 2. Fast 1-step model fallback
  if (!o.modelFixer) return undefined;
  const proposed = await o.modelFixer.propose(
    {
      sceneId: o.scene.id,
      sceneTitle: o.scene.title,
      stepDo: o.step.do,
      missingTarget: describeTarget(orig),
      url: o.page.url(),
      ariaDigest: ariaYaml,
    },
    o.signal,
  );
  if (!proposed) return undefined;
  if (JSON.stringify(proposed.target) === JSON.stringify(orig) && !proposed.prepClick)
    return undefined;
  if (!isSafeReplacement(o.step, orig, proposed.target, policy, proposed.prepClick).ok)
    return undefined;
  // Verify either the prepClick (which reveals the target) or the target itself is visible right now
  const entryTarget = proposed.prepClick ?? proposed.target;
  if (!(await isVisibleNow(o.page, entryTarget))) return undefined;
  return { ...proposed, kind: "model" };
}

/** Immutably patch one step in a cloned scene (replacing its target, and optionally inserting a safe prep click right before it). */
export function patchSceneStep(
  scene: Scene,
  stepIndex: number,
  fix: Pick<ProposedFix, "target" | "prepClick">,
): Scene {
  const steps = [...scene.steps];
  const cur = steps[stepIndex];
  if (!cur) return scene;
  const repaired = withStepTarget(cur, fix.target);
  if (fix.prepClick) {
    steps.splice(stepIndex, 1, { do: "click", target: fix.prepClick }, repaired);
  } else {
    steps[stepIndex] = repaired;
  }
  return { ...scene, steps };
}

/** Serialize a patched storyboard as clean YAML for the unapproved bugfix draft (version omitted; store assigns next). */
export function serializeBugfixStoryboard(
  storyboard: Storyboard,
  fromVersion: number,
  takeId: string,
  fixes: readonly InFlightFixRecord[],
): string {
  const { version: _v, ...rest } = storyboard;
  const header = [
    `# Automatic recording bugfix of storyboard v${fromVersion} (${takeId})`,
    ...fixes.map(
      (f) =>
        `# - ${f.scene} step ${f.step + 1} (${f.stepDo}): ${describeTarget(f.fromTarget)} -> ${f.prepClick ? `[click ${describeTarget(f.prepClick)}] then ` : ""}${describeTarget(f.toTarget)} (${f.reason})`,
    ),
    "",
  ].join("\n");
  return header + stringifyYaml(rest);
}
