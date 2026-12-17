/**
 * Markdown + Assets Bundle Exporter (Item 36, R4-7).
 *
 * Emits a clean GitHub/Notion/Obsidian-ready `storybook.md` alongside relative
 * `assets/<scene>.<ext>` screenshots resolved strictly from canonical `app` or `project`
 * roots, packaged atomically as `storybook-md.zip` via `src/util/zip.ts`.
 */

import fs from "node:fs";
import path from "node:path";
import { type ZipEntry, writeZip } from "../util/zip.ts";
import { type PresenterDeck, resolveScreenAssetFile } from "./model.ts";

function fmtClock(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

function safeFileSlug(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "scene";
}

function inlineCode(s: string): string {
  const runs = s.match(/`+/g) ?? [];
  const max = runs.reduce((m, r) => Math.max(m, r.length), 0);
  const fence = "`".repeat(max + 1);
  const pad = s.startsWith("`") || s.endsWith("`") ? " " : "";
  return `${fence}${pad}${s}${pad}${fence}`;
}

export interface MarkdownExportResult {
  markdown: string;
  assets: { archiveName: string; absFile: string }[];
}

/** Compile GFM Markdown + verified relative screenshot asset list from a `PresenterDeck`. */
export function renderStorybookMarkdown(
  deck: PresenterDeck,
  projectDir: string,
  opts: { appDir?: string } = {},
): MarkdownExportResult {
  const roots = { projectDir, appDir: opts.appDir };
  const assets: { archiveName: string; absFile: string }[] = [];
  const lines: string[] = [];

  lines.push(`# ${deck.title}`);
  lines.push("");
  if (deck.summary) {
    lines.push(deck.summary);
    lines.push("");
  }
  lines.push(
    `- **App:** ${deck.appName}`,
    `- **Start URL:** ${deck.startUrl}`,
    `- **Scenes:** ${deck.scenes.length} (${deck.totalCues} cues · target ~${fmtClock(deck.totalEstimatedMs)})`,
    `- **Sources:** Storyboard v${deck.storyboardVersion}${deck.voVersion ? ` · VO v${deck.voVersion}` : ""}${deck.polishedCueVersion ? ` · Polished cues v${deck.polishedCueVersion}` : ""}`,
  );
  lines.push("");

  if (deck.piiWarnings.length) {
    lines.push(
      `> **Privacy check before sharing (${deck.piiWarnings.length} item${deck.piiWarnings.length === 1 ? "" : "s"}):**`,
    );
    for (const w of deck.piiWarnings) {
      lines.push(`> - \`${w.sceneId}\` (${w.field}): ${w.kind} \`${w.masked}\``);
    }
    lines.push("");
  }

  for (const scene of deck.scenes) {
    lines.push("---");
    lines.push("");
    lines.push(`## ${scene.index + 1}. ${scene.title} (~${fmtClock(scene.estimatedMs)})`);
    lines.push("");
    if (scene.startUrl) {
      lines.push(`**URL:** ${inlineCode(scene.startUrl)}`);
      lines.push("");
    }

    const realShot = resolveScreenAssetFile(scene.screenAsset, roots);
    if (realShot) {
      const ext = path.extname(realShot).toLowerCase() || ".jpg";
      const archiveName = `assets/${String(scene.index + 1).padStart(2, "0")}-${safeFileSlug(scene.id)}${ext}`;
      assets.push({ archiveName, absFile: realShot });
      lines.push(`![${scene.title}](${archiveName})`);
      lines.push("");
    }

    for (let ci = 0; ci < scene.cues.length; ci++) {
      const cue = scene.cues[ci];
      if (!cue) continue;
      if (scene.cues.length > 1 || cue.mark) {
        lines.push(
          `### Cue ${ci + 1}/${scene.cues.length}${cue.mark ? ` (\`@${cue.mark}\`)` : ""} · ~${fmtClock(cue.estimatedMs)}`,
        );
        lines.push("");
      }
      lines.push("> **Talk track**");
      for (const beat of cue.beats) {
        lines.push(`> - ${beat}`);
      }
      lines.push("");

      if (cue.actions.length) {
        lines.push("**Actions:**");
        for (const a of cue.actions) {
          const copyPart = a.copyText ? ` — ${inlineCode(a.copyText)}` : "";
          const markPart = a.mark ? ` \`@${a.mark}\`` : "";
          lines.push(`- [ ] ${a.label}${copyPart}${markPart}`);
        }
        lines.push("");
      }
    }

    if (scene.voText) {
      lines.push("<details>");
      lines.push("<summary>Full voice-over script (optional reference)</summary>");
      lines.push("");
      lines.push(scene.voText);
      lines.push("");
      lines.push("</details>");
      lines.push("");
    }
  }

  return { markdown: `${lines.join("\n").trimEnd()}\n`, assets };
}

/** Write `storybook.md` and package `storybook-md.zip` (with `assets/*`) into `outDir`. */
export async function writeStorybookMarkdownBundle(
  deck: PresenterDeck,
  projectDir: string,
  outDir: string,
  opts: { appDir?: string } = {},
): Promise<{ mdFile: string; zipFile: string; mdBytes: number; zipBytes: number }> {
  fs.mkdirSync(outDir, { recursive: true });
  const { markdown, assets } = renderStorybookMarkdown(deck, projectDir, opts);
  const mdFile = path.join(outDir, "storybook.md");
  fs.writeFileSync(mdFile, markdown, "utf8");
  const mdBytes = fs.statSync(mdFile).size;

  const entries: ZipEntry[] = [{ name: "storybook.md", file: mdFile }];
  for (const a of assets) {
    entries.push({ name: a.archiveName, file: a.absFile });
  }
  const zipFile = path.join(outDir, "storybook-md.zip");
  const zipBytes = await writeZip(zipFile, entries);
  return { mdFile, zipFile, mdBytes, zipBytes };
}
