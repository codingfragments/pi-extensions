/**
 * Manual Storybook & Live Presenter IR (Item 36, R4-7).
 *
 * Compiles a stored Storyboard (+ optional Voice-over, Discovery screens / Take keyframes,
 * and optional versioned LLM-polished cue sheets) into one deterministic `PresenterDeck`
 * consumed by:
 *   1. Self-contained printable HTML storybook export (`export-html.ts`)
 *   2. Markdown + assets zip runbook export (`export-md.ts`)
 *   3. Live Presenter Companion (`/#/presenter`, PR 2 & PR 3)
 */

import fs from "node:fs";
import path from "node:path";
import { type PrivacyKind, detect, mask } from "../annotations/privacy.ts";
import { readStoryboard, storyboardVersions } from "../storyboard/store.ts";
import { storyboardTiming } from "../storyboard/timing.ts";
import type { Scene, Step, Storyboard, Target } from "../storyboard/types.ts";
import { listTakes } from "../tools/take.ts";
import { parseVo } from "../vo/script.ts";
import { voDir, voVersions } from "../vo/store.ts";
import { readBriefFacts } from "../workdir/brief.ts";
import { readState } from "../workdir/state.ts";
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
  screenRelPath?: string;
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
  storyboardVersion?: number;
  voVersion?: number;
  /** Polished cue sheet version; omit for latest matching storyboard, `0` for raw deterministic beats. */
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
      return {
        ...base,
        label: tl ? `Type into ${tl}` : "Type text",
        ...(tl ? { targetLabel: tl } : {}),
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
      return {
        ...base,
        label: `Enter live prompt in ${tl}: ${step.prompt}`,
        targetLabel: tl,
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

/** Resolve a scene's reference screenshot safely inside `<project>/discovery/` or `<project>/takes/`. */
export function resolveSceneScreenshot(projectDir: string, scene: Scene): string | undefined {
  let projectReal: string;
  try {
    projectReal = fs.realpathSync(projectDir);
  } catch {
    return undefined;
  }
  const allowUnder = (subdir: string, relCandidate: string): string | undefined => {
    const rootDir = path.join(projectReal, subdir);
    if (!fs.existsSync(rootDir)) return undefined;
    try {
      const rootReal = fs.realpathSync(rootDir);
      if (rootReal !== rootDir) return undefined;
      const abs = path.resolve(projectReal, relCandidate);
      if (!abs.startsWith(rootReal + path.sep) || !fs.existsSync(abs)) return undefined;
      const real = fs.realpathSync(abs);
      if (!real.startsWith(rootReal + path.sep) || !fs.statSync(real).isFile()) return undefined;
      return path.relative(projectReal, real).replace(/\\/g, "/");
    } catch {
      return undefined;
    }
  };

  if (scene.screen && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(scene.screen.trim())) {
    const id = scene.screen.trim();
    for (const ext of [".png", ".jpg", ".jpeg", ".webp"]) {
      const hit = allowUnder("discovery", `discovery/${id}${ext}`);
      if (hit) return hit;
    }
  }

  try {
    const takes = listTakes(projectDir)
      .filter((t) => t.status === "ok")
      .reverse();
    for (const t of takes) {
      const framesDir = path.join(projectReal, "takes", t.id, "frames");
      if (!fs.existsSync(framesDir)) continue;
      const entries = fs.readdirSync(framesDir).sort();
      const match = entries.find(
        (f) => f.startsWith(`${scene.id}-`) && /\.(?:png|jpe?g|webp)$/i.test(f),
      );
      if (match) {
        const hit = allowUnder("takes", `takes/${t.id}/frames/${match}`);
        if (hit) return hit;
      }
    }
  } catch {
    // ignore take fallback errors
  }
  return undefined;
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

  const allVo = voVersions(projectDir);
  const state = readState(projectDir);
  let voVersion: number | undefined;
  if (opts.voVersion !== undefined) {
    if (allVo.includes(opts.voVersion)) voVersion = opts.voVersion;
  } else if (allVo.length) {
    const lineVo = state?.line?.vo;
    voVersion = typeof lineVo === "number" && allVo.includes(lineVo) ? lineVo : allVo.at(-1);
  }
  const voByScene = new Map<string, string>();
  if (voVersion !== undefined) {
    const voFile = path.join(voDir(projectDir), `script.v${voVersion}.md`);
    if (fs.existsSync(voFile)) {
      try {
        const parsed = parseVo(fs.readFileSync(voFile, "utf8"));
        for (const sec of parsed.sections) {
          if (sec.scene && sec.kind === "scene") {
            voByScene.set(sec.scene, sec.body.trim());
          }
        }
      } catch {
        // ignore malformed VO file
      }
    }
  }

  const polished =
    opts.polishedCueVersion === 0
      ? undefined
      : opts.polishedCueVersion !== undefined
        ? readPolishedCues(projectDir, opts.polishedCueVersion)
        : latestPolishedCuesForStoryboard(projectDir, sbVersion);
  const polishedCues = polished && polished.storyboardVersion === sbVersion ? polished : undefined;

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
    const sceneEstimatedMs = scene.time ?? tInfo?.ms ?? 15_000;
    const rawSceneBeats = buildSceneBeats(scene);
    const clusters = groupStepsIntoClusters(scene.steps);
    const cueCount = Math.max(1, clusters.length);
    const beatBuckets = distributeSceneBeats(rawSceneBeats, cueCount, scene);

    const firstGoto = scene.steps.find((st) => st.do === "goto");
    const sceneStartUrl =
      scene.deep_link ??
      (firstGoto && firstGoto.do === "goto" ? firstGoto.url : undefined) ??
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
        estimatedMs: sceneEstimatedMs,
      });
    } else {
      const perCueMs = Math.max(2000, Math.round(sceneEstimatedMs / clusters.length));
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
          estimatedMs: perCueMs,
        });
      }
    }

    const screenRelPath = resolveSceneScreenshot(projectDir, scene);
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
      ...(screenRelPath ? { screenRelPath } : {}),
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
