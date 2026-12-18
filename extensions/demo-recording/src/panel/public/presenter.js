// Live Presenter Companion (Item 36 PR 2, R4-7).
// Responsive dual layout:
//   - Wide Strip (~15% screen height, e.g. 1400×175 outer / ~1400×160 inner):
//     3-column horizontal teleprompter bar beside a full-screen recording scene.
//   - Vertical Sidebar (440×820 or narrow viewports < 800px): stacked cue card,
//     zoomable reference screenshot, collapsible VO script, cut-marker logger & hotkeys drawer.
import { html, useEffect, useRef, useState } from "/vendor/preact-htm.module.js";
import { copyText, media, post, useApi } from "./core.js";
import { errorToast, toast } from "./dialog.js";

const STRIP_MIN_WIDTH = 800;
const STRIP_FEATURES = "popup=yes,width=1400,height=175,resizable=yes";
const SIDEBAR_FEATURES = "popup=yes,width=440,height=820,resizable=yes";

const fmtClock = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const encodeRel = (p) =>
  String(p)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");

function paceTone(elapsedMs, budgetMs) {
  if (!budgetMs || budgetMs <= 0) return "ok";
  const ratio = elapsedMs / budgetMs;
  if (ratio >= 1.1) return "over";
  if (ratio >= 0.85) return "warn";
  return "ok";
}

function detectLayout(pref) {
  const w = window.innerWidth;
  const h = window.innerHeight;
  // Never clip the 3-column strip on narrow viewports (< 800 px)
  if (w < STRIP_MIN_WIDTH) return "sidebar";
  if (pref === "strip" || pref === "sidebar") return pref;
  return h <= 300 ? "strip" : "sidebar";
}

function isEditableEl(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

function isInteractiveButton(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "BUTTON" || tag === "A" || tag === "SUMMARY";
}

function parseQueryInt(v, allowZero = false) {
  if (v === undefined || v === null || v === "") return undefined;
  const re = allowZero ? /^(?:0|[1-9]\d*)$/ : /^[1-9]\d*$/;
  return re.test(String(v).trim()) ? Number(v) : undefined;
}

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

export function Presenter({ events, popout = false, layoutHint, query = {} }) {
  const apiState = useApi("/api/presenter-state", events, /^(presenter|project)\./);
  const data = apiState.data;
  const [layoutPref, setLayoutPref] = useState(
    layoutHint === "strip" || layoutHint === "sidebar" ? layoutHint : "auto",
  );
  const [layout, setLayout] = useState(() =>
    detectLayout(layoutHint === "strip" || layoutHint === "sidebar" ? layoutHint : "auto"),
  );
  const [canStripHere, setCanStripHere] = useState(() => window.innerWidth >= STRIP_MIN_WIDTH);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [recBusy, setRecBusy] = useState(false);
  const [mics, setMics] = useState([]);
  const [micId, setMicId] = useState("default");
  const [vuLevel, setVuLevel] = useState(0);
  const [localRecTakeId, setLocalRecTakeId] = useState(null);
  const [localMicActive, setLocalMicActive] = useState(false);
  const [audioUploadError, setAudioUploadError] = useState(null);
  const [lastManualTake, setLastManualTake] = useState(null);
  const [showScript, setShowScript] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [cutNote, setCutNote] = useState("");
  const dataRef = useRef(data);
  dataRef.current = data;
  const mediaRef = useRef({
    takeId: null,
    serverConfirmed: false,
    recorder: null,
    stream: null,
    audioCtx: null,
    rafId: 0,
    seq: 0,
    startedAtMs: 0,
    mimeType: "",
    failed: false,
    uploadError: null,
    uploadChain: Promise.resolve(),
  });

  useEffect(() => {
    const sync = () => {
      setCanStripHere(window.innerWidth >= STRIP_MIN_WIDTH);
      setLayout(detectLayout(layoutPref));
    };
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [layoutPref]);

  // Smooth 500 ms live timer tick while unpaused or actively recording
  const isRecording = data?.recording?.state === "recording";
  const isStarting = data?.recording?.state === "starting";
  const isFinalizing = data?.recording?.state === "finalizing";
  const recLocked = isRecording || isStarting || isFinalizing || recBusy;
  const ownsLocalRec = Boolean(localRecTakeId && data?.recording?.takeId === localRecTakeId);

  useEffect(() => {
    if (!data?.active || (data.paused && !isRecording)) return undefined;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [data?.active, data?.paused, data?.snapshotAt, isRecording]);

  // Warn before closing/reloading ONLY the Companion window that actively owns a live recording.
  useEffect(() => {
    if (!isRecording || !ownsLocalRec) return undefined;
    const onBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = "A live manual recording is in progress.";
      return e.returnValue;
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isRecording, ownsLocalRec]);

  // Discover available audio input devices (best-effort; labels populate once mic permission is granted).
  const refreshMics = async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const inputs = list
        .filter((d) => d.kind === "audioinput")
        .map((d, idx) => ({ id: d.deviceId, label: d.label || `Microphone ${idx + 1}` }));
      setMics(inputs);
    } catch {
      // ignore if permissions API blocks enumeration
    }
  };

  useEffect(() => {
    void refreshMics();
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return undefined;
    md.addEventListener("devicechange", refreshMics);
    return () => md.removeEventListener("devicechange", refreshMics);
  }, []);

  /** Idempotent local mic + recorder teardown; optionally waits for pending uploads before release. */
  const stopLocalMic = async ({ flushUploads = true } = {}) => {
    const m = mediaRef.current;
    if (m.rafId) {
      cancelAnimationFrame(m.rafId);
      m.rafId = 0;
    }
    setVuLevel(0);
    setLocalMicActive(false);

    const rec = m.recorder;
    const stream = m.stream;
    const audioCtx = m.audioCtx;
    m.recorder = null;
    m.stream = null;
    m.audioCtx = null;

    if (rec && rec.state !== "inactive") {
      if (!flushUploads) {
        m.failed = true;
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
    // Always release hardware mic tracks promptly (never block track release on a stuck upload!).
    if (stream) {
      for (const track of stream.getTracks()) {
        track.onended = null;
        track.stop();
      }
    }
    if (audioCtx) {
      await audioCtx.close().catch(() => {});
    }
    if (flushUploads && !m.failed) {
      await m.uploadChain.catch(() => {});
    }
    const err = m.uploadError;
    m.takeId = null;
    m.serverConfirmed = false;
    setLocalRecTakeId(null);
    return { uploadError: err };
  };

  // Tear down local mic hardware immediately if the server stops, aborts, or replaces the recording!
  useEffect(() => {
    const m = mediaRef.current;
    const owned = m.takeId;
    if (!owned) return;
    const serverState = data?.recording?.state;
    const serverTake = data?.recording?.takeId;
    if (data?.active && serverState === "recording" && serverTake === owned) {
      m.serverConfirmed = true;
      return;
    }
    if (!data?.active || (serverTake && serverTake !== owned)) {
      void stopLocalMic({ flushUploads: false });
      return;
    }
    if (m.serverConfirmed && serverState !== "recording") {
      void stopLocalMic({ flushUploads: false });
    }
  }, [data?.active, data?.recording?.state, data?.recording?.takeId]);

  useEffect(
    () => () => {
      void stopLocalMic({ flushUploads: false });
    },
    [],
  );

  const startManualRecording = async () => {
    if (!data?.active) return;
    if (!data.browserActive) {
      toast("Launch the app window first before starting a recording", { kind: "warn" });
      return;
    }
    setRecBusy(true);
    setLastManualTake(null);
    setAudioUploadError(null);
    let stream = null;
    let audioCtx = null;
    let recorder = null;
    let serverStartedTakeId = null;
    try {
      // Preflight mic & MediaRecorder BEFORE starting server video capture so setup failures
      // never leave an orphaned server take or waste opening frames on a permission prompt.
      if (micId !== "none") {
        if (typeof MediaRecorder === "undefined") {
          toast("Browser MediaRecorder is unavailable — recording video only", { kind: "warn" });
        } else if (navigator.mediaDevices?.getUserMedia) {
          try {
            stream = await navigator.mediaDevices.getUserMedia({
              audio: {
                ...(micId && micId !== "default" ? { deviceId: { exact: micId } } : {}),
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
              },
            });
            void refreshMics();
            const mimeType = pickAudioMime();
            recorder = mimeType
              ? new MediaRecorder(stream, { mimeType })
              : new MediaRecorder(stream);
          } catch (micErr) {
            if (stream) {
              for (const t of stream.getTracks()) t.stop();
              stream = null;
            }
            recorder = null;
            toast(
              `Mic unavailable (${micErr?.message ?? "permission denied"}) — recording video only`,
              { kind: "warn" },
            );
          }
        }
      }

      const startRes = await post("/api/presenter-record-start", { project: data.project });
      const takeId = startRes?.recording?.takeId;
      if (!takeId) throw new Error("server did not return a recording takeId");
      serverStartedTakeId = takeId;

      const m = mediaRef.current;
      m.takeId = takeId;
      m.serverConfirmed = false;
      m.seq = 0;
      m.failed = false;
      m.uploadError = null;
      m.uploadChain = Promise.resolve();
      setLocalRecTakeId(takeId);

      if (stream && recorder) {
        m.stream = stream;
        m.recorder = recorder;
        m.mimeType = recorder.mimeType || pickAudioMime() || "audio/webm";

        // Detect dropped/unplugged mic tracks immediately.
        for (const track of stream.getAudioTracks()) {
          track.onended = () => {
            if (mediaRef.current.takeId !== takeId) return;
            const msg = "Microphone input ended unexpectedly during recording";
            mediaRef.current.failed = true;
            mediaRef.current.uploadError = msg;
            setAudioUploadError(msg);
            setLocalMicActive(false);
            toast(msg, { kind: "error" });
          };
        }

        recorder.onerror = (ev) => {
          if (mediaRef.current.takeId !== takeId) return;
          const msg = `Microphone recorder error: ${ev?.error?.message ?? "unknown error"}`;
          mediaRef.current.failed = true;
          mediaRef.current.uploadError = msg;
          setAudioUploadError(msg);
          setLocalMicActive(false);
          toast(msg, { kind: "error" });
        };

        // Live Web Audio VU meter (~15–30 Hz level readout)
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) {
          audioCtx = new Ctx();
          m.audioCtx = audioCtx;
          const src = audioCtx.createMediaStreamSource(stream);
          const analyser = audioCtx.createAnalyser();
          analyser.fftSize = 256;
          src.connect(analyser);
          const samples = new Uint8Array(analyser.fftSize);
          const tickVu = () => {
            if (!mediaRef.current.audioCtx || mediaRef.current.takeId !== takeId) return;
            analyser.getByteTimeDomainData(samples);
            let sum = 0;
            for (let i = 0; i < samples.length; i++) {
              const v = (samples[i] - 128) / 128;
              sum += v * v;
            }
            const rms = Math.sqrt(sum / samples.length);
            setVuLevel(Math.min(100, Math.round(rms * 280)));
            mediaRef.current.rafId = requestAnimationFrame(tickVu);
          };
          m.rafId = requestAnimationFrame(tickVu);
        }

        recorder.ondataavailable = (ev) => {
          if (!ev.data || ev.data.size === 0) return;
          if (mediaRef.current.failed || mediaRef.current.takeId !== takeId) return;
          const mySeq = m.seq++;
          const blob = ev.data;
          const proj = data.project;
          const startedAt = mySeq === 0 ? m.startedAtMs : undefined;
          const mime = m.mimeType;
          m.uploadChain = m.uploadChain.then(async () => {
            if (mediaRef.current.failed || mediaRef.current.takeId !== takeId) return;
            const b64 = await blobToBase64(blob);
            let lastErr = null;
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                await post("/api/presenter-record-audio-chunk", {
                  project: proj,
                  takeId,
                  seq: mySeq,
                  data: b64,
                  mimeType: mime,
                  ...(startedAt !== undefined ? { startedAtMs: startedAt } : {}),
                });
                return;
              } catch (err) {
                lastErr = err;
                // Only retry once for transient network failures; sequence/state errors fail fast.
                if (
                  attempt === 0 &&
                  !/out-of-order|belongs to|no active/i.test(String(err?.message ?? ""))
                ) {
                  await new Promise((r) => setTimeout(r, 150));
                  continue;
                }
                break;
              }
            }
            const msg = `Microphone upload failed at chunk ${mySeq}: ${lastErr?.message ?? String(lastErr)}`;
            mediaRef.current.failed = true;
            mediaRef.current.uploadError = msg;
            setAudioUploadError(msg);
            toast(msg, { kind: "error" });
          });
        };
        m.startedAtMs = Date.now();
        recorder.start(1000);
        setLocalMicActive(true);
      } else {
        setLocalMicActive(false);
      }

      toast(
        stream && recorder
          ? `Recording ${takeId} with live microphone (DOM overlays hidden from capture)`
          : `Recording ${takeId} (video only)`,
        { kind: "ok" },
      );
      apiState.reload();
    } catch (e) {
      await stopLocalMic({ flushUploads: false });
      if (audioCtx) await audioCtx.close().catch(() => {});
      if (stream) {
        for (const t of stream.getTracks()) t.stop();
      }
      if (serverStartedTakeId) {
        // Roll back server capture cleanly if MediaRecorder startup threw after server start.
        await post("/api/presenter-record-stop", {
          project: data.project,
          takeId: serverStartedTakeId,
        }).catch(() => {});
      }
      errorToast(e, "start manual recording");
      apiState.reload();
    } finally {
      setRecBusy(false);
    }
  };

  const stopManualRecording = async () => {
    if (!data?.active) return;
    const serverTakeId = data.recording?.takeId;
    if (serverTakeId && localRecTakeId && serverTakeId !== localRecTakeId) {
      toast("Active recording belongs to a different take — refreshing state", { kind: "warn" });
      apiState.reload();
      return;
    }
    if (serverTakeId && !localRecTakeId) {
      toast(
        "This recording's microphone is owned by another Companion window — stop it from that window so mic audio flushes cleanly",
        { kind: "warn" },
      );
      return;
    }
    setRecBusy(true);
    try {
      const { uploadError } = await stopLocalMic({ flushUploads: true });
      const res = await post("/api/presenter-record-stop", {
        project: data.project,
        ...(serverTakeId ? { takeId: serverTakeId } : {}),
      });
      const fin = res?.result;
      if (fin) {
        setLastManualTake({ ...fin, uploadError: uploadError ?? null });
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
    } catch (e) {
      errorToast(e, "stop manual recording");
    } finally {
      apiState.reload();
      setRecBusy(false);
    }
  };

  // Independent Undo expiry timer — fires even while pacing timer is paused!
  useEffect(() => {
    const exp = data?.undoWindow?.expiresAt;
    if (!exp) return undefined;
    const left = Math.max(0, exp - Date.now());
    const id = setTimeout(() => setNow(Date.now()), left + 25);
    return () => clearTimeout(id);
  }, [data?.undoWindow?.expiresAt]);

  const notifyDriveResult = (dr, showOk = false) => {
    if (!dr) return;
    if (dr.status === "blocked") {
      toast(`Safety paused drive: ${dr.blockedReason}`, { kind: "warn" });
    } else if (dr.status === "error") {
      toast(`Drive step error: ${dr.error}`, { kind: "error" });
    } else if (showOk) {
      toast(`Ran ${dr.stepsExecuted ?? 0} step(s) — ready for you to speak`, { kind: "ok" });
    }
  };

  /** Send a navigation command; returns true ONLY when the server accepted it. */
  const sendNav = async (action, extra = {}) => {
    const cur = dataRef.current;
    if (!cur?.active) return false;
    try {
      const res = await post("/api/presenter-nav", {
        project: cur.project,
        action,
        source: "ui",
        ...extra,
      });
      notifyDriveResult(res?.driveResult, false);
      apiState.reload();
      return true;
    } catch (e) {
      errorToast(e, `presenter ${action}`);
      return false;
    }
  };

  // Local keyboard shortcuts — respects defaultPrevented, active dialogs, repeats, and focused buttons!
  useEffect(() => {
    const onKey = (ev) => {
      if (!dataRef.current?.active) return;
      if (ev.defaultPrevented || ev.repeat || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (isEditableEl(ev.target)) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (ev.key === " " && isInteractiveButton(ev.target)) return;

      if (ev.key === " " || ev.key === "ArrowRight" || ev.key === "ArrowDown") {
        ev.preventDefault();
        void sendNav("next");
      } else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") {
        ev.preventDefault();
        void sendNav("prev");
      } else if (ev.key === "n") {
        ev.preventDefault();
        void sendNav("next_scene");
      } else if (ev.key === "p") {
        ev.preventDefault();
        void sendNav("prev_scene");
      } else if (ev.key === "m") {
        ev.preventDefault();
        void sendNav("mark_cut").then((ok) => {
          if (ok) toast("Cut marker logged", { kind: "info" });
        });
      } else if (ev.key === "u") {
        ev.preventDefault();
        void sendNav("undo");
      } else if (ev.key === "o") {
        ev.preventDefault();
        void sendNav("toggle_overlays");
      } else if (ev.key === "s") {
        ev.preventDefault();
        setShowScript((v) => !v);
      } else if (ev.key === "r") {
        ev.preventDefault();
        void sendNav("reset_timer");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Propagate exact storyboard / VO / polished-cue selection from launch query (including explicit 0!)
  const startSession = async (mode = "follow") => {
    setBusy(true);
    try {
      const sbV = parseQueryInt(query.sb, false);
      const voV = parseQueryInt(query.vo, true);
      const cueV = parseQueryInt(query.cues, true);
      const proj = query.project || data?.project;
      await post("/api/presenter-start", {
        ...(proj ? { project: proj } : {}),
        ...(sbV !== undefined ? { storyboardVersion: sbV } : {}),
        ...(voV !== undefined ? { voVersion: voV } : {}),
        ...(cueV !== undefined ? { polishedCueVersion: cueV } : {}),
        mode,
        overlays: false,
      });
      apiState.reload();
    } catch (e) {
      errorToast(e, "start live presenter");
    } finally {
      setBusy(false);
    }
  };

  const stopSession = async () => {
    if (!data?.active) return;
    setBusy(true);
    try {
      await post("/api/presenter-stop", { project: data.project });
      toast(`Saved presenter timeline under ${data.runDirRel}`, { kind: "ok" });
      apiState.reload();
    } catch (e) {
      errorToast(e, "stop live presenter");
    } finally {
      setBusy(false);
    }
  };

  const toggleBrowser = async () => {
    if (!data?.active) return;
    setBusy(true);
    try {
      const nextAction = data.browserActive ? "close" : "launch";
      await post("/api/presenter-browser", { project: data.project, action: nextAction });
      toast(
        nextAction === "launch"
          ? "Opened presenter browser window (reusing saved login if present)"
          : "Closed presenter browser window",
        { kind: "ok" },
      );
      apiState.reload();
    } catch (e) {
      errorToast(e, "presenter browser");
    } finally {
      setBusy(false);
    }
  };

  const driveCue = async () => {
    if (!data?.active || !data.browserActive || data.mode !== "drive") return;
    setBusy(true);
    try {
      const res = await post("/api/presenter-drive", { project: data.project });
      notifyDriveResult(res?.driveResult, true);
      apiState.reload();
    } catch (e) {
      errorToast(e, "drive cue");
    } finally {
      setBusy(false);
    }
  };

  const toggleHotkeys = async () => {
    if (!data?.active) return;
    setBusy(true);
    try {
      const next = !data.hotkeysActive;
      await post("/api/presenter-hotkeys", { project: data.project, enabled: next });
      toast(next ? "macOS global hotkeys ON (Ctrl+Opt+←/→/Space/M)" : "Global hotkeys OFF", {
        kind: "ok",
      });
      apiState.reload();
    } catch (e) {
      errorToast(e, "toggle global hotkeys");
    } finally {
      setBusy(false);
    }
  };

  const copyVal = async (text, label = "value") => {
    const ok = await copyText(text);
    if (ok) toast(`Copied ${label}`, { kind: "ok" });
    else toast(`Could not copy ${label}`, { kind: "error" });
  };

  // Clean same-origin pop-out URL (NEVER carries `?token=` — inherits `sessionStorage` from opener!)
  const popOut = (kind) => {
    const qs = new URLSearchParams({ popout: "1", layout: kind });
    if (query.project) qs.set("project", query.project);
    if (query.sb) qs.set("sb", query.sb);
    if (query.vo !== undefined && query.vo !== "") qs.set("vo", query.vo);
    if (query.cues !== undefined && query.cues !== "") qs.set("cues", query.cues);
    const url = `${location.pathname}#/presenter?${qs.toString()}`;
    const feat = kind === "strip" ? STRIP_FEATURES : SIDEBAR_FEATURES;
    window.open(url, `demo-rec-presenter-${kind}`, feat);
  };

  if (apiState.error) {
    return html`<section class="ds-root card"><p class="ds-notice" data-tone="err">${apiState.error}</p></section>`;
  }
  if (!data) {
    return html`<section class="ds-root card"><p class="ds-small ds-muted">Loading presenter…</p></section>`;
  }

  // Idle launcher view when no presenter session is active
  if (!data.active) {
    const selectionSummary = [
      query.sb ? `Storyboard v${query.sb}` : null,
      query.vo === "0" ? "No VO" : query.vo ? `VO v${query.vo}` : null,
      query.cues === "0"
        ? "Deterministic cues"
        : query.cues
          ? `Polished cues v${query.cues}`
          : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return html`<section class="ds-root card ds-stack" data-presenter-idle>
      <div class="ds-row-flex" style="flex-wrap:wrap;gap:var(--space-2)">
        <h2 style="margin:0">Live Presenter Companion</h2>
        ${selectionSummary ? html`<span class="ds-badge" data-tone="info" data-launch-selection>${selectionSummary}</span>` : null}
        <span class="ds-grow"></span>
        ${!popout ? html`<button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="popout-strip" onClick=${() => popOut("strip")}>Pop out Wide Strip (1400×175) ↗</button>` : null}
        ${!popout ? html`<button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="popout-sidebar" onClick=${() => popOut("sidebar")}>Pop out Sidebar ↗</button>` : null}
      </div>
      <p class="ds-small ds-muted">
        Run your storyboard as a live teleprompter beside the app you are recording — works in a slim <strong>15%-height wide strip</strong> or a vertical sidebar, logs exact chronological timestamps (<code>timeline.json</code> & <code>chapters.vtt</code>), and keeps live overlays strictly <strong>OFF</strong> by default.
      </p>
      <div class="ds-row-flex" style="gap:var(--space-2);flex-wrap:wrap">
        <button class="ds-btn ds-btn--primary" type="button" data-act="presenter-start-follow" disabled=${busy || !data.project} onClick=${() => startSession("follow")}>Start live presenter (Follow mode)</button>
        <button class="ds-btn" type="button" data-act="presenter-start-drive" disabled=${busy || !data.project} onClick=${() => startSession("drive")}>Start in Drive / Assist mode</button>
      </div>
    </section>`;
  }

  const delta = data.paused ? 0 : Math.max(0, now - data.snapshotAt);
  const liveTotalMs = data.elapsedMs + delta;
  const liveSceneMs = data.sceneElapsedMs + delta;
  const scene = data.currentScene;
  const cue = data.currentCue;
  const pct =
    data.deck.totalCues > 0
      ? Math.min(100, Math.round(((data.globalCueIdx + 1) / data.deck.totalCues) * 100))
      : 0;
  const scenePace = paceTone(liveSceneMs, scene.estimatedMs);
  const undoVisible = Boolean(data.undoWindow && now < data.undoWindow.expiresAt);
  const primaryCopyAction = cue.actions.find((a) => Boolean(a.copyText));
  const shotSrc = scene.screenAsset
    ? media(scene.screenAsset.root, encodeRel(scene.screenAsset.relPath))
    : null;

  const webhookCurl = `curl -sS -X POST "${data.webhookEndpoint}" \\\n  -H "Authorization: Bearer <PANEL_TOKEN>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"action":"next","source":"webhook"}'`;

  const recElapsedMs =
    isRecording && data.recording?.startedAt
      ? Math.max(0, now - Date.parse(data.recording.startedAt))
      : 0;
  const recTakeNum = lastManualTake?.takeId
    ? Number(String(lastManualTake.takeId).replace(/^take-0*/, ""))
    : null;

  const micControl = html`<select class="ds-input ds-presenter-mic" aria-label="Microphone input" data-presenter-mic disabled=${recLocked} value=${micId} onChange=${(e) => setMicId(e.target.value)}>
    <option value="default">Default microphone</option>
    ${mics.map((m) => html`<option key=${m.id} value=${m.id}>${m.label}</option>`)}
    <option value="none">No mic (video only)</option>
  </select>`;

  const vuBar = isRecording
    ? localMicActive
      ? html`<span class="ds-presenter-vu" title="Live microphone level" data-presenter-vu>
          <span class="ds-small ds-muted">Mic</span>
          <span class="ds-presenter-vu-track">
            <span class="ds-presenter-vu-fill" data-hot=${vuLevel > 85 ? "true" : undefined} style=${`inline-size:${vuLevel}%`}></span>
          </span>
        </span>`
      : ownsLocalRec
        ? html`<span class="ds-badge" data-tone="neutral" data-presenter-video-only>Video only</span>`
        : html`<span class="ds-badge" data-tone="info" data-presenter-remote-rec>Mic in another window</span>`
    : null;

  const recButton = isRecording
    ? html`<button class="ds-btn ds-btn--danger ds-btn--sm" type="button" data-act="record-stop" disabled=${recBusy || !ownsLocalRec} title=${ownsLocalRec ? "Stop recording and finalize take" : "Stop recording from the Companion window capturing the microphone"} onClick=${stopManualRecording}>● Stop & save (${fmtClock(recElapsedMs)})</button>`
    : html`<button class="ds-btn ds-btn--primary ds-btn--sm" type="button" data-act="record-start" disabled=${recLocked || !data.browserActive} title=${data.browserActive ? "Record clean app screen + microphone into a standard take" : "Launch the app window first"} onClick=${startManualRecording}>${isFinalizing ? "Finalizing…" : isStarting ? "Starting…" : "● Record take"}</button>`;

  const uploadErrorBanner = audioUploadError
    ? html`<div class="ds-notice" data-tone="err" data-audio-upload-error><span><strong>Audio warning:</strong> ${audioUploadError}</span></div>`
    : null;

  const savedBanner = lastManualTake
    ? html`<div class="ds-notice" data-tone=${lastManualTake.uploadError || lastManualTake.transcriptionStatus === "failed" ? "warn" : "ok"} data-manual-take-ready=${lastManualTake.takeId}>
        <span><strong>${lastManualTake.takeId}</strong> saved (${fmtClock(lastManualTake.durationMs)} · VO v${lastManualTake.voVersion}${lastManualTake.cutMarkers?.length ? ` · ${lastManualTake.cutMarkers.length} cut marker(s)` : ""}${lastManualTake.uploadError ? " · mic upload interrupted" : lastManualTake.transcriptionStatus === "failed" ? " · Whisper failed" : ""})</span>
        <span class="ds-grow"></span>
        <a class="ds-btn ds-btn--primary ds-btn--sm" href=${recTakeNum ? `#/recording/v${recTakeNum}` : "#/recording"} target=${popout ? "_blank" : undefined}>Review & build edit →</a>
      </div>`
    : null;

  // ---------- WIDE STRIP LAYOUT (~15% screen height, >= 800px wide) ----------
  if (layout === "strip") {
    return html`<div class="ds-root ds-presenter-strip" data-presenter-active data-presenter-layout="strip">
      <div class="ds-presenter-col">
        <div class="ds-row-flex" style="gap:var(--space-2);align-items:baseline;flex-wrap:wrap">
          <span class="ds-badge" data-tone="accent">S${data.sceneIdx + 1}/${data.deck.scenes.length} · C${data.cueIdx + 1}/${scene.cues.length}</span>
          <span class="ds-presenter-timer" data-pace=${scenePace} data-presenter-timer>${fmtClock(liveSceneMs)} / ${fmtClock(scene.estimatedMs)}</span>
          <span class="ds-small ds-muted">(${fmtClock(liveTotalMs)})</span>
          ${recButton}
          ${vuBar}
        </div>
        <strong class="ds-small ds-presenter-ellip">${scene.title}</strong>
        <div class="ds-presenter-progress" aria-label="Deck progress"><span style=${`inline-size:${pct}%`}></span></div>
        <div class="ds-row-flex" style="gap:var(--space-1);flex-wrap:wrap">
          <button class="ds-chip" type="button" data-act="toggle-browser" aria-pressed=${data.browserActive} disabled=${busy || recLocked} onClick=${toggleBrowser}>${data.browserActive ? "App: ON" : "Launch app"}</button>
          <button class="ds-chip" type="button" data-act="toggle-mode" aria-pressed=${data.mode === "drive"} onClick=${() => sendNav("set_mode", { mode: data.mode === "drive" ? "follow" : "drive" })}>${data.mode === "drive" ? "Drive" : "Follow"}</button>
          ${data.mode === "follow" ? html`<button class="ds-chip" type="button" data-act="toggle-auto" aria-pressed=${data.autoProceed} onClick=${() => sendNav("set_auto_proceed", { autoProceed: !data.autoProceed })}>Auto: ${data.autoProceed ? "ON" : "OFF"}</button>` : null}
          <button class="ds-chip" type="button" data-act="toggle-overlays" aria-pressed=${data.overlays} onClick=${() => sendNav("toggle_overlays")}>Overlays: ${data.overlays ? "ON" : "OFF"}</button>
          ${data.hotkeySupport?.available ? html`<button class="ds-chip" type="button" data-act="toggle-hotkeys" aria-pressed=${data.hotkeysActive} disabled=${busy} onClick=${toggleHotkeys}>Keys: ${data.hotkeysActive ? "ON" : "OFF"}</button>` : null}
          ${micControl}
          <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="switch-layout" title="Switch to vertical sidebar layout" onClick=${() => setLayoutPref("sidebar")}>Sidebar</button>
          <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="presenter-stop" disabled=${busy || recLocked} onClick=${stopSession}>End session</button>
        </div>
      </div>

      <div class="ds-presenter-col ds-presenter-col--mid">
        <div class="ds-row-flex" style="gap:var(--space-2)">
          <span class="ds-presenter-kicker">Talk track</span>
          ${cue.mark ? html`<span class="ds-badge" data-tone="info">@${cue.mark}</span>` : null}
          ${data.browserStatus ? html`<span class="ds-badge" data-browser-status data-tone=${data.browserStatus.includes("blocked") ? "warn" : data.browserStatus.includes("error") ? "err" : "neutral"}>${data.browserStatus}</span>` : null}
          ${undoVisible ? html`<button class="ds-btn ds-btn--sm" type="button" data-act="presenter-undo" onClick=${() => sendNav("undo")}>Undo auto-step</button>` : null}
        </div>
        <ul class="ds-presenter-beats" data-presenter-beats>
          ${cue.beats.map((b, i) => html`<li key=${i}>${b}</li>`)}
        </ul>
      </div>

      <div class="ds-presenter-col">
        <div class="ds-row-flex" style="gap:var(--space-2);justify-content:space-between">
          <span class="ds-presenter-kicker">Do now</span>
          <span class="ds-small ds-muted ds-presenter-ellip">${data.nextCue ? `Next: ${data.nextCue.title}` : "Final cue"}</span>
        </div>
        <div class="ds-small" data-presenter-actions>
          ${cue.actions.length ? cue.actions.map((a) => a.label).join(" → ") : "Speak freely — no browser input."}
        </div>
        <div class="ds-row-flex" style="gap:var(--space-1);flex-wrap:wrap;margin-block-start:auto">
          ${primaryCopyAction ? html`<button class="ds-btn ds-btn--sm ds-presenter-copy" type="button" data-act="copy-cue-val" onClick=${() => copyVal(primaryCopyAction.copyText, primaryCopyAction.copyKind)}>Copy: ${primaryCopyAction.copyText.slice(0, 28)}</button>` : null}
          ${data.browserActive && data.mode === "drive" ? html`<button class="ds-btn ds-btn--sm" type="button" data-act="drive-cue" disabled=${busy} title="Run this cue's storyboard steps in the presenter browser" onClick=${driveCue}>▶ Run</button>` : null}
          <span class="ds-grow"></span>
          <button class="ds-btn ds-btn--sm" type="button" data-act="nav-prev" disabled=${data.globalCueIdx <= 0} onClick=${() => sendNav("prev")}>←</button>
          <button class="ds-btn ds-btn--sm" type="button" data-act="nav-pause" onClick=${() => sendNav("toggle_pause")}>${data.paused ? "▶" : "⏸"}</button>
          <button class="ds-btn ds-btn--sm" type="button" data-act="nav-cut" title="Log cut / retake timestamp (M)" onClick=${async () => {
            if (await sendNav("mark_cut")) toast("Cut marker logged", { kind: "info" });
          }}>✂ ${data.cutCount || ""}</button>
          <button class="ds-btn ds-btn--primary ds-btn--sm" type="button" data-act="nav-next" disabled=${data.globalCueIdx >= data.deck.totalCues - 1} onClick=${() => sendNav("next")}>Next →</button>
        </div>
      </div>
    </div>`;
  }

  // ---------- VERTICAL SIDEBAR / TAB LAYOUT ----------
  return html`<section class="ds-root ds-presenter-sidebar" data-presenter-active data-presenter-layout="sidebar">
    <div class="card ds-stack">
      <div class="ds-row-flex" style="flex-wrap:wrap;gap:var(--space-2)">
        <span class="ds-badge" data-tone="accent">Scene ${data.sceneIdx + 1}/${data.deck.scenes.length} · Cue ${data.cueIdx + 1}/${scene.cues.length}</span>
        <span class="ds-presenter-timer" data-pace=${scenePace} data-presenter-timer>${fmtClock(liveSceneMs)} / ${fmtClock(scene.estimatedMs)}</span>
        <span class="ds-small ds-muted">Total ${fmtClock(liveTotalMs)} / ${fmtClock(data.deck.totalEstimatedMs)}</span>
        <span class="ds-grow"></span>
        ${
          canStripHere
            ? html`<button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="switch-layout" onClick=${() => setLayoutPref("strip")}>Wide Strip</button>`
            : html`<button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="popout-strip" onClick=${() => popOut("strip")}>Pop out Strip ↗</button>`
        }
        ${!popout && canStripHere ? html`<button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="popout-strip" onClick=${() => popOut("strip")}>Pop out Strip ↗</button>` : null}
        <button class="ds-btn ds-btn--danger ds-btn--sm" type="button" data-act="presenter-stop" disabled=${busy || recLocked} title=${recLocked ? "Stop the active recording before ending the presenter session" : "End presenter session and save timeline"} onClick=${stopSession}>End session</button>
      </div>

      <div class="ds-presenter-progress" aria-label="Deck progress"><span style=${`inline-size:${pct}%`}></span></div>

      <div class="ds-row-flex" style="flex-wrap:wrap;gap:var(--space-2);align-items:center">
        <select class="ds-input" aria-label="Jump to scene" data-scene-jump value=${String(data.sceneIdx)} onChange=${(e) => sendNav("goto_scene", { sceneIndex: Number(e.target.value) })}>
          ${data.deck.scenes.map((s) => html`<option key=${s.id} value=${String(s.index)}>${s.index + 1}. ${s.title}</option>`)}
        </select>
        <button class="ds-chip" type="button" data-act="toggle-browser" aria-pressed=${data.browserActive} disabled=${busy || recLocked} onClick=${toggleBrowser}>${data.browserActive ? "Close app window" : "Launch app & follow/drive"}</button>
        <button class="ds-chip" type="button" data-act="toggle-mode" aria-pressed=${data.mode === "drive"} onClick=${() => sendNav("set_mode", { mode: data.mode === "drive" ? "follow" : "drive" })}>Mode: ${data.mode === "drive" ? "Drive / Assist" : "Follow"}</button>
        ${data.mode === "follow" ? html`<button class="ds-chip" type="button" data-act="toggle-auto" aria-pressed=${data.autoProceed} onClick=${() => sendNav("set_auto_proceed", { autoProceed: !data.autoProceed })}>Auto-proceed: ${data.autoProceed ? "ON" : "OFF"}</button>` : null}
        <button class="ds-chip" type="button" data-act="toggle-overlays" aria-pressed=${data.overlays} onClick=${() => sendNav("toggle_overlays")}>Live overlays: ${data.overlays ? "ON" : "OFF"}</button>
        <button class="ds-chip" type="button" data-act="toggle-hotkeys" aria-pressed=${data.hotkeysActive} disabled=${busy || !data.hotkeySupport?.available} title=${data.hotkeySupport?.reason ?? "Toggle macOS Carbon global hotkeys"} onClick=${toggleHotkeys}>Global hotkeys: ${data.hotkeysActive ? "ON" : "OFF"}</button>
      </div>

      <div class="ds-row-flex" style="flex-wrap:wrap;gap:var(--space-2);align-items:center">
        ${recButton}
        ${micControl}
        ${vuBar}
        ${isRecording ? html`<span class="ds-badge" data-tone="warn" data-recording-clean>Clean capture (DOM overlays off)</span>` : null}
      </div>

      ${uploadErrorBanner}
      ${savedBanner}
      ${data.browserStatus ? html`<div class="ds-small ds-muted" data-browser-status>Browser: <strong>${data.browserStatus}</strong></div>` : null}
      ${undoVisible ? html`<div class="ds-notice" data-tone="info"><span>Auto-advanced (${data.undoWindow.reason})</span><span class="ds-grow"></span><button class="ds-btn ds-btn--sm" type="button" data-act="presenter-undo" onClick=${() => sendNav("undo")}>Undo</button></div>` : null}
    </div>

    <div class="card ds-stack">
      <div class="ds-row-flex" style="gap:var(--space-2)">
        <h3 style="margin:0">${cue.title}</h3>
        ${cue.mark ? html`<span class="ds-badge" data-tone="info">@${cue.mark}</span>` : null}
      </div>
      <div class="ds-presenter-kicker">Talk track</div>
      <ul class="ds-presenter-beats" data-presenter-beats>
        ${cue.beats.map((b, i) => html`<li key=${i}>${b}</li>`)}
      </ul>

      ${
        scene.voText
          ? html`<div>
              <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="toggle-vo-script" onClick=${() => setShowScript((v) => !v)}>${showScript ? "▾ Hide full VO script" : "▸ Show full VO script"}</button>
              ${showScript ? html`<p class="ds-small" style="margin-block-start:var(--space-2);white-space:pre-wrap">${scene.voText}</p>` : null}
            </div>`
          : null
      }

      <div class="ds-presenter-kicker">Do now</div>
      ${
        cue.actions.length
          ? html`<ol class="ds-stack" data-presenter-actions style="margin:0;padding-inline-start:var(--space-5);gap:var(--space-2)">
              ${cue.actions.map(
                (a, idx) => html`<li key=${idx} class="ds-stack" style="gap:var(--space-1)">
                  <span>${a.label}${a.mark ? html` <span class="ds-badge" data-tone="neutral">@${a.mark}</span>` : null}</span>
                  ${
                    a.copyText
                      ? html`<div class="ds-row-flex" style="gap:var(--space-2)">
                          <code class="ds-small" style="word-break:break-word">${a.copyText}</code>
                          <button class="ds-btn ds-btn--sm" type="button" data-act="copy-cue-val" onClick=${() => copyVal(a.copyText, a.copyKind)}>Copy</button>
                        </div>`
                      : null
                  }
                </li>`,
              )}
            </ol>`
          : html`<p class="ds-small ds-muted">Talk-only cue (no browser input required).</p>`
      }

      ${shotSrc ? html`<img class="ds-presenter-shot" src=${shotSrc} alt=${`${scene.title} reference`} />` : null}

      <div class="ds-row-flex" style="gap:var(--space-2);flex-wrap:wrap">
        <button class="ds-btn" type="button" data-act="nav-prev" disabled=${data.globalCueIdx <= 0} onClick=${() => sendNav("prev")}>← Prev cue</button>
        <button class="ds-btn" type="button" data-act="nav-pause" onClick=${() => sendNav("toggle_pause")}>${data.paused ? "Resume ▶" : "Pause ⏸"}</button>
        <button class="ds-btn ds-btn--ghost" type="button" data-act="nav-reset" onClick=${() => sendNav("reset_timer")}>Reset timer</button>
        ${data.browserActive && data.mode === "drive" ? html`<button class="ds-btn" type="button" data-act="drive-cue" disabled=${busy} onClick=${driveCue}>▶ Run cue steps</button>` : null}
        <span class="ds-grow"></span>
        <button class="ds-btn ds-btn--primary" type="button" data-act="nav-next" disabled=${data.globalCueIdx >= data.deck.totalCues - 1} onClick=${() => sendNav("next")}>Next cue →</button>
      </div>
      <div class="ds-small ds-muted">${data.nextCue ? `Next up: ${data.nextCue.title}` : "You are on the final cue."}</div>
    </div>

    <div class="card ds-stack">
      <div class="ds-row-flex" style="gap:var(--space-2)">
        <input class="ds-input ds-grow" type="text" placeholder="Optional cut / retake note (e.g. flubbed intro)…" value=${cutNote} onInput=${(e) => setCutNote(e.target.value)} />
        <button class="ds-btn" type="button" data-act="nav-cut" onClick=${async () => {
          if (await sendNav("mark_cut", { note: cutNote })) {
            setCutNote("");
            toast("Cut marker logged to timeline", { kind: "info" });
          }
        }}>✂ Log cut (${data.cutCount})</button>
      </div>
      ${
        data.recentCuts?.length
          ? html`<ul class="ds-small ds-muted" style="margin:0;padding-inline-start:var(--space-5)">
              ${data.recentCuts.map((c, i) => html`<li key=${i}><strong>${fmtClock(c.tMs)}</strong> (${c.sceneId}): ${c.note}</li>`)}
            </ul>`
          : null
      }
      <div>
        <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="toggle-hotkey-drawer" onClick=${() => setShowSettings((v) => !v)}>${showSettings ? "▾ Hide hotkeys & webhook recipes" : "▸ Hotkeys & Raycast / Stream Deck webhook"}</button>
        ${
          showSettings
            ? html`<div class="ds-stack ds-small" style="margin-block-start:var(--space-2)">
                <p class="ds-muted" style="margin:0">${data.hotkeySupport?.available ? "Built-in macOS Carbon global hotkeys (zero Accessibility / Input Monitoring permissions):" : (data.hotkeySupport?.reason ?? "Use the authenticated webhook endpoint:")}</p>
                <ul style="margin:0;padding-inline-start:var(--space-5)">
                  ${(data.hotkeySupport?.chords ?? []).map((c) => html`<li key=${c.action}><code>${c.key}</code> — ${c.label}</li>`)}
                </ul>
                <pre class="brief-text" style="margin:0;white-space:pre-wrap">${webhookCurl}</pre>
                <p class="ds-muted" style="margin:0">Timeline files written live to <code>${data.runDirRel}/</code> (<code>timeline.json</code>, <code>chapters.vtt</code>, <code>session-notes.md</code>).</p>
              </div>`
            : null
        }
      </div>
    </div>
  </section>`;
}
