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
  const [showScript, setShowScript] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [cutNote, setCutNote] = useState("");
  const dataRef = useRef(data);
  dataRef.current = data;

  useEffect(() => {
    const sync = () => {
      setCanStripHere(window.innerWidth >= STRIP_MIN_WIDTH);
      setLayout(detectLayout(layoutPref));
    };
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [layoutPref]);

  // Smooth 500 ms live timer tick while unpaused
  useEffect(() => {
    if (!data?.active || data.paused) return undefined;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [data?.active, data?.paused, data?.snapshotAt]);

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

  // ---------- WIDE STRIP LAYOUT (~15% screen height, >= 800px wide) ----------
  if (layout === "strip") {
    return html`<div class="ds-root ds-presenter-strip" data-presenter-active data-presenter-layout="strip">
      <div class="ds-presenter-col">
        <div class="ds-row-flex" style="gap:var(--space-2);align-items:baseline">
          <span class="ds-badge" data-tone="accent">S${data.sceneIdx + 1}/${data.deck.scenes.length} · C${data.cueIdx + 1}/${scene.cues.length}</span>
          <span class="ds-presenter-timer" data-pace=${scenePace} data-presenter-timer>${fmtClock(liveSceneMs)} / ${fmtClock(scene.estimatedMs)}</span>
          <span class="ds-small ds-muted">(${fmtClock(liveTotalMs)})</span>
        </div>
        <strong class="ds-small ds-presenter-ellip">${scene.title}</strong>
        <div class="ds-presenter-progress" aria-label="Deck progress"><span style=${`inline-size:${pct}%`}></span></div>
        <div class="ds-row-flex" style="gap:var(--space-1);flex-wrap:wrap">
          <button class="ds-chip" type="button" data-act="toggle-browser" aria-pressed=${data.browserActive} disabled=${busy} onClick=${toggleBrowser}>${data.browserActive ? "App: ON" : "Launch app"}</button>
          <button class="ds-chip" type="button" data-act="toggle-mode" aria-pressed=${data.mode === "drive"} onClick=${() => sendNav("set_mode", { mode: data.mode === "drive" ? "follow" : "drive" })}>${data.mode === "drive" ? "Drive" : "Follow"}</button>
          ${data.mode === "follow" ? html`<button class="ds-chip" type="button" data-act="toggle-auto" aria-pressed=${data.autoProceed} onClick=${() => sendNav("set_auto_proceed", { autoProceed: !data.autoProceed })}>Auto: ${data.autoProceed ? "ON" : "OFF"}</button>` : null}
          <button class="ds-chip" type="button" data-act="toggle-overlays" aria-pressed=${data.overlays} onClick=${() => sendNav("toggle_overlays")}>Overlays: ${data.overlays ? "ON" : "OFF"}</button>
          ${data.hotkeySupport?.available ? html`<button class="ds-chip" type="button" data-act="toggle-hotkeys" aria-pressed=${data.hotkeysActive} disabled=${busy} onClick=${toggleHotkeys}>Keys: ${data.hotkeysActive ? "ON" : "OFF"}</button>` : null}
          <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="switch-layout" title="Switch to vertical sidebar layout" onClick=${() => setLayoutPref("sidebar")}>Sidebar</button>
          <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="presenter-stop" disabled=${busy} onClick=${stopSession}>Stop</button>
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
        <button class="ds-btn ds-btn--danger ds-btn--sm" type="button" data-act="presenter-stop" disabled=${busy} onClick=${stopSession}>Stop & save</button>
      </div>

      <div class="ds-presenter-progress" aria-label="Deck progress"><span style=${`inline-size:${pct}%`}></span></div>

      <div class="ds-row-flex" style="flex-wrap:wrap;gap:var(--space-2);align-items:center">
        <select class="ds-input" aria-label="Jump to scene" data-scene-jump value=${String(data.sceneIdx)} onChange=${(e) => sendNav("goto_scene", { sceneIndex: Number(e.target.value) })}>
          ${data.deck.scenes.map((s) => html`<option key=${s.id} value=${String(s.index)}>${s.index + 1}. ${s.title}</option>`)}
        </select>
        <button class="ds-chip" type="button" data-act="toggle-browser" aria-pressed=${data.browserActive} disabled=${busy} onClick=${toggleBrowser}>${data.browserActive ? "Close app window" : "Launch app & follow/drive"}</button>
        <button class="ds-chip" type="button" data-act="toggle-mode" aria-pressed=${data.mode === "drive"} onClick=${() => sendNav("set_mode", { mode: data.mode === "drive" ? "follow" : "drive" })}>Mode: ${data.mode === "drive" ? "Drive / Assist" : "Follow"}</button>
        ${data.mode === "follow" ? html`<button class="ds-chip" type="button" data-act="toggle-auto" aria-pressed=${data.autoProceed} onClick=${() => sendNav("set_auto_proceed", { autoProceed: !data.autoProceed })}>Auto-proceed: ${data.autoProceed ? "ON" : "OFF"}</button>` : null}
        <button class="ds-chip" type="button" data-act="toggle-overlays" aria-pressed=${data.overlays} onClick=${() => sendNav("toggle_overlays")}>Live overlays: ${data.overlays ? "ON" : "OFF"}</button>
        <button class="ds-chip" type="button" data-act="toggle-hotkeys" aria-pressed=${data.hotkeysActive} disabled=${busy || !data.hotkeySupport?.available} title=${data.hotkeySupport?.reason ?? "Toggle macOS Carbon global hotkeys"} onClick=${toggleHotkeys}>Global hotkeys: ${data.hotkeysActive ? "ON" : "OFF"}</button>
      </div>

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
