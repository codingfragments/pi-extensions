/**
 * demo_rec_feedback: inspect, capture, triage, and export the global embedded
 * feedback backlog so Pi sessions can react on captured UX/tool feedback.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveFeedbackProjectMeta } from "../feedback/project-meta.ts";
import {
  type FeedbackItem,
  VALID_KINDS,
  VALID_PRIORITIES,
  VALID_STATUSES,
  createFeedback,
  exportFeedbackMarkdown,
  feedbackCounts,
  getFeedback,
  listFeedback,
  resolveScreenshotPath,
  updateFeedback,
} from "../feedback/store.ts";
import type { Runtime } from "../runtime.ts";
import { result } from "./common.ts";

function formatItemLine(it: FeedbackItem): string {
  const proj = it.project ? ` (${it.project})` : "";
  const shot = it.screenshot ? " [shot]" : "";
  return `#${it.id} [${it.status} · ${it.kind} · ${it.priority}] ${it.title}${proj} — ${it.route}${shot}`;
}

function formatItemDetail(root: string, it: FeedbackItem): string {
  const lines = [
    `#${it.id} [${it.kind} · ${it.priority} · ${it.status}] ${it.title}`,
    `Screen: ${it.route}`,
    it.project
      ? `Project: ${it.project}${it.appName ? ` (${it.appName})` : ""}`
      : "Project: (none)",
    `Captured: ${it.createdAt} | Updated: ${it.updatedAt}`,
  ];
  if (it.notes) lines.push(`Details:\n${it.notes}`);
  if (it.resolutionNote) lines.push(`Resolution: ${it.resolutionNote}`);
  if (it.screenshot) {
    lines.push(`Screenshot: ${resolveScreenshotPath(root, it.screenshot) ?? it.screenshot}`);
  }
  if (Object.keys(it.context ?? {}).length > 0) {
    lines.push(`Context: ${JSON.stringify(it.context)}`);
  }
  return lines.join("\n");
}

export function registerFeedbackTool(pi: ExtensionAPI, rt: Runtime): void {
  pi.registerTool({
    name: "demo_rec_feedback",
    label: "Demo feedback backlog",
    description:
      "Collect, inspect, triage, and export the embedded demo-recording feedback backlog (stored globally across projects under <root>/feedback/). " +
      "list: list items filtered by status/kind/project with counts. " +
      "get: inspect one item in full including its absolute screenshotPath (readable with the read tool). " +
      "create: log a new feedback item. " +
      "update: change status (new | approved | in_progress | shipped | dismissed), kind, priority, title, notes, or resolutionNote (e.g. PR/commit link). " +
      "export: format matching items as agent-ready Markdown.",
    parameters: Type.Object({
      action: StringEnum(["list", "get", "create", "update", "export"] as const),
      id: Type.Optional(Type.Number({ description: "Feedback item id (get, update)" })),
      status: Type.Optional(
        StringEnum(["all", ...VALID_STATUSES] as const, {
          description: "Filter status (list/export) or new status (update)",
        }),
      ),
      kind: Type.Optional(
        StringEnum(["all", ...VALID_KINDS] as const, {
          description: "Filter kind (list/export) or item kind (create/update)",
        }),
      ),
      priority: Type.Optional(
        StringEnum(VALID_PRIORITIES, {
          description: "Item priority: low | normal | high (create/update)",
        }),
      ),
      project: Type.Optional(
        Type.String({
          description:
            "Project slug filter (list/export) or tag (create; defaults to active project)",
        }),
      ),
      title: Type.Optional(Type.String({ description: "Short summary (create/update)" })),
      notes: Type.Optional(
        Type.String({ description: "Details / desired behavior (create/update)" }),
      ),
      route: Type.Optional(
        Type.String({ description: "Panel hash route, e.g. #/storyboard/v2 (create)" }),
      ),
      resolutionNote: Type.Optional(
        Type.String({ description: "Triage decision, PR link, or commit note (update)" }),
      ),
      limit: Type.Optional(
        Type.Number({
          description: "Optional max items to return (list/export; omit for all matching items)",
        }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      rt.bindUi(ctx?.ui);
      const root = rt.getConfig().root;

      if (params.action === "list") {
        const items = listFeedback(root, {
          status: params.status,
          kind: params.kind,
          project: params.project,
          limit: params.limit,
        });
        const counts = feedbackCounts(root, { project: params.project });
        const header = `Feedback backlog (${counts.total} total: ${counts.newCount} new, ${counts.approvedCount} approved, ${counts.inProgressCount} in_progress, ${counts.shippedCount} shipped, ${counts.dismissedCount} dismissed)`;
        const body = items.length ? items.map(formatItemLine).join("\n") : "_No matching items._";
        return result(`${header}\n\n${body}`, { counts, count: items.length });
      }

      if (params.action === "get") {
        if (typeof params.id !== "number" || !Number.isInteger(params.id) || params.id < 1) {
          throw new Error('"id" must be a positive integer');
        }
        const item = getFeedback(root, params.id);
        if (!item) throw new Error(`Feedback item #${params.id} not found`);
        const screenshotPath = item.screenshot
          ? resolveScreenshotPath(root, item.screenshot)
          : null;
        return result(formatItemDetail(root, item), { item, screenshotPath });
      }

      if (params.action === "create") {
        if (!params.title?.trim()) throw new Error('"title" is required for create');
        if (params.kind === "all") throw new Error('Invalid kind "all" for create');
        const active = rt.activeProject();
        const meta = resolveFeedbackProjectMeta(
          root,
          params.project,
          undefined,
          active ? { slug: active.slug, appName: active.app.name } : null,
        );
        const item = createFeedback(root, {
          title: params.title,
          kind: params.kind,
          priority: params.priority,
          notes: params.notes,
          route: params.route,
          project: meta.project,
          appName: meta.appName,
        });
        rt.bus.publish(
          "feedback.changed",
          {
            id: item.id,
            action: "create",
            message: `feedback #${item.id} captured: ${item.title}`,
          },
          item.project ?? undefined,
        );
        return result(`Created feedback ${formatItemLine(item)}`, { item });
      }

      if (params.action === "update") {
        if (typeof params.id !== "number" || !Number.isInteger(params.id) || params.id < 1) {
          throw new Error('"id" must be a positive integer');
        }
        if (params.status === "all") throw new Error('Invalid status "all" for update');
        if (params.kind === "all") throw new Error('Invalid kind "all" for update');
        const item = updateFeedback(root, params.id, {
          status: params.status,
          kind: params.kind,
          priority: params.priority,
          title: params.title,
          notes: params.notes,
          resolutionNote: params.resolutionNote,
        });
        rt.bus.publish(
          "feedback.changed",
          {
            id: item.id,
            action: "update",
            status: item.status,
            message: `feedback #${item.id} updated (${item.status})`,
          },
          item.project ?? undefined,
        );
        return result(
          `Updated feedback ${formatItemLine(item)}${item.resolutionNote ? `\nResolution: ${item.resolutionNote}` : ""}`,
          {
            item,
          },
        );
      }

      // export
      const exported = exportFeedbackMarkdown(root, {
        status: params.status,
        kind: params.kind,
        project: params.project,
        limit: params.limit,
      });
      return result(exported.markdown, {
        count: exported.count,
        totalMatching: exported.totalMatching,
        truncated: exported.truncated,
      });
    },
  });
}
