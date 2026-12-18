/**
 * Panel routes for the control room (S5 part 4, D39): stage lineage for every
 * tab header, the Recording tab (takes per storyboard version), approval dry
 * runs (cascade warning before approving), re-record requests, and the live
 * frame of a running take for the Activity drawer's preview.
 */

import fs from "node:fs";
import path from "node:path";
import { reviewScenes } from "../analysis/review.ts";
import { readAnalysis } from "../analysis/take.ts";
import { compareVersions } from "../compare/facts.ts";
import { readManualTakeCuts } from "../presenter/recorder.ts";
import { listFixSets } from "../qa/fixes.ts";
import { answerQuestion, readQuestions } from "../questions.ts";
import { type FailedTake, readFailedTake, recommendationDraft } from "../recorder/failure.ts";
import {
  addNote,
  deleteNote,
  editNote,
  formatNotes,
  markSent,
  openNotes,
  readNotes,
  restoreNote,
} from "../recording/notes.ts";
import { dirBytes } from "../render/store.ts";
import { PANEL_PREFIX } from "../roles.ts";
import { readStoryboard } from "../storyboard/store.ts";
import { listTakes } from "../tools/take.ts";
import { listFindings } from "../workdir/findings.ts";
import { recordInput } from "../workdir/inputs.ts";
import type { ProjectHandle } from "../workdir/layout.ts";
import {
  PARENT,
  STAGE_LABEL,
  type Stage,
  acceptedVersions,
  formatLine,
  isAccepted,
  isStage,
  isUsable,
  nextStep,
  orphanReason,
  orphansIfUnaccepted,
  parentOf,
  stageStatus,
  takeNumber,
  versionLabel,
} from "../workdir/stages.ts";
import { readState, selectStage, unacceptStage } from "../workdir/state.ts";
import { checkWorkers, clearTakeRequest, writeTakeRequest } from "../workdir/take-request.ts";
import { recordHighWater } from "../workdir/versioning.ts";
import type { GetRoute, PostRoute } from "./server.ts";

export interface StageRouteDeps {
  activeProject: () => ProjectHandle | undefined;
  notifyAgent: (text: string) => void;
  /** Note for the agent's next turn without starting one. */
  tellAgent: (text: string) => void;
  publish: (type: string, data: Record<string, unknown>, project?: string) => void;
  /** Is a recording job running right now (then the newest unfinished take is the one being recorded, not an interrupted one)? */
  recording?: () => boolean;
  /** Exact take id currently starting, recording, or finalizing (e.g. Live Presenter manual take). */
  activeTakeId?: () => string | undefined;
  /** Default parallel recording workers from Config (`recording.workers`, 1..4). */
  defaultWorkers?: () => number;
  /** The user just confirmed a spend in the panel (P1a): allow exactly that. Absent in tests that don't need it. */
  grant?: (kind: "tts" | "take", project: string, target: string) => void;
}

/**
 * What happened to a take, in one word: `complete`; `recording` while a recording job runs on it; `interrupted` when it never finished and nothing records it any more
 * (pi was closed or the browser hung: its take.json still says "recording" or "captured"); `failed`; `cancelled`.
 */
const DISCARDABLE_STATUSES = new Set([
  "recording",
  "captured",
  "finalizing",
  "failed",
  "cancelled",
]);

export function runState(
  status: string | undefined,
  beingRecorded: boolean,
): "complete" | "recording" | "interrupted" | "failed" | "cancelled" {
  if (status === "ok" || status === undefined) return "complete";
  if (status === "failed") return "failed";
  if (status === "cancelled") return "cancelled";
  return beingRecorded ? "recording" : "interrupted";
}

/**
 * Permanently remove an unfinished take (`interrupted`, `failed`, or `cancelled`) from disk (Item 35, R3-16).
 *
 * Safety invariants (fail-closed):
 * - Refuses while ANY recording job is active (`recordingActive` or `beingRecorded`).
 * - Requires a valid `take.json` whose status is explicitly recognized as unfinished (`recording`, `captured`, `failed`, `cancelled`) and whose `take` field (if set) matches `takeId`.
 * - Refuses completed, accepted, or production-line takes.
 * - Verifies `expectedStartedAt` when provided so stale dialogs cannot delete a replaced take.
 * - Refuses deleting unsent saved recommendations/notes unless `confirmLoseNotes: true`.
 * - Records a monotonic high-water mark so the discarded take ID is never reused.
 */
export function discardUnfinishedTake(
  projectDir: string,
  takeId: string,
  opts: {
    beingRecorded?: boolean;
    recordingActive?: boolean;
    expectedStartedAt?: string | null;
    confirmLoseNotes?: boolean;
  } = {},
): {
  discarded: string;
  state: "interrupted" | "failed" | "cancelled";
  freedBytes: number;
  discardedNotes: number;
} {
  if (!/^take-\d{3,}$/.test(takeId)) {
    throw new Error(`invalid take id "${takeId}"`);
  }
  if (opts.recordingActive || opts.beingRecorded) {
    throw new Error(`cannot discard ${takeId} while a recording is running — stop it first`);
  }
  const takesRoot = path.resolve(projectDir, "takes");
  const takeDir = path.resolve(takesRoot, takeId);
  if (!takeDir.startsWith(takesRoot + path.sep) || !fs.existsSync(takeDir)) {
    throw new Error(`${takeId} does not exist`);
  }
  const metaFile = path.join(takeDir, "take.json");
  if (!fs.existsSync(metaFile)) {
    throw new Error(`${takeId} has no take.json metadata — inspect takes/${takeId}/ manually`);
  }
  let meta: { take?: string; status?: string; startedAt?: string };
  try {
    const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    meta = parsed as { take?: string; status?: string; startedAt?: string };
  } catch {
    throw new Error(`${takeId} has damaged take.json metadata — inspect takes/${takeId}/ manually`);
  }
  if (meta.take !== undefined && meta.take !== takeId) {
    throw new Error(`${takeId} metadata mismatch (take.json says "${meta.take}")`);
  }
  if (opts.expectedStartedAt !== undefined) {
    const actualStartedAt = meta.startedAt ?? null;
    if (actualStartedAt !== opts.expectedStartedAt) {
      throw new Error(`${takeId} changed since confirmation — refresh and try again`);
    }
  }
  const version = Number(takeId.slice(5));
  const pState = readState(projectDir);
  if (pState?.accepted.recording?.[String(version)] || pState?.line.recording === version) {
    throw new Error(`${takeId} is approved or in the production line and cannot be discarded`);
  }
  if (meta.status === "ok" || meta.status === undefined) {
    throw new Error(`${takeId} is complete — only unfinished takes can be discarded`);
  }
  if (!DISCARDABLE_STATUSES.has(meta.status)) {
    throw new Error(
      `${takeId} has unrecognized status "${meta.status}" — inspect takes/${takeId}/ manually`,
    );
  }
  const state = runState(meta.status, false) as "interrupted" | "failed" | "cancelled";
  const openNotes = readNotes(projectDir, takeId).filter((n) => !n.sent).length;
  if (openNotes > 0 && opts.confirmLoseNotes !== true) {
    throw new Error(
      `${takeId} has ${openNotes} unsent recommendation/note(s) — confirm losing them to discard`,
    );
  }
  const freedBytes = dirBytes(takeDir);
  recordHighWater(takesRoot, version);
  fs.rmSync(takeDir, { recursive: true, force: true });
  return { discarded: takeId, state, freedBytes, discardedNotes: openNotes };
}

/** Project-relative path for media URLs (`/media/project/<rel>`). */
const rel = (projectDir: string, file: string) =>
  path.relative(projectDir, file).split(path.sep).join("/");

/**
 * Analysis files store absolute paths; if the project was moved or copied
 * they point at the old place. Re-anchor anything under `takes/` onto this
 * project. Undefined when the file can't be found.
 */
export function localize(projectDir: string, file: string): string | undefined {
  const inside = path.resolve(file).startsWith(path.resolve(projectDir) + path.sep);
  if (inside && fs.existsSync(file)) return file;
  const parts = file.split(/[\\/]/);
  const i = parts.lastIndexOf("takes");
  if (i < 0) return undefined;
  const moved = path.join(projectDir, ...parts.slice(i));
  return fs.existsSync(moved) ? moved : undefined;
}

function hasRender(projectDir: string): boolean {
  const out = path.join(projectDir, "out");
  if (!fs.existsSync(out)) return false;
  return fs.readdirSync(out).some((d) => {
    const dir = path.join(out, d);
    if (!/^edit-v\d+$|^render-v\d+$/.test(d) || !fs.statSync(dir).isDirectory()) return false;
    return (
      fs.existsSync(path.join(dir, "full.mp4")) ||
      fs.readdirSync(dir).some((v) => fs.existsSync(path.join(dir, v, "full.mp4")))
    );
  });
}

/** The newest frame of the most recent take still being recorded (frames/ exists only while capturing). */
export function liveFrame(
  projectDir: string,
  maxAgeMs = 15_000,
): { take: string; media: string } | null {
  const takes = path.join(projectDir, "takes");
  if (!fs.existsSync(takes)) return null;
  const ids = fs
    .readdirSync(takes)
    .filter((d) => /^take-\d{3,}$/.test(d))
    .sort()
    .reverse();
  for (const id of ids) {
    // Check both serial `frames/` and active S6b parallel `workers/chain-*/frames/` directories.
    const candidateDirs: string[] = [];
    const serialFrames = path.join(takes, id, "frames");
    if (fs.existsSync(serialFrames)) candidateDirs.push(serialFrames);
    const workersDir = path.join(takes, id, "workers");
    if (fs.existsSync(workersDir)) {
      for (const entry of fs.readdirSync(workersDir)) {
        const wf = path.join(workersDir, entry, "frames");
        if (fs.existsSync(wf)) candidateDirs.push(wf);
      }
    }
    const frameOrder = (name: string): [number, number] => {
      const m = /^s(\d+)-(\d+)\.jpg$/.exec(name);
      return m ? [Number(m[1]), Number(m[2])] : [0, 0];
    };
    let best: { file: string; mtimeMs: number } | null = null;
    for (const dir of candidateDirs) {
      const newest = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".jpg"))
        .sort((a, b) => {
          const [sa, fa] = frameOrder(a);
          const [sb, fb] = frameOrder(b);
          return sa !== sb ? sa - sb : fa !== fb ? fa - fb : a.localeCompare(b);
        })
        .at(-1);
      if (!newest) continue;
      const file = path.join(dir, newest);
      try {
        const mtimeMs = fs.statSync(file).mtimeMs;
        if (!best || mtimeMs > best.mtimeMs) best = { file, mtimeMs };
      } catch {
        // file may have been moved during stitch
      }
    }
    if (!best) continue;
    if (Date.now() - best.mtimeMs > maxAgeMs) return null;
    return { take: id, media: rel(projectDir, best.file) };
  }
  return null;
}

function stageField(body: Record<string, unknown>): Stage {
  const raw = body.artifact ?? body.stage;
  if (!isStage(raw))
    throw new Error('"artifact" must be a stage: storyboard, recording, vo, annotations, render');
  return raw;
}

function versionField(stage: Stage, body: Record<string, unknown>): number {
  const v = body.version;
  if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
  if (stage === "recording" && typeof body.take === "string") {
    const n = takeNumber(body.take);
    if (n !== undefined) return n;
  }
  throw new Error('"version" must be a positive integer (or "take": "take-NNN")');
}

/** Lineage label of an accepted version: "take-006 · storyboard v2". */
function lineageLabel(projectDir: string, stage: Stage, v: number): string {
  const parts = [versionLabel(stage, v).replace(/^recording /, "")];
  let s: Stage = stage;
  let n: number | undefined = v;
  while (PARENT[s] && n !== undefined) {
    const parent = PARENT[s] as Stage;
    n = parentOf(projectDir, s, n);
    if (n === undefined) break;
    parts.push(versionLabel(parent, n).replace(/^recording /, ""));
    s = parent;
  }
  return parts.join(" · ");
}

export function stageRoutes(deps: StageRouteDeps): {
  get: Record<string, GetRoute>;
  post: Record<string, PostRoute>;
} {
  const requireProject = () => {
    const p = deps.activeProject();
    if (!p) throw new Error("no active project");
    return p;
  };
  const recommendOnFailedTake = (body: Record<string, unknown>, send: boolean) => {
    const p = requireProject();
    const take = String(body.take ?? "");
    const sb = (() => {
      try {
        const v = JSON.parse(
          fs.readFileSync(path.join(p.dir, "takes", take, "take.json"), "utf8"),
        ) as { storyboardVersion?: number };
        return v.storyboardVersion ? readStoryboard(p.dir, v.storyboardVersion) : undefined;
      } catch {
        return undefined;
      }
    })();
    const f: FailedTake | undefined = readFailedTake(p.dir, take, sb?.storyboard);
    if (!f) throw new Error(`${take} did not fail: there is nothing to recommend on`);
    const text = String(body.text ?? "").trim();
    if (!text) throw new Error("write your recommendation first");
    const note = addNote(p.dir, take, {
      t: 0,
      ...(f.failure.scene ? { scene: f.failure.scene } : {}),
      text,
    });
    // the question "what now?" of this take is answered by the recommendation
    for (const q of readQuestions(p.dir))
      if (q.status === "pending" && q.takeFailed?.take === take) {
        const r = answerQuestion(p.dir, q.id, "add", "panel");
        if (r.ok)
          deps.publish(
            "question.answered",
            {
              id: q.id,
              option: r.question.answer?.key,
              by: "panel",
              message: `answered ${q.id}: you wrote a recommendation on ${take}`,
            },
            p.slug,
          );
      }
    if (send) {
      markSent(p.dir, [{ ...note, take }], f.storyboardVersion);
      recordInput(p.dir, {
        stage: "recording",
        version: f.storyboardVersion,
        source: "panel",
        kind: "review",
        text: `recommendation on the failed ${take} (${f.words}): ${text}`,
        refs: [`${take}#${note.id}`],
      });
      deps.notifyAgent(
        `${PANEL_PREFIX} The user sent a RECOMMENDATION on the failed ${take} of storyboard v${f.storyboardVersion} for project "${p.slug}". What failed: ${f.words}.${f.verdict ? ` Diagnosis: ${f.verdict}.` : ""} Their recommendation: "${text}". Propose a storyboard fix as a new DRAFT that applies it (demo_rec_storyboard write), and say what you changed. Do NOT record a take and do NOT approve anything. If a changed target must be verified, a short discovery look (at most 10 actions) is fine: say so first. Stop after writing the draft.`,
      );
    }
    deps.publish(
      "take.recommended",
      {
        take,
        note: note.id,
        sent: send,
        message: send
          ? `recommendation on ${take} sent to the Director`
          : `recommendation on ${take} saved for the next take`,
      },
      p.slug,
    );
    return { note, sent: send };
  };
  return {
    get: {
      /** Every stage: versions, accepted (with orphan flags), working line, inputs to pick from, next step. */
      stages: () => {
        const p = deps.activeProject();
        if (!p) return { project: null };
        const state = readState(p.dir) ?? p.state;
        return {
          project: p.slug,
          phase: state.phase,
          line: state.line,
          lineText: formatLine(state.line),
          stages: stageStatus(p.dir, state.accepted, state.line).map((s) => {
            const parent = PARENT[s.stage];
            return {
              ...s,
              // drafts the Director wrote from accepted QA fixes: "fixes from render vN" (P1c Q4)
              fixLinks: listFixSets(p.dir)
                .filter((f) => f.applying?.stage === s.stage && f.applying.version !== undefined)
                .map((f) => ({
                  version: f.applying?.version as number,
                  fixset: f.id,
                  render: f.render,
                })),
              label: STAGE_LABEL[s.stage],
              parent: parent ?? null,
              // Inputs for this stage's picker: accepted, usable versions of the parent stage.
              inputs: parent
                ? acceptedVersions(state.accepted, parent)
                    .filter((v) => isUsable(p.dir, state.accepted, parent, v))
                    .map((v) => ({
                      version: v,
                      label: lineageLabel(p.dir, parent, v),
                      at: state.accepted[parent]?.[String(v)] ?? null,
                    }))
                    .sort((a, b) => ((b.at ?? "") < (a.at ?? "") ? -1 : 1))
                : [],
            };
          }),
          next: nextStep(p.dir, state.accepted, state.line, { rendered: hasRender(p.dir) }),
        };
      },
      /** Recording tab: the takes of one storyboard version (?storyboard=N, default the working line's). */
      recordings: (q) => {
        const p = deps.activeProject();
        if (!p) return { project: null };
        const state = readState(p.dir) ?? p.state;
        const sb = q.get("storyboard") ? Number(q.get("storyboard")) : state.line.storyboard;
        const sbCache = new Map<number, ReturnType<typeof readStoryboard>>();
        const storyboardFor = (v: number) => {
          if (!sbCache.has(v)) {
            try {
              sbCache.set(v, readStoryboard(p.dir, v));
            } catch {
              sbCache.set(v, undefined);
            }
          }
          return sbCache.get(v)?.storyboard;
        };
        let findingsCache: ReturnType<typeof listFindings> | undefined;
        const allFindings = () => {
          findingsCache ??= listFindings(p.dir);
          return findingsCache;
        };
        const all = listTakes(p.dir);
        const running = deps.recording?.() ?? false;
        const activeId = deps.activeTakeId?.();
        const newest = all.at(-1)?.id;
        const takes = all
          .filter((t) => sb === undefined || t.storyboardVersion === sb)
          .reverse()
          .map((t) => {
            const n = takeNumber(t.id) as number;
            const dir = path.join(p.dir, "takes", t.id);
            const analysis = readAnalysis(dir);
            const orphaned = orphanReason(p.dir, state.accepted, "recording", n);
            return {
              id: t.id,
              version: n,
              status: t.status,
              // what happened to it, in one word of one vocabulary (R3-16): complete, recording (now), interrupted (it never finished and nothing records it), failed, cancelled
              state: runState(t.status, t.id === activeId || (running && t.id === newest)),
              storyboardVersion: t.storyboardVersion,
              durationMs: t.durationMs ?? null,
              startedAt: t.startedAt ?? null,
              analyzed: !!analysis,
              layoutSnapshots: (() => {
                try {
                  return (
                    (
                      JSON.parse(fs.readFileSync(path.join(dir, "take.json"), "utf8")) as {
                        layout?: { snapshots?: number };
                      }
                    ).layout?.snapshots ?? null
                  );
                } catch {
                  return null;
                }
              })(),
              accepted: isAccepted(state.accepted, "recording", n),
              acceptedAt: state.accepted.recording?.[String(n)] ?? null,
              orphaned: orphaned ?? null,
              onLine: state.line.recording === n,
              video: fs.existsSync(path.join(dir, "raw.mp4"))
                ? rel(p.dir, path.join(dir, "raw.mp4"))
                : null,
              notes: readNotes(p.dir, t.id),
              // the take against the length budget (item 22), as measured when it was recorded
              length: (() => {
                try {
                  return (
                    (
                      JSON.parse(fs.readFileSync(path.join(dir, "take.json"), "utf8")) as {
                        length?: unknown;
                      }
                    ).length ?? null
                  );
                } catch {
                  return null;
                }
              })(),
              // minor target/nav repairs applied during recording (item 29, R4-8)
              inFlightFixes: (() => {
                try {
                  const j = JSON.parse(fs.readFileSync(path.join(dir, "take.json"), "utf8")) as {
                    inFlightFixes?: unknown[];
                    baseStoryboardVersion?: number;
                    bugfixStoryboardVersion?: number;
                  };
                  return j.inFlightFixes?.length
                    ? {
                        fixes: j.inFlightFixes,
                        fromVersion: j.baseStoryboardVersion ?? null,
                        bugfixVersion: j.bugfixStoryboardVersion ?? t.storyboardVersion,
                      }
                    : null;
                } catch {
                  return null;
                }
              })(),
              // S6b parallel recording metrics (workers, waves, chains, speedup), when recorded in parallel
              parallel: (() => {
                try {
                  return (
                    (
                      JSON.parse(fs.readFileSync(path.join(dir, "take.json"), "utf8")) as {
                        parallel?: unknown;
                      }
                    ).parallel ?? null
                  );
                } catch {
                  return null;
                }
              })(),
              // Live Presenter manual take details (Item 36b)
              manual: (() => {
                try {
                  const j = JSON.parse(fs.readFileSync(path.join(dir, "take.json"), "utf8")) as {
                    source?: string;
                    captureBackend?: string;
                    hasAudio?: boolean;
                    manualVoVersion?: number;
                    wordsTranscribed?: number;
                    transcriptionStatus?: string;
                    transcriptionError?: string;
                  };
                  if (j.source !== "manual") return null;
                  const cutInfo = readManualTakeCuts(p.dir, t.id);
                  const micPath = path.join(dir, "mic.wav");
                  return {
                    backend: j.captureBackend ?? "cdp",
                    hasAudio: Boolean(j.hasAudio),
                    audio: fs.existsSync(micPath) ? rel(p.dir, micPath) : null,
                    voVersion: j.manualVoVersion ?? null,
                    wordsTranscribed: j.wordsTranscribed ?? 0,
                    transcriptionStatus: j.transcriptionStatus ?? (j.hasAudio ? "ok" : "skipped"),
                    transcriptionError: j.transcriptionError ?? null,
                    cutMarkers: cutInfo.cutMarkers,
                    cuts: cutInfo.cuts,
                    cutsSaved: cutInfo.saved,
                  };
                } catch {
                  return null;
                }
              })(),
              // a take that did not complete: why, in words, with a draft for your recommendation (the Recording tab's failed-take card)
              failure: (() => {
                const f = readFailedTake(p.dir, t.id, storyboardFor(t.storyboardVersion));
                return f ? { ...f, draft: recommendationDraft(f) } : null;
              })(),
              review: analysis
                ? reviewScenes({
                    analysis,
                    ...(storyboardFor(t.storyboardVersion)?.scenes
                      ? { storyboardScenes: storyboardFor(t.storyboardVersion)?.scenes }
                      : {}),
                    findings: allFindings(),
                    localize: (f) => {
                      const l = localize(p.dir, f);
                      return l ? rel(p.dir, l) : undefined;
                    },
                  })
                : [],
              scenes: (analysis?.scenes ?? []).map((s) => {
                const files = s.keyframes.map((x) => ({
                  label: x.label,
                  file: localize(p.dir, x.file),
                }));
                const k =
                  files.find((x) => x.label !== "start" && x.file) ?? files.find((x) => x.file);
                return {
                  id: s.id,
                  title: s.title ?? s.id,
                  durationMs: s.end - s.start,
                  keyframe: k?.file ? rel(p.dir, k.file) : null,
                };
              }),
            };
          });
        return {
          project: p.slug,
          defaultWorkers: deps.defaultWorkers?.() ?? 1,
          openNotes: openNotes(
            p.dir,
            takes.map((t) => t.id),
          ).length,
          storyboard: sb ?? null,
          storyboardUsable: sb !== undefined && isUsable(p.dir, state.accepted, "storyboard", sb),
          takes,
        };
      },
      /** The facts of two versions of a stage (item 9): free and instant, nothing is spent. `?stage=storyboard|vo&a=1&b=2` */
      compare: (q) => {
        const p = deps.activeProject();
        if (!p) throw new Error("no active project");
        return compareVersions(p.dir, q.get("stage") ?? "", Number(q.get("a")), Number(q.get("b")));
      },
      /** Newest frame of a take being recorded right now (null when nothing is recording). */
      "live-frame": () => {
        const p = deps.activeProject();
        return { frame: p ? liveFrame(p.dir) : null };
      },
    },
    post: {
      /** What un-accepting would orphan (D45) — shown in the confirmation. */
      "unaccept-preview": (body) => {
        const p = requireProject();
        const stage = stageField(body);
        const version = versionField(stage, body);
        const state = readState(p.dir) ?? p.state;
        if (!isAccepted(state.accepted, stage, version))
          throw new Error(`${versionLabel(stage, version)} is not accepted`);
        return { orphans: orphansIfUnaccepted(p.dir, state.accepted, stage, version) };
      },
      unaccept: (body) => {
        const p = requireProject();
        const stage = stageField(body);
        const version = versionField(stage, body);
        const { state, orphaned } = unacceptStage(p.dir, stage, version);
        const label = versionLabel(stage, version);
        deps.publish(
          "stage.unaccepted",
          {
            stage,
            version,
            by: "panel",
            orphaned,
            line: state.line,
            message: `${label} un-accepted${orphaned.length ? ` — orphaned: ${orphaned.map((o) => o.label).join(", ")}` : ""}`,
          },
          p.slug,
        );
        deps.tellAgent(
          `${PANEL_PREFIX} The user UN-ACCEPTED ${label} in project "${p.slug}"${orphaned.length ? `; built on it and now orphaned (not usable until it is accepted again): ${orphaned.map((o) => o.label).join(", ")}` : ""}. Working line: ${formatLine(state.line)}.`,
        );
        return { orphaned, line: state.line };
      },
      /** Put a version on the working line (ancestors follow, descendants re-pick) — D46. */
      select: (body) => {
        const p = requireProject();
        const stage = stageField(body);
        const version = versionField(stage, body);
        const state = selectStage(p.dir, stage, version);
        deps.publish(
          "line.changed",
          { stage, version, line: state.line, message: `working line: ${formatLine(state.line)}` },
          p.slug,
        );
        deps.tellAgent(
          `${PANEL_PREFIX} The user switched the working line of "${p.slug}" to: ${formatLine(state.line)}. Work on this line from now on (tools default to it).`,
        );
        return { line: state.line, lineText: formatLine(state.line) };
      },
      /** Notes on a take (item 7c): add, edit, delete (returns the note for Undo), restore. Review input: nothing reaches the Director until a take is requested. */
      /** A recommendation on the scene a take failed in: kept as a note for the next take, or sent to the Director now (it starts a turn: you asked for it). */
      "take-recommend-save": (body) => recommendOnFailedTake(body, false),
      "take-recommend-send": (body) => recommendOnFailedTake(body, true),
      "take-note-add": (body) => {
        const p = requireProject();
        const take = String(body.take ?? "");
        const note = addNote(p.dir, take, {
          t: Number(body.t),
          ...(typeof body.scene === "string" && body.scene ? { scene: body.scene } : {}),
          text: String(body.text ?? ""),
        });
        deps.publish("take.noted", { take, message: `note on ${take}` }, p.slug);
        return { note };
      },
      "take-note-edit": (body) => {
        const p = requireProject();
        const take = String(body.take ?? "");
        const note = editNote(p.dir, take, String(body.id ?? ""), body.text);
        deps.publish("take.noted", { take, message: `note edited on ${take}` }, p.slug);
        return { note };
      },
      "take-note-delete": (body) => {
        const p = requireProject();
        const take = String(body.take ?? "");
        const note = deleteNote(p.dir, take, String(body.id ?? ""));
        deps.publish("take.noted", { take, message: `note removed from ${take}` }, p.slug);
        return { note };
      },
      "take-note-restore": (body) => {
        const p = requireProject();
        const take = String(body.take ?? "");
        const note = restoreNote(p.dir, take, body.note as never);
        deps.publish("take.noted", { take, message: `note restored on ${take}` }, p.slug);
        return { note };
      },
      /** Discard an unfinished take (interrupted / failed / cancelled) and free its disk space (Item 35, R3-16). */
      "take-discard": (body) => {
        const p = requireProject();
        if (typeof body.project !== "string" || !body.project.trim()) {
          throw new Error('"project" confirmation slug is required');
        }
        if (body.project.trim() !== p.slug) {
          throw new Error(
            `active project changed from "${body.project}" to "${p.slug}" — refresh and confirm again`,
          );
        }
        if (!Object.prototype.hasOwnProperty.call(body, "startedAt")) {
          throw new Error('"startedAt" confirmation identity is required (ISO string or null)');
        }
        if (body.startedAt !== null && typeof body.startedAt !== "string") {
          throw new Error('"startedAt" must be a string or null');
        }
        const take = typeof body.take === "string" ? body.take.trim() : "";
        if (!take) throw new Error('"take" is required');
        const running = deps.recording?.() ?? false;
        const out = discardUnfinishedTake(p.dir, take, {
          recordingActive: running,
          expectedStartedAt: body.startedAt,
          confirmLoseNotes: body.confirmLoseNotes === true,
        });
        recordInput(p.dir, {
          stage: "recording",
          source: "panel",
          kind: "review",
          text: `discarded unfinished ${out.discarded} (${out.state}, ${(out.freedBytes / 1e6).toFixed(1)} MB freed${out.discardedNotes ? `, ${out.discardedNotes} unsent note(s) dropped` : ""})`,
        });
        deps.publish(
          "take.discarded",
          {
            take: out.discarded,
            state: out.state,
            freedBytes: out.freedBytes,
            by: "panel",
            message: `discarded unfinished ${out.discarded} (${out.state})`,
          },
          p.slug,
        );
        return out;
      },
      /** Ask the agent for a new take of a storyboard (default: the working line's). Recording needs the improvise model, so it is an agent job. */
      rerecord: (body) => {
        const p = requireProject();
        const state = readState(p.dir) ?? p.state;
        const sb = typeof body.storyboard === "number" ? body.storyboard : state.line.storyboard;
        if (sb === undefined || !isUsable(p.dir, state.accepted, "storyboard", sb))
          throw new Error(
            "approve a storyboard first — a take is always recorded from an approved storyboard",
          );
        const note = typeof body.note === "string" ? body.note.trim() : "";
        const headed = body.headed === true;
        const workers = checkWorkers(body.workers);
        // Remember headed and/or explicit worker selection for the call that records the take.
        if (headed || workers !== undefined) {
          writeTakeRequest(p.dir, {
            storyboard: sb,
            headed,
            ...(!headed && workers !== undefined ? { workers } : {}),
          });
        } else clearTakeRequest(p.dir);
        const effWorkers = headed ? undefined : workers;
        // the open notes of this storyboard's takes go with the request, once (item 7c)
        const carried = openNotes(
          p.dir,
          listTakes(p.dir)
            .filter((t) => t.storyboardVersion === sb)
            .map((t) => t.id),
        );
        const notesText = carried.length
          ? `\nNotes on earlier takes:\n${formatNotes(carried)}`
          : "";
        const workersWords =
          effWorkers && effWorkers > 1
            ? ` (${effWorkers} parallel workers)`
            : effWorkers === 1
              ? " (1 serial worker)"
              : "";
        recordInput(p.dir, {
          stage: "recording",
          version: sb,
          source: "panel",
          kind: "direction",
          text: `re-record requested for storyboard v${sb}${headed ? " (in a visible browser window)" : workersWords}${note ? `: ${note}` : ""}${notesText}`,
          ...(carried.length ? { refs: carried.map((n) => `${n.take}#${n.id}`) } : {}),
        });
        // the click, after the cost dialog, is the permission for exactly this take (P1a)
        deps.grant?.("take", p.slug, `storyboard:${sb}`);
        deps.notifyAgent(
          `${PANEL_PREFIX} The user asks for a new take of storyboard v${sb} for project "${p.slug}"${note ? ` — notes: "${note}"` : ""}${notesText}, and ALLOWED the recording${headed ? ", in a VISIBLE browser window (they want to watch it)" : effWorkers && effWorkers > 1 ? ` with ${effWorkers} PARALLEL WORKERS` : effWorkers === 1 ? " with 1 SERIAL WORKER" : ""}. Record it with demo_rec_record storyboard=${sb}${headed ? " headed=true" : effWorkers !== undefined ? ` workers=${effWorkers}` : ""} (then analyze it and suggest it with demo_rec_take propose; the user approves takes in the Recording tab).`,
        );
        deps.publish(
          "recording.requested",
          {
            storyboard: sb,
            ...(note ? { note } : {}),
            ...(headed ? { headed: true } : {}),
            ...(effWorkers !== undefined ? { workers: effWorkers } : {}),
            message: `new take of storyboard v${sb} requested${headed ? " in a visible window" : workersWords}${note || carried.length ? " (with notes)" : ""}`,
          },
          p.slug,
        );
        if (carried.length) {
          markSent(p.dir, carried, sb);
          deps.publish(
            "take.noted",
            {
              message: `${carried.length} note${carried.length === 1 ? "" : "s"} sent with the request`,
            },
            p.slug,
          );
        }
        return { requested: true, storyboard: sb, notesSent: carried.length };
      },
    },
  };
}
