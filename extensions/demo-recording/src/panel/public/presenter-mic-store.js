// Module-level Live Presenter Microphone & Recording Ownership Store (Item 36b).
//
// Lives ABOVE the route-scoped `Presenter` Preact component so navigating between
// Control Room tabs (`#/presenter` -> `#/recording` -> `#/presenter`) keeps an active
// microphone stream, MediaRecorder, VU meter, and chunk upload queue 100% intact,
// while a self-contained background status poll tears down hardware promptly even if
// the server aborts or ends the session while the user is on another tab.
//
// Correctness invariants:
// - Every recording allocates a fresh per-run object with a monotonic `gen` and its
//   own `AbortController` so late failures from take A can NEVER poison take B.
// - Startup is bound to the initiating presenter `runId`; acquired tracks are stored
//   immediately on the run so external session termination/replacement during permission
//   or startup cancels cleanly and aborts any started server take via `abort: true`.
// - Every chunk operation wraps BOTH `blobToBase64` and `post` (with a 15 s timeout)
//   inside `try/catch`; immediately-preceding duplicate retries are idempotent on the
//   server, and terminal upload errors release hardware cleanly.
// - Failed stop POSTs reconcile fresh server status before deciding whether to retain
//   retry ownership or clear a terminally ended take.

import { api, post } from "./core.js";
import { toast } from "./dialog.js";

const CHUNK_TIMEOUT_MS = 15_000;
const STATUS_POLL_MS = 1200;

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("failed to read audio chunk"));
    reader.onload = () => {
      const s = typeof reader.result === "string" ? reader.result : "";
      const comma = s.indexOf(",");
      resolve(comma >= 0 ? s.slice(comma + 1) : s);
    };
    reader.readAsDataURL(blob);
  });
}

function pickAudioMime() {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return undefined;
  }
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m));
}

function withTimeoutSignal(parentSignal, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`upload timed out after ${ms} ms`)), ms);
  const onParent = () => ctrl.abort(parentSignal.reason);
  if (parentSignal.aborted) {
    clearTimeout(timer);
    ctrl.abort(parentSignal.reason);
  } else {
    parentSignal.addEventListener("abort", onParent, { once: true });
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener("abort", onParent);
    },
  };
}

let nextGen = 0;
let currentRun = null;
let lastResult = null;
let beforeUnloadBound = false;
let pollTimer = null;
let pollInFlight = false;
const listeners = new Set();

function emit() {
  const snap = getMicSnapshot();
  for (const fn of listeners) {
    try {
      fn(snap);
    } catch {
      // ignore subscriber errors
    }
  }
}

function onBeforeUnload(e) {
  if (!currentRun || currentRun.stoppedLocally) return undefined;
  e.preventDefault();
  e.returnValue = "A live manual recording is in progress.";
  return e.returnValue;
}

function syncBeforeUnload() {
  const need = Boolean(currentRun && !currentRun.stoppedLocally);
  if (need && !beforeUnloadBound) {
    window.addEventListener("beforeunload", onBeforeUnload);
    beforeUnloadBound = true;
  } else if (!need && beforeUnloadBound) {
    window.removeEventListener("beforeunload", onBeforeUnload);
    beforeUnloadBound = false;
  }
}

function syncStatusPoller() {
  if (currentRun && !pollTimer) {
    pollTimer = setInterval(() => {
      void reconcileWithServerStatus();
    }, STATUS_POLL_MS);
  } else if (!currentRun && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

export function getMicSnapshot() {
  const r = currentRun;
  return {
    takeId: r?.takeId ?? null,
    project: r?.project ?? null,
    presenterRunId: r?.presenterRunId ?? null,
    starting: Boolean(r && r.phase === "starting"),
    stopping: Boolean(r && r.phase === "stopping"),
    micActive: Boolean(r?.micActive),
    vuLevel: r?.vuLevel ?? 0,
    uploadError: r?.uploadError ?? null,
    lastManualTake: lastResult,
  };
}

export function subscribeMicStore(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function clearLastManualTake() {
  lastResult = null;
  emit();
}

/** Release hardware mic tracks, AudioContext, and RAF for a specific run (idempotent). */
async function releaseRunHardware(run, { flushUploads = false } = {}) {
  if (run.rafId) {
    cancelAnimationFrame(run.rafId);
    run.rafId = 0;
  }
  run.vuLevel = 0;
  run.micActive = false;

  const rec = run.recorder;
  const stream = run.stream;
  const audioCtx = run.audioCtx;
  run.recorder = null;
  run.stream = null;
  run.audioCtx = null;

  if (!flushUploads) {
    run.cancelled = true;
    run.abortCtrl.abort(new Error("recording cancelled"));
  }

  if (rec && rec.state !== "inactive") {
    if (!flushUploads) {
      rec.ondataavailable = null;
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2500);
      rec.addEventListener(
        "stop",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      try {
        rec.stop();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  // Always release hardware mic tracks promptly without waiting on stalled network uploads.
  if (stream) {
    for (const track of stream.getTracks()) {
      track.onended = null;
      track.stop();
    }
  }
  if (audioCtx) {
    await audioCtx.close().catch(() => {});
  }
  if (flushUploads && !run.failed && !run.cancelled) {
    await run.uploadChain.catch(() => {});
  }
  run.stoppedLocally = true;
  syncBeforeUnload();
  syncStatusPoller();
  emit();
}

/**
 * Reconcile `currentRun` against an authoritative server snapshot (either from
 * `/api/presenter-state` or the off-route `/api/presenter-record-status` poller).
 */
function applyServerStatus(status) {
  if (!status) return;
  const run = currentRun;
  if (!run || run.phase === "stopping") return;

  const sessionActive = status.sessionActive;
  const sessionRunId = status.sessionRunId;
  const serverProject = status.project;
  const recState = status.recording?.state;
  const serverTake = status.recording?.takeId;

  // Session ended, switched project, or replaced with a different presenter runId -> cancel even during startup!
  const sessionLost =
    sessionActive === false ||
    (serverProject && run.project && serverProject !== run.project) ||
    (run.presenterRunId && sessionRunId && sessionRunId !== run.presenterRunId);
  if (sessionLost) {
    currentRun = null;
    void releaseRunHardware(run, { flushUploads: false });
    return;
  }

  if (run.phase === "starting") {
    // Still awaiting permission/start POST for the SAME live presenter session — do not interrupt.
    return;
  }

  if (recState === "recording" && serverTake === run.takeId) {
    run.serverConfirmed = true;
    return;
  }
  if (serverTake && run.takeId && serverTake !== run.takeId) {
    currentRun = null;
    void releaseRunHardware(run, { flushUploads: false });
    return;
  }
  // Treat `idle` as terminal once the server has confirmed this take OR after any pre-start fetch window (> 2 s).
  const pastStartupWindow =
    run.recordingStartedAt > 0 && Date.now() - run.recordingStartedAt > 2000;
  if ((run.serverConfirmed || pastStartupWindow) && recState !== "recording") {
    currentRun = null;
    void releaseRunHardware(run, { flushUploads: false });
  }
}

async function reconcileWithServerStatus() {
  const originRun = currentRun;
  if (!originRun || pollInFlight) return;
  const originPhase = originRun.phase;
  const originTakeId = originRun.takeId;
  pollInFlight = true;
  try {
    const status = await api("/api/presenter-record-status");
    // Discard stale responses if the run was replaced or changed phase/takeId while this request was in flight!
    if (
      currentRun !== originRun ||
      originRun.phase !== originPhase ||
      originRun.takeId !== originTakeId
    ) {
      return;
    }
    applyServerStatus(status);
  } catch {
    // transient network error; next poll retries
  } finally {
    pollInFlight = false;
  }
}

/** Called by the Presenter view whenever `/api/presenter-state` updates. */
export function syncMicStoreWithServer(serverData) {
  if (!serverData) return;
  applyServerStatus({
    project: serverData.project ?? null,
    sessionActive: Boolean(serverData.active),
    sessionRunId: serverData.active ? (serverData.runId ?? null) : null,
    recording: serverData.recording ?? { state: "idle" },
  });
}

/** Abort any in-flight startup or active run. */
export async function cancelLocalMicRun() {
  const run = currentRun;
  if (!run) return;
  run.cancelled = true;
  currentRun = null;
  await releaseRunHardware(run, { flushUploads: false });
}

export async function startManualRecordingRun({ project, runId, micId, onRefreshMics, onReload }) {
  if (currentRun) {
    throw new Error(`already recording ${currentRun.takeId ?? "a take"}`);
  }
  const gen = ++nextGen;
  const run = {
    gen,
    project,
    presenterRunId: runId ?? null,
    takeId: null,
    phase: "starting",
    recordingStartedAt: 0,
    serverConfirmed: false,
    cancelled: false,
    stoppedLocally: false,
    failed: false,
    uploadError: null,
    micActive: false,
    vuLevel: 0,
    recorder: null,
    stream: null,
    audioCtx: null,
    rafId: 0,
    seq: 0,
    startedAtMs: 0,
    mimeType: "",
    abortCtrl: new AbortController(),
    uploadChain: Promise.resolve(),
  };
  currentRun = run;
  lastResult = null;
  syncBeforeUnload();
  syncStatusPoller();
  emit();

  let recorder = null;
  let serverStartedTakeId = null;

  const isStillCurrent = () => currentRun === run && !run.cancelled;

  try {
    // 1. Preflight mic + MediaRecorder BEFORE server video capture begins.
    if (micId !== "none") {
      if (typeof MediaRecorder === "undefined") {
        toast("Browser MediaRecorder is unavailable — recording video only", { kind: "warn" });
      } else if (navigator.mediaDevices?.getUserMedia) {
        try {
          const acquired = await navigator.mediaDevices.getUserMedia({
            audio: {
              ...(micId && micId !== "default" ? { deviceId: { exact: micId } } : {}),
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
          });
          // Register tracks on `run` IMMEDIATELY so external session cancellation can stop them promptly!
          run.stream = acquired;
          if (!isStillCurrent()) {
            await releaseRunHardware(run, { flushUploads: false });
            return;
          }
          onRefreshMics?.();
          const mimeType = pickAudioMime();
          recorder = mimeType
            ? new MediaRecorder(acquired, { mimeType })
            : new MediaRecorder(acquired);
          run.recorder = recorder;
        } catch (micErr) {
          if (run.stream) {
            for (const t of run.stream.getTracks()) t.stop();
            run.stream = null;
          }
          run.recorder = null;
          recorder = null;
          if (!isStillCurrent()) return;
          toast(
            `Mic unavailable (${micErr?.message ?? "permission denied"}) — recording video only`,
            { kind: "warn" },
          );
        }
      }
    }

    if (!isStillCurrent()) {
      await releaseRunHardware(run, { flushUploads: false });
      return;
    }

    // 2. Start server-side video + event/layout capture bound strictly to `runId`.
    const startRes = await post("/api/presenter-record-start", {
      project,
      ...(runId ? { runId } : {}),
    });
    const takeId = startRes?.recording?.takeId;
    if (!takeId) throw new Error("server did not return a recording takeId");
    serverStartedTakeId = takeId;

    if (!isStillCurrent()) {
      await releaseRunHardware(run, { flushUploads: false });
      await post("/api/presenter-record-stop", {
        project,
        takeId,
        abort: true,
        reason: "startup cancelled",
      }).catch(() => {});
      return;
    }

    run.takeId = takeId;
    run.phase = "recording";
    run.recordingStartedAt = Date.now();

    // 3. Wire MediaRecorder + VU meter if mic was acquired.
    if (run.stream && recorder) {
      run.mimeType = recorder.mimeType || pickAudioMime() || "audio/webm";

      const markRunError = (msg, releaseHardware = true) => {
        if (currentRun !== run || run.cancelled) return;
        run.failed = true;
        run.uploadError = msg;
        run.micActive = false;
        toast(msg, { kind: "error" });
        if (releaseHardware) {
          // Stop local mic hardware cleanly on fatal recorder/upload failure while keeping `run.takeId`
          // owned so the user can still cleanly Stop & save (or see what happened).
          if (run.rafId) {
            cancelAnimationFrame(run.rafId);
            run.rafId = 0;
          }
          run.vuLevel = 0;
          const r = run.recorder;
          const st = run.stream;
          const ac = run.audioCtx;
          run.recorder = null;
          run.stream = null;
          run.audioCtx = null;
          if (r && r.state !== "inactive") {
            r.ondataavailable = null;
            try {
              r.stop();
            } catch {
              // ignore
            }
          }
          if (st) {
            for (const track of st.getTracks()) {
              track.onended = null;
              track.stop();
            }
          }
          if (ac) void ac.close().catch(() => {});
          run.stoppedLocally = true;
          syncBeforeUnload();
        }
        emit();
      };

      for (const track of run.stream.getAudioTracks()) {
        track.onended = () => {
          markRunError("Microphone input ended unexpectedly during recording", true);
        };
      }
      recorder.onerror = (ev) => {
        markRunError(`Microphone recorder error: ${ev?.error?.message ?? "unknown error"}`, true);
      };

      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) {
        const audioCtx = new Ctx();
        run.audioCtx = audioCtx;
        const src = audioCtx.createMediaStreamSource(run.stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
        const samples = new Uint8Array(analyser.fftSize);
        const tickVu = () => {
          if (currentRun !== run || !run.audioCtx || run.cancelled) return;
          analyser.getByteTimeDomainData(samples);
          let sum = 0;
          for (let i = 0; i < samples.length; i++) {
            const v = (samples[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / samples.length);
          run.vuLevel = Math.min(100, Math.round(rms * 280));
          emit();
          run.rafId = requestAnimationFrame(tickVu);
        };
        run.rafId = requestAnimationFrame(tickVu);
      }

      recorder.ondataavailable = (ev) => {
        if (!ev.data || ev.data.size === 0) return;
        if (currentRun !== run || run.failed || run.cancelled) return;
        const mySeq = run.seq++;
        const blob = ev.data;
        const startedAt = mySeq === 0 ? run.startedAtMs : undefined;
        const mime = run.mimeType;
        run.uploadChain = run.uploadChain.then(async () => {
          if (currentRun !== run || run.failed || run.cancelled) return;
          try {
            const b64 = await blobToBase64(blob);
            if (currentRun !== run || run.failed || run.cancelled) return;
            let lastErr = null;
            for (let attempt = 0; attempt < 2; attempt++) {
              if (currentRun !== run || run.failed || run.cancelled) return;
              const { signal, cleanup } = withTimeoutSignal(run.abortCtrl.signal, CHUNK_TIMEOUT_MS);
              try {
                await post(
                  "/api/presenter-record-audio-chunk",
                  {
                    project,
                    takeId,
                    seq: mySeq,
                    data: b64,
                    mimeType: mime,
                    ...(startedAt !== undefined ? { startedAtMs: startedAt } : {}),
                  },
                  { signal },
                );
                cleanup();
                return;
              } catch (err) {
                cleanup();
                lastErr = err;
                if (currentRun !== run || run.cancelled) return;
                // Server already aborted or moved to another take -> immediately release local hardware!
                if (/no active|belongs to/i.test(String(err?.message ?? ""))) {
                  currentRun = null;
                  void releaseRunHardware(run, { flushUploads: false });
                  return;
                }
                if (
                  attempt === 0 &&
                  !/out-of-order|conflicting duplicate/i.test(String(err?.message ?? ""))
                ) {
                  await new Promise((r) => setTimeout(r, 150));
                  continue;
                }
                break;
              }
            }
            markRunError(
              `Microphone upload failed at chunk ${mySeq}: ${lastErr?.message ?? String(lastErr)}`,
              true,
            );
          } catch (encodeErr) {
            markRunError(
              `Microphone encoding failed at chunk ${mySeq}: ${encodeErr?.message ?? String(encodeErr)}`,
              true,
            );
          }
        });
      };

      run.startedAtMs = Date.now();
      recorder.start(1000);
      run.micActive = true;
    }

    emit();
    toast(
      run.stream && recorder
        ? `Recording ${takeId} with live microphone (DOM overlays hidden from capture)`
        : `Recording ${takeId} (video only)`,
      { kind: "ok" },
    );
    onReload?.();
  } catch (err) {
    if (currentRun === run) currentRun = null;
    await releaseRunHardware(run, { flushUploads: false });
    if (serverStartedTakeId) {
      // Abort (NOT finalize!) the server take so startup failures never publish a bogus take or VO!
      await post("/api/presenter-record-stop", {
        project,
        takeId: serverStartedTakeId,
        abort: true,
        reason: err instanceof Error ? err.message : "startup failed",
      }).catch(() => {});
    }
    syncStatusPoller();
    onReload?.();
    throw err;
  }
}

export async function stopManualRecordingRun({ project, serverTakeId, onReload }) {
  const run = currentRun;
  if (!run || !run.takeId) {
    throw new Error(
      "This recording's microphone is owned by another Companion window — stop it from that window, or cancel it below",
    );
  }
  if (serverTakeId && run.takeId !== serverTakeId) {
    throw new Error(
      `Local recording is ${run.takeId}, but server reports ${serverTakeId} — refresh and retry`,
    );
  }
  run.phase = "stopping";
  emit();
  try {
    // Flush local mic hardware once (idempotent if retrying after a failed stop POST).
    if (!run.stoppedLocally) {
      await releaseRunHardware(run, { flushUploads: true });
    }
    const res = await post("/api/presenter-record-stop", {
      project,
      takeId: run.takeId,
    });
    const fin = res?.result;
    const uploadError = run.uploadError;
    // Clear ownership ONLY after the server confirmed terminal finalization!
    if (currentRun === run) currentRun = null;
    syncBeforeUnload();
    syncStatusPoller();
    if (fin) {
      lastResult = { ...fin, uploadError: uploadError ?? null };
      if (uploadError) {
        toast(
          `${fin.takeId} saved with incomplete mic audio (${uploadError}) — review in Recording tab`,
          { kind: "warn" },
        );
      } else if (fin.transcriptionStatus === "failed") {
        toast(
          `Saved ${fin.takeId} with mic audio, but local Whisper transcription failed (${fin.transcriptionError ?? "check uv"})`,
          { kind: "warn" },
        );
      } else {
        toast(
          `Saved ${fin.takeId} (${(fin.durationMs / 1000).toFixed(1)} s, VO v${fin.voVersion}) — open Recording tab to review cuts & build edit`,
          { kind: "ok" },
        );
      }
    }
    emit();
    return fin;
  } catch (err) {
    // Reconcile fresh server status before deciding whether to retain retry ownership or clear!
    if (currentRun === run) {
      let stillActiveSameTake = false;
      try {
        const fresh = await api("/api/presenter-record-status");
        stillActiveSameTake =
          fresh?.recording?.state === "recording" && fresh?.recording?.takeId === run.takeId;
      } catch {
        // If status check itself fails (e.g. server unreachable), keep retry ownership.
        stillActiveSameTake = true;
      }
      if (stillActiveSameTake) {
        run.phase = "recording";
      } else {
        currentRun = null;
      }
      syncBeforeUnload();
      syncStatusPoller();
      emit();
    }
    throw err;
  } finally {
    onReload?.();
  }
}

/** Explicit recovery action for cancelling a remote/orphaned recording via server abort. */
export async function abortRemoteRecordingRun({ project, takeId, onReload }) {
  try {
    if (currentRun && (!takeId || currentRun.takeId === takeId)) {
      const run = currentRun;
      currentRun = null;
      await releaseRunHardware(run, { flushUploads: false });
    }
    await post("/api/presenter-record-stop", {
      project,
      ...(takeId ? { takeId } : {}),
      abort: true,
      reason: "cancelled by user",
    });
    toast(`Cancelled recording ${takeId ?? ""}`.trim(), { kind: "info" });
  } finally {
    syncStatusPoller();
    onReload?.();
  }
}
