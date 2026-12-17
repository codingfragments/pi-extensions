/**
 * Server-owned Live Presenter Session & Timeline Logger (Item 36 PR 2, R4-7).
 *
 * Key invariants:
 * - Two separate clocks:
 *     1. `recordingClockMs`: strictly monotonic from session creation (NEVER reset by
 *        `reset_timer`), so `timeline.json` and `chapters.vtt` stay 100% chronological
 *        and non-overlapping for post-production editing!
 *     2. `displayElapsedMs` / `sceneElapsedMs`: pauseable & resettable pacing timer for
 *        the live teleprompter UI.
 * - Canonical `presenter/runs/<runId>` directory is revalidated BEFORE every flush
 *   (fail-closed if replaced or redirected during a live run).
 * - Stop flushes final timeline BEFORE clearing ownership so a write error never
 *   silently drops a recoverable active session.
 * - `PresenterManager` serializes all lifecycle mutations (`start`, `stop`, `withLock`)
 *   through an async mutex so concurrent starts/stops/hotkey toggles NEVER race or orphan.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { EventBus } from "../bus.ts";
import { latestVersion } from "../workdir/versioning.ts";
import type { PresenterCue, PresenterDeck, PresenterScene } from "./model.ts";
import { resolveCanonicalPresenterDir } from "./paths.ts";

export type PresenterMode = "follow" | "drive";

export type PresenterNavAction =
  | "next"
  | "prev"
  | "next_scene"
  | "prev_scene"
  | "goto_scene"
  | "goto_cue"
  | "toggle_pause"
  | "reset_timer"
  | "mark_cut"
  | "undo"
  | "set_mode"
  | "set_overlays"
  | "toggle_overlays"
  | "set_auto_proceed";

export interface PresenterTimelineEvent {
  /** Strictly monotonic recording-relative ms from session start (never regresses on reset_timer). */
  tMs: number;
  /** Resettable pacing display timer ms at this moment (informational). */
  displayMs: number;
  iso: string;
  type:
    | "start"
    | "cue"
    | "scene"
    | "cut_marker"
    | "mode_change"
    | "overlays_change"
    | "pause"
    | "resume"
    | "undo"
    | "reset_timer"
    | "stop";
  source: "ui" | "hotkey" | "webhook" | "observer" | "driver" | "system";
  sceneId?: string;
  sceneTitle?: string;
  cueId?: string;
  mark?: string;
  mode: PresenterMode;
  overlays: boolean;
  note?: string;
  /** Optional target bounding box recorded when live target/overlay resolves (PR 3). */
  targetBox?: { x: number; y: number; w: number; h: number };
}

export interface PresenterUndoWindow {
  prevGlobalCueIdx: number;
  reason: string;
  expiresAt: number;
}

export interface PresenterStateSnapshot {
  active: true;
  runId: string;
  runDirRel: string;
  project: string;
  deck: PresenterDeck;
  sceneIdx: number;
  cueIdx: number;
  globalCueIdx: number;
  currentScene: PresenterScene;
  currentCue: PresenterCue;
  nextCue: PresenterCue | null;
  mode: PresenterMode;
  overlays: boolean;
  autoProceed: boolean;
  paused: boolean;
  /** Display pacing elapsed ms at `snapshotAt` (pauseable & resettable). */
  elapsedMs: number;
  /** Display elapsed ms inside the current scene at `snapshotAt`. */
  sceneElapsedMs: number;
  /** Monotonic recording elapsed ms at `snapshotAt`. */
  recordingElapsedMs: number;
  snapshotAt: number;
  undoWindow: PresenterUndoWindow | null;
  cutCount: number;
  recentCuts: { tMs: number; sceneId?: string; note: string }[];
  hotkeysActive: boolean;
  browserActive: boolean;
  browserStatus?: string;
}

export interface StartSessionOptions {
  projectDir: string;
  deck: PresenterDeck;
  mode?: PresenterMode;
  overlays?: boolean;
  autoProceed?: boolean;
  /** Injectable wall clock for deterministic unit tests (defaults to `Date.now`). */
  now?: () => number;
}

const MAX_RUN_ALLOC_RETRIES = 50;
const UNDO_WINDOW_MS = 5000;

function fmtVttTime(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const h = Math.floor(safe / 3_600_000);
  const m = Math.floor((safe % 3_600_000) / 60_000);
  const s = Math.floor((safe % 60_000) / 1000);
  const rem = safe % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(rem).padStart(3, "0")}`;
}

function fmtClock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function atomicWriteFile(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Render strictly chronological, non-overlapping WebVTT chapter & cut cues.
 * Coincident markers are offset by +1 ms so every cue satisfies `prev.end <= cur.start < cur.end`.
 */
export function renderChaptersVtt(events: PresenterTimelineEvent[], totalMs: number): string {
  const raw = events.filter((e) => e.type === "scene" || e.type === "cut_marker");
  const lines = ["WEBVTT", ""];
  let cursor = 0;
  const normalized: { start: number; label: string }[] = [];
  for (const cur of raw) {
    const start = Math.max(cursor, Math.max(0, Math.round(cur.tMs)));
    const label = (
      cur.type === "cut_marker"
        ? `[CUT] ${cur.note || "Retake marker"} (${cur.sceneId ?? ""})`
        : `${cur.sceneTitle || cur.sceneId || "Scene"}`
    )
      .replace(/\r?\n/g, " ")
      .trim();
    normalized.push({ start, label });
    cursor = start + 1;
  }
  for (let i = 0; i < normalized.length; i++) {
    const cur = normalized[i];
    if (!cur) continue;
    const next = normalized[i + 1];
    const end = next ? next.start : Math.max(cur.start + 1000, Math.round(totalMs));
    lines.push(`${i + 1}`);
    lines.push(`${fmtVttTime(cur.start)} --> ${fmtVttTime(end)}`);
    lines.push(cur.label);
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderSessionNotesMd(
  deck: PresenterDeck,
  runId: string,
  events: PresenterTimelineEvent[],
): string {
  const lines: string[] = [
    `# Presenter Session Notes — ${deck.title} (${runId})`,
    "",
    `- **Project:** ${deck.project}`,
    `- **Storyboard:** v${deck.storyboardVersion}${deck.voVersion ? ` · VO v${deck.voVersion}` : ""}`,
    `- **Events recorded:** ${events.length}`,
    "",
  ];
  const cuts = events.filter((e) => e.type === "cut_marker");
  lines.push("## Cut / Retake Markers");
  lines.push("");
  if (!cuts.length) {
    lines.push("_No cut markers logged during this session._");
  } else {
    for (const c of cuts) {
      lines.push(
        `- **${fmtClock(c.tMs)}** (\`${c.sceneId ?? "-"}\`): ${c.note || "Cut / retake here"}`,
      );
    }
  }
  lines.push("");
  lines.push("## Full Cue Timeline");
  lines.push("");
  for (const e of events) {
    const extra = [
      e.sceneId ? `\`${e.sceneId}\`` : "",
      e.cueId ? `\`${e.cueId}\`` : "",
      e.mark ? `@${e.mark}` : "",
      e.note ? `— ${e.note}` : "",
    ]
      .filter(Boolean)
      .join(" ");
    lines.push(`- **${fmtClock(e.tMs)}** [${e.type}] (${e.source}) ${extra}`.trimEnd());
  }
  lines.push("");
  return lines.join("\n");
}

function allocateRunDir(projectDir: string): { runId: string; runDir: string; runDirRel: string } {
  const root = resolveCanonicalPresenterDir(projectDir, ["presenter", "runs"], { create: true });
  if (!root) throw new Error("could not initialize canonical presenter/runs directory");
  let n = (latestVersion(root, "run-", "") ?? 0) + 1;
  for (let attempt = 0; attempt < MAX_RUN_ALLOC_RETRIES; attempt++) {
    const runId = `run-${String(n).padStart(4, "0")}`;
    const candidate = path.join(root, runId);
    try {
      fs.mkdirSync(candidate);
      return {
        runId,
        runDir: candidate,
        runDirRel: `presenter/runs/${runId}`,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        n = Math.max(n + 1, (latestVersion(root, "run-", "") ?? n) + 1);
        continue;
      }
      throw err;
    }
  }
  throw new Error("could not allocate an immutable presenter run directory");
}

export class PresenterSession {
  readonly runId: string;
  readonly runDir: string;
  readonly runDirRel: string;
  readonly projectDir: string;
  readonly deck: PresenterDeck;
  readonly flatCues: { scene: PresenterScene; cue: PresenterCue }[];

  private readonly nowFn: () => number;
  private readonly sessionCreatedAt: number;
  private lastRecordingMs = 0;

  private globalCueIdx = 0;
  private mode: PresenterMode;
  private overlays: boolean;
  private autoProceed: boolean;
  private paused = false;
  private displayAccumMs = 0;
  private displayResumedAt: number;
  private sceneEnteredDisplayMs = 0;
  private undoWindow: PresenterUndoWindow | null = null;
  private events: PresenterTimelineEvent[] = [];
  private hotkeysActive = false;
  private browserActive = false;
  private browserStatus: string | undefined;
  private stopped = false;

  constructor(opts: StartSessionOptions) {
    if (!opts.deck.scenes.length || opts.deck.totalCues < 1) {
      throw new Error("storyboard has no scenes or cues to present");
    }
    this.nowFn = opts.now ?? (() => Date.now());
    const { runId, runDir, runDirRel } = allocateRunDir(opts.projectDir);
    this.runId = runId;
    this.runDir = runDir;
    this.runDirRel = runDirRel;
    this.projectDir = opts.projectDir;
    this.deck = opts.deck;
    this.flatCues = [];
    for (const sc of opts.deck.scenes) {
      for (const cue of sc.cues) {
        this.flatCues.push({ scene: sc, cue });
      }
    }
    this.mode = opts.mode ?? "follow";
    // Independent toggle — defaults strictly OFF so recordings stay clean unless explicitly turned ON!
    this.overlays = opts.overlays === true;
    this.autoProceed = opts.autoProceed !== false;
    const t0 = this.nowFn();
    this.sessionCreatedAt = t0;
    this.displayResumedAt = t0;

    const first = this.currentEntry();
    this.pushEvent("start", "system", {
      sceneId: first.scene.id,
      sceneTitle: first.scene.title,
      cueId: first.cue.id,
      mark: first.cue.mark,
    });
    this.pushEvent("scene", "system", {
      sceneId: first.scene.id,
      sceneTitle: first.scene.title,
      cueId: first.cue.id,
      mark: first.cue.mark,
    });
    this.flushTimeline();
  }

  private currentEntry(): { scene: PresenterScene; cue: PresenterCue } {
    const entry = this.flatCues[this.globalCueIdx] ?? this.flatCues[0];
    if (!entry) throw new Error("presenter deck is empty");
    return entry;
  }

  /** Strictly monotonic recording-relative ms from session creation (NEVER reset!). */
  recordingElapsedMs(now = this.nowFn()): number {
    const raw = Math.max(0, now - this.sessionCreatedAt);
    this.lastRecordingMs = Math.max(this.lastRecordingMs, raw);
    return this.lastRecordingMs;
  }

  /** Resettable, pauseable pacing display ms shown in the presenter UI. */
  elapsedMs(now = this.nowFn()): number {
    return this.paused
      ? this.displayAccumMs
      : this.displayAccumMs + Math.max(0, now - this.displayResumedAt);
  }

  private pushEvent(
    type: PresenterTimelineEvent["type"],
    source: PresenterTimelineEvent["source"],
    extra: Partial<PresenterTimelineEvent> = {},
  ): void {
    const now = this.nowFn();
    this.events.push({
      tMs: this.recordingElapsedMs(now),
      displayMs: this.elapsedMs(now),
      iso: new Date(now).toISOString(),
      type,
      source,
      mode: this.mode,
      overlays: this.overlays,
      ...extra,
    });
  }

  setHotkeysActive(active: boolean): void {
    this.hotkeysActive = active;
  }

  setBrowserStatus(active: boolean, status?: string): void {
    this.browserActive = active;
    if (!active) {
      this.browserStatus = status;
    } else if (status !== undefined) {
      this.browserStatus = status;
    }
  }

  recordTargetBox(
    box: { x: number; y: number; w: number; h: number },
    source: PresenterTimelineEvent["source"] = "driver",
    expectedCueId?: string,
  ): boolean {
    if (this.stopped) return false;
    const { scene, cue } = this.currentEntry();
    if (expectedCueId !== undefined && cue.id !== expectedCueId) {
      return false;
    }
    this.pushEvent("cue", source, {
      sceneId: scene.id,
      sceneTitle: scene.title,
      cueId: cue.id,
      mark: cue.mark,
      targetBox: box,
    });
    this.flushTimeline();
    return true;
  }

  /** Apply a navigation or state control action and return the fresh snapshot. */
  navigate(
    action: PresenterNavAction,
    opts: {
      source?: PresenterTimelineEvent["source"];
      sceneIndex?: number;
      globalCueIndex?: number;
      mode?: PresenterMode;
      overlays?: boolean;
      autoProceed?: boolean;
      note?: string;
      undoReason?: string;
    } = {},
  ): PresenterStateSnapshot {
    if (this.stopped) throw new Error("presenter session is already stopped");
    const source = opts.source ?? "ui";
    const now = this.nowFn();
    if (this.undoWindow && now >= this.undoWindow.expiresAt) {
      this.undoWindow = null;
    }

    const moveTo = (
      nextIdx: number,
      moveOpts: { recordUndo?: string; eventType?: "cue" | "undo" } = {},
    ) => {
      const clamped = Math.max(0, Math.min(this.flatCues.length - 1, nextIdx));
      if (clamped === this.globalCueIdx) return;
      const prevIdx = this.globalCueIdx;
      const prevSceneId = this.currentEntry().scene.id;
      this.globalCueIdx = clamped;
      const { scene, cue } = this.currentEntry();
      if (moveOpts.recordUndo) {
        this.undoWindow = {
          prevGlobalCueIdx: prevIdx,
          reason: moveOpts.recordUndo,
          expiresAt: this.nowFn() + UNDO_WINDOW_MS,
        };
      } else {
        this.undoWindow = null;
      }
      if (moveOpts.eventType === "undo") {
        this.pushEvent("undo", source, {
          sceneId: scene.id,
          sceneTitle: scene.title,
          cueId: cue.id,
          mark: cue.mark,
        });
      }
      if (scene.id !== prevSceneId) {
        this.sceneEnteredDisplayMs = this.elapsedMs();
        this.pushEvent("scene", source, {
          sceneId: scene.id,
          sceneTitle: scene.title,
          cueId: cue.id,
          mark: cue.mark,
        });
      } else if (moveOpts.eventType !== "undo") {
        this.pushEvent("cue", source, {
          sceneId: scene.id,
          sceneTitle: scene.title,
          cueId: cue.id,
          mark: cue.mark,
        });
      }
    };

    switch (action) {
      case "next":
        moveTo(this.globalCueIdx + 1, { recordUndo: opts.undoReason });
        break;
      case "prev":
        moveTo(this.globalCueIdx - 1);
        break;
      case "next_scene": {
        const curSceneIdx = this.currentEntry().scene.index;
        const target = this.flatCues.findIndex((e) => e.scene.index === curSceneIdx + 1);
        if (target >= 0) moveTo(target, { recordUndo: opts.undoReason });
        break;
      }
      case "prev_scene": {
        const curSceneIdx = this.currentEntry().scene.index;
        const target = this.flatCues.findIndex(
          (e) => e.scene.index === Math.max(0, curSceneIdx - 1),
        );
        if (target >= 0) moveTo(target);
        break;
      }
      case "goto_scene": {
        if (typeof opts.sceneIndex !== "number" || !Number.isSafeInteger(opts.sceneIndex)) {
          throw new Error('"sceneIndex" must be a safe integer');
        }
        const target = this.flatCues.findIndex((e) => e.scene.index === opts.sceneIndex);
        if (target < 0) throw new Error(`sceneIndex ${opts.sceneIndex} out of range`);
        moveTo(target, { recordUndo: opts.undoReason });
        break;
      }
      case "goto_cue": {
        if (typeof opts.globalCueIndex !== "number" || !Number.isSafeInteger(opts.globalCueIndex)) {
          throw new Error('"globalCueIndex" must be a safe integer');
        }
        if (opts.globalCueIndex < 0 || opts.globalCueIndex >= this.flatCues.length) {
          throw new Error(`globalCueIndex ${opts.globalCueIndex} out of range`);
        }
        moveTo(opts.globalCueIndex, { recordUndo: opts.undoReason });
        break;
      }
      case "toggle_pause": {
        if (this.paused) {
          this.paused = false;
          this.displayResumedAt = now;
          this.pushEvent("resume", source);
        } else {
          this.displayAccumMs = this.elapsedMs(now);
          this.paused = true;
          this.pushEvent("pause", source);
        }
        break;
      }
      case "reset_timer": {
        // Resets ONLY the display pacing timer — monotonic `recordingElapsedMs` stays untouched!
        this.displayAccumMs = 0;
        this.displayResumedAt = now;
        this.sceneEnteredDisplayMs = 0;
        const { scene, cue } = this.currentEntry();
        this.pushEvent("reset_timer", source, {
          sceneId: scene.id,
          sceneTitle: scene.title,
          cueId: cue.id,
        });
        break;
      }
      case "mark_cut": {
        const { scene, cue } = this.currentEntry();
        const note = (opts.note ?? "").replace(/\s+/g, " ").trim().slice(0, 240) || "Cut / retake";
        this.pushEvent("cut_marker", source, {
          sceneId: scene.id,
          sceneTitle: scene.title,
          cueId: cue.id,
          mark: cue.mark,
          note,
        });
        break;
      }
      case "undo": {
        // Enforce strict undo-window contract: never silently fall back to `prev` after expiry!
        if (this.undoWindow && now < this.undoWindow.expiresAt) {
          const prev = this.undoWindow.prevGlobalCueIdx;
          this.undoWindow = null;
          moveTo(prev, { eventType: "undo" });
        }
        break;
      }
      case "set_mode": {
        if (opts.mode !== "follow" && opts.mode !== "drive") {
          throw new Error('"mode" must be "follow" or "drive"');
        }
        if (this.mode !== opts.mode) {
          this.mode = opts.mode;
          this.pushEvent("mode_change", source, { note: `mode -> ${opts.mode}` });
        }
        break;
      }
      case "set_overlays": {
        if (typeof opts.overlays !== "boolean") throw new Error('"overlays" must be a boolean');
        if (this.overlays !== opts.overlays) {
          this.overlays = opts.overlays;
          this.pushEvent("overlays_change", source, {
            note: `overlays -> ${opts.overlays ? "on" : "off"}`,
          });
        }
        break;
      }
      case "toggle_overlays": {
        this.overlays = !this.overlays;
        this.pushEvent("overlays_change", source, {
          note: `overlays -> ${this.overlays ? "on" : "off"}`,
        });
        break;
      }
      case "set_auto_proceed": {
        if (typeof opts.autoProceed !== "boolean") {
          throw new Error('"autoProceed" must be a boolean');
        }
        this.autoProceed = opts.autoProceed;
        break;
      }
    }

    this.flushTimeline();
    return this.snapshot();
  }

  /**
   * Persist final stop event BEFORE marking stopped so a transient filesystem failure
   * leaves the session recoverable rather than silently discarded!
   */
  stop(source: PresenterTimelineEvent["source"] = "ui"): PresenterStateSnapshot {
    if (!this.stopped) {
      const now = this.nowFn();
      const prevAccum = this.displayAccumMs;
      const prevPaused = this.paused;
      const prevLen = this.events.length;
      try {
        this.displayAccumMs = this.elapsedMs(now);
        this.paused = true;
        this.pushEvent("stop", source);
        this.flushTimeline();
        this.stopped = true;
      } catch (err) {
        this.displayAccumMs = prevAccum;
        this.paused = prevPaused;
        this.events.length = prevLen;
        throw err;
      }
    }
    return this.snapshot();
  }

  getEvents(): readonly PresenterTimelineEvent[] {
    return this.events;
  }

  /** Revalidate canonical `presenter/runs/<runId>` BEFORE every write (fail closed on redirect/deletion!). */
  private assertCanonicalRunDir(): string {
    const resolved = resolveCanonicalPresenterDir(
      this.projectDir,
      ["presenter", "runs", this.runId],
      { create: false },
    );
    if (!resolved || resolved !== this.runDir) {
      throw new Error(
        `presenter run directory "${this.runDirRel}" is missing or no longer canonical`,
      );
    }
    return resolved;
  }

  flushTimeline(): void {
    const dir = this.assertCanonicalRunDir();
    const recMs = this.recordingElapsedMs();
    atomicWriteFile(
      path.join(dir, "timeline.json"),
      `${JSON.stringify(
        {
          schema: 1,
          runId: this.runId,
          project: this.deck.project,
          storyboardVersion: this.deck.storyboardVersion,
          voVersion: this.deck.voVersion,
          totalElapsedMs: recMs,
          displayElapsedMs: this.elapsedMs(),
          events: this.events,
        },
        null,
        2,
      )}\n`,
    );
    atomicWriteFile(path.join(dir, "chapters.vtt"), renderChaptersVtt(this.events, recMs));
    atomicWriteFile(
      path.join(dir, "session-notes.md"),
      renderSessionNotesMd(this.deck, this.runId, this.events),
    );
  }

  snapshot(): PresenterStateSnapshot {
    const now = this.nowFn();
    if (this.undoWindow && now >= this.undoWindow.expiresAt) {
      this.undoWindow = null;
    }
    const { scene, cue } = this.currentEntry();
    const nextEntry = this.flatCues[this.globalCueIdx + 1] ?? null;
    const display = this.elapsedMs(now);
    const recording = this.recordingElapsedMs(now);
    const cuts = this.events.filter((e) => e.type === "cut_marker");
    return {
      active: true,
      runId: this.runId,
      runDirRel: this.runDirRel,
      project: this.deck.project,
      deck: this.deck,
      sceneIdx: scene.index,
      cueIdx: cue.index,
      globalCueIdx: this.globalCueIdx,
      currentScene: scene,
      currentCue: cue,
      nextCue: nextEntry ? nextEntry.cue : null,
      mode: this.mode,
      overlays: this.overlays,
      autoProceed: this.autoProceed,
      paused: this.paused,
      elapsedMs: display,
      sceneElapsedMs: Math.max(0, display - this.sceneEnteredDisplayMs),
      recordingElapsedMs: recording,
      snapshotAt: now,
      undoWindow: this.undoWindow ? { ...this.undoWindow } : null,
      cutCount: cuts.length,
      recentCuts: cuts.slice(-5).map((c) => ({
        tMs: c.tMs,
        sceneId: c.sceneId,
        note: c.note ?? "Cut / retake",
      })),
      hotkeysActive: this.hotkeysActive,
      browserActive: this.browserActive,
      ...(this.browserStatus ? { browserStatus: this.browserStatus } : {}),
    };
  }
}

/**
 * Runtime-scoped coordinator managing the active PresenterSession with strict async
 * serialization (`withLock`) so concurrent start/stop/hotkey mutations NEVER race or orphan!
 */
export class PresenterManager {
  private session: PresenterSession | undefined;
  private readonly bus: EventBus;
  private cleanupHooks: (() => Promise<void>)[] = [];
  private tail: Promise<unknown> = Promise.resolve();

  constructor(bus: EventBus) {
    this.bus = bus;
  }

  registerCleanup(fn: () => Promise<void>): void {
    this.cleanupHooks.push(fn);
  }

  /** Serialize any async lifecycle mutation (start, stop, hotkeys, browser attach/detach). */
  withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  active(): PresenterSession | undefined {
    return this.session;
  }

  private async runCleanupHooks(): Promise<void> {
    for (const hook of this.cleanupHooks) {
      await hook().catch(() => {});
    }
  }

  private async stopUnlocked(
    source: PresenterTimelineEvent["source"],
    opts: { forceClearOnFlushError?: boolean } = {},
  ): Promise<{ stopped: boolean; runId?: string; runDirRel?: string }> {
    const target = this.session;
    if (!target) {
      await this.runCleanupHooks();
      return { stopped: false };
    }
    await this.runCleanupHooks();
    target.setHotkeysActive(false);
    target.setBrowserStatus(false);
    let finalSnap: PresenterStateSnapshot;
    try {
      finalSnap = target.stop(source);
    } catch (err) {
      if (opts.forceClearOnFlushError) {
        this.session = undefined;
        this.bus.publish(
          "presenter.state",
          {
            active: false,
            runId: target.runId,
            runDirRel: target.runDirRel,
            error: (err as Error).message,
            message: `stopped live presenter (${target.runId}) with save warning`,
          },
          target.deck.project,
        );
        return { stopped: true, runId: target.runId, runDirRel: target.runDirRel };
      }
      throw err;
    }
    this.session = undefined;
    this.bus.publish(
      "presenter.state",
      {
        active: false,
        runId: finalSnap.runId,
        runDirRel: finalSnap.runDirRel,
        by: source === "ui" ? "panel" : source,
        message: `stopped live presenter (${finalSnap.runId})`,
      },
      finalSnap.project,
    );
    return { stopped: true, runId: finalSnap.runId, runDirRel: finalSnap.runDirRel };
  }

  /** Internal unlocked start for callers already holding `withLock`. */
  async startUnlocked(opts: StartSessionOptions): Promise<PresenterStateSnapshot> {
    await this.stopUnlocked("system");
    const created = new PresenterSession(opts);
    this.session = created;
    const snap = created.snapshot();
    this.publishState(snap, `started live presenter (${snap.runId})`);
    return snap;
  }

  start(opts: StartSessionOptions): Promise<PresenterStateSnapshot> {
    return this.withLock(() => this.startUnlocked(opts));
  }

  navigate(
    action: PresenterNavAction,
    opts?: Parameters<PresenterSession["navigate"]>[1],
  ): PresenterStateSnapshot {
    if (!this.session) throw new Error("no active presenter session — start one first");
    const snap = this.session.navigate(action, opts);
    this.publishState(
      snap,
      `presenter ${action} -> scene ${snap.sceneIdx + 1}/${snap.deck.scenes.length} (${snap.currentCue.id})`,
    );
    return snap;
  }

  stop(
    source: PresenterTimelineEvent["source"] = "ui",
    opts?: { forceClearOnFlushError?: boolean },
  ): Promise<{ stopped: boolean; runId?: string; runDirRel?: string }> {
    return this.withLock(() => this.stopUnlocked(source, opts));
  }

  publishCurrent(message?: string): void {
    if (!this.session) return;
    const snap = this.session.snapshot();
    this.publishState(snap, message ?? `presenter updated (${snap.currentCue.id})`);
  }

  private publishState(snap: PresenterStateSnapshot, message: string): void {
    this.bus.publish(
      "presenter.state",
      {
        active: true,
        runId: snap.runId,
        sceneIdx: snap.sceneIdx,
        cueIdx: snap.cueIdx,
        globalCueIdx: snap.globalCueIdx,
        mode: snap.mode,
        overlays: snap.overlays,
        paused: snap.paused,
        hotkeysActive: snap.hotkeysActive,
        browserActive: snap.browserActive,
        message,
      },
      snap.project,
    );
  }
}
