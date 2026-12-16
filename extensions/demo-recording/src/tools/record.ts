/**
 * demo_rec_record — record a take of the APPROVED storyboard as a background
 * job (S3). The gate is enforced here, not in the prompt. Progress streams to
 * the panel (take.progress) and pi's footer; the result is reported back into
 * the session when the take finishes.
 */

import fs from "node:fs";
import path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sessionGuardFor } from "../auth/guard.ts";
import { checkBeforeStart } from "../auth/session.ts";
import {
  activeAutopilotLease,
  autoAdvanceStage,
  consumeAutopilotHeal,
  consumeAutopilotTake,
} from "../autopilot/lease.ts";
import { loadPolicy } from "../browser/safety.ts";
import { type TakeLength, measureTake } from "../budget/take.ts";
import { requestHeal } from "../discovery/heal.ts";
import type { Job } from "../jobs.ts";
import { askAboutLength, askAfterFailedTake, askAfterInFlightFixes } from "../question-flow.ts";
import { readFailedTake } from "../recorder/failure.ts";
import { createImproviser, modelAccessFrom } from "../recorder/improvise.ts";
import {
  type InFlightFixRecord,
  createModelFixer,
  serializeBugfixStoryboard,
} from "../recorder/inflight-fix.ts";
import { formatProgress } from "../recorder/progress.ts";
import { type TakeResult, recordTake } from "../recorder/runner.ts";
import { describeTarget } from "../recorder/targets.ts";
import { reportAs } from "../roles.ts";
import type { Runtime } from "../runtime.ts";
import { formatDiff } from "../storyboard/diff.ts";
import { readStoryboard, writeBugfixMeta, writeStoryboard } from "../storyboard/store.ts";
import { firstLine, jobFacts, secs } from "../util/events.ts";
import { briefFieldValue } from "../workdir/brief.ts";
import { type ProjectHandle, appDir } from "../workdir/layout.ts";
import { readState, requireSelected, setPhase } from "../workdir/state.ts";
import { checkWorkers, clearTakeRequest, readTakeRequest } from "../workdir/take-request.ts";
import { result } from "./common.ts";
import { askFirst, notAllowed, spendTarget } from "./spend.ts";
import { listTakes } from "./take.ts";

/** One line of audience/goal context from brief.md for the improviser. */
export function briefContext(brief: string): string | undefined {
  const persona = briefFieldValue(brief, "Persona", ["Audience"]);
  const goal = briefFieldValue(brief, "Goal / key message", ["Goal"]);
  const parts = [persona && `audience: ${persona}`, goal && `goal: ${goal}`].filter(
    (x): x is string => !!x,
  );
  return parts.length ? parts.join("; ").slice(0, 300) : undefined;
}

export function takeSummary(take: TakeResult, version: number): string {
  const marks = take.events
    .filter((e) => e.mark)
    .map((e) => `  ${e.mark} @ ${(e.t / 1000).toFixed(2)}s (${e.scene})`);
  const alerts = take.events.filter((e) => e.type === "alert" && e.data?.level === "error");
  const idle = take.events.filter((e) => e.type === "idle-start").length;
  const improvised = take.events.filter((e) => e.type === "type-start" && e.data?.improvised);
  const resumes = take.segments.filter((s) => s.resumedAfter);
  return [
    `Recorded ${take.takeId} of storyboard v${version}: ${(take.durationMs / 1000).toFixed(1)} s, ${take.capture.frames} frames (${take.capture.width}x${take.capture.height})${take.parallel ? ` · ${take.parallel.workers} workers (~${take.parallel.speedup.toFixed(1)}× capture speedup)` : ""}.`,
    `scenes: ${take.scenes.map((s) => `${s.id} ${(s.start / 1000).toFixed(1)}–${(s.end / 1000).toFixed(1)}s`).join(", ")}`,
    `marks:\n${marks.join("\n") || "  (none)"}`,
    improvised.length
      ? `improvised inputs: ${improvised.map((e) => `"${e.data?.text}" (${e.scene}, ${e.data?.source})`).join("; ")}`
      : "",
    resumes.length
      ? `resumed ${resumes.length}×: ${resumes.map((s) => `${s.resumedAfter?.scene} after "${s.resumedAfter?.error}"`).join("; ")}`
      : "",
    idle ? `loading/dead-time ranges: ${idle} (cut in the edit later)` : "",
    alerts.length
      ? `⚠ error toasts during the take: ${alerts.map((e) => `"${e.data?.text}" @ ${(e.t / 1000).toFixed(1)}s`).join("; ")}`
      : "",
    `files: ${take.takeDir} (raw.mp4, events.jsonl, frames/)`,
    "Voice-over and editing arrive in S4.",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * A take that did not complete. The Director is told QUIETLY (a note for its next turn, never a turn of its own): a failure is the user's to decide on, and a Director
 * that is woken goes looking for a fix by itself (it reopened discovery). A failed take (not a cancelled one) asks the user what now.
 */
export function takeEnded(
  rt: Runtime,
  p: ProjectHandle,
  version: number,
  status: string,
  error: string | undefined,
): void {
  const take = listTakes(p.dir).at(-1);
  if (status === "failed" && take) {
    const sb = readStoryboard(p.dir, version)?.storyboard;
    const f = readFailedTake(p.dir, take.id, sb);
    if (f) {
      rt.tellAgent(
        `${reportAs("Operator")} Recording failed (${f.take}): ${f.words}.${f.verdict ? ` Diagnosis: ${f.verdict}.` : ""} Evidence: takes/${f.take} (take.json, attempts.jsonl${f.diagnostics.length ? `, ${f.diagnostics.at(-1)}/README.txt` : ""}). The user decides what happens next (a recommendation on the scene, or nothing): do NOT start a discovery or a new take, and do not edit the storyboard, until they ask you to.`,
      );
      askAfterFailedTake(rt, f.take, f.words);
      return;
    }
  }
  rt.tellAgent(
    `${reportAs("Operator")} Recording ${status}${error ? `: ${firstLine(error)}` : ""}. Nothing is started by itself: the user decides what happens next.`,
  );
}

/** The take's length, in a line for the Director and the user. */
export function lengthLine(l: TakeLength): string {
  const sec = (ms: number) =>
    `${Math.floor(ms / 60_000)}:${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}`;
  return `length: raw ${sec(l.rawMs)}${l.cutMs ? `, less ${sec(l.cutMs)} of loading the edit cuts` : ""}${l.titleMs ? `, plus a ${sec(l.titleMs)} title card` : ""}: ${l.words ?? `final about ${sec(l.finalMs)} (the brief has no target length)`}${l.thinScenes?.length ? `; short of their time even with the holds: ${l.thinScenes.map((t) => `${t.id} (${sec(t.shortMs)})`).join(", ")}` : ""}`;
}

/**
 * Persist an unapproved bugfix storyboard draft `v(N+1)` when a take applied minor in-flight fixes
 * (item 29, R4-8, D-R4-29-6), link `take.json` to it so nothing is auto-approved, publish events,
 * and ask the Operator's follow-up question. Returns the new bugfix version (or undefined if no fixes).
 */
export function finalizeInFlightFixes(
  rt: Runtime,
  p: ProjectHandle,
  baseVersion: number,
  take: Pick<TakeResult, "takeId" | "takeDir" | "inFlightFixes" | "patchedStoryboard">,
  opts: { askUser?: boolean } = {},
): { bugfixVersion: number; summary: string } | undefined {
  const fixes = take.inFlightFixes;
  if (!fixes?.length || !take.patchedStoryboard) return undefined;
  const yaml = serializeBugfixStoryboard(take.patchedStoryboard, baseVersion, take.takeId, fixes);
  const written = writeStoryboard(p.dir, yaml);
  writeBugfixMeta(p.dir, written.version, {
    fromVersion: baseVersion,
    take: take.takeId,
    at: new Date().toISOString(),
    fixes,
  });
  const metaFile = path.join(take.takeDir, "take.json");
  try {
    const meta = JSON.parse(fs.readFileSync(metaFile, "utf8")) as Record<string, unknown>;
    meta.storyboardVersion = written.version;
    meta.baseStoryboardVersion = baseVersion;
    meta.bugfixStoryboardVersion = written.version;
    meta.inFlightFixes = fixes;
    fs.writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
  } catch {
    // take.json missing only in synthetic tests
  }
  const lines = fixes.map(
    (fx: InFlightFixRecord) =>
      `${fx.scene} step ${fx.step + 1} (${fx.stepDo}): ${describeTarget(fx.fromTarget)} → ${fx.prepClick ? `[click ${describeTarget(fx.prepClick)}] ` : ""}${describeTarget(fx.toTarget)} (${fx.mode})`,
  );
  rt.bus.publish(
    "storyboard.written",
    {
      version: written.version,
      by: "engine",
      bugfixFrom: baseVersion,
      take: take.takeId,
      scenes: written.storyboard.scenes.length,
      ...(written.diff ? { diff: written.diff } : {}),
      message: `bugfix storyboard v${written.version} (from v${baseVersion} during ${take.takeId}${written.diff ? ` · ${formatDiff(written.diff)}` : ""})`,
    },
    p.slug,
  );
  rt.bus.publish(
    "take.inflight-fixed",
    {
      take: take.takeId,
      fromVersion: baseVersion,
      bugfixVersion: written.version,
      fixes: fixes.length,
      message: `${take.takeId} applied ${fixes.length} minor in-flight fix${fixes.length === 1 ? "" : "es"} → bugfix storyboard v${written.version} (unapproved; review before approving)`,
    },
    p.slug,
  );
  if (opts.askUser !== false) {
    askAfterInFlightFixes(rt, take.takeId, baseVersion, written.version, fixes);
  }
  return {
    bugfixVersion: written.version,
    summary: `⚠ In-flight bugfixes (${fixes.length}): created unapproved bugfix storyboard v${written.version} from v${baseVersion}:\n- ${lines.join("\n- ")}`,
  };
}

export function registerRecordTool(pi: ExtensionAPI, rt: Runtime): void {
  pi.registerTool({
    name: "demo_rec_record",
    label: "Demo record take",
    description:
      "Record one continuous take of the APPROVED storyboard in the background (headless, human-like cursor and typing, live improvised inputs, " +
      "auto-retry/resume of failing scenes). action start returns immediately — progress shows in the panel and footer, and you get a message " +
      "with the result (duration, scene spans, mark timestamps, improvised inputs, error toasts) when it finishes. status/cancel manage the job. " +
      "Refuses unless the user approved a storyboard version in the panel.",
    parameters: Type.Object({
      action: Type.Optional(
        StringEnum(["start", "status", "cancel"] as const, { description: "default start" }),
      ),
      headed: Type.Optional(
        Type.Boolean({
          description:
            "Show the browser window while recording (default headless, or what the user chose when requesting the take)",
        }),
      ),
      seed: Type.Optional(Type.Number({ description: "RNG seed for reproducible motion/typing" })),
      storyboard: Type.Optional(
        Type.Number({
          description:
            "storyboard version to record (default: the working line's; must be accepted)",
        }),
      ),
      workers: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 4,
          description:
            "Opt-in parallel recording workers for independent scenes (1–4; default from recording.workers config; auto-falls back to 1 when headed)",
        }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      rt.bindUi(ctx?.ui);
      const action = params.action ?? "start";
      if (action === "status") {
        const j = rt.jobs.latest("record");
        if (!j) return result("no recording job in this session");
        const p = j.progress
          ? `\n${formatProgress(j.progress as Parameters<typeof formatProgress>[0])}`
          : "";
        return result(`${j.id}: ${j.status}${j.error ? ` — ${j.error}` : ""}${p}`);
      }
      if (action === "cancel") {
        const j = rt.jobs.cancel();
        return result(j ? `cancelling ${j.id}` : "no recording running");
      }

      const p = rt.requireProject();
      const state = readState(p.dir) ?? p.state;
      const version = requireSelected(p.dir, state, "storyboard", params.storyboard);
      const sb = readStoryboard(p.dir, version);
      if (!sb) throw new Error(`approved storyboard v${version} is missing on disk`);
      const cfg = rt.getConfig();
      const explicitWorkers = checkWorkers(params.workers);
      const initialReq = readTakeRequest(p.dir, version);
      // Validate request-supplied workers up front (before phase/grant side effects).
      checkWorkers(initialReq?.workers);
      if (rt.jobs.running("record")) throw new Error("a recording is already running");
      const target = spendTarget("take", version);
      const startLease = rt.grants.has("take", p.slug, target)
        ? undefined
        : activeAutopilotLease(p.dir, p.slug);
      const autopilotLeaseId = startLease?.id;
      if (!rt.grants.has("take", p.slug, target) && !startLease) {
        const improvise = sb.storyboard.scenes.reduce(
          (n, s) => n + s.steps.filter((st) => st.do === "improvise").length,
          0,
        );
        return askFirst(
          rt,
          "take",
          target,
          `record a new take of storyboard v${version} (${sb.storyboard.scenes.length} scene(s)${improvise ? `, ${improvise} live input(s) from ${cfg.improvise.models.join(" → ")}` : ""})`,
        );
      }
      await rt.closeDiscovery(); // discovery and recording never share a browser
      const statePath = path.join(appDir(cfg.root, p.app.slug), "auth", "state.json");
      // a saved login that has expired stops the start, with what to do (S7) — unconditional even under Autopilot!
      const login = await checkBeforeStart({ root: cfg.root, app: p.app });
      if (!login.ok) {
        // ONLY revoke the Autopilot lease when THIS recording was authorized by that exact lease (never on manual takes!).
        if (autopilotLeaseId) {
          rt.blockAutopilot(p.dir, p.slug, `login expired: ${login.message}`, autopilotLeaseId);
        }
        rt.bus.publish("auth.expired", { app: p.app.slug, message: login.message }, p.slug);
        throw new Error(login.message);
      }
      const registry = (
        ctx as { modelRegistry?: Parameters<typeof modelAccessFrom>[0] } | undefined
      )?.modelRegistry;
      const needsModel = sb.storyboard.scenes.some((s) =>
        s.steps.some((st) => st.do === "improvise" && !st.fallback),
      );
      const access = registry ? modelAccessFrom(registry) : undefined;
      const improviser = access
        ? createImproviser(access, cfg.improvise.models, cfg.improvise.timeoutMs)
        : undefined;
      const modelFixer = access ? createModelFixer(access, cfg.improvise.models) : undefined;
      const policy = loadPolicy(appDir(cfg.root, p.app.slug));
      if (needsModel && !improviser)
        throw new Error(
          "this storyboard has improvise steps without a fallback, but no model registry is available",
        );
      const brief = fs.existsSync(path.join(p.dir, "brief.md"))
        ? fs.readFileSync(path.join(p.dir, "brief.md"), "utf8")
        : "";
      const context = briefContext(brief);
      const latest = readStoryboard(p.dir);
      // Re-check take-request immediately before consuming the grant: if a newer /api/rerecord arrived
      // (either writing newer settings or clearing an earlier override to default serial) during async
      // discovery/login checks, do not consume its grant or overwrite its settings.
      const latestReq = readTakeRequest(p.dir, version);
      if (latestReq?.at !== initialReq?.at) {
        throw new Error(
          "a newer take request arrived while preparing to record — retry demo_rec_record to use the latest settings",
        );
      }
      const requestedWorkers =
        explicitWorkers ?? checkWorkers(latestReq?.workers) ?? cfg.recording.workers;
      if (["brief", "discovery", "storyboard-review"].includes(state.phase))
        setPhase(p.dir, "recording");

      if (autopilotLeaseId) {
        const consumed = consumeAutopilotTake(p.dir, p.slug, {
          expectedLeaseId: autopilotLeaseId,
        });
        if (!consumed.ok) throw notAllowed("take", target);
      } else if (!rt.grants.consume("take", p.slug, target)) {
        throw notAllowed("take", target);
      }
      // the Recording tab's "show the browser window" & "workers" reach the take even when the Director does not pass them on
      const headed = params.headed ?? latestReq?.headed ?? false;
      clearTakeRequest(p.dir);
      const leaseSig = startLease ? rt.autopilotSignal(startLease, p.dir) : undefined;
      const job = rt.jobs.start<TakeResult>(
        "record",
        p.slug,
        (signal, j) => {
          const linked = leaseSig ? AbortSignal.any([signal, leaseSig]) : signal;
          return recordTake({
            projectDir: p.dir,
            storyboard: sb.storyboard,
            storyboardVersion: version,
            baseUrl: p.app.baseUrl,
            viewport: cfg.viewport,
            fps: cfg.fps,
            capture: cfg.capture,
            signal: linked,
            workers: requestedWorkers,
            onNotice: (message) => {
              rt.bus.publish("take.progress", { job: j.id, message }, p.slug);
            },
            maxRetriesPerScene: cfg.recording.maxRetriesPerScene,
            stepDeadlineMinMs: cfg.recording.stepDeadlineMinSec * 1000,
            maxStalls: cfg.recording.maxStalls,
            maxInFlightFixes: cfg.recording.maxInFlightFixes,
            settleMaxMs: cfg.recording.settleMaxMs,
            policy,
            enforceSafety: Boolean(autopilotLeaseId),
            ...(modelFixer ? { modelFixer } : {}),
            browserMemoryMb: cfg.recording.browserMemoryMb,
            onDiagnosis: (d) => {
              const facts = {
                kind: d.kind,
                ...(d.scene ? { scene: d.scene } : {}),
                ...(d.step !== undefined ? { step: d.step } : {}),
                dir: d.dir,
                verdict: d.verdict,
              };
              if (d.kind === "stalled")
                rt.bus.publish("take.stalled", { ...facts, message: d.message }, p.slug);
              else rt.bus.publish("take.diagnosed", { ...facts, message: d.message }, p.slug);
            },
            typoRate: cfg.recording.typoRate,
            keepFrames: cfg.recording.keepFrames,
            hesitateMs: cfg.improvise.hesitateMs,
            ...(improviser ? { improviser } : {}),
            ...(context ? { improviseContext: context } : {}),
            ...(headed ? { headed: true } : {}),
            ...(params.seed !== undefined ? { seed: params.seed } : {}),
            ...(fs.existsSync(statePath)
              ? {
                  storageState: statePath,
                  sessionGuard: sessionGuardFor(rt, p, linked, {
                    ...(autopilotLeaseId ? { autopilotLeaseId } : {}),
                  }),
                }
              : {}),
            onEvent: (e) =>
              rt.bus.publish(
                "take.event",
                {
                  message: `${e.type}${e.mark ? ` @${e.mark}` : ""}${e.scene ? ` · ${e.scene}` : ""} · ${(e.t / 1000).toFixed(2)} s`,
                  type: e.type,
                  t: e.t,
                  ...(e.scene ? { scene: e.scene } : {}),
                  ...(e.step !== undefined ? { step: e.step } : {}),
                  ...(e.mark ? { mark: e.mark } : {}),
                  ...(e.box ? { box: e.box } : {}),
                  ...(e.data ? { detail: e.data } : {}),
                },
                p.slug,
              ),
            onProgress: (snap) => {
              j.progress = snap;
              rt.bus.publish(
                "take.progress",
                { progress: snap, message: formatProgress(snap) },
                p.slug,
              );
            },
          });
        },
        (j: Job<TakeResult>) => {
          rt.bus.publish(
            "take.finished",
            {
              ...jobFacts(j),
              storyboard: version,
              message: j.result
                ? `${j.result.takeId} recorded · ${secs(j.result.durationMs)} · ${j.result.scenes.length} scene(s)${j.result.segments.length > 1 ? ` · ${j.result.segments.length - 1} resume(s)` : ""}`
                : `recording ${j.status}: ${firstLine(j.error ?? "")}`,
              ...(j.result
                ? {
                    take: j.result.takeId,
                    lengthMs: j.result.durationMs,
                    scenes: j.result.scenes.map((sc) => ({
                      id: sc.id,
                      title: sc.title,
                      ms: sc.end - sc.start,
                    })),
                    resumes: j.result.segments
                      .filter((g) => g.resumedAfter)
                      .map((g) => g.resumedAfter),
                    capture: j.result.capture,
                  }
                : {}),
            },
            p.slug,
          );
          if (j.result) {
            // Only apply Autopilot auto-approval if THIS job was authorized by that exact still-active lease!
            const matchingLease = autopilotLeaseId
              ? activeAutopilotLease(p.dir, p.slug, new Date(), autopilotLeaseId)
              : undefined;
            const bugfix = finalizeInFlightFixes(rt, p, version, j.result, {
              askUser: !matchingLease,
            });
            const effectiveVersion = bugfix?.bugfixVersion ?? version;
            let length: TakeLength | undefined;
            try {
              length = measureTake(p.dir, rt.getConfig(), j.result);
            } catch {
              length = undefined;
            }
            const miss = length?.verdict === "short" || length?.verdict === "long";
            let apNote = "";
            if (matchingLease) {
              if (bugfix) {
                autoAdvanceStage(p.dir, p.slug, "storyboard", bugfix.bugfixVersion, {
                  expectedLeaseId: matchingLease.id,
                });
              }
              const takeNum = Number(j.result.takeId.replace(/^take-/, ""));
              if (Number.isInteger(takeNum) && takeNum >= 1) {
                const adv = autoAdvanceStage(p.dir, p.slug, "recording", takeNum, {
                  expectedLeaseId: matchingLease.id,
                });
                if (adv.advanced) {
                  rt.bus.publish(
                    "autopilot.step",
                    {
                      lease: matchingLease.id,
                      stage: "recording",
                      version: takeNum,
                      message: `autopilot: auto-approved ${j.result.takeId}${bugfix ? ` (+ bugfix storyboard v${bugfix.bugfixVersion})` : ""}`,
                    },
                    p.slug,
                  );
                  apNote = `\nAutopilot lease ${matchingLease.id}: auto-approved ${j.result.takeId}${bugfix ? ` (and bugfix storyboard v${bugfix.bugfixVersion})` : ""}. Proceed directly to take analysis and voice-over.`;
                }
              }
            }
            const msg = `${reportAs("Operator")} ${takeSummary(j.result, effectiveVersion)}${length ? `\n${lengthLine(length)}` : ""}${apNote || `${bugfix ? `\n${bugfix.summary}\nThe user is asked whether to review & approve bugfix storyboard v${bugfix.bugfixVersion} or re-run discovery for a deeper fix. Do NOT propose this take, write its voice-over, or start discovery until they answer.` : ""}${miss ? "\nThe take MISSES the length budget: the user is asked (accept it, extend the storyboard, or record again). Do not propose this take or write its voice-over until they answer." : ""}`}`;
            if (apNote) rt.reportToAgent(msg);
            else if (bugfix) rt.tellAgent(msg);
            else rt.reportToAgent(msg);
            if (!apNote && miss && length && !bugfix) askAboutLength(rt, j.result.takeId, length);
          } else {
            const matchingLease = autopilotLeaseId
              ? activeAutopilotLease(p.dir, p.slug, new Date(), autopilotLeaseId)
              : undefined;
            const errStr = String(j.error ?? "");
            const isSafetyOrAuth = /safety blocked|login|session expired|logged out/i.test(errStr);
            if (matchingLease && isSafetyOrAuth) {
              rt.blockAutopilot(p.dir, p.slug, firstLine(errStr), matchingLease.id);
              takeEnded(rt, p, version, j.status, j.error);
            } else if (matchingLease && j.status === "failed") {
              const latestTake = listTakes(p.dir).at(-1);
              const failedRec = latestTake ? readFailedTake(p.dir, latestTake.id) : undefined;
              const repairable =
                failedRec !== undefined &&
                (failedRec.failure.kind === "retries" ||
                  failedRec.failure.kind === "stalls" ||
                  failedRec.failure.kind === "no-resume");
              const heal = repairable
                ? consumeAutopilotHeal(p.dir, p.slug, { expectedLeaseId: matchingLease.id })
                : undefined;
              if (heal?.ok && latestTake) {
                rt.bus.publish(
                  "autopilot.step",
                  {
                    lease: matchingLease.id,
                    stage: "recording",
                    message: `autopilot: starting bounded heal ${heal.lease.counters.autoHeals}/${heal.lease.maxAutoHeals} for ${latestTake.id}`,
                  },
                  p.slug,
                );
                try {
                  requestHeal(rt, {
                    take: latestTake.id,
                    text: `Autopilot bounded repair (${heal.lease.counters.autoHeals}/${heal.lease.maxAutoHeals}) — fix the failing step and resume recording.`,
                    by: "chat",
                    autopilot: {
                      leaseId: matchingLease.id,
                      attempt: heal.lease.counters.autoHeals,
                      maxAttempts: heal.lease.maxAutoHeals,
                    },
                  });
                } catch {
                  takeEnded(rt, p, version, j.status, j.error);
                }
              } else {
                if (!repairable) {
                  rt.blockAutopilot(
                    p.dir,
                    p.slug,
                    `non-repairable recording failure: ${firstLine(errStr)}`,
                    matchingLease.id,
                  );
                } else if (heal && !heal.ok) {
                  rt.abortAutopilot(matchingLease.id);
                  rt.bus.publish(
                    "autopilot.stopped",
                    {
                      lease: matchingLease.id,
                      status: "blocked",
                      message: `autopilot paused: ${heal.reason}`,
                    },
                    p.slug,
                  );
                }
                takeEnded(rt, p, version, j.status, j.error);
              }
            } else {
              takeEnded(rt, p, version, j.status, j.error);
            }
          }
        },
      );
      rt.bus.publish(
        "take.started",
        {
          job: job.id,
          version,
          url: p.app.baseUrl,
          ...(headed ? { headed: true } : {}),
          message: `recording storyboard v${version} on ${p.app.baseUrl}${headed ? " (in a visible window)" : ""}`,
        },
        p.slug,
      );
      return result(
        [
          `Recording started (${job.id}) for storyboard v${version}${latest && latest.version !== version ? ` — note: latest is v${latest.version}, but only v${version} is approved` : ""}.`,
          "Progress is in the panel's Live tab and the footer. You'll receive a [demo-recording] message with the result — don't poll.",
        ].join("\n"),
        { job: job.id },
      );
    },
  });
}
