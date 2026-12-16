/**
 * demo_rec_render — the Render stage for the agent (S5 part 9, D59–D68):
 * start a draft or final render version (background engine job), check its
 * status, cancel it, list the history. No delete and no accept: only the user
 * does those, in the panel's Render tab.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ANNOTATION_TYPES } from "../annotations/types.ts";
import {
  activeAutopilotLease,
  consumeAutopilotQaFix,
  stopAutopilotLease,
} from "../autopilot/lease.ts";
import { INTERACTIVE_MODES, type InteractiveMode } from "../config.ts";
import type { Job } from "../jobs.ts";
import { formatQa, qaBlocker, readQa, renderEvent, runQaSafe } from "../qa/run.ts";
import { buildInteractiveForRender } from "../render/interactive.ts";
import {
  type RenderRequest,
  finalBlocker,
  formatRender,
  planRender,
  runRender,
} from "../render/run.ts";
import {
  type RenderRecord,
  legacyRenders,
  listRenders,
  readRender,
  updateRenderRecord,
  withRenderLock,
} from "../render/store.ts";
import { reportAs } from "../roles.ts";
import type { Runtime } from "../runtime.ts";
import { firstLine, jobFacts } from "../util/events.ts";
import { appDir } from "../workdir/layout.ts";
import { readState } from "../workdir/state.ts";
import { result } from "./common.ts";

/** Start a render as a background job (one at a time). The panel and the tool both use this. */
export function startRender(rt: Runtime, request: RenderRequest): Job<RenderRecord> {
  const p = rt.requireProject();
  const cfg = rt.getConfig();
  if (rt.jobs.running("render"))
    throw new Error("a render is already running — wait for it or cancel it");
  planRender(p.dir, cfg, request); // validate (gate, inputs, brands) before starting
  let apLease: ReturnType<typeof activeAutopilotLease>;
  if (request.by === "agent" && request.autopilotLeaseId) {
    apLease = activeAutopilotLease(p.dir, p.slug, new Date(), request.autopilotLeaseId);
    if (!apLease) {
      throw new Error(
        `Autopilot lease "${request.autopilotLeaseId}" is no longer active — render refused`,
      );
    }
  }
  const leaseSig = apLease ? rt.autopilotSignal(apLease, p.dir) : undefined;
  return rt.jobs.start<RenderRecord>(
    "render",
    p.slug,
    (signal) => {
      const linked = leaseSig ? AbortSignal.any([signal, leaseSig]) : signal;
      return runRender({
        projectDir: p.dir,
        appDir: appDir(cfg.root, p.app.slug),
        config: cfg,
        request,
        signal: linked,
        onProgress: (pr) =>
          rt.bus.publish(
            "render.progress",
            { ...pr, message: `🎞 ${request.kind} ${pr.label}` },
            p.slug,
          ),
      });
    },
    (j: Job<RenderRecord>) => {
      const rec = j.result;
      rt.bus.publish(
        "render.finished",
        {
          ...jobFacts(j),
          by: request.by,
          ...(rec
            ? renderEvent(p.dir, rec)
            : {
                kind: request.kind,
                message: `${request.kind} render ${j.status}: ${firstLine(j.error ?? "")}`,
              }),
        },
        p.slug,
      );
      rt.setStatus(undefined, true);
      const q = rec?.qa ? readQa(p.dir, rec.version) : undefined;
      let autopilotLine = "";
      // Only handle Autopilot transitions for agent renders explicitly bound to an active matching lease!
      if (request.by === "agent" && request.autopilotLeaseId && request.kind === "final") {
        const ap = activeAutopilotLease(p.dir, p.slug, new Date(), request.autopilotLeaseId);
        if (ap) {
          const blocker = rec ? qaBlocker(rec) : "final render did not complete";
          if (j.status !== "done" || !rec || blocker) {
            rt.blockAutopilot(
              p.dir,
              p.slug,
              blocker ?? `final render ${j.status}`,
              request.autopilotLeaseId,
            );
            autopilotLine = `\nAutopilot lease ${ap.id} STOPPED (blocked): ${blocker ?? `final render ${j.status}`}. Hand back to the user.`;
          } else if ((rec.qa?.high ?? 0) > 0) {
            const slot = consumeAutopilotQaFix(p.dir, p.slug, {
              expectedLeaseId: request.autopilotLeaseId,
            });
            if (slot.ok) {
              rt.bus.publish(
                "autopilot.step",
                {
                  lease: ap.id,
                  stage: "render",
                  version: rec.version,
                  message: `autopilot: QA has ${rec.qa?.high} high warning(s) — starting QA fix pass ${slot.lease.counters.qaFixPasses}/${slot.lease.maxQaFixPasses}`,
                },
                p.slug,
              );
              autopilotLine = `\nAutopilot lease ${ap.id}: ${rec.qa?.high} high-priority QA warning(s) found — QA fix pass ${slot.lease.counters.qaFixPasses}/${slot.lease.maxQaFixPasses} allocated. Fix the root cause and re-render a final.`;
            } else {
              rt.abortAutopilot(ap.id);
              rt.bus.publish(
                "autopilot.stopped",
                {
                  lease: ap.id,
                  status: "blocked",
                  version: rec.version,
                  message: `autopilot paused on final v${rec.version}: ${slot.reason}`,
                },
                p.slug,
              );
              autopilotLine = `\nAutopilot lease ${ap.id} STOPPED (${slot.reason}): present final render v${rec.version} and remaining QA notes to the user.`;
            }
          } else {
            const done = stopAutopilotLease(p.dir, {
              status: "completed",
              expectedLeaseId: request.autopilotLeaseId,
              reason: `Autopilot first cut ready (final render v${rec.version})`,
            });
            rt.abortAutopilot(ap.id);
            rt.bus.publish(
              "autopilot.completed",
              {
                lease: done?.id ?? ap.id,
                version: rec.version,
                message: `autopilot first cut ready: final render v${rec.version} (unapproved — review in Render tab)`,
              },
              p.slug,
            );
            autopilotLine = `\nAutopilot lease ${ap.id} COMPLETED: final render v${rec.version} is ready as an unapproved first cut for user review.`;
          }
        }
      }
      const text = rec
        ? `${rec?.qa ? reportAs("QA reviewer") : reportAs("Cutter")} ${formatRender(rec)}${q && rec.qa ? `\n${formatQa(q, rec.qa)}` : ""}${request.kind === "final" ? `\n${rec.qa?.status === "blocked" ? "QA blocks accepting it: the user fixes (Apply fixes) or confirms each blocking item in the Render tab." : "The user can accept it as the deliverable in the Render tab."}` : ""}${autopilotLine}`
        : `${reportAs("Cutter")} Render ${j.status}: ${j.error ?? "unknown error"}`;
      // The agent asked → it gets the report as a turn; the panel asked → a quiet note (D63). A cancel is always quiet: the user stopped it (item 24).
      if (request.by === "agent" && j.status !== "cancelled") rt.reportToAgent(text);
      else rt.tellAgent(text);
    },
  );
}

/** Re-run QA of a final as a background job (shares the render slot: one at a time). */
export function startQa(rt: Runtime, version: number, by: RenderRecord["by"]): Job<RenderRecord> {
  const p = rt.requireProject();
  const cfg = rt.getConfig();
  if (rt.jobs.running("render")) throw new Error("a render is running — wait for it");
  const rec = readRender(p.dir, version);
  if (!rec) throw new Error(`render v${version} does not exist`);
  if (rec.kind !== "final") throw new Error("QA is for final renders");
  const job = rt.jobs.start<RenderRecord>(
    "render",
    p.slug,
    async (signal) => {
      rt.bus.publish(
        "render.progress",
        {
          done: 0,
          total: 1,
          label: "QA",
          message: `🔎 Checking render v${version}: nothing is rendered`,
        },
        p.slug,
      );
      const qa = await runQaSafe({
        projectDir: p.dir,
        config: cfg,
        rec,
        signal,
        onProgress: (qp) => {
          rt.bus.publish(
            "render.progress",
            {
              done: qp.done,
              total: qp.total,
              label: `QA · ${qp.label}`,
              message: `🔎 Checking render v${version} (${Math.round((qp.done / qp.total) * 100)}%): ${qp.label}`,
            },
            p.slug,
          );
        },
      });
      return await withRenderLock(p.dir, version, () =>
        updateRenderRecord(p.dir, version, (latest) => {
          latest.qa = qa;
        }),
      );
    },
    (j: Job<RenderRecord>) => {
      rt.bus.publish(
        "render.qa",
        {
          ...jobFacts(j),
          version,
          ...(j.result?.qa ? { qa: renderEvent(p.dir, j.result).qa } : {}),
          message: j.result?.qa
            ? `QA of render v${version}: ${j.result.qa.status} · ${j.result.qa.blocking} hard stop(s)${j.result.qa.confirmed ? ` (${j.result.qa.confirmed} confirmed)` : ""} · ${j.result.qa.warnings} warning(s)`
            : `QA of render v${version} ${j.status}: ${firstLine(j.error ?? "")}`,
        },
        p.slug,
      );
      const r = j.result;
      const q = r ? readQa(p.dir, version) : undefined;
      const text =
        r?.qa && q
          ? `${reportAs("QA reviewer")} ${formatQa(q, r.qa)}`
          : `${reportAs("QA reviewer")} QA of render v${version} ${j.status}: ${j.error ?? ""}`;
      if (by === "agent" && j.status !== "cancelled") rt.reportToAgent(text);
      else rt.tellAgent(text);
    },
  );
  job.label = "Quality check";
  return job;
}

export function rendersSummary(projectDir: string): string {
  const all = listRenders(projectDir);
  const legacy = legacyRenders(projectDir);
  const state = readState(projectDir);
  const accepted = state?.accepted.render ?? {};
  if (!all.length && !legacy.length) return "No renders yet.";
  const lines = all.slice(0, 12).map((r) => {
    const files = r.deleted ? " · files deleted" : r.pruned ? " · files pruned" : "";
    return `- v${r.version} ${r.kind}${accepted[String(r.version)] ? " ✔ accepted" : ""} (${r.status}) · annotations ${r.basedOn.annotations !== undefined ? `v${r.basedOn.annotations}${r.fromDraft ? "*" : ""}` : "none"} · ${r.variants.map((v) => v.key).join(", ") || "—"}${files}`;
  });
  if (all.length > 12) lines.push(`… ${all.length - 12} older`);
  if (legacy.length)
    lines.push(
      `legacy (before the Render stage): ${legacy.map((l) => `edit v${l.edit}/${l.variant}`).join(", ")}`,
    );
  const why = finalBlocker(projectDir);
  lines.push(why ? `Final: not possible yet — ${why}` : "Final: possible (annotations accepted).");
  return lines.join("\n");
}

export function registerRenderTool(pi: ExtensionAPI, rt: Runtime): void {
  pi.registerTool({
    name: "demo_rec_render",
    label: "Demo render",
    description:
      "Render stage (background engine job, no LLM/TTS). start: a new render version — kind draft (any annotation version, full video only, " +
      "960×540, DRAFT tag) or final (needs an accepted annotation version; full + scenes + transcript VTT + callouts SRT + poster at full size). " +
      'Options (all optional: a FINAL takes what is not given from the config, render.brands / subtitles / logoBug / annotationTypes / interactive, so do not ask the user for them): brands (several → one variant each), annotationTypes ("all" or a list, e.g. ["chapter"] or [] for none — the annotation version ' +
      "stays as approved), subtitles (also writes *.subtitled.mp4), logoBug, interactive (none | bundle | standalone | both — builds a branded interactive HTML walkthrough alongside or as a single-file alternative to MP4). interactive (action): build interactive walkthrough HTML for an existing completed final render without re-encoding MP4. Every final gets QA automatically (values said vs. shown, error " +
      "toasts, sync drift, frozen/black/silent stretches, redaction gaps); qa: show a final's report. status / cancel / list. You get a [demo-recording] message when it's " +
      "done — don't poll. The user accepts the deliverable and deletes renders in the panel; you cannot.",
    parameters: Type.Object({
      action: StringEnum(["start", "interactive", "status", "cancel", "list", "qa"] as const),
      version: Type.Optional(
        Type.Number({
          description:
            "qa / interactive: the final render version to inspect or build interactive HTML for (default: newest final)",
        }),
      ),
      interactive: Type.Optional(
        StringEnum(INTERACTIVE_MODES, {
          description:
            'start / interactive: interactive HTML mode — "none", "bundle" (HTML + MP4 + zip), "standalone" (single-file HTML with keyframes & audio, zero MP4), or "both"',
        }),
      ),
      variant: Type.Optional(
        Type.String({
          description: "interactive: optional variant key or brand name (default: all variants)",
        }),
      ),
      kind: Type.Optional(
        StringEnum(["draft", "final"] as const, { description: "start: default draft" }),
      ),
      annotations: Type.Optional(
        Type.Union([Type.Number(), Type.Literal("none")], {
          description:
            'start: annotation version (default: the working line\'s); "none" = no annotations (drafts)',
        }),
      ),
      brands: Type.Optional(
        Type.Array(Type.String(), { description: "start: brand packages (default: config brand)" }),
      ),
      annotationTypes: Type.Optional(
        Type.Union([Type.Literal("all"), Type.Array(StringEnum(ANNOTATION_TYPES))], {
          description: "start: which annotation types to include (default all enabled)",
        }),
      ),
      subtitles: Type.Optional(
        Type.Boolean({ description: "start: also write videos with burned-in subtitles" }),
      ),
      logoBug: Type.Optional(
        Type.Boolean({ description: "start: show the brand's logo bug (default true)" }),
      ),
      confirmUnredacted: Type.Optional(
        Type.Boolean({
          description:
            "start: only when the user explicitly confirmed leaving enabled redactions out",
        }),
      ),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      rt.bindUi(ctx?.ui);
      const p = rt.requireProject();
      switch (params.action) {
        case "list":
          return result(rendersSummary(p.dir));
        case "qa": {
          const v = params.version ?? listRenders(p.dir).find((r) => r.kind === "final")?.version;
          if (v === undefined) return result("No final render yet.");
          const rec = readRender(p.dir, v);
          const q = readQa(p.dir, v);
          return result(rec?.qa && q ? formatQa(q, rec.qa) : `render v${v}: QA not run yet`);
        }
        case "status": {
          const j = rt.jobs.latest("render");
          return result(
            j
              ? `${j.id}: ${j.status}${j.error ? ` — ${j.error}` : ""}`
              : "no render job in this session",
          );
        }
        case "cancel": {
          const j = rt.jobs.running("render");
          if (j) j.controller.abort();
          return result(j ? `cancelling ${j.id}` : "no render running");
        }
        case "interactive": {
          const cfg = rt.getConfig();
          if (params.interactive === "none") {
            throw new Error(
              'action "interactive" requires mode "bundle", "standalone", or "both" (not "none")',
            );
          }
          const v =
            params.version ??
            listRenders(p.dir).find(
              (r) => r.kind === "final" && r.status === "done" && !r.deleted && !r.pruned,
            )?.version;
          if (v === undefined)
            throw new Error("No usable completed final render yet — render a final first.");
          const mode: Exclude<InteractiveMode, "none"> = params.interactive ?? "both";
          const job = `interactive-v${v}-${crypto.randomUUID().slice(0, 8)}`;
          let built: Awaited<ReturnType<typeof buildInteractiveForRender>>;
          try {
            built = await buildInteractiveForRender({
              projectDir: p.dir,
              appDir: appDir(cfg.root, p.app.slug),
              config: cfg,
              version: v,
              ...(params.variant ? { variantKey: params.variant } : {}),
              mode,
              ...(signal ? { signal } : {}),
              onProgress: (prog) => {
                rt.bus.publish(
                  "interactive.progress",
                  {
                    job,
                    version: v,
                    mode,
                    done: prog.done,
                    total: prog.total,
                    label: prog.label,
                    message: `render v${v} interactive (${prog.done}/${prog.total}): ${prog.label}`,
                  },
                  p.slug,
                );
              },
            });
          } catch (err) {
            rt.bus.publish(
              "interactive.failed",
              {
                job,
                version: v,
                mode,
                by: "agent",
                status: "failed",
                message: `render v${v}: interactive failed — ${(err as Error).message}`,
              },
              p.slug,
            );
            throw err;
          }
          rt.bus.publish(
            "render.interactive",
            {
              job,
              version: v,
              by: "agent",
              mode,
              variants: built.map((b) => b.variantKey),
              message: `built interactive walkthrough (${mode}) for render v${v}`,
            },
            p.slug,
          );
          const lines = built.map(
            (b) =>
              `- ${b.variantKey}: ${[
                b.absolutePaths.interactive ? `bundle: ${b.absolutePaths.interactive}` : null,
                b.absolutePaths.interactiveZip ? `zip: ${b.absolutePaths.interactiveZip}` : null,
                b.absolutePaths.interactiveStandalone
                  ? `standalone: ${b.absolutePaths.interactiveStandalone}`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}`,
          );
          return result(
            `Built interactive walkthrough (${mode}) for render v${v}:\n${lines.join("\n")}`,
            {
              version: v,
              mode,
              built,
            },
          );
        }
        case "start": {
          const apLease = activeAutopilotLease(p.dir, p.slug);
          if (apLease && params.confirmUnredacted) {
            throw new Error(
              "Autopilot cannot bypass enabled privacy redactions (confirmUnredacted requires explicit human action outside Autopilot)",
            );
          }
          const job = startRender(rt, {
            kind: params.kind ?? "draft",
            ...(params.annotations === "none"
              ? { annotations: null }
              : params.annotations !== undefined
                ? { annotations: params.annotations }
                : {}),
            ...(params.brands?.length ? { brands: params.brands } : {}),
            options: {
              ...(params.annotationTypes !== undefined
                ? { annotationTypes: params.annotationTypes }
                : {}),
              ...(params.subtitles !== undefined ? { subtitles: params.subtitles } : {}),
              ...(params.logoBug !== undefined ? { logoBug: params.logoBug } : {}),
              ...(params.interactive !== undefined ? { interactive: params.interactive } : {}),
            },
            ...(params.confirmUnredacted ? { confirmUnredacted: true } : {}),
            ...(apLease ? { autopilotLeaseId: apLease.id } : {}),
            by: "agent",
          });
          return result(
            `Render started (${job.id}). You'll get a [demo-recording] message when it's done — don't poll.`,
            { job: job.id },
          );
        }
      }
    },
  });
}
