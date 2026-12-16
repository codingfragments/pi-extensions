/**
 * Storyboard persistence: `projects/<p>/storyboard/vN.yaml`, immutable.
 * The engine assigns N; the stored YAML is rewritten with `version: N` while
 * preserving the author's comments and layout (yaml Document API).
 */

import fs from "node:fs";
import path from "node:path";
import { type YAMLMap, isAlias, isMap, isScalar, isSeq, parseDocument } from "yaml";
import type { InFlightFixRecord } from "../recorder/inflight-fix.ts";
import { parseDuration } from "../util/duration.ts";
import { latestVersion, listVersions, writeNextVersion } from "../workdir/versioning.ts";
import { type StoryboardDiff, diffStoryboards } from "./diff.ts";
import { parseStoryboard } from "./parse.ts";
import type { Storyboard } from "./types.ts";

export const storyboardDir = (projectDir: string) => path.join(projectDir, "storyboard");

export interface StoredStoryboard {
  version: number;
  file: string;
  text: string;
  storyboard: Storyboard;
}

export function storyboardVersions(projectDir: string): number[] {
  return listVersions(storyboardDir(projectDir), "v", ".yaml");
}

export function readStoryboard(projectDir: string, version?: number): StoredStoryboard | undefined {
  const v = version ?? latestVersion(storyboardDir(projectDir), "v", ".yaml");
  if (v === undefined) return undefined;
  const file = path.join(storyboardDir(projectDir), `v${v}.yaml`);
  if (!fs.existsSync(file)) return undefined;
  const text = fs.readFileSync(file, "utf8");
  return { version: v, file, text, storyboard: parseStoryboard(text, { version: v }) };
}

/** Set/replace the top-level `version:` in YAML text, keeping comments. */
export function withVersion(text: string, version: number): string {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(`storyboard: invalid YAML (${doc.errors[0]?.message})`);
  doc.set("version", version);
  return doc.toString();
}

export interface WriteResult extends StoredStoryboard {
  diff?: StoryboardDiff;
}

/**
 * Validate and store YAML as the next version. Validation happens before
 * anything is written, so an invalid storyboard never consumes a version.
 */
export function writeStoryboard(projectDir: string, yamlText: string): WriteResult {
  const dir = storyboardDir(projectDir);
  const next = (latestVersion(dir, "v", ".yaml") ?? 0) + 1;
  parseStoryboard(yamlText, { version: next }); // throws with a precise path on error
  const previous = readStoryboard(projectDir);
  const stored = writeNextVersion(dir, "v", ".yaml", withVersion(yamlText, next));
  const text = fs.readFileSync(stored.file, "utf8");
  const storyboard = parseStoryboard(text, { version: stored.version });
  const result: WriteResult = { version: stored.version, file: stored.file, text, storyboard };
  if (previous) result.diff = diffStoryboards(previous.storyboard, storyboard);
  return result;
}

/**
 * Format a duration in ms as concise storyboard YAML (`1.5s`, `45s`, `2min`, `1:15`)
 * that round-trips losslessly through `parseDuration`.
 */
export function formatSceneTime(ms: number): string {
  const clamped = Math.max(1000, Math.round(ms));
  if (clamped % 1000 !== 0) {
    return `${+(clamped / 1000).toFixed(3)}s`;
  }
  const sec = clamped / 1000;
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s === 0 ? `${m}min` : `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * Update (or clear) one scene's `time:` in the latest `storyboard/vN.yaml`, preserving comments
 * and formatting, and write the next immutable storyboard version `v(N+1)` (Item 35, R3-25).
 * Refuses stale base versions and YAML anchored/aliased `time` scalars that could mutate sibling scenes.
 */
export function updateSceneTime(
  projectDir: string,
  version: number,
  sceneId: string,
  timeRaw: string | null,
): WriteResult {
  const latest = latestVersion(storyboardDir(projectDir), "v", ".yaml");
  if (latest === undefined) throw new Error(`storyboard v${version} does not exist`);
  if (version !== latest) {
    throw new Error(
      `storyboard v${version} is no longer the latest version (latest is v${latest}) — reload before editing`,
    );
  }
  const current = readStoryboard(projectDir, version);
  if (!current) throw new Error(`storyboard v${version} does not exist`);
  const doc = parseDocument(current.text);
  if (doc.errors.length) throw new Error(`storyboard: invalid YAML (${doc.errors[0]?.message})`);
  const scenes = doc.get("scenes", true);
  if (!isSeq(scenes)) throw new Error(`storyboard v${version} has no scenes list`);
  let matched: YAMLMap | undefined;
  for (const item of scenes.items) {
    if (isMap(item) && String(item.get("id") ?? "") === sceneId) {
      matched = item;
      break;
    }
  }
  if (!matched) throw new Error(`scene "${sceneId}" does not exist in storyboard v${version}`);

  const existingNode = matched.get("time", true);
  if (isAlias(existingNode) || (isScalar(existingNode) && existingNode.anchor)) {
    throw new Error(
      `scene "${sceneId}" uses a YAML anchor/alias on time: — edit storyboard YAML directly to avoid changing sibling scenes`,
    );
  }

  const trimmed = timeRaw === null ? "" : timeRaw.trim();
  if (!trimmed) {
    matched.delete("time");
  } else {
    const ms = parseDuration(trimmed, `scene ${sceneId}.time`);
    if (ms < 1000 || ms > 30 * 60_000) {
      throw new Error(`scene ${sceneId}.time must be between "1s" and "1800s" (got "${trimmed}")`);
    }
    matched.set("time", formatSceneTime(ms));
  }
  const written = writeStoryboard(projectDir, doc.toString());
  for (const prevScene of current.storyboard.scenes) {
    if (prevScene.id === sceneId) continue;
    const nextScene = written.storyboard.scenes.find((s) => s.id === prevScene.id);
    if (nextScene?.time !== prevScene.time) {
      throw new Error(
        `editing "${sceneId}" unexpectedly changed sibling scene "${prevScene.id}" time`,
      );
    }
  }
  return written;
}

/** Provenance of a storyboard draft created automatically from in-flight recording repairs (item 29, R4-8). */
export interface BugfixMeta {
  fromVersion: number;
  take: string;
  at: string;
  fixes: InFlightFixRecord[];
}

const bugfixFile = (projectDir: string, version: number) =>
  path.join(storyboardDir(projectDir), `v${version}.bugfix.json`);

export function writeBugfixMeta(projectDir: string, version: number, meta: BugfixMeta): void {
  fs.mkdirSync(storyboardDir(projectDir), { recursive: true });
  fs.writeFileSync(bugfixFile(projectDir, version), `${JSON.stringify(meta, null, 2)}\n`);
}

export function readBugfixMeta(projectDir: string, version: number): BugfixMeta | undefined {
  const file = bugfixFile(projectDir, version);
  if (!fs.existsSync(file)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as BugfixMeta;
  } catch {
    return undefined;
  }
}
