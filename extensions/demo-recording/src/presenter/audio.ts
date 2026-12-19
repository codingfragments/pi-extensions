/**
 * Live Presenter Microphone Audio Receiver & Post-Processing (Item 36b).
 *
 * Receives streaming base64 chunks from the Presenter Companion's `MediaRecorder`
 * (`webm`/`opus`, `ogg`, `mp4`, or `wav`), tracks clock offset against the take's `t0`,
 * transcodes to 48 kHz mono PCM `mic.wav`, applies optional high-pass + EBU R128
 * loudness normalization (`ffmpeg loudnorm`), optionally mixes `app-audio.wav`, and
 * slices per-scene 0-based WAVs for `VoiceManifest` so Voice tab playback, subtitles,
 * `{ word }` annotation anchors, and QA work identically to TTS takes.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ffmpeg, ffprobe } from "../media/ffmpeg.ts";

/** Hard ceiling per single audio chunk upload (bytes after base64 decode). */
export const MAX_AUDIO_CHUNK_BYTES = 3 * 1024 * 1024;
/** Hard ceiling for total raw uploaded audio per take (~150 MB ≈ several hours of Opus). */
export const MAX_TOTAL_AUDIO_BYTES = 150 * 1024 * 1024;

export type AudioMimeExt = ".webm" | ".ogg" | ".mp4" | ".wav";

export function extForMime(mimeType: string | undefined): AudioMimeExt {
  const m = (mimeType ?? "").toLowerCase();
  if (m.includes("wav") || m.includes("wave")) return ".wav";
  if (m.includes("ogg")) return ".ogg";
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return ".mp4";
  return ".webm";
}

export interface AudioChunkAck {
  seq: number;
  bytes: number;
  totalBytes: number;
  chunks: number;
}

export interface FinalizeAudioOptions {
  /** Take time origin (epoch ms) — video frame 0. */
  takeT0: number;
  /** Target take duration (ms) used to pad/generate silence if no mic chunks arrived. */
  durationMs: number;
  /** Apply gentle high-pass + EBU R128 loudness normalization (default true). */
  normalize?: boolean;
  /** Optional path to native app/browser audio WAV to mix under the mic track. */
  appAudioFile?: string;
  /** Offset of the first native app-audio sample relative to video frame 0 (ms). */
  appAudioOffsetMs?: number;
}

export interface FinalizedAudio {
  /** Output WAV file inside the take directory (`takes/take-NNN/mic.wav`). */
  file: string;
  /** True when real microphone audio was captured; false when silence fallback was written. */
  hasAudio: boolean;
  /** Duration measured by ffprobe (seconds). */
  durationSec: number;
  /** Effective clock offset actually applied to audio filters (ms: clamped ±30 s, 0 within ±15 ms). */
  offsetMs: number;
  /** Unmodified raw clock difference observed (`audioStartEpochMs - takeT0`, ms). */
  rawOffsetMs: number;
  /** True when app audio was mixed in. */
  mixedAppAudio: boolean;
}

const DATA_URL_AUDIO_RE = /^data:audio\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*;base64,/i;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_ENCODED_BASE64_CHARS = Math.ceil((MAX_AUDIO_CHUNK_BYTES * 4) / 3) + 4;

/** Compute the effective clock offset actually applied by audio filters (0 within ±15 ms, clamped to ±30 s). */
export function effectiveAudioOffsetMs(rawOffsetMs: number): number {
  if (!Number.isFinite(rawOffsetMs)) return 0;
  const rounded = Math.round(rawOffsetMs);
  if (Math.abs(rounded) <= 15) return 0;
  return Math.max(-30_000, Math.min(30_000, rounded));
}

/**
 * Pure helper: compute ffmpeg `-af` audio filter chain for sync alignment + cleanup.
 * - `offsetMs > 15`: mic started AFTER video `t0` → prepend `adelay` silence.
 * - `offsetMs < -15`: mic started BEFORE video `t0` → trim leading `atrim` audio.
 * - `normalize`: append `highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11`.
 */
export function buildMicFilterChain(opts: {
  offsetMs: number;
  normalize: boolean;
  maxDurationSec?: number;
}): string[] {
  const filters: string[] = [];
  const off = effectiveAudioOffsetMs(opts.offsetMs);
  if (off > 0) {
    filters.push(`adelay=${off}:all=1`);
  } else if (off < 0) {
    const trimSec = Math.abs(off) / 1000;
    filters.push(`atrim=start=${trimSec.toFixed(3)}`, "asetpts=PTS-STARTPTS");
  }
  if (opts.normalize) {
    filters.push("highpass=f=80", "loudnorm=I=-16:TP=-1.5:LRA=11");
  }
  if (opts.maxDurationSec !== undefined && opts.maxDurationSec > 0) {
    filters.push(`apad=whole_dur=${opts.maxDurationSec.toFixed(3)}`);
    filters.push(`atrim=0:${opts.maxDurationSec.toFixed(3)}`, "asetpts=PTS-STARTPTS");
  }
  return filters;
}

/**
 * Streaming receiver for one manual recording's microphone chunks.
 * Writes directly to `<takeDir>/mic-raw.<ext>` as chunks arrive so long recordings
 * stay bounded in RAM and survive smoothly up to finalization.
 */
export class PresenterAudioReceiver {
  readonly takeDir: string;
  private readonly rawDir: string;
  private rawFile: string | undefined;
  private mimeType: string | undefined;
  private expectedSeq = 0;
  private totalBytes = 0;
  private audioStartEpochMs: number | undefined;
  private lastChunkHash: string | undefined;
  private lastChunkAck: AudioChunkAck | undefined;
  private closed = false;

  constructor(takeDir: string) {
    this.takeDir = takeDir;
    this.rawDir = path.join(takeDir, "audio-raw");
  }

  get bytesReceived(): number {
    return this.totalBytes;
  }

  get chunksReceived(): number {
    return this.expectedSeq;
  }

  /** Record the wall-clock epoch ms when `MediaRecorder.start()` began. */
  setStartEpoch(epochMs: number): void {
    if (this.audioStartEpochMs === undefined && Number.isFinite(epochMs) && epochMs > 0) {
      this.audioStartEpochMs = Math.round(epochMs);
    }
  }

  /** Append one strictly-ordered base64 chunk to disk. */
  appendChunk(opts: {
    seq: number;
    dataBase64: string;
    mimeType?: string;
    startedAtMs?: number;
  }): AudioChunkAck {
    if (this.closed) {
      throw new Error("audio receiver is already finalized");
    }
    if (!Number.isInteger(opts.seq) || opts.seq < 0) {
      throw new Error('"seq" must be a non-negative integer');
    }
    const isImmediateRetry = opts.seq === this.expectedSeq - 1 && this.lastChunkHash !== undefined;
    if (opts.seq !== this.expectedSeq && !isImmediateRetry) {
      throw new Error(
        `out-of-order audio chunk (expected seq ${this.expectedSeq}, got ${opts.seq})`,
      );
    }
    if (typeof opts.dataBase64 !== "string" || !opts.dataBase64.length) {
      throw new Error('"data" must be a non-empty base64 string');
    }
    // Strip ONLY a valid `data:audio/...;base64,` prefix; reject arbitrary commas or non-base64 bytes.
    let clean = opts.dataBase64.trim();
    if (clean.startsWith("data:")) {
      const m = DATA_URL_AUDIO_RE.exec(clean);
      if (!m) {
        throw new Error("invalid audio data URL prefix");
      }
      clean = clean.slice(m[0].length);
    }
    clean = clean.replace(/\s+/g, "");
    if (clean.length > MAX_ENCODED_BASE64_CHARS) {
      throw new Error(`audio chunk exceeds ${MAX_AUDIO_CHUNK_BYTES} bytes`);
    }
    if (!clean.length || clean.length % 4 !== 0 || !STRICT_BASE64_RE.test(clean)) {
      throw new Error("audio chunk is not valid base64");
    }
    const buf = Buffer.from(clean, "base64");
    if (!buf.length) {
      throw new Error("audio chunk decoded to 0 bytes");
    }
    if (buf.length > MAX_AUDIO_CHUNK_BYTES) {
      throw new Error(`audio chunk exceeds ${MAX_AUDIO_CHUNK_BYTES} bytes`);
    }
    const hash = crypto.createHash("sha256").update(buf).digest("hex");
    if (isImmediateRetry) {
      if (hash === this.lastChunkHash && this.lastChunkAck) {
        return { ...this.lastChunkAck };
      }
      throw new Error(
        `conflicting duplicate audio chunk for seq ${opts.seq} (expected seq ${this.expectedSeq})`,
      );
    }
    if (this.totalBytes + buf.length > MAX_TOTAL_AUDIO_BYTES) {
      throw new Error("maximum total audio recording size reached");
    }
    if (opts.startedAtMs !== undefined) {
      this.setStartEpoch(opts.startedAtMs);
    }
    if (!this.rawFile) {
      fs.mkdirSync(this.rawDir, { recursive: true });
      this.mimeType = opts.mimeType;
      this.rawFile = path.join(this.rawDir, `mic${extForMime(opts.mimeType)}`);
    }
    fs.appendFileSync(this.rawFile, buf);
    this.totalBytes += buf.length;
    this.expectedSeq += 1;
    const ack: AudioChunkAck = {
      seq: opts.seq,
      bytes: buf.length,
      totalBytes: this.totalBytes,
      chunks: this.expectedSeq,
    };
    this.lastChunkHash = hash;
    this.lastChunkAck = ack;
    return { ...ack };
  }

  /**
   * Finalize uploaded mic chunks into `takes/take-NNN/mic.wav` (48 kHz mono 16-bit PCM).
   * If no mic chunks arrived (user recorded muted / without mic), writes an exact-length
   * silent WAV so downstream Edit/Render/QA never hit a missing audio file.
   */
  async finalize(opts: FinalizeAudioOptions): Promise<FinalizedAudio> {
    this.closed = true;
    const outFile = path.join(this.takeDir, "mic.wav");
    const targetSec = Math.max(0.2, opts.durationMs / 1000);
    const normalize = opts.normalize !== false;
    const rawOffsetMs =
      this.audioStartEpochMs !== undefined ? this.audioStartEpochMs - opts.takeT0 : 0;
    const offsetMs = effectiveAudioOffsetMs(rawOffsetMs);

    const hasMic = Boolean(this.rawFile && fs.existsSync(this.rawFile) && this.totalBytes > 0);
    const hasApp = Boolean(
      opts.appAudioFile &&
        fs.existsSync(opts.appAudioFile) &&
        fs.statSync(opts.appAudioFile).size > 44,
    );

    if (!hasMic && !hasApp) {
      await generateSilenceWav(outFile, targetSec);
      const durationSec = await probeAudioDurationSec(outFile, targetSec);
      this.cleanupRaw();
      return {
        file: outFile,
        hasAudio: false,
        durationSec,
        offsetMs: 0,
        rawOffsetMs: 0,
        mixedAppAudio: false,
      };
    }

    if (hasMic && !hasApp) {
      const filters = buildMicFilterChain({
        offsetMs,
        normalize,
        maxDurationSec: targetSec,
      });
      await ffmpeg([
        "-i",
        this.rawFile as string,
        ...(filters.length ? ["-af", filters.join(",")] : []),
        "-ac",
        "1",
        "-ar",
        "48000",
        "-c:a",
        "pcm_s16le",
        outFile,
      ]);
      const durationSec = await probeAudioDurationSec(outFile, targetSec);
      this.cleanupRaw();
      return {
        file: outFile,
        hasAudio: true,
        durationSec,
        offsetMs,
        rawOffsetMs,
        mixedAppAudio: false,
      };
    }

    if (!hasMic && hasApp) {
      const appFilters = buildMicFilterChain({
        offsetMs: opts.appAudioOffsetMs ?? 0,
        normalize: false,
        maxDurationSec: targetSec,
      });
      await ffmpeg([
        "-i",
        opts.appAudioFile as string,
        ...(appFilters.length ? ["-af", appFilters.join(",")] : []),
        "-ac",
        "1",
        "-ar",
        "48000",
        "-c:a",
        "pcm_s16le",
        outFile,
      ]);
      const durationSec = await probeAudioDurationSec(outFile, targetSec);
      this.cleanupRaw();
      return {
        file: outFile,
        hasAudio: true,
        durationSec,
        offsetMs: effectiveAudioOffsetMs(opts.appAudioOffsetMs ?? 0),
        rawOffsetMs: Math.round(opts.appAudioOffsetMs ?? 0),
        mixedAppAudio: true,
      };
    }

    // Both mic and app audio present: align/normalize mic, align & gently duck app audio (-8 dB) and mix.
    const micFilters = buildMicFilterChain({ offsetMs, normalize, maxDurationSec: targetSec });
    const appFilters = buildMicFilterChain({
      offsetMs: opts.appAudioOffsetMs ?? 0,
      normalize: false,
      maxDurationSec: targetSec,
    });
    const graph = [
      `[0:a]${micFilters.length ? `${micFilters.join(",")},` : ""}aformat=sample_rates=48000:channel_layouts=mono[mic]`,
      `[1:a]volume=0.4,${appFilters.length ? `${appFilters.join(",")},` : ""}aformat=sample_rates=48000:channel_layouts=mono[app]`,
      "[mic][app]amix=inputs=2:duration=first:normalize=0[out]",
    ].join(";");
    await ffmpeg([
      "-i",
      this.rawFile as string,
      "-i",
      opts.appAudioFile as string,
      "-filter_complex",
      graph,
      "-map",
      "[out]",
      "-ac",
      "1",
      "-ar",
      "48000",
      "-c:a",
      "pcm_s16le",
      outFile,
    ]);
    const durationSec = await probeAudioDurationSec(outFile, targetSec);
    this.cleanupRaw();
    return {
      file: outFile,
      hasAudio: true,
      durationSec,
      offsetMs,
      rawOffsetMs,
      mixedAppAudio: true,
    };
  }

  cleanupRaw(): void {
    try {
      fs.rmSync(this.rawDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

/** Write a clean 48 kHz mono silent PCM WAV of `durationSec`. */
export async function generateSilenceWav(outFile: string, durationSec: number): Promise<void> {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=48000:cl=mono",
    "-t",
    Math.max(0.1, durationSec).toFixed(3),
    "-ac",
    "1",
    "-ar",
    "48000",
    "-c:a",
    "pcm_s16le",
    outFile,
  ]);
}

/** Slice one 0-based scene WAV (`takes/take-NNN/scenes/<sceneId>.wav`) from `mic.wav`. */
export async function sliceSceneAudio(
  micWav: string,
  outFile: string,
  startMs: number,
  endMs: number,
): Promise<number> {
  const durSec = Math.max(0.1, (endMs - startMs) / 1000);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  await ffmpeg([
    "-ss",
    Math.max(0, startMs / 1000).toFixed(3),
    "-t",
    durSec.toFixed(3),
    "-i",
    micWav,
    "-ac",
    "1",
    "-ar",
    "48000",
    "-c:a",
    "pcm_s16le",
    outFile,
  ]);
  return probeAudioDurationSec(outFile, durSec);
}

/** Probe audio duration in seconds via ffprobe (falls back to `fallbackSec`). */
export async function probeAudioDurationSec(file: string, fallbackSec: number): Promise<number> {
  try {
    const info = await ffprobe(file);
    const n = info.duration;
    return Number.isFinite(n) && n > 0 ? +n.toFixed(3) : +fallbackSec.toFixed(3);
  } catch {
    return +fallbackSec.toFixed(3);
  }
}
