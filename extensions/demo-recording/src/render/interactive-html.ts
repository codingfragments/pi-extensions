/**
 * Self-contained branded HTML generator for Item 34 (Interactive Walkthrough Deliverable).
 *
 * Produces zero-CDN, offline-capable HTML supporting both:
 *   - `bundle`:     HTML5 `<video>` backed by sibling `./<full>.mp4` + download button
 *   - `standalone`: single self-contained HTML (zero MP4) with keyframe slide stage,
 *                   embedded compressed `<audio>` narration (or silent timer fallback),
 *                   and positioned callout overlays
 *
 * Security: every user/project string is HTML-escaped in markup and JSON-escaped
 * against `</script>` / `<!--` / Unicode line separators inside the embedded payload.
 */

import type { InteractiveModel } from "./interactive-model.ts";

export function escHtml(s: string): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Serialize arbitrary JSON safely for inline `<script>` embedding (blocks `</script>` breakout). */
export function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

export interface RenderHtmlOptions {
  mode: "bundle" | "standalone";
  /** Base64 audio data URI (`data:audio/mpeg;base64,...`) for standalone mode. */
  audioDataUrl?: string;
}

export function renderInteractiveHtml(model: InteractiveModel, opts: RenderHtmlOptions): string {
  const isStandalone = opts.mode === "standalone";
  const durStr = fmtClock(model.meta.durationSec);
  const accent = /^#[0-9a-f]{3,8}$/i.test(model.brand.accent) ? model.brand.accent : "#2f6fff";
  const fontFaceCss =
    model.brand.fontDataUrl && model.brand.fontFormat
      ? `@font-face { font-family: 'BrandFont'; src: url('${model.brand.fontDataUrl}') format('${model.brand.fontFormat}'); font-display: swap; }\n`
      : "";
  const fontStack = model.brand.fontDataUrl
    ? `'BrandFont', ${model.brand.fontFamily}, system-ui, -apple-system, sans-serif`
    : `${model.brand.fontFamily}, system-ui, -apple-system, sans-serif`;

  // Categories for gallery filter bar.
  const categories: { id: string; label: string; count: number }[] = [];
  const catMap = new Map<string, { id: string; label: string; count: number }>();
  for (const g of model.gallery) {
    const prev = catMap.get(g.category);
    if (prev) prev.count++;
    else {
      const entry = { id: g.category, label: g.categoryLabel, count: 1 };
      catMap.set(g.category, entry);
      categories.push(entry);
    }
  }

  const showGallery = !model.meta.hideGallery && model.gallery.length > 0;
  const showTranscript = !model.meta.hideTranscript && model.cues.length > 0;
  const showRefs = model.referenceCards.length > 0;
  const linkUrl = model.meta.ctaUrl ?? model.meta.appUrl;
  const linkLabel = model.meta.ctaLabel ?? (linkUrl ? new URL(linkUrl).host : undefined);

  const clientData = {
    mode: opts.mode,
    total: model.meta.durationSec,
    hasAudio: Boolean(isStandalone && opts.audioDataUrl),
    chapters: model.chapters.map((c) => ({
      id: c.id,
      index: c.index,
      pill: c.pill,
      title: c.title,
      start: c.start,
      end: c.end,
      summary: c.summary,
      callouts: c.callouts,
    })),
    cues: model.cues,
    gallery: showGallery ? model.gallery : [],
    slides: isStandalone ? model.slides : [],
  };

  const brandLogoHtml =
    model.brand.logoLightDataUrl && model.brand.logoDarkDataUrl
      ? `<img class="brand-logo logo-dark-bg" src="${model.brand.logoLightDataUrl}" alt="${escHtml(model.brand.displayName)}"><img class="brand-logo logo-light-bg" src="${model.brand.logoDarkDataUrl}" alt="${escHtml(model.brand.displayName)}">`
      : model.brand.logoLightDataUrl || model.brand.logoDarkDataUrl
        ? `<img class="brand-logo" src="${model.brand.logoLightDataUrl ?? model.brand.logoDarkDataUrl}" alt="${escHtml(model.brand.displayName)}">`
        : `<span class="brand-dot" aria-hidden="true"></span>`;

  const stageHtml = isStandalone
    ? `<div class="stage-wrap stage-wrap--slides" id="slide-stage">
        <img id="slide-img" src="${model.slides[0]?.dataUrl ?? model.posterDataUrl ?? ""}" alt="${escHtml(model.meta.title)}">
        <div class="slide-callout" id="slide-callout" hidden></div>
        <button id="hero-play" type="button" aria-label="Play Interactive Walkthrough">▶ Play Walkthrough (${durStr})</button>
        ${opts.audioDataUrl ? `<audio id="walkthrough-audio" src="${opts.audioDataUrl}" preload="auto"></audio>` : ""}
      </div>`
    : `<div class="stage-wrap">
        <video id="walkthrough-video" src="./${encodeURIComponent(model.meta.videoFileName)}"${model.posterDataUrl ? ` poster="${model.posterDataUrl}"` : ""} preload="metadata" playsinline></video>
        <button id="hero-play" type="button" aria-label="Play Walkthrough">▶ Play Walkthrough (${durStr})</button>
      </div>`;

  const kpiHtml = model.kpis.length
    ? `<section class="kpi-grid" aria-label="Key proof points">
        ${model.kpis
          .map(
            (k) => `<div class="kpi-card">
          <div class="kpi-label">${escHtml(k.label)}</div>
          <div class="kpi-val tone-${escHtml(k.tone)}">${escHtml(k.value)}</div>
          <div class="kpi-sub">${escHtml(k.sub)}</div>
        </div>`,
          )
          .join("\n")}
      </section>`
    : "";

  const galleryHtml = showGallery
    ? `<section id="gallery" class="section-block">
        <div class="section-head">
          <div>
            <div class="eyebrow">Real Live Captures</div>
            <h2>Screenshot Gallery</h2>
          </div>
          <div class="filter-bar" id="filter-bar" role="group" aria-label="Filter gallery by chapter">
            <button class="btn is-active" data-cat="all" type="button" aria-pressed="true">All (${model.gallery.length})</button>
            ${categories
              .map(
                (c) =>
                  `<button class="btn" data-cat="${escHtml(c.id)}" type="button" aria-pressed="false">${escHtml(c.label)} (${c.count})</button>`,
              )
              .join("")}
          </div>
        </div>
        <div class="gallery-grid" id="gallery-grid"></div>
      </section>`
    : "";

  const transcriptHtml = showTranscript
    ? `<section id="transcript" class="section-block">
        <div class="section-head">
          <div>
            <div class="eyebrow">Synced Narration</div>
            <h2>Interactive Transcript</h2>
          </div>
          <input id="transcript-search" class="search-input" type="search" placeholder="Search transcript…" aria-label="Search transcript">
        </div>
        <div class="transcript-list" id="transcript-list"></div>
      </section>`
    : "";

  const refCardsHtml = showRefs
    ? `<section id="reference" class="ref-grid">
        ${model.referenceCards
          .map(
            (r) => `<article class="ref-card">
          ${r.eyebrow ? `<div class="eyebrow">${escHtml(r.eyebrow)}</div>` : ""}
          <h3>${escHtml(r.title)}</h3>
          ${r.body ? `<p>${escHtml(r.body)}</p>` : ""}
          ${r.code ? `<pre><code>${escHtml(r.code)}</code></pre>` : ""}
        </article>`,
          )
          .join("\n")}
      </section>`
    : "";

  const firstPill = model.chapters[0]?.pill ?? "Walkthrough";
  const maxKeyHint = Math.min(9, Math.max(1, model.chapters.length));

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(model.meta.title)}</title>
<style>
${fontFaceCss}:root {
  --color-accent: ${accent};
  --color-ground: #12171b;
  --color-sunken: #181c21;
  --color-surface: #1b2025;
  --color-band: #22272d;
  --color-text: #f8fafd;
  --color-muted: #b5bfc9;
  --color-secondary: #94a0ad;
  --color-border: #3a4047;
  --color-hover: rgba(255, 255, 255, 0.06);
  --color-tint: color-mix(in srgb, var(--color-accent) 18%, transparent);
  --color-ok: #45c08c;
  --color-warn: #e0a23c;
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 14px;
  --font-sans: ${fontStack};
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
html[data-theme="light"] {
  --color-ground: #f5f7fa;
  --color-sunken: #eef2f6;
  --color-surface: #ffffff;
  --color-band: #e6ecf2;
  --color-text: #12171b;
  --color-muted: #4b5a6a;
  --color-secondary: #6d7c8c;
  --color-border: #ced5dd;
  --color-hover: rgba(18, 23, 27, 0.05);
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--color-ground); color: var(--color-text); font-family: var(--font-sans); line-height: 1.5; -webkit-font-smoothing: antialiased; }
a { color: inherit; text-decoration: none; }
.topbar { position: sticky; top: 0; z-index: 30; background: color-mix(in srgb, var(--color-surface) 92%, transparent); backdrop-filter: blur(8px); border-bottom: 1px solid var(--color-border); }
.topbar-inner { width: 100%; margin: 0 auto; padding: 12px clamp(20px, 2.5vw, 48px); display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.brand { display: inline-flex; align-items: center; gap: 10px; font-weight: 600; font-size: 15px; }
.brand-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--color-accent); display: inline-block; }
.brand-logo { height: 22px; width: auto; display: block; }
html[data-theme="dark"] .logo-light-bg { display: none; }
html[data-theme="light"] .logo-dark-bg { display: none; }
.brand-sub { font: 500 12.5px var(--font-mono); color: var(--color-muted); }
.nav-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.nav-link { font-size: 13px; color: var(--color-muted); padding: 4px 8px; border-radius: var(--radius-sm); }
.nav-link:hover { color: var(--color-text); background: var(--color-hover); }
.page { width: 100%; margin: 0 auto; padding: 24px clamp(20px, 2.5vw, 48px) 64px; display: grid; gap: 28px; }
.hero-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.hero-head h1 { margin: 6px 0 8px; font-size: clamp(22px, 3vw, 32px); line-height: 1.2; letter-spacing: -0.015em; }
.hero-head p { margin: 0; color: var(--color-muted); max-width: 72ch; font-size: 15px; }
.hero-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.eyebrow { font: 600 11.5px var(--font-mono); text-transform: uppercase; letter-spacing: 0.08em; color: var(--color-accent); }
.badge { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font: 500 12px var(--font-mono); background: var(--color-band); color: var(--color-muted); border: 1px solid var(--color-border); }
.badge.good { color: var(--color-ok); border-color: color-mix(in srgb, var(--color-ok) 40%, var(--color-border)); }
.btn { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: var(--radius-sm); border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text); font: 500 13px var(--font-sans); cursor: pointer; transition: background 0.12s ease, border-color 0.12s ease; }
.btn:hover { background: var(--color-hover); border-color: var(--color-secondary); }
.btn.primary, .btn.is-active { background: var(--color-accent); border-color: var(--color-accent); color: #ffffff; }
.btn:focus-visible, .chapter-item:focus-visible, .gallery-card:focus-visible, .transcript-row:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
.player-grid { display: grid; grid-template-columns: minmax(0, 1fr) clamp(320px, 24vw, 420px); gap: 20px; align-items: stretch; }
.video-card, .chapters-panel, .kpi-card, .ref-card { background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-lg); overflow: hidden; }
.video-card { display: flex; flex-direction: column; min-width: 0; }
.stage-wrap { position: relative; width: 100%; aspect-ratio: 16 / 9; max-height: max(360px, calc(100vh - 340px)); background: #060a0e; display: flex; align-items: center; justify-content: center; overflow: hidden; }
.stage-wrap video, .stage-wrap img { width: 100%; height: 100%; object-fit: contain; display: block; }
#hero-play { position: absolute; z-index: 4; padding: 12px 22px; border-radius: 999px; border: 1px solid rgba(255,255,255,0.28); background: color-mix(in srgb, var(--color-accent) 90%, #000); color: #ffffff; font: 600 15px var(--font-sans); cursor: pointer; box-shadow: 0 12px 32px rgba(0,0,0,0.45); }
#hero-play[hidden] { display: none; }
.slide-callout { position: absolute; bottom: 16px; left: 50%; transform: translateX(-50%); z-index: 3; max-width: 85%; padding: 8px 14px; border-radius: 999px; background: rgba(18,23,27,0.88); color: #f8fafd; border: 1px solid color-mix(in srgb, var(--color-accent) 60%, #fff); font: 600 13px var(--font-sans); text-align: center; box-shadow: 0 6px 20px rgba(0,0,0,0.35); }
.caption-bar { min-height: 46px; padding: 10px 16px; background: var(--color-sunken); border-top: 1px solid var(--color-border); border-bottom: 1px solid var(--color-border); font-size: 14px; color: var(--color-text); display: flex; align-items: center; }
.caption-bar[hidden] { display: none; }
.controls { padding: 12px 16px; display: grid; gap: 10px; }
.timeline-wrap { position: relative; padding-top: 4px; }
#scrubber { width: 100%; accent-color: var(--color-accent); cursor: pointer; margin: 0; }
#chapter-ticks { position: relative; height: 12px; margin-top: 2px; }
.ch-tick { position: absolute; top: 0; width: 6px; height: 10px; transform: translateX(-50%); border: 0; border-radius: 2px; background: var(--color-secondary); opacity: 0.65; cursor: pointer; padding: 0; }
.ch-tick:hover, .ch-tick.is-active { background: var(--color-accent); opacity: 1; }
.controls-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.controls-left, .controls-right { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
#time-readout { font: 500 12.5px var(--font-mono); color: var(--color-muted); margin-left: 6px; }
.kbd-hint { padding: 8px 16px; border-top: 1px solid var(--color-border); background: var(--color-sunken); display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; color: var(--color-secondary); }
kbd { font: 600 11px var(--font-mono); padding: 1px 5px; border-radius: 4px; border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text); }
.chapters-slot { position: relative; min-height: 0; }
.chapters-panel { position: absolute; inset: 0; display: flex; flex-direction: column; min-height: 0; }
.panel-header { padding: 12px 14px; border-bottom: 1px solid var(--color-border); display: flex; align-items: center; justify-content: space-between; gap: 8px; font-weight: 600; font-size: 14px; flex: none; }
.panel-header > span:first-child { flex: none; }
#active-pill { display: block; min-width: 0; max-width: 65%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chapter-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 8px; display: grid; gap: 6px; align-content: start; }
@media (max-width: 960px) {
  .player-grid { grid-template-columns: minmax(0, 1fr); }
  .chapters-slot { position: static; }
  .chapters-panel { position: static; max-height: 460px; }
}
.chapter-item { width: 100%; text-align: left; padding: 10px 12px; border-radius: var(--radius-md); border: 1px solid transparent; background: transparent; color: var(--color-text); cursor: pointer; display: grid; gap: 4px; font-family: inherit; }
.chapter-item:hover { background: var(--color-hover); }
.chapter-item.is-active { background: var(--color-tint); border-color: color-mix(in srgb, var(--color-accent) 55%, var(--color-border)); }
.ch-top { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.ch-title { font-weight: 600; font-size: 13.5px; }
.ch-time { font: 500 12px var(--font-mono); color: var(--color-muted); flex: none; }
.ch-sum { font-size: 12.5px; color: var(--color-muted); overflow-wrap: anywhere; }
.kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; }
.kpi-card { padding: 16px; display: grid; gap: 6px; }
.kpi-label { font: 600 11.5px var(--font-mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--color-secondary); }
.kpi-val { font-size: 22px; font-weight: 700; letter-spacing: -0.015em; overflow-wrap: anywhere; }
.kpi-val.tone-ok { color: var(--color-ok); }
.kpi-val.tone-warn { color: var(--color-warn); }
.kpi-val.tone-accent { color: var(--color-accent); }
.kpi-sub { font-size: 13px; color: var(--color-muted); overflow-wrap: anywhere; }
.section-block { display: grid; gap: 14px; }
.section-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.section-head h2 { margin: 4px 0 0; font-size: 20px; }
.filter-bar { display: flex; gap: 6px; flex-wrap: wrap; }
.gallery-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 14px; }
.gallery-card { padding: 0; border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface); color: var(--color-text); overflow: hidden; text-align: left; cursor: pointer; display: flex; flex-direction: column; font-family: inherit; }
.gallery-card:hover { border-color: var(--color-accent); }
.gallery-card img { width: 100%; aspect-ratio: 16 / 10; object-fit: cover; display: block; background: var(--color-sunken); }
.gallery-meta { padding: 10px 12px; display: grid; gap: 4px; }
.gallery-meta strong { font-size: 13px; overflow-wrap: anywhere; }
.gallery-meta span { font-size: 12px; color: var(--color-muted); overflow-wrap: anywhere; }
.search-input { padding: 7px 12px; border-radius: var(--radius-sm); border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text); font: 13px var(--font-sans); min-width: 220px; }
.transcript-list { background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-lg); max-height: 360px; overflow-y: auto; padding: 8px; display: grid; gap: 4px; }
.transcript-row { width: 100%; text-align: left; padding: 8px 10px; border-radius: var(--radius-sm); border: 0; background: transparent; color: var(--color-text); cursor: pointer; display: grid; grid-template-columns: 56px minmax(0, 1fr); gap: 10px; font: 13.5px var(--font-sans); }
.transcript-row[hidden] { display: none; }
.transcript-row:hover { background: var(--color-hover); }
.transcript-row.is-active { background: var(--color-tint); }
.transcript-time { font: 500 12px var(--font-mono); color: var(--color-accent); }
.ref-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; }
.ref-card { padding: 18px; display: grid; gap: 10px; align-content: start; }
.ref-card h3 { margin: 0; font-size: 17px; }
.ref-card p { margin: 0; font-size: 13.5px; color: var(--color-muted); }
.ref-card pre { margin: 0; padding: 12px; border-radius: var(--radius-sm); background: var(--color-sunken); border: 1px solid var(--color-border); overflow-x: auto; font: 12px/1.5 var(--font-mono); color: var(--color-text); }
.lightbox { position: fixed; inset: 0; z-index: 60; background: rgba(6, 10, 14, 0.84); display: flex; align-items: center; justify-content: center; padding: 20px; }
.lightbox[hidden] { display: none; }
.lb-inner { max-width: 1060px; width: 100%; max-height: 92vh; background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-lg); overflow: hidden; display: grid; grid-template-rows: auto minmax(0, 1fr) auto; }
.lb-head, .lb-foot { padding: 12px 16px; display: flex; align-items: center; justify-content: space-between; gap: 10px; border-bottom: 1px solid var(--color-border); flex-wrap: wrap; }
.lb-foot { border-bottom: 0; border-top: 1px solid var(--color-border); font-size: 13px; color: var(--color-muted); }
.lb-img { width: 100%; max-height: 70vh; object-fit: contain; display: block; background: #060a0e; }
</style>
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <a class="brand" href="#top">${brandLogoHtml}<span>${escHtml(model.meta.appName)}</span><span class="brand-sub">/ ${isStandalone ? "Interactive Walkthrough" : "Walkthrough"}</span></a>
    <nav class="nav-meta" aria-label="Page sections">
      ${showGallery ? '<a class="nav-link" href="#gallery">Gallery</a>' : ""}
      ${showTranscript ? '<a class="nav-link" href="#transcript">Transcript</a>' : ""}
      ${showRefs ? '<a class="nav-link" href="#reference">Reference</a>' : ""}
      ${linkUrl ? `<a class="nav-link" href="${escHtml(linkUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(linkLabel ?? linkUrl)} ↗</a>` : ""}
      <button class="btn" id="btn-theme" type="button" title="Toggle light/dark theme (t)">Light</button>
    </nav>
  </div>
</header>

<main class="page" id="top">
  <section class="hero-head">
    <div>
      <div class="eyebrow">${escHtml(model.meta.eyebrow)}</div>
      <h1>${escHtml(model.meta.title)}</h1>
      <p>${escHtml(model.meta.summary)}</p>
    </div>
    <div class="hero-actions">
      <span class="badge good">${isStandalone ? "Standalone Interactive HTML" : `v${model.meta.renderVersion} · ${durStr}`}</span>
      ${!isStandalone ? `<a class="btn" href="./${encodeURIComponent(model.meta.videoFileName)}" download="${escHtml(model.meta.videoFileName)}">↓ Download MP4</a>` : ""}
    </div>
  </section>

  <section class="player-grid">
    <div class="video-card">
      ${stageHtml}
      <div class="caption-bar" id="caption-bar" role="status" aria-live="polite">
        <span id="caption-text">Press Play or Space to start the walkthrough.</span>
      </div>
      <div class="controls">
        <div class="timeline-wrap">
          <input id="scrubber" type="range" min="0" max="${model.meta.durationSec}" step="0.05" value="0" aria-label="Seek walkthrough">
          <div id="chapter-ticks"></div>
        </div>
        <div class="controls-row">
          <div class="controls-left">
            <button class="btn primary" id="btn-play" type="button">▶ Play</button>
            <button class="btn" id="btn-prev" type="button" title="Previous chapter (j)">‹ Prev</button>
            <button class="btn" id="btn-next" type="button" title="Next chapter (k)">Next ›</button>
            <span id="time-readout">00:00 / ${durStr}</span>
          </div>
          <div class="controls-right">
            <button class="btn is-active" id="btn-cc" type="button" aria-pressed="true" title="Toggle captions (c)">CC</button>
            <button class="btn" id="btn-speed" type="button" title="Cycle playback speed">1.0×</button>
            <button class="btn" id="btn-mute" type="button" aria-pressed="false" title="Toggle mute (m)">Audio</button>
            <button class="btn" id="btn-fs" type="button" title="Fullscreen (f)">Full</button>
          </div>
        </div>
      </div>
      <div class="kbd-hint">
        <span><kbd>Space</kbd> play/pause</span>
        <span><kbd>1</kbd>–<kbd>${maxKeyHint}</kbd> chapters</span>
        <span><kbd>j</kbd>/<kbd>k</kbd> prev/next</span>
        <span><kbd>c</kbd> captions</span>
        <span><kbd>m</kbd> mute</span>
        <span><kbd>t</kbd> theme</span>
      </div>
    </div>

    <div class="chapters-slot">
      <aside class="chapters-panel" aria-label="Chapters">
        <div class="panel-header">
          <span>Chapters (${model.chapters.length})</span>
          <span class="badge good" id="active-pill" title="${escHtml(firstPill)}">${escHtml(firstPill)}</span>
        </div>
        <div class="chapter-list" id="chapter-list"></div>
      </aside>
    </div>
  </section>

  ${kpiHtml}
  ${galleryHtml}
  ${transcriptHtml}
  ${refCardsHtml}
</main>

<div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-label="Screenshot preview" hidden>
  <div class="lb-inner">
    <div class="lb-head">
      <div><strong id="lb-title"></strong> <span class="badge" id="lb-badge"></span></div>
      <div class="controls-left">
        <button class="btn" id="lb-prev" type="button">‹ Prev</button>
        <button class="btn" id="lb-next" type="button">Next ›</button>
        <button class="btn" id="lb-close" type="button">✕ Close</button>
      </div>
    </div>
    <img class="lb-img" id="lb-img" alt="">
    <div class="lb-foot">
      <span id="lb-desc"></span>
      <span id="lb-counter" style="font-family:var(--font-mono)"></span>
    </div>
  </div>
</div>

<script>
(() => {
  const DATA = ${safeJsonForScript(clientData)};
  const isStandalone = DATA.mode === "standalone";
  const video = document.getElementById("walkthrough-video");
  const audio = document.getElementById("walkthrough-audio");
  const mediaEl = isStandalone ? audio : video;
  const slideStage = document.getElementById("slide-stage");
  const slideImg = document.getElementById("slide-img");
  const slideCallout = document.getElementById("slide-callout");
  const heroPlay = document.getElementById("hero-play");
  const btnPlay = document.getElementById("btn-play");
  const btnPrev = document.getElementById("btn-prev");
  const btnNext = document.getElementById("btn-next");
  const btnCc = document.getElementById("btn-cc");
  const btnSpeed = document.getElementById("btn-speed");
  const btnMute = document.getElementById("btn-mute");
  const btnFs = document.getElementById("btn-fs");
  const btnTheme = document.getElementById("btn-theme");
  const scrubber = document.getElementById("scrubber");
  const ticksEl = document.getElementById("chapter-ticks");
  const timeReadout = document.getElementById("time-readout");
  const captionBar = document.getElementById("caption-bar");
  const captionText = document.getElementById("caption-text");
  const chapterList = document.getElementById("chapter-list");
  const activePill = document.getElementById("active-pill");

  const SPEEDS = [1.0, 1.25, 1.5, 0.85];
  let speedIdx = 0;
  let ccOn = true;
  let muted = false;
  // Silent timer clock fallback for standalone HTML when no audio stream is embedded,
  // plus pendingSeek for instant chapter jumps before media metadata finishes loading.
  let virtualTime = 0;
  let virtualPlaying = false;
  let virtualTimer = null;
  let lastTickAt = 0;
  let pendingSeek = null;

  function fmt(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
  }
  function duration() {
    if (mediaEl && Number.isFinite(mediaEl.duration) && mediaEl.duration > 0) return mediaEl.duration;
    return Math.max(1, DATA.total || 1);
  }
  function currentTime() {
    if (mediaEl) {
      if (pendingSeek !== null) return pendingSeek;
      return mediaEl.currentTime || 0;
    }
    return virtualTime;
  }
  function isPlaying() {
    return mediaEl ? !mediaEl.paused : virtualPlaying;
  }
  function setTime(t) {
    const clamped = Math.max(0, Math.min(duration(), t));
    if (mediaEl) {
      if (mediaEl.readyState >= 1) {
        pendingSeek = null;
        try { mediaEl.currentTime = clamped; } catch {}
      } else {
        pendingSeek = clamped;
      }
    } else {
      virtualTime = clamped;
    }
    syncUI();
  }
  function play() {
    if (mediaEl) {
      mediaEl.playbackRate = SPEEDS[speedIdx];
      mediaEl.muted = muted;
      mediaEl.play().catch(() => {});
    } else {
      if (virtualTime >= duration()) virtualTime = 0;
      virtualPlaying = true;
      lastTickAt = performance.now();
      if (!virtualTimer) {
        virtualTimer = setInterval(() => {
          if (!virtualPlaying) return;
          const now = performance.now();
          virtualTime += ((now - lastTickAt) / 1000) * SPEEDS[speedIdx];
          lastTickAt = now;
          if (virtualTime >= duration()) {
            virtualTime = duration();
            pause();
          }
          syncUI();
        }, 120);
      }
    }
    syncUI();
  }
  function pause() {
    if (mediaEl) mediaEl.pause();
    else virtualPlaying = false;
    syncUI();
  }
  function togglePlay() {
    if (isPlaying()) pause(); else play();
  }
  function jumpTo(t, autoplay) {
    setTime(t);
    if (autoplay) play();
  }

  function activeChapterIndex(t) {
    let idx = 0;
    for (let i = 0; i < DATA.chapters.length; i++) {
      if (t + 0.15 >= DATA.chapters[i].start) idx = i;
    }
    return idx;
  }
  function cueAt(t) {
    for (let i = DATA.cues.length - 1; i >= 0; i--) {
      const c = DATA.cues[i];
      if (t >= c.start && t <= c.end + 0.25) return c;
    }
    return null;
  }
  function slideAt(t) {
    if (!DATA.slides.length) return null;
    let best = DATA.slides[0];
    for (const s of DATA.slides) {
      if (t + 0.05 >= s.start) best = s;
    }
    return best;
  }

  // Build chapters list & scrubber ticks using safe DOM APIs (no innerHTML).
  const chapterButtons = [];
  const tickButtons = [];
  const totalDur = Math.max(1, DATA.total || 1);
  DATA.chapters.forEach((ch, idx) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chapter-item" + (idx === 0 ? " is-active" : "");
    b.dataset.chapter = ch.id;
    const top = document.createElement("div");
    top.className = "ch-top";
    const tSpan = document.createElement("span");
    tSpan.className = "ch-title";
    tSpan.textContent = ch.pill;
    const tmSpan = document.createElement("span");
    tmSpan.className = "ch-time";
    tmSpan.textContent = fmt(ch.start);
    top.append(tSpan, tmSpan);
    const sum = document.createElement("div");
    sum.className = "ch-sum";
    sum.textContent = ch.summary || "";
    b.append(top, sum);
    b.addEventListener("click", () => jumpTo(ch.start, true));
    chapterList.appendChild(b);
    chapterButtons.push(b);

    const tick = document.createElement("button");
    tick.type = "button";
    tick.className = "ch-tick" + (idx === 0 ? " is-active" : "");
    tick.title = ch.pill + " (" + fmt(ch.start) + ")";
    tick.style.left = Math.min(100, Math.max(0, (ch.start / totalDur) * 100)) + "%";
    tick.addEventListener("click", () => jumpTo(ch.start, true));
    ticksEl.appendChild(tick);
    tickButtons.push(tick);
  });

  // Build clickable transcript list.
  const transcriptList = document.getElementById("transcript-list");
  const transcriptSearch = document.getElementById("transcript-search");
  const transcriptRows = [];
  if (transcriptList && DATA.cues.length) {
    DATA.cues.forEach((c, idx) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "transcript-row";
      row.dataset.cueIndex = String(idx);
      const ts = document.createElement("span");
      ts.className = "transcript-time";
      ts.textContent = fmt(c.start);
      const tx = document.createElement("span");
      tx.textContent = c.text;
      row.append(ts, tx);
      row.addEventListener("click", () => jumpTo(c.start, true));
      transcriptList.appendChild(row);
      transcriptRows.push({ el: row, cue: c });
    });
    if (transcriptSearch) {
      transcriptSearch.addEventListener("input", () => {
        const q = transcriptSearch.value.trim().toLowerCase();
        for (const r of transcriptRows) {
          r.el.hidden = Boolean(q && !r.cue.text.toLowerCase().includes(q));
        }
      });
    }
  }

  function syncUI() {
    const dur = duration();
    const t = currentTime();
    const playing = isPlaying();
    scrubber.max = String(dur);
    scrubber.value = String(t);
    timeReadout.textContent = fmt(t) + " / " + fmt(dur);
    btnPlay.textContent = playing ? "❚❚ Pause" : "▶ Play";
    heroPlay.hidden = playing || t > 0.25;

    const idx = activeChapterIndex(t);
    const ch = DATA.chapters[idx];
    if (ch) { activePill.textContent = ch.pill; activePill.title = ch.pill; }
    chapterButtons.forEach((b, i) => b.classList.toggle("is-active", i === idx));
    tickButtons.forEach((b, i) => b.classList.toggle("is-active", i === idx));

    const cue = cueAt(t);
    captionText.textContent = cue ? cue.text : (ch ? ch.summary : "Press Play or Space to start.");
    transcriptRows.forEach((r) => r.el.classList.toggle("is-active", r.cue === cue));

    if (isStandalone && slideImg) {
      const sl = slideAt(t);
      if (sl && slideImg.src !== sl.dataUrl) {
        slideImg.src = sl.dataUrl;
        slideImg.alt = sl.title;
      }
      if (slideCallout && ch) {
        const hit = (ch.callouts || []).find((co) => t >= co.start && t <= co.end);
        if (hit) {
          slideCallout.textContent = hit.text;
          slideCallout.hidden = false;
        } else {
          slideCallout.hidden = true;
        }
      }
    }
  }

  heroPlay.addEventListener("click", () => play());
  btnPlay.addEventListener("click", togglePlay);
  btnPrev.addEventListener("click", () => {
    const i = Math.max(0, activeChapterIndex(currentTime()) - 1);
    if (DATA.chapters[i]) jumpTo(DATA.chapters[i].start, isPlaying());
  });
  btnNext.addEventListener("click", () => {
    const i = Math.min(DATA.chapters.length - 1, activeChapterIndex(currentTime()) + 1);
    if (DATA.chapters[i]) jumpTo(DATA.chapters[i].start, isPlaying());
  });
  scrubber.addEventListener("input", () => setTime(Number(scrubber.value)));
  btnCc.addEventListener("click", () => {
    ccOn = !ccOn;
    captionBar.hidden = !ccOn;
    btnCc.classList.toggle("is-active", ccOn);
    btnCc.setAttribute("aria-pressed", String(ccOn));
  });
  btnSpeed.addEventListener("click", () => {
    speedIdx = (speedIdx + 1) % SPEEDS.length;
    if (mediaEl) mediaEl.playbackRate = SPEEDS[speedIdx];
    btnSpeed.textContent = SPEEDS[speedIdx].toFixed(2).replace(/0$/, "") + "×";
  });
  btnMute.addEventListener("click", () => {
    muted = !muted;
    if (mediaEl) mediaEl.muted = muted;
    btnMute.textContent = muted ? "Muted" : "Audio";
    btnMute.setAttribute("aria-pressed", String(muted));
  });
  btnFs.addEventListener("click", () => {
    const target = isStandalone ? slideStage : video;
    if (!target) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else target.requestFullscreen?.().catch(() => {});
  });

  function applyTheme(next) {
    document.documentElement.dataset.theme = next;
    btnTheme.textContent = next === "dark" ? "Light" : "Dark";
    try { localStorage.setItem("demo-rec-walkthrough-theme", next); } catch {}
  }
  try {
    const saved = localStorage.getItem("demo-rec-walkthrough-theme");
    if (saved === "light" || saved === "dark") applyTheme(saved);
  } catch {}
  btnTheme.addEventListener("click", () => {
    applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
  });

  if (mediaEl) {
    mediaEl.addEventListener("loadedmetadata", () => {
      if (pendingSeek !== null) {
        const target = Math.max(0, Math.min(duration(), pendingSeek));
        pendingSeek = null;
        try { mediaEl.currentTime = target; } catch {}
      }
      syncUI();
    });
    for (const ev of ["timeupdate", "play", "pause", "ended"]) {
      mediaEl.addEventListener(ev, syncUI);
    }
  }

  // Gallery + Lightbox
  const galleryGrid = document.getElementById("gallery-grid");
  const filterBar = document.getElementById("filter-bar");
  const lightbox = document.getElementById("lightbox");
  const lbImg = document.getElementById("lb-img");
  const lbTitle = document.getElementById("lb-title");
  const lbBadge = document.getElementById("lb-badge");
  const lbDesc = document.getElementById("lb-desc");
  const lbCounter = document.getElementById("lb-counter");
  const lbPrev = document.getElementById("lb-prev");
  const lbNext = document.getElementById("lb-next");
  const lbClose = document.getElementById("lb-close");
  let activeCat = "all";
  let filteredGallery = DATA.gallery.slice();
  let lbIndex = -1;
  let lbOpener = null;

  function renderGallery() {
    if (!galleryGrid) return;
    filteredGallery = activeCat === "all" ? DATA.gallery.slice() : DATA.gallery.filter((g) => g.category === activeCat);
    galleryGrid.textContent = "";
    filteredGallery.forEach((item, i) => {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "gallery-card";
      card.dataset.galleryIndex = String(i);
      const im = document.createElement("img");
      im.src = item.dataUrl;
      im.alt = item.title;
      const meta = document.createElement("div");
      meta.className = "gallery-meta";
      const st = document.createElement("strong");
      st.textContent = item.title;
      const sp = document.createElement("span");
      sp.textContent = item.desc;
      meta.append(st, sp);
      card.append(im, meta);
      card.addEventListener("click", () => openLightbox(i, card));
      galleryGrid.appendChild(card);
    });
  }
  function openLightbox(i, opener) {
    if (!filteredGallery.length) return;
    lbOpener = opener || document.activeElement;
    lbIndex = ((i % filteredGallery.length) + filteredGallery.length) % filteredGallery.length;
    const item = filteredGallery[lbIndex];
    lbImg.src = item.dataUrl;
    lbImg.alt = item.title;
    lbTitle.textContent = item.title;
    lbBadge.textContent = item.categoryLabel;
    lbDesc.textContent = item.desc;
    lbCounter.textContent = (lbIndex + 1) + " / " + filteredGallery.length;
    lightbox.hidden = false;
    lbClose.focus();
  }
  function closeLightbox() {
    if (lightbox.hidden) return;
    lightbox.hidden = true;
    if (lbOpener && lbOpener.isConnected) lbOpener.focus();
  }
  if (filterBar) {
    filterBar.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-cat]");
      if (!btn) return;
      activeCat = btn.dataset.cat;
      for (const b of filterBar.querySelectorAll("button[data-cat]")) {
        const on = b === btn;
        b.classList.toggle("is-active", on);
        b.setAttribute("aria-pressed", String(on));
      }
      renderGallery();
    });
  }
  lbPrev?.addEventListener("click", () => openLightbox(lbIndex - 1, lbOpener));
  lbNext?.addEventListener("click", () => openLightbox(lbIndex + 1, lbOpener));
  lbClose?.addEventListener("click", closeLightbox);
  lightbox?.addEventListener("click", (e) => { if (e.target === lightbox) closeLightbox(); });
  renderGallery();

  // Keyboard shortcuts (ignored while typing in an input).
  window.addEventListener("keydown", (e) => {
    const tag = e.target && e.target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (!lightbox.hidden) {
      if (e.key === "Escape") { e.preventDefault(); closeLightbox(); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); openLightbox(lbIndex - 1, lbOpener); }
      else if (e.key === "ArrowRight") { e.preventDefault(); openLightbox(lbIndex + 1, lbOpener); }
      return;
    }
    if (e.key === " ") { e.preventDefault(); togglePlay(); }
    else if (e.key === "j") { e.preventDefault(); btnPrev.click(); }
    else if (e.key === "k") { e.preventDefault(); btnNext.click(); }
    else if (e.key === "c") { e.preventDefault(); btnCc.click(); }
    else if (e.key === "m") { e.preventDefault(); btnMute.click(); }
    else if (e.key === "f") { e.preventDefault(); btnFs.click(); }
    else if (e.key === "t") { e.preventDefault(); btnTheme.click(); }
    else if (/^[1-9]$/.test(e.key)) {
      const idx = Number(e.key) - 1;
      if (DATA.chapters[idx]) { e.preventDefault(); jumpTo(DATA.chapters[idx].start, true); }
    }
  });

  syncUI();
})();
</script>
</body>
</html>
`;
}
