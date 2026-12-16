import { html, useCallback, useEffect, useRef, useState } from "/vendor/preact-htm.module.js";
import { Modal, SegmentBar, api, copyText, media, mmss, post, summarize } from "./core.js";
import { confirmAsk, errorToast, toast } from "./dialog.js";
// demo-recording panel — the building blocks of the Activity drawer (UX2, D101): progress rows
// for what runs, a frame preview, safety, and the log with its popups. The strip and the
// drawer that arrange them are in frame.js.
import { LANE_WORDS, areaSegment, laneSnapshots } from "./discovery-core.js";
import { collapseProgress, latestInteractiveEvent } from "./logview.js";
import { STOPPABLE } from "./stop-core.js";

const last = (events, types) => events.filter((e) => types.includes(e.type)).at(-1);

function discoveryRow(events) {
  const ev = last(events, ["discovery.opened", "discovery.progress", "discovery.closed"]);
  if (!ev) return null;
  const takeStarted = last(events, ["take.started"]);
  const over = ev.type === "discovery.closed" || (takeStarted && takeStarted.seq > ev.seq);
  // a quiet session says it is alive (the heartbeat): the newest word wins over an older progress line
  const beat = last(events, ["discovery.heartbeat"]);
  const said = !over && beat && beat.seq > ev.seq ? beat.data.message : null;
  if (ev.type !== "discovery.progress")
    return {
      key: "discovery",
      title: "Discovery",
      state: over ? "done" : "running",
      fraction: over ? 1 : 0,
      detail: over ? "closed" : (said ?? "starting…"),
      at: ev.seq,
    };
  const p = ev.data.progress;
  const exploreShare = 0.88;
  const segments =
    p.mode === "plan"
      ? [
          ...p.areas.map((a) => areaSegment(a, exploreShare / p.areas.length)),
          {
            key: "_write",
            label: "storyboard",
            weight: 1 - exploreShare,
            done: p.fraction >= 1 ? 1 : 0,
            state: p.fraction >= 1 ? "done" : "todo",
          },
        ]
      : [
          {
            key: "_budget",
            label: "budget used (upper bound)",
            weight: 1,
            done: p.budgetFraction,
            state: "current",
          },
        ];
  return {
    key: "discovery",
    title: "Discovery",
    state: over ? "done" : "running",
    fraction: p.fraction,
    segments,
    detail: said ?? ev.data.message,
    at: ev.seq,
  };
}

function recordingRow(events) {
  const ev = last(events, ["take.started", "take.progress", "take.finished"]);
  if (!ev) return null;
  if (ev.type === "take.started")
    return {
      key: "take",
      title: "Recording",
      state: "running",
      fraction: 0,
      detail: "starting…",
      at: ev.seq,
    };
  if (ev.type === "take.finished")
    return {
      key: "take",
      title: "Recording",
      state: ev.data.status === "done" ? "done" : "failed",
      fraction: 1,
      detail: ev.data.message,
      at: ev.seq,
    };
  const started = last(events, ["take.started"]);
  const snapEv = events
    .filter(
      (e) =>
        e.type === "take.progress" &&
        e.data?.progress?.scenes &&
        (!started || e.seq >= started.seq),
    )
    .at(-1);
  const p = ev.data.progress?.scenes ? ev.data.progress : snapEv?.data?.progress;
  const noticeOnly = !ev.data.progress?.scenes;
  // Notice-only `take.progress` events (e.g. headed 1-worker fallback) preserve the latest snapshot's segments & fraction if any.
  if (!p?.scenes) {
    return {
      key: "take",
      title: "Recording",
      state: "running",
      fraction: 0,
      detail: ev.data.message ?? "starting…",
      at: ev.seq,
    };
  }
  if (p.phase === "encoding") {
    const ep = p.encode;
    const frac =
      ep && Number.isFinite(ep.fraction) ? Math.min(0.99, Math.max(0, ep.fraction)) : null;
    const pct = frac !== null ? ` · ${Math.round(frac * 100)} %` : "";
    const eta =
      ep?.etaSec !== undefined && ep.etaSec >= 1 ? ` · ~${Math.round(ep.etaSec)}s left` : "";
    return {
      key: "take",
      title: "Encoding take",
      state: "running",
      fraction: frac,
      detail: `encoding raw.mp4${pct}${eta} · ${mmss(p.elapsedMs)} elapsed`,
      at: ev.seq,
    };
  }
  const parallel = p.workers && p.workers.max > 1;
  const segments = p.scenes.map((s, i) => ({
    key: s.id,
    label: `${i + 1}. ${s.title}${s.attempt > 1 ? ` (retry ${s.attempt - 1})` : ""}`,
    weight: s.weight,
    done: s.done,
    // In parallel mode, mark every scene actively making progress as `current`.
    state:
      s.done >= 0.999
        ? "done"
        : i + 1 === p.scene.index || (parallel && s.done > 0)
          ? "current"
          : "todo",
    restarted: s.attempt > 1,
  }));
  const workerNote = parallel ? ` · ${p.workers.active}/${p.workers.max} workers` : "";
  return {
    key: "take",
    title: parallel ? `Recording · ${p.workers.max}w` : "Recording",
    state: "running",
    fraction: p.fraction,
    segments,
    detail:
      noticeOnly && ev.data.message
        ? ev.data.message
        : `scene ${p.scene.index}/${p.scene.total} · step ${p.step.index}/${p.step.total} · ${p.step.label}${workerNote} · ${mmss(p.elapsedMs)} elapsed · ~${mmss(p.etaMs)} left`,
    at: ev.seq,
  };
}

function jobRow(events, key, title, progressType, finishedType) {
  const ev = last(events, [...[progressType].flat(), finishedType]);
  if (!ev) return null;
  if (ev.type === finishedType)
    return {
      key,
      title,
      state: ev.data.status === "done" ? "done" : "failed",
      fraction: 1,
      detail: ev.data.message,
      at: ev.seq,
    };
  const d = ev.data;
  return {
    key,
    title,
    state: "running",
    fraction: d.total ? d.done / d.total : null, // unknown progress is not shown as 0 %
    detail: d.message,
    at: ev.seq,
  };
}

/**
 * The render row, and the quality check that shares its slot. A QA run reports as `render.progress` with the label "QA" and ends with
 * `render.qa` (never `render.finished`): it must not read as a render, and it must not stay "running" once it is done.
 */
function renderRow(events) {
  const ev = last(events, ["render.progress", "render.finished", "render.qa"]);
  if (!ev) return null;
  if (ev.type === "render.qa") {
    const jobBad =
      ev.data?.status === "error" ||
      ev.data?.status === "failed" ||
      ev.data?.status === "cancelled" ||
      ev.data?.qa?.status === "error";
    return {
      key: "render",
      title: "Quality check",
      state: jobBad ? "failed" : "done",
      fraction: 1,
      detail: ev.data.message,
      at: ev.seq,
    };
  }
  if (ev.type === "render.progress" && String(ev.data?.label ?? "").startsWith("QA")) {
    const d = ev.data ?? {};
    const frac =
      d.total > 0 && (d.done ?? 0) > 0 ? Math.min(0.99, Math.max(0, d.done / d.total)) : null;
    return {
      key: "render",
      title: "Quality check",
      state: "running",
      fraction: frac,
      detail: d.message ?? d.label,
      at: ev.seq,
    };
  }
  return jobRow(events, "render", "Render", "render.progress", "render.finished");
}

/** On-demand interactive HTML walkthrough build / rebuild (Item 34), scoped per project & job. */
function interactiveRow(events, projectSlug) {
  const ev = latestInteractiveEvent(events, projectSlug);
  if (!ev) return null;
  if (ev.type === "render.interactive")
    return {
      key: "interactive",
      title: "Interactive HTML",
      state: "done",
      fraction: 1,
      detail: ev.data?.message ?? "done",
      at: ev.seq,
    };
  if (ev.type === "interactive.failed")
    return {
      key: "interactive",
      title: "Interactive HTML",
      state: "failed",
      fraction: 1,
      detail: ev.data?.message ?? "failed",
      at: ev.seq,
    };
  const d = ev.data ?? {};
  const frac = d.total > 0 ? Math.min(0.99, Math.max(0, (d.done ?? 0) / d.total)) : null;
  return {
    key: "interactive",
    title: "Interactive HTML",
    state: "running",
    fraction: frac,
    detail: d.message ?? d.label ?? "building…",
    at: ev.seq,
  };
}

/** The Director's own task (P1a A2): running while it works, then how it ended. */
function directorRow(events) {
  const ev = last(events, ["director.started", "director.step", "director.settled"]);
  if (!ev) return null;
  if (ev.type === "director.settled")
    return {
      key: "director",
      title: "Director",
      state: ev.data.aborted ? "failed" : "done",
      fraction: 1,
      detail: ev.data.message,
      at: ev.seq,
    };
  const started = last(events, ["director.started"]);
  const step =
    ev.type === "director.step" && ev.data.tool
      ? ev.data.role && ev.data.role !== "Director"
        ? `${ev.data.role}: ${ev.data.label}`
        : ev.data.label
      : "thinking";
  return {
    key: "director",
    title: "Director",
    state: "running",
    fraction: null, // a run has no percentage
    detail: `${started?.data.task ?? ""} · ${step}`,
    at: ev.seq,
  };
}

function analysisRow(events) {
  const ev = last(events, ["take.analyzing", "take.analyzed"]);
  if (!ev) return null;
  return {
    key: "analysis",
    title: "Analysis",
    state: ev.type === "take.analyzing" ? "running" : "done",
    fraction: ev.type === "take.analyzing" ? null : 1,
    detail: ev.data?.message ?? "",
    at: ev.seq,
  };
}

function lanesRow(events) {
  const snap = laneSnapshots(events);
  if (!snap || !snap.lanes.length) return null;
  const totalDone = snap.lanes.reduce((acc, l) => {
    if (l.status !== "running") return acc + 1;
    const f = l.maxScreens > 0 ? Math.min(0.9, l.screens / l.maxScreens) : 0.25;
    return acc + f;
  }, 0);
  const fraction = snap.running ? Math.min(0.99, totalDone / snap.lanes.length) : 1;
  const segments = snap.lanes.map((l) => ({
    key: l.lane,
    label: l.area,
    weight: 1 / snap.lanes.length,
    done:
      l.status === "running"
        ? l.maxScreens > 0
          ? Math.min(0.9, l.screens / l.maxScreens)
          : 0.25
        : 1,
    state: l.status === "running" ? "current" : l.status === "failed" ? "todo" : "done",
    restarted: l.status === "failed",
    title: `${l.lane} · ${l.area}: ${l.screens}${l.maxScreens ? `/${l.maxScreens}` : ""} screens, ${l.findings} findings (${l.status})`,
  }));
  const detail = snap.running
    ? `${snap.lanes.filter((l) => l.status !== "running").length}/${snap.lanes.length} lanes done${snap.model ? ` · ${snap.model}` : ""}`
    : (snap.message ?? `${snap.lanes.length} lanes ${snap.status}`);
  return {
    key: "lanes",
    title: "Parallel discovery",
    state: snap.running ? "running" : snap.status === "failed" ? "failed" : "done",
    fraction,
    segments,
    detail,
    at: snap.at,
  };
}

/** Time-bounded onboarding recon pass (Item 35b). */
function onboardingRow(events, projectSlug) {
  const ev = events
    .filter(
      (e) =>
        (e.type === "onboarding.progress" ||
          e.type === "onboarding.finished" ||
          e.type === "onboarding.failed") &&
        (!projectSlug || !e.project || e.project === projectSlug),
    )
    .at(-1);
  if (!ev) return null;
  if (ev.type === "onboarding.failed") {
    return {
      key: "onboarding",
      title: "Onboarding recon",
      state: "failed",
      fraction: 1,
      detail: ev.data?.message ?? "recon failed",
      at: ev.seq,
    };
  }
  if (ev.type === "onboarding.finished") {
    return {
      key: "onboarding",
      title: "Onboarding recon",
      state: ev.data?.access === "ok" || ev.data?.mode === "sources-only" ? "done" : "failed",
      fraction: 1,
      detail: ev.data?.message ?? "recon done",
      at: ev.seq,
    };
  }
  const d = ev.data ?? {};
  const frac =
    d.total > 0 && (d.done ?? 0) > 0 ? Math.min(0.99, Math.max(0, d.done / d.total)) : null;
  return {
    key: "onboarding",
    title: "Onboarding recon",
    state: "running",
    fraction: frac,
    detail: d.message ?? "running recon…",
    at: ev.seq,
  };
}

/** All activity rows; running ones first, then the most recent finished one. */
export function activityRows(events, projectSlug) {
  const rows = [
    directorRow(events),
    onboardingRow(events, projectSlug),
    discoveryRow(events),
    lanesRow(events),
    recordingRow(events),
    analysisRow(events),
    jobRow(events, "tts", "Voice", "tts.progress", "tts.finished"),
    jobRow(events, "edit", "Edit and draft render", "edit.progress", "edit.finished"),
    // design.announced: an automatic start says so before its first step (P1a, run-and-tell)
    jobRow(
      events,
      "design",
      "Annotation designer",
      ["design.announced", "design.progress"],
      "design.finished",
    ),
    renderRow(events),
    interactiveRow(events, projectSlug),
  ].filter(Boolean);
  const running = rows.filter((r) => r.state === "running").sort((a, b) => a.at - b.at);
  const finished = rows.filter((r) => r.state !== "running").sort((a, b) => b.at - a.at);
  return running.length ? running : finished.slice(0, 1);
}

function StopButton({ row }) {
  const s = STOPPABLE[row.key];
  const [busy, setBusy] = useState(false);
  if (!s || row.state !== "running") return null;
  const go = async () => {
    if (
      s.ask &&
      !(await confirmAsk({
        title: `${s.label} ${row.title.toLowerCase()}?`,
        text: s.ask,
        confirmLabel: s.label,
        danger: true,
      }))
    )
      return;
    setBusy(true);
    try {
      const r = await post(s.route, s.body);
      toast(r.message ?? `${row.title}: stopped`, { kind: "ok" });
    } catch (e) {
      errorToast(e, row.title);
    } finally {
      setBusy(false);
    }
  };
  return html`<button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="stop" data-stop=${row.key} disabled=${busy} aria-label=${`${s.label} ${row.title}`} onClick=${go}>${s.label}</button>`;
}

export function ProgressRows({ rows }) {
  if (!rows.length) return html`<p class="muted small-text">nothing running</p>`;
  return html`${rows.map(
    (r) => html`<div class=${`prow ${r.state}`} key=${r.key} data-row=${r.key}>
      <div class="prow-head"><strong>${r.title}</strong>
        ${r.state === "running" ? (r.fraction !== null ? html`<span class="ds-badge" data-tone="info">${Math.round(r.fraction * 100)}%</span>` : html`<span class="ds-badge" data-tone="info">…</span>`) : html`<span class="ds-badge" data-tone=${r.state === "failed" ? "err" : "neutral"}>${r.state}</span>`}<span class="grow"></span><${StopButton} row=${r} /></div>
      ${r.segments ? html`<${SegmentBar} segments=${r.segments} />` : r.fraction !== null ? html`<div class="minibar"><div style=${`width:${Math.round(r.fraction * 100)}%`}></div></div>` : null}
      ${r.detail ? html`<p class="small-text muted">${r.detail}</p>` : null}
    </div>`,
  )}`;
}

/**
 * The live picture of what is being discovered or recorded. In the drawer it is small; a click opens it in a window (D4, F3)
 * that goes on updating: the window renders the same source (the newest discovery screen, or the polled live frame of a take
 * being recorded), it is not a snapshot of the moment you clicked.
 */
export function FramePreview({ events, recording, big = false }) {
  const [frame, setFrame] = useState(null);
  const [open, setOpen] = useState(false);
  const [openLane, setOpenLane] = useState(null);
  const opener = useRef(null);
  const close = useCallback(() => {
    setOpen(false);
    // the focus goes back to the small preview that opened it
    requestAnimationFrame(() => opener.current?.focus());
  }, []);
  const closeLane = useCallback(() => setOpenLane(null), []);
  useEffect(() => {
    if (!recording) {
      setFrame(null);
      return;
    }
    let stop = false;
    const tick = () =>
      api("/api/live-frame").then(
        (d) => !stop && setFrame(d.frame),
        () => {},
      );
    tick();
    const id = setInterval(tick, 1000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [recording]);
  const look = last(events, ["discovery.look"]);
  const laneSnap = !recording ? laneSnapshots(events) : null;
  const laneFrames = laneSnap?.lanes?.filter((l) => l.latestMedia) ?? [];
  // Show lane grid while lanes are running, OR after finish until a newer post-fanout serial `discovery.look` arrives.
  const showLaneGrid =
    !big &&
    Boolean(laneSnap) &&
    (laneSnap.running || (laneFrames.length > 0 && laneSnap.at >= (look?.seq ?? 0)));
  // Scope preview modal selection to session + fanout so a new session/fanout never auto-reopens an old modal.
  const laneScopeKey = laneSnap ? `${laneSnap.session ?? ""}:${laneSnap.fanoutSeq}` : "";
  useEffect(() => {
    if (openLane && openLane.scope !== laneScopeKey) setOpenLane(null);
  }, [laneScopeKey, openLane]);
  if (showLaneGrid) {
    const activeLane =
      openLane && openLane.scope === laneScopeKey
        ? laneSnap.lanes.find((l) => l.lane === openLane.lane)
        : null;
    return html`<div class="ds-lane-preview-grid" data-lane-previews>
      ${laneSnap.lanes.map((l) => {
        const [tone, icon, word] = LANE_WORDS[l.status] ?? LANE_WORDS.running;
        return html`<figure class="ds-lane-figure ds-lane-mini" key=${l.lane} data-lane-preview=${l.lane}>
          ${
            l.latestMedia
              ? html`<button
                  class="ds-preview-open"
                  type="button"
                  data-act="enlarge-lane-preview"
                  data-lane-opener=${l.lane}
                  aria-label=${`Enlarge ${l.lane} (${l.area}) live preview`}
                  title="Enlarge: keeps updating while the lane explores"
                  onClick=${() => setOpenLane({ scope: laneScopeKey, lane: l.lane })}
                ><img src=${media("app", l.latestMedia)} alt=${`${l.area} live screen`} /><span class="ds-preview-hint" aria-hidden="true">⤢</span></button>`
              : html`<div class="ds-lane-placeholder ds-xs ds-muted">${l.note || "opening…"}</div>`
          }
          <figcaption class="ds-lane-mini-cap">
            <span><strong>${l.area}</strong> <span class="ds-mono ds-xs">${l.screens}${l.maxScreens ? `/${l.maxScreens}` : ""}</span></span>
            <span class="ds-badge" data-tone=${tone}><span class="ds-badge-ico" aria-hidden="true">${icon}</span>${word}</span>
          </figcaption>
        </figure>`;
      })}
      ${
        activeLane?.latestMedia
          ? html`<${Modal} title=${`Live preview · ${activeLane.lane} (${activeLane.area})`} size="large" onClose=${closeLane}>
              <figure class="ds-lane-figure ds-lane-figure--big" data-live-big>
                <img src=${media("app", activeLane.latestMedia)} alt=${`${activeLane.area} live screen`} />
                <figcaption class="ds-mono ds-xs ds-muted">${activeLane.latestScreen ?? activeLane.lane} · ${activeLane.note}</figcaption>
              </figure>
            <//>`
          : null
      }
    </div>`;
  }
  const shot = frame
    ? {
        src: media("project", frame.media),
        alt: "live frame",
        caption: `${frame.take} · live`,
        mono: false,
      }
    : look
      ? {
          src: media("app", look.data.media),
          alt: "current screen",
          caption: `${look.data.screen} · ${look.data.title}`,
          mono: true,
        }
      : null;
  if (!shot)
    return html`<p class="muted small-text">no frame yet — screens appear during discovery and recording</p>`;
  const img = html`<img src=${shot.src} alt=${shot.alt} />`;
  const caption = html`<figcaption class=${shot.mono ? "mono" : undefined}>${shot.caption}</figcaption>`;
  if (big) return html`<figure class="frame frame--big" data-live-big>${img}${caption}</figure>`;
  return html`<figure class="frame">
    <button class="ds-preview-open" type="button" data-act="enlarge-preview" ref=${opener} aria-label="Enlarge the live preview" title="Enlarge: the bigger picture keeps updating" onClick=${() => setOpen(true)}>${img}<span class="ds-preview-hint" aria-hidden="true">⤢</span></button>
    ${caption}
    ${open ? html`<${Modal} title="Live preview" size="large" onClose=${close}><${FramePreview} events=${events} recording=${recording} big /><//>` : null}
  </figure>`;
}

export function Safety({ events }) {
  const safety = events
    .filter((e) => e.type === "safety.blocked" || e.type === "safety.mutation")
    .slice(-6)
    .reverse();
  const look = last(events, ["discovery.look"]);
  const b = look?.data?.budget;
  if (!safety.length && !b)
    return html`<p class="muted small-text">no state-changing actions so far</p>`;
  return html`
    ${b ? html`<p class="small-text">screens ${b.screens} · actions ${b.actions} · min ${b.minutes}${b.exhausted ? html` <strong class="warn">exhausted</strong>` : null}</p>` : null}
    <ul class="safety">${safety.map(
      (e) => html`<li class=${e.type === "safety.blocked" ? "blocked" : "mutating"}>
        <strong>${e.type === "safety.blocked" ? "blocked" : "state change"}</strong> ${e.data.action} ${e.data.name ? `"${e.data.name}"` : ""}
        <div class="muted small-text">${e.data.reason}</div>
      </li>`,
    )}</ul>`;
}

const logClass = (e) => (e.type.startsWith("safety.") ? e.type.replace(".", "-") : "");

/** The log list (side panel and full log): click a line for the whole event. */
function LogList({ events, onPick, follow = true, className = "log" }) {
  const ref = useRef(null);
  const onKey = (k, e) => {
    if (k.key !== "Enter" && k.key !== " ") return;
    k.preventDefault();
    onPick(e);
  };
  useEffect(() => {
    const el = ref.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [events.length, follow]);
  return html`<ol class=${className} ref=${ref}>
    ${events.map(
      (
        e,
      ) => html`<li key=${e.seq} class=${`log-line ${logClass(e)}`} tabindex="0" title="click for the whole event"
        onClick=${() => onPick(e)} onKeyDown=${(k) => onKey(k, e)}>
        <time>${new Date(e.at).toLocaleTimeString()}</time>
        <span class="type">${e.type}</span>
        ${e.ticks > 1 ? html`<span class="ticks" title=${`${e.ticks} progress updates since ${new Date(e.firstAt).toLocaleTimeString()}`}>×${e.ticks}</span>` : null}
        ${e.data ? html`<span class="data">${summarize(e.data)}</span>` : null}
      </li>`,
    )}
  </ol>`;
}

const eventText = (e) =>
  `${e.at}  #${e.seq}  ${e.type}${e.project ? `  [${e.project}]` : ""}${e.data ? `\n${JSON.stringify(e.data, null, 2)}` : ""}`;

/** One event, whole: time, type, project, message and all of its data. */
export function LogLineModal({ e, onClose }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    setCopied(await copyText(eventText(e)));
    setTimeout(() => setCopied(false), 1500);
  };
  const msg = typeof e.data?.message === "string" ? e.data.message : null;
  return html`<${Modal} title=${e.type} onClose=${onClose}
      actions=${html`<button class="ds-btn ds-btn--ghost" onClick=${copy}>${copied ? "copied ✓" : "Copy"}</button>`}>
    <dl class="kv log-detail">
      <dt>Time</dt><dd class="mono">${new Date(e.at).toLocaleString()} <span class="muted">(${e.at})</span></dd>
      <dt>Event</dt><dd class="mono">#${e.seq} · ${e.type}</dd>
      ${e.project ? html`<dt>Project</dt><dd>${e.project}</dd>` : null}
      ${e.ticks > 1 ? html`<dt>Progress</dt><dd>latest of ${e.ticks} updates since ${new Date(e.firstAt).toLocaleTimeString()}</dd>` : null}
      ${msg ? html`<dt>Message</dt><dd class="log-msg">${msg}</dd>` : null}
    </dl>
    ${e.data ? html`<h3 class="small-text muted">Data</h3><pre class="log-json">${JSON.stringify(e.data, null, 2)}</pre>` : html`<p class="muted">No data.</p>`}
  </${Modal}>`;
}

/** The whole log in a large popup: filter by text and type, follow the newest. */
export function FullLogModal({ events, onClose, onPick }) {
  const [q, setQ] = useState("");
  const [prefix, setPrefix] = useState("");
  const [follow, setFollow] = useState(true);
  const [copied, setCopied] = useState(false);
  const [allTicks, setAllTicks] = useState(false);
  const prefixes = [...new Set(events.map((e) => e.type.split(".")[0]))].sort();
  const needle = q.trim().toLowerCase();
  const shown = (allTicks ? events : collapseProgress(events)).filter(
    (e) =>
      (!prefix || e.type.startsWith(`${prefix}.`)) &&
      (!needle ||
        `${e.type} ${e.project ?? ""} ${JSON.stringify(e.data ?? {})}`
          .toLowerCase()
          .includes(needle)),
  );
  const copy = async () => {
    setCopied(await copyText(shown.map(eventText).join("\n\n")));
    setTimeout(() => setCopied(false), 1500);
  };
  return html`<${Modal} title=${`Log · ${shown.length} line(s) · ${events.length} event(s)`} size="large" onClose=${onClose}
      actions=${html`<button class="ds-btn ds-btn--ghost" onClick=${copy} title="copy the shown events">${copied ? "copied ✓" : "Copy"}</button>`}>
    <div class="row log-filters">
      <input class="note" type="search" placeholder="filter: text, type, project …" value=${q} onInput=${(e) => setQ(e.target.value)} aria-label="filter the log" />
      <select value=${prefix} onChange=${(e) => setPrefix(e.target.value)} aria-label="event type">
        <option value="">all types</option>
        ${prefixes.map((p) => html`<option value=${p}>${p}.*</option>`)}
      </select>
      <label class="ds-check small-text" title="every progress update as its own line, instead of one line per job"><input type="checkbox" checked=${allTicks} onChange=${(e) => setAllTicks(e.target.checked)} /> show all progress</label>
      <label class="ds-check small-text"><input type="checkbox" checked=${follow} onChange=${(e) => setFollow(e.target.checked)} /> follow newest</label>
      <span class="muted small-text">click a line for the whole event</span>
    </div>
    <${LogList} events=${shown} onPick=${onPick} follow=${follow} className="log log-full" />
  </${Modal}>`;
}

export function Log({ events, onPick }) {
  // working-draft autosaves are bookkeeping, not news: they stay out of the log
  const shown = events.filter((e) => e.type !== "draft.changed");
  return html`<${LogList} events=${collapseProgress(shown).slice(-300)} onPick=${onPick} />`;
}
