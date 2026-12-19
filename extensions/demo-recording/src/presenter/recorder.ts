/**
 * Live Presenter Manual Recording Orchestrator (Item 36b).
 *
 * Captures a first-class `takes/take-NNN/` from the managed Playwright Presenter
 * Browser while the user runs a manual (Follow) or co-pilot (Drive) walkthrough:
 * - Clean viewport video via CDP `Page.startScreencast` (and ScreenCaptureKit in PR 2)
 *   with ZERO DOM overlay nodes injected while recording.
 * - Live microphone audio via chunked `PresenterAudioReceiver` (`mic.wav`) + optional
 *   EBU R128 loudness normalization.
 * - Passive read-only `events.jsonl` (`scene-start`, `scene-end`, `mark`, `route`,
 *   debounced `scroll`, user `click` boxes, `target-settled`, `cut-marker`), throttled
 *   `layout.jsonl` (`captureLayout`), and passive `cursor.jsonl`.
 * - Post-stop finalization: encodes `raw.mp4`, runs `analyzeTake`, slices per-scene
 *   WAVs, runs bundled local `faster-whisper` (`py/align.py`) once on `mic.wav` with
 *   storyboard vocabulary hints, and writes validated `vo/script.vN.md` (`kind: recorded`)
 *   + `vo/audio/vN.json` (`engine: "human-mic"`).
 * - User reviews/adjusts `[CUT]` trim ranges, then `buildManualTakeEdit()` builds a
 *   coupled 1:1 `edit/timeline.vN.json` + optional Draft render that feeds unchanged
 *   into Annotations (incl. PII redactions & `{ word }` anchors), Render, and QA.
 */

import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { CDPSession, Frame, Page } from "playwright";
import type { ScriptWord } from "../align/align.ts";
import type { TimedWord } from "../align/onset.ts";
import { type TakeAnalysis, analyzeTake, readAnalysis } from "../analysis/take.ts";
import { annotationVersions, readAnnotations } from "../annotations/file.ts";
import {
  type CaptureResult,
  Screencast,
  type ScreencastOptions,
  encodeMaster,
} from "../browser/capture/screencast.ts";
import type { DemoRecConfig, PresenterCaptureBackend } from "../config.ts";
import {
  type CutMarkerHint,
  type CutRange,
  buildCoupledTimeline,
  normalizeCutRanges,
  suggestCutRanges,
} from "../edit/coupled.ts";
import type { Timeline } from "../edit/timeline.ts";
import { ffmpeg } from "../media/ffmpeg.ts";
import { type Box, EventLog, type TakeEvent, readEvents } from "../recorder/events.ts";
import { LayoutRecorder, captureLayout } from "../recorder/layout.ts";
import type { SceneSpan } from "../recorder/runner.ts";
import { runRender } from "../render/run.ts";
import type { RenderRecord } from "../render/store.ts";
import {
  type SectionAudio,
  type VoiceManifest,
  audioDir,
  manifestFile,
  readManifest,
  whisperWords,
} from "../tts/synthesize.ts";
import { writeVo } from "../vo/store.ts";
import { readState } from "../workdir/state.ts";
import { createNextNumberedDir, writeFileAtomic, writeNextVersion } from "../workdir/versioning.ts";
import { type AudioChunkAck, PresenterAudioReceiver, sliceSceneAudio } from "./audio.ts";
import {
  MacOsSckSession,
  type SckCapability,
  probeSckCapabilityAsync,
  resolvePresenterBackend,
} from "./capture-macos.ts";
import {
  type WindowMetrics,
  computeSckOutputSize,
  computeViewportSourceRect,
} from "./macos-geometry.ts";
import type { PresenterCue } from "./model.ts";
import { clearPresenterOverlay } from "./overlay.ts";
import type { PresenterSession } from "./session.ts";

export interface ManualRecordingOptions {
  projectDir: string;
  session: PresenterSession;
  page: Page;
  config: DemoRecConfig;
  /** Requested backend (`auto` uses ScreenCaptureKit when headed + permitted on macOS, else CDP). */
  backend?: PresenterCaptureBackend;
  normalizeAudio?: boolean;
  showCursor?: boolean;
  captureAppAudio?: boolean;
  /** True when the managed presenter browser is a visible headed OS window. */
  headed?: boolean;
  /** OS PID of the root Chromium process (used by macOS ScreenCaptureKit). */
  chromiumPid?: number;
  /** Current outer window + viewport metrics (or async reader invoked AFTER viewport setup). */
  windowMetrics?: WindowMetrics;
  readWindowMetrics?: () => Promise<WindowMetrics | undefined>;
  /** Override capture viewport CSS dimensions (default 1280×720). */
  viewport?: { width: number; height: number; dpr?: number };
  /** Hook called right before capture starts to invalidate pending overlays and verify clean DOM. */
  prepareCleanCapture?: () => Promise<void>;
  /** Hook invoked after debounced page scroll so the floating macOS HUD can re-align. */
  onScroll?: () => void;
  /** Hook invoked if native capture dies unexpectedly mid-recording so the server can abort cleanly. */
  onCaptureFailed?: (takeId: string, reason: string) => void;
  /** Test seam: override ScreenCaptureKit capability probe. */
  probeSck?: () => SckCapability | Promise<SckCapability>;
  /** Test seam: override ScreenCaptureKit child spawner. */
  sckSpawnOverride?: (args: string[]) => ChildProcess;
  /** Test seam: override Whisper word transcription. */
  transcribe?: (wav: string, prompt: string, model: string) => Promise<TimedWord[]>;
}

export interface ManualRecordingStatus {
  state: "idle" | "starting" | "recording" | "finalizing";
  takeId?: string;
  backend?: "cdp" | "screencapturekit";
  fallbackReason?: string;
  startedAt?: string;
  elapsedMs?: number;
  audioBytes?: number;
  audioChunks?: number;
  cutMarkers?: number;
  viewport?: { width: number; height: number };
  normalizeAudio?: boolean;
  showCursor?: boolean;
  captureAppAudio?: boolean;
}

export type TranscriptionStatus = "ok" | "failed" | "skipped";

export interface ManualTakeFinalizeResult {
  takeId: string;
  takeDir: string;
  storyboardVersion: number;
  durationMs: number;
  hasAudio: boolean;
  voVersion: number;
  cutMarkers: CutMarkerHint[];
  suggestedCuts: CutRange[];
  scenes: SceneSpan[];
  layoutSnapshots: number;
  wordsTranscribed: number;
  transcriptionStatus: TranscriptionStatus;
  transcriptionError?: string;
  backend: "cdp" | "screencapturekit";
}

export interface RawSceneVisit {
  id: string;
  title: string;
  start: number;
  end?: number;
}

interface ManualPagePayload {
  kind: "click" | "scroll" | "pointer";
  x?: number;
  y?: number;
  btn?: number;
  phase?: "move" | "down" | "up";
  scrollX?: number;
  scrollY?: number;
  box?: Box;
  role?: string;
  name?: string;
  text?: string;
}

const DEFAULT_MANUAL_VIEWPORT = { width: 1280, height: 720 } as const;
const MIN_SCENE_SPAN_MS = 50;
const BINDING_NAME = "__demoRecManualRecordEvent";
const LISTENER_FLAG = "__demoRecManualListenersInstalled";

/**
 * Pure helper: collapse chronological scene visits (which may revisit an earlier scene
 * when the presenter hits Prev/Undo) into strictly monotonic, non-overlapping, contiguous,
 * unique `SceneSpan[]` whose durations sum exactly to `durationMs`.
 */
export function canonicalizeSceneSpans(
  visits: readonly RawSceneVisit[],
  durationMs: number,
): SceneSpan[] {
  const total = Math.max(100, Math.round(durationMs));
  if (!visits.length) return [];

  // Keep the latest chronological entry for each unique scene id.
  const latestById = new Map<string, { id: string; title: string; start: number }>();
  for (const v of visits) {
    const start = Math.max(0, Math.min(total, Math.round(v.start)));
    latestById.set(v.id, { id: v.id, title: v.title, start });
  }
  const ordered = [...latestById.values()].sort((a, b) => a.start - b.start);
  if (!ordered.length) return [];

  // Anchor the first scene at 0 and drop/collapse any scene whose span would be < MIN_SCENE_SPAN_MS
  // so spans are ALWAYS strictly non-overlapping, contiguous, and sum exactly to `total`.
  const kept: { id: string; title: string; start: number }[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const cur = ordered[i] as { id: string; title: string; start: number };
    const start = kept.length === 0 ? 0 : cur.start;
    const prev = kept.at(-1);
    if (prev && start - prev.start < MIN_SCENE_SPAN_MS) {
      // Previous visit was an instant pass-through (< 50 ms): replace it with the newer scene
      // keeping the earlier contiguous start timestamp so zero footage is dropped or duplicated.
      kept[kept.length - 1] = { id: cur.id, title: cur.title, start: prev.start };
      continue;
    }
    if (total - start < MIN_SCENE_SPAN_MS && kept.length > 0) {
      // Tiny trailing scene switch right at Stop (< 50 ms): fold into preceding scene.
      continue;
    }
    kept.push({ id: cur.id, title: cur.title, start });
  }
  if (!kept.length) {
    const fallback = ordered.at(-1) as { id: string; title: string; start: number };
    return [{ id: fallback.id, title: fallback.title, start: 0, end: total }];
  }

  return kept.map((cur, i) => ({
    id: cur.id,
    title: cur.title,
    start: cur.start,
    end: i + 1 < kept.length ? (kept[i + 1] as { start: number }).start : total,
  }));
}

/**
 * Canonicalize recorded events against `canonicalizeSceneSpans()` so:
 * - Scene-scoped `mark` events outside their scene's canonical `[start, end]` span are dropped
 *   (preventing marks from aborted earlier visits from leaking into analysis/VO).
 * - Repeated marks of the same name within a scene keep only their **last** occurrence
 *   (matching `validateVo`'s `Map` semantics 100%).
 */
export function canonicalizeTakeEvents(
  events: readonly TakeEvent[],
  scenes: readonly SceneSpan[],
): TakeEvent[] {
  const spanById = new Map(scenes.map((s) => [s.id, s]));
  // Track the index of the latest valid occurrence of each (scene, mark) pair.
  const latestMarkIdx = new Map<string, number>();
  events.forEach((e, idx) => {
    if (!e.mark || !e.scene) return;
    const sp = spanById.get(e.scene);
    if (!sp || e.t < sp.start || e.t > sp.end) return;
    latestMarkIdx.set(`${e.scene}\0${e.mark}`, idx);
  });

  const out: TakeEvent[] = [];
  events.forEach((e, idx) => {
    if (e.mark && e.scene) {
      const keepIdx = latestMarkIdx.get(`${e.scene}\0${e.mark}`);
      if (keepIdx !== idx) return;
    }
    out.push(e);
  });
  return out;
}

/**
 * Sanitize raw Whisper word text so it can NEVER synthesize control tokens (`[@...]`,
 * `{{dom:...}}`, `<!-- ... -->`, or `## ` Markdown section headings) even when adjacent
 * characters collapse or words are joined together.
 */
export function sanitizeSpokenWord(word: string): string {
  if (typeof word !== "string") return "";
  return word
    .replace(/[\[\]{}<>]/g, " ")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^#+/, "")
    .trim();
}

/**
 * Partition full-take Whisper words into per-scene 0-based `ScriptWord[]`, place `[@mark]`
 * anchors in chronological order (keeping last occurrence per mark to match `validateVo`),
 * and produce both a valid `vo/script.vN.md` body and per-scene `SectionAudio.alignment` payloads.
 */
export function buildRecordedVoArtifacts(opts: {
  takeId: string;
  analysis: TakeAnalysis;
  words: readonly TimedWord[];
  sceneAudioFiles: Record<string, { file: string; durationSec: number }>;
}): {
  markdown: string;
  sections: Record<string, SectionAudio>;
} {
  const mdLines: string[] = ["---", `take: ${opts.takeId}`, "kind: recorded", "---", ""];
  const sections: Record<string, SectionAudio> = {};

  // Pre-validate word shapes and finite timestamps once.
  const validWords = opts.words.filter(
    (w) =>
      w &&
      typeof w.w === "string" &&
      typeof w.s === "number" &&
      typeof w.e === "number" &&
      Number.isFinite(w.s) &&
      Number.isFinite(w.e) &&
      w.s >= 0 &&
      w.e >= w.s,
  );

  for (let scIdx = 0; scIdx < opts.analysis.scenes.length; scIdx++) {
    const sc = opts.analysis.scenes[scIdx] as TakeAnalysis["scenes"][number];
    const isLastScene = scIdx === opts.analysis.scenes.length - 1;
    const startSec = sc.start / 1000;
    const endSec = sc.end / 1000;
    const secInfo = opts.sceneAudioFiles[sc.id];
    const durationSec = secInfo?.durationSec ?? Math.max(0.1, +(endSec - startSec).toFixed(3));

    // Half-open `[startSec, endSec)` (inclusive on the final scene) prevents exact-boundary duplication.
    const scWords: { w: string; s: number; e: number }[] = [];
    for (const raw of validWords) {
      const clean = sanitizeSpokenWord(raw.w);
      if (!clean) continue;
      const mid = (raw.s + raw.e) / 2;
      if (mid < startSec) continue;
      if (isLastScene ? mid > endSec : mid >= endSec) continue;
      const s = Math.max(0, +(raw.s - startSec).toFixed(3));
      const e = Math.min(durationSec, Math.max(s + 0.04, +(raw.e - startSec).toFixed(3)));
      scWords.push({ w: clean, s, e });
    }
    scWords.sort((a, b) => a.s - b.s);

    // Deduplicate marks using LAST occurrence (matching validateVo's `new Map(scene.marks.map(...))`),
    // then sort strictly chronologically so anchors are guaranteed in-order for validateVo!
    const latestMark = new Map<string, number>();
    for (const m of sc.marks) {
      if (m.t >= sc.start && m.t <= sc.end) {
        latestMark.set(m.mark, m.t);
      }
    }
    const orderedMarks = [...latestMark.entries()]
      .map(([mark, t]) => ({
        mark,
        t,
        relSec: Math.max(0, Math.min(durationSec, +((t - sc.start) / 1000).toFixed(3))),
      }))
      .sort((a, b) => a.t - b.t);

    // Group words into segments bounded by marks: seg 0 = before first mark, seg k = after mark k-1.
    const buckets: { w: string; s: number; e: number }[][] = Array.from(
      { length: orderedMarks.length + 1 },
      () => [],
    );
    for (const w of scWords) {
      let segIdx = 0;
      for (let i = 0; i < orderedMarks.length; i++) {
        const mk = orderedMarks[i] as { mark: string; relSec: number };
        if (w.s + 0.15 >= mk.relSec) segIdx = i + 1;
      }
      buckets[segIdx]?.push(w);
    }

    // Build markdown body & ScriptWord[] with segment indices matching parseVo/splitSegments.
    const bodyParts: string[] = [];
    const scriptWords: ScriptWord[] = [];
    const anchors: Record<string, number> = {};
    let actualSeg = 0;

    const lead = buckets[0] ?? [];
    if (lead.length) {
      bodyParts.push(lead.map((x) => x.w).join(" "));
      for (const x of lead) scriptWords.push({ w: x.w, s: x.s, e: x.e, seg: actualSeg });
      actualSeg += 1;
    }

    for (let i = 0; i < orderedMarks.length; i++) {
      const mk = orderedMarks[i] as { mark: string; relSec: number };
      const bw = buckets[i + 1] ?? [];
      const text = bw.map((x) => x.w).join(" ");
      bodyParts.push(text ? `[@${mk.mark}] ${text}` : `[@${mk.mark}]`);
      anchors[mk.mark] = bw[0]?.s ?? mk.relSec;
      for (const x of bw) scriptWords.push({ w: x.w, s: x.s, e: x.e, seg: actualSeg });
      actualSeg += 1;
    }

    const body = bodyParts.join(" ").trim();
    mdLines.push(`## ${sc.id} — ${sc.title}`, body || "<!-- silent scene -->", "");

    if (secInfo) {
      sections[sc.id] = {
        key: sc.id,
        file: secInfo.file,
        durationSec,
        chars: body.length,
        cached: false,
        alignment: {
          durationSec,
          words: scriptWords,
          anchors,
          source: "transcript",
        },
      };
    }
  }

  return { markdown: `${mdLines.join("\n").trim()}\n`, sections };
}

/** Build a compact vocabulary prompt for Whisper from the presenter deck's titles & cues. */
function vocabularyPrompt(session: PresenterSession): string {
  const parts: string[] = [session.deck.title];
  for (const s of session.deck.scenes) {
    parts.push(s.title);
    for (const c of s.cues) {
      if (c.beats.length) parts.push(...c.beats);
      else if (c.actions.length) parts.push(...c.actions.map((a) => a.label));
    }
  }
  return parts.join(". ").replace(/\s+/g, " ").trim().slice(0, 780);
}

const PASSIVE_OBSERVER_SCRIPT = `(() => {
  if (window.${LISTENER_FLAG}) return;
  window.${LISTENER_FLAG} = true;
  const emit = (payload) => {
    try {
      const fn = window.${BINDING_NAME};
      if (typeof fn === "function") fn(payload);
    } catch {}
  };
  let lastPtr = 0;
  window.addEventListener("pointermove", (e) => {
    const now = performance.now();
    if (now - lastPtr < 33) return;
    lastPtr = now;
    emit({ kind: "pointer", phase: "move", x: Math.round(e.clientX), y: Math.round(e.clientY) });
  }, { capture: true, passive: true });
  window.addEventListener("pointerdown", (e) => {
    emit({ kind: "pointer", phase: "down", x: Math.round(e.clientX), y: Math.round(e.clientY), btn: e.button });
  }, { capture: true, passive: true });
  window.addEventListener("pointerup", (e) => {
    emit({ kind: "pointer", phase: "up", x: Math.round(e.clientX), y: Math.round(e.clientY), btn: e.button });
  }, { capture: true, passive: true });
  window.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const box = r.width >= 2 && r.height >= 2
      ? { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
      : undefined;
    const role = el.getAttribute("role") || el.tagName.toLowerCase();
    const name = (el.getAttribute("aria-label") || el.getAttribute("title") || "").trim().slice(0, 120);
    const text = (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
    emit({ kind: "click", x: Math.round(e.clientX), y: Math.round(e.clientY), box, role, name, text });
  }, { capture: true, passive: true });
  let scrollTimer = null;
  window.addEventListener("scroll", () => {
    if (scrollTimer) clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      emit({ kind: "scroll", scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) });
    }, 300);
  }, { capture: true, passive: true });
})()`;

interface ActiveManualCapture {
  gen: number;
  projectDir: string;
  session: PresenterSession;
  page: Page;
  config: DemoRecConfig;
  backend: "cdp" | "screencapturekit";
  fallbackReason?: string;
  takeId: string;
  takeDir: string;
  startedAt: string;
  t0: number;
  viewport: { width: number; height: number; dpr: number };
  sourceSizeHint?: { w: number; h: number };
  fps: number;
  normalizeAudio: boolean;
  showCursor: boolean;
  captureAppAudio: boolean;
  cdp?: CDPSession;
  screencast?: Screencast;
  sck?: MacOsSckSession;
  log: EventLog;
  layout: LayoutRecorder;
  audio: PresenterAudioReceiver;
  cursorFile: string;
  visits: RawSceneVisit[];
  cutMarkers: CutMarkerHint[];
  currentSceneId: string;
  navListener: (frame: Frame) => void;
  onScroll?: () => void;
  transcribe?: (wav: string, prompt: string, model: string) => Promise<TimedWord[]>;
}

/** Server-owned controller for recording a Live Presenter session into a standard `take-NNN`. */
export class PresenterRecorderManager {
  private active: ActiveManualCapture | undefined;
  private starting = false;
  private stopping = false;
  private startingTakeId: string | undefined;
  private finalizingTakeId: string | undefined;
  private gen = 0;
  private readonly boundPages = new WeakSet<Page>();
  /** Test seam: override local Whisper transcription when testing routes end-to-end. */
  transcribeSeam?: (wav: string, prompt: string, model: string) => Promise<TimedWord[]>;

  /** True strictly while actively capturing frames. */
  isRecording(): boolean {
    return this.active !== undefined;
  }

  /** True whenever DOM overlays MUST be suppressed (starting, recording, or stopping CDP). */
  isOverlaySuppressed(): boolean {
    return this.starting || this.active !== undefined || this.stopping;
  }

  /** True across the entire capture & finalization lifecycle (protects take from discard / browser relaunch). */
  isBusy(): boolean {
    return (
      this.starting ||
      this.active !== undefined ||
      this.stopping ||
      this.finalizingTakeId !== undefined
    );
  }

  /** The exact takeId currently starting, recording, or finalizing (if any). */
  activeTakeId(): string | undefined {
    return this.active?.takeId ?? this.finalizingTakeId ?? this.startingTakeId;
  }

  status(): ManualRecordingStatus {
    if (this.active) {
      return {
        state: "recording",
        takeId: this.active.takeId,
        backend: this.active.backend,
        ...(this.active.fallbackReason ? { fallbackReason: this.active.fallbackReason } : {}),
        startedAt: this.active.startedAt,
        elapsedMs: Math.max(0, Date.now() - this.active.t0),
        audioBytes: this.active.audio.bytesReceived,
        audioChunks: this.active.audio.chunksReceived,
        cutMarkers: this.active.cutMarkers.length,
        viewport: { width: this.active.viewport.width, height: this.active.viewport.height },
        normalizeAudio: this.active.normalizeAudio,
        showCursor: this.active.showCursor,
        captureAppAudio: this.active.captureAppAudio,
      };
    }
    if (this.starting) {
      return {
        state: "starting",
        ...(this.startingTakeId ? { takeId: this.startingTakeId } : {}),
      };
    }
    if (this.finalizingTakeId) {
      return { state: "finalizing", takeId: this.finalizingTakeId };
    }
    return { state: "idle" };
  }

  /** Begin recording the active Playwright Presenter browser into a new `takes/take-NNN/`. */
  async start(opts: ManualRecordingOptions): Promise<ManualRecordingStatus> {
    if (this.starting || this.active) {
      throw new Error(
        `already recording ${this.active?.takeId ?? this.startingTakeId ?? "a take"} — stop it first`,
      );
    }
    if (this.stopping || this.finalizingTakeId) {
      throw new Error(
        `${this.finalizingTakeId ?? "previous take"} is still finalizing — wait a moment`,
      );
    }
    const { page, session, config, projectDir } = opts;
    if (page.isClosed()) {
      throw new Error("presenter browser is closed — launch it before recording");
    }

    const requestedBackend = opts.backend ?? config.presenter.recording.backend;
    const isHeaded = opts.headed === true;
    // Bypass native ScreenCaptureKit probing entirely for explicit CDP or headless runs (no event-loop cost!).
    let backend: "cdp" | "screencapturekit" = "cdp";
    let fallbackReason: string | undefined;
    if (requestedBackend !== "cdp") {
      const probe: SckCapability = !isHeaded
        ? {
            available: false,
            screenRecordingGranted: false,
            reason: "presenter browser is headless",
          }
        : opts.probeSck
          ? await opts.probeSck()
          : await probeSckCapabilityAsync();
      const resolved = resolvePresenterBackend(requestedBackend, {
        headed: isHeaded,
        ...(opts.chromiumPid !== undefined ? { pid: opts.chromiumPid } : {}),
        probe,
      });
      backend = resolved.backend;
      fallbackReason = resolved.fallbackReason;
    }
    const normalizeAudio = opts.normalizeAudio ?? config.presenter.recording.normalizeAudio;
    const showCursor = opts.showCursor ?? config.presenter.recording.showCursor;
    const captureAppAudio = opts.captureAppAudio ?? config.presenter.recording.captureAppAudio;

    // Enter overlay-suppressed `starting` state BEFORE clearing overlays so no observer/resize
    // callback can race and repaint an overlay while capture is initializing!
    this.starting = true;
    let cdp: CDPSession | undefined;
    let screencast: Screencast | undefined;
    let sck: MacOsSckSession | undefined;
    let takeDir: string | undefined;
    let navListener: ((frame: Frame) => void) | undefined;
    let audio: PresenterAudioReceiver | undefined;

    try {
      // For CDP or explicit viewport overrides, lock viewport size cleanly; for headed ScreenCaptureKit
      // without an explicit override, keep the real OS window viewport (avoiding Playwright `viewport: null`
      // emulation mismatch where CSS viewport shrinks without resizing the native OS window!).
      if (opts.viewport || backend === "cdp") {
        const existingVp = page.viewportSize();
        const reqW = opts.viewport?.width ?? existingVp?.width ?? DEFAULT_MANUAL_VIEWPORT.width;
        const reqH = opts.viewport?.height ?? existingVp?.height ?? DEFAULT_MANUAL_VIEWPORT.height;
        await page.setViewportSize({ width: reqW, height: reqH });
      }

      // Measure trustworthy window & viewport geometry AFTER viewport setup!
      const liveMetrics = opts.readWindowMetrics
        ? await opts.readWindowMetrics()
        : opts.windowMetrics;
      const vpNow = page.viewportSize();
      const width = Math.round(
        liveMetrics?.innerWidth ??
          opts.viewport?.width ??
          vpNow?.width ??
          DEFAULT_MANUAL_VIEWPORT.width,
      );
      const height = Math.round(
        liveMetrics?.innerHeight ??
          opts.viewport?.height ??
          vpNow?.height ??
          DEFAULT_MANUAL_VIEWPORT.height,
      );
      const dpr = opts.viewport?.dpr ?? liveMetrics?.dpr ?? 1;

      // Invalidate pending overlay lookups, clear DOM overlay, and verify zero overlay hosts remain.
      if (opts.prepareCleanCapture) {
        await opts.prepareCleanCapture();
      } else {
        await clearPresenterOverlay(page);
        const remaining = await page.evaluate(
          "Boolean(document.getElementById('__demo_rec_presenter_overlay__'))",
        );
        if (remaining) {
          throw new Error("failed to clear presenter DOM overlay before starting capture");
        }
      }

      const allocated = createNextNumberedDir(path.join(projectDir, "takes"), "take-", 3);
      takeDir = allocated.file;
      const takeId = path.basename(takeDir);
      this.startingTakeId = takeId;

      const framesDir = path.join(takeDir, "frames");
      const domDir = path.join(takeDir, "dom");
      fs.mkdirSync(framesDir, { recursive: true });
      fs.mkdirSync(domDir, { recursive: true });

      const startedAt = new Date().toISOString();
      const fps = config.fps;
      let t0 = 0;
      let sourceSizeHint: { w: number; h: number } | undefined;
      let sckPrematureFailure: string | undefined;

      if (backend === "screencapturekit") {
        // Never fabricate window bounds for ScreenCaptureKit — require measured outer/inner geometry!
        const metricsError = !liveMetrics
          ? "could not measure Chromium outer window bounds for ScreenCaptureKit crop"
          : liveMetrics.outerWidth < liveMetrics.innerWidth ||
              liveMetrics.outerHeight < liveMetrics.innerHeight
            ? `measured viewport (${liveMetrics.innerWidth}x${liveMetrics.innerHeight}) exceeds outer OS window (${liveMetrics.outerWidth}x${liveMetrics.outerHeight})`
            : undefined;
        if (metricsError) {
          if (requestedBackend === "screencapturekit") {
            throw new Error(`ScreenCaptureKit capture unavailable: ${metricsError}`);
          }
          backend = "cdp";
          fallbackReason = `${metricsError}; fell back to CDP`;
        } else {
          const win = liveMetrics as WindowMetrics;
          const crop = computeViewportSourceRect(win);
          const sckSize = computeSckOutputSize(crop, dpr, {
            ...(config.capture.maxWidth ? { maxWidth: config.capture.maxWidth } : {}),
            ...(config.capture.maxHeight ? { maxHeight: config.capture.maxHeight } : {}),
          });
          const titleHint = await page.title().catch(() => "");
          const candidate = new MacOsSckSession();
          try {
            // Write native VFR output to `raw-vfr.mp4`; normalized to exact CFR `raw.mp4` on stop!
            const startedSck = await candidate.start({
              pid: opts.chromiumPid as number,
              outFile: path.join(takeDir, "raw-vfr.mp4"),
              fps,
              crop,
              windowBounds: {
                x: win.screenX,
                y: win.screenY,
                w: win.outerWidth,
                h: win.outerHeight,
              },
              ...(titleHint ? { titleHint } : {}),
              width: sckSize.width,
              height: sckSize.height,
              showCursor,
              ...(captureAppAudio ? { appAudioFile: path.join(takeDir, "app-audio.wav") } : {}),
              onUnexpectedExit: (reason) => {
                // Latch premature exit even if it happens BEFORE `this.active = rec` is assigned!
                sckPrematureFailure = reason;
                if (this.active?.takeId !== takeId) return;
                void this.abort(`ScreenCaptureKit terminated unexpectedly: ${reason}`).finally(
                  () => {
                    opts.onCaptureFailed?.(takeId, reason);
                  },
                );
              },
              ...(opts.sckSpawnOverride ? { spawnOverride: opts.sckSpawnOverride } : {}),
            });
            sck = candidate;
            t0 = startedSck.t0;
            sourceSizeHint = { w: startedSck.width, h: startedSck.height };
          } catch (sckErr) {
            await candidate.abort().catch(() => {});
            if (requestedBackend === "screencapturekit") {
              throw sckErr;
            }
            // Under `auto`, fall back cleanly to CDP if window capture failed (e.g. minimized/ambiguous window).
            backend = "cdp";
            fallbackReason = `ScreenCaptureKit failed to start (${(sckErr as Error).message}); fell back to CDP`;
          }
        }
      }

      if (backend === "cdp") {
        const captureOpts: ScreencastOptions = {
          quality: config.capture.quality,
          ...(config.capture.maxWidth ? { maxWidth: config.capture.maxWidth } : {}),
          ...(config.capture.maxHeight ? { maxHeight: config.capture.maxHeight } : {}),
          prefix: "m1-",
        };
        cdp = await page.context().newCDPSession(page);
        screencast = new Screencast(cdp, framesDir, captureOpts);
        t0 = await screencast.start();
      }

      const myGen = ++this.gen;
      const log = new EventLog(path.join(takeDir, "events.jsonl"));
      log.setOrigin(t0, 0);
      const layout = new LayoutRecorder(takeDir, 500);
      audio = new PresenterAudioReceiver(takeDir);
      const cursorFile = path.join(takeDir, "cursor.jsonl");
      // Always initialize cursor.jsonl so keyboard-only runs still produce the artifact.
      fs.writeFileSync(cursorFile, "");

      const snap = session.snapshot();
      const initialScene = snap.currentScene;

      const initialMeta = {
        schema: 1,
        take: takeId,
        source: "manual" as const,
        captureBackend: backend,
        ...(fallbackReason ? { fallbackReason } : {}),
        presenterSessionId: snap.runId,
        storyboardVersion: snap.deck.storyboardVersion,
        baseUrl: page.url(),
        viewport: { width, height, dpr },
        fps,
        startedAt,
        t0,
        status: "recording",
      };
      writeFileAtomic(path.join(takeDir, "take.json"), `${JSON.stringify(initialMeta, null, 2)}\n`);

      navListener = (frame: Frame) => {
        if (this.active?.gen !== myGen) return;
        if (frame !== page.mainFrame()) return;
        const cur = this.active;
        const url = frame.url();
        const ev = cur.log.log("route", { scene: cur.currentSceneId, data: { url } });
        void this.captureLayoutBestEffort(cur, "settle", ev.t);
      };

      // Install passive read-only click / scroll / pointer observers BEFORE committing `this.active`.
      // Mark `boundPages` ONLY after both exposeBinding & addInitScript succeed!
      if (!this.boundPages.has(page)) {
        await page.exposeBinding(BINDING_NAME, (_source, payload: ManualPagePayload) => {
          this.handlePagePayload(payload);
        });
        await page.context().addInitScript(PASSIVE_OBSERVER_SCRIPT);
        this.boundPages.add(page);
      }
      await page.evaluate(PASSIVE_OBSERVER_SCRIPT).catch(() => {});
      page.on("framenavigated", navListener);

      // Re-check latched premature SCK crash BEFORE committing `this.active` so a helper that died
      // during binding/init-script installation NEVER publishes an active dead recording!
      if (sckPrematureFailure) {
        throw new Error(`ScreenCaptureKit terminated during startup: ${sckPrematureFailure}`);
      }

      const rec: ActiveManualCapture = {
        gen: myGen,
        projectDir,
        session,
        page,
        config,
        backend,
        ...(fallbackReason ? { fallbackReason } : {}),
        takeId,
        takeDir,
        startedAt,
        t0,
        viewport: { width, height, dpr },
        ...(sourceSizeHint ? { sourceSizeHint } : {}),
        fps,
        normalizeAudio,
        showCursor,
        captureAppAudio,
        ...(cdp ? { cdp } : {}),
        ...(screencast ? { screencast } : {}),
        ...(sck ? { sck } : {}),
        log,
        layout,
        audio,
        cursorFile,
        visits: [{ id: initialScene.id, title: initialScene.title, start: 0 }],
        cutMarkers: [],
        currentSceneId: initialScene.id,
        navListener,
        ...(opts.onScroll ? { onScroll: opts.onScroll } : {}),
        ...(opts.transcribe ? { transcribe: opts.transcribe } : {}),
      };
      this.active = rec;

      log.log("take-start", { data: { url: page.url(), source: "manual", backend } }, t0);
      log.log("scene-start", { scene: initialScene.id, data: { title: initialScene.title } }, t0);
      void this.captureLayoutBestEffort(rec, "mark", 0);
      if (snap.currentCue.mark) {
        this.recordCue(initialScene.id, snap.currentCue);
      }

      return this.status();
    } catch (err) {
      this.active = undefined;
      if (navListener) {
        try {
          page.off("framenavigated", navListener);
        } catch {
          // ignore
        }
      }
      if (sck) await sck.abort().catch(() => {});
      if (screencast) await screencast.stop(true).catch(() => {});
      if (cdp) await cdp.detach().catch(() => {});
      audio?.cleanupRaw();
      if (takeDir) {
        try {
          const metaPath = path.join(takeDir, "take.json");
          if (fs.existsSync(metaPath)) {
            const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
            meta.status = "failed";
            meta.finishedAt = new Date().toISOString();
            meta.error = err instanceof Error ? err.message : String(err);
            writeFileAtomic(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
          }
        } catch {
          // ignore
        }
      }
      throw err;
    } finally {
      this.starting = false;
      this.startingTakeId = undefined;
    }
  }

  /** Append one streaming mic audio chunk from the Presenter Companion, strictly bound to `takeId`. */
  appendAudioChunk(opts: {
    takeId: string;
    seq: number;
    dataBase64: string;
    mimeType?: string;
    startedAtMs?: number;
  }): AudioChunkAck {
    if (!this.active) {
      throw new Error("no active manual recording");
    }
    if (opts.takeId !== this.active.takeId) {
      throw new Error(
        `audio chunk belongs to "${opts.takeId}", but active recording is "${this.active.takeId}"`,
      );
    }
    return this.active.audio.appendChunk({
      seq: opts.seq,
      dataBase64: opts.dataBase64,
      ...(opts.mimeType !== undefined ? { mimeType: opts.mimeType } : {}),
      ...(opts.startedAtMs !== undefined ? { startedAtMs: opts.startedAtMs } : {}),
    });
  }

  /** Record a presenter scene transition during an active recording. */
  recordScene(sceneId: string, sceneTitle: string): void {
    const rec = this.active;
    if (!rec || rec.currentSceneId === sceneId) return;
    const now = Date.now();
    const t = Math.max(0, now - rec.t0);
    const prev = rec.visits.at(-1);
    if (prev && prev.end === undefined) prev.end = t;
    rec.log.log("scene-end", { scene: rec.currentSceneId }, now);
    rec.currentSceneId = sceneId;
    rec.visits.push({ id: sceneId, title: sceneTitle, start: t });
    rec.log.log("scene-start", { scene: sceneId, data: { title: sceneTitle } }, now);
    void this.captureLayoutBestEffort(rec, "settle", t);
  }

  /** Record a cue arrival (capturing mark, layout snapshot, and ARIA DOM snapshot). */
  recordCue(sceneId: string, cue: PresenterCue, box?: Box): void {
    const rec = this.active;
    if (!rec) return;
    if (!cue.mark) return;
    const now = Date.now();
    const ev = rec.log.log(
      "mark",
      {
        scene: sceneId,
        mark: cue.mark,
        ...(box ? { box } : {}),
        data: { cueId: cue.id, title: cue.title },
      },
      now,
    );
    void this.captureLayoutBestEffort(rec, "mark", ev.t, cue.mark);
    void this.captureAriaBestEffort(rec, cue.mark);
  }

  /**
   * Record a resolved element bounding box for the current cue (even with DOM overlays OFF).
   * Intentionally omits top-level `mark` (stored under `data.cueMark`) so `analyzeTake`
   * never mistakes geometry updates for duplicate mark arrivals.
   */
  recordTargetBox(sceneId: string, cue: PresenterCue, box: Box): void {
    const rec = this.active;
    if (!rec) return;
    rec.log.log("target-settled", {
      scene: sceneId,
      box,
      data: { cueId: cue.id, ...(cue.mark ? { cueMark: cue.mark } : {}) },
    });
  }

  /** Record a `[CUT]` retake marker dropped during the live run. */
  recordCutMarker(sceneId: string, note?: string): void {
    const rec = this.active;
    if (!rec) return;
    const now = Date.now();
    const ev = rec.log.log(
      "cut-marker",
      { scene: sceneId, ...(note ? { data: { note } } : {}) },
      now,
    );
    rec.cutMarkers.push({
      tMs: ev.t,
      sceneId,
      ...(note ? { note } : {}),
    });
  }

  /**
   * Abort an active recording cleanly (e.g. startup rollback, explicit cancel, or unexpected browser close).
   * Returns `true` ONLY when an active recording was actually aborted.
   */
  async abort(reason = "cancelled", opts: { takeId?: string } = {}): Promise<boolean> {
    const rec = this.active;
    if (!rec) {
      if (opts.takeId) {
        throw new Error(`no active manual recording "${opts.takeId}" to abort`);
      }
      return false;
    }
    if (opts.takeId && opts.takeId !== rec.takeId) {
      throw new Error(
        `abort request is for "${opts.takeId}", but active recording is "${rec.takeId}"`,
      );
    }
    this.active = undefined;
    this.stopping = true;
    this.gen += 1;
    try {
      try {
        rec.page.off("framenavigated", rec.navListener);
      } catch {
        // page may already be closed
      }
      if (rec.sck) await rec.sck.abort().catch(() => {});
      if (rec.screencast) await rec.screencast.stop(true).catch(() => {});
      if (rec.cdp) await rec.cdp.detach().catch(() => {});
      rec.audio.cleanupRaw();
      try {
        const metaPath = path.join(rec.takeDir, "take.json");
        if (fs.existsSync(metaPath)) {
          const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
          meta.status = reason === "cancelled" ? "cancelled" : "failed";
          meta.finishedAt = new Date().toISOString();
          meta.error = reason;
          writeFileAtomic(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
        }
      } catch {
        // best effort
      }
      return true;
    } finally {
      this.stopping = false;
    }
  }

  /**
   * Stop recording and finalize the full manual take:
   * encode `raw.mp4` → finalize `mic.wav` → canonicalize events → `analyzeTake` →
   * slice per-scene WAVs → run local Whisper → write `vo/script.vN.md` & `vo/audio/vN.json`.
   */
  async stop(
    opts: {
      takeId?: string;
      onProgress?: (stage: string, detail?: string) => void;
      signal?: AbortSignal;
    } = {},
  ): Promise<ManualTakeFinalizeResult> {
    const rec = this.active;
    if (!rec) {
      throw new Error("no active manual recording to stop");
    }
    if (opts.takeId && opts.takeId !== rec.takeId) {
      throw new Error(
        `stop request is for "${opts.takeId}", but active recording is "${rec.takeId}"`,
      );
    }
    this.active = undefined;
    this.stopping = true;
    this.gen += 1;
    this.finalizingTakeId = rec.takeId;

    let completed = false;
    let captureStopped = false;
    let cdpDetached = false;
    try {
      try {
        rec.page.off("framenavigated", rec.navListener);
      } catch {
        // page closed
      }
      const endNow = Date.now();
      rec.log.log("scene-end", { scene: rec.currentSceneId }, endNow);
      rec.log.log("take-end", {}, endNow);

      opts.onProgress?.("capturing", `stopping ${rec.backend} capture`);
      let captureT0 = rec.t0;
      let captureEndTs = Date.now();
      let measuredDurationMs: number | undefined;
      let encodeMs = 0;
      let captureStats: Record<string, unknown> = {};
      let sourceSize: { w: number; h: number } = rec.sourceSizeHint ?? {
        w: rec.viewport.width,
        h: rec.viewport.height,
      };
      let appAudioFile: string | undefined;
      let appAudioOffsetMs = 0;

      if (rec.sck) {
        let sckRes: Awaited<ReturnType<MacOsSckSession["stop"]>>;
        try {
          sckRes = await rec.sck.stop();
          captureStopped = true;
        } finally {
          cdpDetached = true;
          this.stopping = false;
        }
        captureEndTs = sckRes.endTs;
        measuredDurationMs = sckRes.durationMs;
        appAudioFile = sckRes.appAudioFile;
        appAudioOffsetMs = sckRes.appAudioOffsetMs;
        const sckDurMs = Math.max(200, measuredDurationMs);
        // Normalize sparse VFR ScreenCaptureKit footage to exact CFR `raw.mp4` so downstream
        // piecewise trimming (`src/edit/render.ts`) always has dense frames across static stretches!
        opts.onProgress?.("encoding", `normalizing ${rec.takeId}/raw.mp4 to ${rec.fps} fps CFR`);
        const rawVideo = path.join(rec.takeDir, "raw.mp4");
        const cfrStart = Date.now();
        await ffmpeg(
          [
            "-i",
            sckRes.rawVideo,
            "-vf",
            `fps=${rec.fps},tpad=stop_mode=clone:stop_duration=0.5`,
            "-t",
            (sckDurMs / 1000).toFixed(3),
            "-fps_mode",
            "cfr",
            "-r",
            String(rec.fps),
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            "-an",
            rawVideo,
          ],
          opts.signal ? { signal: opts.signal } : {},
        );
        encodeMs = Date.now() - cfrStart;
        fs.rmSync(sckRes.rawVideo, { force: true });
        captureStats = {
          frames: sckRes.frames,
          durationMs: sckDurMs,
          avgFps: +(sckRes.frames / (sckDurMs / 1000)).toFixed(1),
          width: sourceSize.w,
          height: sourceSize.h,
        };
      } else {
        let capture: CaptureResult;
        try {
          capture = await (rec.screencast as Screencast).stop(true);
          captureStopped = true;
        } finally {
          if (rec.cdp) await rec.cdp.detach().catch(() => {});
          cdpDetached = true;
          this.stopping = false;
        }
        captureT0 = capture.t0;
        captureEndTs = capture.endTs;
        fs.writeFileSync(
          path.join(rec.takeDir, "frames.jsonl"),
          `${capture.frames.map((f) => JSON.stringify(f)).join("\n")}\n`,
        );
        // Encode CFR master raw.mp4
        opts.onProgress?.("encoding", `encoding ${rec.takeId}/raw.mp4`);
        const rawVideo = path.join(rec.takeDir, "raw.mp4");
        encodeMs = await encodeMaster(rec.takeDir, capture, rawVideo, {
          fps: rec.fps,
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        if (!rec.config.recording.keepFrames) {
          fs.rmSync(path.join(rec.takeDir, "frames"), { recursive: true, force: true });
        }
        captureStats = capture.stats as unknown as Record<string, unknown>;
        if (capture.stats.width && capture.stats.height) {
          sourceSize = { w: capture.stats.width, h: capture.stats.height };
        }
      }

      const durationMs = Math.max(200, measuredDurationMs ?? captureEndTs - captureT0);
      const lastVisit = rec.visits.at(-1);
      if (lastVisit && lastVisit.end === undefined) lastVisit.end = durationMs;
      const scenes = canonicalizeSceneSpans(rec.visits, durationMs);

      // Canonicalize events.jsonl so revisited scenes & duplicate marks align 100% with scenes.json + validateVo.
      const eventsPath = path.join(rec.takeDir, "events.jsonl");
      const canonicalEvents = canonicalizeTakeEvents(readEvents(eventsPath), scenes);
      writeFileAtomic(eventsPath, `${canonicalEvents.map((e) => JSON.stringify(e)).join("\n")}\n`);

      fs.writeFileSync(
        path.join(rec.takeDir, "scenes.json"),
        `${JSON.stringify(scenes, null, 2)}\n`,
      );

      // Finalize mic audio -> mic.wav (mixing optional native app audio aligned by first-frame PTS offset)
      opts.onProgress?.("audio", "finalizing microphone track");
      const finalizedAudio = await rec.audio.finalize({
        takeT0: captureT0,
        durationMs,
        normalize: rec.normalizeAudio,
        ...(appAudioFile ? { appAudioFile, appAudioOffsetMs } : {}),
      });

      const suggestedCuts = suggestCutRanges(rec.cutMarkers, durationMs);

      // Keep public status as `"finalizing"` (NOT `"ok"`) until analysis, slicing, Whisper,
      // VO script, and manifest are ALL committed — prevents premature approval or orphaned `"ok"` on crash!
      const takeMeta: Record<string, unknown> = {
        schema: 1,
        take: rec.takeId,
        source: "manual",
        captureBackend: rec.backend,
        ...(rec.fallbackReason ? { fallbackReason: rec.fallbackReason } : {}),
        presenterSessionId: rec.session.snapshot().runId,
        storyboardVersion: rec.session.deck.storyboardVersion,
        baseUrl: rec.page.isClosed() ? "" : rec.page.url(),
        viewport: rec.viewport,
        sourceSize,
        fps: rec.fps,
        startedAt: rec.startedAt,
        t0: captureT0,
        durationMs,
        encodeMs,
        capture: captureStats,
        audioFile: "mic.wav",
        hasAudio: finalizedAudio.hasAudio,
        mixedAppAudio: finalizedAudio.mixedAppAudio,
        audioOffsetMs: finalizedAudio.offsetMs,
        audioRawOffsetMs: finalizedAudio.rawOffsetMs,
        normalizeAudio: rec.normalizeAudio,
        cutMarkers: rec.cutMarkers,
        suggestedCuts,
        layout: { snapshots: rec.layout.count },
        layoutSnapshots: rec.layout.count,
        status: "finalizing",
      };
      writeFileAtomic(
        path.join(rec.takeDir, "take.json"),
        `${JSON.stringify(takeMeta, null, 2)}\n`,
      );

      // Analyze provisional finalizing take (keyframes + motion + analysis.json)
      opts.onProgress?.("analyzing", "extracting keyframes and scene analysis");
      const analysis = await analyzeTake(rec.takeDir, { keyframes: true, allowFinalizing: true });

      // Slice per-scene 0-based WAVs
      opts.onProgress?.("slicing", "slicing per-scene audio");
      const sceneAudioFiles: Record<string, { file: string; durationSec: number }> = {};
      for (const sc of analysis.scenes) {
        const rel = path.join("takes", rec.takeId, "scenes", `${sc.id}.wav`);
        const abs = path.join(rec.projectDir, rel);
        const durSec = await sliceSceneAudio(finalizedAudio.file, abs, sc.start, sc.end);
        sceneAudioFiles[sc.id] = { file: rel, durationSec: durSec };
      }

      // Run local Whisper ONCE on mic.wav when real audio exists
      let words: TimedWord[] = [];
      let transcriptionStatus: TranscriptionStatus = "skipped";
      let transcriptionError: string | undefined;
      if (finalizedAudio.hasAudio) {
        opts.onProgress?.("transcribing", `transcribing voice (${rec.config.align.model})`);
        const prompt = vocabularyPrompt(rec.session);
        const transcribeFn = rec.transcribe ?? this.transcribeSeam ?? whisperWords;
        try {
          words = await transcribeFn(finalizedAudio.file, prompt, rec.config.align.model);
          transcriptionStatus = "ok";
        } catch (err) {
          // Non-fatal fallback: keep audio & scenes intact, but record & expose the failure clearly.
          words = [];
          transcriptionStatus = "failed";
          transcriptionError = (err instanceof Error ? err.message : String(err))
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 240);
        }
      }

      // Write validated vo/script.vN.md (`panelEdit: true` avoids consuming unrelated pending VO directions!)
      opts.onProgress?.("vo", "writing recorded voice-over manifest");
      const { markdown, sections } = buildRecordedVoArtifacts({
        takeId: rec.takeId,
        analysis,
        words,
        sceneAudioFiles,
      });
      const storedVo = writeVo(rec.projectDir, markdown, { panelEdit: true });
      const totalSec = +Object.values(sections)
        .reduce((s, x) => s + x.durationSec, 0)
        .toFixed(3);
      const manifestModel = !finalizedAudio.hasAudio
        ? "silent"
        : transcriptionStatus === "ok"
          ? `whisper:${rec.config.align.model}`
          : "whisper-failed";
      const manifest: VoiceManifest = {
        schema: 1,
        voVersion: storedVo.version,
        take: rec.takeId,
        engine: "human-mic",
        voice: { id: "human-mic", name: "Live Microphone" },
        models: [manifestModel],
        modelFallbacks: [],
        createdAt: new Date().toISOString(),
        skipped: [],
        sections,
        totalSec,
        billedChars: 0,
      };
      fs.mkdirSync(audioDir(rec.projectDir), { recursive: true });
      writeFileAtomic(
        manifestFile(rec.projectDir, storedVo.version),
        `${JSON.stringify(manifest, null, 2)}\n`,
      );

      // Commit final `status: "ok"` take.json ONLY after VO + manifest are safely persisted.
      takeMeta.status = "ok";
      takeMeta.finishedAt = new Date().toISOString();
      takeMeta.manualVoVersion = storedVo.version;
      takeMeta.wordsTranscribed = words.length;
      takeMeta.transcriptionStatus = transcriptionStatus;
      if (transcriptionError) takeMeta.transcriptionError = transcriptionError;
      writeFileAtomic(
        path.join(rec.takeDir, "take.json"),
        `${JSON.stringify(takeMeta, null, 2)}\n`,
      );
      completed = true;

      return {
        takeId: rec.takeId,
        takeDir: rec.takeDir,
        storyboardVersion: rec.session.deck.storyboardVersion,
        durationMs,
        hasAudio: finalizedAudio.hasAudio,
        voVersion: storedVo.version,
        cutMarkers: rec.cutMarkers,
        suggestedCuts,
        scenes,
        layoutSnapshots: rec.layout.count,
        wordsTranscribed: words.length,
        transcriptionStatus,
        ...(transcriptionError ? { transcriptionError } : {}),
        backend: rec.backend,
      };
    } catch (err) {
      if (!completed) {
        try {
          const metaPath = path.join(rec.takeDir, "take.json");
          if (fs.existsSync(metaPath)) {
            const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
            meta.status = "failed";
            meta.finishedAt = new Date().toISOString();
            meta.error = err instanceof Error ? err.message : String(err);
            writeFileAtomic(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
          }
        } catch {
          // best effort
        }
      }
      throw err;
    } finally {
      if (!captureStopped) {
        if (rec.sck) await rec.sck.abort().catch(() => {});
        if (rec.screencast) await rec.screencast.stop(true).catch(() => {});
      }
      if (!cdpDetached && rec.cdp) {
        await rec.cdp.detach().catch(() => {});
      }
      this.stopping = false;
      this.finalizingTakeId = undefined;
    }
  }

  private handlePagePayload(payload: ManualPagePayload): void {
    const rec = this.active;
    if (!rec || !payload || typeof payload !== "object") return;
    const now = Date.now();
    const t = Math.max(0, now - rec.t0);
    if (payload.kind === "pointer") {
      if (typeof payload.x === "number" && typeof payload.y === "number") {
        const line = JSON.stringify({
          t,
          x: payload.x,
          y: payload.y,
          phase: payload.phase ?? "move",
          ...(payload.btn !== undefined ? { btn: payload.btn } : {}),
        });
        try {
          fs.appendFileSync(rec.cursorFile, `${line}\n`);
        } catch {
          // ignore
        }
      }
      return;
    }
    if (payload.kind === "click") {
      const ev = rec.log.log(
        "click",
        {
          scene: rec.currentSceneId,
          ...(payload.box ? { box: payload.box } : {}),
          data: {
            x: payload.x,
            y: payload.y,
            role: payload.role,
            ...(payload.name ? { name: payload.name } : {}),
            ...(payload.text ? { text: payload.text } : {}),
          },
        },
        now,
      );
      void this.captureLayoutBestEffort(rec, "settle", ev.t);
      return;
    }
    if (payload.kind === "scroll") {
      const ev = rec.log.log(
        "scroll",
        {
          scene: rec.currentSceneId,
          data: { x: payload.scrollX ?? 0, y: payload.scrollY ?? 0 },
        },
        now,
      );
      void this.captureLayoutBestEffort(rec, "settle", ev.t);
      rec.onScroll?.();
    }
  }

  private async captureLayoutBestEffort(
    rec: ActiveManualCapture,
    reason: "mark" | "settle",
    t: number,
    mark?: string,
  ): Promise<void> {
    if (this.active?.gen !== rec.gen || rec.page.isClosed()) return;
    if (!rec.layout.allow(reason, t)) return;
    // Capture scene identity BEFORE awaiting captureLayout so fast scene switches never misattribute snapshots!
    const sceneId = rec.currentSceneId;
    const snap = await captureLayout(rec.page);
    if (!snap || this.active?.gen !== rec.gen) return;
    rec.layout.write({
      t,
      reason,
      scene: sceneId,
      ...(mark ? { mark } : {}),
      ...snap,
    });
  }

  private async captureAriaBestEffort(rec: ActiveManualCapture, mark: string): Promise<void> {
    if (this.active?.gen !== rec.gen || rec.page.isClosed()) return;
    try {
      const aria = await rec.page.locator("body").ariaSnapshot({ timeout: 2000 });
      if (aria && this.active?.gen === rec.gen) {
        fs.writeFileSync(path.join(rec.takeDir, "dom", `${mark}.yaml`), aria);
      }
    } catch {
      // non-fatal during fast navigation
    }
  }
}

export interface BuildManualEditOptions {
  projectDir: string;
  config: DemoRecConfig;
  takeId: string;
  voVersion?: number;
  cuts?: readonly CutRange[];
  /** Render a fast 960×540 draft preview right after writing the timeline (default true). */
  renderDraft?: boolean;
  signal?: AbortSignal;
}

export interface BuildManualEditResult {
  takeId: string;
  voVersion: number;
  timelineVersion: number;
  timeline: Timeline;
  timelineFile: string;
  cuts: CutRange[];
  draft?: RenderRecord;
}

/** Read saved manual cut ranges for a take (or fall back to `suggestedCuts` from `take.json`). */
export function readManualTakeCuts(
  projectDir: string,
  takeId: string,
): { cuts: CutRange[]; cutMarkers: CutMarkerHint[]; saved: boolean } {
  const takeDir = path.join(projectDir, "takes", takeId);
  const metaFile = path.join(takeDir, "take.json");
  const meta = fs.existsSync(metaFile)
    ? (JSON.parse(fs.readFileSync(metaFile, "utf8")) as {
        cutMarkers?: CutMarkerHint[];
        suggestedCuts?: CutRange[];
      })
    : {};
  const cutMarkers = Array.isArray(meta.cutMarkers) ? meta.cutMarkers : [];
  const cutsFile = path.join(takeDir, "manual-cuts.json");
  if (fs.existsSync(cutsFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cutsFile, "utf8")) as { cuts?: CutRange[] };
      if (Array.isArray(parsed.cuts)) {
        return { cuts: parsed.cuts, cutMarkers, saved: true };
      }
    } catch {
      // ignore corrupt file
    }
  }
  return {
    cuts: Array.isArray(meta.suggestedCuts) ? meta.suggestedCuts : [],
    cutMarkers,
    saved: false,
  };
}

/**
 * Build (or rebuild) the coupled 1:1 `edit/timeline.vN.json` for a manual take using the
 * user's confirmed `[CUT]` trim ranges, and optionally render a fast Draft preview so the
 * user can immediately watch it, open Annotations, and run Final Render.
 */
export async function buildManualTakeEdit(
  opts: BuildManualEditOptions,
): Promise<BuildManualEditResult> {
  if (!/^take-\d{3,}$/.test(opts.takeId)) {
    throw new Error(`invalid take id "${opts.takeId}"`);
  }
  const takeDir = path.join(opts.projectDir, "takes", opts.takeId);
  const metaPath = path.join(takeDir, "take.json");
  if (!fs.existsSync(metaPath)) {
    throw new Error(`${opts.takeId} does not exist`);
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
    status?: string;
    source?: string;
    hasAudio?: boolean;
    manualVoVersion?: number;
    durationMs?: number;
  };
  if (meta.source !== "manual") {
    throw new Error(
      `${opts.takeId} is not a manual recording — use the standard sync edit instead`,
    );
  }
  if (meta.status !== "ok") {
    throw new Error(`${opts.takeId} is not complete (status: ${meta.status})`);
  }
  const voVersion = opts.voVersion ?? meta.manualVoVersion;
  if (!voVersion || !Number.isInteger(voVersion) || voVersion < 1) {
    throw new Error(`${opts.takeId} has no recorded voice-over manifest yet`);
  }
  if (meta.manualVoVersion !== undefined && voVersion !== meta.manualVoVersion) {
    throw new Error(
      `coupled edit requires ${opts.takeId}'s recorded voice-over v${meta.manualVoVersion} (got v${voVersion})`,
    );
  }
  const manifest = readManifest(opts.projectDir, voVersion);
  if (!manifest) {
    throw new Error(`voice manifest v${voVersion} is missing`);
  }
  if (manifest.take !== opts.takeId) {
    throw new Error(`voice v${voVersion} belongs to ${manifest.take}, not ${opts.takeId}`);
  }
  if (manifest.engine !== "human-mic") {
    throw new Error(
      `voice v${voVersion} uses synthetic engine "${manifest.engine}" — coupled 1:1 edit requires a recorded human-mic manifest`,
    );
  }
  const analysis = readAnalysis(takeDir);
  if (!analysis) {
    throw new Error(`${opts.takeId} has not been analyzed`);
  }
  if (!fs.existsSync(path.join(takeDir, "raw.mp4"))) {
    throw new Error(`${opts.takeId}/raw.mp4 is missing`);
  }

  const cuts = normalizeCutRanges(opts.cuts ?? [], analysis.durationMs);
  const timeline = buildCoupledTimeline(
    analysis,
    manifest,
    { fps: opts.config.fps, size: opts.config.output },
    { cuts, silent: meta.hasAudio === false },
  );

  // Persist confirmed cut ranges on the take for later review/tweaks.
  writeFileAtomic(
    path.join(takeDir, "manual-cuts.json"),
    `${JSON.stringify({ cuts, updatedAt: new Date().toISOString() }, null, 2)}\n`,
  );

  const stored = writeNextVersion(
    path.join(opts.projectDir, "edit"),
    "timeline.v",
    ".json",
    `${JSON.stringify(timeline, null, 2)}\n`,
  );

  let draft: RenderRecord | undefined;
  if (opts.renderDraft !== false) {
    // Explicitly resolve an annotation version compatible with THIS take + VO:
    // preserves compatible annotations (including PII redactions!) on re-trim, while
    // passing `null` when no compatible annotations exist (never colliding with another
    // take's annotation version on `state.line.annotations`!).
    const state = readState(opts.projectDir);
    const lineAnnV = state?.line.annotations;
    const isCompat = (v: number): boolean => {
      const f = readAnnotations(opts.projectDir, v);
      return Boolean(f && f.take === opts.takeId && f.basedOn.vo === voVersion);
    };
    const compatAnn =
      lineAnnV !== undefined && isCompat(lineAnnV)
        ? lineAnnV
        : annotationVersions(opts.projectDir).reverse().find(isCompat);
    draft = await runRender({
      projectDir: opts.projectDir,
      config: opts.config,
      request: {
        kind: "draft",
        by: "panel",
        timeline: stored.version,
        annotations: compatAnn ?? null,
      },
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  return {
    takeId: opts.takeId,
    voVersion,
    timelineVersion: stored.version,
    timeline,
    timelineFile: stored.file,
    cuts,
    ...(draft ? { draft } : {}),
  };
}
