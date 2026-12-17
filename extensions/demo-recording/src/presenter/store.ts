/**
 * Persistence & safe file resolution for exported Manual Storybooks (Item 36, R4-7).
 *
 * Exports live under `<project>/presenter/exports/exp-NNNN/`:
 *   - `storybook.html`   (self-contained HTML with base64 images)
 *   - `storybook.md`     (raw Markdown)
 *   - `storybook-md.zip` (Markdown + `assets/` images)
 *   - `meta.json`        (immutable manifest)
 */

import fs from "node:fs";
import path from "node:path";
import { latestVersion } from "../workdir/versioning.ts";
import { renderStorybookHtml } from "./export-html.ts";
import { writeStorybookMarkdownBundle } from "./export-md.ts";
import type { PresenterDeck, PresenterPiiWarning } from "./model.ts";

export type StorybookFormat = "html" | "md";

export interface StorybookExportMeta {
  schema: 1;
  id: string;
  createdAt: string;
  storyboardVersion: number;
  voVersion?: number;
  polishedCueVersion?: number;
  formats: StorybookFormat[];
  files: {
    html?: { name: "storybook.html"; bytes: number };
    md?: { name: "storybook.md"; bytes: number };
    mdZip?: { name: "storybook-md.zip"; bytes: number };
  };
  piiWarnings: PresenterPiiWarning[];
}

export const ALLOWED_PRESENTER_EXPORT_FILES = new Set([
  "storybook.html",
  "storybook.md",
  "storybook-md.zip",
]);

const EXPORTS_DIR = (projectDir: string) => path.join(projectDir, "presenter", "exports");
const EXPORT_ID_RE = /^exp-(\d{4,})$/;

export function isValidExportId(id: string): boolean {
  return EXPORT_ID_RE.test(id);
}

/** Generate and atomically store a new immutable Storybook export (`exp-NNNN`). */
export async function exportStorybook(
  projectDir: string,
  deck: PresenterDeck,
  opts: { formats?: StorybookFormat[]; accentColor?: string } = {},
): Promise<StorybookExportMeta> {
  const formats: StorybookFormat[] = opts.formats?.length
    ? [...new Set(opts.formats)]
    : ["html", "md"];

  const root = EXPORTS_DIR(projectDir);
  fs.mkdirSync(root, { recursive: true });
  const n = (latestVersion(root, "exp-", "") ?? 0) + 1;
  const id = `exp-${String(n).padStart(4, "0")}`;
  const finalDir = path.join(root, id);
  const stageDir = path.join(root, `.${id}.${process.pid}.stage`);
  fs.mkdirSync(stageDir, { recursive: true });

  const files: StorybookExportMeta["files"] = {};
  try {
    if (formats.includes("html")) {
      const html = renderStorybookHtml(deck, projectDir, { accentColor: opts.accentColor });
      const htmlPath = path.join(stageDir, "storybook.html");
      fs.writeFileSync(htmlPath, html, "utf8");
      files.html = { name: "storybook.html", bytes: fs.statSync(htmlPath).size };
    }
    if (formats.includes("md")) {
      const { mdBytes, zipBytes } = await writeStorybookMarkdownBundle(deck, projectDir, stageDir);
      files.md = { name: "storybook.md", bytes: mdBytes };
      files.mdZip = { name: "storybook-md.zip", bytes: zipBytes };
    }
    const meta: StorybookExportMeta = {
      schema: 1,
      id,
      createdAt: new Date().toISOString(),
      storyboardVersion: deck.storyboardVersion,
      ...(deck.voVersion !== undefined ? { voVersion: deck.voVersion } : {}),
      ...(deck.polishedCueVersion !== undefined
        ? { polishedCueVersion: deck.polishedCueVersion }
        : {}),
      formats,
      files,
      piiWarnings: deck.piiWarnings,
    };
    fs.writeFileSync(
      path.join(stageDir, "meta.json"),
      `${JSON.stringify(meta, null, 2)}\n`,
      "utf8",
    );
    fs.renameSync(stageDir, finalDir);
    return meta;
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

export function listStorybookExports(projectDir: string): StorybookExportMeta[] {
  const root = EXPORTS_DIR(projectDir);
  if (!fs.existsSync(root)) return [];
  const out: StorybookExportMeta[] = [];
  for (const name of fs.readdirSync(root)) {
    if (!isValidExportId(name)) continue;
    const metaPath = path.join(root, name, "meta.json");
    if (!fs.existsSync(metaPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<StorybookExportMeta>;
      if (parsed.schema === 1 && parsed.id === name && parsed.files) {
        out.push(parsed as StorybookExportMeta);
      }
    } catch {
      // skip corrupt manifest
    }
  }
  return out.sort((a, b) => b.id.localeCompare(a.id));
}

/** Resolve a canonical export directory inside `<project>/presenter/exports/<exportId>`. */
export function resolvePresenterExportDir(
  projectDir: string,
  exportId: string,
): string | undefined {
  if (!isValidExportId(exportId)) return undefined;
  try {
    const projectReal = fs.realpathSync(projectDir);
    const exportsDir = path.join(projectReal, "presenter", "exports");
    if (!fs.existsSync(exportsDir)) return undefined;
    const exportsReal = fs.realpathSync(exportsDir);
    if (!exportsReal.startsWith(projectReal + path.sep)) return undefined;
    const candidate = path.join(exportsReal, exportId);
    if (!fs.existsSync(candidate)) return undefined;
    const real = fs.realpathSync(candidate);
    if (real !== candidate || !fs.statSync(real).isDirectory()) return undefined;
    return real;
  } catch {
    return undefined;
  }
}
