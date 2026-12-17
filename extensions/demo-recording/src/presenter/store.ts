/**
 * Persistence & safe file resolution for exported Manual Storybooks (Item 36, R4-7).
 *
 * Exports live under canonical `<project>/presenter/exports/exp-NNNN/`:
 *   - Unique per-invocation staging dir (`.stage-<pid>-<uuid>`) so concurrent
 *     exports NEVER touch each other's files or clean up each other's directories.
 *   - Exclusive `exp-NNNN` directory allocation via non-recursive `mkdirSync` retry
 *     so two concurrent writers NEVER clobber or race on the same export ID.
 *   - Numeric suffix sorting so `exp-10000` sorts ahead of `exp-9999`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { latestVersion } from "../workdir/versioning.ts";
import { renderStorybookHtml } from "./export-html.ts";
import { writeStorybookMarkdownBundle } from "./export-md.ts";
import type { PresenterDeck, PresenterPiiWarning } from "./model.ts";
import {
  exportIdNumber,
  isValidExportId,
  resolveCanonicalExportDir,
  resolveCanonicalPresenterDir,
} from "./paths.ts";

export { isValidExportId };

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

const MAX_ALLOC_RETRIES = 50;

/** Generate and atomically store a new immutable Storybook export (`exp-NNNN`). */
export async function exportStorybook(
  projectDir: string,
  deck: PresenterDeck,
  opts: { formats?: StorybookFormat[]; appDir?: string; accentColor?: string } = {},
): Promise<StorybookExportMeta> {
  const formats: StorybookFormat[] = opts.formats?.length
    ? [...new Set(opts.formats)]
    : ["html", "md"];

  // Validate canonical presenter/exports root BEFORE creating anything!
  const root = resolveCanonicalPresenterDir(projectDir, ["presenter", "exports"], { create: true });
  if (!root) throw new Error("could not initialize canonical presenter/exports directory");

  // Unique per-invocation staging dir prevents concurrent writers from colliding on files or cleanup.
  const stageDir = path.join(root, `.stage-${process.pid}-${crypto.randomUUID()}`);
  fs.mkdirSync(stageDir);

  const files: StorybookExportMeta["files"] = {};
  const stagedNames: string[] = [];
  let publishedDir: string | undefined;
  try {
    if (formats.includes("html")) {
      const html = renderStorybookHtml(deck, projectDir, {
        appDir: opts.appDir,
        accentColor: opts.accentColor,
      });
      const htmlPath = path.join(stageDir, "storybook.html");
      fs.writeFileSync(htmlPath, html, "utf8");
      files.html = { name: "storybook.html", bytes: fs.statSync(htmlPath).size };
      stagedNames.push("storybook.html");
    }
    if (formats.includes("md")) {
      const { mdBytes, zipBytes } = await writeStorybookMarkdownBundle(deck, projectDir, stageDir, {
        appDir: opts.appDir,
      });
      files.md = { name: "storybook.md", bytes: mdBytes };
      files.mdZip = { name: "storybook-md.zip", bytes: zipBytes };
      stagedNames.push("storybook.md", "storybook-md.zip");
    }

    // Exclusively reserve the next `exp-NNNN` directory (atomic non-recursive mkdirSync).
    let n = (latestVersion(root, "exp-", "") ?? 0) + 1;
    let id = "";
    let finalDir = "";
    for (let attempt = 0; attempt < MAX_ALLOC_RETRIES; attempt++) {
      id = `exp-${String(n).padStart(4, "0")}`;
      finalDir = path.join(root, id);
      try {
        fs.mkdirSync(finalDir);
        publishedDir = finalDir;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          n = Math.max(n + 1, (latestVersion(root, "exp-", "") ?? n) + 1);
          continue;
        }
        throw err;
      }
    }
    if (!publishedDir) {
      throw new Error("could not allocate an immutable export id after concurrent retries");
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
    for (const fname of stagedNames) {
      fs.renameSync(path.join(stageDir, fname), path.join(finalDir, fname));
    }
    const metaTmp = path.join(stageDir, "meta.json");
    fs.writeFileSync(metaTmp, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    fs.renameSync(metaTmp, path.join(finalDir, "meta.json"));
    publishedDir = undefined; // committed cleanly
    return meta;
  } catch (err) {
    if (publishedDir) fs.rmSync(publishedDir, { recursive: true, force: true });
    throw err;
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

export function listStorybookExports(projectDir: string): StorybookExportMeta[] {
  const root = resolveCanonicalPresenterDir(projectDir, ["presenter", "exports"], {
    create: false,
  });
  if (!root) return [];
  const out: StorybookExportMeta[] = [];
  for (const name of fs.readdirSync(root)) {
    if (!isValidExportId(name)) continue;
    const dir = resolveCanonicalExportDir(projectDir, name);
    if (!dir) continue;
    const metaPath = path.join(dir, "meta.json");
    if (!fs.existsSync(metaPath)) continue;
    try {
      const st = fs.lstatSync(metaPath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<StorybookExportMeta>;
      if (parsed.schema === 1 && parsed.id === name && parsed.files) {
        out.push(parsed as StorybookExportMeta);
      }
    } catch {
      // skip corrupt manifest
    }
  }
  return out.sort((a, b) => exportIdNumber(b.id) - exportIdNumber(a.id));
}

/** Resolve a canonical export directory inside `<project>/presenter/exports/<exportId>`. */
export function resolvePresenterExportDir(
  projectDir: string,
  exportId: string,
): string | undefined {
  return resolveCanonicalExportDir(projectDir, exportId);
}
