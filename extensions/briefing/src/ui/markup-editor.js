(() => {
  const COLORS = [
    { name: "red", hex: "#ef4444" },
    { name: "amber", hex: "#f59e0b" },
    { name: "indigo", hex: "#4f46e5" },
    { name: "green", hex: "#10b981" },
  ];

  const SVG_NS = "http://www.w3.org/2000/svg";

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      node.setAttribute(k, String(v));
    }
    return node;
  }

  function clamp01(v) {
    return Math.max(0, Math.min(1, v));
  }

  function simplifyPoints(pts, maxPts) {
    if (!Array.isArray(pts) || pts.length <= maxPts) return pts || [];
    const step = (pts.length - 1) / (maxPts - 1);
    const out = [];
    for (let i = 0; i < maxPts; i += 1) {
      out.push(pts[Math.round(i * step)]);
    }
    return out;
  }

  function colorHex(nameOrHex) {
    const found = COLORS.find((c) => c.name === nameOrHex || c.hex === nameOrHex);
    return found ? found.hex : "#ef4444";
  }

  function createMarkupEditor(options) {
    const briefingId = options.briefingId;
    const modal = document.getElementById("markup-modal");
    const titleEl = document.getElementById("markup-modal-title");
    const toolbarEl = document.getElementById("markup-toolbar");
    const stageWrap = document.getElementById("markup-stage-wrap");
    const railList = document.getElementById("markup-rail-list");
    const statusEl = document.getElementById("markup-status");
    const btnClose = document.getElementById("btn-markup-close");
    const btnCancel = document.getElementById("btn-markup-cancel");
    const btnSave = document.getElementById("btn-markup-save");

    const editorState = {
      open: false,
      context: null, // { mediaKey, mediaKind, location, sectionIndex, sourceAlt, sourceSrc, mermaidSource, svgMarkup, onSave }
      tool: "pin",
      color: "red",
      items: [],
      selectedNumber: null,
      drawing: null,
      stageInner: null,
      overlaySvg: null,
      pinsLayer: null,
      baseMediaEl: null,
    };

    function renumber() {
      editorState.items.forEach((it, idx) => {
        it.number = idx + 1;
      });
    }

    function setStatus(msg, isError) {
      statusEl.textContent = msg || "";
      statusEl.classList.toggle("error-text", Boolean(isError));
    }

    function close() {
      editorState.open = false;
      editorState.drawing = null;
      editorState.context = null;
      modal.classList.add("hidden");
      stageWrap.replaceChildren();
      railList.replaceChildren();
      setStatus("");
    }

    function buildToolbar() {
      toolbarEl.replaceChildren();
      const isMermaid = editorState.context && editorState.context.mediaKind === "mermaid";
      const tools = [
        ...(isMermaid ? [{ id: "mermaid-node", label: "Node" }] : []),
        { id: "pin", label: "Pin" },
        { id: "box", label: "Box" },
        { id: "arrow", label: "Arrow" },
        { id: "freehand", label: "Draw" },
      ];

      const toolGroup = el("div", "markup-tool-group");
      for (const t of tools) {
        const b = el(
          "button",
          `ghost-btn small markup-tool-btn${editorState.tool === t.id ? " active" : ""}`,
          t.label,
        );
        b.type = "button";
        b.dataset.tool = t.id;
        b.addEventListener("click", () => {
          editorState.tool = t.id;
          buildToolbar();
          updateCursorMode();
        });
        toolGroup.appendChild(b);
      }
      toolbarEl.appendChild(toolGroup);

      const colorGroup = el("div", "markup-color-group");
      for (const c of COLORS) {
        const sw = el("button", `color-swatch${editorState.color === c.name ? " active" : ""}`);
        sw.type = "button";
        sw.dataset.color = c.name;
        sw.title = c.name;
        sw.setAttribute("aria-label", `Color ${c.name}`);
        sw.style.background = c.hex;
        sw.addEventListener("click", () => {
          editorState.color = c.name;
          buildToolbar();
        });
        colorGroup.appendChild(sw);
      }
      toolbarEl.appendChild(colorGroup);

      const actGroup = el("div", "markup-action-group");
      const undoBtn = el("button", "ghost-btn small", "Undo");
      undoBtn.type = "button";
      undoBtn.disabled = editorState.items.length === 0;
      undoBtn.addEventListener("click", () => {
        editorState.items.pop();
        renumber();
        renderOverlay();
        renderRail();
        buildToolbar();
      });

      const clearBtn = el("button", "ghost-btn small", "Clear");
      clearBtn.type = "button";
      clearBtn.disabled = editorState.items.length === 0;
      clearBtn.addEventListener("click", () => {
        editorState.items = [];
        editorState.selectedNumber = null;
        renderOverlay();
        renderRail();
        buildToolbar();
      });

      actGroup.appendChild(undoBtn);
      actGroup.appendChild(clearBtn);
      toolbarEl.appendChild(actGroup);
    }

    function updateCursorMode() {
      if (!editorState.stageInner) return;
      editorState.stageInner.dataset.tool = editorState.tool;
    }

    function getAnchorPoint(item) {
      if (item.kind === "box") return { x: item.x || 0, y: item.y || 0 };
      if (item.kind === "arrow") return { x: item.x || 0, y: item.y || 0 };
      if (item.kind === "freehand" && Array.isArray(item.points) && item.points.length > 0) {
        return item.points[0];
      }
      return { x: item.x || 0, y: item.y || 0 };
    }

    function renderOverlay() {
      if (!editorState.overlaySvg || !editorState.pinsLayer) return;
      const svg = editorState.overlaySvg;
      const pinsLayer = editorState.pinsLayer;
      svg.replaceChildren();
      pinsLayer.replaceChildren();

      const defs = svgEl("defs");
      for (const c of COLORS) {
        const marker = svgEl("marker", {
          id: `arrow-${c.name}`,
          viewBox: "0 0 10 10",
          refX: "8",
          refY: "5",
          markerWidth: "6",
          markerHeight: "6",
          orient: "auto-start-reverse",
        });
        marker.appendChild(svgEl("path", { d: "M 0 1 L 10 5 L 0 9 z", fill: c.hex }));
        defs.appendChild(marker);
      }
      svg.appendChild(defs);

      const allItems = editorState.drawing
        ? [...editorState.items, editorState.drawing]
        : editorState.items;

      for (const item of allItems) {
        const hex = colorHex(item.color);
        const isSelected = editorState.selectedNumber === item.number;
        const strokeWidth = isSelected ? 6 : 4;

        if (item.kind === "box") {
          svg.appendChild(
            svgEl("rect", {
              x: (item.x || 0) * 1000,
              y: (item.y || 0) * 1000,
              width: Math.max(4, (item.w || 0) * 1000),
              height: Math.max(4, (item.h || 0) * 1000),
              rx: 6,
              fill: hex,
              "fill-opacity": "0.14",
              stroke: hex,
              "stroke-width": strokeWidth,
            }),
          );
        } else if (item.kind === "arrow") {
          svg.appendChild(
            svgEl("line", {
              x1: (item.x || 0) * 1000,
              y1: (item.y || 0) * 1000,
              x2: (item.x2 || 0) * 1000,
              y2: (item.y2 || 0) * 1000,
              stroke: hex,
              "stroke-width": strokeWidth + 1,
              "stroke-linecap": "round",
              "marker-end": `url(#arrow-${COLORS.some((c) => c.name === item.color) ? item.color : "red"})`,
            }),
          );
        } else if (
          item.kind === "freehand" &&
          Array.isArray(item.points) &&
          item.points.length > 1
        ) {
          const d = item.points
            .map(
              (pt, i) =>
                `${(i === 0 ? "M " : "L ") + (pt.x * 1000).toFixed(1)} ${(pt.y * 1000).toFixed(1)}`,
            )
            .join(" ");
          svg.appendChild(
            svgEl("path", {
              d,
              fill: "none",
              stroke: hex,
              "stroke-width": strokeWidth + 2,
              "stroke-opacity": "0.75",
              "stroke-linecap": "round",
              "stroke-linejoin": "round",
            }),
          );
        }

        if (item.number) {
          const anchor = getAnchorPoint(item);
          const badge = el(
            "button",
            `markup-pin-badge${isSelected ? " selected" : ""}`,
            String(item.number),
          );
          badge.type = "button";
          badge.style.left = `${(anchor.x * 100).toFixed(2)}%`;
          badge.style.top = `${(anchor.y * 100).toFixed(2)}%`;
          badge.style.background = hex;
          badge.title = item.comment || item.nodeLabel || `#${item.number}`;
          badge.addEventListener("pointerdown", (ev) => ev.stopPropagation());
          badge.addEventListener("click", (ev) => {
            ev.stopPropagation();
            editorState.selectedNumber = item.number;
            renderOverlay();
            renderRail(item.number);
          });
          pinsLayer.appendChild(badge);
        }
      }
    }

    function renderRail(focusNumber) {
      railList.replaceChildren();
      if (editorState.items.length === 0) {
        const hint =
          editorState.context && editorState.context.mediaKind === "mermaid"
            ? "Click any Mermaid node, or choose Pin / Box / Arrow / Draw and mark the diagram."
            : "Pick Pin, Box, Arrow, or Draw and click or drag on the image to add markups.";
        railList.appendChild(el("p", "muted markup-empty-hint", hint));
        return;
      }

      for (const item of editorState.items) {
        const card = el(
          "div",
          `markup-rail-card${editorState.selectedNumber === item.number ? " selected" : ""}`,
        );
        card.dataset.markupNumber = String(item.number);

        const head = el("div", "markup-rail-head");
        const left = el("div", "markup-rail-meta");
        const numPill = el("span", "markup-num-pill", `#${item.number}`);
        numPill.style.background = colorHex(item.color);
        left.appendChild(numPill);
        left.appendChild(el("span", "markup-kind-tag", item.kind));
        if (item.nodeLabel || item.nodeId) {
          left.appendChild(el("span", "markup-node-tag", item.nodeLabel || item.nodeId));
        }
        head.appendChild(left);

        const delBtn = el("button", "ghost-btn small", "Delete");
        delBtn.type = "button";
        delBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          editorState.items = editorState.items.filter((x) => x !== item);
          renumber();
          editorState.selectedNumber = null;
          renderOverlay();
          renderRail();
          buildToolbar();
        });
        head.appendChild(delBtn);
        card.appendChild(head);

        const ta = el("textarea", "markup-rail-textarea");
        ta.rows = 2;
        ta.placeholder = "Describe what to change or verify here...";
        ta.value = item.comment || "";
        ta.addEventListener("focus", () => {
          if (editorState.selectedNumber !== item.number) {
            editorState.selectedNumber = item.number;
            renderOverlay();
          }
        });
        ta.addEventListener("input", () => {
          item.comment = ta.value;
        });
        card.appendChild(ta);

        card.addEventListener("click", () => {
          editorState.selectedNumber = item.number;
          renderOverlay();
        });

        railList.appendChild(card);
        if (focusNumber === item.number) {
          setTimeout(() => {
            ta.focus();
            card.scrollIntoView({ block: "nearest", behavior: "smooth" });
          }, 0);
        }
      }
    }

    function normalizedFromEvent(ev) {
      const rect = editorState.stageInner.getBoundingClientRect();
      return {
        x: clamp01((ev.clientX - rect.left) / Math.max(1, rect.width)),
        y: clamp01((ev.clientY - rect.top) / Math.max(1, rect.height)),
      };
    }

    function detectMermaidNode(ev) {
      if (!editorState.context || editorState.context.mediaKind !== "mermaid") return null;
      if (!editorState.baseMediaEl) return null;
      // Temporarily inspect the element directly under pointer inside the Mermaid SVG
      const els = document.elementsFromPoint(ev.clientX, ev.clientY);
      for (const node of els) {
        if (!editorState.baseMediaEl.contains(node)) continue;
        const g = node.closest("g.node, g.edgeLabel, g.cluster, g.actor");
        if (!g || !editorState.baseMediaEl.contains(g)) continue;
        const gRect = g.getBoundingClientRect();
        const sRect = editorState.stageInner.getBoundingClientRect();
        const cx = clamp01((gRect.left + gRect.width / 2 - sRect.left) / Math.max(1, sRect.width));
        const cy = clamp01((gRect.top + gRect.height / 2 - sRect.top) / Math.max(1, sRect.height));
        const rawText = (g.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
        const nodeId = (g.getAttribute("data-id") || g.getAttribute("id") || "")
          .trim()
          .slice(0, 120);
        return {
          x: cx,
          y: cy,
          nodeId: nodeId || undefined,
          nodeLabel: rawText || nodeId || "diagram node",
        };
      }
      return null;
    }

    function bindStagePointerEvents(stageInner) {
      stageInner.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0) return;
        ev.preventDefault();
        const pt = normalizedFromEvent(ev);

        if (editorState.tool === "mermaid-node") {
          const hit = detectMermaidNode(ev);
          const nextNum = editorState.items.length + 1;
          const item = hit
            ? {
                number: nextNum,
                kind: "mermaid-node",
                color: editorState.color,
                comment: "",
                x: hit.x,
                y: hit.y,
                ...(hit.nodeId ? { nodeId: hit.nodeId } : {}),
                ...(hit.nodeLabel ? { nodeLabel: hit.nodeLabel } : {}),
              }
            : {
                number: nextNum,
                kind: "pin",
                color: editorState.color,
                comment: "",
                x: pt.x,
                y: pt.y,
              };
          editorState.items.push(item);
          editorState.selectedNumber = item.number;
          renderOverlay();
          renderRail(item.number);
          buildToolbar();
          return;
        }

        if (editorState.tool === "pin") {
          const nextNum = editorState.items.length + 1;
          const item = {
            number: nextNum,
            kind: "pin",
            color: editorState.color,
            comment: "",
            x: pt.x,
            y: pt.y,
          };
          editorState.items.push(item);
          editorState.selectedNumber = item.number;
          renderOverlay();
          renderRail(item.number);
          buildToolbar();
          return;
        }

        stageInner.setPointerCapture(ev.pointerId);
        if (editorState.tool === "box") {
          editorState.drawing = {
            kind: "box",
            color: editorState.color,
            startX: pt.x,
            startY: pt.y,
            x: pt.x,
            y: pt.y,
            w: 0,
            h: 0,
          };
        } else if (editorState.tool === "arrow") {
          editorState.drawing = {
            kind: "arrow",
            color: editorState.color,
            x: pt.x,
            y: pt.y,
            x2: pt.x,
            y2: pt.y,
          };
        } else if (editorState.tool === "freehand") {
          editorState.drawing = {
            kind: "freehand",
            color: editorState.color,
            points: [pt],
          };
        }
        renderOverlay();
      });

      stageInner.addEventListener("pointermove", (ev) => {
        if (!editorState.drawing) return;
        const pt = normalizedFromEvent(ev);
        const d = editorState.drawing;
        if (d.kind === "box") {
          d.x = Math.min(d.startX, pt.x);
          d.y = Math.min(d.startY, pt.y);
          d.w = Math.abs(pt.x - d.startX);
          d.h = Math.abs(pt.y - d.startY);
        } else if (d.kind === "arrow") {
          d.x2 = pt.x;
          d.y2 = pt.y;
        } else if (d.kind === "freehand") {
          const prev = d.points[d.points.length - 1];
          if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 0.004) {
            d.points.push(pt);
          }
        }
        renderOverlay();
      });

      stageInner.addEventListener("pointerup", () => {
        if (!editorState.drawing) return;
        const d = editorState.drawing;
        editorState.drawing = null;

        let finalized = null;
        const nextNum = editorState.items.length + 1;
        if (d.kind === "box" && (d.w >= 0.01 || d.h >= 0.01)) {
          finalized = {
            number: nextNum,
            kind: "box",
            color: d.color,
            comment: "",
            x: Number(d.x.toFixed(4)),
            y: Number(d.y.toFixed(4)),
            w: Number(d.w.toFixed(4)),
            h: Number(d.h.toFixed(4)),
          };
        } else if (d.kind === "arrow" && Math.hypot(d.x2 - d.x, d.y2 - d.y) >= 0.015) {
          finalized = {
            number: nextNum,
            kind: "arrow",
            color: d.color,
            comment: "",
            x: Number(d.x.toFixed(4)),
            y: Number(d.y.toFixed(4)),
            x2: Number(d.x2.toFixed(4)),
            y2: Number(d.y2.toFixed(4)),
          };
        } else if (d.kind === "freehand" && d.points.length >= 2) {
          finalized = {
            number: nextNum,
            kind: "freehand",
            color: d.color,
            comment: "",
            points: simplifyPoints(d.points, 200).map((p) => ({
              x: Number(p.x.toFixed(4)),
              y: Number(p.y.toFixed(4)),
            })),
          };
        }

        if (finalized) {
          editorState.items.push(finalized);
          editorState.selectedNumber = finalized.number;
          renderOverlay();
          renderRail(finalized.number);
          buildToolbar();
        } else {
          renderOverlay();
        }
      });
    }

    function drawMarkupsOnCanvas(ctx, width, height, items) {
      const scale = Math.max(1, width / 900);
      for (const item of items) {
        const hex = colorHex(item.color);
        ctx.save();
        ctx.strokeStyle = hex;
        ctx.fillStyle = hex;
        ctx.lineWidth = 3.5 * scale;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";

        if (item.kind === "box") {
          const x = (item.x || 0) * width;
          const y = (item.y || 0) * height;
          const w = (item.w || 0) * width;
          const h = (item.h || 0) * height;
          ctx.globalAlpha = 0.16;
          ctx.fillRect(x, y, w, h);
          ctx.globalAlpha = 1;
          ctx.strokeRect(x, y, w, h);
        } else if (item.kind === "arrow") {
          const x1 = (item.x || 0) * width;
          const y1 = (item.y || 0) * height;
          const x2 = (item.x2 || 0) * width;
          const y2 = (item.y2 || 0) * height;
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          // Arrowhead
          const angle = Math.atan2(y2 - y1, x2 - x1);
          const headLen = 14 * scale;
          ctx.beginPath();
          ctx.moveTo(x2, y2);
          ctx.lineTo(
            x2 - headLen * Math.cos(angle - Math.PI / 6),
            y2 - headLen * Math.sin(angle - Math.PI / 6),
          );
          ctx.lineTo(
            x2 - headLen * Math.cos(angle + Math.PI / 6),
            y2 - headLen * Math.sin(angle + Math.PI / 6),
          );
          ctx.closePath();
          ctx.fill();
        } else if (
          item.kind === "freehand" &&
          Array.isArray(item.points) &&
          item.points.length > 1
        ) {
          ctx.globalAlpha = 0.8;
          ctx.lineWidth = 5 * scale;
          ctx.beginPath();
          item.points.forEach((pt, i) => {
            if (i === 0) ctx.moveTo(pt.x * width, pt.y * height);
            else ctx.lineTo(pt.x * width, pt.y * height);
          });
          ctx.stroke();
          ctx.globalAlpha = 1;
        }

        // Draw crisp numbered pin badge
        const anchor = getAnchorPoint(item);
        const cx = anchor.x * width;
        const cy = anchor.y * height;
        const r = 13 * scale;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fillStyle = hex;
        ctx.fill();
        ctx.lineWidth = 2.2 * scale;
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.font = `bold ${Math.round(13 * scale)}px -apple-system, BlinkMacSystemFont, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(item.number), cx, cy + 0.5 * scale);
        ctx.restore();
      }
    }

    function loadImageElement(src) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("Could not load base graphic for PNG export"));
        img.src = src;
      });
    }

    async function exportAnnotatedPngDataUrl() {
      const ctxInfo = editorState.context;
      if (!ctxInfo) return null;
      const canvas = document.createElement("canvas");
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) return null;

      const isDark = document.documentElement.getAttribute("data-theme") === "dark";
      const bgColor = isDark ? "#18181b" : "#ffffff";

      if (ctxInfo.mediaKind === "image" && editorState.baseMediaEl) {
        const imgEl = editorState.baseMediaEl;
        const natW = imgEl.naturalWidth || imgEl.clientWidth || 800;
        const natH = imgEl.naturalHeight || imgEl.clientHeight || 600;
        const scale = Math.min(1, 1920 / Math.max(natW, natH));
        canvas.width = Math.max(1, Math.round(natW * scale));
        canvas.height = Math.max(1, Math.round(natH * scale));
        ctx2d.fillStyle = bgColor;
        ctx2d.fillRect(0, 0, canvas.width, canvas.height);
        ctx2d.drawImage(imgEl, 0, 0, canvas.width, canvas.height);
      } else if (ctxInfo.mediaKind === "mermaid" && editorState.baseMediaEl) {
        const origSvg = editorState.baseMediaEl;
        const rect = origSvg.getBoundingClientRect();
        const cloned = origSvg.cloneNode(true);
        const w = Math.max(320, Math.round(rect.width || 900));
        const h = Math.max(200, Math.round(rect.height || 500));
        cloned.setAttribute("xmlns", SVG_NS);
        cloned.setAttribute("width", String(w));
        cloned.setAttribute("height", String(h));
        if (!cloned.getAttribute("viewBox")) {
          cloned.setAttribute("viewBox", `0 0 ${w} ${h}`);
        }
        const serialized = new XMLSerializer().serializeToString(cloned);
        const dataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`;
        const dpr = Math.min(2, 1920 / Math.max(w, h));
        canvas.width = Math.max(1, Math.round(w * dpr));
        canvas.height = Math.max(1, Math.round(h * dpr));
        ctx2d.fillStyle = bgColor;
        ctx2d.fillRect(0, 0, canvas.width, canvas.height);
        try {
          const rasterImg = await loadImageElement(dataUri);
          ctx2d.drawImage(rasterImg, 0, 0, canvas.width, canvas.height);
        } catch {
          // If SVG rasterization fails, still export the markup coordinates canvas cleanly
        }
      } else {
        return null;
      }

      drawMarkupsOnCanvas(ctx2d, canvas.width, canvas.height, editorState.items);
      try {
        return canvas.toDataURL("image/png");
      } catch {
        // Cross-origin remote image without CORS headers tainted the canvas; degrade gracefully to structured-only.
        return null;
      }
    }

    async function uploadSnapshot(dataUrl) {
      const res = await fetch(`/api/briefings/${encodeURIComponent(briefingId)}/markups/snapshot`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dataUrl }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Snapshot upload failed (${res.status})`);
      }
      return await res.json();
    }

    async function handleSave() {
      const ctxInfo = editorState.context;
      if (!ctxInfo) return;
      btnSave.disabled = true;
      btnSave.textContent = "Saving...";
      setStatus("");

      try {
        renumber();
        let annotatedImageName;
        let annotatedImageUrl;

        if (editorState.items.length > 0) {
          const dataUrl = await exportAnnotatedPngDataUrl();
          if (dataUrl) {
            const uploaded = await uploadSnapshot(dataUrl);
            annotatedImageName = uploaded.name;
            annotatedImageUrl = uploaded.url;
          }
        }

        const result = {
          mediaKey: ctxInfo.mediaKey,
          location: ctxInfo.location,
          sectionIndex: ctxInfo.sectionIndex,
          mediaKind: ctxInfo.mediaKind,
          ...(ctxInfo.sourceAlt ? { sourceAlt: ctxInfo.sourceAlt } : {}),
          ...(ctxInfo.sourceSrc ? { sourceSrc: ctxInfo.sourceSrc } : {}),
          ...(ctxInfo.mermaidSource ? { mermaidSource: ctxInfo.mermaidSource } : {}),
          ...(annotatedImageName ? { annotatedImageName } : {}),
          ...(annotatedImageUrl ? { annotatedImageUrl } : {}),
          items: editorState.items.map((it) => ({ ...it })),
          updatedAt: Date.now(),
          ...(editorState.items.length === 0 ? { deleted: true } : {}),
        };

        const onSave = ctxInfo.onSave;
        close();
        onSave(result);
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), true);
      } finally {
        btnSave.disabled = false;
        btnSave.textContent = "Save markups";
      }
    }

    function open(ctxInfo) {
      editorState.open = true;
      editorState.context = ctxInfo;
      editorState.tool = ctxInfo.mediaKind === "mermaid" ? "mermaid-node" : "pin";
      editorState.color = "red";
      editorState.items = Array.isArray(ctxInfo.initialItems)
        ? ctxInfo.initialItems.map((it) => ({ ...it }))
        : [];
      renumber();
      editorState.selectedNumber = editorState.items.length > 0 ? 1 : null;
      editorState.drawing = null;

      titleEl.textContent =
        ctxInfo.mediaKind === "mermaid"
          ? "Markup Mermaid Diagram"
          : `Markup Image${ctxInfo.sourceAlt ? ` — ${ctxInfo.sourceAlt}` : ""}`;
      setStatus("");

      stageWrap.replaceChildren();
      const stageInner = el("div", "markup-stage-inner");
      editorState.stageInner = stageInner;

      if (ctxInfo.mediaKind === "image") {
        const img = document.createElement("img");
        img.className = "markup-base-image";
        img.alt = ctxInfo.sourceAlt || "Annotated image";
        img.draggable = false;
        img.src = ctxInfo.sourceSrc;
        editorState.baseMediaEl = img;
        stageInner.appendChild(img);
      } else {
        const svgHost = el("div", "markup-base-svg-host");
        svgHost.innerHTML = ctxInfo.svgMarkup || "";
        const svgNode = svgHost.querySelector("svg");
        editorState.baseMediaEl = svgNode || svgHost;
        stageInner.appendChild(svgHost);
      }

      const overlaySvg = svgEl("svg", {
        class: "markup-overlay-svg",
        viewBox: "0 0 1000 1000",
        preserveAspectRatio: "none",
      });
      const pinsLayer = el("div", "markup-pins-layer");
      editorState.overlaySvg = overlaySvg;
      editorState.pinsLayer = pinsLayer;
      stageInner.appendChild(overlaySvg);
      stageInner.appendChild(pinsLayer);
      stageWrap.appendChild(stageInner);

      bindStagePointerEvents(stageInner);
      buildToolbar();
      updateCursorMode();
      renderOverlay();
      renderRail();

      modal.classList.remove("hidden");
    }

    btnClose.addEventListener("click", close);
    btnCancel.addEventListener("click", close);
    btnSave.addEventListener("click", () => {
      void handleSave();
    });
    modal.addEventListener("click", (ev) => {
      if (ev.target === modal) close();
    });

    return {
      open,
      close,
      isOpen: () => editorState.open,
    };
  }

  window.BriefingMarkupEditor = { create: createMarkupEditor };
})();
