/**
 * Panel routes for Detailed Onboarding & Autopilot ("One Clean Run", Item 38 PR 2):
 *   GET  /api/autopilot         — current lease, remaining ms, defaults & latest onboarding recon
 *   POST /api/onboard-start     — trigger 5-min recon + opinionated onboarding grill (Director turn)
 *   POST /api/autopilot-start   — user-confirmed Autopilot lease grant (panel confirmation modal)
 *   POST /api/autopilot-stop    — stop active Autopilot lease & abort lease-bound jobs
 */

import {
  readAutopilotLease,
  remainingAutopilotMs,
  startAutopilotLease,
  stopAutopilotLease,
} from "../autopilot/lease.ts";
import { readRecon } from "../onboarding/recon.ts";
import type { Runtime } from "../runtime.ts";
import { recordInput } from "../workdir/inputs.ts";
import type { GetRoute, PostRoute } from "./server.ts";

function strictIntInRange(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`"${name}" must be a whole number from ${min} to ${max}`);
  }
  return raw;
}

export function autopilotRoutes(rt: Runtime): {
  get: Record<string, GetRoute>;
  post: Record<string, PostRoute>;
} {
  const requireProject = () => rt.requireProject();
  return {
    get: {
      autopilot: () => {
        const p = rt.activeProject();
        const cfg = rt.getConfig();
        const defaults = {
          reconMaxMin: cfg.onboarding.reconMaxMin,
          webSearch: cfg.onboarding.webSearch,
          defaultWallMin: cfg.autopilot.defaultWallMin,
          maxAutoHeals: cfg.autopilot.maxAutoHeals,
          maxQaFixPasses: cfg.autopilot.maxQaFixPasses,
          maxTtsChars: cfg.autopilot.maxTtsChars,
        };
        if (!p) return { project: null, defaults, lease: null, remainingMs: 0, recon: null };
        const lease = readAutopilotLease(p.dir) ?? null;
        const recon = readRecon(p.dir) ?? null;
        return {
          project: p.slug,
          appName: p.app.name,
          baseUrl: p.app.baseUrl,
          defaults,
          lease,
          remainingMs: remainingAutopilotMs(lease ?? undefined),
          recon,
        };
      },
    },
    post: {
      /** Start detailed onboarding (5-min recon + opinionated grill) via a Director turn. */
      "onboard-start": (body) => {
        const p = requireProject();
        const cfg = rt.getConfig();
        if (typeof body.project === "string" && body.project.trim() && body.project !== p.slug) {
          throw new Error(
            `active project changed from "${body.project}" to "${p.slug}" — refresh and try again`,
          );
        }
        const maxMin = strictIntInRange(body.maxMin, cfg.onboarding.reconMaxMin, 1, 15, "maxMin");
        if (body.sourcesOnly !== undefined && typeof body.sourcesOnly !== "boolean") {
          throw new Error('"sourcesOnly" must be true or false');
        }
        const sourcesOnly = body.sourcesOnly === true;
        if (body.notes !== undefined && typeof body.notes !== "string") {
          throw new Error('"notes" must be a string');
        }
        const notes = typeof body.notes === "string" ? body.notes.trim().slice(0, 1000) : "";

        recordInput(p.dir, {
          stage: "project",
          source: "panel",
          kind: "direction",
          text: `started detailed onboarding (${sourcesOnly ? "sources-only" : `max ${maxMin} min recon`})${notes ? `: ${notes}` : ""}`,
        });
        rt.bus.publish(
          "onboarding.progress",
          {
            done: 0,
            total: 1,
            message: `onboarding requested from panel (${sourcesOnly ? "sources-only" : `max ${maxMin} min`})`,
          },
          p.slug,
        );
        rt.notifyAgent(
          [
            `Run detailed onboarding for active project "${p.slug}" (${p.app.name} at ${p.app.baseUrl}) using the demo-onboard skill.`,
            `Start with demo_rec_onboard(action="recon", maxMin=${maxMin}${sourcesOnly ? ", sourcesOnly=true" : ""}) — strict ${maxMin}-minute cap.`,
            cfg.onboarding.webSearch
              ? "Public web search is enabled (zero secrets/private URLs)."
              : "Public web search is DISABLED in config (onboarding.webSearch=false) — do NOT run web_search.",
            "Then grill me with concrete opinions via ask_user_question on focus areas, audience, stance, tone/voice, length, brand, output format, and whether to proceed in standard mode or Autopilot.",
            ...(notes ? [`User notes: ${notes}`] : []),
          ].join(" "),
        );
        return { started: true, project: p.slug, maxMin, sourcesOnly };
      },

      /** Grant a user-confirmed Autopilot lease from the panel confirmation modal. */
      "autopilot-start": (body) => {
        const p = requireProject();
        const cfg = rt.getConfig();
        if (typeof body.project !== "string" || !body.project.trim()) {
          throw new Error('"project" confirmation slug is required');
        }
        if (body.project.trim() !== p.slug) {
          throw new Error(
            `active project changed from "${body.project}" to "${p.slug}" — refresh and confirm again`,
          );
        }
        const maxWallMin = strictIntInRange(
          body.maxWallMin,
          cfg.autopilot.defaultWallMin,
          5,
          120,
          "maxWallMin",
        );
        const maxTtsChars = strictIntInRange(
          body.maxTtsChars,
          cfg.autopilot.maxTtsChars,
          0,
          200_000,
          "maxTtsChars",
        );
        const maxAutoHeals = strictIntInRange(
          body.maxAutoHeals,
          cfg.autopilot.maxAutoHeals,
          0,
          5,
          "maxAutoHeals",
        );
        const maxQaFixPasses = strictIntInRange(
          body.maxQaFixPasses,
          cfg.autopilot.maxQaFixPasses,
          0,
          5,
          "maxQaFixPasses",
        );
        const prev = readAutopilotLease(p.dir);
        const lease = startAutopilotLease(p.dir, p.slug, {
          grantedBy: "panel",
          maxWallMin,
          maxTtsChars,
          maxAutoHeals,
          maxQaFixPasses,
        });
        if (prev?.status === "active" && prev.id !== lease.id) rt.abortAutopilot(prev.id);
        recordInput(p.dir, {
          stage: "project",
          source: "panel",
          kind: "direction",
          text: `granted Autopilot lease ${lease.id} (${lease.maxWallMin} min, max ${lease.maxTtsChars} TTS chars, ${lease.maxAutoHeals} heals, ${lease.maxQaFixPasses} QA fixes)`,
        });
        rt.bus.publish(
          "autopilot.started",
          {
            lease: lease.id,
            maxWallMin: lease.maxWallMin,
            maxTtsChars: lease.maxTtsChars,
            maxAutoHeals: lease.maxAutoHeals,
            maxQaFixPasses: lease.maxQaFixPasses,
            by: "panel",
            message: `autopilot granted (${lease.maxWallMin} min cap, max ${lease.maxTtsChars} TTS chars)`,
          },
          p.slug,
        );
        rt.notifyAgent(
          `[demo-autopilot] The user GRANTED Autopilot lease ${lease.id} via the panel for "${p.slug}" (${lease.maxWallMin} min cap, max ${lease.maxTtsChars} TTS chars, max ${lease.maxAutoHeals} auto-heals, max ${lease.maxQaFixPasses} QA fix passes). Run a clean end-to-end first-cut demo through final render (leaving final render unapproved for review). Stop immediately on login expiry, destructive safety blocks, QA hard stops, or cap exhaustion.`,
        );
        return { lease, remainingMs: remainingAutopilotMs(lease) };
      },

      /** Stop the active Autopilot lease & abort lease-bound work. */
      "autopilot-stop": (body) => {
        const p = requireProject();
        if (typeof body.project === "string" && body.project.trim() && body.project !== p.slug) {
          throw new Error(
            `active project changed from "${body.project}" to "${p.slug}" — refresh and try again`,
          );
        }
        const expectedLeaseId =
          typeof body.leaseId === "string" && body.leaseId.trim() ? body.leaseId.trim() : undefined;
        const stopped = stopAutopilotLease(p.dir, {
          status: "stopped",
          reason: "stopped by user in the panel",
          ...(expectedLeaseId ? { expectedLeaseId } : {}),
        });
        if (!stopped) return { stopped: false, lease: readAutopilotLease(p.dir) ?? null };
        rt.abortAutopilot(stopped.id);
        rt.bus.publish(
          "autopilot.stopped",
          {
            lease: stopped.id,
            status: stopped.status,
            by: "panel",
            message: `autopilot stopped (${stopped.id})`,
          },
          p.slug,
        );
        return { stopped: true, lease: stopped };
      },
    },
  };
}
