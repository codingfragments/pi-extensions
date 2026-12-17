/**
 * Centralized canonical containment for all Presenter artifacts (Item 36, R4-7).
 *
 * Every read, list, write, and HTTP download path uses these helpers so a redirected
 * or symlinked `presenter/`, `cues/`, `exports/`, or `exp-NNNN/` directory is ALWAYS
 * rejected consistently before any read or write occurs.
 */

import fs from "node:fs";
import path from "node:path";

const EXPORT_ID_RE = /^exp-(\d{4,})$/;

export function isValidExportId(id: string): boolean {
  return EXPORT_ID_RE.test(id);
}

export function exportIdNumber(id: string): number {
  const m = EXPORT_ID_RE.exec(id);
  return m ? Number(m[1]) : -1;
}

function assertRealDirMatches(expectedAbs: string, label: string): string {
  const st = fs.lstatSync(expectedAbs);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${label} must be a real non-symlinked directory`);
  }
  const real = fs.realpathSync(expectedAbs);
  if (real !== expectedAbs) {
    throw new Error(`${label} escapes canonical project directory`);
  }
  return real;
}

/**
 * Validate (and optionally create) a canonical directory chain `segments` strictly inside `projectDir`.
 * When `create` is false and any segment is missing, returns `undefined`.
 * If any existing segment is a symlink or escapes `projectDir`, throws immediately!
 */
export function resolveCanonicalPresenterDir(
  projectDir: string,
  segments: string[],
  opts: { create?: boolean } = {},
): string | undefined {
  const projectReal = fs.realpathSync(projectDir);
  let cur = projectReal;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
      throw new Error(`invalid presenter directory segment "${seg}"`);
    }
    const next = path.join(cur, seg);
    if (!fs.existsSync(next)) {
      if (!opts.create) return undefined;
      try {
        fs.mkdirSync(next);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    cur = assertRealDirMatches(next, `presenter/${seg}`);
  }
  return cur;
}

/** Resolve an existing canonical `<project>/presenter/exports/<exportId>` directory (or undefined if missing/invalid). */
export function resolveCanonicalExportDir(
  projectDir: string,
  exportId: string,
): string | undefined {
  if (!isValidExportId(exportId)) return undefined;
  try {
    return resolveCanonicalPresenterDir(projectDir, ["presenter", "exports", exportId], {
      create: false,
    });
  } catch {
    return undefined;
  }
}

/** Verify a regular non-symlinked file strictly inside `canonicalRootDir`. */
export function resolveCanonicalFileUnder(
  canonicalRootDir: string,
  relPath: string,
): string | undefined {
  try {
    const rootReal = fs.realpathSync(canonicalRootDir);
    const abs = path.resolve(rootReal, relPath);
    if (!abs.startsWith(rootReal + path.sep) || !fs.existsSync(abs)) return undefined;
    const real = fs.realpathSync(abs);
    if (!real.startsWith(rootReal + path.sep)) return undefined;
    const st = fs.statSync(real);
    if (!st.isFile()) return undefined;
    return real;
  } catch {
    return undefined;
  }
}
