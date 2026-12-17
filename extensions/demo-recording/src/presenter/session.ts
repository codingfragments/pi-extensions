/**
 * Server-owned Live Presenter Session & Timeline Logger (Item 36 PR 2, R4-7).
 *
 * Single source of truth for live presenting: UI clicks, local keyboard shortcuts,
 * authenticated `/api/presenter-nav` webhooks (Raycast / Shortcuts / Stream Deck),
 * macOS Carbon global hotkeys, and PR 3's Playwright Follow/Drive engine all drive
 * the exact same session and broadcast updates via `presenter.state` on the bus.
 *
 * Persists exact relative & wall-clock timestamps into canonical
 * `<project>/presenter/runs/run-NNNN/`:
 *   - `timeline.json`     (structured cue/scene/mark/cut events for post-sync)
 *   - `chapters.vtt`      (WebVTT chapter & cut-marker track)
 *   - `session-notes.md`  (human-readable cut & pacing notes)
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
  tMs: number;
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
  /** Authoritative server-computed elapsed ms at `snapshotAt`. */
  elapsedMs: number;
  /** Elapsed ms inside the current scene at `snapshotAt`. */
  sceneElapsedMs: number;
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

export function renderChaptersVtt(events: PresenterTimelineEvent[], totalMs: number): string {
  const markers = events.filter((e) => e.type === "scene" || e.type === "cut_marker");
  const lines = ["WEBVTT", ""];
  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i];
    if (!cur) continue;
    const next = markers[i + 1];
    const start = cur.tMs;
    const end = Math.max(start + 500, next ? next.tMs : Math.max(totalMs, start + 1000));
    const label =
      cur.type === "cut_marker"
        ? `[CUT] ${cur.note || "Retake marker"} (${cur.sceneId ?? ""})`
        : `${cur.sceneTitle || cur.sceneId || "Scene"}`;
    lines.push(`${i + 1}`);
    lines.push(`${fmtVttTime(start)} --> ${fmtVttTime(end)}`);
    lines.push(label.replace(/\r?\n/g, " ").trim());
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

  private globalCueIdx = 0;
  private mode: PresenterMode;
  private overlays: boolean;
  private autoProceed: boolean;
  private paused = false;
  private accumulatedMs = 0;
  private resumedAt: number;
  private sceneEnteredElapsedMs = 0;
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
    this.resumedAt = Date.now();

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

  elapsedMs(now = Date.now()): number {
    return this.paused
      ? this.accumulatedMs
      : this.accumulatedMs + Math.max(0, now - this.resumedAt);
  }

  private pushEvent(
    type: PresenterTimelineEvent["type"],
    source: PresenterTimelineEvent["source"],
    extra: Partial<PresenterTimelineEvent> = {},
  ): void {
    const now = Date.now();
    this.events.push({
      tMs: this.elapsedMs(now),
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
    this.browserStatus = status;
  }

  recordTargetBox(
    box: { x: number; y: number; w: number; h: number },
    source: PresenterTimelineEvent["source"] = "driver",
  ): void {
    if (this.stopped) return;
    const { scene, cue } = this.currentEntry();
    this.pushEvent("cue", source, {
      sceneId: scene.id,
      sceneTitle: scene.title,
      cueId: cue.id,
      mark: cue.mark,
      targetBox: box,
    });
    this.flushTimeline();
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
    const now = Date.now();
    if (this.undoWindow && now >= this.undoWindow.expiresAt) {
      this.undoWindow = null;
    }

    const moveTo = (nextIdx: number, recordUndo?: string) => {
      const clamped = Math.max(0, Math.min(this.flatCues.length - 1, nextIdx));
      if (clamped === this.globalCueIdx) return;
      const prevIdx = this.globalCueIdx;
      const prevSceneId = this.currentEntry().scene.id;
      this.globalCueIdx = clamped;
      const { scene, cue } = this.currentEntry();
      if (recordUndo) {
        this.undoWindow = {
          prevGlobalCueIdx: prevIdx,
          reason: recordUndo,
          expiresAt: Date.now() + UNDO_WINDOW_MS,
        };
      } else {
        this.undoWindow = null;
      }
      if (scene.id !== prevSceneId) {
        this.sceneEnteredElapsedMs = this.elapsedMs();
        this.pushEvent("scene", source, {
          sceneId: scene.id,
          sceneTitle: scene.title,
          cueId: cue.id,
          mark: cue.mark,
        });
      } else {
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
        moveTo(this.globalCueIdx + 1, opts.undoReason);
        break;
      case "prev":
        moveTo(this.globalCueIdx - 1);
        break;
      case "next_scene": {
        const curSceneIdx = this.currentEntry().scene.index;
        const target = this.flatCues.findIndex((e) => e.scene.index === curSceneIdx + 1);
        if (target >= 0) moveTo(target, opts.undoReason);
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
        if (typeof opts.sceneIndex !== "number" || !Number.isInteger(opts.sceneIndex)) {
          throw new Error('"sceneIndex" must be an integer');
        }
        const target = this.flatCues.findIndex((e) => e.scene.index === opts.sceneIndex);
        if (target < 0) throw new Error(`sceneIndex ${opts.sceneIndex} out of range`);
        moveTo(target, opts.undoReason);
        break;
      }
      case "goto_cue": {
        if (typeof opts.globalCueIndex !== "number" || !Number.isInteger(opts.globalCueIndex)) {
          throw new Error('"globalCueIndex" must be an integer');
        }
        if (opts.globalCueIndex < 0 || opts.globalCueIndex >= this.flatCues.length) {
          throw new Error(`globalCueIndex ${opts.globalCueIndex} out of range`);
        }
        moveTo(opts.globalCueIndex, opts.undoReason);
        break;
      }
      case "toggle_pause": {
        if (this.paused) {
          this.paused = false;
          this.resumedAt = now;
          this.pushEvent("resume", source);
        } else {
          this.accumulatedMs = this.elapsedMs(now);
          this.paused = true;
          this.pushEvent("pause", source);
        }
        break;
      }
      case "reset_timer": {
        this.accumulatedMs = 0;
        this.resumedAt = now;
        this.sceneEnteredElapsedMs = 0;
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
        if (this.undoWindow && now < this.undoWindow.expiresAt) {
          const prev = this.undoWindow.prevGlobalCueIdx;
          this.undoWindow = null;
          this.globalCueIdx = Math.max(0, Math.min(this.flatCues.length - 1, prev));
          const { scene, cue } = this.currentEntry();
          this.pushEvent("undo", source, {
            sceneId: scene.id,
            sceneTitle: scene.title,
            cueId: cue.id,
          });
        } else if (this.globalCueIdx > 0) {
          this.globalCueIdx -= 1;
          const { scene, cue } = this.currentEntry();
          this.pushEvent("undo", source, {
            sceneId: scene.id,
            sceneTitle: scene.title,
            cueId: cue.id,
          });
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

  stop(source: PresenterTimelineEvent["source"] = "ui"): PresenterStateSnapshot {
    if (!this.stopped) {
      this.accumulatedMs = this.elapsedMs();
      this.paused = true;
      this.stopped = true;
      this.pushEvent("stop", source);
      this.flushTimeline();
    }
    return this.snapshot();
  }

  getEvents(): readonly PresenterTimelineEvent[] {
    return this.events;
  }

  flushTimeline(): void {
    const totalMs = this.elapsedMs();
    atomicWriteFile(
      path.join(this.runDir, "timeline.json"),
      `${JSON.stringify(
        {
          schema: 1,
          runId: this.runId,
          project: this.deck.project,
          storyboardVersion: this.deck.storyboardVersion,
          voVersion: this.deck.voVersion,
          totalElapsedMs: totalMs,
          events: this.events,
        },
        null,
        2,
      )}\n`,
    );
    atomicWriteFile(
      path.join(this.runDir, "chapters.vtt"),
      renderChaptersVtt(this.events, totalMs),
    );
    atomicWriteFile(
      path.join(this.runDir, "session-notes.md"),
      renderSessionNotesMd(this.deck, this.runId, this.events),
    );
  }

  snapshot(): PresenterStateSnapshot {
    const now = Date.now();
    if (this.undoWindow && now >= this.undoWindow.expiresAt) {
      this.undoWindow = null;
    }
    const { scene, cue } = this.currentEntry();
    const nextEntry = this.flatCues[this.globalCueIdx + 1] ?? null;
    const elapsed = this.elapsedMs(now);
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
      elapsedMs: elapsed,
      sceneElapsedMs: Math.max(0, elapsed - this.sceneEnteredElapsedMs),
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

/** Runtime-scoped coordinator managing the active PresenterSession & publishing SSE state updates. */
export class PresenterManager {
  private session: PresenterSession | undefined;
  private readonly bus: EventBus;
  private stopExternalHooks: (() => Promise<void>) | undefined;

  constructor(bus: EventBus) {
    this.bus = bus;
  }

  registerCleanup(fn: () => Promise<void>): void {
    this.stopExternalHooks = fn;
  }

  active(): PresenterSession | undefined {
    return this.session;
  }

  async start(opts: StartSessionOptions): Promise<PresenterStateSnapshot> {
    await this.stop("system");
    this.session = new PresenterSession(opts);
    const snap = this.session.snapshot();
    this.publishState(snap, `started live presenter (${snap.runId})`);
    return snap;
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

  async stop(source: PresenterTimelineEvent["source"] = "ui"): Promise<{
    stopped: boolean;
    runId?: string;
    runDirRel?: string;
  }> {
    if (this.stopExternalHooks) {
      await this.stopExternalHooks().catch(() => {});
    }
    const s = this.session;
    if (!s) return { stopped: false };
    this.session = undefined;
    s.setHotkeysActive(false);
    s.setBrowserStatus(false);
    const finalSnap = s.stop(source);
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
