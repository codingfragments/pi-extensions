/**
 * Panel API routes for the embedded contextual feedback loop.
 *
 * Feedback lives globally under `<root>/feedback/` and stays strictly out of
 * the Director's turn loop: creating/triaging feedback publishes a quiet
 * `feedback.changed` event for the panel UI and never wakes the Director.
 */

import { withPooledPages } from "../browser/pool.ts";
import type { EventBus } from "../bus.ts";
import { resolveFeedbackProjectMeta } from "../feedback/project-meta.ts";
import {
  type FeedbackContext,
  MAX_SHOT_BYTES,
  createFeedback,
  deleteFeedback,
  discardScreenshot,
  exportFeedbackMarkdown,
  feedbackCounts,
  feedbackProjects,
  listFeedbackPage,
  saveScreenshotBuffer,
  saveScreenshotDataUrl,
  updateFeedback,
} from "../feedback/store.ts";
import type { ProjectHandle } from "../workdir/layout.ts";
import type { GetRoute, PostRoute } from "./server.ts";

/** Max JSON POST body size for `feedback-shot` (6 MiB raw image ≈ 8 MiB base64 + wrapper). */
export const FEEDBACK_SHOT_MAX_BODY = Math.ceil(MAX_SHOT_BYTES * 1.4) + 64 * 1024;

export interface FeedbackRouteDeps {
  root: () => string;
  bus: EventBus;
  activeProject: () => ProjectHandle | undefined;
  /** Live panel URL (`http://127.0.0.1:<port>/?token=...`) for optional Playwright route snapshots. */
  panelUrl?: () => string | undefined;
}

function intId(body: Record<string, unknown>): number {
  const id = body.id;
  if (typeof id !== "number" || !Number.isInteger(id) || id < 1) {
    throw new Error('"id" must be a positive integer');
  }
  return id;
}

function strOpt(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function sanitizeHash(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return "#/project";
  const withHash = s.startsWith("#") ? s : `#${s}`;
  if (!withHash.startsWith("#/")) return "#/project";
  return withHash.slice(0, 300);
}

function clampDim(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : fallback;
  return Math.min(max, Math.max(min, n));
}

async function capturePanelWithPlaywright(
  panelUrl: string,
  route: string,
  opts: { width: number; height: number; theme: "macchiato" | "latte" },
): Promise<Buffer> {
  return withPooledPages(
    "feedback-snapshot",
    async (pages) => {
      const page = await pages.newPage({ viewport: { width: opts.width, height: opts.height } });
      await page.addInitScript((theme: string) => {
        try {
          localStorage.setItem("demo-rec-theme", theme);
        } catch {
          // ignore
        }
      }, opts.theme);
      const target = `${panelUrl.replace(/#.*$/, "")}${route}`;
      await page.goto(target, { waitUntil: "domcontentloaded", timeout: 15_000 });
      // Wait for shell boot, initial /api/state, and cascading screen useApi fetches to settle cleanly:
      // confirm two consecutive paint cycles + 120 ms pass with pending === 0 and no new API completions.
      const readyDeadline = Date.now() + 12_000;
      let settled = false;
      while (Date.now() < readyDeadline) {
        const remaining = Math.max(250, readyDeadline - Date.now());
        await page.waitForFunction(
          "window.__panelUp === true && window.__panelStateReady === true && (window.__panelPendingApis ?? 0) === 0",
          null,
          { timeout: remaining },
        );
        const beforeSeq = (await page.evaluate("window.__panelApiSettledSeq ?? 0")) as number;
        await page.evaluate(
          "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 120))))",
        );
        const after = (await page.evaluate(
          "({ ready: window.__panelUp === true && window.__panelStateReady === true, pending: window.__panelPendingApis ?? 0, seq: window.__panelApiSettledSeq ?? 0 })",
        )) as { ready: boolean; pending: number; seq: number };
        if (after.ready && after.pending === 0 && after.seq === beforeSeq) {
          settled = true;
          break;
        }
      }
      if (!settled) {
        throw new Error(`Timed out waiting for route ${route} to settle before snapshot`);
      }
      return await page.screenshot({ type: "png" });
    },
    { deadlineMs: 25_000 },
  );
}

export function feedbackRoutes(deps: FeedbackRouteDeps): {
  get: Record<string, GetRoute>;
  post: Record<string, PostRoute>;
} {
  return {
    get: {
      feedback: (q) => {
        const root = deps.root();
        const status = q.get("status") ?? undefined;
        const kind = q.get("kind") ?? undefined;
        const project = q.get("project") ?? undefined;
        const limitRaw = q.get("limit");
        const offsetRaw = q.get("offset");
        const parsedLimit = limitRaw ? Number(limitRaw) : 200;
        const parsedOffset = offsetRaw ? Number(offsetRaw) : 0;
        const page = listFeedbackPage(root, {
          status,
          kind,
          project,
          limit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 200,
          offset: Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0,
        });
        const counts = feedbackCounts(root, { project });
        const allCounts = feedbackCounts(root);
        const projects = feedbackProjects(root);
        const active = deps.activeProject();
        return {
          items: page.items,
          totalMatching: page.totalMatching,
          hasMore: page.hasMore,
          counts,
          allCounts,
          projects,
          activeProject: active?.slug ?? null,
        };
      },
      "feedback-export": (q) => {
        const root = deps.root();
        const limitRaw = q.get("limit");
        const parsedLimit = limitRaw ? Number(limitRaw) : undefined;
        return exportFeedbackMarkdown(root, {
          status: q.get("status") ?? undefined,
          kind: q.get("kind") ?? undefined,
          project: q.get("project") ?? undefined,
          limit:
            parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
              ? parsedLimit
              : undefined,
        });
      },
    },
    post: {
      "feedback-create": (body) => {
        const root = deps.root();
        const active = deps.activeProject();
        const context =
          body.context && typeof body.context === "object" && !Array.isArray(body.context)
            ? (body.context as FeedbackContext)
            : {};
        const requestedProject = body.project === null ? null : strOpt(body.project);
        const requestedAppName = body.appName === null ? null : strOpt(body.appName);
        const meta = resolveFeedbackProjectMeta(
          root,
          requestedProject,
          requestedAppName,
          active ? { slug: active.slug, appName: active.app.name } : null,
        );
        const item = createFeedback(root, {
          kind: strOpt(body.kind),
          priority: strOpt(body.priority),
          title: String(body.title ?? ""),
          notes: strOpt(body.notes),
          project: meta.project,
          appName: meta.appName,
          route: strOpt(body.route),
          context,
          screenshot: body.screenshot === null ? null : strOpt(body.screenshot),
        });
        deps.bus.publish(
          "feedback.changed",
          {
            id: item.id,
            action: "create",
            message: `feedback #${item.id} captured: ${item.title}`,
          },
          item.project ?? undefined,
        );
        return { item, counts: feedbackCounts(root) };
      },
      "feedback-update": (body) => {
        const root = deps.root();
        const id = intId(body);
        const item = updateFeedback(root, id, {
          status: strOpt(body.status),
          kind: strOpt(body.kind),
          priority: strOpt(body.priority),
          title: strOpt(body.title),
          notes: strOpt(body.notes),
          resolutionNote: strOpt(body.resolutionNote),
        });
        deps.bus.publish(
          "feedback.changed",
          {
            id: item.id,
            action: "update",
            status: item.status,
            message: `feedback #${item.id} updated (${item.status})`,
          },
          item.project ?? undefined,
        );
        return { item, counts: feedbackCounts(root) };
      },
      "feedback-delete": (body) => {
        const root = deps.root();
        const id = intId(body);
        const deleted = deleteFeedback(root, id, { removeScreenshot: true });
        if (!deleted) throw new Error(`Feedback item #${id} not found`);
        deps.bus.publish("feedback.changed", {
          id,
          action: "delete",
          message: `feedback #${id} deleted`,
        });
        return { ok: true, deleted, counts: feedbackCounts(root) };
      },
      "feedback-shot": async (body) => {
        const root = deps.root();
        if (typeof body.dataUrl === "string" && body.dataUrl.trim()) {
          const screenshot = saveScreenshotDataUrl(root, body.dataUrl);
          return { screenshot };
        }
        if (body.mode === "playwright") {
          const url = deps.panelUrl?.();
          if (!url) throw new Error("Panel URL is not available for server snapshot");
          const route = sanitizeHash(body.route);
          const width = clampDim(body.width, 1400, 360, 2400);
          const height = clampDim(body.height, 900, 360, 2000);
          const theme = body.theme === "latte" ? "latte" : "macchiato";
          const png = await capturePanelWithPlaywright(url, route, { width, height, theme });
          const screenshot = saveScreenshotBuffer(root, png);
          return { screenshot };
        }
        throw new Error('Provide either "dataUrl" or mode: "playwright"');
      },
      "feedback-shot-discard": (body) => {
        const root = deps.root();
        const name = strOpt(body.screenshot);
        if (!name) return { ok: true, discarded: false };
        const discarded = discardScreenshot(root, name);
        return { ok: true, discarded };
      },
    },
  };
}
