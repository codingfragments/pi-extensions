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
import { type ModelAccess, type ModelLike, parseModelSpec } from "../recorder/improvise.ts";
import type { Target } from "../storyboard/types.ts";
import { AGENT_KINDS } from "../workdir/findings.ts";
import type { AppInfo } from "../workdir/layout.ts";
import type { LogRecord } from "./measure.ts";
import {
  type ActParams,
  type Budget,
  type DiscoveryBudgets,
  DiscoverySession,
  type LookResult,
} from "./session.ts";

export interface LaneTask {
  index: number;
  area: string;
  goal: string;
  startUrl?: string;
  routes?: string[];
  budget: DiscoveryBudgets;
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

/** Pick the first available vision-capable model from candidate specs. */
export function pickVisionModel(
  specs: string[],
  access: ModelAccess,
): { spec: string; model: ModelLike } {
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
    if (!model.input?.includes("image")) {
      tried.push(`${spec} (no image input)`);
      continue;
    }
    return { spec, model };
  }
  throw new Error(
    `parallel discovery lanes require a vision-capable model; none available (${tried.join(", ") || "no candidate models configured"})`,
  );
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
    `Budget: screens ${look.budget.screens}, actions ${look.budget.actions}, minutes ${look.budget.minutes}`,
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

async function askLaneModel(
  model: ModelLike,
  access: ModelAccess,
  messages: unknown[],
  signal?: AbortSignal,
): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), LANE_CALL_TIMEOUT_MS);
  const onAbort = () => ac.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await access.complete(
      model,
      { systemPrompt: SYSTEM_PROMPT, messages },
      { maxTokens: LANE_MAX_TOKENS, signal: ac.signal },
    );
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
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function runDiscoveryLane(opts: RunLaneOptions): Promise<LaneResult> {
  const startedAt = Date.now();
  const laneName = `lane-${opts.task.index}`;
  const laneDir = path.join(opts.parentDir, "lanes", laneName);
  const findings: LaneFinding[] = [];
  const screens: string[] = [];
  const blockedActions: LaneBlockedAction[] = [];
  let ds: DiscoverySession | undefined;
  let status: LaneStatus = "done";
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

    const picked = pickVisionModel(opts.modelSpecs, opts.access);
    chosenSpec = picked.spec;
    const startUrl = resolveLaneStartUrl(opts.app.baseUrl, opts.task.startUrl);
    progress("running", `opening ${opts.task.area} (${new URL(startUrl).pathname})`);

    ds = await DiscoverySession.open({
      root: opts.root,
      app: opts.app,
      baseUrl: startUrl,
      viewport: opts.viewport,
      budgets: opts.task.budget,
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
    });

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

    for (let turn = 0; turn < maxTurns; turn++) {
      if (opts.signal?.aborted) {
        status = "cancelled";
        summary =
          summary ||
          `Cancelled after ${screens.length} screen(s) and ${findings.length} finding(s).`;
        break;
      }
      if (currentLook.budget.exhausted) {
        status = "budget";
        summary =
          summary ||
          `Budget reached after ${screens.length} screen(s) and ${findings.length} finding(s).`;
        break;
      }

      const userContent = formatLookTurn(
        opts.task,
        currentLook,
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

      let rawReply = await askLaneModel(picked.model, opts.access, messages, opts.signal);
      let action: LaneModelAction;
      try {
        action = parseLaneAction(rawReply);
      } catch (parseErr) {
        // 1-shot malformed-JSON repair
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
        rawReply = await askLaneModel(picked.model, opts.access, repairMsgs, opts.signal);
        action = parseLaneAction(rawReply);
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
        currentLook = await ds.look({}, opts.signal);
        screens.push(currentLook.screen);
        progress("running", `look ${currentLook.screen}`, currentLook.screen);
        continue;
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
          summary =
            summary ||
            `Budget reached after ${screens.length} screen(s) and ${findings.length} finding(s).`;
          break;
        }
        currentLook = await ds.look({}, opts.signal);
        screens.push(currentLook.screen);
        progress("running", `${action.step} → ${currentLook.screen}`, currentLook.screen);
      } catch (actErr) {
        const msg = (actErr as Error).message;
        if (opts.signal?.aborted) {
          status = "cancelled";
          summary = summary || "Cancelled during browser action.";
          break;
        }
        if (/blocked/i.test(msg)) {
          blockedActions.push({
            action: action.step,
            ...(action.target ? { target: JSON.stringify(action.target) } : {}),
            reason: msg,
            url: currentLook.url,
          });
        }
        lastNote = `Action "${action.step}" did not succeed: ${msg}. Try a different target from the ARIA digest or finish.`;
      }
    }

    if (!summary) {
      summary = `Explored ${opts.task.area}: ${screens.length} screen(s), ${findings.length} finding(s).`;
    }
    return finalize();
  } catch (err) {
    if (opts.signal?.aborted) {
      status = "cancelled";
      summary =
        summary || `Cancelled after ${screens.length} screen(s) and ${findings.length} finding(s).`;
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
