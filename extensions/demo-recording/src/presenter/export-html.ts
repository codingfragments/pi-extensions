/**
 * Self-Contained Printable HTML Storybook Exporter (Item 36, R4-7).
 *
 * - Strict HTML/attribute escaping (zero XSS)
 * - Base64-embedded reference screenshots from verified canonical `app` or `project` roots
 * - Full visible, wrapping typed values (stays visible on screen AND in `@media print`!)
 * - Separate interactive Copy control with real clipboard fallback + visible failure state
 * - Abstract talk-track cue cards primary; optional full Voice-over script collapsible
 */

import fs from "node:fs";
import path from "node:path";
import {
  type PresenterDeck,
  type PresenterScene,
  type ScreenAssetRef,
  resolveScreenAssetFile,
} from "./model.ts";

const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;

const IMG_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtClock(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

function safeAccent(color?: string): string {
  return color && /^#[0-9a-fA-F]{3,8}$/.test(color.trim()) ? color.trim() : "#6366f1";
}

function inlineImageDataUri(
  asset: ScreenAssetRef | undefined,
  roots: { projectDir: string; appDir?: string },
): string | undefined {
  const real = resolveScreenAssetFile(asset, roots);
  if (!real) return undefined;
  try {
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > MAX_INLINE_IMAGE_BYTES) return undefined;
    const mime = IMG_MIME[path.extname(real).toLowerCase()];
    if (!mime) return undefined;
    const b64 = fs.readFileSync(real).toString("base64");
    return `data:${mime};base64,${b64}`;
  } catch {
    return undefined;
  }
}

function renderScene(
  scene: PresenterScene,
  roots: { projectDir: string; appDir?: string },
): string {
  const imgUri = inlineImageDataUri(scene.screenAsset, roots);
  const metaParts = [
    `<span class="pill">${escHtml(fmtClock(scene.estimatedMs))}</span>`,
    scene.startUrl ? `<span class="pill mono">${escHtml(scene.startUrl)}</span>` : "",
    scene.findings.length
      ? `<span class="pill">${scene.findings.length} finding${scene.findings.length === 1 ? "" : "s"}</span>`
      : "",
  ]
    .filter(Boolean)
    .join("");

  const cuesHtml = scene.cues
    .map((cue, idx) => {
      const beatsHtml = cue.beats.map((b) => `<li>${escHtml(b)}</li>`).join("");
      const actionsHtml = cue.actions.length
        ? `<ol class="actions">${cue.actions
            .map((a) => {
              // Full value is ALWAYS rendered visibly & prints cleanly; only the interactive Copy button hides in print!
              const valueBlock = a.copyText
                ? `<div class="value-wrap"><pre class="input-val" data-input-value>${escHtml(a.copyText)}</pre><button type="button" class="copy-btn" data-copy="${escHtml(a.copyText)}" title="Copy ${escHtml(a.copyKind ?? "value")} to clipboard">Copy ${escHtml(a.copyKind ?? "value")}</button></div>`
                : "";
              const markPill = a.mark ? `<span class="mark-pill">@${escHtml(a.mark)}</span>` : "";
              return `<li><label class="step-row"><input type="checkbox" /> <span>${escHtml(a.label)}</span> ${markPill}</label>${valueBlock}</li>`;
            })
            .join("")}</ol>`
        : `<p class="muted">Talk-only cue (no browser input required).</p>`;

      return `<div class="cue" id="${escHtml(cue.id)}">
        <div class="cue-head">
          <span class="cue-num">Cue ${idx + 1}/${scene.cues.length}</span>
          ${cue.mark ? `<span class="mark-pill">@${escHtml(cue.mark)}</span>` : ""}
          <span class="muted">${escHtml(fmtClock(cue.estimatedMs))}</span>
        </div>
        <div class="cue-grid">
          <div class="talk-box">
            <h4>Talk track</h4>
            <ul>${beatsHtml}</ul>
          </div>
          <div class="do-box">
            <h4>Actions</h4>
            ${actionsHtml}
          </div>
        </div>
      </div>`;
    })
    .join("\n");

  const voHtml = scene.voText
    ? `<details class="vo-script"><summary>Full voice-over script (optional reference)</summary><p>${escHtml(scene.voText).replace(/\n/g, "<br/>")}</p></details>`
    : "";

  return `<section class="scene" id="scene-${escHtml(scene.id)}">
    <header class="scene-head">
      <div>
        <div class="scene-kicker">Scene ${scene.index + 1} · <code>${escHtml(scene.id)}</code></div>
        <h2>${escHtml(scene.title)}</h2>
      </div>
      <div class="scene-meta">${metaParts}</div>
    </header>
    ${imgUri ? `<figure class="shot"><img src="${imgUri}" alt="${escHtml(scene.title)} reference screenshot" /></figure>` : ""}
    ${cuesHtml}
    ${voHtml}
  </section>`;
}

/** Build a single self-contained, offline, printable HTML manual storybook. */
export function renderStorybookHtml(
  deck: PresenterDeck,
  projectDir: string,
  opts: { appDir?: string; accentColor?: string } = {},
): string {
  const accent = safeAccent(opts.accentColor);
  const roots = { projectDir, appDir: opts.appDir };
  const toc = deck.scenes
    .map(
      (s) =>
        `<li><a href="#scene-${escHtml(s.id)}"><strong>${s.index + 1}.</strong> ${escHtml(s.title)}</a> <span class="muted">${escHtml(fmtClock(s.estimatedMs))}</span></li>`,
    )
    .join("");

  const piiBanner = deck.piiWarnings.length
    ? `<aside class="warn-box" role="alert">
        <strong>Privacy check before sharing (${deck.piiWarnings.length} item${deck.piiWarnings.length === 1 ? "" : "s"}):</strong>
        <ul>${deck.piiWarnings
          .map(
            (w) =>
              `<li><code>${escHtml(w.sceneId)}</code> (${escHtml(w.field)}): ${escHtml(w.kind)} <code>${escHtml(w.masked)}</code></li>`,
          )
          .join("")}</ul>
      </aside>`
    : "";

  const scenesHtml = deck.scenes.map((s) => renderScene(s, roots)).join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escHtml(deck.title)}</title>
  <style>
    :root {
      --bg: #0f1219;
      --surface: #171c26;
      --surface-2: #1f2634;
      --border: #2c3548;
      --text: #e6ebf5;
      --muted: #9aa6bf;
      --accent: ${accent};
      --warn-bg: #2f2314;
      --warn-border: #b46a1f;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap { max-width: 1080px; margin: 0 auto; padding: 28px 24px 72px; }
    header.doc-head {
      border-bottom: 1px solid var(--border);
      padding-bottom: 20px;
      margin-bottom: 24px;
    }
    .kicker { font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--accent); font-weight: 700; }
    h1 { margin: 6px 0 8px; font-size: 28px; line-height: 1.2; }
    h2 { margin: 4px 0 0; font-size: 21px; }
    h4 { margin: 0 0 8px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
    .summary { color: var(--muted); margin: 0 0 14px; font-size: 15px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .pill, .mark-pill {
      display: inline-block; padding: 3px 9px; border-radius: 999px;
      font-size: 12px; border: 1px solid var(--border); background: var(--surface-2); color: var(--text);
    }
    .mark-pill { border-color: var(--accent); color: var(--text); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .mono, code, pre.input-val { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }
    .muted { color: var(--muted); font-size: 13px; }
    .btn {
      cursor: pointer; border: 1px solid var(--border); background: var(--surface-2); color: var(--text);
      padding: 6px 12px; border-radius: 8px; font-size: 13px; font-weight: 600;
    }
    .btn:hover { border-color: var(--accent); }
    .toc {
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
      padding: 14px 18px; margin-bottom: 24px;
    }
    .toc ol { margin: 8px 0 0; padding-left: 20px; display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 6px 18px; }
    .toc a { color: var(--text); text-decoration: none; }
    .toc a:hover { color: var(--accent); text-decoration: underline; }
    .warn-box {
      background: var(--warn-bg); border: 1px solid var(--warn-border); border-radius: 12px;
      padding: 12px 16px; margin-bottom: 22px; font-size: 13px;
    }
    .warn-box ul { margin: 6px 0 0; padding-left: 20px; }
    section.scene {
      background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
      padding: 20px; margin-bottom: 22px;
    }
    .scene-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px; align-items: flex-start; margin-bottom: 14px; }
    .scene-kicker { font-size: 12px; color: var(--muted); }
    .scene-meta { display: flex; flex-wrap: wrap; gap: 6px; }
    figure.shot { margin: 0 0 16px; }
    figure.shot img {
      display: block; max-width: 100%; max-height: 360px; object-fit: contain;
      border-radius: 10px; border: 1px solid var(--border); background: #0a0c10;
    }
    .cue {
      border-top: 1px solid var(--border); padding-top: 14px; margin-top: 14px;
    }
    .cue-head { display: flex; gap: 8px; align-items: center; margin-bottom: 10px; }
    .cue-num { font-size: 12px; font-weight: 700; color: var(--accent); }
    .cue-grid { display: grid; grid-template-columns: 1.15fr 1fr; gap: 16px; }
    @media (max-width: 780px) { .cue-grid { grid-template-columns: 1fr; } }
    .talk-box, .do-box {
      background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px;
    }
    .talk-box ul { margin: 0; padding-left: 18px; }
    .talk-box li { margin-bottom: 6px; font-size: 15px; }
    .actions { margin: 0; padding-left: 18px; }
    .actions li { margin-bottom: 10px; font-size: 14px; }
    .step-row { display: inline-flex; gap: 6px; align-items: baseline; cursor: pointer; }
    .value-wrap {
      margin-top: 6px; display: flex; gap: 8px; align-items: flex-start; flex-wrap: wrap;
    }
    pre.input-val {
      margin: 0; padding: 6px 9px; flex: 1 1 200px;
      background: var(--surface); border: 1px solid var(--border); border-radius: 7px;
      white-space: pre-wrap; word-break: break-word; color: var(--text); user-select: all;
    }
    .copy-btn {
      flex: 0 0 auto; cursor: pointer;
      background: var(--surface); color: var(--text); border: 1px dashed var(--accent);
      border-radius: 7px; padding: 5px 10px; font-size: 12px; font-weight: 600;
    }
    .copy-btn.copied { border-style: solid; background: var(--accent); color: #fff; }
    .copy-btn.copy-failed { border-style: solid; border-color: var(--warn-border); background: var(--warn-bg); }
    details.vo-script {
      margin-top: 14px; padding: 10px 14px; border-radius: 10px;
      border: 1px solid var(--border); background: var(--surface-2); font-size: 14px;
    }
    details.vo-script summary { cursor: pointer; font-weight: 600; color: var(--muted); }
    @media print {
      body { background: #fff; color: #111; }
      section.scene { break-inside: avoid; page-break-after: always; border-color: #ccc; background: #fff; }
      .talk-box, .do-box, .toc, details.vo-script, pre.input-val { background: #f8f9fb; border-color: #d0d7e2; color: #111; }
      .btn, .copy-btn { display: none; }
      .muted { color: #555; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="doc-head">
      <div class="kicker">Manual Presenter Storybook · ${escHtml(deck.appName)}</div>
      <h1>${escHtml(deck.title)}</h1>
      ${deck.summary ? `<p class="summary">${escHtml(deck.summary)}</p>` : ""}
      <div class="toolbar">
        <span class="pill">${deck.scenes.length} scenes · ${deck.totalCues} cues</span>
        <span class="pill">Target ~${escHtml(fmtClock(deck.totalEstimatedMs))}</span>
        <span class="pill">Storyboard v${deck.storyboardVersion}</span>
        ${deck.voVersion ? `<span class="pill">VO v${deck.voVersion}</span>` : ""}
        ${deck.polishedCueVersion ? `<span class="pill">Polished cues v${deck.polishedCueVersion}</span>` : ""}
        <button type="button" class="btn" id="toggle-scripts">Toggle all VO scripts</button>
        <button type="button" class="btn" id="print-btn">Print / Save PDF</button>
      </div>
    </header>
    ${piiBanner}
    <nav class="toc" aria-label="Scenes">
      <h4>Scenes</h4>
      <ol>${toc}</ol>
    </nav>
    <main>${scenesHtml}</main>
  </div>
  <script>
    (function () {
      function fallbackCopy(val) {
        var ta = document.createElement("textarea");
        ta.value = val;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand("copy") === true; } catch (e) { ok = false; }
        document.body.removeChild(ta);
        return ok;
      }
      function selectSiblingValue(btn) {
        var pre = btn.parentElement && btn.parentElement.querySelector("[data-input-value]");
        if (!pre || !window.getSelection) return;
        var range = document.createRange();
        range.selectNodeContents(pre);
        var sel = window.getSelection();
        if (sel) { sel.removeAllRanges(); sel.addRange(range); }
      }
      document.querySelectorAll(".copy-btn").forEach(function (btn) {
        var origLabel = btn.textContent;
        btn.addEventListener("click", function () {
          var val = btn.getAttribute("data-copy") || "";
          var showOk = function () {
            btn.classList.remove("copy-failed");
            btn.classList.add("copied");
            btn.textContent = "Copied";
            setTimeout(function () { btn.classList.remove("copied"); btn.textContent = origLabel; }, 1200);
          };
          var showFail = function () {
            btn.classList.remove("copied");
            btn.classList.add("copy-failed");
            btn.textContent = "Select & copy";
            selectSiblingValue(btn);
          };
          var tryFallback = function () {
            if (fallbackCopy(val)) showOk();
            else showFail();
          };
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(val).then(showOk, tryFallback);
          } else {
            tryFallback();
          }
        });
      });
      var scriptsBtn = document.getElementById("toggle-scripts");
      if (scriptsBtn) {
        scriptsBtn.addEventListener("click", function () {
          var list = Array.prototype.slice.call(document.querySelectorAll("details.vo-script"));
          var anyClosed = list.some(function (d) { return !d.open; });
          list.forEach(function (d) { d.open = anyClosed; });
        });
      }
      var printBtn = document.getElementById("print-btn");
      if (printBtn) printBtn.addEventListener("click", function () { window.print(); });
    })();
  </script>
</body>
</html>
`;
}
