import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import type { BriefingSpec } from "./schema.ts";

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MiB per local image/video
export const MAX_TOTAL_ATTACHMENTS_BYTES = 64 * 1024 * 1024; // 64 MiB total

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

export type StagedAttachment = {
  name: string;
  mime: string;
  data: Buffer;
};

export type AttachmentPayload = {
  name: string;
  mime: string;
  base64: string;
};

const MD_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g;

function isLocalMediaRef(rawUrl: string): boolean {
  if (!rawUrl) return false;
  if (/^(https?:|data:|mailto:|#|\/briefing\/)/i.test(rawUrl)) return false;
  const ext = extname(rawUrl.split("?")[0]).toLowerCase();
  return ext in MIME_BY_EXT;
}

function rewriteMarkdownRefs(
  text: string,
  cwd: string,
  briefingPathPrefix: string,
  seenByPath: Map<string, StagedAttachment>,
  totalBytesRef: { total: number },
): string {
  return text.replace(MD_IMAGE_RE, (full, alt: string, rawTarget: string, title: string | undefined) => {
    const cleanTarget = rawTarget.replace(/^<|>$/g, "");
    if (!isLocalMediaRef(cleanTarget)) return full;

    const absPath = isAbsolute(cleanTarget) ? cleanTarget : resolve(cwd, cleanTarget);
    if (!existsSync(absPath)) return full;

    const stat = statSync(absPath);
    if (!stat.isFile()) return full;
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(
        `Attachment ${cleanTarget} is ${stat.size} bytes; maximum per file is ${MAX_ATTACHMENT_BYTES} bytes`,
      );
    }

    let staged = seenByPath.get(absPath);
    if (!staged) {
      totalBytesRef.total += stat.size;
      if (totalBytesRef.total > MAX_TOTAL_ATTACHMENTS_BYTES) {
        throw new Error(
          `Total attachments exceed ${MAX_TOTAL_ATTACHMENTS_BYTES} bytes`,
        );
      }
      const data = readFileSync(absPath);
      const ext = extname(absPath).toLowerCase();
      const hash = createHash("sha256").update(data).digest("hex").slice(0, 16);
      staged = {
        name: `${hash}${ext}`,
        mime: MIME_BY_EXT[ext],
        data,
      };
      seenByPath.set(absPath, staged);
    }

    const rewrittenUrl = `${briefingPathPrefix}/${staged.name}`;
    return title ? `![${alt}](${rewrittenUrl} "${title}")` : `![${alt}](${rewrittenUrl})`;
  });
}

function mapSpecStrings(spec: BriefingSpec, fn: (s: string) => string): BriefingSpec {
  return {
    ...spec,
    goal: fn(spec.goal),
    ...(spec.completionPrompt ? { completionPrompt: fn(spec.completionPrompt) } : {}),
    chunks: spec.chunks.map((c) => ({
      ...c,
      mainPoint: fn(c.mainPoint),
      ...(c.purpose ? { purpose: fn(c.purpose) } : {}),
      ...(c.keyPoints ? { keyPoints: c.keyPoints.map(fn) } : {}),
      ...(c.details ? { details: fn(c.details) } : {}),
      ...(c.remember ? { remember: c.remember.map(fn) } : {}),
      ...(c.questions
        ? {
            questions: c.questions.map((q) => ({
              ...q,
              question: fn(q.question),
              ...(q.context ? { context: fn(q.context) } : {}),
              ...(q.options
                ? {
                    options: q.options.map((o) => ({
                      ...o,
                      ...(o.description ? { description: fn(o.description) } : {}),
                      ...(o.tradeoffs ? { tradeoffs: o.tradeoffs.map(fn) } : {}),
                    })),
                  }
                : {}),
            })),
          }
        : {}),
    })),
    ...(spec.tray
      ? {
          tray: {
            ...(spec.tray.runningSummary ? { runningSummary: fn(spec.tray.runningSummary) } : {}),
            ...(spec.tray.keyContext ? { keyContext: spec.tray.keyContext.map(fn) } : {}),
            ...(spec.tray.openQuestions ? { openQuestions: spec.tray.openQuestions.map(fn) } : {}),
          },
        }
      : {}),
    ...(spec.questions
      ? {
          questions: spec.questions.map((q) => ({
            ...q,
            question: fn(q.question),
            ...(q.context ? { context: fn(q.context) } : {}),
            ...(q.options
              ? {
                  options: q.options.map((o) => ({
                    ...o,
                    ...(o.description ? { description: fn(o.description) } : {}),
                    ...(o.tradeoffs ? { tradeoffs: o.tradeoffs.map(fn) } : {}),
                  })),
                }
              : {}),
          })),
        }
      : {}),
  };
}

/**
 * Extracts local image/video references from markdown fields relative to `cwd`,
 * rewrites them to `__BRIEFING_MEDIA__/<hash><ext>` placeholders (which the hub
 * resolves to `/briefing/<id>/media/<name>` once the briefing id is assigned),
 * and returns the encoded attachments.
 */
export function extractLocalAttachments(
  spec: BriefingSpec,
  cwd: string,
): { spec: BriefingSpec; attachments: AttachmentPayload[] } {
  const seen = new Map<string, StagedAttachment>();
  const totalBytesRef = { total: 0 };
  const rewritten = mapSpecStrings(spec, (text) =>
    rewriteMarkdownRefs(text, cwd, "__BRIEFING_MEDIA__", seen, totalBytesRef),
  );
  const attachments: AttachmentPayload[] = Array.from(seen.values()).map((a) => ({
    name: a.name,
    mime: a.mime,
    base64: a.data.toString("base64"),
  }));
  return { spec: rewritten, attachments };
}

export function bindAttachmentUrls(spec: BriefingSpec, briefingId: string): BriefingSpec {
  const prefix = `/briefing/${encodeURIComponent(briefingId)}/media/`;
  return mapSpecStrings(spec, (text) => text.replaceAll("__BRIEFING_MEDIA__/", prefix));
}

export function isValidAttachmentName(name: string): boolean {
  return /^[a-f0-9]{16}\.(png|jpe?g|gif|webp|mp4|mov|webm)$/.test(name);
}

export function mimeForAttachmentName(name: string): string | undefined {
  return MIME_BY_EXT[extname(name).toLowerCase()];
}
