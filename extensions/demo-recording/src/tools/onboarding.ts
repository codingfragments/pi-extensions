/**
 * Agent tools for Detailed Onboarding (`demo_rec_onboard`) and read-only Autopilot inspection (`demo_rec_autopilot`).
 *
 * Trust boundary (P1a F15/F17):
 * - `demo_rec_onboard` only inspects local sources, checks access, and runs a strictly time-bounded read-only recon pass ("free").
 * - `demo_rec_autopilot` ONLY reads the current lease status ("free") — it has NO start/grant/extend action.
 *   Only the user can grant or stop an Autopilot lease (via `/demo autopilot start|stop` or the panel modal).
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatAutopilotStatus, readAutopilotLease } from "../autopilot/lease.ts";
import { formatReconSummary, readRecon, runOnboardingRecon } from "../onboarding/recon.ts";
import type { Runtime } from "../runtime.ts";
import { result } from "./common.ts";

export function registerOnboardingTools(pi: ExtensionAPI, rt: Runtime): void {
  pi.registerTool({
    name: "demo_rec_onboard",
    label: "Demo onboarding recon",
    description:
      "Time-bounded onboarding recon pass (default 5 min hard cap, read-only; see the demo-onboard skill). " +
      "recon: inspects brief.md & local sources, checks target app access/login (stopping cleanly to offer /demo login or sourcesOnly if blocked), " +
      "and performs a fast bounded nav crawl so you can grill the user with concrete opinions before starting discovery or Autopilot. " +
      "status: returns the latest stored recon report.",
    parameters: Type.Object({
      action: StringEnum(["recon", "status"] as const),
      maxMin: Type.Optional(
        Type.Number({
          description:
            "recon: hard wall-time cap in minutes (1..15, default from config onboarding.reconMaxMin = 5)",
        }),
      ),
      sourcesOnly: Type.Optional(
        Type.Boolean({
          description:
            "recon: skip app access & crawling and inspect only brief.md, local sources & existing findings",
        }),
      ),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      rt.bindUi(ctx?.ui);
      const p = rt.requireProject();
      const cfg = rt.getConfig();
      if (params.action === "status") {
        const existing = readRecon(p.dir);
        if (!existing) {
          return result("No onboarding recon yet — run demo_rec_onboard(action='recon') first.");
        }
        return result(formatReconSummary(existing), { recon: existing });
      }
      const maxMin = params.maxMin !== undefined ? params.maxMin : cfg.onboarding.reconMaxMin;
      if (typeof maxMin !== "number" || !Number.isFinite(maxMin) || maxMin < 0.05 || maxMin > 15) {
        throw new Error('"maxMin" must be between 0.05 and 15 minutes');
      }
      rt.bus.publish(
        "onboarding.progress",
        {
          done: 0,
          total: 1,
          message: `onboarding recon started (${params.sourcesOnly ? "sources-only" : `max ${maxMin} min`})`,
        },
        p.slug,
      );
      let report: Awaited<ReturnType<typeof runOnboardingRecon>>;
      try {
        report = await runOnboardingRecon({
          root: cfg.root,
          projectDir: p.dir,
          projectSlug: p.slug,
          app: p.app,
          maxMin,
          sourcesOnly: params.sourcesOnly === true,
          webSearchAllowed: cfg.onboarding.webSearch,
          ...(signal ? { signal } : {}),
          onProgress: (msg, done, total) => {
            rt.bus.publish(
              "onboarding.progress",
              { done, total, message: `onboarding recon: ${msg}` },
              p.slug,
            );
          },
        });
      } catch (err) {
        rt.bus.publish(
          "onboarding.failed",
          {
            message: `onboarding recon failed: ${(err as Error).message}`,
          },
          p.slug,
        );
        throw err;
      }
      rt.bus.publish(
        "onboarding.finished",
        {
          mode: report.mode,
          access: report.access.state,
          pagesVisited: report.crawl.pagesVisited,
          timedOut: report.timedOut,
          message: `onboarding recon done (${report.access.state}, ${report.crawl.pagesVisited} page(s))`,
        },
        p.slug,
      );
      return result(formatReconSummary(report), { recon: report });
    },
  });

  pi.registerTool({
    name: "demo_rec_autopilot",
    label: "Demo autopilot status",
    description:
      "Read-only status of the active project's user-granted Autopilot run lease (remaining wall-time, auto-approvals, TTS spend, auto-heal & QA fix counters). " +
      "You cannot grant, start, or extend an Autopilot lease — only the user can via /demo autopilot start or the Project tab Onboard & Autopilot modal.",
    parameters: Type.Object({
      action: StringEnum(["status"] as const),
    }),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      rt.bindUi(ctx?.ui);
      const p = rt.requireProject();
      const lease = readAutopilotLease(p.dir);
      return result(formatAutopilotStatus(lease), { lease: lease ?? null });
    },
  });
}
