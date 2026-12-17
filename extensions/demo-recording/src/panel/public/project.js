import { html, useEffect, useRef, useState } from "/vendor/preact-htm.module.js";
import { Modal, api, copyText, media, post, useApi, useHashRoute } from "./core.js";
import { CostHint } from "./cost.js";
// demo-recording panel — Project tab (S5 part 5a, D48): the first step.
// Facts (brief fields as a form, saved as a new brief version after a diff),
// Findings (auto / use / ignore, with evidence) and Memory (brief history,
// input log with mark outdated / restore, sources, working line).
// Tool configuration — also project-scope overrides — lives in ⚙ Config.
import { askText, confirmAsk, errorToast, toast } from "./dialog.js";
import { KIND_ICON } from "./discovery-core.js";
import { Discovery } from "./discovery.js";
import { LoginCard } from "./login.js";
import { VoiceInput } from "./voices.js";

const PROJECT_EVENTS =
  /^(brief|input|finding|project|stage|line|storyboard|take|vo|edit|discovery|onboarding|autopilot)\./;

// ---- facts editor building blocks ----

/** One target each (item 22: the budget is one number, the window comes from the tolerances). */
const LENGTH_PRESETS = [60, 120, 180, 300, 600, 900, 1200];
const LEN_MIN = 15;
const LEN_MAX = 1800; // 30 min
const LEN_STEP = 15;

/** Seconds → "45 s", "1:30", "3 min". */
export function fmtSec(sec) {
  if (sec < 60) return `${sec} s`;
  return sec % 60 === 0
    ? `${sec / 60} min`
    : `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

/** [min, max] seconds → a brief value the server parses ("3–5 min", "60–90 s", "2:30–3:30"). */
export function lengthText([lo, hi]) {
  if (lo >= 60 && lo % 60 === 0 && hi % 60 === 0) return `${lo / 60}–${hi / 60} min`;
  if (hi < 120) return `${lo}–${hi} s`;
  const ms = (x) => `${Math.floor(x / 60)}:${String(x % 60).padStart(2, "0")}`;
  return `${ms(lo)}–${ms(hi)}`;
}

/** Parse a brief length value client-side (same rules as the server, enough for the sliders). */
function parseLen(v) {
  if (!v) return null;
  const s = v.toLowerCase();
  const unitMin = /\bmin/.test(s);
  const nums = [...s.matchAll(/(\d+(?::\d{2})?(?:[.,]\d+)?)/g)].map((m) => {
    const t = m[1];
    if (t.includes(":")) {
      const [mm, ss] = t.split(":").map(Number);
      return mm * 60 + ss;
    }
    const n = Number(t.replace(",", "."));
    return unitMin ? n * 60 : n;
  });
  if (!nums.length) return null;
  const a = nums[0];
  const b = nums[1] ?? a;
  return [Math.min(a, b), Math.max(a, b)];
}

function Segmented({ options, value, onChange, title }) {
  return html`<div class="ds-seg" role="group" title=${title ?? ""}>${options.map(
    (o) =>
      html`<button type="button" aria-pressed=${value === o.value} title=${o.title ?? ""} onClick=${() => onChange(o.value)}>${o.label}</button>`,
  )}</div>`;
}

/** A length in seconds → the brief's one-number form ("10 min", "90 s", "2:30"). */
export function targetText(sec) {
  if (sec >= 60 && sec % 60 === 0) return `${sec / 60} min`;
  if (sec < 120) return `${sec} s`;
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

/**
 * The length budget (item 22): ONE target, and the window it gives (the config's tolerances, or your own limits). An old range in the brief shows as its middle; moving
 * the slider writes one number.
 */
function LengthPicker({ value, onChange, def, budget, tolerance }) {
  const parsed = parseLen(value);
  const target = parsed ? Math.round((parsed[0] + parsed[1]) / 2) : null;
  const shown = target ?? (def ? Math.round((def[0] + def[1]) / 2) : 180);
  const fromDefault = target === null;
  const clamp = (x) => Math.max(LEN_MIN, Math.min(LEN_MAX, Math.round(x / LEN_STEP) * LEN_STEP));
  const set = (sec) => onChange(targetText(clamp(sec)));
  // the window of what is on the slider now (not only of what was saved): the tolerance, or your own limit on that side
  const tol = tolerance ?? { underPct: 15, overPct: 10 };
  const floor =
    budget?.source.floor === "limit"
      ? budget.floorSec
      : Math.round(shown * (1 - tol.underPct / 100));
  const ceiling =
    budget?.source.ceiling === "limit"
      ? budget.ceilingSec
      : Math.round(shown * (1 + tol.overPct / 100));
  const win = target !== null || budget ? `${fmtSec(floor)} to ${fmtSec(ceiling)}` : null;
  return html`<div class="length-picker">
    <div class="presets">
      ${LENGTH_PRESETS.map((p) => html`<button type="button" class="ds-chip" aria-pressed=${target === p} onClick=${() => set(p)}>${fmtSec(p)}</button>`)}
      ${def ? html`<button type="button" class="ds-chip" aria-pressed=${fromDefault} title="no length in the brief: use the depth default" onClick=${() => onChange("")}>depth default (${fmtSec(Math.round((def[0] + def[1]) / 2))})</button>` : null}
    </div>
    <div class=${`sliders ${fromDefault ? "from-default" : ""}`}>
      <label>target <input type="range" min=${LEN_MIN} max=${LEN_MAX} step=${LEN_STEP} value=${shown}
        onInput=${(e) => set(Number(e.target.value))} /><output>${fmtSec(shown)}</output></label>
    </div>
    <small class="muted" data-length-window>${fromDefault ? (def ? "using the depth default: pick a target to set your own" : "not set: pick a target") : `the final video should be ${fmtSec(shown)}`}${win ? `; it fits from ${win}` : ""}${budget && budget.source.floor !== "limit" && budget.source.ceiling !== "limit" && tolerance ? ` (−${tolerance.underPct} % / +${tolerance.overPct} %, Config: length.*)` : ""}</small>
  </div>`;
}

function UrlList({ value, onChange }) {
  const urls = (value ?? "").split(/[\s,]+/).filter(Boolean);
  const [draft, setDraft] = useState("");
  const write = (list) => onChange(list.join(" "));
  const add = () => {
    const u = draft.trim();
    if (!u) return;
    write([...urls, u]);
    setDraft("");
  };
  return html`<div class="url-list">
    ${
      urls.length
        ? html`<ul>${urls.map(
            (u, i) => html`<li key=${`${i}-${u}`}>
        <input type="url" value=${u} onChange=${(e) => write(urls.map((x, j) => (j === i ? e.target.value.trim() : x)).filter(Boolean))} />
        <button type="button" class="ds-btn ds-btn--ghost" title="remove" onClick=${() => write(urls.filter((_, j) => j !== i))}>✕</button>
      </li>`,
          )}</ul>`
        : html`<p class="muted small-text">no extra URLs</p>`
    }
    <div class="url-add">
      <input type="url" placeholder="https://… (admin, docs, a second app)" value=${draft} onInput=${(e) => setDraft(e.target.value)} onKeyDown=${(e) => e.key === "Enter" && add()} />
      <button type="button" disabled=${!draft.trim()} onClick=${add}>+ add</button>
    </div>
  </div>`;
}

function Field({ label, hint, children, counter, fact }) {
  return html`<label class="field" data-fact=${fact}><span class="field-label">${label}${counter ? html`<span class=${`counter ${counter.over ? "over" : ""}`}>${counter.text}</span>` : null}</span>${children}${hint ? html`<small class="muted">${hint}</small>` : null}</label>`;
}

const fmtBytes = (b) =>
  b === undefined || b === null
    ? ""
    : b < 1024
      ? `${b} B`
      : b < 1024 * 1024
        ? `${(b / 1024).toFixed(1)} KB`
        : `${(b / (1024 * 1024)).toFixed(1)} MB`;

const encodeRelPath = (p) =>
  String(p)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");

/** Popup modal previewing any linked project resource (`brief.md`, `context/*` text/image, or URL). */
function ResourcePreviewModal({ project, resource, onClose }) {
  const [state, setState] = useState({ loading: false, data: null, error: null });
  const [imgErr, setImgErr] = useState(false);
  useEffect(() => {
    setImgErr(false);
    if (
      !resource ||
      resource.kind !== "file" ||
      resource.missing ||
      resource.previewable === "external-file"
    ) {
      setState({ loading: false, data: null, error: null });
      return undefined;
    }
    let cancelled = false;
    setState({ loading: true, data: null, error: null });
    const q = `path=${encodeURIComponent(resource.ref)}${project ? `&project=${encodeURIComponent(project)}` : ""}`;
    api(`/api/resource?${q}`)
      .then((d) => !cancelled && setState({ loading: false, data: d, error: null }))
      .catch((e) => !cancelled && setState({ loading: false, data: null, error: e.message }));
    return () => {
      cancelled = true;
    };
  }, [project, resource?.id]);

  if (!resource) return null;
  const copy = async (text, what) => {
    const ok = await copyText(text);
    if (ok) toast(`Copied ${what}`, { kind: "ok" });
    else toast(`Could not copy ${what} to clipboard`, { kind: "error" });
  };
  const notes = resource.notes ?? [];
  return html`<${Modal} title=${resource.label || resource.ref} size="large" onClose=${onClose}>
    <div class="ds-stack" data-resource-modal=${resource.ref}>
      <div class="ds-row-flex">
        <span class="mono ds-small">${resource.ref}</span>
        ${resource.bytes !== undefined ? html`<span class="ds-badge" data-tone="neutral">${fmtBytes(resource.bytes)}</span>` : null}
        ${(resource.sources ?? []).map((s) => html`<span key=${s} class="ds-badge" data-tone="info">${s}</span>`)}
        <span class="ds-grow"></span>
        ${
          resource.kind === "url"
            ? html`
                <button class="ds-btn ds-btn--sm" type="button" onClick=${() => copy(resource.ref, "URL")}>Copy URL</button>
                <a class="ds-btn ds-btn--primary ds-btn--sm" href=${resource.ref} target="_blank" rel="noopener noreferrer">Open link ↗</a>
              `
            : state.data?.kind === "text"
              ? html`<button class="ds-btn ds-btn--sm" type="button" data-act="copy-resource" onClick=${() => copy(state.data.content, resource.ref)}>Copy text</button>`
              : null
        }
      </div>
      ${
        notes.length
          ? html`<ul class="ds-small ds-muted" style="margin:0;padding-inline-start:var(--space-5)">
              ${notes.map((n, i) => html`<li key=${`${n.input}-${i}`}><code>${n.input}</code> — ${n.text}</li>`)}
            </ul>`
          : null
      }
      ${
        resource.kind === "url"
          ? html`<p class="ds-small ds-muted">External link referenced by this project. Open it in a new browser tab or copy the address above.</p>`
          : resource.previewable === "external-file"
            ? html`<p class="ds-small ds-muted">Referenced project path outside <code>context/</code> — inline preview is restricted to <code>brief.md</code> and files under <code>context/</code>.</p>`
            : resource.missing
              ? html`<p class="ds-notice" data-tone="warn">Referenced in the brief or inputs, but this file is not present on disk under <code>${resource.ref}</code>.</p>`
              : state.loading
                ? html`<p class="ds-small ds-muted">Loading preview…</p>`
                : state.error
                  ? html`<p class="ds-notice" data-tone="err">${state.error}</p>`
                  : state.data?.kind === "image"
                    ? imgErr
                      ? html`<p class="ds-notice" data-tone="err">Could not load image preview for <code>${state.data.mediaPath}</code>.</p>`
                      : html`<img src=${media("project", encodeRelPath(state.data.mediaPath))} alt=${resource.label} onError=${() => setImgErr(true)} style="max-inline-size:100%;max-block-size:70vh;object-fit:contain;border-radius:var(--radius-md)" />`
                    : state.data?.kind === "text"
                      ? html`
                          ${state.data.truncated ? html`<p class="ds-small ds-muted">Showing the first 256 KB of ${fmtBytes(state.data.bytes)}.</p>` : null}
                          <pre class="brief-text" data-resource-content style="max-block-size:65vh;overflow:auto;white-space:pre-wrap">${state.data.content}</pre>
                        `
                      : state.data?.kind === "binary"
                        ? html`<p class="ds-small ds-muted">Binary file (${state.data.ext || "unknown"}, ${fmtBytes(state.data.bytes)}) — inline text preview is unavailable.</p>`
                        : null
      }
    </div>
  </${Modal}>`;
}

/** Unified clickable list of all linked project resources (`context/` files, brief links, source refs). */
function LinkedResourcesList({ resources, onPreview }) {
  const list = resources ?? [];
  if (!list.length) {
    return html`<p class="muted small-text">No linked resources yet. Put files under <code>context/</code> or cite links/files in <code>brief.md</code> or chat.</p>`;
  }
  return html`<ul class="sources" data-linked-resources>
    ${list.map(
      (r) => html`<li key=${r.id} class="ds-row-flex" style="gap:var(--space-2)">
        <span class="ds-badge" data-tone=${r.missing ? "warn" : r.kind === "file" && r.previewable !== "external-file" ? "accent" : "neutral"}>${r.kind === "file" ? (r.missing ? "missing" : r.previewable === "external-file" ? "ref" : r.previewable) : "url"}</span>
        <button class="ds-btn ds-btn--ghost ds-btn--sm mono" type="button" data-act="open-resource" data-resource=${r.ref} onClick=${() => onPreview(r)}>${r.ref}</button>
        ${r.bytes !== undefined ? html`<span class="muted small-text">${fmtBytes(r.bytes)}</span>` : null}
        ${(r.sources ?? []).map((s) => html`<span key=${s} class="ds-badge" data-tone="neutral">${s}</span>`)}
        ${
          r.notes?.length
            ? html`<span class="muted small-text">— ${r.notes[0].text} (${r.notes[0].input}${r.notes.length > 1 ? ` +${r.notes.length - 1} more` : ""})</span>`
            : null
        }
      </li>`,
    )}
  </ul>`;
}

function Facts({ events, focus }) {
  const { data, error, reload } = useApi("/api/project", events, PROJECT_EVENTS);
  const [patch, setPatch] = useState({});
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState(null);
  const [previewResource, setPreviewResource] = useState(null);
  useEffect(() => {
    setPatch({});
    setPreviewResource(null);
  }, [data?.project, data?.briefVersions?.length]);
  // "Set audience" and the like land on the field
  useEffect(() => {
    if (!focus || !data) return;
    document
      .querySelector(
        `[data-fact="${focus}"] input, [data-fact="${focus}"] textarea, [data-fact="${focus}"] select, [data-fact="${focus}"] button`,
      )
      ?.focus();
  }, [focus, !!data]);
  if (error) return html`<section class="card error">${error}</section>`;
  if (!data) return html`<section class="card muted">loading…</section>`;
  if (!data.project)
    return html`<section class="card muted">No active project. Run <code>/demo new</code> or <code>/demo open</code> in pi.</section>`;
  const value = (k) => (patch[k] !== undefined ? patch[k] : (data.facts[k] ?? ""));
  const set = (k, v) => setPatch((p) => ({ ...p, [k]: v }));
  const dirty = Object.keys(patch).length > 0;
  const depth = value("depth");
  const def = data.depthDefaults[depth] ?? null;
  const save = async () => {
    setBusy(true);
    try {
      const plan = await post("/api/project-facts", { patch });
      if (plan.unchanged) return setFlash("nothing changed");
      const ok = await confirmAsk({
        title: "Save the project facts?",
        text: "This writes a new brief version.",
        diff: plan.diff,
        confirmLabel: "Save facts",
      });
      if (!ok) return;
      const r = await post("/api/project-facts", { patch, confirm: true });
      setFlash(`saved as brief v${r.version}`);
      setPatch({});
      reload();
    } catch (e) {
      setFlash(`⚠ ${e.message}`);
    } finally {
      setBusy(false);
      setTimeout(() => setFlash(null), 6000);
    }
  };
  const title = value("title");
  const subtitle = value("subtitle");
  const count = (v, max) => ({ text: `${v.length}/${max}`, over: v.length > max });
  const depthOptions = [
    { value: "", label: "—", title: "not set" },
    ...Object.entries(data.depthDefaults).map(([k, d]) => ({ value: k, label: k, title: d.label })),
  ];
  const stanceOptions = [
    {
      value: "",
      label: def ? "default" : "—",
      title: def ? `use the depth default (${def.stance})` : "not set",
    },
    ...["champion", "evaluator", "teacher"].map((x) => ({ value: x, label: x })),
  ];
  return html`<section class="card facts">
    <div class="row">
      <h2>Project facts</h2>
      <span class="muted small-text">fields of brief.md · ${data.briefVersions.length} version${data.briefVersions.length === 1 ? "" : "s"} · tool settings live under ⚙ Config</span>
      <span class="grow"></span>
      ${flash ? html`<span class="flash">${flash}</span>` : null}
      <button class="ds-btn ds-btn--ghost" type="button" disabled=${busy || !dirty} onClick=${() => setPatch({})}>Reset</button>
      <button class="ds-btn ds-btn--primary" disabled=${busy || !dirty} onClick=${save}>Save facts</button>
    </div>

    <div class="fact-groups">
      <fieldset class="fact-group">
        <legend>Title card</legend>
        <div class="title-preview" aria-label="title card preview">
          ${(title.trim() || data.app.name).toLowerCase() === data.app.name.toLowerCase() ? null : html`<div class="tp-app">${data.app.name}</div>`}
          <div class="tp-rule"></div>
          <div class="tp-title">${title.trim() || data.app.name}</div>
          ${subtitle ? html`<div class="tp-sub">${subtitle}</div>` : null}
        </div>
        <${Field} fact="title" label="Title" counter=${count(title, 60)} hint="large line on the title card">
          <input type="text" value=${title} placeholder="e.g. What KeyCraft gets right" onInput=${(e) => set("title", e.target.value)} />
        </${Field}>
        <${Field} label="Subtitle" counter=${count(subtitle, 90)} hint="optional second line">
          <input type="text" value=${subtitle} placeholder="e.g. and what it makes up" onInput=${(e) => set("subtitle", e.target.value)} />
        </${Field}>
      </fieldset>

      <fieldset class="fact-group">
        <legend>Audience & length</legend>
        <${Field} fact="persona" label="Persona" hint="who watches, what they already know">
          <textarea rows="3" value=${value("persona")} placeholder="e.g. developers evaluating test targets" onInput=${(e) => set("persona", e.target.value)}></textarea>
        </${Field}>
        <${Field} fact="depth" label="Depth" hint=${def ? def.label : "poc · showcase · sales — sets stance and length defaults"}>
          <${Segmented} options=${depthOptions} value=${depth} onChange=${(v) => set("depth", v)} />
        </${Field}>
        <${Field} label="Stance" hint=${!value("stance") && data.effective.stance ? `effective: ${data.effective.stance}${data.effective.stanceFromDepth ? " (depth default)" : ""}` : "the narrator's attitude"}>
          <${Segmented} options=${stanceOptions} value=${value("stance")} onChange=${(v) => set("stance", v)} />
        </${Field}>
        <${Field} fact="voice" label="Voice" hint="an ElevenLabs voice; leave empty to use the Config default">
          <${VoiceInput} value=${value("voice")} onChange=${(v) => set("voice", v)} emptyLabel="Project default (from Config)" />
        </${Field}>
        <${Field} fact="length" label="Target length">
          <${LengthPicker} value=${value("length")} def=${def?.lengthSec ?? null} budget=${data.effective.budget} tolerance=${data.effective.tolerance} onChange=${(v) => set("length", v)} />
        </${Field}>
        <${Field} fact="noShorterThan" label="No shorter than" hint="only when you want a floor other than the tolerance, e.g. 9 min">
          <input type="text" value=${value("noShorterThan")} placeholder="e.g. 9 min" onInput=${(e) => set("noShorterThan", e.target.value)} />
        </${Field}>
        <${Field} fact="noLongerThan" label="No longer than" hint="only when you want a ceiling other than the tolerance, e.g. 12 min">
          <input type="text" value=${value("noLongerThan")} placeholder="e.g. 12 min" onInput=${(e) => set("noLongerThan", e.target.value)} />
        </${Field}>
      </fieldset>

      <fieldset class="fact-group">
        <legend>App & access</legend>
        <${Field} label="App"><span class="readonly">${data.app.name} <span class="muted small-text">(${data.app.slug})</span></span></${Field}>
        <${Field} fact="url" label="App URL" hint="where discovery and recording start">
          <input type="url" value=${value("url")} placeholder="https://…" onInput=${(e) => set("url", e.target.value)} />
        </${Field}>
        <${Field} label="Extra URLs" hint="other entry points the demo may use">
          <${UrlList} value=${value("extraUrls")} onChange=${(v) => set("extraUrls", v)} />
        </${Field}>
        <${Field} label="Login">
          <span class="readonly">${data.login.saved ? html`<span class="badge approved">saved session</span> <span class="muted small-text">${new Date(data.login.savedAt).toLocaleString()} · contents never shown</span>` : html`<span class="muted">no saved session — <code>/demo login ${data.app.slug}</code> (S7)</span>`}</span>
        </${Field}>
      </fieldset>
    </div>

    <fieldset class="fact-group viewer" data-facts="viewer">
      <legend>The viewer</legend>
      <${Field} fact="viewerQuestions" label="Viewer's questions" hint="what they are trying to decide: the intro states it, the outro answers it">
        <textarea rows="2" value=${value("viewerQuestions")} placeholder="e.g. Is this a good implementation of error tracking? Where does it fit next to ours?" onInput=${(e) => set("viewerQuestions", e.target.value)}></textarea>
      </${Field}>
      <${Field} fact="alreadyKnows" label="Already knows" hint="nothing in here gets explained">
        <input type="text" value=${value("alreadyKnows")} placeholder="e.g. APM, error tracking, logs" onInput=${(e) => set("alreadyKnows", e.target.value)} />
      </${Field}>
      <${Field} fact="compareWith" label="Compare with" hint="their own tool or way of working: what each scene is set against">
        <input type="text" value=${value("compareWith")} placeholder="e.g. Datadog Error Tracking" onInput=${(e) => set("compareWith", e.target.value)} />
      </${Field}>
    </fieldset>
    <fieldset class="fact-group goal" data-fact="goal">
      <legend>Goal / key message</legend>
      <textarea rows="4" value=${value("goal")} placeholder="The one thing the viewer should believe afterwards — the demo is built around it." onInput=${(e) => set("goal", e.target.value)}></textarea>
      <small class="muted">Kept on one line in brief.md; a short goal (≤ 60 chars) can also serve as the title card fallback.</small>
    </fieldset>

    <div class="fact-groups">
      <fieldset class="fact-group" data-fact="mustShow">
        <legend>Scope & guardrails</legend>
        <${Field} fact="mustShow" label="Must show" hint="features, flows, or outcomes to cover (line breaks save separated by “; ”)">
          <textarea rows="3" value=${value("mustShow")} placeholder="e.g. end-to-end golden path, configuration tour, PDF export" onInput=${(e) => set("mustShow", e.target.value)}></textarea>
        </${Field}>
        <${Field} fact="mustAvoid" label="Must avoid" hint="broken paths, topics, or claims to leave out (line breaks save separated by “; ”)">
          <textarea rows="2" value=${value("mustAvoid")} placeholder="e.g. unfinished billing tab" onInput=${(e) => set("mustAvoid", e.target.value)}></textarea>
        </${Field}>
        <${Field} fact="language" label="Language" hint="spoken and on-screen language">
          <input type="text" value=${value("language")} placeholder="English" onInput=${(e) => set("language", e.target.value)} />
        </${Field}>
      </fieldset>
    </div>

    <div class="row"><span class="muted small-text">${dirty ? `unsaved: ${Object.keys(patch).join(", ")}` : "no changes"}</span></div>

    ${
      data.prose?.length
        ? html`<div class="ds-stack" data-brief-prose>
            <div class="row">
              <h3>Brief background & notes</h3>
              <span class="muted small-text">${data.prose.length} section${data.prose.length === 1 ? "" : "s"} in brief.md</span>
              <span class="grow"></span>
              <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="open-raw-brief" onClick=${() => setPreviewResource({ id: "file:brief.md", kind: "file", ref: "brief.md", label: "brief.md", previewable: "text", sources: ["brief"] })}>View raw brief.md…</button>
            </div>
            ${data.prose.map(
              (sec) => html`<details key=${sec.heading} class="ds-section" open>
                <summary><strong>${sec.heading}</strong></summary>
                <div class="ds-section-body"><pre class="brief-text" style="white-space:pre-wrap;margin:0">${sec.body}</pre></div>
              </details>`,
            )}
          </div>`
        : html`<div class="row">
            <span class="muted small-text">No extra prose sections in brief.md yet.</span>
            <span class="grow"></span>
            <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="open-raw-brief" onClick=${() => setPreviewResource({ id: "file:brief.md", kind: "file", ref: "brief.md", label: "brief.md", previewable: "text", sources: ["brief"] })}>View raw brief.md…</button>
          </div>`
    }

    <div class="ds-stack" data-brief-resources>
      <div class="row">
        <h3>Linked resources</h3>
        <span class="muted small-text">${data.resources?.length ?? 0} linked · click any item to preview in a popup</span>
      </div>
      <${LinkedResourcesList} resources=${data.resources} onPreview=${setPreviewResource} />
    </div>
    <${ResourcePreviewModal} project=${data.project} resource=${previewResource} onClose=${() => setPreviewResource(null)} />
  </section>`;
}

function evidenceLabel(e) {
  if (e.type === "screen") return `screen ${e.id}`;
  if (e.type === "take") return `${e.take} @${(e.t / 1000).toFixed(1)}s`;
  if (e.type === "url") return e.url;
  return e.path;
}

function Findings({ events }) {
  const { data, error, reload } = useApi("/api/findings", events, PROJECT_EVENTS);
  const [state, setState] = useState("all");
  const [source, setSource] = useState("all");
  // arriving from a discovery report's popup (#/project?group=findings&finding=f-0004): show that one, scrolled into view
  const [route] = useHashRoute();
  const focus = route?.query?.finding ?? null;
  const total = data?.findings.length ?? 0;
  useEffect(() => {
    if (!focus || !total) return;
    setState("all");
    setSource("all");
    requestAnimationFrame(() =>
      document.getElementById(`finding-${focus}`)?.scrollIntoView({ block: "center" }),
    );
  }, [focus, total]);
  if (error) return html`<section class="card error">${error}</section>`;
  if (!data) return html`<section class="card muted">loading…</section>`;
  if (!data.project) return null;
  const list = data.findings.filter(
    (f) => (state === "all" || f.state === state) && (source === "all" || f.source === source),
  );
  const counts = { use: 0, auto: 0, ignore: 0 };
  for (const f of data.findings) counts[f.state]++;
  const mark = async (f, s) => {
    try {
      await post("/api/finding-mark", { id: f.id, state: s });
      reload();
    } catch (e) {
      errorToast(e);
    }
  };
  return html`<section class="card">
    <div class="row"><h2>Findings</h2>
      <span class="muted small-text">${data.findings.length} · use ${counts.use} · auto ${counts.auto} · ignore ${counts.ignore}</span>
      <span class="grow"></span>
      ${["all", "use", "auto", "ignore"].map((s) => html`<button class="ds-chip" aria-pressed=${state === s} onClick=${() => setState(s)}>${s}</button>`)}
      <span class="muted">·</span>
      ${["all", "agent", "engine"].map((s) => html`<button class="ds-chip" aria-pressed=${source === s} onClick=${() => setSource(s)}>${s}</button>`)}
    </div>
    <p class="muted small-text"><b>use</b> = always part of the recording and the narration · <b>auto</b> = the director decides · <b>ignore</b> = never brought up. Agent findings come from discovery and analysis; engine findings are detected (errors, fallbacks, retries, dead time, blocked or state-changing actions, length).</p>
    ${
      list.length
        ? html`<ul class="findings">${list.map(
            (
              f,
            ) => html`<li class=${`finding ${f.state}`} key=${f.id} id=${`finding-${f.id}`} data-focused=${f.id === focus ? "true" : undefined}>
              <span class="f-icon" title=${f.kind}>${KIND_ICON[f.kind] ?? "•"}</span>
              <div class="f-body">
                <div><b>${f.text}</b></div>
                ${f.suggestion ? html`<div class="small-text">→ ${f.suggestion}</div>` : null}
                <div class="muted small-text"><span class="mono">${f.id}</span> · ${f.kind} · ${f.source} · ${f.stage}${f.scene ? ` · ${f.scene}` : ""}${f.evidence.length ? ` · ${f.evidence.slice(0, 3).map(evidenceLabel).join(" · ")}${f.evidence.length > 3 ? ` +${f.evidence.length - 3}` : ""}` : ""}</div>
                ${f.media?.length ? html`<div class="f-media">${f.media.map((m) => html`<img loading="lazy" src=${media(m.kind, m.path)} alt="evidence" />`)}</div>` : null}
              </div>
              <div class="f-state">${["auto", "use", "ignore"].map((s) => html`<button class=${`st ${f.state === s ? `on ${s}` : ""}`} onClick=${() => mark(f, s)}>${s}</button>`)}</div>
            </li>`,
          )}</ul>`
        : html`<p class="muted">${data.findings.length ? "No findings match the filter." : "No findings yet — discovery and recordings add them."}</p>`
    }
  </section>`;
}

function WallTimeCard({ events }) {
  const { data } = useApi(
    "/api/profile",
    events,
    /^(discovery|take|tts|edit|design|render|director|project)\./,
  );
  if (!data?.project) return null;
  const fmt = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  };
  const lt = data.recording?.latestTake;
  return html`<details class="card ds-section" data-walltime-profile>
    <summary><strong>Wall-time profile</strong> <span class="ds-small ds-muted">${data.pipelineMs ? `${fmt(data.pipelineMs)} measured` : "no runs yet"}</span></summary>
    <div class="ds-stack" style="margin-block-start:var(--space-2)">
      <p class="ds-small" data-profile-verdict>${data.verdict}</p>
      ${
        data.stages?.length
          ? html`<table class="ds-table ds-small">
              <thead><tr><th>Stage</th><th>Time</th><th>Share</th><th>Runs</th><th>Source</th></tr></thead>
              <tbody>
                ${data.stages.map(
                  (s) => html`<tr key=${s.stage}>
                    <td>${s.label}</td>
                    <td class="mono">${fmt(s.ms)}</td>
                    <td class="mono">${s.stage === "director" ? "overlaps" : `${s.pct} %`}</td>
                    <td class="mono">${s.runs}${s.failed ? ` (${s.failed} fail)` : ""}</td>
                    <td class="ds-muted">${s.source}</td>
                  </tr>`,
                )}
              </tbody>
            </table>`
          : null
      }
      ${
        lt
          ? html`<p class="ds-small ds-muted">Parallel recording estimate (${lt.take}, ${lt.parallelSafeScenes}/${lt.scenes} parallel-safe scenes, encode ${fmt(lt.encodeMs)}): 1 worker ${fmt(lt.estimatedMs.w1)} → 2 workers ${fmt(lt.estimatedMs.w2)} → 3 workers ${fmt(lt.estimatedMs.w3)} → 4 workers ${fmt(lt.estimatedMs.w4)}.</p>`
          : null
      }
    </div>
  </details>`;
}

/** Project history (production line, brief versions, input log) or Sources & context, from one data source. */
function Memory({ events, part }) {
  const { data, error, reload } = useApi("/api/context", events, PROJECT_EVENTS);
  const [version, setVersion] = useState(null);
  const brief = useApi(
    version ? `/api/brief?version=${version}` : "/api/brief",
    events,
    PROJECT_EVENTS,
  );
  const [stage, setStage] = useState("all");
  const [showDiff, setShowDiff] = useState(false);
  const [previewResource, setPreviewResource] = useState(null);
  if (error) return html`<section class="card error">${error}</section>`;
  if (!data) return html`<section class="card muted">loading…</section>`;
  if (!data.project) return null;
  const inputs = data.inputs.filter((i) => stage === "all" || i.stage === stage);
  const stages = ["all", ...new Set(data.inputs.map((i) => i.stage))];
  const toggle = async (i) => {
    const reason = i.outdated
      ? ""
      : await askText({
          title: `Mark ${i.id} outdated`,
          text: "The agent will ignore it from now on.",
          input: { label: "Why?", required: true, multiline: true },
          confirmLabel: "Mark outdated",
        });
    if (!i.outdated && !reason) return;
    try {
      await post("/api/input-mark", { id: i.id, outdated: !i.outdated, reason });
      reload();
    } catch (e) {
      errorToast(e);
    }
  };
  const b = brief.data;
  return part === "sources"
    ? html`
    <section class="card ds-stack">
      <div class="row"><h2>Sources & linked resources</h2><span class="muted small-text">click any resource to preview in a popup</span></div>
      <${LinkedResourcesList} resources=${data.sources.resources} onPreview=${setPreviewResource} />
      <${ResourcePreviewModal} project=${data.project} resource=${previewResource} onClose=${() => setPreviewResource(null)} />
    </section>`
    : html`
    <section class="card">
      <div class="row"><h2>Production line</h2><span>${data.lineText}</span></div>
    </section>
    <${WallTimeCard} events=${events} />
    <section class="card">
      <div class="row"><h2>Brief</h2>
        ${b?.versions?.length ? html`<select class="ds-select" aria-label="Brief version" value=${b.version ?? ""} onChange=${(e) => setVersion(Number(e.target.value))}>${b.versions.map((v) => html`<option value=${v}>v${v}</option>`).reverse()}</select>` : null}
        ${b?.diff ? html`<button class="ds-btn ds-btn--ghost" onClick=${() => setShowDiff(!showDiff)}>${showDiff ? "show text" : "diff to previous"}</button>` : null}
        <span class="grow"></span><span class="muted small-text">edit facts above, prose via the agent (demo-brief skill)</span></div>
      <pre class="brief-text">${showDiff && b?.diff ? b.diff : (b?.text ?? "")}</pre>
    </section>
    <section class="card">
      <div class="row"><h2>Inputs</h2><span class="muted small-text">${data.inputs.length} · the agent reads the active ones</span><span class="grow"></span>
        ${stages.map((s) => html`<button class="ds-chip" aria-pressed=${stage === s} onClick=${() => setStage(s)}>${s}</button>`)}</div>
      ${
        inputs.length
          ? html`<ul class="inputs">${inputs.map(
              (i) => html`<li class=${i.outdated ? "outdated" : ""} key=${i.id}>
                <span class="mono small-text">${i.id}</span>
                <span class="muted small-text">${new Date(i.at).toLocaleString()} · ${i.stage}${i.version !== undefined ? ` v${i.version}` : ""} · ${i.kind}/${i.source}</span>
                <div class="i-text">${i.text}${i.refs?.length ? html` <span class="muted small-text">(${i.refs.join(", ")})</span>` : null}${i.outdated ? html`<div class="small-text warn">outdated: ${i.outdated.reason}</div>` : null}</div>
                <button class="ds-btn ds-btn--ghost" onClick=${() => toggle(i)}>${i.outdated ? "restore" : "mark outdated"}</button>
              </li>`,
            )}</ul>`
          : html`<p class="muted small-text">No inputs yet — commands, panel reviews and chat directions show up here.</p>`
      }
    </section>
`;
}

const GROUPS = [
  ["brief", "Brief"],
  ["discovery", "Discovery"],
  ["autopilot", "Onboard & Autopilot"],
  ["sources", "Sources & context"],
  ["findings", "Findings"],
  ["history", "Project history"],
];

/**
 * State-owning form for Guided Onboarding & Autopilot, keyed strictly on `data.project` so a project switch
 * NEVER renders Project B with Project A's notes or confirmation modal even for a single frame.
 */
function AutopilotForm({ data, reload, onModalProject }) {
  const [maxMin, setMaxMin] = useState(null);
  const [sourcesOnly, setSourcesOnly] = useState(false);
  const [notes, setNotes] = useState("");
  const [onboardBusy, setOnboardBusy] = useState(false);
  const [modalSnap, setModalSnap] = useState(null); // { project, wallMin, ttsCap, heals, qaFixes } | null
  const [apBusy, setApBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const lease = data.lease ?? null;
  const expiresMs = lease?.status === "active" ? Date.parse(lease.expiresAt) : 0;
  const remainingMs =
    lease?.status === "active" && Number.isFinite(expiresMs)
      ? Math.max(0, expiresMs - Math.max(nowMs, Date.now() - 5000))
      : 0;
  const active = lease?.status === "active" && remainingMs > 0;

  useEffect(() => {
    onModalProject?.(data.project, Boolean(modalSnap));
  }, [data.project, Boolean(modalSnap)]);

  // Close open confirmation modal if an active lease appears (e.g. granted from CLI or another tab)
  useEffect(() => {
    if (active && modalSnap) setModalSnap(null);
  }, [active]);

  // Live expiry countdown & periodic reconciliation while active (refresh clock immediately on lease arrival!)
  useEffect(() => {
    if (lease?.status !== "active") return undefined;
    setNowMs(Date.now());
    let ticks = 0;
    const id = setInterval(() => {
      const t = Date.now();
      setNowMs(t);
      ticks += 1;
      if (t >= expiresMs || ticks % 3 === 0) reload();
    }, 5000);
    return () => clearInterval(id);
  }, [lease?.id, lease?.status, expiresMs, data.project]);

  const def = data.defaults;
  const recon = data.recon;
  const effMaxMin = maxMin ?? def.reconMaxMin;
  // Always keep both configured default AND open modal's snapshotted wallMin in the select options!
  const wallOptions = [
    ...new Set([15, 30, 45, 60, def.defaultWallMin, ...(modalSnap ? [modalSnap.wallMin] : [])]),
  ]
    .filter((m) => Number.isInteger(m) && m >= 5 && m <= 120)
    .sort((a, b) => a - b);

  const openModal = () => {
    if (active) return;
    setModalSnap({
      project: data.project,
      wallMin: def.defaultWallMin,
      ttsCap: def.maxTtsChars,
      heals: def.maxAutoHeals,
      qaFixes: def.maxQaFixPasses,
    });
  };

  const startOnboard = async () => {
    const snapProject = data.project;
    setOnboardBusy(true);
    try {
      await post("/api/onboard-start", {
        project: snapProject,
        maxMin: Number(effMaxMin),
        sourcesOnly,
        notes,
      });
      toast(`Detailed onboarding started (max ${effMaxMin} min recon)`, { kind: "ok" });
      setNotes("");
      reload();
    } catch (e) {
      errorToast(e, "onboarding");
    } finally {
      setOnboardBusy(false);
    }
  };

  const grantAutopilot = async () => {
    if (!modalSnap || modalSnap.project !== data.project) {
      setModalSnap(null);
      return;
    }
    setApBusy(true);
    try {
      await post("/api/autopilot-start", {
        project: modalSnap.project,
        maxWallMin: Number(modalSnap.wallMin),
        maxTtsChars: Number(modalSnap.ttsCap),
        maxAutoHeals: Number(modalSnap.heals),
        maxQaFixPasses: Number(modalSnap.qaFixes),
      });
      setModalSnap(null);
      toast(`Autopilot granted (${modalSnap.wallMin} min cap)`, { kind: "ok" });
      reload();
    } catch (e) {
      errorToast(e, "autopilot");
    } finally {
      setApBusy(false);
    }
  };

  const stopAutopilot = async () => {
    if (!lease?.id) return;
    setApBusy(true);
    try {
      const res = await post("/api/autopilot-stop", { project: data.project, leaseId: lease.id });
      if (res?.stopped) {
        toast("Autopilot stopped", { kind: "info" });
      } else if (res?.lease?.status === "active") {
        toast(
          `Displayed lease changed — active lease ${res.lease.id} is still running (refreshed).`,
          { kind: "error" },
        );
      } else {
        toast("Autopilot lease was already inactive.", { kind: "info" });
      }
      reload();
    } catch (e) {
      errorToast(e, "autopilot");
    } finally {
      setApBusy(false);
    }
  };

  return html`<div class="ds-stack" data-autopilot-panel data-project=${data.project}>
    <section class="card ds-stack" aria-label="Detailed onboarding">
      <div class="ds-row-flex">
        <h3>Detailed onboarding</h3>
        <span class="ds-badge" data-tone="info">standalone or before Autopilot</span>
      </div>
      <p class="ds-small ds-muted">Runs a strictly time-bounded read-only recon pass (access/login check, attached context${def.webSearch ? ", optional public web research" : ""}, fast nav crawl), then grills you on focus areas, audience, tone/voice, length & settings.</p>
      <div class="ds-row-flex">
        <label class="ds-small">Recon cap (min)
          <input class="ds-input ds-input--sm" type="number" min="1" max="15" data-field="recon-min" value=${effMaxMin} onInput=${(e) => setMaxMin(Number(e.target.value))} />
        </label>
        <label class="ds-check ds-small">
          <input type="checkbox" data-field="recon-sources-only" checked=${sourcesOnly} onChange=${(e) => setSourcesOnly(e.target.checked)} />
          ${def.webSearch ? "Sources & web only (skip app crawl)" : "Sources only (skip app crawl; web search disabled)"}
        </label>
      </div>
      <textarea class="ds-textarea ds-textarea--compact" rows="2" maxlength="1000" data-field="onboard-notes" placeholder="Optional kickoff notes (audience, focus areas, angles to try)…" value=${notes} onInput=${(e) => setNotes(e.target.value)}></textarea>
      <div class="ds-row-flex">
        <button class="ds-btn ds-btn--primary" type="button" data-act="start-onboard" disabled=${onboardBusy} onClick=${startOnboard}>${onboardBusy ? "Starting onboarding…" : "Run guided onboarding"}</button>
        <${CostHint} />
      </div>
      ${
        recon?.access && recon?.crawl
          ? html`<div class="ds-notice ds-stack" data-tone=${recon.access.state === "ok" || recon.mode === "sources-only" ? "info" : "warn"} data-recon-summary>
              <div class="ds-row-flex">
                <strong>Last recon</strong>
                <span class="ds-badge" data-tone=${recon.access.state === "ok" ? "ok" : recon.access.state === "skipped" ? "neutral" : "warn"}>${recon.access.state}</span>
                <span class="ds-small ds-muted">${recon.crawl.pagesVisited} page(s) · ${(recon.elapsedMs / 1000).toFixed(1)}s${recon.timedOut ? " (capped)" : ""}</span>
              </div>
              ${recon.recommendations?.suggestedFocusAreas?.length ? html`<p class="ds-small">Candidate focus areas: ${recon.recommendations.suggestedFocusAreas.join(" · ")}</p>` : null}
            </div>`
          : null
      }
    </section>

    <section class="card ds-stack" aria-label="Autopilot first cut">
      <div class="ds-row-flex">
        <h3>Autopilot (“One Clean Run”)</h3>
        <span class="ds-badge" data-tone=${active ? "accent" : lease?.status === "completed" ? "ok" : lease?.status === "blocked" ? "err" : "neutral"} data-lease-status=${active ? "active" : (lease?.status ?? "off")}>${active ? `Active · ${Math.ceil(remainingMs / 60000)}m left` : (lease?.status ?? "off")}</span>
      </div>
      <p class="ds-small ds-muted">Grants a time-bounded, spend-capped run lease that auto-approves intermediate stages (tagged <strong>Autopilot draft</strong>) and repairs recoverable recording/QA issues up to your caps. Final render always waits for your review, and login expiry, destructive actions, or leaking redactions stop immediately.</p>
      ${
        lease
          ? html`<p class="ds-small ds-muted" data-lease-counters>Lease <code>${lease.id}</code> · ${lease.counters.autoApprovals} auto-approval(s) · ${lease.counters.takesStarted} take(s) · ${lease.counters.autoHeals}/${lease.maxAutoHeals} heals · ${lease.counters.qaFixPasses}/${lease.maxQaFixPasses} QA fix(es) · TTS ${lease.counters.ttsCharsSpent.toLocaleString()}/${lease.maxTtsChars.toLocaleString()} chars${lease.stopReason ? ` · ${lease.stopReason}` : ""}</p>`
          : null
      }
      <div class="ds-row-flex">
        ${
          active
            ? html`<button class="ds-btn ds-btn--danger" type="button" data-act="stop-autopilot" disabled=${apBusy} onClick=${stopAutopilot}>Stop Autopilot</button>`
            : html`<button class="ds-btn ds-btn--primary" type="button" data-act="open-autopilot-modal" disabled=${apBusy} onClick=${openModal}>Start Autopilot first cut…</button>`
        }
      </div>
    </section>

    ${
      modalSnap && modalSnap.project === data.project && !active
        ? html`<${Modal} title="Grant Autopilot run lease" onClose=${() => setModalSnap(null)}>
            <div class="ds-stack" data-autopilot-modal>
              <p class="ds-small">You are granting an explicit, time-bounded Autopilot lease for <strong>${modalSnap.project}</strong>. Intermediate stages (storyboard, recording, voice-over, annotations) auto-advance as <strong>Autopilot draft</strong>. Final render remains unapproved for your review.</p>
              <label class="ds-field"><span class="ds-label">Overall wall-time limit</span>
                <select class="ds-select" data-field="ap-wall-min" value=${String(modalSnap.wallMin)} onChange=${(e) => setModalSnap((s) => (s ? { ...s, wallMin: Number(e.target.value) } : s))}>
                  ${wallOptions.map((m) => html`<option key=${m} value=${String(m)}>${m} minutes</option>`)}
                </select>
              </label>
              <div class="ds-row-flex">
                <label class="ds-field"><span class="ds-label">Max TTS chars</span>
                  <input class="ds-input ds-input--sm" type="number" min="0" max="200000" data-field="ap-tts-cap" value=${modalSnap.ttsCap} onInput=${(e) => setModalSnap((s) => (s ? { ...s, ttsCap: Number(e.target.value) } : s))} />
                </label>
                <label class="ds-field"><span class="ds-label">Max auto-heals</span>
                  <input class="ds-input ds-input--sm" type="number" min="0" max="5" data-field="ap-heals" value=${modalSnap.heals} onInput=${(e) => setModalSnap((s) => (s ? { ...s, heals: Number(e.target.value) } : s))} />
                </label>
                <label class="ds-field"><span class="ds-label">Max QA fix passes</span>
                  <input class="ds-input ds-input--sm" type="number" min="0" max="5" data-field="ap-qa-fixes" value=${modalSnap.qaFixes} onInput=${(e) => setModalSnap((s) => (s ? { ...s, qaFixes: Number(e.target.value) } : s))} />
                </label>
              </div>
              <p class="ds-small ds-muted">TTS char cap covers voice synthesis only (Director model tokens are separate). Always stops immediately on: expired login, destructive/cross-origin safety block, broken video/audio or leaking privacy redaction, or cap/time exhaustion.</p>
              <div class="ds-row-flex">
                <${CostHint} />
                <span class="ds-grow"></span>
                <button class="ds-btn" type="button" onClick=${() => setModalSnap(null)}>Cancel</button>
                <button class="ds-btn ds-btn--primary" type="button" data-act="confirm-autopilot" disabled=${apBusy} onClick=${grantAutopilot}>${apBusy ? "Granting…" : "Grant lease & start run"}</button>
              </div>
            </div>
          </${Modal}>`
        : null
    }
  </div>`;
}

/**
 * Surviving outer wrapper for Onboard & Autopilot: suppresses the form during parent/child project
 * identity skew and toasts an explicit notice whenever an open confirmation modal is invalidated by a project switch.
 */
function AutopilotPanel({ events, expectedProject }) {
  const { data, error, reload } = useApi(
    "/api/autopilot",
    events,
    /^(onboarding|autopilot|project|config|tts)\./,
  );
  const openModalProject = useRef(null);
  const curProject = data?.project ?? null;

  const effectiveProject = expectedProject ?? curProject;

  useEffect(() => {
    if (
      openModalProject.current &&
      effectiveProject &&
      openModalProject.current !== effectiveProject
    ) {
      toast(
        `Active project changed from ${openModalProject.current} to ${effectiveProject} — Autopilot confirmation closed.`,
        { kind: "error" },
      );
      openModalProject.current = null;
    }
  }, [effectiveProject]);

  if (error) return html`<section class="card error">${error}</section>`;
  if (!data) return html`<section class="card muted">loading…</section>`;
  if (!data.project) return html`<section class="card muted">No active project.</section>`;
  if (expectedProject && data.project !== expectedProject) {
    return html`<section class="card muted">switching project…</section>`;
  }
  return html`<${AutopilotForm} key=${data.project} data=${data} reload=${reload} onModalProject=${(
    projSlug,
    isOpen,
  ) => {
    if (isOpen) openModalProject.current = projSlug;
    else if (openModalProject.current === projSlug) openModalProject.current = null;
  }} />`;
}
const FIELD_OF = {
  persona: "persona",
  goal: "goal",
  depth: "depth",
  length: "length",
  url: "url",
  voice: null,
};
const SET_LABEL = {
  persona: "Set audience",
  goal: "Set goal",
  depth: "Set depth",
  length: "Set length",
  url: "Set URL",
  voice: "Set voice",
};

/** The brief in human terms (D124): what the demo is for, what is missing, what to do next. Orientation, never a gate. */
function Summary({ data, openGroup, ask, asked }) {
  const s = data.summary;
  const first = s.rows.find((r) => r.missing);
  return html`<section class="card project-summary" aria-label="Project summary">
    <div class="row">
      <h2>${data.app.name}</h2>
      <span class="muted small-text">${data.project}</span>
      <span class="grow"></span>
      <button class="ds-btn" type="button" data-act="edit-brief" onClick=${() => openGroup("brief")}>Edit brief</button>
    </div>
    <dl class="ds-factlist">
      ${s.rows.map(
        (r) => html`<div class="ds-fact" key=${r.key} data-row=${r.key}>
          <dt>${r.label}</dt>
          <dd>
            ${r.value ? html`<span class="ds-fact-value">${r.value}</span>` : r.missing ? html`<span class="ds-badge" data-tone="warn"><span class="ds-badge-ico" aria-hidden="true">!</span>Missing</span>` : html`<span class="ds-muted">${r.key === "voice" ? "Project default" : "Not decided"}</span>`}
            ${r.note ? html` <span class="ds-muted ds-small">· ${r.note}</span>` : null}
          </dd>
          <dd class="ds-fact-act"><button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act=${`fix-${r.key}`} onClick=${() => openGroup("brief", FIELD_OF[r.key])}>${r.value ? "Edit" : SET_LABEL[r.key]}</button></dd>
        </div>`,
      )}
    </dl>
    ${
      s.empty
        ? html`<div class="ds-notice" data-tone="info" role="note"><span class="ds-status" data-tone="info" aria-hidden="true">i</span>
            <div class="ds-grow"><strong>Next:</strong> describe the demo to the Director, or fill the brief in yourself.
              <span class="ds-row-flex" style="margin-block-start: var(--space-2)">
                <button class="ds-btn ds-btn--primary" type="button" data-act="ask-director" disabled=${asked} onClick=${ask}>${asked ? "Asked the Director" : "Ask the Director to draft it"}</button><${CostHint} />
                <button class="ds-btn" type="button" data-act="fill-myself" onClick=${() => openGroup("brief", FIELD_OF[first?.key ?? "persona"])}>Fill it in myself</button>
              </span></div></div>`
        : s.missing.length
          ? html`<div class="ds-notice" data-tone="warn" role="note"><span class="ds-status" data-tone="warn" aria-hidden="true">!</span>
              <div class="ds-grow"><strong>Next:</strong> complete the missing brief details: ${s.missing.join(", ")}.
                <span class="ds-row-flex" style="margin-block-start: var(--space-2)">
                  <button class="ds-btn" type="button" data-act="fill-missing" onClick=${() => openGroup("brief", FIELD_OF[first?.key ?? "persona"])}>Fill them in</button>
                  <button class="ds-btn ds-btn--ghost" type="button" data-act="ask-director" disabled=${asked} onClick=${ask}>${asked ? "Asked the Director" : "Ask the Director to help"}</button><${CostHint} />
                </span></div></div>`
          : html`<p class="ds-small ds-muted" data-ready>The brief is complete. <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="open-discovery" onClick=${() => openGroup("discovery")}>Open Discovery</button> to start it from here, or use <code>/demo discover</code>.</p>`
    }
  </section>`;
}

export function Project({ events }) {
  const [route, go] = useHashRoute();
  const { data } = useApi("/api/project", events, PROJECT_EVENTS);
  const context = useApi("/api/context", events, PROJECT_EVENTS);
  const findings = useApi("/api/findings", events, PROJECT_EVENTS);
  const [asked, setAsked] = useState(false);
  const group = GROUPS.some(([g]) => g === route?.query?.group) ? route.query.group : null;
  const field = route?.query?.field || null;
  const openGroup = (g, f) =>
    go(
      { screen: "project", query: { ...(g ? { group: g } : {}), ...(f ? { field: f } : {}) } },
      { replace: true },
    );
  const ask = async () => {
    try {
      await post("/api/brief-draft", {});
      setAsked(true);
    } catch (e) {
      errorToast(e);
    }
  };
  const count = {
    sources: context.data?.sources?.resources ? context.data.sources.resources.length : null,
    findings: findings.data?.findings?.length ?? null,
    history: context.data?.inputs?.length ?? null,
  };
  return html`
    ${data?.summary ? html`<${Summary} data=${data} openGroup=${openGroup} ask=${ask} asked=${asked} />` : data && !data.project ? html`<section class="card muted">No active project. Pick one in <a href="#/projects">Projects</a>, or run <code>/demo new</code> in pi.</section>` : null}
    <p class="ds-small"><a href="#/projects" data-act="all-projects">All projects: switch, archive, delete…</a></p>
    ${data?.project !== null && data?.project !== undefined ? html`<${LoginCard} events=${events} />` : null}
    <div class="subtabs" role="group" aria-label="Project groups">${GROUPS.map(
      ([id, label]) =>
        html`<button class="ds-chip" aria-pressed=${group === id} type="button" key=${id} data-group=${id} onClick=${() => openGroup(group === id ? null : id)}>${label}${count[id] !== undefined && count[id] !== null ? html` <span class="muted">${count[id]}</span>` : null}</button>`,
    )}</div>
    ${group === "brief" ? html`<${Facts} key=${data?.project ?? "none"} events=${events} focus=${field} />` : null}
    ${group === "discovery" ? html`<${Discovery} events=${events} />` : null}
    ${group === "autopilot" ? html`<${AutopilotPanel} events=${events} expectedProject=${data?.project ?? null} />` : null}
    ${group === "sources" ? html`<${Memory} key=${`${data?.project ?? "none"}-sources`} events=${events} part="sources" />` : null}
    ${group === "findings" ? html`<${Findings} events=${events} />` : null}
    ${group === "history" ? html`<${Memory} key=${`${data?.project ?? "none"}-history`} events=${events} part="history" />` : null}
    ${group ? null : html`<p class="ds-small ds-muted" style="padding: var(--space-2) var(--space-1)">Choose a group to look at or change: the brief, the sources, the findings or the project's history.</p>`}`;
}
