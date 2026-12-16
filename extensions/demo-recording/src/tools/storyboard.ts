/**
 * demo_rec_storyboard — write (validate + version + push to the panel) and
 * read storyboards. There is deliberately NO approve action: approval is a
 * human gate that exists only in the panel (D10, IMPLEMENTATION_PLAN §1.1).
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { autoAdvanceStage } from "../autopilot/lease.ts";
import { plannedRecord, projectFacts, savePlannedFor, timingInputs } from "../budget/project.ts";
import { formatConfidence } from "../confidence/level.ts";
import { storyboardConfidence, writeStoryboardChecks } from "../confidence/storyboard.ts";
import { coverageMessage, coverageProblem, dropInLog } from "../discovery/coverage.ts";
import { readReport } from "../discovery/report.ts";
import { listSessions } from "../discovery/state.ts";
import { pendingBlock, pendingReminder } from "../qa/apply.ts";
import { unsafeResumeScenes } from "../recorder/replay-guard.ts";
import { describeTarget } from "../recorder/targets.ts";
import type { Runtime } from "../runtime.ts";
import { formatDiff, storyboardTargets } from "../storyboard/diff.ts";
import { readStoryboard, storyboardVersions, writeStoryboard } from "../storyboard/store.ts";
import {
  budgetChecks,
  holdShare,
  storyboardTiming,
  timingForDirector,
} from "../storyboard/timing.ts";
import { appDirOf } from "../workdir/context.ts";
import { listFindings, uncoveredUseFindings } from "../workdir/findings.ts";
import { acceptedVersions } from "../workdir/stages.ts";
import { getReview, readState, setPhase } from "../workdir/state.ts";
import { result } from "./common.ts";

export function registerStoryboardTool(pi: ExtensionAPI, rt: Runtime): void {
  pi.registerTool({
    name: "demo_rec_storyboard",
    label: "Demo storyboard",
    description:
      "Write or read the demo storyboard (YAML, see the demo-recording skill for the format). write validates, stores the next immutable version, " +
      "and shows it to the user in the panel's Review tab; errors name the exact field to fix. The user approves storyboards in the panel — " +
      "you cannot approve them. get returns a version (default latest) with its review status.",
    parameters: Type.Object({
      action: StringEnum(["write", "get"] as const),
      yaml: Type.Optional(
        Type.String({
          description: "write: the complete storyboard YAML (version is assigned automatically)",
        }),
      ),
      version: Type.Optional(Type.Number({ description: "get: version number (default latest)" })),
      skipAreas: Type.Optional(
        Type.Array(Type.Object({ area: Type.String(), why: Type.String() }), {
          description:
            "write: declared discovery areas you leave out on purpose, each with one sentence why (recorded and shown to the user). Needed only for an area nobody saw",
        }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      rt.bindUi(ctx?.ui);
      const p = rt.requireProject();
      if (params.action === "get") {
        const sb = readStoryboard(p.dir, params.version);
        if (!sb) return result("no storyboard written yet");
        const state = readState(p.dir) ?? p.state;
        const review = getReview(state, sb.version);
        const marks = Object.entries(review.scenes).map(
          ([id, r]) => `${id}: ${r.status}${r.note ? ` — "${r.note}"` : ""}`,
        );
        const conf = storyboardConfidence(p.dir, sb.version);
        return result(
          `${conf ? `${formatConfidence(conf, "scene")}\n` : ""}storyboard v${sb.version} (versions: ${storyboardVersions(p.dir).join(", ")}; accepted: ${acceptedVersions(state.accepted, "storyboard").join(", ") || "none"}; working line: ${state.line.storyboard ?? "none"})\n` +
            `${marks.length ? `review:\n${marks.join("\n")}\n` : ""}${pendingBlock(p.dir, "storyboard").join("\n")}---\n${sb.text}`,
        );
      }
      if (!params.yaml?.trim()) throw new Error("write needs yaml (the complete storyboard)");
      // the storyboard is not written over areas nobody saw (D3): explore them, or leave them out on purpose with a reason
      const dir = appDirOf(p.dir, p.app.slug);
      const last = listSessions(dir, p.dir).at(-1);
      if (last && params.skipAreas?.length) dropInLog(dir, last.id, params.skipAreas);
      const gap = coverageProblem(p.dir, dir);
      if (gap) throw new Error(coverageMessage(gap));
      const written = writeStoryboard(p.dir, params.yaml);
      if (rt.discovery && !rt.discovery.isClosed) rt.discovery.markStoryboardWritten();
      if (["brief", "discovery", "storyboard-review"].includes(p.state.phase))
        setPhase(p.dir, "storyboard-review");

      const warnings: string[] = [];
      const d = rt.discovery;
      const unknownRefs: ReturnType<typeof storyboardTargets> = [];
      if (d && !d.isClosed) {
        const refs = storyboardTargets(written.storyboard);
        const unknown = new Set(
          d.unknownTargets(refs.map((r) => r.target)).map((t) => JSON.stringify(t)),
        );
        unknownRefs.push(...refs.filter((r) => unknown.has(JSON.stringify(r.target))));
        for (const r of refs) {
          if (unknown.has(JSON.stringify(r.target)))
            warnings.push(
              `${r.scene} step ${r.step}: target ${describeTarget(r.target)} was never seen or used during discovery`,
            );
        }
      }
      for (const u of unsafeResumeScenes(written.storyboard.scenes)) {
        warnings.push(
          `${u.scene}: no deep_link — if it fails during recording it cannot be re-shot safely, because replaying earlier scenes ` +
            `would repeat state changes (${u.hazards.map((h) => `${h.scene}: ${h.reason}`).join("; ")}). Add a deep_link.`,
        );
      }
      // Legacy zoom/callout flags: annotations are chosen in the Annotations stage now (D31/D32).
      for (const scene of written.storyboard.scenes)
        scene.steps.forEach((st, i) => {
          if (st.zoom || st.callout)
            warnings.push(
              `${scene.id} step ${i}: zoom:/callout: are legacy — converted into the emphasis hint "${st.emphasis}". Write emphasis: instead; zooms and callouts are chosen in the Annotations stage.`,
            );
        });
      // Every "use" finding must be covered by a scene (S5 part 5a).
      const st = readState(p.dir) ?? p.state;
      const findings = listFindings(p.dir, {
        appDir: appDirOf(p.dir, st.app),
        since: st.createdAt,
      });
      for (const f of uncoveredUseFindings(findings, written.storyboard.scenes))
        warnings.push(
          `${f.id} is marked USE ("${f.text.slice(0, 80)}") but no scene lists it in findings: — it must appear in the recording and the narration`,
        );
      // the storyboard follows the discovery report's guidance (D2): say which one it is based on, or that there is none
      const sessionsNow = listSessions(appDirOf(p.dir, p.app.slug), p.dir);
      const report = readReport(p.dir);
      if (sessionsNow.length && !report)
        warnings.push(
          "no discovery report yet: write it with demo_rec_discovery report (what discovery found, and the guidance this storyboard should follow); the user reads it on the Project page",
        );
      else if (
        report &&
        sessionsNow.some((s) => !report.coverage.sessions.some((x) => x.id === s.id))
      )
        warnings.push(
          `the discovery report v${report.version} does not cover the newest discovery session: update it (demo_rec_discovery context, then report)`,
        );
      const known = new Set(findings.map((f) => f.id));
      for (const scene of written.storyboard.scenes)
        for (const id of scene.findings ?? [])
          if (!known.has(id))
            warnings.push(`${scene.id}: findings lists ${id}, which doesn't exist`);
      // the meaning findings (item 23): the scenes' why and so_what are built from them
      const meaningFindings = findings.filter((f) => f.kind === "meaning" && f.state !== "ignore");
      const usedIds = new Set(written.storyboard.scenes.flatMap((sc) => sc.findings ?? []));
      if (
        !meaningFindings.length &&
        findings.some((f) => f.stage === "discovery" && f.source === "agent")
      )
        warnings.push(
          "no `meaning` finding: record one per explored area (what problem it solves for this viewer, how it works, what they would conclude) and build the scenes' why and so_what on them",
        );
      else {
        const unused = meaningFindings.filter((f) => !usedIds.has(f.id));
        if (unused.length && unused.length === meaningFindings.length)
          warnings.push(
            `no scene lists a \`meaning\` finding in its findings: (${unused.map((f) => f.id).join(", ")}): link each scene to the meaning it explains`,
          );
      }
      // the narrative layer (item 23): what the voice-over explains with
      const thin = written.storyboard.scenes.filter((sc) => !sc.why || !sc.so_what);
      if (thin.length)
        warnings.push(
          `no why/so_what in ${thin.map((sc) => `${sc.id} (${[!sc.why ? "why" : "", !sc.so_what ? "so_what" : ""].filter(Boolean).join(", ")})`).join(", ")}: give each scene why (the problem it addresses, who feels it) and so_what (what the viewer should conclude), one line each; the voice-over explains with them`,
        );
      for (const scene of written.storyboard.scenes) {
        if (!scene.screen)
          warnings.push(
            `${scene.id}: no screen thumbnail (set screen: <id from a look>) — the review card will be blank`,
          );
      }
      // the length budget (item 22): the projection of the FINAL video against the brief's budget, and what to do about a gap, before the user sees the draft
      const cfgNow = rt.getConfig();
      const inputs = timingInputs(p.dir, cfgNow);
      const facts = projectFacts(p.dir, cfgNow);
      const timing = storyboardTiming(written.storyboard, inputs);
      const previous = written.version > 1 ? plannedRecord(p.dir, written.version - 1) : undefined;
      for (const w of budgetChecks(
        timing,
        previous ? { ...previous, version: written.version - 1 } : undefined,
      ))
        warnings.push(`length: ${w}`);
      if (inputs.budget)
        savePlannedFor(p.dir, written.version, inputs.budget, {
          finalMs: timing.final.ms,
          verdict: timing.verdict,
          ...(timing.words ? { words: timing.words } : {}),
          holdShare: holdShare(timing),
        });
      const lengthNote = [
        timingForDirector(timing),
        ...(facts?.needsTarget
          ? [
              "The brief names only a limit (No shorter than / No longer than) and no Target length: ask the user what to aim for (one number).",
            ]
          : []),
        ...(inputs.budget?.conflict
          ? [
              `The length budget contradicts itself: ${inputs.budget.conflict}. Ask the user; do not guess.`,
            ]
          : []),
      ].join("\n");
      if (timing.verdict === "short" || timing.verdict === "long")
        warnings.push(`length: ${timing.words}`);
      // Measured now (discovery is live), read by the panel's confidence badges (D78).
      writeStoryboardChecks(p.dir, written.version, {
        discovery: !!d && !d.isClosed,
        unknownTargets: unknownRefs,
      });
      const conf = storyboardConfidence(p.dir, written.version);
      rt.bus.publish(
        "storyboard.written",
        {
          version: written.version,
          by: "agent",
          scenes: written.storyboard.scenes.length,
          ...(written.diff ? { diff: written.diff } : {}),
          ...(warnings.length ? { warnings } : {}),
          message: written.diff
            ? formatDiff(written.diff)
            : `storyboard v${written.version} (first version)`,
        },
        p.slug,
      );
      const auto = autoAdvanceStage(p.dir, p.slug, "storyboard", written.version);
      if (auto.advanced && auto.lease) {
        rt.bus.publish(
          "autopilot.step",
          {
            lease: auto.lease.id,
            stage: "storyboard",
            version: written.version,
            message: `autopilot: auto-approved storyboard v${written.version}`,
          },
          p.slug,
        );
      }
      const panel = await rt.ensurePanel();
      return result(
        [
          `Stored storyboard v${written.version} (${written.storyboard.scenes.length} scenes) at ${written.file}.`,
          written.diff ? formatDiff(written.diff) : "First version.",
          warnings.length ? `Warnings:\n- ${warnings.join("\n- ")}` : "No warnings.",
          lengthNote,
          ...(conf ? [formatConfidence(conf, "scene")] : []),
          auto.advanced && auto.lease
            ? `Autopilot lease ${auto.lease.id}: auto-approved storyboard v${written.version} (tagged autopilot draft). Proceed directly to recording.`
            : `The user reviews it in the panel (Review tab): ${panel.url}. Wait for their [demo-panel] feedback; do not record before approval.`,
        ].join("\n") + pendingReminder(p.dir, "storyboard", written.version),
        { version: written.version, warnings, autopilotApproved: auto.advanced },
      );
    },
  });
}
