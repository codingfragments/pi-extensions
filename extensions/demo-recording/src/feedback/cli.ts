/**
 * Argument parsing & formatting for `/demo feedback ...`.
 */

import { resolveFeedbackProjectMeta } from "./project-meta.ts";
import {
  type FeedbackItem,
  createFeedback,
  exportFeedbackMarkdown,
  feedbackCounts,
  getFeedback,
  listFeedback,
  resolveScreenshotPath,
  updateFeedback,
} from "./store.ts";

export interface FeedbackCommandResult {
  text: string;
  level?: "info" | "warning" | "error";
  changed?: { id: number; action: "create" | "update"; status?: string; project?: string | null };
}

const VALUE_FLAGS = new Set([
  "--status",
  "--kind",
  "--priority",
  "--project",
  "--notes",
  "--note",
  "--route",
]);

interface ParsedFlags {
  positional: string[];
  flags: Record<string, string>;
}

/**
 * Parse `/demo feedback <subcmd> ...` tokens where `--note` / `--notes` capture
 * all following words until the next `--flag` so users do not need shell quotes.
 */
export function parseFeedbackTokens(tokens: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === undefined) break;
    if (VALUE_FLAGS.has(tok)) {
      const key = tok.slice(2);
      if (key === "note" || key === "notes") {
        const parts: string[] = [];
        i++;
        while (i < tokens.length) {
          const next = tokens[i];
          if (next === undefined || VALUE_FLAGS.has(next)) break;
          parts.push(next);
          i++;
        }
        flags[key] = parts.join(" ").trim();
      } else {
        flags[key] = tokens[i + 1] ?? "";
        i += 2;
      }
    } else {
      positional.push(tok);
      i++;
    }
  }
  return { positional, flags };
}

function line(it: FeedbackItem): string {
  const proj = it.project ? ` (${it.project})` : "";
  const shot = it.screenshot ? " [shot]" : "";
  return `#${it.id} [${it.status} · ${it.kind} · ${it.priority}] ${it.title}${proj} — ${it.route}${shot}`;
}

export const FEEDBACK_USAGE = [
  "/demo feedback [list] [--status <s|all>] [--kind <k>] [--project <p>]",
  "/demo feedback show <id>",
  "/demo feedback add <title…> [--kind feature|bug|polish|idea] [--priority low|normal|high] [--notes <text…>]",
  "/demo feedback set <id> <new|approved|in_progress|shipped|dismissed> [--note <resolution…>]",
  "/demo feedback export [--status approved|new|all] [--kind <k>] [--project <p>]",
].join("\n");

export function runFeedbackCommand(
  root: string,
  tokens: string[],
  active?: { slug: string; appName: string } | null,
): FeedbackCommandResult {
  const sub = tokens[0] && !tokens[0].startsWith("--") ? tokens[0].toLowerCase() : "list";
  const rest = tokens[0] && !tokens[0].startsWith("--") ? tokens.slice(1) : tokens;
  const { positional, flags } = parseFeedbackTokens(rest);

  switch (sub) {
    case "list": {
      const items = listFeedback(root, {
        status: flags.status,
        kind: flags.kind,
        project: flags.project,
      });
      const c = feedbackCounts(root, { project: flags.project });
      const head = `feedback (${c.total} total: ${c.newCount} new, ${c.approvedCount} approved, ${c.inProgressCount} in_progress, ${c.shippedCount} shipped, ${c.dismissedCount} dismissed)`;
      const body = items.length ? items.map(line).join("\n") : "(no matching feedback items)";
      return { text: `${head}\n${body}` };
    }
    case "show": {
      const id = Number(positional[0]);
      if (!Number.isInteger(id) || id < 1) {
        return { text: "usage: /demo feedback show <id>", level: "warning" };
      }
      const it = getFeedback(root, id);
      if (!it) return { text: `feedback #${id} not found`, level: "error" };
      const lines = [line(it), `captured: ${it.createdAt} | updated: ${it.updatedAt}`];
      if (it.notes) lines.push(`notes: ${it.notes}`);
      if (it.resolutionNote) lines.push(`resolution: ${it.resolutionNote}`);
      if (it.screenshot) {
        lines.push(`screenshot: ${resolveScreenshotPath(root, it.screenshot) ?? it.screenshot}`);
      }
      if (Object.keys(it.context ?? {}).length > 0) {
        lines.push(`context: ${JSON.stringify(it.context)}`);
      }
      return { text: lines.join("\n") };
    }
    case "add": {
      const title = positional.join(" ").trim();
      if (!title)
        return {
          text: "usage: /demo feedback add <title…> [--kind …] [--priority …] [--notes …]",
          level: "warning",
        };
      const meta = resolveFeedbackProjectMeta(root, flags.project, undefined, active);
      const item = createFeedback(root, {
        title,
        kind: flags.kind,
        priority: flags.priority,
        notes: flags.notes ?? flags.note,
        route: flags.route,
        project: meta.project,
        appName: meta.appName,
      });
      return {
        text: `saved feedback ${line(item)}`,
        changed: { id: item.id, action: "create", project: item.project },
      };
    }
    case "set": {
      const id = Number(positional[0]);
      const status = positional[1];
      if (!Number.isInteger(id) || id < 1 || !status) {
        return {
          text: "usage: /demo feedback set <id> <new|approved|in_progress|shipped|dismissed> [--note <text…>]",
          level: "warning",
        };
      }
      const item = updateFeedback(root, id, {
        status,
        resolutionNote: flags.note ?? flags.notes,
      });
      return {
        text: `updated feedback ${line(item)}${item.resolutionNote ? `\nresolution: ${item.resolutionNote}` : ""}`,
        changed: { id: item.id, action: "update", status: item.status, project: item.project },
      };
    }
    case "export": {
      const out = exportFeedbackMarkdown(root, {
        status: flags.status,
        kind: flags.kind,
        project: flags.project,
      });
      return { text: out.markdown };
    }
    default:
      return { text: FEEDBACK_USAGE };
  }
}
