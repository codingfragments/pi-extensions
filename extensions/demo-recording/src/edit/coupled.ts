/**
 * Coupled 1:1 A/V Edit Timeline Builder for Live Manual Recordings (Item 36b).
 *
 * Unlike automated takes (where `solveScene` bends video speed and freezes frames
 * to fit independently synthesized TTS), a manual Live Presenter take already has
 * live-synchronized screen and voice on the same `t0` clock.
 *
 * This builder:
 * - Keeps video and recorded audio strictly locked at `speed = 1.0` (zero stretching/freezes).
 * - Excises user-confirmed `[CUT]` trim ranges `[startMs, endMs]` (in take time) from
 *   BOTH video pieces and per-scene 0-based audio clips identically.
 * - Emits a standard `Timeline` (`schema: 1`) so Annotations (`wordOutMs`, `takeToSceneMs`,
 *   `resolveAnnotations`), Subtitles (`sceneWords`), Branded Render (`renderJob`), and QA
 *   work unchanged.
 */

import type { TakeAnalysis } from "../analysis/take.ts";
import type { VoiceManifest } from "../tts/synthesize.ts";
import type { AnchorResult, AudioPiece, Piece } from "./sync.ts";
import type { FullItem, SceneTimeline, Timeline } from "./timeline.ts";

export interface CutRange {
  /** Start of excised span in take time (ms from t0). */
  startMs: number;
  /** End of excised span in take time (ms from t0). */
  endMs: number;
  /** Optional human note (e.g. from the dropped [CUT] marker). */
  note?: string;
}

export interface CutMarkerHint {
  tMs: number;
  note?: string;
  sceneId?: string;
}

/** Drop slivers shorter than one 30 fps frame so ffmpeg never receives a 0-frame trim. */
const MIN_KEPT_SLICE_MS = 34;
const MERGE_GAP_MS = 10;

/**
 * Validate, clamp, sort, and merge overlapping or adjacent take-time cut ranges.
 * Pure — never mutates input.
 */
export function normalizeCutRanges(cuts: readonly CutRange[], durationMs: number): CutRange[] {
  if (!cuts.length || !Number.isFinite(durationMs) || durationMs <= 0) return [];
  const clean: CutRange[] = [];
  for (const c of cuts) {
    if (!Number.isFinite(c.startMs) || !Number.isFinite(c.endMs)) {
      throw new Error("cut range startMs and endMs must be finite numbers");
    }
    const startMs = Math.max(0, Math.min(durationMs, Math.round(c.startMs)));
    const endMs = Math.max(0, Math.min(durationMs, Math.round(c.endMs)));
    if (endMs <= startMs) continue;
    clean.push({
      startMs,
      endMs,
      ...(c.note?.trim() ? { note: c.note.trim() } : {}),
    });
  }
  if (!clean.length) return [];
  clean.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: CutRange[] = [clean[0] as CutRange];
  for (let i = 1; i < clean.length; i++) {
    const cur = clean[i] as CutRange;
    const prev = merged.at(-1) as CutRange;
    if (cur.startMs <= prev.endMs + MERGE_GAP_MS) {
      prev.endMs = Math.max(prev.endMs, cur.endMs);
      if (cur.note) {
        prev.note = prev.note && prev.note !== cur.note ? `${prev.note}; ${cur.note}` : cur.note;
      }
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

/**
 * Turn point-in-time `[CUT]` markers dropped during a live run into sensible default
 * editable `[startMs, endMs]` trim suggestions for the Cut-Trim review screen.
 */
export function suggestCutRanges(
  markers: readonly CutMarkerHint[],
  durationMs: number,
  opts: { preMs?: number; postMs?: number } = {},
): CutRange[] {
  const preMs = opts.preMs ?? 2000;
  const postMs = opts.postMs ?? 500;
  const raw: CutRange[] = markers
    .filter((m) => Number.isFinite(m.tMs))
    .map((m) => ({
      startMs: Math.max(0, Math.round(m.tMs - preMs)),
      endMs: Math.min(Math.round(durationMs), Math.round(m.tMs + postMs)),
      ...(m.note?.trim() ? { note: m.note.trim() } : {}),
    }));
  return normalizeCutRanges(raw, durationMs);
}

/**
 * Subtract normalized cut ranges from `[spanStart, spanEnd]` and return the kept
 * `[a, b]` take-time intervals (dropping sub-frame slivers).
 */
export function subtractCuts(
  spanStart: number,
  spanEnd: number,
  cuts: readonly CutRange[],
): [number, number][] {
  if (spanEnd <= spanStart) return [];
  const kept: [number, number][] = [];
  let cursor = spanStart;
  for (const c of cuts) {
    if (c.endMs <= cursor) continue;
    if (c.startMs >= spanEnd) break;
    const cutStart = Math.max(spanStart, c.startMs);
    const cutEnd = Math.min(spanEnd, c.endMs);
    if (cutStart - cursor >= MIN_KEPT_SLICE_MS) {
      kept.push([cursor, cutStart]);
    }
    cursor = Math.max(cursor, cutEnd);
  }
  if (spanEnd - cursor >= MIN_KEPT_SLICE_MS) {
    kept.push([cursor, spanEnd]);
  }
  return kept;
}

/** Map a take timestamp to output milliseconds inside a scene's kept spans. */
function mapTakeMs(kept: readonly [number, number][], t: number): number {
  let out = 0;
  for (const [a, b] of kept) {
    if (t < a) return out;
    if (t <= b) return out + (t - a);
    out += b - a;
  }
  return out;
}

/** Map a 0-based section-audio timestamp (ms) through a scene's audio clips. */
function mapAudioMs(clips: readonly AudioPiece[], secMs: number): number | undefined {
  for (const c of clips) {
    if (secMs >= c.src[0] - 1 && secMs <= c.src[1] + 1) {
      return Math.round(c.at + Math.max(0, secMs - c.src[0]));
    }
  }
  return undefined;
}

/**
 * Build a coupled 1:1 `Timeline` for a manual recording.
 *
 * Each scene's `VoiceManifest.sections[sceneId]` audio file is assumed to be 0-based
 * relative to `scene.start` in take time (produced by slicing `mic.wav` per scene),
 * matching the exact contract used by TTS sections in `subtitles.ts`, `resolve.ts`,
 * `render.ts`, and `qa/run.ts`.
 */
export function buildCoupledTimeline(
  analysis: TakeAnalysis,
  voice: VoiceManifest,
  out: { fps: number; size: { width: number; height: number } },
  opts: { cuts?: readonly CutRange[]; silent?: boolean } = {},
): Timeline {
  if (!analysis.scenes.length) {
    throw new Error(`manual take ${analysis.take} has no scenes to edit`);
  }
  const silent = opts.silent === true || voice.models.includes("silent");
  const cuts = normalizeCutRanges(opts.cuts ?? [], analysis.durationMs);
  const scenes: SceneTimeline[] = [];

  for (const sc of analysis.scenes) {
    const kept = subtractCuts(sc.start, sc.end, cuts);
    if (!kept.length) {
      throw new Error(
        `cut ranges remove all footage from scene "${sc.id}" (${sc.title}) — narrow the cut range`,
      );
    }
    const secAudio = silent ? undefined : voice.sections[sc.id];
    const secAudioDurMs = secAudio ? Math.round(secAudio.durationSec * 1000) : 0;

    if (!silent) {
      if (!secAudio) {
        throw new Error(
          `recorded voice manifest v${voice.voVersion} is missing audio for scene "${sc.id}"`,
        );
      }
      const maxRelEnd = Math.max(...kept.map(([, b]) => Math.round(b - sc.start)));
      // Allow up to 250 ms ffprobe rounding slack at the scene end, reject genuinely mismatched clips.
      if (secAudioDurMs + 250 < maxRelEnd) {
        throw new Error(
          `recorded audio for scene "${sc.id}" (${secAudioDurMs} ms) does not cover retained video (${maxRelEnd} ms)`,
        );
      }
    }

    const pieces: Piece[] = [];
    const audio: AudioPiece[] = [];
    let outCursor = 0;

    for (const [a, b] of kept) {
      const spanDur = b - a;
      pieces.push({ src: [a, b], speed: 1, kind: "protected" });
      if (!silent && secAudio && secAudioDurMs > 0) {
        const srcStart = Math.max(0, Math.round(a - sc.start));
        const srcEnd = Math.min(secAudioDurMs, Math.round(b - sc.start));
        if (srcEnd - srcStart >= MIN_KEPT_SLICE_MS) {
          audio.push({ at: outCursor, src: [srcStart, srcEnd] });
        }
      }
      outCursor += spanDur;
    }

    // Deduplicate marks (last occurrence wins, matching validateVo Map policy) in chronological order.
    const latestMark = new Map<string, number>();
    for (const m of sc.marks) {
      latestMark.set(m.mark, m.t);
    }
    const uniqueMarks = [...latestMark.entries()]
      .map(([mark, t]) => ({ mark, t }))
      .sort((a, b) => a.t - b.t);

    const anchors: AnchorResult[] = uniqueMarks.map((m) => {
      const outMs = mapTakeMs(kept, m.t);
      const anchorSec = secAudio?.alignment.anchors[m.mark];
      const mappedAudio = anchorSec !== undefined ? mapAudioMs(audio, anchorSec * 1000) : undefined;
      const audioAt = mappedAudio ?? outMs;
      return {
        mark: m.mark,
        event: m.t,
        out: outMs,
        audioAt,
        drift: audioAt - outMs,
        hint: 0,
      };
    });

    const rawSceneMs = Math.max(0, sc.end - sc.start);
    const cutMs = Math.max(0, rawSceneMs - outCursor);
    const residualMs = anchors.reduce((m, a) => Math.max(m, Math.abs(a.drift)), 0);

    scenes.push({
      id: sc.id,
      title: sc.title,
      audioFile: !silent && audio.length && secAudio ? secAudio.file : null,
      pieces,
      audio,
      anchors,
      durationMs: outCursor,
      stats: {
        cutMs,
        frozenMs: 0,
        spedMs: 0,
        slowedMs: 0,
        silenceMs: 0,
        residualMs,
        stretchMs: 0,
        overrunMs: 0,
      },
    });
  }

  const full: FullItem[] = scenes.map((s) => ({ type: "scene", id: s.id }));
  const fullMs = scenes.reduce((sum, s) => sum + s.durationMs, 0);

  return {
    schema: 1,
    take: analysis.take,
    voVersion: voice.voVersion,
    voice: { engine: voice.engine, name: voice.voice.name },
    fps: out.fps,
    size: out.size,
    scenes,
    full,
    totals: {
      fullMs,
      cutMs: scenes.reduce((sum, s) => sum + s.stats.cutMs, 0),
      frozenMs: 0,
      silenceMs: 0,
      worstDriftMs: scenes.reduce((m, s) => Math.max(m, s.stats.residualMs), 0),
    },
    coupled: true,
    ...(cuts.length ? { cuts } : {}),
  };
}
