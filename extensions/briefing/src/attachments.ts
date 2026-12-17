import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import type { BriefingSpec } from "./schema.ts";

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MiB per local image/video
export const MAX_TOTAL_ATTACHMENTS_BYTES = 64 * 1024 * 1024; // 64 MiB total
export const MAX_SNAPSHOT_BYTES = 6 * 1024 * 1024; // 6 MiB per baked annotated PNG snapshot (aligned with inline multimodal limit)

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function isPngBuffer(buf: Buffer): boolean {
  return buf.length >= PNG_MAGIC.length && buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
}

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

const MD_IMAGE_RE = /!\[([^\]]*)\]\((<[^>\n]+>|[^)\s]+)(?:\s+"([^"]*)")?\)/g;

function stripQueryAndHash(raw: string): string {
  return raw.split(/[?#]/, 1)[0];
}

function isLocalMediaRef(rawUrl: string): boolean {
  if (!rawUrl) return false;
  if (/^(https?:|data:|mailto:|#|\/briefing\/|__BRIEFING_MEDIA__\/)/i.test(rawUrl)) return false;
  const ext = extname(stripQueryAndHash(rawUrl)).toLowerCase();
  return ext in MIME_BY_EXT;
}

/**
 * CommonMark-compatible fenced code block splitter: handles 0-3 leading spaces,
 * backtick or tilde fences of length >= 3, and closing fences of >= opening length.
 */
function rewriteNonCodeMarkdown(text: string, rewriteSegment: (segment: string) => string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let plainBuf: string[] = [];
  let openFenceChar: string | null = null;
  let openFenceLen = 0;

  const flushPlain = () => {
    if (plainBuf.length > 0) {
      out.push(rewriteSegment(plainBuf.join("\n")));
      plainBuf = [];
    }
  };

  for (const line of lines) {
    const matchLine = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (openFenceChar === null) {
      const openMatch = matchLine.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2];
        // Backtick info strings cannot contain backticks per CommonMark.
        if (marker[0] !== "`" || !info.includes("`")) {
          flushPlain();
          openFenceChar = marker[0];
          openFenceLen = marker.length;
          out.push(line);
          continue;
        }
      }
      plainBuf.push(line);
    } else {
      out.push(line);
      const closeRe = openFenceChar === "`" ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
      const closeMatch = matchLine.match(closeRe);
      if (closeMatch && closeMatch[1].length >= openFenceLen) {
        openFenceChar = null;
        openFenceLen = 0;
      }
    }
  }
  flushPlain();
  return out.join("\n");
}

function rewriteMarkdownRefs(
  text: string,
  cwd: string,
  briefingPathPrefix: string,
  seenByPath: Map<string, StagedAttachment>,
  totalBytesRef: { total: number },
): string {
  return rewriteNonCodeMarkdown(text, (segment) =>
    segment.replace(
      MD_IMAGE_RE,
      (full, alt: string, rawTarget: string, title: string | undefined) => {
        const unwrapped = rawTarget.replace(/^<|>$/g, "");
        if (!isLocalMediaRef(unwrapped)) return full;

        const cleanPath = stripQueryAndHash(unwrapped);
        const absPath = isAbsolute(cleanPath) ? cleanPath : resolve(cwd, cleanPath);
        if (!existsSync(absPath)) return full;

        const stat = statSync(absPath);
        if (!stat.isFile()) return full;
        if (stat.size > MAX_ATTACHMENT_BYTES) {
          throw new Error(
            `Attachment ${cleanPath} is ${stat.size} bytes; maximum per file is ${MAX_ATTACHMENT_BYTES} bytes`,
          );
        }

        let staged = seenByPath.get(absPath);
        if (!staged) {
          totalBytesRef.total += stat.size;
          if (totalBytesRef.total > MAX_TOTAL_ATTACHMENTS_BYTES) {
            throw new Error(`Total attachments exceed ${MAX_TOTAL_ATTACHMENTS_BYTES} bytes`);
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
      },
    ),
  );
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
  return (
    /^[a-f0-9]{16}\.(png|jpe?g|gif|webp|mp4|mov|webm)$/.test(name) ||
    /^annotated-[a-f0-9]{16}\.png$/.test(name)
  );
}

export function isValidSnapshotName(name: string): boolean {
  return /^annotated-[a-f0-9]{16}\.png$/.test(name);
}

export function mimeForAttachmentName(name: string): string | undefined {
  return MIME_BY_EXT[extname(name).toLowerCase()];
}
