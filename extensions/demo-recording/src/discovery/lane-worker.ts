/**
 * S6 parallel discovery lane worker: one read-only Researcher explorer running
 * in its own isolated `DiscoverySession` (sharing the app's saved login) driven
 * by a bounded vision-LLM loop over Pi's `ModelAccess`.
 *
 * Each lane writes its action/audit logs, DOM snapshots, and structured result
 * under `discovery/<session>/lanes/lane-<index>/`, while screen JPEGs land in
 * `discovery/<session>/screens/l<index>-sNNN.jpg` so every existing consumer
 * (thumbnails, findings, discovery report, storyboard) works unchanged.
 */

import fs from "node:fs";
import path from "node:path";
import type { EventBus } from "../bus.ts";
import type { RegistryLike } from "../models.ts";
import { type ModelAccess, type ModelLike, parseModelSpec } from "../recorder/improvise.ts";
import type { Target } from "../storyboard/types.ts";
import { AGENT_KINDS } from "../workdir/findings.ts";
import type { AppInfo } from "../workdir/layout.ts";
import type { LogRecord } from "./measure.ts";
import {
  type ActParams,
  BlockedActionError,
  type Budget,
  BudgetExhaustedError,
  type DiscoveryBudgets,
  DiscoverySession,
  type LookResult,
} from "./session.ts";
import { CallStalledError } from "./watchdog.ts";

export interface LaneTask {
  index: number;
  area: string;
  goal: string;
  startUrl?: string;
  routes?: string[];
  budget: DiscoveryBudgets;
  deadlineAt: number;
}

export interface LaneFinding {
  kind: (typeof AGENT_KINDS)[number];
  text: string;
  screen?: string;
  suggestion?: string;
}

export interface LaneBlockedAction {
  action: string;
  target?: string;
  reason: string;
  url: string;
}

export type LaneStatus = "done" | "budget" | "cancelled" | "failed";

export interface LaneResult {
  lane: string;
  index: number;
  area: string;
  status: LaneStatus;
  model?: string;
  summary: string;
  screens: string[];
  findings: LaneFinding[];
  verifiedTargets: Record<string, Target>;
  seenTargets: string[];
  blockedActions: LaneBlockedAction[];
  actionRecords: LogRecord[];
  /** Actual chargeable screens & actions attempted by this lane (debited to parent session). */
  spentScreens: number;
  spentActions: number;
  durationMs: number;
  error?: string;
  budget: Budget;
}

export interface LaneProgressUpdate {
  lane: string;
  index: number;
  area: string;
  status: "running" | LaneStatus;
  screens: number;
  maxScreens: number;
  actions: number;
  maxActions: number;
  findings: number;
  latestScreen?: string;
  latestMedia?: string;
  note: string;
}

export interface RunLaneOptions {
  task: LaneTask;
  root: string;
  app: AppInfo;
  parentSessionId: string;
  parentDir: string;
  viewport: { width: number; height: number };
  storageState?: string;
  briefSummary?: string;
  access: ModelAccess;
  registry?: RegistryLike;
  modelSpecs: string[];
  bus?: EventBus;
  project?: string;
  callTimeoutSec?: number;
  browserLog?: boolean;
  browserMemoryMb?: number;
  settleMaxMs?: number;
  signal?: AbortSignal;
  onProgress?: (u: LaneProgressUpdate) => void;
}

class LaneAbortedError extends Error {}

const LANE_CALL_TIMEOUT_MS = 90_000;
const LANE_MAX_TOKENS = 1200;
const MAX_HISTORY_TURNS = 6;
const VALID_ACT_STEPS = new Set([
  "click",
  "hover",
  "type",
  "press",
  "scroll",
  "goto",
  "back",
  "wait",
]);

type LaneModelAction =
  | {
      op: "act";
      step: ActParams["action"];
      target?: Target;
      text?: string;
      submit?: boolean;
      clear?: boolean;
      key?: string;
      dy?: number;
      url?: string;
      ms?: number;
    }
  | {
      op: "finding";
      kind: (typeof AGENT_KINDS)[number];
      text: string;
      suggestion?: string;
    }
  | { op: "look" }
  | { op: "done"; summary: string };

const SYSTEM_PROMPT = [
  "You are an autonomous Researcher exploring ONE assigned area of a web app for a product demo.",
  "You operate strictly in READ-ONLY mode: never try to delete, buy, publish, share, or mutate state. If an interesting flow requires mutating state, note it and finish exploring the read-only surfaces.",
  "Look closely at BOTH the screenshot (source of truth for layout, charts, visual polish) and the ARIA digest (exact values and role/name targets).",
  "Capture concrete, demo-worthy findings — especially real values, strengths, friction, candidate use cases, and 'meaning' (what this area means for the viewer: the problem it solves, how it works, what they would conclude).",
  "",
  "Reply with ONE JSON object and NOTHING else. Allowed shapes:",
  '  {"op":"act","step":"click"|"hover"|"type"|"press"|"scroll"|"goto"|"back"|"wait","target":{"role":"button","name":"..."},"text":"...","url":"/path","dy":600,"key":"Enter","ms":500}',
  '  {"op":"finding","kind":"strength"|"weakness"|"friction"|"value"|"use-case"|"meaning"|"length"|"other","text":"concise finding with exact observed values","suggestion":"optional"}',
  '  {"op":"look"}',
  '  {"op":"done","summary":"2-4 sentence summary of what you observed, verified targets, and demo-worthiness"}',
  "",
  "Rules:",
  "- Prefer {role, name} targets directly from the ARIA digest.",
  "- Record at least one 'meaning' finding when you understand what this area solves for the viewer.",
  '- Stop with {"op":"done","summary":"..."} once you have thoroughly inspected the assigned area or budget is low.',
].join("\n");

/** Resolve a lane's starting URL safely against the app's base origin. */
export function resolveLaneStartUrl(baseUrl: string, startUrl?: string): string {
  const base = new URL(baseUrl);
  if (!startUrl?.trim()) return base.toString();
  const resolved = new URL(startUrl.trim(), base);
  if (resolved.origin !== base.origin) {
    throw new Error(`lane startUrl "${startUrl}" must stay on the app's origin (${base.origin})`);
  }
  return resolved.toString();
}

export interface EligibleVisionModel {
  spec: string;
  model: ModelLike;
}

/**
 * Return all eligible authenticated vision-capable models from candidate specs in order.
 * Throws when no candidate is available, authenticated, and image-capable.
 */
export function pickVisionModels(
  specs: string[],
  access: ModelAccess,
  registry?: RegistryLike,
): EligibleVisionModel[] {
  const eligible: EligibleVisionModel[] = [];
  const tried: string[] = [];
  for (const spec of specs) {
    let provider: string;
    let id: string;
    try {
      ({ provider, id } = parseModelSpec(spec));
    } catch {
      tried.push(`${spec} (invalid spec)`);
      continue;
    }
    const model = access.find(provider, id);
    if (!model) {
      tried.push(`${spec} (not found)`);
      continue;
    }
    if (registry?.hasConfiguredAuth && !registry.hasConfiguredAuth(model as never)) {
      tried.push(`${spec} (no credentials)`);
      continue;
    }
    if (!model.input?.includes("image")) {
      tried.push(`${spec} (no image input)`);
      continue;
    }
    eligible.push({ spec, model });
  }
  if (!eligible.length) {
    throw new Error(
      `parallel discovery lanes require a vision-capable model; none available (${tried.join(", ") || "no candidate models configured"})`,
    );
  }
  return eligible;
}

/** Pick the first available authenticated vision-capable model from candidate specs. */
export function pickVisionModel(
  specs: string[],
  access: ModelAccess,
  registry?: RegistryLike,
): EligibleVisionModel {
  return pickVisionModels(specs, access, registry)[0] as EligibleVisionModel;
}

/** Parse one JSON action from a model reply (stripping optional markdown code fences). */
export function parseLaneAction(raw: string): LaneModelAction {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed);
  const body = fenced?.[1]?.trim() ?? trimmed;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("reply contained no JSON object");
  const obj = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
  const op = String(obj.op ?? "")
    .trim()
    .toLowerCase();

  if (op === "look") return { op: "look" };

  if (op === "done") {
    const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
    return { op: "done", summary: summary || "Area exploration completed." };
  }

  if (op === "finding") {
    const kind = String(obj.kind ?? "")
      .trim()
      .toLowerCase();
    if (!(AGENT_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`invalid finding kind "${kind}"`);
    }
    const text = typeof obj.text === "string" ? obj.text.trim() : "";
    if (!text) throw new Error("finding needs non-empty text");
    const suggestion =
      typeof obj.suggestion === "string" && obj.suggestion.trim()
        ? obj.suggestion.trim()
        : undefined;
    return {
      op: "finding",
      kind: kind as (typeof AGENT_KINDS)[number],
      text,
      ...(suggestion ? { suggestion } : {}),
    };
  }

  if (op === "act") {
    const step = String(obj.step ?? "")
      .trim()
      .toLowerCase();
    if (!VALID_ACT_STEPS.has(step)) throw new Error(`invalid act step "${step}"`);
    const target = parseTarget(obj.target);
    const out: Extract<LaneModelAction, { op: "act" }> = {
      op: "act",
      step: step as ActParams["action"],
    };
    if (target) out.target = target;
    if (typeof obj.text === "string") out.text = obj.text;
    if (typeof obj.submit === "boolean") out.submit = obj.submit;
    if (typeof obj.clear === "boolean") out.clear = obj.clear;
    if (typeof obj.key === "string") out.key = obj.key;
    if (typeof obj.dy === "number" && Number.isFinite(obj.dy)) out.dy = obj.dy;
    if (typeof obj.url === "string") out.url = obj.url;
    if (typeof obj.ms === "number" && Number.isFinite(obj.ms)) out.ms = obj.ms;
    return out;
  }

  throw new Error(`unknown op "${op}"`);
}

function parseTarget(raw: unknown): Target | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const t = raw as Record<string, unknown>;
  if (typeof t.role === "string" && t.role.trim()) {
    return {
      role: t.role.trim(),
      ...(typeof t.name === "string" && t.name.trim() ? { name: t.name.trim() } : {}),
      ...(typeof t.exact === "boolean" ? { exact: t.exact } : {}),
    };
  }
  if (typeof t.label === "string" && t.label.trim()) return { label: t.label.trim() };
  if (typeof t.text === "string" && t.text.trim()) {
    return { text: t.text.trim(), ...(typeof t.exact === "boolean" ? { exact: t.exact } : {}) };
  }
  if (typeof t.css === "string" && t.css.trim()) return { css: t.css.trim() };
  return undefined;
}

function formatLookTurn(
  task: LaneTask,
  look: LookResult,
  liveBudget: Budget,
  findings: LaneFinding[],
  note?: string,
  briefSummary?: string,
): unknown[] {
  const header = [
    `Lane: lane-${task.index} | Area: ${task.area}`,
    `Goal: ${task.goal}`,
    task.routes?.length ? `Area routes: ${task.routes.join(", ")}` : null,
    briefSummary ? `Brief: ${briefSummary}` : null,
    note ? `Last step note: ${note}` : null,
    `Screen: ${look.screen} — ${look.title} — ${look.url}`,
    `Budget: screens ${liveBudget.screens}, actions ${liveBudget.actions}, minutes ${liveBudget.minutes}`,
    findings.length
      ? `Findings recorded so far (${findings.length}): ${findings.map((f) => `[${f.kind}] ${f.text.slice(0, 80)}`).join(" | ")}`
      : "Findings recorded so far: none",
    `ARIA digest:\n${look.digest}`,
  ]
    .filter(Boolean)
    .join("\n");

  return [
    { type: "image", data: look.jpeg.toString("base64"), mimeType: "image/jpeg" },
    { type: "text", text: header },
  ];
}

/**
 * Call one vision model with a bounded abort/deadline race so an uncooperative
 * adapter can never hang cancellation or exceed the shared lane deadline.
 */
async function callOneModel(
  model: ModelLike,
  access: ModelAccess,
  messages: unknown[],
  signal: AbortSignal | undefined,
  deadlineAt: number,
): Promise<string> {
  if (signal?.aborted) throw new LaneAbortedError("lane model call cancelled");
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) throw new BudgetExhaustedError("lane time budget exhausted");
  const timeoutMs = Math.max(100, Math.min(LANE_CALL_TIMEOUT_MS, remainingMs));

  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const raceStop = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      ac.abort();
      reject(new LaneAbortedError("lane model call cancelled"));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      ac.abort();
      reject(
        Date.now() >= deadlineAt
          ? new BudgetExhaustedError("lane time budget exhausted")
          : new Error(`lane model timed out after ${Math.round(timeoutMs / 1000)}s`),
      );
    }, timeoutMs);
  });

  const call = access.complete(
    model,
    { systemPrompt: SYSTEM_PROMPT, messages },
    { maxTokens: LANE_MAX_TOKENS, signal: ac.signal },
  );
  // Observe late settlement cleanly if raceStop wins.
  call.catch(() => undefined);

  try {
    const res = await Promise.race([call, raceStop]);
    if (signal?.aborted || res.stopReason === "aborted") {
      throw new LaneAbortedError("lane model call aborted");
    }
    if (res.stopReason === "error" || res.errorMessage) {
      throw new Error(res.errorMessage ?? "model returned error");
    }
    const text = res.content
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string)
      .join("\n")
      .trim();
    if (!text) throw new Error("model returned empty response");
    return text;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** Try eligible vision models in order, falling back cleanly on non-abort model failures. */
async function askLaneModelChain(
  candidates: EligibleVisionModel[],
  access: ModelAccess,
  messages: unknown[],
  signal: AbortSignal | undefined,
  deadlineAt: number,
): Promise<{ text: string; spec: string }> {
  const errors: string[] = [];
  for (const cand of candidates) {
    if (signal?.aborted) throw new LaneAbortedError("lane model call cancelled");
    if (Date.now() >= deadlineAt) throw new BudgetExhaustedError("lane time budget exhausted");
    try {
      const text = await callOneModel(cand.model, access, messages, signal, deadlineAt);
      return { text, spec: cand.spec };
    } catch (err) {
      if (err instanceof LaneAbortedError || err instanceof BudgetExhaustedError) throw err;
      if (signal?.aborted) throw new LaneAbortedError("lane model call cancelled");
      errors.push(`${cand.spec}: ${(err as Error).message}`);
    }
  }
  throw new Error(`every lane vision model failed (${errors.join("; ")})`);
}

export async function runDiscoveryLane(opts: RunLaneOptions): Promise<LaneResult> {
  const startedAt = Date.now();
  const laneName = `lane-${opts.task.index}`;
  const laneDir = path.join(opts.parentDir, "lanes", laneName);
  const findings: LaneFinding[] = [];
  const screens: string[] = [];
  const blockedActions: LaneBlockedAction[] = [];
  let ds: DiscoverySession | undefined;
  // Default incomplete status: `"done"` is ONLY set when the model explicitly returns op="done".
  let status: LaneStatus = "budget";
  let summary = "";
  let error: string | undefined;
  let chosenSpec: string | undefined;

  const progress = (st: LaneProgressUpdate["status"], note: string, latestScreen?: string) => {
    const usage = ds?.usageCounts() ?? { screens: screens.length, actions: 0, elapsedMin: 0 };
    const screenFile = latestScreen?.split("/")[1];
    opts.onProgress?.({
      lane: laneName,
      index: opts.task.index,
      area: opts.task.area,
      status: st,
      screens: usage.screens,
      maxScreens: opts.task.budget.discoveryScreens,
      actions: usage.actions,
      maxActions: opts.task.budget.discoveryActions,
      findings: findings.length,
      ...(latestScreen ? { latestScreen } : {}),
      ...(screenFile
        ? { latestMedia: `discovery/${opts.parentSessionId}/screens/${screenFile}.jpg` }
        : {}),
      note,
    });
  };

  try {
    if (opts.signal?.aborted) {
      status = "cancelled";
      summary = "Cancelled before launch.";
      return finalize();
    }
    if (Date.now() >= opts.task.deadlineAt) {
      status = "budget";
      summary = "Time budget exhausted before launch.";
      return finalize();
    }

    const candidates = pickVisionModels(opts.modelSpecs, opts.access, opts.registry);
    chosenSpec = candidates[0]?.spec;
    const startUrl = resolveLaneStartUrl(opts.app.baseUrl, opts.task.startUrl);
    progress("running", `opening ${opts.task.area} (${new URL(startUrl).pathname})`);

    try {
      ds = await DiscoverySession.open(
        {
          root: opts.root,
          app: opts.app,
          baseUrl: startUrl,
          viewport: opts.viewport,
          budgets: opts.task.budget,
          deadlineAt: opts.task.deadlineAt,
          ...(opts.storageState ? { storageState: opts.storageState } : {}),
          ...(opts.bus ? { bus: opts.bus } : {}),
          ...(opts.project ? { project: opts.project } : {}),
          ...(opts.callTimeoutSec !== undefined ? { callTimeoutSec: opts.callTimeoutSec } : {}),
          ...(opts.browserLog !== undefined ? { browserLog: opts.browserLog } : {}),
          ...(opts.browserMemoryMb !== undefined ? { browserMemoryMb: opts.browserMemoryMb } : {}),
          ...(opts.settleMaxMs !== undefined ? { settleMaxMs: opts.settleMaxMs } : {}),
          readOnly: true,
          lane: {
            index: opts.task.index,
            parentSessionId: opts.parentSessionId,
            parentDir: opts.parentDir,
            area: opts.task.area,
          },
        },
        opts.signal,
      );
    } catch (openErr) {
      if (openErr instanceof BlockedActionError) {
        blockedActions.push({
          action: "goto",
          reason: openErr.message,
          url: startUrl,
        });
        status = "failed";
        error = openErr.message;
        summary = `Start navigation blocked by origin confinement: ${openErr.message}`;
        return finalize();
      }
      throw openErr;
    }

    if (opts.signal?.aborted) {
      status = "cancelled";
      summary = "Cancelled after opening lane browser.";
      return finalize();
    }

    let currentLook = await ds.look({}, opts.signal);
    screens.push(currentLook.screen);
    progress("running", `look ${currentLook.screen}`, currentLook.screen);

    const maxTurns = Math.min(
      30,
      opts.task.budget.discoveryScreens + opts.task.budget.discoveryActions + 6,
    );
    const history: { role: "user" | "assistant"; content: unknown; timestamp: number }[] = [];
    let lastNote: string | undefined;
    let reachedTurnCap = true;

    for (let turn = 0; turn < maxTurns; turn++) {
      if (opts.signal?.aborted) {
        status = "cancelled";
        reachedTurnCap = false;
        summary =
          summary ||
          `Cancelled after ${screens.length} screen(s) and ${findings.length} finding(s).`;
        break;
      }
      if (Date.now() >= opts.task.deadlineAt) {
        status = "budget";
        reachedTurnCap = false;
        summary =
          summary ||
          `Time budget reached after ${screens.length} screen(s) and ${findings.length} finding(s).`;
        break;
      }
      // Enforce live action budget BEFORE calling the model again (preserving initial-screen analysis when actionsUsed === 0).
      const liveUsage = ds.usageCounts();
      if (liveUsage.actions >= opts.task.budget.discoveryActions) {
        status = "budget";
        reachedTurnCap = false;
        summary =
          summary ||
          `Action budget reached after ${screens.length} screen(s) and ${findings.length} finding(s).`;
        break;
      }

      const liveBudget = ds.budget();
      const userContent = formatLookTurn(
        opts.task,
        currentLook,
        liveBudget,
        findings,
        lastNote,
        opts.briefSummary,
      );
      lastNote = undefined;

      // Keep only compact text summaries for older turns so image tokens stay bounded to the current look.
      const compactHistory = history.slice(-MAX_HISTORY_TURNS * 2);
      const messages = [
        ...compactHistory,
        { role: "user", content: userContent, timestamp: Date.now() },
      ];

      const reply = await askLaneModelChain(
        candidates,
        opts.access,
        messages,
        opts.signal,
        opts.task.deadlineAt,
      );
      chosenSpec = reply.spec;
      let rawReply = reply.text;

      if (opts.signal?.aborted) {
        status = "cancelled";
        reachedTurnCap = false;
        summary =
          summary ||
          `Cancelled after ${screens.length} screen(s) and ${findings.length} finding(s).`;
        break;
      }

      let action: LaneModelAction;
      try {
        action = parseLaneAction(rawReply);
      } catch (parseErr) {
        // Re-check abort and deadline before spending a repair call.
        if (opts.signal?.aborted) {
          status = "cancelled";
          reachedTurnCap = false;
          break;
        }
        if (Date.now() >= opts.task.deadlineAt) {
          status = "budget";
          reachedTurnCap = false;
          break;
        }
        const repairMsgs = [
          ...messages,
          { role: "assistant", content: [{ type: "text", text: rawReply }], timestamp: Date.now() },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Your reply was not valid action JSON (${(parseErr as Error).message}). Reply with ONE valid JSON object only.`,
              },
            ],
            timestamp: Date.now(),
          },
        ];
        const repaired = await askLaneModelChain(
          candidates,
          opts.access,
          repairMsgs,
          opts.signal,
          opts.task.deadlineAt,
        );
        chosenSpec = repaired.spec;
        rawReply = repaired.text;
        action = parseLaneAction(rawReply);
      }

      if (opts.signal?.aborted) {
        status = "cancelled";
        reachedTurnCap = false;
        break;
      }

      history.push(
        {
          role: "user",
          content: [{ type: "text", text: `[screen ${currentLook.screen} @ ${currentLook.url}]` }],
          timestamp: Date.now(),
        },
        {
          role: "assistant",
          content: [{ type: "text", text: rawReply }],
          timestamp: Date.now(),
        },
      );

      if (action.op === "done") {
        status = "done";
        reachedTurnCap = false;
        summary = action.summary;
        break;
      }

      if (action.op === "finding") {
        findings.push({
          kind: action.kind,
          text: action.text,
          screen: currentLook.screen,
          ...(action.suggestion ? { suggestion: action.suggestion } : {}),
        });
        lastNote = `Recorded finding [${action.kind}]. Continue exploring or return op="done".`;
        progress("running", `finding [${action.kind}] (${findings.length})`, currentLook.screen);
        continue;
      }

      if (action.op === "look") {
        try {
          currentLook = await ds.look({}, opts.signal);
          screens.push(currentLook.screen);
          progress("running", `look ${currentLook.screen}`, currentLook.screen);
          continue;
        } catch (lookErr) {
          if (lookErr instanceof BudgetExhaustedError) {
            status = "budget";
            reachedTurnCap = false;
            summary =
              summary ||
              `Budget reached after ${screens.length} screen(s) and ${findings.length} finding(s).`;
            break;
          }
          if (lookErr instanceof BlockedActionError) {
            blockedActions.push({
              action: "look",
              reason: lookErr.message,
              url: currentLook.url,
            });
            status = "budget";
            reachedTurnCap = false;
            summary = `Stopped: ${lookErr.message}`;
            break;
          }
          throw lookErr;
        }
      }

      // op === "act"
      try {
        if (action.step === "goto" && action.url) {
          resolveLaneStartUrl(opts.app.baseUrl, action.url);
        }
        const res = await ds.act(
          {
            action: action.step,
            ...(action.target ? { target: action.target } : {}),
            ...(action.text !== undefined ? { text: action.text } : {}),
            ...(action.submit !== undefined ? { submit: action.submit } : {}),
            ...(action.clear !== undefined ? { clear: action.clear } : {}),
            ...(action.key !== undefined ? { key: action.key } : {}),
            ...(action.dy !== undefined ? { dy: action.dy } : {}),
            ...(action.url !== undefined ? { url: action.url } : {}),
            ...(action.ms !== undefined ? { ms: action.ms } : {}),
          },
          opts.signal,
        );
        if (res.verdict.level === "blocked") {
          blockedActions.push({
            action: action.step,
            ...(action.target ? { target: JSON.stringify(action.target) } : {}),
            reason: res.verdict.reason,
            url: res.url,
          });
          lastNote = `Action blocked (read-only lane): ${res.verdict.reason}. Flagged for serial follow-up; explore other read-only parts or finish.`;
          progress("running", `blocked ${action.step} (read-only)`, currentLook.screen);
          continue;
        }
        if (ds.budget().exhausted) {
          status = "budget";
          reachedTurnCap = false;
          summary =
            summary ||
            `Budget reached after ${screens.length} screen(s) and ${findings.length} finding(s).`;
          break;
        }
        currentLook = await ds.look({}, opts.signal);
        screens.push(currentLook.screen);
        progress("running", `${action.step} → ${currentLook.screen}`, currentLook.screen);
      } catch (actErr) {
        if (actErr instanceof BudgetExhaustedError) {
          status = "budget";
          reachedTurnCap = false;
          summary =
            summary ||
            `Budget reached after ${screens.length} screen(s) and ${findings.length} finding(s).`;
          break;
        }
        if (
          actErr instanceof LaneAbortedError ||
          (actErr instanceof CallStalledError && actErr.aborted) ||
          opts.signal?.aborted
        ) {
          status = "cancelled";
          reachedTurnCap = false;
          summary = summary || "Cancelled during browser action.";
          break;
        }
        const msg = (actErr as Error).message;
        if (actErr instanceof BlockedActionError || /origin|blocked/i.test(msg)) {
          blockedActions.push({
            action: action.step,
            ...(action.target ? { target: JSON.stringify(action.target) } : {}),
            reason: msg,
            url: currentLook.url,
          });
          lastNote = `Action "${action.step}" was blocked: ${msg}. Flagged for serial follow-up; explore other read-only parts or finish.`;
          progress("running", `blocked ${action.step}`, currentLook.screen);
          continue;
        }
        lastNote = `Action "${action.step}" did not succeed: ${msg}. Try a different target from the ARIA digest or finish.`;
      }
    }

    if (reachedTurnCap) {
      status = "budget";
      summary =
        summary ||
        `Reached turn limit (${maxTurns}) after ${screens.length} screen(s) and ${findings.length} finding(s).`;
    } else if (!summary) {
      summary = `Explored ${opts.task.area}: ${screens.length} screen(s), ${findings.length} finding(s).`;
    }
    return finalize();
  } catch (err) {
    if (
      err instanceof LaneAbortedError ||
      (err instanceof CallStalledError && err.aborted) ||
      opts.signal?.aborted
    ) {
      status = "cancelled";
      summary =
        summary || `Cancelled after ${screens.length} screen(s) and ${findings.length} finding(s).`;
    } else if (err instanceof BudgetExhaustedError) {
      status = "budget";
      summary =
        summary ||
        `Budget reached after ${screens.length} screen(s) and ${findings.length} finding(s).`;
    } else {
      status = "failed";
      error = (err as Error).message;
      summary = `Lane failed: ${error}`;
    }
    return finalize();
  } finally {
    await ds?.close().catch(() => undefined);
  }

  function finalize(): LaneResult {
    const verifiedTargets: Record<string, Target> = {};
    if (ds) {
      for (const [k, t] of ds.verified) verifiedTargets[k] = t;
    }
    const usage = ds?.usageCounts() ?? { screens: screens.length, actions: 0, elapsedMin: 0 };
    const result: LaneResult = {
      lane: laneName,
      index: opts.task.index,
      area: opts.task.area,
      status,
      ...(chosenSpec ? { model: chosenSpec } : {}),
      summary,
      screens,
      findings,
      verifiedTargets,
      seenTargets: ds ? [...ds.seen] : [],
      blockedActions,
      actionRecords: ds ? ds.actionRecords() : [],
      spentScreens: usage.screens,
      spentActions: usage.actions,
      durationMs: Math.max(0, Date.now() - startedAt),
      ...(error ? { error } : {}),
      budget: ds
        ? ds.budget()
        : {
            screens: `0/${opts.task.budget.discoveryScreens}`,
            actions: `0/${opts.task.budget.discoveryActions}`,
            minutes: `0.0/${opts.task.budget.discoveryMinutes}`,
            exhausted: false,
          },
    };
    try {
      fs.mkdirSync(laneDir, { recursive: true });
      fs.writeFileSync(
        path.join(laneDir, "result.json"),
        `${JSON.stringify(result, null, 2)}\n`,
        "utf8",
      );
    } catch {
      // ignore disk write issues during cleanup
    }
    progress(status, summary.slice(0, 120), screens.at(-1));
    return result;
  }
}
