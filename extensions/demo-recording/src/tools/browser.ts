/**
 * demo_rec_browser — the discovery browser (S2). Vision-first: `look` returns
 * a screenshot (source of truth, D4) plus an aria digest (exact values and
 * role/name targets). `act` drives the virtual cursor behind the safety net.
 */

import fs from "node:fs";
import path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { checkBeforeStart } from "../auth/session.ts";
import { activeAutopilotLease } from "../autopilot/lease.ts";
import { projectBudget } from "../budget/project.ts";
import { priceAreas } from "../budget/scope.ts";
import { type FanoutLaneSpec, runDiscoveryFanout } from "../discovery/lanes.ts";
import { type FanoutResult, formatFanoutReport } from "../discovery/merge.ts";
import { formatDiscoveryProgress } from "../discovery/progress.ts";
import { pendingRequest, startRequest } from "../discovery/requests.ts";
import { type ActParams, DiscoverySession, type LookResult } from "../discovery/session.ts";
import { surveyLine } from "../discovery/survey.ts";
import { contextWarning, resolveLaneModelSpecs, visionWarning } from "../models.ts";
import type { Runtime } from "../runtime.ts";
import { appDir } from "../workdir/layout.ts";
import { setPhase } from "../workdir/state.ts";
import { TargetSchema, type ToolContent, result, text, toTarget } from "./common.ts";

function lookContent(look: LookResult, progress?: string): ToolContent[] {
  const b = look.budget;
  return [
    { type: "image", data: look.jpeg.toString("base64"), mimeType: "image/jpeg" },
    text(
      `screen ${look.screen} — ${look.title} — ${look.url}\n` +
        `budget: screens ${b.screens}, actions ${b.actions}, minutes ${b.minutes}${b.exhausted ? " — EXHAUSTED: write the storyboard now" : ""}\n` +
        `${progress ? `progress: ${progress}\n` : ""}` +
        `aria digest (use these role/name pairs as targets):\n${look.digest}`,
    ),
  ];
}

export function registerBrowserTool(pi: ExtensionAPI, rt: Runtime): void {
  pi.registerTool({
    name: "demo_rec_browser",
    label: "Demo discovery browser",
    description:
      "Discovery browser for demo-recording (phase 1). open: start a session on the active project's app. " +
      "look: screenshot (source of truth) + aria digest with exact values and role/name targets; returns a screen id usable as a storyboard scene thumbnail. " +
      "act: click | hover | type | press | scroll | goto | back | wait, using storyboard target syntax ({role, name} preferred) — every action passes a safety check " +
      "(destructive/financial/sharing actions are blocked; state-changing ones are allowed but audited and shown to the user). " +
      "survey: the ENGINE visits the app's navigation by itself (about 2 s a page, up to max pages, default 24; or only the given paths) and returns a contact sheet and one line per page (headings, rows, whether it loads more on scroll): do it once right after open and plan, then go deep only where it matters. Surveyed pages do not use the screen budget. " +
      "act with steps: [...] runs up to 8 actions in ONE call (a route walk: goto, scroll, click …) and returns one look of where it ends: use it instead of one call per step. " +
      "Every browser call has a deadline: a browser that does not answer is restarted on the same page and you are told. A list that loads more on scroll extends once, then scrolls stay inside what is loaded. " +
      'plan: right after the first look, declare the areas you will explore (areas: [...], with routes: {area: ["/path"]} so looks and actions are counted for the right area); progress is MEASURED from what you saw, so marking an area done (done: name) does not move it by itself. An area you will not explore is left out on purpose with drop + why. The storyboard is refused while a declared area was never seen or dropped. ' +
      "fanout: (opt-in S6 parallel discovery; effective limit is the Start Discovery request's Lanes choice when present, otherwise Config discovery.lanes; must be > 1) after open + plan + survey, run 2–6 independent read-only explorer lanes concurrently (each with its own browser sharing the app login, per-lane budget slice, and vision model), then merge screens, targets, measured coverage, and deduplicated findings back into this session. State-changing flows stay in the serial phase. " +
      "close: end the session. Budgets for screens/actions/minutes are enforced.",
    parameters: Type.Object({
      action: StringEnum(["open", "look", "act", "survey", "plan", "fanout", "close"] as const),
      step: Type.Optional(
        StringEnum(["click", "hover", "type", "press", "scroll", "goto", "back", "wait"] as const, {
          description: "act: what to do",
        }),
      ),
      target: Type.Optional(TargetSchema),
      text: Type.Optional(Type.String({ description: "act type: text to type" })),
      submit: Type.Optional(Type.Boolean({ description: "act type: press Enter afterwards" })),
      clear: Type.Optional(Type.Boolean({ description: "act type: clear the field first" })),
      key: Type.Optional(
        Type.String({ description: "act press: key, e.g. Enter, Escape, ArrowDown" }),
      ),
      dy: Type.Optional(
        Type.Number({
          description:
            "act scroll: pixels (positive = down); omit with a target to scroll it into view",
        }),
      ),
      url: Type.Optional(Type.String({ description: "act goto: absolute or app-relative URL" })),
      ms: Type.Optional(
        Type.Number({ description: "act wait: milliseconds (or timeout when a target is given)" }),
      ),
      areas: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "plan: the app areas you intend to explore, in order (drives the user's progress estimate)",
        }),
      ),
      routes: Type.Optional(
        Type.Record(Type.String(), Type.Array(Type.String()), {
          description:
            'plan: routes per declared area, e.g. {"Search": ["/search"], "Cart": ["/cart", "/checkout"]}. Looks and actions on those pages are counted for that area; without routes they count for the area you are working on',
        }),
      ),
      done: Type.Optional(
        Type.String({
          description:
            "plan: say this area is explored. Progress still counts only what was seen there: an area marked done with nothing seen is flagged",
        }),
      ),
      drop: Type.Optional(
        Type.String({
          description:
            "plan: leave this declared area out on purpose (needs why). The storyboard check accepts a dropped area; it refuses an area nobody saw",
        }),
      ),
      why: Type.Optional(
        Type.String({ description: "plan drop: one sentence, why this area is left out" }),
      ),
      look: Type.Optional(
        Type.Boolean({ description: "act: return a fresh look afterwards (default true)" }),
      ),
      steps: Type.Optional(
        Type.Array(
          Type.Object({
            step: StringEnum(
              ["click", "hover", "type", "press", "scroll", "goto", "back", "wait"] as const,
              { description: "what to do" },
            ),
            target: Type.Optional(TargetSchema),
            text: Type.Optional(Type.String()),
            submit: Type.Optional(Type.Boolean()),
            clear: Type.Optional(Type.Boolean()),
            key: Type.Optional(Type.String()),
            dy: Type.Optional(Type.Number()),
            url: Type.Optional(Type.String()),
            ms: Type.Optional(Type.Number()),
          }),
          {
            maxItems: 8,
            description:
              "act: several actions in one call, in order (at most 8); it stops at the first one that fails and says which. One look of the end state follows (look: false for none)",
          },
        ),
      ),
      paths: Type.Optional(
        Type.Array(Type.String(), {
          description:
            'survey: only these paths (e.g. ["/issues/", "/explore/traces/"]) instead of the navigation the page shows',
        }),
      ),
      max: Type.Optional(
        Type.Number({ description: "survey: at most this many pages (default 24, at most 60)" }),
      ),
      full_digest: Type.Optional(
        Type.Boolean({
          description:
            "look / act: send the whole aria digest, including the navigation that has not changed since the last look (default: that is one line)",
        }),
      ),
      full_page: Type.Optional(
        Type.Boolean({ description: "look: capture the full scrollable page" }),
      ),
      headed: Type.Optional(
        Type.Boolean({
          description:
            "open: show the browser window (default headless; the panel shows screenshots)",
        }),
      ),
      lanes: Type.Optional(
        Type.Array(
          Type.Object({
            area: Type.String({ description: "Declared area name to explore in this lane" }),
            goal: Type.String({ description: "What this lane should investigate and verify" }),
            startUrl: Type.Optional(
              Type.String({
                description:
                  "Starting path or same-origin URL (e.g. '/search'); defaults to the app base URL",
              }),
            ),
            routes: Type.Optional(
              Type.Array(Type.String(), {
                description: "Optional route hints belonging to this area",
              }),
            ),
          }),
          {
            minItems: 2,
            maxItems: 6,
            description:
              "fanout: 2–6 independent read-only areas to explore concurrently (S6 parallel discovery)",
          },
        ),
      ),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      rt.bindUi(ctx?.ui);
      switch (params.action) {
        case "open": {
          const p = rt.requireProject();
          await rt.closeDiscovery();
          await rt.closeKeptWindows(); // a window kept open from the last session goes now: one at a time
          const cfg = rt.getConfig();
          const statePath = path.join(appDir(cfg.root, p.app.slug), "auth", "state.json");
          // Capture the active Autopilot lease (if any) once when opening discovery so unrelated manual
          // sessions or later replacement leases are never affected by this session's hard stops.
          const openLease = activeAutopilotLease(p.dir, p.slug);
          const openLeaseId = openLease?.id;
          const login = await checkBeforeStart({ root: cfg.root, app: p.app });
          if (!login.ok) {
            if (openLeaseId) {
              rt.blockAutopilot(p.dir, p.slug, `login expired: ${login.message}`, openLeaseId);
            }
            rt.bus.publish("auth.expired", { app: p.app.slug, message: login.message }, p.slug);
            throw new Error(login.message);
          }
          // a request from the Project page (Start / Enhance) brings the budget the user chose; otherwise Config's
          const asked = pendingRequest(p.dir);
          rt.discovery = await DiscoverySession.open({
            root: cfg.root,
            app: p.app,
            viewport: { width: cfg.viewport.width, height: cfg.viewport.height },
            budgets: asked?.budget ?? cfg.budgets,
            heartbeatSec: cfg.discovery.heartbeatSec,
            callTimeoutSec: cfg.discovery.callTimeoutSec,
            browserLog: cfg.discovery.browserLog,
            browserMemoryMb: cfg.discovery.browserMemoryMb,
            settleMaxMs: cfg.discovery.settleMaxMs,
            ...(asked ? { request: asked.id } : {}),
            ...(asked?.lanes !== undefined ? { requestLanes: asked.lanes } : {}),
            bus: rt.bus,
            project: p.slug,
            // the Start window's switch shows the window in front and keeps it open afterwards; the Director's own `headed` only shows it
            ...(params.headed || asked?.headed ? { headed: true } : {}),
            ...(asked?.headed ? { keepOpen: true } : {}),
            // the autoheal only looks: an action that would change something is blocked
            ...(asked?.mode === "heal" ? { readOnly: true } : {}),
            ...(fs.existsSync(statePath) ? { storageState: statePath } : {}),
          });
          if (asked) {
            startRequest(p.dir, asked.id, rt.discovery.id);
            rt.bus.publish(
              "discovery.request-taken",
              {
                request: asked.id,
                session: rt.discovery.id,
                message: `the session took request ${asked.id}: ${asked.budget.discoveryScreens} screens, ${asked.budget.discoveryActions} actions, ${asked.budget.discoveryMinutes} minutes`,
              },
              p.slug,
            );
          }
          if (p.state.phase === "brief") setPhase(p.dir, "discovery");
          await rt.ensurePanel();
          const look = await rt.discovery.look();
          const warnings = [visionWarning(ctx?.model), contextWarning(ctx?.model)].filter(
            (w): w is string => !!w,
          );
          for (const w of warnings) rt.bus.publish("model.warning", { message: w }, p.slug);
          return result(
            [
              text(
                `discovery session ${rt.discovery.id} opened on ${p.app.baseUrl}${warnings.length ? `\n${warnings.join("\n")}` : ""}`,
              ),
              ...lookContent(look, progressLine(rt)),
            ],
            {
              session: rt.discovery.id,
            },
          );
        }
        case "look": {
          const d = requireSession(rt);
          return result(
            lookContent(
              await d.look(
                {
                  ...(params.full_page ? { fullPage: true } : {}),
                  ...(params.full_digest ? { fullDigest: true } : {}),
                },
                signal,
              ),
              progressLine(rt),
            ),
          );
        }
        case "act": {
          const d = requireSession(rt);
          const one = (x: {
            step?: string;
            target?: unknown;
            text?: string;
            submit?: boolean;
            clear?: boolean;
            key?: string;
            dy?: number;
            url?: string;
            ms?: number;
          }): ActParams => {
            if (!x.step)
              throw new Error(
                "act needs step (click | hover | type | press | scroll | goto | back | wait)",
              );
            const target = toTarget(x.target as never);
            const act: ActParams = { action: x.step as ActParams["action"] };
            if (target) act.target = target;
            if (x.text !== undefined) act.text = x.text;
            if (x.submit !== undefined) act.submit = x.submit;
            if (x.clear !== undefined) act.clear = x.clear;
            if (x.key !== undefined) act.key = x.key;
            if (x.dy !== undefined) act.dy = x.dy;
            if (x.url !== undefined) act.url = x.url;
            if (x.ms !== undefined) act.ms = x.ms;
            return act;
          };
          const say = (r: Awaited<ReturnType<typeof d.act>>) =>
            `${r.action}: ${r.verdict.level.toUpperCase()}${r.verdict.reason ? ` (${r.verdict.reason})` : ""}` +
            `${r.urlChanged ? ` → navigated to ${r.url}` : ""}${r.note ? ` — ${r.note}` : ""}` +
            `${r.verifiedTarget ? `\nverified storyboard target: ${JSON.stringify(r.verifiedTarget)}` : ""}`;
          const lookOpts = params.full_digest ? { fullDigest: true } : {};
          const pAct = rt.activeProject();
          const actLease = pAct ? activeAutopilotLease(pAct.dir, pAct.slug) : undefined;
          const actLeaseId = actLease?.id;
          const actSignal =
            actLease && pAct
              ? signal
                ? AbortSignal.any([signal, rt.autopilotSignal(actLease, pAct.dir)])
                : rt.autopilotSignal(actLease, pAct.dir)
              : signal;
          const onActError = (err: unknown) => {
            if (!actLeaseId || !pAct) return;
            const msg = err instanceof Error ? err.message : String(err);
            if (/^blocked\b|safety blocked|blocked by/i.test(msg)) {
              rt.blockAutopilot(pAct.dir, pAct.slug, `discovery safety block: ${msg}`, actLeaseId);
            }
          };
          if (params.steps?.length) {
            // a route walk in one call: stops at the first step that fails and says which; one look of where it ended
            const lines: string[] = [];
            let failed = false;
            for (const [i, x] of params.steps.slice(0, 8).entries()) {
              try {
                lines.push(`${i + 1}. ${say(await d.act(one(x), actSignal))}`);
              } catch (err) {
                onActError(err);
                lines.push(`${i + 1}. ${x.step} FAILED: ${(err as Error).message}`);
                failed = true;
                break;
              }
            }
            const head = `${lines.length} of ${Math.min(params.steps.length, 8)} steps${failed ? " (stopped at the first failure)" : ""}:\n${lines.join("\n")}`;
            if (params.look === false || d.isClosed) return result(head);
            return result(
              [text(head), ...lookContent(await d.look(lookOpts, actSignal), progressLine(rt))],
              {},
            );
          }
          let r: Awaited<ReturnType<typeof d.act>>;
          try {
            r = await d.act(one(params), actSignal);
          } catch (err) {
            onActError(err);
            throw err;
          }
          const summary = say(r);
          if (params.look === false) return result(summary, { verdict: r.verdict });
          return result(
            [text(summary), ...lookContent(await d.look(lookOpts, signal), progressLine(rt))],
            { verdict: r.verdict },
          );
        }
        case "survey": {
          const d = requireSession(rt);
          const sv = await d.survey(
            {
              ...(params.paths?.length ? { paths: params.paths } : {}),
              ...(params.max ? { max: params.max } : {}),
            },
            signal,
          );
          const seen = sv.pages.filter((p) => p.status === "seen");
          const lines = sv.pages.map(surveyLine);
          const extending = seen.filter((p) => p.extends).length;
          const notSeen = sv.pages.length - seen.length;
          const head = [
            `survey: ${seen.length} page${seen.length === 1 ? "" : "s"} seen${notSeen ? `, ${notSeen} not (skipped or failed)` : ""} in ${(sv.ms / 1000).toFixed(1)} s${extending ? `; ${extending} load${extending === 1 ? "s" : ""} more on scroll and ${extending === 1 ? "was" : "were"} extended once` : ""}.`,
            "These screens are in the log and the sitemap; they did not use the screen budget. Now choose the few pages that serve the brief and go deep there with look and act (steps: [...] walks a route in one call). Do not survey again.",
          ].join("\n");
          return result([
            text(`${head}\n\n${lines.join("\n")}\n\n${progressLine(rt) ?? ""}`),
            ...sv.sheets.map((j) => ({
              type: "image" as const,
              data: j.toString("base64"),
              mimeType: "image/jpeg",
            })),
          ]);
        }
        case "plan": {
          const d = requireSession(rt);
          if (params.areas?.length) d.setPlan(params.areas, params.routes);
          else if (params.routes)
            throw new Error("routes go with areas: declare the areas in the same call");
          if (params.done) d.markDone(params.done);
          if (params.drop) d.dropArea(params.drop, params.why ?? "");
          if (!params.areas?.length && !params.done && !params.drop)
            throw new Error(
              "plan needs areas (declare, with routes if you can), done (an area is explored) or drop with why (leave an area out on purpose)",
            );
          // the areas against the length budget (item 22): what they cost in minutes, at one scene each
          const budget = params.areas?.length
            ? projectBudget(rt.requireProject().dir, rt.getConfig())
            : undefined;
          const price =
            budget && params.areas?.length
              ? `\nLength: ${priceAreas(params.areas.length, budget)}. Price any area you add or drop the same way.`
              : "";
          return result(`${progressLine(rt) ?? "plan updated"}${price}`);
        }
        case "fanout": {
          const p = rt.requireProject();
          const d = requireSession(rt, p);
          const cfg = rt.getConfig();
          const requested = params.lanes ?? [];
          if (requested.length < 2 || requested.length > 6) {
            throw new Error(
              `fanout requires 2 to 6 lanes (got ${requested.length}); for a single area use serial look/act`,
            );
          }
          const reqLanes = d.requestedLanes();
          const maxLanes = reqLanes ?? cfg.discovery.lanes;
          if (maxLanes <= 1) {
            throw new Error(
              reqLanes !== undefined
                ? "parallel discovery lanes are disabled for this run (Start discovery selected 1 · serial). Start a new discovery request with 2+ lanes or continue serially with look/act."
                : `parallel discovery lanes are opt-in (discovery.lanes is ${cfg.discovery.lanes}). Set discovery.lanes (2..6) in Config, pick 2+ lanes in Start discovery, or continue serially with look/act.`,
            );
          }
          if (requested.length > maxLanes) {
            throw new Error(
              reqLanes !== undefined
                ? `requested ${requested.length} lanes, but this run's Start discovery request is capped at ${maxLanes} — pass at most ${maxLanes} lanes or start a new request with more lanes`
                : `requested ${requested.length} lanes, but discovery.lanes is capped at ${maxLanes} — pass at most ${maxLanes} lanes or raise discovery.lanes in Config`,
            );
          }
          const access = rt.modelAccess;
          if (!access) {
            throw new Error(
              "pi's model access isn't available yet — continue discovery serially with look/act",
            );
          }
          const sessionModelInfo = (() => {
            if (!rt.sessionModel) return undefined;
            const slash = rt.sessionModel.indexOf("/");
            if (slash < 1) return undefined;
            return {
              provider: rt.sessionModel.slice(0, slash),
              id: rt.sessionModel.slice(slash + 1),
            };
          })();
          const modelSpecs = resolveLaneModelSpecs(cfg.roles.researcher?.model, sessionModelInfo);
          if (!modelSpecs.length) {
            throw new Error(
              "no model available for parallel discovery lanes — set roles.researcher.model or select a vision session model in pi",
            );
          }
          if (signal?.aborted) {
            throw new Error("parallel discovery fanout cancelled before starting");
          }
          const briefFile = path.join(p.dir, "brief.md");
          const briefText = fs.existsSync(briefFile) ? fs.readFileSync(briefFile, "utf8") : "";
          const briefSummary = briefText
            ? briefText.split("\n").slice(0, 12).join(" | ").slice(0, 400)
            : undefined;
          const laneSpecs: FanoutLaneSpec[] = requested.map((l) => ({
            area: l.area,
            goal: l.goal,
            ...(l.startUrl ? { startUrl: l.startUrl } : {}),
            ...(l.routes?.length ? { routes: l.routes } : {}),
          }));
          let partialOutcome: FanoutResult | undefined;
          const job = rt.jobs.start<FanoutResult>("lanes", p.slug, (jobSignal, runningJob) => {
            const onAbort = () => runningJob.controller.abort();
            if (signal?.aborted) runningJob.controller.abort();
            else signal?.addEventListener("abort", onAbort, { once: true });
            return runDiscoveryFanout({
              parentSession: d,
              root: cfg.root,
              projectDir: p.dir,
              projectSlug: p.slug,
              app: p.app,
              viewport: { width: cfg.viewport.width, height: cfg.viewport.height },
              briefSummary,
              lanes: laneSpecs,
              access,
              registry: rt.registry,
              modelSpecs,
              bus: rt.bus,
              callTimeoutSec: cfg.discovery.callTimeoutSec,
              browserLog: cfg.discovery.browserLog,
              browserMemoryMb: cfg.discovery.browserMemoryMb,
              settleMaxMs: cfg.discovery.settleMaxMs,
              signal: jobSignal,
            })
              .then((res) => {
                partialOutcome = res;
                if (res.status === "failed") {
                  throw new Error(
                    `all ${res.laneCount} parallel discovery lanes failed (${res.lanes.map((l) => `${l.lane}: ${l.error ?? l.summary}`).join("; ")})`,
                  );
                }
                if (res.cancelled) {
                  // Ensure model-originated aborts also mark job.status = "cancelled" (not "failed").
                  if (!runningJob.controller.signal.aborted) runningJob.controller.abort();
                  throw new Error("parallel discovery fanout cancelled");
                }
                return res;
              })
              .finally(() => {
                signal?.removeEventListener("abort", onAbort);
              });
          });
          await job.done;
          const res = job.result ?? partialOutcome;
          if (!res) {
            throw new Error(job.error ?? "parallel discovery fanout failed");
          }
          if (res.status === "failed") {
            throw new Error(job.error ?? formatFanoutReport(res));
          }
          return result(formatFanoutReport(res), {
            laneCount: res.laneCount,
            model: res.model,
            status: res.status,
            failedLanes: res.failedLanes,
            findings: res.mergedFindings.length,
            dedupedCount: res.dedupedCount,
            cancelled: res.cancelled,
            wallMs: res.wallMs,
          });
        }
        default: {
          const d = rt.discovery;
          if (!d || d.isClosed) return result("no discovery session open");
          const id = d.id;
          const budget = d.budget();
          await rt.closeDiscovery();
          return result(
            `discovery session ${id} closed (screens ${budget.screens}, actions ${budget.actions}). Artifacts: ${d.dir}`,
          );
        }
      }
    },
  });
}

function progressLine(rt: Runtime): string | undefined {
  const d = rt.discovery;
  return d && !d.isClosed ? formatDiscoveryProgress(d.progress()) : undefined;
}

function requireSession(
  rt: Runtime,
  active?: { slug: string; app: { slug: string } },
): DiscoverySession {
  const d = rt.discovery;
  if (!d || d.isClosed)
    throw new Error("no discovery session — call demo_rec_browser with action open first");
  const proj = active ?? rt.activeProject();
  if (proj && (d.appSlug !== proj.app.slug || (d.projectSlug && d.projectSlug !== proj.slug))) {
    throw new Error(
      `open discovery session ${d.id} belongs to project "${d.projectSlug ?? d.appSlug}", not active project "${proj.slug}" — close it (action="close") and open a fresh session for "${proj.slug}"`,
    );
  }
  return d;
}
