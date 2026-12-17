// Manual Storybook Export & Cue-Polish modal (Item 36, R4-7).
// Opened from Storyboard and Render tabs so top-level control counts stay minimal.
import { html, useEffect, useRef, useState } from "/vendor/preact-htm.module.js";
import { Modal, api, post } from "./core.js";
import { confirmCost } from "./cost.js";
import { confirmAsk, errorToast, toast } from "./dialog.js";

const fmtBytes = (b) =>
  b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : b >= 1e3 ? `${(b / 1e3).toFixed(1)} KB` : `${b} B`;

const fmtClock = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export function StorybookExportModal({ storyboardVersion, onClose }) {
  const [sbV, setSbV] = useState(storyboardVersion ? String(storyboardVersion) : "");
  const [voV, setVoV] = useState("");
  const [cueV, setCueV] = useState("");
  const [wantHtml, setWantHtml] = useState(true);
  const [wantMd, setWantMd] = useState(true);
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const [busy, setBusy] = useState(false);
  const [polishing, setPolishing] = useState(false);

  const loadGenRef = useRef(0);
  const loadCtrlRef = useRef(null);
  const polishCtrlRef = useRef(null);
  const mountedRef = useRef(true);
  const selRef = useRef({ sbV, voV, cueV });
  selRef.current = { sbV, voV, cueV };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadCtrlRef.current?.abort();
      polishCtrlRef.current?.abort();
    };
  }, []);

  const load = async (qSb = sbV, qVo = voV, qCue = cueV) => {
    const gen = ++loadGenRef.current;
    loadCtrlRef.current?.abort();
    const ctrl = new AbortController();
    loadCtrlRef.current = ctrl;
    // Clear stale deck whenever selection changes so actions stay disabled until exact deck loads!
    setState((prev) => ({ loading: true, data: prev.data, error: null }));
    const qs = new URLSearchParams();
    if (qSb) qs.set("version", qSb);
    if (qVo !== "") qs.set("vo", qVo);
    if (qCue !== "") qs.set("cues", qCue);
    try {
      const data = await api(`/api/presenter-deck${qs.toString() ? `?${qs.toString()}` : ""}`, {
        signal: ctrl.signal,
      });
      if (!mountedRef.current || gen !== loadGenRef.current) return;
      setState({ loading: false, data, error: null });
      if (data.deck && !qSb) setSbV(String(data.deck.storyboardVersion));
    } catch (e) {
      if (e.name === "AbortError" || !mountedRef.current || gen !== loadGenRef.current) return;
      setState({ loading: false, data: null, error: e.message });
    }
  };

  useEffect(() => {
    load(sbV, voV, cueV);
  }, [sbV, voV, cueV]);

  const data = state.data;
  const deck = data?.deck;
  // Actions are strictly locked until the loaded deck matches the exact current selection!
  const deckMatchesSelection = Boolean(
    !state.loading &&
      deck &&
      (!sbV || String(deck.storyboardVersion) === sbV) &&
      (voV === "" ||
        (voV === "0" ? deck.voVersion === undefined : String(deck.voVersion) === voV)) &&
      (cueV === "" ||
        (cueV === "0"
          ? deck.polishedCueVersion === undefined
          : String(deck.polishedCueVersion) === cueV)),
  );

  const runExport = async () => {
    if (!deckMatchesSelection || !deck || !data) return;
    const formats = [wantHtml ? "html" : null, wantMd ? "md" : null].filter(Boolean);
    if (!formats.length) {
      toast("Select at least one export format (HTML or Markdown)", { kind: "warn" });
      return;
    }
    if (deck.piiWarnings?.length) {
      const ok = await confirmAsk({
        title: `Export storybook with ${deck.piiWarnings.length} privacy warning(s)?`,
        text: "Typed inputs or prompts contain values that look like emails, IDs, or tokens. Double-check before sharing the exported file.",
        confirmLabel: "Export anyway",
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      const res = await post("/api/presenter-export", {
        project: data.project,
        storyboardVersion: deck.storyboardVersion,
        voVersion: deck.voVersion ?? 0,
        polishedCueVersion: deck.polishedCueVersion ?? 0,
        formats,
      });
      toast(`Manual storybook ${res.export.id} exported`, { kind: "ok" });
      if (!mountedRef.current) return;
      const live = selRef.current;
      await load(live.sbV, live.voV, live.cueV);
    } catch (e) {
      errorToast(e, "export storybook");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const runPolish = async () => {
    if (!deckMatchesSelection || !deck || !data) return;
    const targetSb = deck.storyboardVersion;
    const targetVo = voV;
    const targetCue = cueV;
    polishCtrlRef.current?.abort();
    const ctrl = new AbortController();
    polishCtrlRef.current = ctrl;
    try {
      const ok = await confirmCost("presenter-polish", {
        storyboardVersion: targetSb,
      });
      if (!ok || !mountedRef.current || ctrl.signal.aborted) return;
      setPolishing(true);
      const res = await post(
        "/api/presenter-polish",
        {
          project: data.project,
          storyboardVersion: targetSb,
          voVersion: deck.voVersion ?? 0,
        },
        { signal: ctrl.signal },
      );
      if (!mountedRef.current || ctrl.signal.aborted) return;
      toast(`Saved polished cue sheet v${res.sheet.version} (${res.sheet.model})`, { kind: "ok" });
      const live = selRef.current;
      if (
        (!live.sbV || Number(live.sbV) === targetSb) &&
        live.voV === targetVo &&
        live.cueV === targetCue
      ) {
        setCueV(String(res.sheet.version));
      }
    } catch (e) {
      if (e.name === "AbortError" || !mountedRef.current) return;
      errorToast(e, "polish cue cards");
    } finally {
      if (mountedRef.current) setPolishing(false);
    }
  };

  const onStoryboardChange = (nextSb) => {
    polishCtrlRef.current?.abort();
    setSbV(nextSb);
    setVoV("");
    setCueV("");
  };
  const onVoChange = (nextVo) => {
    polishCtrlRef.current?.abort();
    setVoV(nextVo);
  };
  const onCueChange = (nextCue) => {
    polishCtrlRef.current?.abort();
    setCueV(nextCue);
  };

  // Clean same-origin pop-out URL (NEVER puts `?token=` in URL — same-origin `window.open` inherits `sessionStorage`!)
  const openPresenter = (layout) => {
    if (!deckMatchesSelection || !deck || !data) return;
    const baseParams = {
      layout,
      project: data.project,
      sb: String(deck.storyboardVersion),
      vo: String(deck.voVersion ?? 0),
      cues: String(deck.polishedCueVersion ?? 0),
    };
    const popQs = new URLSearchParams({ popout: "1", ...baseParams });
    const url = `${location.pathname}#/presenter?${popQs.toString()}`;
    const features =
      layout === "strip"
        ? "popup=yes,width=1400,height=175,resizable=yes"
        : "popup=yes,width=440,height=820,resizable=yes";
    const win = window.open(url, `demo-rec-presenter-${layout}`, features);
    if (!win) {
      const tabQs = new URLSearchParams(baseParams);
      location.hash = `#/presenter?${tabQs.toString()}`;
      onClose?.();
    }
  };

  return html`<${Modal} title="Manual storybook & cue cards" size="large" onClose=${onClose}>
    <div class="ds-stack" data-storybook-modal>
      ${state.loading && !data ? html`<p class="ds-small ds-muted">Compiling presenter deck…</p>` : null}
      ${state.error ? html`<p class="ds-notice" data-tone="err">${state.error}</p>` : null}
      ${
        data && !deck && !state.loading
          ? html`<p class="ds-small ds-muted">No storyboard exists yet. Draft a storyboard first to build a manual storybook.</p>`
          : null
      }
      ${
        deck
          ? html`
              <div class="ds-row-flex" style="flex-wrap:wrap;gap:var(--space-3)">
                <span class="ds-badge" data-tone="accent">${deck.scenes.length} scenes · ${deck.totalCues} cues</span>
                <span class="ds-badge" data-tone="neutral">Target ~${fmtClock(deck.totalEstimatedMs)}</span>
                ${deck.polishedCueVersion ? html`<span class="ds-badge" data-tone="ok">Polished cues v${deck.polishedCueVersion}</span>` : html`<span class="ds-badge" data-tone="neutral">Deterministic beats</span>`}
                ${state.loading ? html`<span class="ds-small ds-muted">Updating…</span>` : null}
              </div>

              <div class="ds-row-flex" style="flex-wrap:wrap;gap:var(--space-3);align-items:flex-end">
                <label class="ds-stack" style="gap:var(--space-1)">
                  <span class="ds-small ds-muted">Storyboard</span>
                  <select class="ds-input" data-sb-select value=${sbV || String(deck.storyboardVersion)} onChange=${(e) => onStoryboardChange(e.target.value)}>
                    ${(data.storyboardVersions ?? []).map((v) => html`<option key=${v} value=${String(v)}>v${v}</option>`)}
                  </select>
                </label>
                ${
                  data.voVersions?.length
                    ? html`<label class="ds-stack" style="gap:var(--space-1)">
                        <span class="ds-small ds-muted">Voice-over (optional)</span>
                        <select class="ds-input" data-vo-select value=${voV !== "" ? voV : String(deck.voVersion ?? 0)} onChange=${(e) => onVoChange(e.target.value)}>
                          <option value="0">None (abstract cues only)</option>
                          ${data.voVersions.map((v) => {
                            const compat = (data.compatibleVoVersions ?? []).includes(v);
                            return html`<option key=${v} value=${String(v)}>v${v}${compat ? "" : " (other storyboard)"}</option>`;
                          })}
                        </select>
                      </label>`
                    : null
                }
                <label class="ds-stack" style="gap:var(--space-1)">
                  <span class="ds-small ds-muted">Talk-track cues</span>
                  <select class="ds-input" data-cue-select value=${cueV !== "" ? cueV : String(deck.polishedCueVersion ?? 0)} onChange=${(e) => onCueChange(e.target.value)}>
                    <option value="0">Deterministic (from storyboard)</option>
                    ${(data.polishedCueVersions ?? []).map((c) => html`<option key=${c.version} value=${String(c.version)}>Polished v${c.version} (${c.model})</option>`)}
                  </select>
                </label>
                <span class="ds-grow"></span>
                <button class="ds-btn" type="button" data-act="polish-cues" disabled=${polishing || !data.canPolish || !deckMatchesSelection} title=${data.canPolish ? "Tighten cue bullets with the configured fast model chain" : "No model configured in this session"} onClick=${runPolish}>
                  ${polishing ? "Polishing…" : "Polish cue cards (LLM)"}
                </button>
              </div>

              ${
                deckMatchesSelection && deck.piiWarnings?.length
                  ? html`<div class="ds-notice ds-stack" data-tone="warn" data-pii-warnings role="alert">
                      <strong>Privacy check (${deck.piiWarnings.length} item${deck.piiWarnings.length === 1 ? "" : "s"} in typed inputs / prompts):</strong>
                      <ul class="ds-small" style="margin:0;padding-inline-start:var(--space-5)">
                        ${deck.piiWarnings.map((w, i) => html`<li key=${i}><code>${w.sceneId}</code> (${w.field}): ${w.kind} <code>${w.masked}</code></li>`)}
                      </ul>
                    </div>`
                  : null
              }

              <div class="ds-row-flex" style="flex-wrap:wrap;gap:var(--space-3);align-items:center">
                <label class="ds-row-flex ds-small"><input type="checkbox" checked=${wantHtml} onChange=${(e) => setWantHtml(e.target.checked)} /> Self-contained HTML (printable + inline screenshots)</label>
                <label class="ds-row-flex ds-small"><input type="checkbox" checked=${wantMd} onChange=${(e) => setWantMd(e.target.checked)} /> Markdown + assets zip (Notion / Obsidian / Git)</label>
                <span class="ds-grow"></span>
                <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="open-presenter-strip" disabled=${!deckMatchesSelection} title="Pop out a ~15%-height wide teleprompter bar beside your recording window" onClick=${() => openPresenter("strip")}>Live presenter · Strip ↗</button>
                <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="open-presenter-sidebar" disabled=${!deckMatchesSelection} title="Pop out a narrow vertical presenter sidebar" onClick=${() => openPresenter("sidebar")}>Sidebar ↗</button>
                <button class="ds-btn ds-btn--primary" type="button" data-act="run-storybook-export" disabled=${busy || !deckMatchesSelection} onClick=${runExport}>
                  ${busy ? "Exporting…" : "Export storybook"}
                </button>
              </div>

              ${
                data.exports?.length
                  ? html`<div class="ds-stack" data-storybook-exports>
                      <h4 class="ds-small ds-muted" style="margin:0">Recent exports</h4>
                      <ul class="ds-list">
                        ${data.exports.slice(0, 6).map(
                          (
                            ex,
                          ) => html`<li key=${ex.id} class="ds-row-flex" style="padding:var(--space-2) var(--space-3);gap:var(--space-2);flex-wrap:wrap">
                            <span class="mono ds-small"><strong>${ex.id}</strong></span>
                            <span class="ds-badge" data-tone="neutral">sb v${ex.storyboardVersion}${ex.polishedCueVersion ? ` · cues v${ex.polishedCueVersion}` : ""}</span>
                            <span class="ds-grow"></span>
                            ${ex.urls.htmlPreview ? html`<a class="ds-btn ds-btn--sm" data-act="preview-html" href=${ex.urls.htmlPreview} target="_blank" rel="noopener noreferrer">Open HTML ↗</a>` : null}
                            ${ex.urls.htmlDownload ? html`<a class="ds-btn ds-btn--ghost ds-btn--sm" data-act="download-html" href=${ex.urls.htmlDownload}>HTML (${fmtBytes(ex.files.html.bytes)})</a>` : null}
                            ${ex.urls.mdZipDownload ? html`<a class="ds-btn ds-btn--ghost ds-btn--sm" data-act="download-md-zip" href=${ex.urls.mdZipDownload}>Markdown zip (${fmtBytes(ex.files.mdZip.bytes)})</a>` : null}
                          </li>`,
                        )}
                      </ul>
                    </div>`
                  : html`<p class="ds-small ds-muted">No exports yet — click <strong>Export storybook</strong> above to generate offline HTML and Markdown bundles.</p>`
              }
            `
          : null
      }
    </div>
  </${Modal}>`;
}
