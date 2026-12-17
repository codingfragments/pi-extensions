import { html, useEffect, useRef, useState } from "/vendor/preact-htm.module.js";
// demo-recording panel — Render tab (S5 part 9, D59–D68): a form for a new
// render (draft or final, annotation version and types, brands, subtitles,
// logo bug) that starts a background engine job, and the render history:
// players with the transcript, subtitled versions, scenes, downloads, open
// folder, accept (finals), delete (files go, the record stays), legacy renders.
import { IgnoredList, ignoreFinding, openChecks } from "./checks.js";
import { Modal, api, media, post, useApi, useHashRoute, useRouteVersion } from "./core.js";
import { confirmAsk, errorToast, toast } from "./dialog.js";
import { FixesPanel, FlagChips, FlagToolbar, useFixes } from "./fixes.js";
import { logoBugNote } from "./logo-bug-core.js";
import { latestInteractiveEvent } from "./logview.js";
import { quickRenderPlan, runOptionLabel } from "./render-core.js";
import { formatRoute } from "./route.js";
import { StorybookExportModal } from "./storybook-modal.js";
import { StageSummary, VersionActions, runVersionAction, useHistory } from "./version-ui.js";

const TYPES = ["zoom", "highlight", "spotlight", "callout", "chapter", "redact"];
const TYPE_LABEL = {
  zoom: "Zooms",
  highlight: "Highlights",
  spotlight: "Spotlights",
  callout: "Callouts",
  chapter: "Chapters",
  redact: "Redactions",
};
const mb = (b) => `${(b / 1e6).toFixed(b >= 1e8 ? 0 : 1)} MB`;
const when = (iso) => (iso ? new Date(iso).toLocaleString() : "");
const join = (...p) => p.filter(Boolean).join("/");

function NewRender({ data, events, onStarted }) {
  const [kind, setKind] = useState("draft");
  const [ann, setAnn] = useState(
    data.defaults.annotations !== null
      ? String(data.defaults.annotations)
      : data.annotationVersions[0]
        ? String(data.annotationVersions[0].version)
        : "none",
  );
  // the choices start from Config (render.*): the brands, the subtitles, the logo bug and the annotation types of a final
  const [types, setTypes] = useState(
    Array.isArray(data.defaults.annotationTypes) ? data.defaults.annotationTypes : null,
  ); // null = all
  const [brands, setBrands] = useState(() => {
    const known = data.brands.map((b) => b.name);
    const wanted = (data.defaults.brands ?? [data.defaults.brand]).filter((b) => known.includes(b));
    return wanted.length ? wanted : [data.defaults.brand];
  });
  const [subtitles, setSubtitles] = useState(data.defaults.subtitles === true);
  const [logoBug, setLogoBug] = useState(data.defaults.logoBug !== false);
  const [interactive, setInteractive] = useState(data.defaults.interactive ?? "none");
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState(null);
  const bugNote = logoBugNote(data.brands, brands);
  const progress = events.filter((e) => e.type === "render.progress").at(-1);
  const running = data.job?.status === "running";
  const versions = data.annotationVersions;
  const isDraft = ann.startsWith("draft:");
  const chosen = isDraft ? null : versions.find((v) => String(v.version) === ann);
  const available = isDraft ? TYPES : chosen ? TYPES.filter((t) => chosen.types.includes(t)) : [];
  const selected = types ?? available;
  const finalOk = kind !== "final" || (chosen?.accepted && chosen.usable);
  useEffect(() => {
    if (kind === "final" && (ann.startsWith("draft:") || ann === "none")) {
      const acc = versions.find((v) => v.accepted && v.usable);
      setAnn(acc ? String(acc.version) : ann);
    }
  }, [kind]);
  const toggleType = (t) => {
    const cur = new Set(selected);
    cur.has(t) ? cur.delete(t) : cur.add(t);
    setTypes(available.filter((x) => cur.has(x)));
  };
  const toggleBrand = (b) =>
    setBrands(brands.includes(b) ? brands.filter((x) => x !== b) : [...brands, b]);
  const start = async () => {
    const all = types === null || selected.length === available.length;
    const leavesRedactions = !all && chosen?.redactions && !selected.includes("redact");
    if (
      leavesRedactions &&
      !(await confirmAsk({
        title: "Render without the redactions?",
        text: `This render leaves out ${chosen.redactions} enabled redaction(s) — it shows what was redacted.`,
        confirmLabel: "Render anyway",
        danger: true,
      }))
    )
      return;
    setBusy(true);
    try {
      await post("/api/render", {
        kind,
        ...(isDraft
          ? { fromDraft: true, annotations: Number(ann.slice(6)) }
          : ann === "none"
            ? { annotations: null }
            : { annotations: Number(ann) }),
        brands,
        // when no chosen brand shows a logo bug the option does nothing: it stays at its default, so the variant names do not claim "no logo" for it
        options: {
          annotationTypes: all ? "all" : selected,
          subtitles,
          logoBug: bugNote.disabled ? true : logoBug,
          ...(kind === "final" ? { interactive } : {}),
        },
        ...(leavesRedactions ? { confirmUnredacted: true } : {}),
      });
      setFlash(`${kind} render started — progress below and in the Activity drawer`);
      onStarted?.();
    } catch (e) {
      setFlash(`⚠ ${e.message}`);
    } finally {
      setBusy(false);
      setTimeout(() => setFlash(null), 8000);
    }
  };
  const annLabel = isDraft
    ? `unsaved changes on v${ann.slice(6)}`
    : ann === "none"
      ? "no annotations"
      : `annotations v${ann}`;
  const typesLabel = !available.length
    ? ""
    : types === null || selected.length === available.length
      ? " · all types"
      : ` · ${selected.length ? selected.join(", ") : "no types"}`;
  const why = !data.hasEdit
    ? "no edit yet: run the sync edit first"
    : kind === "final" && !finalOk
      ? (data.finalBlocker ?? "this annotation version is not approved")
      : !brands.length
        ? "choose a brand"
        : "";
  const blocked = busy || running || !!why;
  return html`<section class="card render-new">
    <div class="row render-summary">
      <h2>New render</h2>
      <span class="small-text" data-summary>${kind === "final" ? "Final" : "Draft"} · ${annLabel} · ${brands.join(", ") || "no brand"}${typesLabel}${subtitles ? " · subtitles" : ""}${kind === "final" && interactive !== "none" ? ` · interactive (${interactive})` : ""}</span>
      <span class="grow"></span>
      ${flash ? html`<span class="flash">${flash}</span>` : null}
      <button class="ds-btn ds-btn--primary" type="button" data-act="render-now" aria-disabled=${blocked ? "true" : undefined} aria-describedby=${why ? "why-render" : undefined} title="a background engine job: no agent turn, no LLM, no TTS" onClick=${() => !blocked && start()}>Render ${kind}${brands.length > 1 ? ` · ${brands.length} brands` : ""}</button>
    </div>
    ${why && !running ? html`<p class="ds-why" id="why-render" style="text-align: end">${why}</p>` : null}
    ${running ? html`<div class="row"><span class="small-text">🎞 ${progress?.data?.label ?? "rendering…"}</span><button class="ds-btn ds-btn--ghost" onClick=${() => post("/api/render-cancel", {})}>Cancel</button></div>` : null}
    ${data.job?.status === "failed" ? html`<p class="small-text error">last render failed: ${data.job.error}</p>` : null}
    <details class="render-change">
    <summary>Change…</summary>
    <div class="render-form">
      <fieldset>
        <legend>Kind</legend>
        <label class="radio"><input type="radio" name="kind" checked=${kind === "draft"} onChange=${() => setKind("draft")} /> <b>Draft</b> <span class="muted small-text">full video, 960×540, DRAFT tag, fast — any annotations</span></label>
        <label class="radio"><input type="radio" name="kind" checked=${kind === "final"} onChange=${() => setKind("final")} /> <b>Final</b> <span class="muted small-text">full quality, scenes, transcripts, poster — needs approved annotations</span></label>
      </fieldset>
      <fieldset>
        <legend>Annotations</legend>
        <select value=${ann} onChange=${(e) => {
          setAnn(e.target.value);
          setTypes(null);
        }}>
          ${versions.map(
            (v) =>
              html`<option value=${String(v.version)} disabled=${kind === "final" && !(v.accepted && v.usable)}>v${v.version}${v.accepted ? " ✔ approved" : ""}${v.onLine ? " · in the production line" : ""} · ${v.enabled} on${kind === "final" && !(v.accepted && v.usable) ? " (not accepted)" : ""}</option>`,
          )}
          ${kind === "draft" ? (data.drafts ?? []).map((d) => html`<option value=${`draft:${d.base}`}>unsaved changes on v${d.base} (${d.changes})</option>`) : null}
          ${kind === "draft" ? html`<option value="none">none</option>` : null}
        </select>
        ${
          available.length
            ? html`<div class="type-chips">
              <span class="muted small-text">include:</span>
              ${available.map((t) => html`<label class="ds-check"><input type="checkbox" checked=${selected.includes(t)} onChange=${() => toggleType(t)} /> ${TYPE_LABEL[t]}</label>`)}
              <button class="ds-btn ds-btn--ghost ds-btn--sm" onClick=${() => setTypes(null)}>all</button>
              <button class="ds-btn ds-btn--ghost ds-btn--sm" onClick=${() => setTypes([])}>none</button>
            </div>
            <p class="muted small-text">The annotation version stays as approved — this only chooses what this render shows.</p>`
            : null
        }
      </fieldset>
      <fieldset>
        <legend>Look</legend>
        <div class="type-chips">${data.brands.map((b) => html`<label class="ds-check"><input type="checkbox" checked=${brands.includes(b.name)} onChange=${() => toggleBrand(b.name)} /> ${b.name}</label>`)}</div>
        <label class="ds-check"><input type="checkbox" checked=${subtitles} onChange=${(e) => setSubtitles(e.target.checked)} /> Burn in subtitles</label>
        <p class="muted small-text hint">Writes extra *.subtitled.mp4 files; the clean ones stay. Transcripts (VTT) are always written.</p>
        <label class="ds-check"><input type="checkbox" checked=${!bugNote.disabled && logoBug} disabled=${bugNote.disabled} aria-describedby="logo-bug-note" onChange=${(e) => setLogoBug(e.target.checked)} /> Logo bug</label>
        <p id="logo-bug-note" class="muted small-text hint" data-logo-bug=${bugNote.disabled ? "off" : "on"}>${bugNote.text}${bugNote.fix ? html` <a href="#/config?view=brands">Set it in Brands</a>.` : null}</p>
        <label class="ds-stack">
          <span class="ds-small">Interactive HTML walkthrough</span>
          <select class="ds-select ds-select--sm" data-field="interactive" value=${kind === "final" ? interactive : "none"} disabled=${kind !== "final"} onChange=${(e) => setInteractive(e.target.value)}>
            <option value="none">None (MP4 only)</option>
            <option value="bundle">Showcase bundle (HTML + MP4 + .zip)</option>
            <option value="standalone">Standalone HTML (single file, no MP4)</option>
            <option value="both">Both (showcase bundle + standalone HTML)</option>
          </select>
        </label>
        <p class="muted small-text hint">${kind === "final" ? "Builds a branded interactive page (chapters, KPIs, gallery, clickable transcript) without re-encoding the video." : "Interactive HTML walkthroughs are built from Final renders."}</p>
      </fieldset>
    </div>
    </details>
  </section>`;
}

/** "neutral_callouts-only_nobug" → { brand: "neutral", tags: ["callouts only", "no logo"] } */
function flavorParts(key) {
  const [brand, ...rest] = key.split("_");
  const tags = rest.map((t) =>
    t === "plain"
      ? "no annotations"
      : t === "nobug"
        ? "no logo"
        : t.replace(/-only$/, " only").replace(/-/g, " + "),
  );
  return { brand, tags };
}

/** Rows of a render's flavor table: per variant the clean video, then the subtitled one. */
function flavorRows(r) {
  const rows = [];
  for (const v of r.variants) {
    const f = v.files;
    const { brand, tags } = flavorParts(v.key);
    const scenes = (sub) =>
      (f.scenes ?? [])
        .map((s, i) => ({
          id: s.replace(/^scenes\//, "").replace(/\.mp4$/, ""),
          label: (s.match(/_(\d+-[^_/]+?)(?:_subtitled)?\.mp4$/)?.[1] ?? s).replace(/\.mp4$/, ""),
          file: sub ? f.scenesSubtitled?.[i] : s,
          vtt: sub ? undefined : f.scenesVtt?.[i],
        }))
        .filter((x) => x.file);
    rows.push({
      key: v.key,
      v,
      brand,
      tags,
      file: f.full,
      vtt: f.vtt,
      poster: f.poster,
      extras: [
        ["transcript", f.vtt],
        ["callouts", f.callouts],
        ["poster", f.poster],
      ],
      scenes: scenes(false),
    });
    if (f.fullSubtitled)
      rows.push({
        key: `${v.key}#sub`,
        v,
        brand,
        tags: [...tags, "subtitled"],
        file: f.fullSubtitled,
        poster: f.poster,
        extras: [["transcript", f.vtt]],
        scenes: scenes(true),
      });
  }
  return rows;
}

const fileName = (rel) => rel.split("/").at(-1);

/** What the player shows: one file of one variant. */
const playing = (row, file, vtt, label) => ({
  row: row.key,
  v: row.v,
  file,
  vtt,
  poster: row.poster,
  label,
});

/** The selection, or the first variant that has files. */
function currentOf(rows, sel) {
  if (sel) return sel;
  const first = rows.find((x) => x.v.present);
  return first
    ? playing(first, first.file, first.vtt, [first.brand, ...first.tags].join(" · "))
    : null;
}

/** Everything of a variant in one archive: built on the first request, then cached, then downloaded. */
async function zipDownload(r, v) {
  const z = await post("/api/render-zip", { version: r.version, variant: v.key });
  const a = document.createElement("a");
  a.href = media("project", z.zip);
  a.download = fileName(z.zip);
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** ⬇ zip (all) in the variants table. */
function ZipButton({ r, v }) {
  const [busy, setBusy] = useState(false);
  const go = async (e) => {
    e.stopPropagation();
    setBusy(true);
    try {
      await zipDownload(r, v);
    } catch (err) {
      errorToast(err);
    } finally {
      setBusy(false);
    }
  };
  return html`<button class="ds-btn ds-btn--ghost ds-btn--sm zip" disabled=${busy} title="download video & companion files of this variant as one zip: videos (clean + subtitled), scenes, transcripts, callouts, poster (interactive HTML walkthroughs download separately)" onClick=${go}>${busy ? "zipping…" : "⬇ zip (video)"}</button>`;
}

function FlavorPlayer({ r, seek, rows, sel, setSel, cur }) {
  const video = useRef(null);
  // A QA time link: show the main variant (not a scene clip) and jump there.
  useEffect(() => {
    if (!seek) return;
    const main = rows.find((x) => x.v.present && !x.key.endsWith("#sub"));
    if (main && (sel?.file ?? "") !== main.file && sel !== null) setSel(null);
    const go = () => {
      if (!video.current) return;
      video.current.currentTime = Math.max(0, seek.t / 1000 - 1);
      video.current.play?.().catch(() => {});
    };
    if (video.current?.readyState >= 1) go();
    else video.current?.addEventListener("loadedmetadata", go, { once: true });
  }, [seek?.n]);
  const pick = (row, file, vtt, label) => setSel(playing(row, file, vtt, label));
  const curRow = rows.find((x) => x.key === cur?.row);
  const curLabel = curRow ? [curRow.brand, ...curRow.tags].join(" · ") : "";
  const inScenes = !!curRow && curRow.scenes.some((sc) => sc.file === cur.file);
  return html`<div class="flavor-player">
      ${
        curRow
          ? html`<div class="ds-row-flex flavor-switch">
              <span class="ds-seg" role="group" aria-label="What to play">
                <button type="button" data-mode="full" aria-pressed=${!inScenes} onClick=${() => pick(curRow, curRow.file, curRow.vtt, curLabel)}>Full video</button>
                <button type="button" data-mode="scenes" aria-pressed=${inScenes} disabled=${!curRow.scenes.length} title=${curRow.scenes.length ? "play one scene at a time" : "this variant has no per-scene videos"}
                  onClick=${() => {
                    const sc = curRow.scenes[0];
                    if (sc) pick(curRow, sc.file, sc.vtt, `${curLabel} · ${sc.label}`);
                  }}>Scenes${curRow.scenes.length ? ` · ${curRow.scenes.length}` : ""}</button>
              </span>
              <span class="ds-small ds-muted">${curLabel}</span>
            </div>
            ${
              inScenes
                ? html`<div class="ds-row-flex flavor-scenes" role="group" aria-label="Scenes">
                    ${curRow.scenes.map((sc) => html`<button type="button" class="ds-chip" key=${sc.id} data-scene=${sc.id} aria-pressed=${cur.file === sc.file} onClick=${() => pick(curRow, sc.file, sc.vtt, `${curLabel} · ${sc.label}`)}>${sc.label}</button>`)}
                  </div>`
                : null
            }`
          : null
      }
      ${
        cur
          ? html`<video ref=${video} key=${cur.file} class="render-video" controls preload="metadata" src=${media("project", join(cur.v.dir, cur.file))} poster=${cur.poster ? media("project", join(cur.v.dir, cur.poster)) : undefined}>
              ${cur.vtt ? html`<track kind="subtitles" srclang="en" label="Transcript" src=${media("project", join(cur.v.dir, cur.vtt))} />` : null}
            </video>
            <div class="small-text muted">▶ ${cur.label} · <span class="mono">${fileName(cur.file)}</span>${cur.vtt ? " · transcript track available (CC)" : ""}</div>`
          : html`<div class="render-video gone-player">files ${r.deleted ? "deleted" : r.pruned ? "pruned" : "missing"} — render again to watch</div>`
      }
    </div>`;
}

/**
 * Individual interactive artifact availability from actual on-disk `v.sizes` (not just stored filenames),
 * plus cache-busted download URLs so rebuilds never hand back a stale cached zip/HTML file.
 */
function interactiveArtifacts(r, v) {
  if (r.kind !== "final" || r.status !== "done" || !v.present) {
    return {
      eligible: false,
      hasBundle: false,
      hasZip: false,
      hasStandalone: false,
      hasAll: false,
      bundleHref: null,
      zipHref: null,
      standaloneHref: null,
      standaloneDlHref: null,
    };
  }
  const f = v.files ?? {};
  const sizes = v.sizes ?? {};
  const base = v.interactiveBase;
  const rev = v.interactiveRev ? `&v=${v.interactiveRev}` : "";
  const hasBundle = !!(base && f.interactive && sizes[f.interactive] !== undefined);
  const hasZip = !!(f.interactiveZip && sizes[f.interactiveZip] !== undefined);
  const hasStandalone = !!(
    base &&
    f.interactiveStandalone &&
    sizes[f.interactiveStandalone] !== undefined
  );
  return {
    eligible: true,
    hasBundle,
    hasZip,
    hasStandalone,
    hasAll: hasBundle && hasZip && hasStandalone,
    bundleHref: hasBundle ? `${base}/index.html` : null,
    zipHref: hasZip ? `${media("project", join(v.dir, f.interactiveZip))}${rev}` : null,
    standaloneHref: hasStandalone ? `${base}/standalone.html` : null,
    standaloneDlHref: hasStandalone ? `${base}/standalone.html?download=1${rev}` : null,
  };
}

/** Interactive walkthrough actions inside the Variants table (completed final variants only). */
function InteractiveCell({ r, v, building, onBuild }) {
  const info = interactiveArtifacts(r, v);
  if (!info.eligible) return null;
  const f = v.files ?? {};
  const stop = (e) => e.stopPropagation();
  const run = (e) => {
    e.stopPropagation();
    if (!building) onBuild?.(v, "both");
  };
  return html`
    ${info.hasBundle ? html`<a href=${info.bundleHref} target="_blank" rel="noopener noreferrer" data-act="open-interactive-bundle" title="open sandboxed interactive showcase" onClick=${stop}>showcase</a>` : null}
    ${info.hasZip ? html`<a href=${info.zipHref} download=${fileName(f.interactiveZip)} data-act="dl-interactive-zip" title="download showcase bundle zip" onClick=${stop}>bundle.zip</a>` : null}
    ${info.hasStandalone ? html`<a href=${info.standaloneHref} target="_blank" rel="noopener noreferrer" data-act="open-interactive-standalone" title="open sandboxed standalone interactive HTML" onClick=${stop}>standalone</a>` : null}
    ${info.hasStandalone ? html`<a href=${info.standaloneDlHref} download data-act="dl-interactive-standalone" title="download single-file standalone HTML" onClick=${stop}>standalone.html</a>` : null}
    <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" data-act="build-interactive" data-variant=${v.key} disabled=${building} title="build interactive showcase bundle & single-file standalone HTML (no MP4 re-encode)" onClick=${run}>${building ? "building…" : info.hasAll ? "rebuild interactive" : "build interactive"}</button>
  `;
}

function FlavorVariants({ r, rows, setSel, cur, buildingVariants, onBuildInteractive }) {
  const pick = (row, file, vtt, label) => setSel(playing(row, file, vtt, label));
  const curRow = rows.find((x) => x.key === cur?.row);
  const inScenes = !!curRow && curRow.scenes.some((sc) => sc.file === cur.file);
  const size = (v, rel) => (v.sizes?.[rel] !== undefined ? mb(v.sizes[rel]) : "");
  const dl = (v, rel, label) =>
    rel
      ? html`<a href=${media("project", join(v.dir, rel))} download=${fileName(rel)} title=${fileName(rel)} onClick=${(e) => e.stopPropagation()}>${label}</a>`
      : null;
  return html`<table class="flavor-table">
      <thead><tr><th></th><th>Variant</th><th>Length</th><th>Size</th><th>Video</th><th>Extras</th></tr></thead>
      <tbody>
        ${rows.map((row) => {
          const v = row.v;
          const label = [row.brand, ...row.tags].join(" · ");
          const on = cur?.row === row.key && !inScenes;
          return html`
            <tr class=${`fv-row ${on ? "on" : ""} ${v.present ? "" : "gone"}`} onClick=${() => v.present && pick(row, row.file, row.vtt, label)}>
              <td>${v.present ? html`<button class="ds-btn ds-btn--ghost ds-btn--sm play" title="preview" aria-label=${`preview ${label}`}>${on ? "●" : "▶"}</button>` : null}</td>
              <td><b>${row.brand}</b>${row.tags.map((t) => html` <span class="tag">${t}</span>`)}${v.reusedFrom && !row.key.endsWith("#sub") ? html` <span class="muted small-text">reused from v${v.reusedFrom}</span>` : null}</td>
              <td>${v.durationSec.toFixed(1)} s</td>
              <td>${v.present ? size(v, row.file) : ""}</td>
              <td>${v.present ? html`<span class="extras">${dl(v, row.file, "⬇ mp4")}${row.key.endsWith("#sub") ? null : html`<${ZipButton} r=${r} v=${v} />`}</span>` : html`<span class="muted small-text">${r.deleted ? "deleted" : "pruned"}</span>`}</td>
              <td><span class="extras">${v.present ? row.extras.map(([l, rel]) => dl(v, rel, l)) : null}
                ${v.present && !row.key.endsWith("#sub") ? html`<${InteractiveCell} r=${r} v=${v} building=${!!buildingVariants?.[v.key]} onBuild=${onBuildInteractive} />` : null}
                ${
                  v.present && !row.key.endsWith("#sub")
                    ? html`<button class="ds-btn ds-btn--ghost ds-btn--sm" title="open this variant's folder" onClick=${(
                        e,
                      ) => {
                        e.stopPropagation();
                        post("/api/render-open", { version: r.version, variant: v.key }).catch(
                          (err) => errorToast(err),
                        );
                      }}>folder</button>`
                    : null
                }</span></td>
            </tr>
`;
        })}
      </tbody>
    </table>`;
}

const fmt = (ms) =>
  `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, "0")}`;
const QA_LABEL = {
  pass: "QA passed",
  blocked: "QA stopped it",
  confirmed: "QA passed (confirmed)",
  error: "QA failed to run",
};

function QaItemRow({ r, it, onSeek, reload, fixes }) {
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState("");
  const [err, setErr] = useState(null);
  const confirmIt = async () => {
    try {
      await post("/api/render-qa-confirm", {
        version: r.version,
        id: it.id,
        reason,
      });
      setConfirming(false);
      reload();
    } catch (e) {
      setErr(e.message);
    }
  };
  return html`<li class=${`qa-item ${it.level} ${it.confirmed ? "confirmed" : ""}`}>
    <div class="row">
      ${it.atMs !== undefined ? html`<button class="ds-btn ds-btn--ghost ds-btn--sm time" title="play from here" onClick=${() => onSeek(it.atMs)}>▶ ${fmt(it.atMs)}</button>` : null}
      <span class="qa-msg">${it.message}</span>
    </div>
    ${it.confirmed ? html`<p class="small-text muted">✔ confirmed: “${it.confirmed.reason}”</p>` : null}
    ${it.hard === "integrity" ? html`<p class="small-text muted">A broken file cannot be confirmed: render again.</p>` : null}
    <div class="row qa-item-actions">${fixes ? html`<${FlagChips} id=${it.id} fixes=${fixes} />` : null}
    ${it.hard !== "integrity" && it.level !== "info" ? html`<button class="ds-btn ds-btn--ghost ds-btn--sm" data-act="ignore" onClick=${async () => (await ignoreFinding(r.version, it)) && reload()}>Ignore…</button>` : null}
    </div>
    ${
      it.hard === "redaction" && !it.confirmed
        ? confirming
          ? html`<div class="qa-confirm"><p class="small-text">A redaction that leaks should be fixed (move or add it in Annotations, then render again). Only as a last resort, with a reason:</p><div class="row"><input class="note" placeholder="why is it fine? (required)" value=${reason} onInput=${(e) => setReason(e.target.value)} /><button class="ds-btn ds-btn--danger" disabled=${reason.trim().length < 3} onClick=${confirmIt}>Export anyway</button><button class="ds-btn ds-btn--ghost" onClick=${() => setConfirming(false)}>Cancel</button>${err ? html`<span class="error small-text">${err}</span>` : null}</div></div>`
          : html`<button class="ds-btn ds-btn--ghost ds-btn--sm" onClick=${() => setConfirming(true)}>Export anyway…</button>`
        : null
    }
  </li>`;
}

function QaSection({ r, onSeek, reload, events }) {
  const fixes = useFixes(r.version, events);
  const [rep, setRep] = useState(null);
  const [busy, setBusy] = useState(false);
  const stamp = r.qa?.ranAt ?? "";
  useEffect(() => {
    if (!r.qa) return;
    api(`/api/render-qa?version=${r.version}`).then(setRep, () => setRep(null));
  }, [stamp, r.qa?.confirmed, r.qa?.ignored, r.qa?.high, r.qa?.warnings]);
  const rerun = async () => {
    setBusy(true);
    try {
      await post("/api/render-qa-run", { version: r.version });
    } catch (e) {
      errorToast(e);
    } finally {
      setBusy(false);
    }
  };
  const items = rep?.report?.items ?? [];
  const status = r.qa?.status;
  // The checks that found nothing, in plain words. Only said when the report exists and the check could run.
  const found = new Set(items.map((i) => i.check));
  const lengthEvaluated = rep?.report?.coverage?.length?.evaluated === true;
  const passed = [
    ["values", "Every narrated value is on the page"],
    ["footage", "No error message or console error in the footage that is used"],
    ["drift", "The narration lands on its moments"],
    ["media", "No frozen, black or silent stretches"],
    ["annotations", "Annotations and redactions are in place"],
    ...(lengthEvaluated ? [["length", "Rendered length fits the brief's target budget"]] : []),
  ]
    .filter(([c]) => !found.has(c))
    .map(([check, text]) => ({ check, text }));
  const by = (lvl) => items.filter((i) => i.level === lvl && !i.ignored);
  const leftAlone = items.filter((i) => i.ignored);
  const row = (it) =>
    html`<${QaItemRow} key=${it.id} r=${r} it=${it} onSeek=${onSeek} reload=${reload} fixes=${fixes} />`;
  return html`<div class=${`qa-section ${status ?? "none"}`}>
    <div class="row">
      <b>${status ? QA_LABEL[status] : "QA not run"}</b>
      ${r.qa && status !== "error" ? html`<span class="muted small-text">${r.qa.blocking} hard stop${r.qa.blocking === 1 ? "" : "s"}${r.qa.confirmed ? ` (${r.qa.confirmed} confirmed)` : ""} · ${r.qa.high ?? 0} need${(r.qa.high ?? 0) === 1 ? "s" : ""} your eyes · ${r.qa.warnings - (r.qa.high ?? 0)} other warning${r.qa.warnings - (r.qa.high ?? 0) === 1 ? "" : "s"} · ${r.qa.info} info${rep?.report && !rep.report.whisper ? " · sync not checked (no Whisper)" : ""}${rep?.report?.coverage?.anchors ? ` · sync measured at ${rep.report.coverage.anchors.measured} of ${rep.report.coverage.anchors.total} anchors` : ""}</span>` : null}
      ${status === "error" ? html`<span class="small-text error">${r.qa.error}</span>` : null}
      <span class="grow"></span>
      ${r.qa ? html`<button class="ds-btn ds-btn--ghost" onClick=${() => openChecks({ stage: "render", version: r.version })}>All checks…</button>` : null}
      <button class="ds-btn ds-btn--ghost" disabled=${busy} onClick=${rerun}>${r.qa ? "Re-run QA" : "Run QA"}</button>
    </div>
    <${FlagToolbar} items=${items.filter((i) => !i.ignored)} fixes=${fixes} />
    ${by("blocking").length ? html`<h4 class="qa-head">Hard stops</h4><ul class="qa-list">${by("blocking").map(row)}</ul>` : null}
    ${
      by("warning").filter((i) => i.high).length
        ? html`<h4 class="qa-head">Needs your eyes</h4><ul class="qa-list">${by("warning")
            .filter((i) => i.high)
            .map(row)}</ul>`
        : null
    }
    ${
      by("warning").filter((i) => !i.high).length
        ? html`<h4 class="qa-head">Worth a look</h4><ul class="qa-list">${by("warning")
            .filter((i) => !i.high)
            .map(row)}</ul>`
        : null
    }
    ${leftAlone.length || (rep?.ignores ?? []).length ? html`<${IgnoredList} items=${leftAlone} ignores=${rep?.ignores ?? []} version=${r.version} reload=${reload} />` : null}
    <${FixesPanel} r=${r} items=${items} fixes=${fixes} />
    ${rep?.report ? html`<ul class="qa-passes">${passed.map((c) => html`<li key=${c.check}><span class="ds-status" data-tone="ok" aria-hidden="true">✓</span> ${c.text}</li>`)}</ul>` : null}
    ${by("info").length ? html`<details><summary class="small-text muted">${by("info").length} info</summary><ul class="qa-list">${by("info").map(row)}</ul></details>` : null}
  </div>`;
}

const qaWord = (r) =>
  r.kind !== "final" || r.status !== "done"
    ? null
    : r.qa
      ? r.qa.status === "blocked"
        ? `QA stopped it: ${r.qa.blocking - r.qa.confirmed} hard stop(s)`
        : r.qa.status === "pass"
          ? "QA passed"
          : r.qa.status === "confirmed"
            ? "QA passed (confirmed)"
            : "QA error"
      : "QA not run";
const bytesOf = (r) => r.variants.reduce((n, v) => n + (v.present ? v.bytes : 0), 0);
const ago = (iso) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m < 1
    ? "just now"
    : m < 60
      ? `${m} min ago`
      : m < 1440
        ? `${Math.round(m / 60)} h ago`
        : `${Math.round(m / 1440)} d ago`;
};
const runTone = (r) =>
  r.status === "running"
    ? ["info", "…"]
    : r.status !== "done"
      ? ["err", "!"]
      : r.kind === "final" && r.qa?.status === "blocked"
        ? ["err", "!"]
        : r.accepted
          ? ["ok", "✓"]
          : r.deleted || r.pruned
            ? ["", "○"]
            : ["", "▶"];

/** A section of the inspector with its state in the header; open by default where it matters. */
function RunSection({ title, state, tone, open = true, children }) {
  return html`<details class="ds-section" open=${open}>
    <summary><strong>${title}</strong>${state ? html` <span class="ds-badge" data-tone=${tone ?? "neutral"}>${state}</span>` : null}</summary>
    <div class="ds-section-body">${children}</div>
  </details>`;
}

/** The selected run, in the order of the decision: what it is, QA (it gates approval), the variants and player, files. */
/**
 * Download ▾ in the decision bar: what is playing (the video, its transcript, poster and callouts), everything
 * of the variant as one zip, and its folder.
 */
function DownloadMenu({ r, rows, cur, buildingVariants, onBuildInteractive }) {
  const [busy, setBusy] = useState(false);
  const row = rows.find((x) => x.key === cur?.row);
  if (!cur || !row?.v.present) return null;
  const v = row.v;
  const close = (e) => e.currentTarget.closest("details")?.removeAttribute("open");
  const href = (rel) => media("project", join(v.dir, rel));
  const files = [
    ["Video (mp4)", cur.file],
    ["Transcript (vtt)", cur.vtt],
    ["Callouts (srt)", row.extras.find(([l]) => l === "callouts")?.[1]],
    ["Poster", row.poster],
  ].filter(([, rel]) => rel);
  const main = !row.key.endsWith("#sub");
  const f = v.files ?? {};
  const info = interactiveArtifacts(r, v);
  const intBusy = !!buildingVariants?.[v.key];
  return html`<details class="ds-menu ds-menu--btn ds-menu--up render-download" onKeyDown=${(e) => e.key === "Escape" && e.currentTarget.removeAttribute("open")}>
    <summary data-act="download">Download</summary>
    <ul>
      <li class="ds-menu-head ds-xs ds-muted">${cur.label}</li>
      ${files.map(([label, rel]) => html`<li key=${label}><a href=${href(rel)} download=${fileName(rel)} onClick=${close}>${label} <span class="ds-muted ds-xs">${fileName(rel)}</span></a></li>`)}
      ${
        main && info.eligible
          ? html`
            <li class="ds-menu-head ds-xs ds-muted">Interactive HTML walkthrough</li>
            ${info.hasBundle ? html`<li><a href=${info.bundleHref} target="_blank" rel="noopener noreferrer" data-act="menu-open-bundle" onClick=${close}>Open interactive showcase</a></li>` : null}
            ${info.hasZip ? html`<li><a href=${info.zipHref} download=${fileName(f.interactiveZip)} data-act="menu-dl-zip" onClick=${close}>Download showcase bundle <span class="ds-muted ds-xs">.zip</span></a></li>` : null}
            ${info.hasStandalone ? html`<li><a href=${info.standaloneHref} target="_blank" rel="noopener noreferrer" data-act="menu-open-standalone" onClick=${close}>Open standalone HTML</a></li>` : null}
            ${info.hasStandalone ? html`<li><a href=${info.standaloneDlHref} download data-act="menu-dl-standalone" onClick=${close}>Download standalone HTML <span class="ds-muted ds-xs">no MP4</span></a></li>` : null}
            <li><button type="button" data-act="menu-build-interactive" data-variant=${v.key} disabled=${intBusy} onClick=${(
              e,
            ) => {
              close(e);
              if (!intBusy) onBuildInteractive?.(v, "both");
            }}>${intBusy ? "Building interactive…" : info.hasAll ? "Rebuild interactive walkthrough" : "Build interactive walkthrough"}</button></li>
          `
          : null
      }
      ${
        main
          ? html`<li><button type="button" data-act="download-zip" disabled=${busy} onClick=${async (
              e,
            ) => {
              close(e);
              setBusy(true);
              try {
                await zipDownload(r, v);
              } catch (err) {
                errorToast(err);
              } finally {
                setBusy(false);
              }
            }}>Video & companion files (zip)</button></li>
            <li><button type="button" data-act="open-folder" onClick=${(e) => {
              close(e);
              post("/api/render-open", { version: r.version, variant: v.key }).catch((err) =>
                errorToast(err),
              );
            }}>Open its folder</button></li>`
          : null
      }
    </ul>
  </details>`;
}

function RunInspector({ r, row, events, viewed, reload, allRuns = [], onSelect }) {
  const [seek, setSeek] = useState(null);
  const [sel, setSel] = useState(null);
  const [buildingVariants, setBuildingVariants] = useState({});
  const rows = flavorRows(r);
  const cur = currentOf(rows, sel);
  const buildInteractiveVariant = async (v, mode = "both") => {
    const key = v.key;
    if (buildingVariants[key]) return;
    setBuildingVariants((prev) => ({ ...prev, [key]: true }));
    try {
      await post("/api/render-interactive", { version: r.version, variant: key, mode });
      toast(`Interactive walkthrough (${mode}) built for ${key}`, { kind: "ok" });
      reload?.();
    } catch (err) {
      errorToast(err);
    } finally {
      setBuildingVariants((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };
  const del = async () => {
    const size = mb(r.variants.reduce((n, v) => n + (v.present ? v.bytes : 0), 0));
    if (
      !(await confirmAsk({
        title: `Delete the files of ${r.kind} render v${r.version}?`,
        text: `${size} will be removed. The record stays in the history.`,
        confirmLabel: "Delete files",
        danger: true,
      }))
    )
      return;
    let confirmAccepted = false;
    if (r.accepted) {
      if (
        !(await confirmAsk({
          title: "Delete the approved deliverable?",
          text: `Render v${r.version} is the APPROVED deliverable. Delete its files anyway?`,
          confirmLabel: "Delete anyway",
          danger: true,
        }))
      )
        return;
      confirmAccepted = true;
    }
    try {
      await post("/api/render-delete", { version: r.version, confirmAccepted });
      reload();
    } catch (e) {
      errorToast(e);
    }
  };
  const o = r.options;
  const types =
    o.annotationTypes === "all"
      ? "all annotations"
      : o.annotationTypes.length
        ? `only ${o.annotationTypes.join(", ")}`
        : "none included";
  const gone = r.deleted || r.pruned;
  const qa = qaWord(r);
  const warnings = r.variants.flatMap((v) => (v.warnings ?? []).map((w) => `${v.key}: ${w}`));
  const finalDone = r.kind === "final" && r.status === "done" && !gone;
  const consequence = gone
    ? `The files are ${r.deleted ? "deleted" : "pruned"}; render again to watch.`
    : r.status === "running"
      ? "This render is still running."
      : r.kind === "draft"
        ? "A draft is for checking: it can't be approved. Render a final once the annotations are approved."
        : r.accepted
          ? "This final is the delivered version."
          : "Approving makes this final the delivered version: it is shown first and goes on the production line.";
  const qaTone =
    r.qa?.status === "blocked" || r.qa?.status === "error" ? "err" : r.qa ? "ok" : "warn";
  return html`<div class="ds-stack ds-inspector" id=${`render-${r.version}`} data-version=${r.version}>
    <div class="ds-row-flex render-hero-head">
      <h2>${r.kind === "final" ? "Final" : "Draft"} render v${r.version}</h2>
      ${
        allRuns.length > 1 && onSelect
          ? html`<select class="ds-select ds-select--sm render-pick" data-act="pick-render" aria-label="Switch render" value=${String(r.version)} onChange=${(e) => onSelect(Number(e.target.value))}>
              ${allRuns.map((x) => html`<option key=${x.version} value=${String(x.version)}>${runOptionLabel(x)}</option>`)}
            </select>`
          : null
      }
      ${r.kind === "draft" && r.basedOn.annotations === undefined ? html`<span class="ds-badge" data-tone="info" title="Made by the voice step, before there are annotations: the annotated draft and the final come later.">no annotations</span>` : null}
      ${r.status !== "done" ? html`<span class="ds-badge" data-tone=${r.status === "running" ? "info" : "err"}>${r.status}</span>` : null}
      ${r.accepted ? html`<span class="ds-badge" data-tone="ok"><span class="ds-badge-ico" aria-hidden="true">✓</span>Approved · deliverable</span>` : null}
      ${row?.inLine && !r.accepted ? html`<span class="ds-badge" data-tone="accent"><span class="ds-badge-ico" aria-hidden="true">▶</span>In production line</span>` : null}
      ${gone ? html`<span class="ds-badge" data-tone="warn"><span class="ds-badge-ico" aria-hidden="true">!</span>${r.deleted ? `Files deleted ${when(r.deleted)}` : "Files pruned"}</span>` : null}
    </div>
    <p class="ds-small ds-muted">${r.basedOn.annotations !== undefined ? `annotations v${r.basedOn.annotations}${r.fromDraft ? " (unsaved changes)" : ""}` : "no annotations"} · ${types}${o.subtitles ? " · subtitles" : ""}${o.logoBug ? "" : " · no logo"} · edit v${r.timeline} · ${r.size.width}×${r.size.height} · ${when(r.createdAt)} · by ${r.by}${r.overrides ? ` · legacy timing fixes: ${r.overrides.shifts} shift(s) from render v${r.overrides.fromRender}` : ""}</p>
    ${r.error ? html`<p class="ds-small" style="color: var(--status-err)">${r.error}</p>` : null}
    <div class=${`render-detail-grid${finalDone ? "" : " solo"}`}>
      ${
        r.variants.length
          ? html`<div class="render-player-col"><div class="render-player-pin" data-pin="player"><${FlavorPlayer} r=${r} seek=${seek} rows=${rows} sel=${sel} setSel=${setSel} cur=${cur} /></div></div>`
          : null
      }
      ${finalDone ? html`<${RunSection} title="Quality check" state=${qa} tone=${qaTone}><${QaSection} r=${r} onSeek=${(t) => setSeek({ t, n: Date.now() })} reload=${reload} events=${events} /></${RunSection}>` : null}
    </div>
    ${r.variants.length ? html`<${RunSection} title="Variants" state=${`${r.variants.length} variant${r.variants.length === 1 ? "" : "s"} · ${mb(bytesOf(r))}`} open=${r.variants.length > 1}><${FlavorVariants} r=${r} rows=${rows} setSel=${setSel} cur=${cur} buildingVariants=${buildingVariants} onBuildInteractive=${buildInteractiveVariant} /></${RunSection}>` : null}
    ${warnings.length ? html`<${RunSection} title="Warnings" state=${String(warnings.length)} tone="warn" open=${false}><ul class="ds-small">${warnings.map((w) => html`<li>${w}</li>`)}</ul></${RunSection}>` : null}
    <div class="ds-actionbar render-actionbar">
      <span class="ds-small ds-muted render-consequence" data-consequence>${consequence}</span>
      <span class="ds-grow"></span>
      <a class="ds-btn ds-btn--ghost show-in-map" href=${formatRoute({ screen: "map", query: { sel: `render:${r.version}`, focus: "1" } })}>Show in map</a>
      ${!gone && r.status !== "running" ? html`<${DownloadMenu} r=${r} rows=${rows} cur=${cur} buildingVariants=${buildingVariants} onBuildInteractive=${buildInteractiveVariant} />` : null}
      ${!gone && r.status !== "running" ? html`<button class="ds-btn ds-btn--danger" type="button" data-act="delete-files" onClick=${del}>Delete files…</button>` : null}
      ${finalDone ? html`<${VersionActions} stage="render" row=${row} events=${events} eager=${false} knownWhy=${r.accepted ? "" : (r.qaBlocker ?? "")} label=${`final render v${r.version}`} onDone=${reload} />` : null}
    </div>
  </div>`;
}

/** How a run stands in QA, as a short badge for the runs table. */
function qaCell(r) {
  if (r.kind !== "final" || r.status !== "done" || r.deleted || r.pruned) return null;
  const q = r.qa;
  const [tone, ico, word] = !q
    ? ["warn", "", "Not checked"]
    : q.status === "blocked"
      ? ["err", "!", `${q.blocking - q.confirmed} hard stop(s)`]
      : q.status === "pass"
        ? ["ok", "✓", q.high ? `Passed · ${q.high} to look at` : "Passed"]
        : q.status === "confirmed"
          ? ["ok", "✓", "Passed (confirmed)"]
          : ["err", "!", "QA error"];
  return html`<span class="ds-badge" data-tone=${tone}>${ico ? html`<span class="ds-badge-ico" aria-hidden="true">${ico}</span>` : null}${word}</span>`;
}

const basedOnWord = (r) =>
  r.basedOn.annotations !== undefined
    ? `annotations v${r.basedOn.annotations}${r.fromDraft ? " (unsaved)" : ""}`
    : r.kind === "draft"
      ? "" // the badge next to its name says it
      : "no annotations";

export function Render({ events }) {
  const hist = useHistory("render", events);
  const routeVersion = useRouteVersion("render");
  const [, go] = useHashRoute();
  const { data, error, reload } = useApi(
    "/api/renders",
    events,
    /^(render|edit|annotations|stage|line|project|brand)\./,
  );
  const [kind, setKind] = useState("all");
  const [showGone, setShowGone] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [storybookOpen, setStorybookOpen] = useState(false);
  const [draftsOpen, setDraftsOpen] = useState(false);
  const [quickBusy, setQuickBusy] = useState(false);
  if (error) return html`<section class="card error">${error}</section>`;
  if (!data) return html`<section class="card muted">loading…</section>`;
  if (!data.project) return html`<section class="card muted">No active project.</section>`;
  const finals = data.renders.filter((r) => r.kind === "final");
  const drafts = data.renders.filter((r) => r.kind === "draft");
  const goneDraft = (r) => r.kind === "draft" && (r.deleted || r.pruned) && !r.accepted;
  const problem = (r) =>
    r.kind === "final" && (r.qa?.status === "blocked" || r.qa?.status === "error");
  const pool = data.renders.filter((r) =>
    kind === "all" ? true : kind === "problems" ? problem(r) : r.kind === kind.slice(0, -1),
  );
  const older = pool.filter(goneDraft);
  // the delivered final first, then the other finals, then the drafts: what you hand over comes before what you checked with
  const allOrdered = [
    ...data.renders.filter((r) => r.accepted),
    ...data.renders.filter((r) => !r.accepted && r.kind === "final"),
    ...data.renders.filter((r) => !r.accepted && r.kind === "draft"),
  ];
  const ordered = [
    ...pool.filter((r) => r.accepted),
    ...pool.filter((r) => !r.accepted && r.kind === "final"),
    ...pool.filter((r) => !r.accepted && r.kind === "draft"),
  ].filter((r) => showGone || !goneDraft(r));
  const current = data.renders.find((r) => r.version === routeVersion) ?? ordered[0] ?? null;
  const select = (v) => go({ screen: "render", version: v }, { replace: true });
  const rowOf = (r) => hist.data?.rows?.find((x) => x.version === r.version);
  // finals are the list; drafts sit under one line you can open, unless you are looking for them
  const foldDrafts = kind === "all" && ordered.some((r) => r.kind === "final");
  const draftRows = ordered.filter((r) => r.kind === "draft");
  const draftsShown = !foldDrafts || draftsOpen || current?.kind === "draft";
  const rows = ordered.filter((r) => r.kind === "final" || draftsShown);
  const running = data.job?.status === "running";
  const progress = events.filter((e) => e.type === "render.progress").at(-1);
  const intEv = latestInteractiveEvent(events, data.project);
  const intRunning = intEv?.type === "interactive.progress";
  const quick = quickRenderPlan(data);
  const startQuick = async () => {
    if (running || quickBusy || quick.disabled) return;
    setQuickBusy(true);
    try {
      await post("/api/render", quick.body);
      toast(`${quick.summary} started`, { kind: "ok" });
      reload();
    } catch (e) {
      errorToast(e, quick.kind);
    } finally {
      setQuickBusy(false);
    }
  };
  const runRow = (r) => {
    const [tone, icon] = runTone(r);
    const gone = r.deleted || r.pruned;
    const rr = rowOf(r);
    return html`<li key=${r.version}><button class="ds-item ds-run" type="button" data-key=${r.version} aria-current=${current?.version === r.version ? "true" : undefined} onClick=${() => select(r.version)}>
      <span class="ds-status" data-tone=${tone || undefined} aria-hidden="true">${icon}</span>
      <span class="run-name"><span class="ds-item-title">${r.kind === "final" ? "Final" : "Draft"} v${r.version}</span>${r.kind === "draft" && r.basedOn.annotations === undefined ? html` <span class="ds-badge" data-tone="info" title="Made by the voice step, before there are annotations: the annotated draft and the final come later.">no annotations</span>` : null}
        <span class="ds-row-flex run-badges">${r.accepted ? html`<span class="ds-badge" data-tone="ok"><span class="ds-badge-ico" aria-hidden="true">✓</span>Approved</span>` : rr?.inLine ? html`<span class="ds-badge" data-tone="accent"><span class="ds-badge-ico" aria-hidden="true">▶</span>In production line</span>` : null}</span></span>
      <span class="run-based ds-small">${basedOnWord(r)}</span>
      <span class="run-qa">${qaCell(r) ?? (r.status !== "done" ? html`<span class="ds-badge" data-tone=${r.status === "running" ? "info" : "err"}>${r.status}</span>` : null)}</span>
      <span class="run-size ds-small">${gone ? html`<span class="ds-badge" data-tone="warn"><span class="ds-badge-ico" aria-hidden="true">!</span>${r.deleted ? "Files deleted" : "Files pruned"}</span>` : mb(bytesOf(r))}</span>
      <span class="run-when ds-small ds-muted">${ago(r.createdAt)}</span>
    </button></li>`;
  };
  return html`
    <${StageSummary} stage="render" noVersions=${true} compact=${true} row=${routeVersion !== null && !current ? null : current ? rowOf(current) : null} rows=${hist.data?.rows}
      viewed=${routeVersion !== null && !data.renders.some((r) => r.version === routeVersion) ? routeVersion : (current?.version ?? null)} onUse=${(v) => runVersionAction({ stage: "render", version: v, intent: "use" }).then(reload)}
      meta=${html`<span>${finals.length} final · ${drafts.length} draft render(s)</span>`}>
      <span class="ds-row-flex render-head-actions">
        <button class="ds-btn ds-btn--primary" type="button" data-act="quick-render" disabled=${running || quickBusy || quick.disabled}
          title=${quick.blockedFinalWhy ? `${quick.summary} (final blocked: ${quick.blockedFinalWhy})` : `${quick.summary} — background engine job from Config (no LLM, no TTS)`}
          onClick=${startQuick}>${running ? "Rendering…" : quick.label}</button>
        <button class="ds-btn" type="button" data-act="new-render" aria-haspopup="dialog" aria-expanded=${newOpen} onClick=${() => setNewOpen(true)}>Custom render…</button>
        <button class="ds-btn ds-btn--ghost" type="button" data-act="open-storybook" aria-haspopup="dialog" onClick=${() => setStorybookOpen(true)}>Storybook…</button>
      </span>
    </${StageSummary}>
    ${
      running
        ? html`<div class="ds-notice" role="status" data-tone="info" data-render-running><span class="ds-status" data-tone="info" aria-hidden="true">◔</span><div class="ds-grow">🎞 ${progress?.data?.label ?? "rendering…"}</div><button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" onClick=${() => post("/api/render-cancel", {})}>Cancel</button></div>`
        : null
    }
    ${
      intRunning
        ? html`<div class="ds-notice" role="status" data-tone="info" data-interactive-running><span class="ds-status" data-tone="info" aria-hidden="true">◔</span><div class="ds-grow">🌐 ${intEv?.data?.message ?? intEv?.data?.label ?? "building interactive walkthrough…"}</div></div>`
        : null
    }
    ${data.job?.status === "failed" ? html`<div class="ds-notice" role="alert" data-tone="err"><span class="ds-status" data-tone="err" aria-hidden="true">!</span><div>Last render failed: ${data.job.error}</div></div>` : null}
    ${
      newOpen
        ? html`<${Modal} title="Custom render" size="large" onClose=${() => setNewOpen(false)}>
            <div id="new-render"><${NewRender} data=${data} events=${events} onStarted=${reload} /></div>
          </${Modal}>`
        : null
    }
    ${
      storybookOpen
        ? html`<${StorybookExportModal} onClose=${() => setStorybookOpen(false)} />`
        : null
    }
    ${data.renders.length ? null : html`<section class="card ds-stack"><p class="muted">No renders yet. Every sync edit makes a draft; use <strong>${quick.label}</strong> above for the configured defaults, or <strong>Custom render…</strong> to pick Draft/Final, brands, subtitles, or annotation types.</p>${quick.blockedFinalWhy ? html`<p class="ds-small ds-muted">Final render: ${quick.blockedFinalWhy}</p>` : null}</section>`}
    ${
      data.renders.length
        ? html`<div class="ds-root ds-stack ds-runs-wrap">
        <section class="ds-run-detail" aria-label="Selected render">
          ${current ? html`<${RunInspector} key=${current.version} r=${current} row=${rowOf(current)} events=${events} viewed=${current.version === routeVersion} reload=${reload} allRuns=${allOrdered} onSelect=${select} />` : html`<p class="ds-small ds-muted" style="padding: var(--space-4)">Select a render below.</p>`}
        </section>
        <section class="ds-runs" aria-label="All renders">
          <div class="ds-list-head">
            <span><strong style="color: var(--text-strong)">All renders</strong> <span class="ds-muted">${data.renders.length} · ${finals.length} final · ${drafts.length} draft</span></span>
            <span class="ds-row-flex">
              ${[
                ["all", "All"],
                ["finals", "Finals"],
                ["drafts", "Drafts"],
                ["problems", "QA problems"],
              ].map(
                ([k, l]) =>
                  html`<button class="ds-chip" type="button" key=${k} data-kind=${k} aria-pressed=${kind === k} onClick=${() => setKind(k)}>${l}</button>`,
              )}
            </span>
          </div>
          <div class="ds-run-head" aria-hidden="true"><span></span><span>Run</span><span>Based on</span><span>QA</span><span class="run-size">Files</span><span class="run-when">Created</span></div>
          <ul class="ds-list ds-runs-list">
            ${rows.map(runRow)}
            ${rows.length === 0 ? html`<li class="ds-small ds-muted" style="padding: var(--space-3) var(--space-4)">${kind === "problems" ? "No final has QA problems." : "Nothing here."}</li>` : null}
            ${
              foldDrafts && draftRows.length
                ? html`<li><button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="toggle-drafts" aria-expanded=${draftsShown} onClick=${() => setDraftsOpen(!draftsShown)}>${draftsShown ? "▾" : "▸"} ${draftRows.length} draft render${draftRows.length === 1 ? "" : "s"} · only the newest ${data.defaults.keepDrafts} keep files</button></li>`
                : null
            }
            ${older.length && !showGone ? html`<li><button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="show-older" onClick=${() => setShowGone(true)}>${older.length} older draft${older.length === 1 ? "" : "s"} without files</button></li>` : null}
          </ul>
        </section>
    </div>`
        : null
    }
    ${
      data.legacy.length
        ? html`<details class="card legacy">
          <summary><h3>Legacy renders</h3> <span class="muted small-text">from before the Render stage (out/edit-vN/)</span></summary>
          ${data.legacy.map(
            (l) => html`<div class="variant">
              <div class="row"><b>edit v${l.edit} · ${l.variant}</b><span class="muted small-text">${mb(l.bytes)}</span><span class="grow"></span>
                <button class="ds-btn ds-btn--ghost" onClick=${() => post("/api/render-open", { dir: l.dir }).catch((e) => errorToast(e))}>Open folder</button></div>
              <video class="render-video" controls preload="none" src=${media("project", join(l.dir, l.full))}></video>
            </div>`,
          )}
        </details>`
        : null
    }`;
}
