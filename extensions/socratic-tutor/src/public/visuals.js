const DANGEROUS_SVG_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "audio",
  "video",
]);

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatInline(escaped) {
  let out = escaped;
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  return out;
}

export function renderMarkdown(raw) {
  const text = String(raw || "");
  const codeBlocks = [];
  const placeholdered = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || "", code });
    return `@@CODEBLOCK_${idx}@@`;
  });

  const blocks = placeholdered.split(/\n{2,}/);
  const htmlParts = blocks.map((block) => {
    const trimmed = block.trim();
    if (!trimmed) return "";

    const cbMatch = trimmed.match(/^@@CODEBLOCK_(\d+)@@$/);
    if (cbMatch) {
      const cb = codeBlocks[Number(cbMatch[1])];
      return `<pre><code>${escapeHtml(cb ? cb.code : "")}</code></pre>`;
    }

    const lines = trimmed.split("\n");
    if (lines.every((l) => /^[-*]\s+/.test(l.trim()))) {
      const items = lines
        .map((l) => `<li>${formatInline(escapeHtml(l.trim().replace(/^[-*]\s+/, "")))}</li>`)
        .join("");
      return `<ul>${items}</ul>`;
    }
    if (lines.every((l) => /^\d+\.\s+/.test(l.trim()))) {
      const items = lines
        .map((l) => `<li>${formatInline(escapeHtml(l.trim().replace(/^\d+\.\s+/, "")))}</li>`)
        .join("");
      return `<ol>${items}</ol>`;
    }

    const inline = lines
      .map((l) => {
        const m = l.trim().match(/^@@CODEBLOCK_(\d+)@@$/);
        if (m) {
          const cb = codeBlocks[Number(m[1])];
          return `</p><pre><code>${escapeHtml(cb ? cb.code : "")}</code></pre><p>`;
        }
        return formatInline(escapeHtml(l));
      })
      .join("<br />");
    return `<p>${inline}</p>`;
  });

  return htmlParts.join("");
}

export function sanitizeSvg(svgMarkup) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(String(svgMarkup || ""), "image/svg+xml");
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) {
    return null;
  }

  const walk = (el) => {
    const children = [...el.children];
    for (const child of children) {
      const tag = child.tagName.toLowerCase();
      if (DANGEROUS_SVG_TAGS.has(tag)) {
        child.remove();
        continue;
      }
      for (const attr of [...child.attributes]) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim().toLowerCase();
        if (
          name.startsWith("on") ||
          ((name === "href" || name === "xlink:href" || name === "src") &&
            (val.startsWith("javascript:") || val.startsWith("data:text/html")))
        ) {
          child.removeAttribute(attr.name);
        }
      }
      walk(child);
    }
  };

  for (const attr of [...root.attributes]) {
    if (attr.name.toLowerCase().startsWith("on")) {
      root.removeAttribute(attr.name);
    }
  }
  walk(root);
  return document.importNode(root, true);
}

export function buildWidgetDocument(snippet, theme) {
  const isLight = theme === "light";
  const bg = isLight ? "#eff1f5" : "#181926";
  const card = isLight ? "#ffffff" : "#24273a";
  const text = isLight ? "#26293d" : "#cad3f5";
  const muted = isLight ? "#5c5f77" : "#a5adcb";
  const accent = isLight ? "#1e66f5" : "#8aadf4";
  const ok = isLight ? "#2d8a39" : "#a6da95";
  const warn = isLight ? "#b56500" : "#eed49f";
  const err = isLight ? "#c91f43" : "#ed8796";
  const border = isLight ? "#ccd0da" : "#363a4f";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  :root {
    --bg: ${bg};
    --card: ${card};
    --text: ${text};
    --muted: ${muted};
    --accent: ${accent};
    --ok: ${ok};
    --warn: ${warn};
    --err: ${err};
    --border: ${border};
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 12px;
    background: var(--bg);
    color: var(--text);
    font: 13.5px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  button {
    font: inherit;
    padding: 5px 11px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--card);
    color: var(--text);
    cursor: pointer;
  }
  button:hover { border-color: var(--accent); }
  input[type="range"] { accent-color: var(--accent); }
  code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
</head>
<body>${snippet}</body>
</html>`;
}

export function renderArtifactCard(artifact, opts = {}) {
  const theme = document.documentElement.getAttribute("data-theme") || "dark";
  const card = document.createElement("div");
  card.className = "visual-card";
  card.dataset.artifactType = artifact.type;

  const head = document.createElement("div");
  head.className = "visual-head";

  const titleWrap = document.createElement("div");
  titleWrap.style.display = "flex";
  titleWrap.style.alignItems = "center";
  titleWrap.style.gap = "6px";

  const badge = document.createElement("span");
  badge.className =
    artifact.type === "widget"
      ? "pill pill-mauve"
      : artifact.type === "svg"
        ? "pill pill-info"
        : artifact.type === "code"
          ? "pill pill-ok"
          : "pill pill-peach";
  badge.textContent = artifact.type === "widget" ? "interactive" : artifact.type;

  const title = document.createElement("span");
  title.className = "visual-title";
  title.textContent = artifact.title;

  titleWrap.append(badge, title);

  const tools = document.createElement("div");
  tools.className = "visual-tools";
  head.append(titleWrap, tools);
  card.append(head);

  if (artifact.type === "svg") {
    const wrap = document.createElement("div");
    wrap.className = "svg-wrap";
    const clean = sanitizeSvg(artifact.svg);
    if (clean) {
      wrap.append(clean);
    } else {
      wrap.textContent = "Could not render SVG diagram safely.";
    }
    card.append(wrap);
  } else if (artifact.type === "widget") {
    const frame = document.createElement("iframe");
    frame.className = "widget-frame";
    // Isolated sandbox: scripts allowed for interactive demos, no same-origin access to sidecar/token.
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.title = artifact.title;
    frame.style.height = `${artifact.height || 260}px`;
    const srcdoc = buildWidgetDocument(artifact.html, theme);
    frame.srcdoc = srcdoc;

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "mini-btn";
    resetBtn.textContent = "Reset";
    resetBtn.addEventListener("click", () => {
      frame.srcdoc = buildWidgetDocument(
        artifact.html,
        document.documentElement.getAttribute("data-theme") || "dark",
      );
    });
    tools.append(resetBtn);

    if (opts.onExpand) {
      const expandBtn = document.createElement("button");
      expandBtn.type = "button";
      expandBtn.className = "mini-btn";
      expandBtn.textContent = "Expand";
      expandBtn.addEventListener("click", () => opts.onExpand(artifact));
      tools.append(expandBtn);
    }

    card.append(frame);
  } else if (artifact.type === "code") {
    const langTag = document.createElement("span");
    langTag.className = "meta-text";
    langTag.textContent = artifact.language || "code";
    tools.append(langTag);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "mini-btn";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", () => {
      navigator.clipboard?.writeText(artifact.code).then(() => {
        copyBtn.textContent = "Copied";
        setTimeout(() => {
          copyBtn.textContent = "Copy";
        }, 1200);
      });
    });
    tools.append(copyBtn);

    const pre = document.createElement("pre");
    pre.className = "code-pre";
    const code = document.createElement("code");
    code.textContent = artifact.code;
    pre.append(code);
    card.append(pre);

    if (artifact.expectedOutput) {
      const revealBox = document.createElement("div");
      revealBox.className = "reveal-box";

      const revealBtn = document.createElement("button");
      revealBtn.type = "button";
      revealBtn.className = "mini-btn";
      revealBtn.textContent = artifact.revealPrompt || "Reveal expected output";

      const output = document.createElement("div");
      output.className = "reveal-output";
      output.textContent = artifact.expectedOutput;
      output.hidden = true;

      revealBtn.addEventListener("click", () => {
        output.hidden = !output.hidden;
        revealBtn.textContent = output.hidden
          ? artifact.revealPrompt || "Reveal expected output"
          : "Hide output";
      });

      revealBox.append(revealBtn, output);
      card.append(revealBox);
    }
  } else if (artifact.type === "comparison") {
    const table = document.createElement("table");
    table.className = "comparison-table";
    const thead = document.createElement("thead");
    const tr = document.createElement("tr");
    for (const label of ["Aspect", artifact.leftLabel, artifact.rightLabel]) {
      const th = document.createElement("th");
      th.textContent = label;
      tr.append(th);
    }
    thead.append(tr);
    table.append(thead);

    const tbody = document.createElement("tbody");
    for (const row of artifact.rows || []) {
      const r = document.createElement("tr");
      for (const cell of [row.aspect, row.left, row.right]) {
        const td = document.createElement("td");
        td.textContent = cell;
        r.append(td);
      }
      tbody.append(r);
    }
    table.append(tbody);
    card.append(table);
  }

  if (artifact.caption) {
    const cap = document.createElement("div");
    cap.className = "visual-caption";
    cap.textContent = artifact.caption;
    card.append(cap);
  }

  return card;
}
