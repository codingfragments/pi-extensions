/**
 * Manual Storybook & Live Presenter IR (Item 36, R4-7).
 *
 * Compiles a stored Storyboard (+ optional lineage-compatible Voice-over,
 * production Discovery screenshots under `<appDir>/discovery/<session>/screens/<id>.*`
 * or matching-storyboard analyzed Take keyframes under `<projectDir>/takes/<take>/analysis/keyframes/<scene>/`,
 * and optional versioned LLM-polished cue sheets) into one deterministic `PresenterDeck`.
 */

import fs from "node:fs";
import path from "node:path";
import { readTakeStoryboardVersion } from "../annotations/design.ts";
import { type PrivacyKind, detect, mask } from "../annotations/privacy.ts";
import { readStoryboard, storyboardVersions } from "../storyboard/store.ts";
import { storyboardTiming } from "../storyboard/timing.ts";
import type { Scene, Step, Storyboard, Target } from "../storyboard/types.ts";
import { listTakes } from "../tools/take.ts";
import { parseVo } from "../vo/script.ts";
import { voDir, voVersions } from "../vo/store.ts";
import { readBriefFacts } from "../workdir/brief.ts";
import { parentOf } from "../workdir/stages.ts";
import { readState } from "../workdir/state.ts";
import { resolveCanonicalFileUnder } from "./paths.ts";
import { latestPolishedCuesForStoryboard, readPolishedCues } from "./polish.ts";

export interface PresenterAction {
  stepIndex: number;
  do: Step["do"];
  label: string;
  targetLabel?: string;
  copyText?: string;
  copyKind?: "input" | "prompt" | "url";
  url?: string;
  mark?: string;
  clear?: boolean;
  submit?: boolean;
  isImprovise?: boolean;
  emphasis?: string;
}

export interface PresenterCue {
  id: string;
  index: number;
  globalIndex: number;
  sceneId: string;
  sceneIndex: number;
  title: string;
  mark?: string;
  beats: string[];
  rawBeats: string[];
  actions: PresenterAction[];
  target?: Target;
  expectedUrl?: string;
  expectedText?: string;
  emphasis?: string;
  estimatedMs: number;
}

export interface ScreenAssetRef {
  /** Which trusted root owns `relPath`: `"app"` (`<root>/apps/<appSlug>`) or `"project"` (`<projectDir>`). */
  root: "app" | "project";
  relPath: string;
}

export interface PresenterScene {
  id: string;
  index: number;
  title: string;
  timeMs?: number;
  estimatedMs: number;
  why?: string;
  soWhat?: string;
  contrast?: string;
  takeaway?: string;
  narrationOutline: string[];
  findings: string[];
  voText?: string;
  screenId?: string;
  /** Verified reference screenshot location (app discovery screen or analyzed take keyframe). */
  screenAsset?: ScreenAssetRef;
  startUrl?: string;
  cues: PresenterCue[];
}

export interface PresenterPiiWarning {
  sceneId: string;
  cueId: string;
  stepIndex?: number;
  kind: PrivacyKind;
  masked: string;
  field: "type" | "fallback" | "prompt" | "url" | "vo" | "outline";
}

export interface PresenterDeck {
  schema: 1;
  project: string;
  appName: string;
  title: string;
  summary: string;
  startUrl: string;
  storyboardVersion: number;
  voVersion?: number;
  polishedCueVersion?: number;
  totalEstimatedMs: number;
  totalCues: number;
  generatedAt: string;
  piiWarnings: PresenterPiiWarning[];
  scenes: PresenterScene[];
}

export interface BuildDeckOptions {
  /** Canonical `<root>/apps/<appSlug>` directory for resolving production discovery screenshots. */
  appDir?: string;
  storyboardVersion?: number;
  /** Explicit VO version; `0` explicitly disables VO; omit to auto-pick a VO matching `storyboardVersion`. */
  voVersion?: number;
  /** Explicit polished cue sheet version; `0` forces raw deterministic beats; omit for latest matching storyboard. */
  polishedCueVersion?: number;
  projectSlug?: string;
}

export function formatTargetLabel(t: Target | undefined): string {
  if (!t) return "";
  if ("role" in t) return `${t.role}${t.name ? ` "${t.name}"` : ""}`;
  if ("text" in t) return `text "${t.text}"`;
  if ("label" in t) return `field "${t.label}"`;
  return `css ${t.css}`;
}

export function targetExpectedText(t: Target | undefined): string | undefined {
  if (!t) return undefined;
  if ("role" in t && t.name) return t.name;
  if ("text" in t && t.text) return t.text;
  if ("label" in t && t.label) return t.label;
  return undefined;
}

export function formatAction(step: Step, stepIndex: number): PresenterAction {
  const base: Pick<PresenterAction, "stepIndex" | "do" | "mark" | "emphasis"> = {
    stepIndex,
    do: step.do,
    ...(step.mark ? { mark: step.mark } : {}),
    ...(step.emphasis ? { emphasis: step.emphasis } : {}),
  };
  switch (step.do) {
    case "goto":
      return {
        ...base,
        label: `Navigate to ${step.url}`,
        url: step.url,
        copyText: step.url,
        copyKind: "url",
      };
    case "click": {
      const tl = formatTargetLabel(step.target);
      return { ...base, label: `Click ${tl}`, targetLabel: tl };
    }
    case "hover": {
      const tl = formatTargetLabel(step.target);
      return { ...base, label: `Hover over ${tl}`, targetLabel: tl };
    }
    case "move": {
      const tl = formatTargetLabel(step.target);
      return { ...base, label: `Point at ${tl}`, targetLabel: tl };
    }
    case "type": {
      const tl = step.target ? formatTargetLabel(step.target) : undefined;
      const verb = step.clear ? "Clear and type" : "Type";
      return {
        ...base,
        label: tl ? `${verb} into ${tl}` : `${verb} text`,
        ...(tl ? { targetLabel: tl } : {}),
        ...(step.clear ? { clear: true } : {}),
        copyText: step.text,
        copyKind: "input",
      };
    }
    case "press":
      return { ...base, label: `Press ${step.key}` };
    case "scroll": {
      const tl = step.target ? formatTargetLabel(step.target) : undefined;
      return {
        ...base,
        label: tl ? `Scroll to ${tl}` : `Scroll ${step.dy && step.dy < 0 ? "up" : "down"}`,
        ...(tl ? { targetLabel: tl } : {}),
      };
    }
    case "wait": {
      if ("ms" in step.for) {
        return { ...base, label: `Wait ${Math.max(0.5, Math.round(step.for.ms / 100) / 10)} s` };
      }
      const tl = formatTargetLabel(step.for);
      return { ...base, label: `Wait for ${tl}`, targetLabel: tl };
    }
    case "pause":
      return { ...base, label: `Hold ${Math.max(0.5, Math.round(step.ms / 100) / 10)} s` };
    case "improvise": {
      const tl = formatTargetLabel(step.target);
      const submitSuffix = step.submit ? " (then press Enter)" : "";
      return {
        ...base,
        label: `Enter live prompt in ${tl}: ${step.prompt}${submitSuffix}`,
        targetLabel: tl,
        ...(step.submit ? { submit: true } : {}),
        copyText: step.fallback || step.prompt,
        copyKind: step.fallback ? "input" : "prompt",
        isImprovise: true,
      };
    }
  }
}

function dedupeBeats(raw: (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = (item ?? "").replace(/\s+/g, " ").trim();
    if (!clean) continue;
    const norm = clean.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(clean);
  }
  return out;
}

/** Deterministic abstract talk-track beats for a scene (Claim -> Compare -> Points -> So-what). */
export function buildSceneBeats(scene: Scene): string[] {
  const lines: string[] = [];
  if (scene.why) lines.push(`Why: ${scene.why}`);
  if (scene.contrast) lines.push(`Compare: ${scene.contrast}`);
  for (const pt of scene.narration_outline ?? []) {
    if (pt.trim()) lines.push(pt.trim());
  }
  if (scene.takeaway) lines.push(`Takeaway: ${scene.takeaway}`);
  if (scene.so_what) lines.push(`So what: ${scene.so_what}`);
  if (!lines.length && scene.narration) {
    lines.push(scene.narration.split(/(?<=[.!?])\s+/)[0] ?? scene.narration);
  }
  if (!lines.length) {
    lines.push(`Walk through ${scene.title}`);
  }
  return dedupeBeats(lines);
}

/**
 * Resolve a scene's reference screenshot using production storage layouts:
 *   1. Discovery screen: `<appDir>/discovery/<session>/screens/<screen>.{jpg,jpeg,png,webp}`
 *   2. Fallback: latest completed take of `storyboardVersion`'s analyzed scene keyframe under
 *      `<projectDir>/takes/<take>/analysis/keyframes/<scene.id>/*.{jpg,jpeg,png,webp}`
 */
export function resolveSceneScreenshot(
  projectDir: string,
  appDirPath: string | undefined,
  scene: Scene,
  storyboardVersion: number,
): ScreenAssetRef | undefined {
  // 1. Production discovery screenshot under `<appDir>/discovery/<session>/screens/<id>.*`
  if (appDirPath && scene.screen) {
    const m = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/.exec(scene.screen.trim());
    if (m?.[1] && m[2]) {
      const session = m[1];
      const screenId = m[2];
      try {
        const appReal = fs.realpathSync(appDirPath);
        const discDir = path.join(appReal, "discovery");
        if (fs.existsSync(discDir) && fs.realpathSync(discDir) === discDir) {
          for (const ext of [".jpg", ".jpeg", ".png", ".webp"]) {
            const relUnderDisc = `${session}/screens/${screenId}${ext}`;
            const hit = resolveCanonicalFileUnder(discDir, relUnderDisc);
            if (hit) {
              return {
                root: "app",
                relPath: path.relative(appReal, hit).replace(/\\/g, "/"),
              };
            }
          }
        }
      } catch {
        // ignore missing app discovery dir
      }
    }
  }

  // 2. Fallback: analyzed keyframe from the latest completed take of THIS storyboard version
  try {
    const projectReal = fs.realpathSync(projectDir);
    const takesRoot = path.join(projectReal, "takes");
    if (!fs.existsSync(takesRoot) || fs.realpathSync(takesRoot) !== takesRoot) return undefined;
    const takes = listTakes(projectDir)
      .filter((t) => {
        if (t.status !== "ok") return false;
        const sbV = readTakeStoryboardVersion(projectDir, t.id);
        return sbV === storyboardVersion;
      })
      .reverse();
    for (const t of takes) {
      const kfDir = path.join(takesRoot, t.id, "analysis", "keyframes", scene.id);
      if (!fs.existsSync(kfDir)) continue;
      const kfReal = fs.realpathSync(kfDir);
      if (!kfReal.startsWith(takesRoot + path.sep) || !fs.statSync(kfReal).isDirectory()) continue;
      const entries = fs
        .readdirSync(kfReal)
        .filter((f) => /\.(?:jpe?g|png|webp)$/i.test(f))
        .sort();
      const first = entries[0];
      if (first) {
        const hit = resolveCanonicalFileUnder(kfReal, first);
        if (hit) {
          return {
            root: "project",
            relPath: path.relative(projectReal, hit).replace(/\\/g, "/"),
          };
        }
      }
    }
  } catch {
    // ignore take fallback errors
  }
  return undefined;
}

/** Resolve a verified `ScreenAssetRef` back to its canonical absolute file path. */
export function resolveScreenAssetFile(
  asset: ScreenAssetRef | undefined,
  roots: { projectDir: string; appDir?: string },
): string | undefined {
  if (!asset) return undefined;
  const base = asset.root === "app" ? roots.appDir : roots.projectDir;
  if (!base) return undefined;
  try {
    const baseReal = fs.realpathSync(base);
    const allowedSubdir = asset.root === "app" ? "discovery" : "takes";
    const subDir = path.join(baseReal, allowedSubdir);
    if (!fs.existsSync(subDir) || fs.realpathSync(subDir) !== subDir) return undefined;
    if (!asset.relPath.startsWith(`${allowedSubdir}/`)) return undefined;
    return resolveCanonicalFileUnder(subDir, asset.relPath.slice(allowedSubdir.length + 1));
  } catch {
    return undefined;
  }
}

function stepTarget(step: Step): Target | undefined {
  if ("target" in step && step.target) return step.target;
  if (step.do === "wait" && !("ms" in step.for)) return step.for;
  return undefined;
}

function groupStepsIntoClusters(steps: Step[]): { steps: { step: Step; idx: number }[] }[] {
  if (!steps.length) return [];
  const clusters: { steps: { step: Step; idx: number }[] }[] = [];
  let cur: { step: Step; idx: number }[] = [];

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!s) continue;
    if (s.do === "goto" && cur.length > 0) {
      clusters.push({ steps: cur });
      cur = [];
    }
    cur.push({ step: s, idx: i });
    if (s.mark || s.do === "improvise") {
      clusters.push({ steps: cur });
      cur = [];
    }
  }
  if (cur.length > 0) clusters.push({ steps: cur });
  return clusters;
}

function distributeSceneBeats(sceneBeats: string[], cueCount: number, scene: Scene): string[][] {
  if (cueCount <= 1) return [sceneBeats];
  const buckets: string[][] = Array.from({ length: cueCount }, () => []);
  for (let i = 0; i < sceneBeats.length; i++) {
    const beat = sceneBeats[i];
    if (!beat) continue;
    const bIdx = Math.min(cueCount - 1, Math.floor((i * cueCount) / sceneBeats.length));
    buckets[bIdx]?.push(beat);
  }
  for (let c = 0; c < cueCount; c++) {
    const bucket = buckets[c];
    if (bucket && !bucket.length) {
      bucket.push(scene.takeaway || scene.so_what || `Continue: ${scene.title}`);
    }
  }
  return buckets;
}

/** Partition `totalMs` across `count` cues so their exact sum ALWAYS equals `totalMs`. */
function partitionMs(totalMs: number, count: number): number[] {
  const safeTotal = Math.max(0, Math.round(totalMs));
  if (count <= 1) return [safeTotal];
  const base = Math.floor(safeTotal / count);
  const rem = safeTotal - base * count;
  return Array.from({ length: count }, (_, i) => base + (i < rem ? 1 : 0));
}

function scanDeckPrivacy(scenes: PresenterScene[], sb: Storyboard): PresenterPiiWarning[] {
  const seen = new Set<string>();
  const out: PresenterPiiWarning[] = [];
  const push = (text: string | undefined, meta: Omit<PresenterPiiWarning, "kind" | "masked">) => {
    if (!text) return;
    const hit = detect(text);
    if (!hit) return;
    const masked = mask(hit.match);
    const key = `${meta.sceneId}\0${meta.field}\0${hit.kind}\0${masked}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...meta, kind: hit.kind, masked });
  };

  for (let si = 0; si < scenes.length; si++) {
    const sc = scenes[si];
    if (!sc) continue;
    const rawScene = sb.scenes[si];
    const firstCueId = sc.cues[0]?.id ?? `${sc.id}#c1`;
    for (const pt of sc.narrationOutline) {
      push(pt, { sceneId: sc.id, cueId: firstCueId, field: "outline" });
    }
    push(sc.voText, { sceneId: sc.id, cueId: firstCueId, field: "vo" });
    for (const cue of sc.cues) {
      for (const act of cue.actions) {
        const step = rawScene?.steps[act.stepIndex];
        if (!step) continue;
        if (step.do === "type") {
          push(step.text, {
            sceneId: sc.id,
            cueId: cue.id,
            stepIndex: act.stepIndex,
            field: "type",
          });
        } else if (step.do === "improvise") {
          push(step.fallback, {
            sceneId: sc.id,
            cueId: cue.id,
            stepIndex: act.stepIndex,
            field: "fallback",
          });
          push(step.prompt, {
            sceneId: sc.id,
            cueId: cue.id,
            stepIndex: act.stepIndex,
            field: "prompt",
          });
        } else if (step.do === "goto") {
          push(step.url, {
            sceneId: sc.id,
            cueId: cue.id,
            stepIndex: act.stepIndex,
            field: "url",
          });
        }
      }
    }
  }
  return out;
}

/** Return the storyboard version a VO script belongs to (via take lineage), if determinable. */
export function voStoryboardVersion(projectDir: string, voVersion: number): number | undefined {
  const takeNum = parentOf(projectDir, "vo", voVersion);
  if (typeof takeNum === "number") {
    return parentOf(projectDir, "recording", takeNum);
  }
  return undefined;
}

/** All VO versions compatible with `storyboardVersion` (matching lineage, or lineage-unknown legacy VO). */
export function compatibleVoVersions(projectDir: string, storyboardVersion: number): number[] {
  return voVersions(projectDir).filter((v) => {
    const linkedSb = voStoryboardVersion(projectDir, v);
    return linkedSb === storyboardVersion;
  });
}

/** Resolve which storyboard version to compile (explicit -> working line -> latest). */
export function resolvePresenterStoryboardVersion(projectDir: string, requested?: number): number {
  const all = storyboardVersions(projectDir);
  const latest = all.at(-1);
  if (latest === undefined) throw new Error("no storyboard version found in this project yet");
  if (requested !== undefined) {
    if (!all.includes(requested)) throw new Error(`storyboard v${requested} does not exist`);
    return requested;
  }
  const state = readState(projectDir);
  const lineV = state?.line?.storyboard;
  if (typeof lineV === "number" && all.includes(lineV)) return lineV;
  return latest;
}

/** Compile a deterministic `PresenterDeck` from on-disk project artifacts. */
export function buildPresenterDeck(projectDir: string, opts: BuildDeckOptions = {}): PresenterDeck {
  const sbVersion = resolvePresenterStoryboardVersion(projectDir, opts.storyboardVersion);
  const stored = readStoryboard(projectDir, sbVersion);
  if (!stored) throw new Error(`could not read storyboard v${sbVersion}`);
  const sb = stored.storyboard;

  // Strict VO resolution:
  // - voVersion === 0 -> explicitly disabled
  // - voVersion > 0   -> MUST exist & parse cleanly (throws on missing/malformed!)
  // - omitted         -> pick working-line or newest VO strictly matching `sbVersion`
  const allVo = voVersions(projectDir);
  const state = readState(projectDir);
  let voVersion: number | undefined;
  const voByScene = new Map<string, string>();
  if (opts.voVersion === 0) {
    voVersion = undefined;
  } else if (opts.voVersion !== undefined) {
    if (!allVo.includes(opts.voVersion)) {
      throw new Error(`voice-over v${opts.voVersion} does not exist`);
    }
    const voFile = path.join(voDir(projectDir), `script.v${opts.voVersion}.md`);
    let parsed: ReturnType<typeof parseVo>;
    try {
      parsed = parseVo(fs.readFileSync(voFile, "utf8"));
    } catch (err) {
      throw new Error(`voice-over v${opts.voVersion} is malformed: ${(err as Error).message}`);
    }
    voVersion = opts.voVersion;
    for (const sec of parsed.sections) {
      if (sec.scene && sec.kind === "scene") voByScene.set(sec.scene, sec.body.trim());
    }
  } else if (allVo.length) {
    const compat = compatibleVoVersions(projectDir, sbVersion);
    const lineVo = state?.line?.vo;
    const candidate =
      typeof lineVo === "number" && compat.includes(lineVo) ? lineVo : compat.at(-1);
    if (candidate !== undefined) {
      const voFile = path.join(voDir(projectDir), `script.v${candidate}.md`);
      if (fs.existsSync(voFile)) {
        try {
          const parsed = parseVo(fs.readFileSync(voFile, "utf8"));
          voVersion = candidate;
          for (const sec of parsed.sections) {
            if (sec.scene && sec.kind === "scene") voByScene.set(sec.scene, sec.body.trim());
          }
        } catch {
          // auto-selected malformed VO is omitted rather than falsely advertised
          voVersion = undefined;
        }
      }
    }
  }

  // Strict polished cue sheet resolution:
  // - polishedCueVersion === 0 -> deterministic raw beats
  // - polishedCueVersion > 0   -> MUST exist & belong to `sbVersion` (throws otherwise!)
  // - omitted                  -> latest polished sheet matching `sbVersion`
  let polishedCues: ReturnType<typeof readPolishedCues>;
  if (opts.polishedCueVersion === 0) {
    polishedCues = undefined;
  } else if (opts.polishedCueVersion !== undefined) {
    const sheet = readPolishedCues(projectDir, opts.polishedCueVersion);
    if (!sheet) {
      throw new Error(`polished cue sheet v${opts.polishedCueVersion} does not exist`);
    }
    if (sheet.storyboardVersion !== sbVersion) {
      throw new Error(
        `polished cue sheet v${opts.polishedCueVersion} belongs to storyboard v${sheet.storyboardVersion}, not v${sbVersion}`,
      );
    }
    polishedCues = sheet;
  } else {
    polishedCues = latestPolishedCuesForStoryboard(projectDir, sbVersion);
  }

  const timing = storyboardTiming(sb);
  const timingByScene = new Map(timing.scenes.map((s) => [s.id, s]));

  let appName = sb.app ?? "";
  let briefUrl = "";
  const briefPath = path.join(projectDir, "brief.md");
  if (fs.existsSync(briefPath)) {
    try {
      const facts = readBriefFacts(fs.readFileSync(briefPath, "utf8"));
      if (!appName && facts.app) appName = facts.app;
      if (facts.url) briefUrl = facts.url;
    } catch {
      // ignore malformed brief
    }
  }

  const slug = opts.projectSlug ?? path.basename(projectDir);
  const startUrl = sb.start_url || briefUrl || "/";
  let globalCueIdx = 0;
  const scenes: PresenterScene[] = [];

  for (let si = 0; si < sb.scenes.length; si++) {
    const scene = sb.scenes[si];
    if (!scene) continue;
    const tInfo = timingByScene.get(scene.id);
    const sceneEstimatedMs = Math.max(0, Math.round(scene.time ?? tInfo?.ms ?? 15_000));
    const rawSceneBeats = buildSceneBeats(scene);
    const clusters = groupStepsIntoClusters(scene.steps);
    const cueCount = Math.max(1, clusters.length);
    const beatBuckets = distributeSceneBeats(rawSceneBeats, cueCount, scene);
    const cueTimes = partitionMs(sceneEstimatedMs, cueCount);

    // Only treat an INITIAL `goto` (step 0) as the scene's starting URL — never a later mid-scene `goto`!
    const initialStep = scene.steps[0];
    const sceneStartUrl =
      scene.deep_link ??
      (initialStep && initialStep.do === "goto" ? initialStep.url : undefined) ??
      (si === 0 ? startUrl : undefined);

    const cues: PresenterCue[] = [];
    if (clusters.length === 0) {
      const cueId = `${scene.id}#c1`;
      const rawBeats = beatBuckets[0] ?? rawSceneBeats;
      const beats = polishedCues?.cues[cueId]?.length ? polishedCues.cues[cueId] : rawBeats;
      cues.push({
        id: cueId,
        index: 0,
        globalIndex: globalCueIdx++,
        sceneId: scene.id,
        sceneIndex: si,
        title: scene.title,
        beats,
        rawBeats,
        actions: [],
        ...(sceneStartUrl ? { expectedUrl: sceneStartUrl } : {}),
        ...(scene.emphasis ? { emphasis: scene.emphasis } : {}),
        estimatedMs: cueTimes[0] ?? sceneEstimatedMs,
      });
    } else {
      for (let ci = 0; ci < clusters.length; ci++) {
        const cluster = clusters[ci];
        if (!cluster) continue;
        const cueId = `${scene.id}#c${ci + 1}`;
        const actions = cluster.steps.map(({ step, idx }) => formatAction(step, idx));
        const marked = [...cluster.steps].reverse().find(({ step }) => Boolean(step.mark))?.step;
        const primaryTargetStep =
          [...cluster.steps]
            .reverse()
            .find(
              ({ step }) => step.do !== "pause" && step.do !== "press" && Boolean(stepTarget(step)),
            )?.step ?? cluster.steps[cluster.steps.length - 1]?.step;
        const target = primaryTargetStep ? stepTarget(primaryTargetStep) : undefined;
        const gotoStep = cluster.steps.find(({ step }) => step.do === "goto")?.step;
        const expectedUrl =
          gotoStep && gotoStep.do === "goto" ? gotoStep.url : ci === 0 ? sceneStartUrl : undefined;
        const emphasis =
          marked?.emphasis ??
          cluster.steps.find(({ step }) => Boolean(step.emphasis))?.step.emphasis ??
          (ci === 0 ? scene.emphasis : undefined);
        const bucket = beatBuckets[ci] ?? rawSceneBeats;
        const rawBeats = dedupeBeats([
          ...bucket,
          ...(emphasis && !bucket.some((b) => b.includes(emphasis)) ? [`Focus: ${emphasis}`] : []),
        ]);
        const beats = polishedCues?.cues[cueId]?.length ? polishedCues.cues[cueId] : rawBeats;
        const cueTitle = marked?.mark
          ? `${scene.title} · ${marked.mark}`
          : clusters.length > 1
            ? `${scene.title} (${ci + 1}/${clusters.length})`
            : scene.title;
        cues.push({
          id: cueId,
          index: ci,
          globalIndex: globalCueIdx++,
          sceneId: scene.id,
          sceneIndex: si,
          title: cueTitle,
          ...(marked?.mark ? { mark: marked.mark } : {}),
          beats,
          rawBeats,
          actions,
          ...(target ? { target } : {}),
          ...(expectedUrl ? { expectedUrl } : {}),
          ...(targetExpectedText(target) ? { expectedText: targetExpectedText(target) } : {}),
          ...(emphasis ? { emphasis } : {}),
          estimatedMs: cueTimes[ci] ?? 0,
        });
      }
    }

    const screenAsset = resolveSceneScreenshot(projectDir, opts.appDir, scene, sbVersion);
    scenes.push({
      id: scene.id,
      index: si,
      title: scene.title,
      ...(scene.time !== undefined ? { timeMs: scene.time } : {}),
      estimatedMs: sceneEstimatedMs,
      ...(scene.why ? { why: scene.why } : {}),
      ...(scene.so_what ? { soWhat: scene.so_what } : {}),
      ...(scene.contrast ? { contrast: scene.contrast } : {}),
      ...(scene.takeaway ? { takeaway: scene.takeaway } : {}),
      narrationOutline: [...(scene.narration_outline ?? [])],
      findings: [...(scene.findings ?? [])],
      ...(voByScene.get(scene.id) ? { voText: voByScene.get(scene.id) } : {}),
      ...(scene.screen ? { screenId: scene.screen } : {}),
      ...(screenAsset ? { screenAsset } : {}),
      ...(sceneStartUrl ? { startUrl: sceneStartUrl } : {}),
      cues,
    });
  }

  const totalEstimatedMs = scenes.reduce((sum, s) => sum + s.estimatedMs, 0);
  const piiWarnings = scanDeckPrivacy(scenes, sb);

  return {
    schema: 1,
    project: slug,
    appName: appName || slug,
    title: sb.title || `${appName || slug} — Presenter Storybook`,
    summary: sb.summary || "",
    startUrl,
    storyboardVersion: sbVersion,
    ...(voVersion !== undefined ? { voVersion } : {}),
    ...(polishedCues ? { polishedCueVersion: polishedCues.version } : {}),
    totalEstimatedMs,
    totalCues: globalCueIdx,
    generatedAt: new Date().toISOString(),
    piiWarnings,
    scenes,
  };
}
