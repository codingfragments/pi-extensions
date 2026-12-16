/**
 * Panel API routes for S2 (REVIEW + LIVE discovery). Thin glue over the
 * workdir/state modules; every state change goes through state.json first and
 * is then announced on the bus and (for submissions/approvals) to the agent.
 */

import fs from "node:fs";
import path from "node:path";
import { readAnnotations } from "../annotations/file.ts";
import { plannedFor, savePlannedFor, timingInputs } from "../budget/project.ts";
import type { EventBus } from "../bus.ts";
import { type ConfidenceSummary, formatConfidence } from "../confidence/level.ts";
import {
  readStoryboardChecks,
  storyboardConfidence,
  writeStoryboardChecks,
} from "../confidence/storyboard.ts";
import { normText, voBase, voConfidence } from "../confidence/vo.ts";
import type { DemoRecConfig } from "../config.ts";
import { reportFor, reportVersions } from "../discovery/report.ts";
import { qaBlocker } from "../qa/run.ts";
import { readRender } from "../render/store.ts";
import { diffStoryboards } from "../storyboard/diff.ts";
import {
  readBugfixMeta,
  readStoryboard,
  storyboardVersions,
  updateSceneTime,
} from "../storyboard/store.ts";
import { holdShare, storyboardTiming } from "../storyboard/timing.ts";
import { listTakes } from "../tools/take.ts";
import { capText } from "../util/events.ts";
import { wordDiff } from "../util/worddiff.ts";
import {
  editVoSection,
  readPendingDirection,
  readVo,
  readVoMeta,
  voVersions,
} from "../vo/store.ts";
import { briefFieldValue, effectiveFacts, parseStance } from "../workdir/brief.ts";
import { recordInput } from "../workdir/inputs.ts";
import type { ProjectHandle } from "../workdir/layout.ts";
import {
  PARENT,
  acceptedVersions,
  formatLine,
  isAccepted,
  parentOf,
  versionLabel,
} from "../workdir/stages.ts";
import {
  type GatedArtifact,
  PHASES,
  type SceneReviewStatus,
  acceptStage,
  acceptedTakeId,
  getReview,
  readState,
  reviewText,
  setPhase,
  setReviewNote,
  setSceneReview,
  submitReview,
} from "../workdir/state.ts";
import { sectionAnchors, sectionFrames } from "./anchors.ts";
import { approvalMessage, reviewMessage, voReviewMessage } from "./bridge.ts";
import type { GetRoute, PostRoute } from "./server.ts";
import { assertApprovable } from "./version-actions.ts";
import { defaultDirection } from "./voice-routes.ts";

export interface RouteDeps {
  /** Per-section audio files for a VO version (filled in once TTS exists). */
  audio?: (version: number) => unknown;
  /** Real-voice fit per scene for a VO version (after TTS). */
  fit?: (version: number) => unknown;
  /** `annotations.autoSuggest`: the designer starts by itself after the edit (said in the Voice over steps). */
  autoSuggest?: () => boolean;
  bus: EventBus;
  activeProject: () => ProjectHandle | undefined;
  /** Current discovery session dir + id, if one is open. */
  discovery: () => { id: string; dir: string; budget: unknown } | undefined;
  notifyAgent: (text: string) => void;
  /** The config (the length tolerances, the brand's title card for the projection). */
  config?: () => DemoRecConfig;
  /** What a final render uses, in words (for the approval message to the Director). */
  renderWords?: () => string;
}

const STATUSES: readonly SceneReviewStatus[] = ["approved", "changes", "rerun"];

function artifactField(body: Record<string, unknown>): GatedArtifact {
  const a = body.artifact ?? "storyboard";
  if (a !== "storyboard" && a !== "vo") throw new Error('"artifact" must be "storyboard" or "vo"');
  return a;
}

function requireProject(deps: RouteDeps): ProjectHandle {
  const p = deps.activeProject();
  if (!p) throw new Error("no active project");
  return p;
}

function intField(body: Record<string, unknown>, key: string): number {
  const v = body[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1)
    throw new Error(`"${key}" must be a positive integer`);
  return v;
}

function readJsonl(file: string, limit: number): unknown[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .slice(-limit)
    .map((l) => JSON.parse(l));
}

export function panelRoutes(deps: RouteDeps): {
  get: Record<string, GetRoute>;
  post: Record<string, PostRoute>;
} {
  return {
    get: {
      storyboard: (q) => {
        const p = deps.activeProject();
        if (!p) return { project: null };
        const versions = storyboardVersions(p.dir);
        const requested = q.get("version") ? Number(q.get("version")) : undefined;
        const current = readStoryboard(p.dir, requested);
        const state = readState(p.dir) ?? p.state;
        if (!current)
          return {
            project: p.slug,
            versions,
            storyboard: null,
            accepted: acceptedVersions(state.accepted, "storyboard"),
            selected: state.line.storyboard ?? null,
          };
        const prevVersion = versions.filter((v) => v < current.version).at(-1);
        const prev = prevVersion !== undefined ? readStoryboard(p.dir, prevVersion) : undefined;
        return {
          project: p.slug,
          app: p.app.slug,
          versions,
          version: current.version,
          storyboard: current.storyboard,
          text: current.text,
          accepted: acceptedVersions(state.accepted, "storyboard"),
          selected: state.line.storyboard ?? null,
          review: getReview(state, current.version),
          diff: prev ? diffStoryboards(prev.storyboard, current.storyboard) : null,
          bugfix: readBugfixMeta(p.dir, current.version) ?? null,
          confidence: safeConfidence(() => storyboardConfidence(p.dir, current.version)),
          // the discovery report that was current when this version was written (D2), or none
          report: (() => {
            const r = reportFor(p.dir, current.file);
            return r ? { version: r.version, at: r.at } : null;
          })(),
          reports: reportVersions(p.dir).length,
          // how long this storyboard takes to record (the raw take), against the length the brief asks for
          timing: (() => {
            try {
              const done = listTakes(p.dir)
                .filter(
                  (t) =>
                    t.status === "ok" && t.storyboardVersion === current.version && t.durationMs,
                )
                .at(-1);
              const cfg = deps.config?.();
              const inputs = cfg
                ? timingInputs(p.dir, cfg)
                : (() => {
                    const brief = fs.existsSync(path.join(p.dir, "brief.md"))
                      ? effectiveFacts(fs.readFileSync(path.join(p.dir, "brief.md"), "utf8"))
                      : undefined;
                    return {
                      ...(brief?.budget ? { budget: brief.budget } : {}),
                      budgetFromDepth: brief?.lengthFromDepth ?? false,
                    };
                  })();
              const planned = plannedFor(p.dir, current.version);
              return storyboardTiming(current.storyboard, {
                ...inputs,
                ...(done?.durationMs ? { lastTake: { id: done.id, ms: done.durationMs } } : {}),
                ...(planned ? { plannedFor: planned } : {}),
              });
            } catch {
              return null;
            }
          })(),
        };
      },
      vo: (q) => {
        const p = deps.activeProject();
        if (!p) return { project: null };
        const state = readState(p.dir) ?? p.state;
        // Scoped to one take (the input): ?take=N, else the working line's take.
        const take = q.get("take") ? Number(q.get("take")) : state.line.recording;
        const all = voVersions(p.dir);
        const versions =
          take !== undefined ? all.filter((v) => parentOf(p.dir, "vo", v) === take) : all;
        const scope = {
          input: take ?? null,
          accepted: acceptedVersions(state.accepted, "vo"),
          selected: state.line.vo ?? null,
        };
        const asked = q.get("version") ? Number(q.get("version")) : undefined;
        const requested = asked ?? (take !== undefined ? (versions.at(-1) ?? -1) : undefined);
        let current: ReturnType<typeof readVo>;
        try {
          current = readVo(p.dir, requested);
        } catch (err) {
          return {
            project: p.slug,
            versions,
            vo: null,
            error: (err as Error).message,
            ...scope,
          };
        }
        if (!current)
          return {
            project: p.slug,
            versions,
            vo: null,
            ...scope,
            acceptedTake: acceptedTakeId(state) ?? null,
          };
        const v = current.validated;
        // D83: diff against the base (or ?compare=N), per section, on the written text.
        const askedBase = q.get("compare") ? Number(q.get("compare")) : undefined;
        const base = askedBase ?? voBase(p.dir, current.version);
        let baseBodies: Map<string, string> | undefined;
        try {
          const b =
            base !== undefined && base !== current.version ? readVo(p.dir, base) : undefined;
          baseBodies = b
            ? new Map(b.validated.script.sections.map((s) => [s.key, s.body]))
            : undefined;
        } catch {
          baseBodies = undefined;
        }
        const meta = readVoMeta(p.dir, current.version);
        const brief = fs.existsSync(path.join(p.dir, "brief.md"))
          ? fs.readFileSync(path.join(p.dir, "brief.md"), "utf8")
          : "";
        return {
          project: p.slug,
          versions,
          version: current.version,
          take: v.script.take,
          sections: v.resolved.map((s, i) => {
            const written = v.script.sections[i]?.body ?? "";
            const before = baseBodies?.get(s.key);
            return {
              key: s.key,
              kind: s.kind,
              scene: s.scene ?? null,
              written,
              spoken: s.body,
              segments: s.segments,
              anchors: sectionAnchors(p.dir, v.script.take, s.scene, s.segments),
              frames: sectionFrames(
                p.dir,
                v.script.take,
                { kind: s.kind, ...(s.scene ? { scene: s.scene } : {}) },
                s.segments,
              ),
              diff: !baseBodies
                ? null
                : before === undefined
                  ? "new"
                  : normText(before) === normText(written)
                    ? "same"
                    : wordDiff(before, written),
            };
          }),
          base: baseBodies ? base : null,
          meta: meta ?? null,
          confidence: safeConfidence(() => voConfidence(p.dir, current.version)),
          direction: {
            defaults: {
              stance: parseStance(briefFieldValue(brief, "Stance")) ?? null,
              ...defaultDirection(brief),
            },
            pending: readPendingDirection(p.dir) ?? null,
          },
          canGenerate:
            isAccepted(state.accepted, "vo", current.version) && state.line.vo === current.version,
          timing: v.timing,
          issues: v.issues,
          ...scope,
          review: getReview(state, current.version, "vo"),
          audio: deps.audio?.(current.version) ?? null,
          fit: deps.fit?.(current.version) ?? null,
          autoSuggest: deps.autoSuggest?.() ?? true,
        };
      },
      discovery: () => {
        const d = deps.discovery();
        if (!d) return { session: null };
        return {
          session: d.id,
          budget: d.budget,
          audit: readJsonl(path.join(d.dir, "audit.jsonl"), 50).filter(
            (r) => (r as { level?: string }).level !== "safe",
          ),
          sitemap: fs.existsSync(path.join(d.dir, "sitemap.json"))
            ? JSON.parse(fs.readFileSync(path.join(d.dir, "sitemap.json"), "utf8"))
            : [],
        };
      },
    },
    post: {
      review: (body) => {
        const p = requireProject(deps);
        const version = intField(body, "version");
        const artifact = artifactField(body);
        const scene = body.scene;
        if (typeof scene !== "string" || !scene) throw new Error('"scene" is required');
        const status = body.status === null ? null : (body.status as SceneReviewStatus);
        if (status !== null && !STATUSES.includes(status))
          throw new Error(`"status" must be one of ${STATUSES.join(", ")} or null`);
        if (artifact === "storyboard") {
          const sb = readStoryboard(p.dir, version);
          if (!sb) throw new Error(`storyboard v${version} does not exist`);
          if (!sb.storyboard.scenes.some((s) => s.id === scene))
            throw new Error(`scene "${scene}" is not in v${version}`);
        } else {
          const vo = readVo(p.dir, version);
          if (!vo) throw new Error(`voice-over v${version} does not exist`);
          if (!vo.validated.script.sections.some((s) => s.key === scene))
            throw new Error(`section "${scene}" is not in v${version}`);
        }
        const state = setSceneReview(
          p.dir,
          version,
          scene,
          status,
          typeof body.note === "string" ? body.note : undefined,
          artifact,
        );
        deps.bus.publish(
          "review.updated",
          {
            artifact,
            version,
            scene,
            status,
            ...(typeof body.note === "string" && body.note ? { note: body.note } : {}),
            message: `${artifact === "vo" ? "voice-over" : "storyboard"} v${version} · ${scene} → ${status ?? "cleared"}`,
          },
          p.slug,
        );
        return { review: getReview(state, version, artifact) };
      },
      /**
       * D80: mark every unmarked HIGH-confidence item approved. Without confirm → the plan
       * (what it approves, what it skips and why, your own marks that stay); with confirm → applied.
       */
      "review-approve-high": (body) => {
        const p = requireProject(deps);
        const version = intField(body, "version");
        const artifact = artifactField(body);
        const conf =
          artifact === "vo" ? voConfidence(p.dir, version) : storyboardConfidence(p.dir, version);
        if (!conf)
          throw new Error(
            `${artifact === "vo" ? "voice-over" : "storyboard"} v${version} does not exist`,
          );
        const state = readState(p.dir) ?? p.state;
        const review = getReview(state, version, artifact);
        const unmarked = conf.items.filter((i) => !review.scenes[i.id]);
        const approve = unmarked.filter((i) => i.level === "high").map((i) => i.id);
        const skip = unmarked
          .filter((i) => i.level !== "high")
          .map((i) => ({
            id: i.id,
            level: i.level,
            why: i.reasons.find((r) => r.level !== "high")?.text ?? "",
          }));
        const kept = Object.entries(review.scenes).map(([id, r]) => ({ id, status: r.status }));
        if (body.confirm !== true) return { planned: true, approve, skip, kept };
        for (const id of approve)
          setSceneReview(p.dir, version, id, "approved", undefined, artifact);
        const what = artifact === "vo" ? "voice-over" : "storyboard";
        deps.bus.publish(
          "review.updated",
          {
            artifact,
            version,
            bulk: true,
            approved: approve,
            skipped: skip,
            message: `${what} v${version}: ${approve.length} high-confidence item(s) approved, ${skip.length} left for you`,
          },
          p.slug,
        );
        return {
          approved: approve,
          skip,
          review: getReview(readState(p.dir) ?? state, version, artifact),
        };
      },
      "review-note": (body) => {
        const p = requireProject(deps);
        const version = intField(body, "version");
        const artifact = artifactField(body);
        const state = setReviewNote(
          p.dir,
          version,
          typeof body.note === "string" ? body.note : "",
          artifact,
        );
        return { review: getReview(state, version, artifact) };
      },
      "review-submit": (body) => {
        const p = requireProject(deps);
        const version = intField(body, "version");
        const artifact = artifactField(body);
        if (artifact === "storyboard") {
          const sb = readStoryboard(p.dir, version);
          if (!sb) throw new Error(`storyboard v${version} does not exist`);
          const { review } = submitReview(p.dir, version);
          recordInput(p.dir, {
            stage: "storyboard",
            version,
            source: "panel",
            kind: "review",
            text: reviewText(review),
          });
          deps.bus.publish(
            "review.submitted",
            {
              artifact,
              version,
              review: capText(reviewText(review)),
              message: `storyboard v${version} review sent to the agent`,
            },
            p.slug,
          );
          const sc = safeConfidence(() => storyboardConfidence(p.dir, version));
          deps.notifyAgent(
            `${reviewMessage(p.slug, sb.storyboard, review)}${sc?.needEyes ? `\n${formatConfidence(sc, "scene")}` : ""}`,
          );
          return { review };
        }
        const vo = readVo(p.dir, version);
        if (!vo) throw new Error(`voice-over v${version} does not exist`);
        const { review } = submitReview(p.dir, version, "vo");
        recordInput(p.dir, {
          stage: "vo",
          version,
          source: "panel",
          kind: "review",
          text: reviewText(review),
        });
        deps.bus.publish(
          "review.submitted",
          {
            artifact,
            version,
            review: capText(reviewText(review)),
            message: `voice-over v${version} review sent to the agent`,
          },
          p.slug,
        );
        const vc = safeConfidence(() => voConfidence(p.dir, version));
        deps.notifyAgent(
          `${voReviewMessage(
            p.slug,
            vo.version,
            vo.validated.script.sections.map((s) => s.key),
            review,
          )}${vc?.needEyes ? `\n${formatConfidence(vc, "section")}` : ""}`,
        );
        return { review };
      },
      "vo-edit": (body) => {
        const p = requireProject(deps);
        const version = intField(body, "version");
        const section = body.section;
        if (typeof section !== "string" || !section) throw new Error('"section" is required');
        if (typeof body.text !== "string") throw new Error('"text" is required');
        const stored = editVoSection(p.dir, version, section, body.text);
        recordInput(p.dir, {
          stage: "vo",
          version: stored.version,
          source: "panel",
          kind: "review",
          text: `edited ${section} inline (v${version} → v${stored.version}): ${body.text.length > 300 ? `${body.text.slice(0, 300)}…` : body.text}`,
          refs: [`vo/script.v${stored.version}.md`],
        });
        deps.bus.publish(
          "vo.written",
          {
            version: stored.version,
            message: `voice-over v${stored.version} (edited ${section} in the panel)`,
            by: "user",
            from: version,
            section,
            text: capText(body.text),
          },
          p.slug,
        );
        return { version: stored.version };
      },
      /** Edit a single scene's `time:` inline on the Storyboard tab, writing the next immutable version (Item 35, R3-25). */
      "storyboard-scene-time": (body) => {
        const p = requireProject(deps);
        const version = intField(body, "version");
        const scene = typeof body.scene === "string" ? body.scene.trim() : "";
        if (!scene) throw new Error('"scene" is required');
        if (!Object.prototype.hasOwnProperty.call(body, "time")) {
          throw new Error('"time" is required (duration string or null to clear)');
        }
        if (body.time !== null && typeof body.time !== "string") {
          throw new Error('"time" must be a duration string (e.g. "45s", "1:15") or null to clear');
        }
        const stored = updateSceneTime(p.dir, version, scene, body.time);
        // Preserve timing projection metadata (`vN.length.json`) and discovery target checks (`vN.checks.json`)!
        const cfgNow = deps.config?.();
        if (cfgNow) {
          const inputs = timingInputs(p.dir, cfgNow);
          const timing = storyboardTiming(stored.storyboard, inputs);
          if (inputs.budget) {
            savePlannedFor(p.dir, stored.version, inputs.budget, {
              finalMs: timing.final.ms,
              verdict: timing.verdict,
              ...(timing.words ? { words: timing.words } : {}),
              holdShare: holdShare(timing),
            });
          }
        }
        const prevChecks = readStoryboardChecks(p.dir, version);
        if (prevChecks) writeStoryboardChecks(p.dir, stored.version, prevChecks);

        const updated = stored.storyboard.scenes.find((s) => s.id === scene);
        recordInput(p.dir, {
          stage: "storyboard",
          version: stored.version,
          source: "panel",
          kind: "review",
          text: `edited ${scene} time to ${updated?.time ? `${+(updated.time / 1000).toFixed(3)}s` : "auto"} (v${version} → v${stored.version})`,
          refs: [`storyboard/v${stored.version}.yaml`],
        });
        deps.bus.publish(
          "storyboard.written",
          {
            version: stored.version,
            by: "user",
            from: version,
            scene,
            timeMs: updated?.time ?? null,
            message: `storyboard v${stored.version} (edited ${scene} time in the panel)`,
          },
          p.slug,
        );
        return { version: stored.version, scene, timeMs: updated?.time ?? null };
      },
      /** Accept a version (D44): several per stage; chain-checked; resets nothing. */
      approve: (body) => {
        const p = requireProject(deps);
        const version = intField(body, "version");
        const artifact = body.artifact ?? "storyboard";
        if (
          artifact !== "storyboard" &&
          artifact !== "vo" &&
          artifact !== "recording" &&
          artifact !== "annotations" &&
          artifact !== "render"
        )
          throw new Error(
            '"artifact" must be "storyboard", "recording", "vo", "annotations" or "render"',
          );
        assertApprovable(p.dir, artifact, version);
        const state = acceptStage(p.dir, artifact, version);
        const onLine = state.line[artifact] === version;
        if (onLine) {
          const next =
            artifact === "storyboard"
              ? "recording"
              : artifact === "recording"
                ? "vo-review"
                : artifact === "vo"
                  ? "voice-edit"
                  : undefined;
          if (next && PHASES.indexOf(next) > PHASES.indexOf(state.phase)) setPhase(p.dir, next);
        }
        const label = versionLabel(artifact, version);
        deps.bus.publish(
          artifact === "recording" ? "take.accepted" : `${artifact}.approved`,
          {
            version,
            by: "panel",
            onLine,
            line: formatLine(state.line),
            ...(PARENT[artifact] ? { basedOn: parentOf(p.dir, artifact, version) ?? null } : {}),
            message: `${label} approved${onLine ? " (production line)" : ""}`,
          },
          p.slug,
        );
        deps.notifyAgent(
          `${approvalMessage(p.slug, artifact, version, deps.renderWords?.())}${onLine ? "" : `\nIt is not on the working line (${formatLine(state.line)}); the user can switch to it in the panel.`}`,
        );
        return { accepted: version, onLine, line: state.line };
      },
    },
  };
}

/** Confidence never breaks a view: a failing signal source just means no badges. */
function safeConfidence(f: () => ConfidenceSummary | undefined): ConfidenceSummary | null {
  try {
    return f() ?? null;
  } catch {
    return null;
  }
}
