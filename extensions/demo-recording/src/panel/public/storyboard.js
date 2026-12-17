// The Storyboard screen (UX5c, D100): a scene list and one inspector for the selected scene. The storyboard
// is written by the Director, so there is nothing to draft here: you review it (mark scenes, add notes) and
// send the review. Reviewing is a separate act from approving the version (the stage summary above).
import { html, useEffect, useState } from "/vendor/preact-htm.module.js";
import { ApproveHighModal, ConfReasons, NeedsEyes, byRisk, confOf } from "./confidence.js";
import { post, screenUrl, useApi, useHashRoute, useRouteVersion } from "./core.js";
import { CostHint } from "./cost.js";
import { errorToast, toast } from "./dialog.js";
import {
  ConfPill,
  ListRow,
  NarrowSelect,
  ReviewBadge,
  ReviewControl,
  STATE_WORD,
} from "./inspector.js";
import { formatRoute } from "./route.js";
import { StorybookExportModal } from "./storybook-modal.js";
import { StageSummary, VersionActions, runVersionAction, useHistory } from "./version-ui.js";
import { SplitWorkspace } from "./workspace-nav.js";

function targetLabel(t) {
  if (!t) return "";
  if (t.role) return `${t.role}${t.name ? ` “${t.name}”` : ""}`;
  if (t.text) return `text “${t.text}”`;
  if (t.label) return `label “${t.label}”`;
  return `css ${t.css}`;
}

function stepLabel(s) {
  switch (s.do) {
    case "goto":
      return `go to ${s.url}`;
    case "type":
      return `type “${s.text}”${s.target ? ` into ${targetLabel(s.target)}` : ""}`;
    case "press":
      return `press ${s.key}`;
    case "wait":
      return s.for.ms !== undefined ? `wait ${s.for.ms} ms` : `wait for ${targetLabel(s.for)}`;
    case "pause":
      return `pause ${s.ms} ms`;
    case "scroll":
      return s.target ? `scroll to ${targetLabel(s.target)}` : `scroll ${s.dy}px`;
    case "improvise":
      return `improvise input in ${targetLabel(s.target)}: ${s.prompt}`;
    default:
      return `${s.do} ${targetLabel(s.target)}`;
  }
}

/** The selected scene: what it shows, what it says, what will be recorded, and its review. */
/** "4 min 10 s", "35 s". */
const dur = (ms) => {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ""}`;
};

const clock = (ms) => {
  const t = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
};

const VERDICT_WORDS = {
  short:
    "short of the budget. Add depth where it matters (more of the payoff, another relevant path), or lower the target in the brief.",
  fits: "within the budget.",
  long: "over the budget. Trim scenes or steps, or raise the target in the brief.",
};

const SOURCE_WORDS = {
  brief: "from the brief",
  range: "the middle of the brief's range",
  depth: "the depth's default: set “Target length” in the brief",
};

/** How long the final video of this storyboard will be, against the length budget (item 22), and the raw take it comes from. */
function Timing({ timing }) {
  if (!timing) return null;
  const b = timing.budget;
  const timed = timing.scenes.filter((s) => s.timeMs !== undefined).length;
  return html`<div class="ds-small ds-stack" data-timing data-verdict=${timing.verdict} style="gap:var(--space-1)">
    <p><strong>Projected final ${clock(timing.final.ms)}</strong>${
      b
        ? html` · target <strong data-target>${clock(b.targetSec * 1000)}</strong> (${clock(b.floorSec * 1000)} to ${clock(b.ceilingSec * 1000)}) <span class="ds-muted">(${SOURCE_WORDS[b.source.target] ?? "from the brief"}${b.source.floor === "limit" ? ", your “no shorter than”" : ""}${b.source.ceiling === "limit" ? ", your “no longer than”" : ""})</span>: ${VERDICT_WORDS[timing.verdict]}`
        : html` · <span class="ds-muted">no target length in the brief</span>`
    }</p>
    <p class="ds-muted">Raw take ${clock(timing.totalMs)} · ${timing.steps} step${timing.steps === 1 ? "" : "s"} in ${timing.scenes.length} scene${timing.scenes.length === 1 ? "" : "s"} · less about ${Math.round(timing.final.cutShare * 100)} % dead time${timing.final.cutFrom === "takes" ? " (measured on this project's takes)" : ""}${timing.final.titleMs ? `, plus the ${clock(timing.final.titleMs)} title card` : ""}${timed ? ` · scene times add up to ${clock(timing.timesMs)} (${timed} of ${timing.scenes.length} scenes have one)` : " · no scene has a time yet"}${timing.openWaits ? ` · ${timing.openWaits} wait${timing.openWaits === 1 ? "" : "s"} for the app counted at 1.5 s` : ""}</p>
    ${timing.plannedFor ? html`<p class="ds-notice" data-planned-for role="note">Planned for ${clock(timing.plannedFor.targetSec * 1000)}; the target is now ${clock(b.targetSec * 1000)}. Ask the Director for a new draft.</p>` : null}
    ${b?.conflict ? html`<p class="ds-notice" data-tone="warn" role="note">The length budget contradicts itself: ${b.conflict}. Fix it in the brief.</p>` : null}
    ${timing.lastTake ? html`<p class="ds-muted">The last take of this storyboard (${timing.lastTake.id}) ran ${clock(timing.lastTake.ms)} raw.</p>` : null}
  </div>`;
}

/** Concise input-friendly duration (`1.5s`, `45s`, `2min`, `1:15`) that round-trips losslessly through `parseDuration`. */
const timeFieldValue = (ms) => {
  if (ms === undefined || ms === null) return "";
  const clamped = Math.max(1000, Math.round(ms));
  if (clamped % 1000 !== 0) return `${+(clamped / 1000).toFixed(3)}s`;
  const sec = clamped / 1000;
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s === 0 ? `${m}min` : `${m}:${String(s).padStart(2, "0")}`;
};

function SceneInspector({
  version,
  scene,
  index,
  review,
  diffKind,
  readOnly,
  onReview,
  onTimeSaved,
  conf,
  ms,
}) {
  const r = review?.scenes?.[scene.id];
  const [note, setNote] = useState(r?.note ?? "");
  const [editingTime, setEditingTime] = useState(false);
  const [timeInput, setTimeInput] = useState(timeFieldValue(ms?.timeMs));
  const [timeBusy, setTimeBusy] = useState(false);
  useEffect(() => setNote(r?.note ?? ""), [r?.note]);
  useEffect(() => {
    setEditingTime(false);
    setTimeInput(timeFieldValue(ms?.timeMs));
  }, [version, scene.id, ms?.timeMs, readOnly]);
  const choose = (status) => onReview(scene.id, status, note);
  const saveTime = async () => {
    if (timeBusy) return;
    setTimeBusy(true);
    try {
      const res = await post("/api/storyboard-scene-time", {
        version,
        scene: scene.id,
        time: timeInput.trim() ? timeInput.trim() : null,
      });
      setEditingTime(false);
      toast(
        res.timeMs
          ? `Set ${scene.id} time to ${dur(res.timeMs)} (storyboard v${res.version})`
          : `Cleared ${scene.id} time (storyboard v${res.version})`,
        { kind: "ok" },
      );
      onTimeSaved?.(res.version, scene.id);
    } catch (e) {
      errorToast(e, "scene time");
    } finally {
      setTimeBusy(false);
    }
  };
  return html`<div class="ds-inspector ds-sb-scene" data-pic=${scene.screen ? "yes" : "no"}>
    ${scene.screen ? html`<div class="ds-sb-pic ds-shot"><img src=${screenUrl(scene.screen)} alt=${`Screenshot of ${scene.title}`} loading="lazy" /></div>` : null}
    <div class="ds-stack ds-sb-text">
    <div class="ds-row-flex">
      <h2>${index + 1}. ${scene.title}</h2>
      <span class="ds-badge ds-mono" data-tone="neutral">${scene.id}</span>
      ${ms ? html`<span class="ds-badge" data-tone=${ms.shortMs ? "warn" : "neutral"} data-scene-time title="the scene's time in the take: what the storyboard asks for, and what the recorder will make of it with its holds">${ms.timeMs !== undefined ? `time ${dur(ms.timeMs)} · ` : ""}~${dur(ms.ms)}${ms.heldMs ? ` (${dur(ms.heldMs)} held)` : ""}${ms.shortMs ? ` · ${dur(ms.shortMs)} short` : ""}</span>` : null}
      ${
        !readOnly && !editingTime
          ? html`<button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="edit-scene-time" title="Edit this scene's target time (writes next storyboard version)" onClick=${() => {
              setTimeInput(timeFieldValue(ms?.timeMs));
              setEditingTime(true);
            }}>Edit time</button>`
          : null
      }
      ${diffKind ? html`<span class="ds-badge" data-tone="info"><span class="ds-badge-ico" aria-hidden="true">${diffKind === "new" ? "+" : "~"}</span>${diffKind === "new" ? "New" : "Changed"}</span>` : null}
      <${ReviewBadge} status=${r?.status} />
      <${ConfPill} c=${conf} long />
    </div>
    ${
      editingTime && !readOnly
        ? html`<div class="ds-row-flex" data-scene-time-editor>
            <input class="ds-input ds-input--sm" type="text" data-field="scene-time" aria-label=${`Target time for ${scene.id}`} placeholder="e.g. 45s, 1:15, or blank for auto" value=${timeInput} onInput=${(e) => setTimeInput(e.target.value)} onKeyDown=${(
              e,
            ) => {
              if (e.key === "Enter") {
                e.preventDefault();
                saveTime();
              } else if (e.key === "Escape") {
                setTimeInput(timeFieldValue(ms?.timeMs));
                setEditingTime(false);
              }
            }} />
            <button class="ds-btn ds-btn--primary ds-btn--sm" type="button" data-act="save-scene-time" disabled=${timeBusy} onClick=${saveTime}>${timeBusy ? "Saving…" : "Save"}</button>
            <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="cancel-scene-time" disabled=${timeBusy} onClick=${() => {
              setTimeInput(timeFieldValue(ms?.timeMs));
              setEditingTime(false);
            }}>Cancel</button>
          </div>`
        : null
    }
    <${ConfReasons} c=${conf} />
    ${conf?.approvedIn !== undefined ? html`<p class="ds-small ds-muted carried">Unchanged since v${conf.approvedIn}, where you approved it.</p>` : null}
    ${scene.screen ? null : html`<p class="ds-muted ds-small">No screenshot for this scene.</p>`}
    ${scene.takeaway ? html`<p class="takeaway">${scene.takeaway}</p>` : null}
    ${
      scene.why || scene.so_what || scene.contrast
        ? html`<dl class="ds-sb-narrative" data-narrative>
            ${scene.why ? html`<dt>Why</dt><dd data-why>${scene.why}</dd>` : null}
            ${scene.so_what ? html`<dt>So what</dt><dd data-so-what>${scene.so_what}</dd>` : null}
            ${scene.contrast ? html`<dt>Against</dt><dd data-contrast>${scene.contrast}</dd>` : null}
          </dl>`
        : html`<p class="ds-small ds-muted" data-narrative-missing>No why or so what for this scene: the voice-over has less to explain with.</p>`
    }
    ${scene.emphasis ? html`<p class="emphasis" title="the director's intent — annotations are chosen later, in the Annotations stage">✦ ${scene.emphasis}</p>` : null}
    ${scene.narration_outline?.length ? html`<ul class="outline">${scene.narration_outline.map((o) => html`<li>${o}</li>`)}</ul>` : null}
    <details open class="ds-small">
      <summary><strong>${scene.steps.length} step${scene.steps.length === 1 ? "" : "s"}</strong> that will be recorded</summary>
      <ol class="steps">
        ${scene.steps.map(
          (s) => html`<li>
            ${stepLabel(s)}
            ${s.mark ? html` <span class="mark">@${s.mark}</span>` : null}
            ${s.emphasis ? html` <span class="flag emphasis" title="emphasis — a hint for the annotation designer">✦ ${s.emphasis}</span>` : null}
          </li>`,
        )}
      </ol>
    </details>
    ${
      readOnly
        ? html`<p class="ds-small ds-muted">An older version: the review is read-only.</p>`
        : html`<div class="ds-stack">
          <span class="ds-label">Review</span>
          <${ReviewControl} status=${r?.status} onChoose=${choose} noun="scene" what="the app (it explores that part again first)" />
          <textarea class="ds-textarea ds-textarea--compact" aria-label="Notes for this scene" placeholder="Notes for this scene (what to change, what to re-explore)…" value=${note} onInput=${(e) => setNote(e.target.value)}
            onBlur=${() => r && note !== (r.note ?? "") && onReview(scene.id, r.status, note)}></textarea>
        </div>`
    }
    </div>
  </div>`;
}

export function Review({ events }) {
  const version = useRouteVersion("storyboard");
  const hist = useHistory("storyboard", events);
  const [route, go] = useHashRoute();
  const path = version ? `/api/storyboard?version=${version}` : "/api/storyboard";
  const { data, error, reload } = useApi(path, events, /^(storyboard\.|review\.|project\.)/);
  const [overall, setOverall] = useState("");
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState(null);
  const [riskFirst, setRiskFirst] = useState(false);
  const [approveOpen, setApproveOpen] = useState(false);
  const [storybookOpen, setStorybookOpen] = useState(false);
  useEffect(() => setOverall(data?.review?.note ?? ""), [data?.version, data?.review?.note]);

  if (error) return html`<section class="card error">${error}</section>`;
  if (!data) return html`<section class="card muted">loading…</section>`;
  if (!data.project) return html`<section class="card muted">No active project.</section>`;
  if (!data.storyboard && version !== null)
    return html`<${StageSummary} events=${events} stage="storyboard" rows=${hist.data?.rows} viewed=${version} />`;
  if (!data.storyboard) {
    return html`<section class="card muted">No storyboard yet. Run <code>/demo discover</code> in pi; it appears here as soon as the agent writes one.</section>`;
  }

  const latest = data.versions.at(-1);
  const readOnly = data.version !== latest;
  const diffKind = (id) => {
    if (!data.diff) return null;
    if (data.diff.added.includes(id)) return "new";
    if (data.diff.changed.includes(id)) return "changed";
    return null;
  };
  const run = async (fn, ok) => {
    setBusy(true);
    try {
      await fn();
      if (ok) setFlash(ok);
      reload();
    } catch (e) {
      setFlash(`⚠ ${e.message}`);
    } finally {
      setBusy(false);
      setTimeout(() => setFlash(null), 4000);
    }
  };
  const onReview = (scene, status, note) =>
    run(() => post("/api/review", { version: data.version, scene, status, note }));
  const marked = Object.keys(data.review?.scenes ?? {}).length;
  const scenes = data.storyboard.scenes;
  const ordered = riskFirst ? byRisk(scenes, data.confidence, (s) => s.id) : scenes;
  const scene = ordered.find((s) => s.id === route?.query?.scene) ?? ordered[0];
  const select = (id) =>
    go(
      { screen: "storyboard", ...(version ? { version } : {}), query: { scene: id } },
      { replace: true },
    );
  const row = hist.data?.rows?.find((r) => r.version === data.version);
  const sceneMs = (id) => data.timing?.scenes?.find((s) => s.id === id);

  return html`
    <${StageSummary} events=${events} stage="storyboard" row=${row} rows=${hist.data?.rows}
      viewed=${data.version} onUse=${(v) => runVersionAction({ stage: "storyboard", version: v, intent: "use" }).then(reload)}
      meta=${html`${readOnly ? html`<span>older version: read-only</span>` : null}${
        data.report
          ? html`<span>Based on <a href=${formatRoute({ screen: "project", query: { group: "discovery" } })} data-act="open-report">discovery report v${data.report.version}</a></span>`
          : data.reports
            ? html`<span>Written before the first <a href=${formatRoute({ screen: "project", query: { group: "discovery" } })} data-act="open-report">discovery report</a></span>`
            : null
      }`} />
    <section class="card review-head">
      <div class="row">
        <${VersionActions} stage="storyboard" row=${row} events=${events} onDone=${reload} />
        ${data.bugfix ? html`<span class="ds-badge" data-tone="warn" data-bugfix-badge><span class="ds-badge-ico" aria-hidden="true">⚒</span>Recording bugfix (from v${data.bugfix.fromVersion})</span>` : null}
        <span class="grow"></span>
        <button class="ds-btn ds-btn--ghost" type="button" data-act="open-storybook" aria-haspopup="dialog" onClick=${() => setStorybookOpen(true)}>Storybook…</button>
      </div>
      ${
        data.bugfix
          ? html`<div class="ds-notice ds-stack" role="note" data-tone="warn" data-bugfix-notice>
              <div class="ds-row-flex">
                <span class="ds-status" data-tone="warn" aria-hidden="true">!</span>
                <strong>Automatic recording bugfix from v${data.bugfix.fromVersion} during ${data.bugfix.take}</strong>
                <span class="ds-small ds-muted">(${data.bugfix.fixes.length} minor target fix${data.bugfix.fixes.length === 1 ? "" : "es"}): review the diff before approving, or <a href="#/project?group=discovery">re-run discovery</a> for a deeper fix.</span>
              </div>
              <ul class="ds-small" style="margin:0;padding-inline-start:var(--space-5)">
                ${data.bugfix.fixes.map(
                  (fx, i) =>
                    html`<li key=${i}><code>${fx.scene}</code> step ${fx.step + 1} (${fx.stepDo}): ${targetLabel(fx.fromTarget)} → ${fx.prepClick ? html`click ${targetLabel(fx.prepClick)}, then ` : null}${targetLabel(fx.toTarget)} <span class="ds-muted">(${fx.reason})</span></li>`,
                )}
              </ul>
            </div>`
          : null
      }
      ${data.storyboard.summary ? html`<p>${data.storyboard.summary}</p>` : null}
      <${Timing} timing=${data.timing} />
      ${
        data.diff
          ? html`<p class="muted small-text">since v${data.diff.from}:
            ${data.diff.added.length ? ` added ${data.diff.added.join(", ")};` : ""}
            ${data.diff.changed.length ? ` changed ${data.diff.changed.join(", ")};` : ""}
            ${data.diff.removed.length ? ` removed ${data.diff.removed.join(", ")};` : ""}
            ${data.diff.reordered ? " reordered;" : ""}</p>`
          : null
      }
      <${NeedsEyes} summary=${data.confidence} riskFirst=${riskFirst} setRiskFirst=${setRiskFirst} onJump=${select}>
        ${readOnly || !data.confidence ? null : html`<button class="ds-btn ds-btn--ghost" title="mark every unmarked high-confidence scene reviewed — you see the list first" onClick=${() => setApproveOpen(true)}>Mark high-confidence reviewed…</button>`}
      </${NeedsEyes}>
    </section>
    <${SplitWorkspace}
      keys=${ordered.map((s) => s.id)}
      current=${scene?.id}
      onSelect=${select}
      noun="scene"
      listLabel="Scenes"
      detailLabel="Selected scene"
      stepLabel=${scene ? scene.id : ""}
      narrow=${html`<${NarrowSelect} label="Scene" value=${scene?.id} onChange=${select}
        options=${ordered.map((s) => [s.id, `${scenes.indexOf(s) + 1}. ${s.title}`])} />`}
      list=${html`<div class="ds-list-head"><span><strong style="color: var(--text-strong)">${scenes.length} scenes</strong> · ${marked} marked</span></div>
        <ul class="ds-list">
          ${ordered.map((s) => {
            const rv = data.review?.scenes?.[s.id];
            const c = confOf(data.confidence, s.id);
            const dk = diffKind(s.id);
            return html`<${ListRow} key=${s.id} itemKey=${s.id} title=${`${scenes.indexOf(s) + 1}. ${s.title}`} review=${rv} current=${scene?.id === s.id} onSelect=${select}
              meta=${`${s.id}${sceneMs(s.id)?.ms ? ` · ~${dur(sceneMs(s.id).ms)}${sceneMs(s.id).timeMs !== undefined ? ` of ${dur(sceneMs(s.id).timeMs)}` : ""}` : ""} · ${rv ? STATE_WORD[rv.status] : "not reviewed"}${c?.approvedIn !== undefined ? ` · unchanged since v${c.approvedIn}` : ""}`}
              badges=${html`${dk ? html`<span class="ds-badge" data-tone="info"><span class="ds-badge-ico" aria-hidden="true">${dk === "new" ? "+" : "~"}</span>${dk === "new" ? "New" : "Changed"}</span>` : null}${c && c.level !== "high" ? html`<${ConfPill} c=${c} />` : null}`} />`;
          })}
        </ul>`}
      detail=${
        scene
          ? html`<${SceneInspector} key=${`${data.version}-${scene.id}`} version=${data.version} scene=${scene} index=${scenes.indexOf(scene)} review=${data.review}
              diffKind=${diffKind(scene.id)} readOnly=${readOnly} onReview=${onReview} onTimeSaved=${(
                newV,
                sid,
              ) => {
                go(
                  { screen: "storyboard", version: newV, query: { scene: sid } },
                  { replace: true },
                );
                reload();
              }} conf=${confOf(data.confidence, scene.id)} ms=${sceneMs(scene.id)} />`
          : null
      } />
    ${
      approveOpen
        ? html`<${ApproveHighModal} artifact="storyboard" version=${data.version} onClose=${() => setApproveOpen(false)} onDone=${(
            r,
          ) => {
            setApproveOpen(false);
            setFlash(`${r.approved.length} scene(s) approved · ${r.skip.length} left for you`);
            setTimeout(() => setFlash(null), 5000);
            reload();
          }} />`
        : null
    }
    ${
      storybookOpen
        ? html`<${StorybookExportModal} storyboardVersion=${data.version} onClose=${() => setStorybookOpen(false)} />`
        : null
    }
    ${
      readOnly
        ? null
        : html`<section class="card review-foot ds-inflow">
          <textarea
            placeholder="Overall notes (ordering, tone, scenes to add or drop)…"
            aria-label="Overall notes"
            value=${overall}
            onInput=${(e) => setOverall(e.target.value)}
            onBlur=${() => overall !== (data.review?.note ?? "") && run(() => post("/api/review-note", { version: data.version, note: overall }))}
          ></textarea>
          <div class="row">
            <span class="muted small-text">${marked}/${scenes.length} scenes marked${data.review?.submittedAt ? ` · last sent ${new Date(data.review.submittedAt).toLocaleTimeString()}` : ""}</span>
            <span class="grow"></span>
            ${flash ? html`<span class="flash">${flash}</span>` : null}
            <button disabled=${busy} onClick=${() =>
              run(async () => {
                if (overall !== (data.review?.note ?? ""))
                  await post("/api/review-note", { version: data.version, note: overall });
                await post("/api/review-submit", { version: data.version });
              }, "review sent to the agent")}>Send review to agent</button><${CostHint} />
          </div>
        </section>`
    }`;
}
