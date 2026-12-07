const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  }
  return el;
}

function truncate(str, max) {
  const s = String(str || "");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function bezierPath(x1, y1, x2, y2, vertical = false) {
  if (vertical) {
    const dy = (y2 - y1) * 0.5;
    return `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
  }
  const dx = (x2 - x1) * 0.5;
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function computeConceptLayout(session) {
  const positions = new Map();
  const concepts = session.concepts || [];
  const hubId = "__hub__";

  if (concepts.length === 0) {
    positions.set(hubId, { x: 0, y: 0, w: 190, h: 58 });
    return positions;
  }

  // Compute topological depth from prerequisites/builds_on + parentId.
  const incoming = new Map();
  for (const c of concepts) incoming.set(c.id, new Set());
  for (const c of concepts) {
    if (c.parentId && incoming.has(c.parentId)) {
      incoming.get(c.id)?.add(c.parentId);
    }
  }
  for (const d of session.dependencies || []) {
    if (
      (d.kind === "prerequisite" || d.kind === "builds_on") &&
      incoming.has(d.to) &&
      d.from !== d.to
    ) {
      incoming.get(d.to)?.add(d.from);
    }
  }

  const depth = new Map();
  const visit = (id, stack = new Set()) => {
    if (depth.has(id)) return depth.get(id);
    if (stack.has(id)) return 1;
    stack.add(id);
    const parents = [...(incoming.get(id) || [])];
    let maxP = 0;
    for (const p of parents) {
      maxP = Math.max(maxP, visit(p, stack));
    }
    stack.delete(id);
    const d = maxP + 1;
    depth.set(id, d);
    return d;
  };

  for (const c of concepts) visit(c.id);

  const columns = new Map();
  for (const c of concepts) {
    const col = depth.get(c.id) || 1;
    if (!columns.has(col)) columns.set(col, []);
    columns.get(col).push(c);
  }

  const colGap = 236;
  const rowGap = 96;
  const sortedCols = [...columns.keys()].sort((a, b) => a - b);

  positions.set(hubId, { x: 0, y: 0, w: 190, h: 58 });

  for (const col of sortedCols) {
    const list = columns.get(col);
    const totalH = (list.length - 1) * rowGap;
    list.forEach((c, idx) => {
      positions.set(c.id, {
        x: col * colGap,
        y: idx * rowGap - totalH / 2,
        w: 184,
        h: 64,
      });
    });
  }

  return positions;
}

function computeTreeLayout(session) {
  const positions = new Map();
  const nodes = session.nodes || {};
  const rootId = session.rootNodeId;
  if (!rootId || !nodes[rootId]) return positions;

  const childrenOf = new Map();
  for (const id of Object.keys(nodes)) childrenOf.set(id, []);
  for (const n of Object.values(nodes)) {
    if (n.parentId && childrenOf.has(n.parentId)) {
      childrenOf.get(n.parentId).push(n.id);
    }
  }
  for (const list of childrenOf.values()) {
    list.sort((a, b) => (nodes[a]?.timestamp || "").localeCompare(nodes[b]?.timestamp || ""));
  }

  // Assign vertical slots cleanly by DFS leaf ordering (left-to-right timeline).
  const colGap = 228;
  const rowGap = 92;
  let nextLeafRow = 0;

  const place = (id, depth) => {
    const kids = childrenOf.get(id) || [];
    if (kids.length === 0) {
      const y = nextLeafRow * rowGap;
      nextLeafRow += 1;
      positions.set(id, { x: depth * colGap, y, w: 182, h: 64 });
      return y;
    }
    const childYs = kids.map((k) => place(k, depth + 1));
    const midY = (childYs[0] + childYs[childYs.length - 1]) / 2;
    positions.set(id, { x: depth * colGap, y: midY, w: 182, h: 64 });
    return midY;
  };

  place(rootId, 0);
  return positions;
}

export class MindmapController {
  constructor(opts) {
    this.svg = opts.svg;
    this.viewport = opts.viewport;
    this.edgesLayer = opts.edgesLayer;
    this.nodesLayer = opts.nodesLayer;
    this.emptyEl = opts.emptyEl;
    this.legendEl = opts.legendEl;
    this.onSelectConcept = opts.onSelectConcept;
    this.onSelectThought = opts.onSelectThought;

    this.mode = "concepts";
    this.session = null;
    this.selectedId = null;
    this.peekingNodeId = null;
    this.customOffsets = new Map();

    this.tx = 40;
    this.ty = 140;
    this.scale = 1;
    this.lastFittedKey = "";

    this.panState = null;
    this.dragNode = null;

    this.bindInteractions();
  }

  setMode(mode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.selectedId = null;
    this.lastFittedKey = "";
    this.render();
    this.fitToView();
  }

  setSelection(id) {
    this.selectedId = id;
    this.render();
  }

  setPeekingNode(id) {
    this.peekingNodeId = id;
    this.render();
  }

  update(session) {
    const prevId = this.session?.id;
    const prevNodeCount = this.session ? Object.keys(this.session.nodes || {}).length : 0;
    const prevConceptCount = this.session?.concepts?.length || 0;
    this.session = session;
    if (prevId !== session?.id) {
      this.customOffsets.clear();
      this.selectedId = null;
      this.lastFittedKey = "";
    }
    this.render();
    const nextNodeCount = session ? Object.keys(session.nodes || {}).length : 0;
    const nextConceptCount = session?.concepts?.length || 0;
    const fitKey = `${session?.id || ""}:${this.mode}:${nextConceptCount}:${nextNodeCount}`;
    if (
      session &&
      (this.lastFittedKey === "" ||
        prevId !== session.id ||
        (this.mode === "concepts" && prevConceptCount !== nextConceptCount) ||
        (this.mode === "tree" && prevNodeCount !== nextNodeCount))
    ) {
      this.lastFittedKey = fitKey;
      this.fitToView();
    }
  }

  resetLayout() {
    this.customOffsets.clear();
    this.render();
    this.fitToView();
  }

  zoomBy(factor) {
    const rect = this.svg.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const next = Math.max(0.35, Math.min(2.2, this.scale * factor));
    const ratio = next / this.scale;
    this.tx = cx - (cx - this.tx) * ratio;
    this.ty = cy - (cy - this.ty) * ratio;
    this.scale = next;
    this.applyTransform();
  }

  fitToView() {
    if (!this.session) return;
    const rect = this.svg.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;
    const positions = this.getEffectivePositions();
    if (positions.size === 0) return;

    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const p of positions.values()) {
      minX = Math.min(minX, p.x - p.w / 2);
      maxX = Math.max(maxX, p.x + p.w / 2);
      minY = Math.min(minY, p.y - p.h / 2);
      maxY = Math.max(maxY, p.y + p.h / 2);
    }

    const pad = 42;
    const contentW = Math.max(120, maxX - minX);
    const contentH = Math.max(100, maxY - minY);
    const scaleX = (rect.width - pad * 2) / contentW;
    const scaleY = (rect.height - pad * 2) / contentH;
    this.scale = Math.max(0.45, Math.min(1.15, Math.min(scaleX, scaleY)));
    this.tx = rect.width / 2 - ((minX + maxX) / 2) * this.scale;
    this.ty = rect.height / 2 - ((minY + maxY) / 2) * this.scale;
    this.applyTransform();
  }

  applyTransform() {
    this.viewport.setAttribute(
      "transform",
      `translate(${this.tx} ${this.ty}) scale(${this.scale})`,
    );
  }

  offsetKey(id) {
    return `${this.mode}:${id}`;
  }

  getEffectivePositions() {
    const base =
      this.mode === "concepts"
        ? computeConceptLayout(this.session)
        : computeTreeLayout(this.session);
    for (const [id, p] of base.entries()) {
      const off = this.customOffsets.get(this.offsetKey(id));
      if (off) {
        p.x += off.dx;
        p.y += off.dy;
      }
    }
    return base;
  }

  bindInteractions() {
    this.svg.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".mm-node")) return;
      this.panState = {
        id: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origTx: this.tx,
        origTy: this.ty,
      };
      this.svg.setPointerCapture(e.pointerId);
    });

    this.svg.addEventListener("pointermove", (e) => {
      if (this.dragNode) {
        const dx = (e.clientX - this.dragNode.startX) / this.scale;
        const dy = (e.clientY - this.dragNode.startY) / this.scale;
        if (Math.hypot(dx, dy) > 3) this.dragNode.moved = true;
        this.customOffsets.set(this.offsetKey(this.dragNode.id), {
          dx: this.dragNode.origDx + dx,
          dy: this.dragNode.origDy + dy,
        });
        this.render();
        return;
      }
      if (this.panState) {
        this.tx = this.panState.origTx + (e.clientX - this.panState.startX);
        this.ty = this.panState.origTy + (e.clientY - this.panState.startY);
        this.applyTransform();
      }
    });

    const endPointer = () => {
      this.panState = null;
      if (this.dragNode) {
        const finished = this.dragNode;
        this.dragNode = null;
        if (!finished.moved) {
          finished.onClick();
        }
      }
    };

    this.svg.addEventListener("pointerup", endPointer);
    this.svg.addEventListener("pointercancel", endPointer);

    this.svg.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.1 : 0.91;
        this.zoomBy(factor);
      },
      { passive: false },
    );
  }

  attachNodeDrag(g, id, onClick) {
    g.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      const existing = this.customOffsets.get(this.offsetKey(id)) || { dx: 0, dy: 0 };
      this.dragNode = {
        id,
        startX: e.clientX,
        startY: e.clientY,
        origDx: existing.dx,
        origDy: existing.dy,
        moved: false,
        onClick,
      };
      this.svg.setPointerCapture(e.pointerId);
    });
  }

  renderLegend() {
    if (this.mode === "concepts") {
      this.legendEl.innerHTML = `
        <span class="legend-item"><span class="legend-swatch" style="background:var(--accent)"></span>Prerequisite</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--status-ok)"></span>Builds on</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--status-peach)"></span>Contrasts</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--status-err)"></span>Misconception</span>
      `;
    } else {
      this.legendEl.innerHTML = `
        <span class="legend-item"><span class="legend-diamond"></span>Split-point (pivotable)</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--accent)"></span>Active path</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--status-mauve)"></span>Visual attached</span>
      `;
    }
  }

  render() {
    this.edgesLayer.innerHTML = "";
    this.nodesLayer.innerHTML = "";
    this.renderLegend();

    if (!this.session) {
      this.emptyEl.hidden = false;
      return;
    }
    this.emptyEl.hidden = true;

    if (this.mode === "concepts") {
      this.renderConceptMap();
    } else {
      this.renderThoughtTree();
    }
    this.applyTransform();
  }

  renderConceptMap() {
    const session = this.session;
    const positions = this.getEffectivePositions();
    const hub = positions.get("__hub__");
    const concepts = session.concepts || [];
    const byId = new Map(concepts.map((c) => [c.id, c]));

    // Connect hub to root concepts (those without incoming prereq/parent).
    const hasIncoming = new Set();
    for (const c of concepts) {
      if (c.parentId && byId.has(c.parentId)) hasIncoming.add(c.id);
    }
    for (const d of session.dependencies || []) {
      if (d.kind === "prerequisite" || d.kind === "builds_on") hasIncoming.add(d.to);
    }

    if (hub) {
      for (const c of concepts) {
        if (hasIncoming.has(c.id)) continue;
        const target = positions.get(c.id);
        if (!target) continue;
        const path = svgEl("path", {
          class: "mm-edge",
          "data-kind": "hierarchy",
          d: bezierPath(hub.x + hub.w / 2, hub.y, target.x - target.w / 2, target.y),
        });
        this.edgesLayer.append(path);
      }
    }

    // Parent-child edges for 2-level trees.
    for (const c of concepts) {
      if (!c.parentId) continue;
      const from = positions.get(c.parentId);
      const to = positions.get(c.id);
      if (!from || !to) continue;
      this.edgesLayer.append(
        svgEl("path", {
          class: "mm-edge",
          "data-kind": "hierarchy",
          d: bezierPath(from.x + from.w / 2, from.y, to.x - to.w / 2, to.y),
        }),
      );
    }

    // Explicit dependency edges.
    for (const d of session.dependencies || []) {
      const from = positions.get(d.from);
      const to = positions.get(d.to);
      if (!from || !to) continue;
      const marker =
        d.kind === "builds_on"
          ? "url(#arrow-builds)"
          : d.kind === "contrasts_with"
            ? "url(#arrow-contrast)"
            : "url(#arrow-prereq)";
      const x1 = from.x + from.w / 2;
      const y1 = from.y;
      const x2 = to.x - to.w / 2 - 4;
      const y2 = to.y;
      this.edgesLayer.append(
        svgEl("path", {
          class: "mm-edge",
          "data-kind": d.kind,
          d: bezierPath(x1, y1, x2, y2),
          "marker-end": marker,
        }),
      );
      if (d.label) {
        const lbl = svgEl("text", {
          class: "mm-edge-label",
          x: (x1 + x2) / 2,
          y: (y1 + y2) / 2 - 6,
        });
        lbl.textContent = truncate(d.label, 18);
        this.edgesLayer.append(lbl);
      }
    }

    // Render central topic hub.
    if (hub) {
      const g = svgEl("g", {
        class: "mm-node mm-node-hub",
        transform: `translate(${hub.x - hub.w / 2} ${hub.y - hub.h / 2})`,
      });
      g.append(svgEl("rect", { class: "mm-node-card", width: hub.w, height: hub.h, rx: 14 }));
      const title = svgEl("text", { class: "mm-node-title", x: 14, y: 26 });
      title.textContent = truncate(session.topic, 22);
      const sub = svgEl("text", { class: "mm-node-sub", x: 14, y: 44 });
      sub.textContent = `${concepts.length} subskills · target ${session.targetLevel}/5`;
      g.append(title, sub);
      this.attachNodeDrag(g, "__hub__", () => {});
      this.nodesLayer.append(g);
    }

    // Render concept nodes.
    for (const c of concepts) {
      const p = positions.get(c.id);
      if (!p) continue;
      const isFocus = session.focusConceptId === c.id;
      const isSelected = this.selectedId === c.id;
      const g = svgEl("g", {
        class: "mm-node",
        "data-focus": isFocus ? "true" : "false",
        "data-selected": isSelected ? "true" : "false",
        transform: `translate(${p.x - p.w / 2} ${p.y - p.h / 2})`,
      });
      g.append(svgEl("rect", { class: "mm-node-card", width: p.w, height: p.h, rx: 11 }));

      // Mini circular mastery ring.
      const cx = 24;
      const cy = p.h / 2;
      const r = 13;
      const circ = 2 * Math.PI * r;
      const frac = c.level / 5;
      g.append(
        svgEl("circle", {
          cx,
          cy,
          r,
          fill: "none",
          stroke: "var(--border-subtle)",
          "stroke-width": 3,
        }),
      );
      g.append(
        svgEl("circle", {
          cx,
          cy,
          r,
          fill: "none",
          stroke: c.level >= session.targetLevel ? "var(--status-ok)" : "var(--accent)",
          "stroke-width": 3,
          "stroke-linecap": "round",
          "stroke-dasharray": circ.toFixed(1),
          "stroke-dashoffset": (circ * (1 - frac)).toFixed(1),
          transform: `rotate(-90 ${cx} ${cy})`,
        }),
      );
      const lvl = svgEl("text", {
        x: cx,
        y: cy + 4,
        "text-anchor": "middle",
        fill: "var(--text-strong)",
        "font-size": 10,
        "font-weight": 700,
      });
      lvl.textContent = `${c.level}`;
      g.append(lvl);

      const title = svgEl("text", { class: "mm-node-title", x: 46, y: 26 });
      title.textContent = truncate(c.title, 18);
      const sub = svgEl("text", { class: "mm-node-sub", x: 46, y: 45 });
      sub.textContent = isFocus ? `${c.level}/5 · active focus` : `${c.level}/5 · ${c.status}`;
      g.append(title, sub);

      if (c.misconceptions?.length > 0) {
        g.append(svgEl("circle", { class: "mm-misc-dot", cx: p.w - 10, cy: 10, r: 4.5 }));
      }

      this.attachNodeDrag(g, c.id, () => {
        this.selectedId = c.id;
        this.render();
        this.onSelectConcept?.(c);
      });
      this.nodesLayer.append(g);
    }
  }

  renderThoughtTree() {
    const session = this.session;
    const positions = this.getEffectivePositions();
    const nodes = session.nodes || {};

    // Identify nodes on the active branch lineage.
    const activePath = new Set();
    let cur = this.peekingNodeId || session.activeNodeId;
    while (cur && !activePath.has(cur)) {
      activePath.add(cur);
      cur = nodes[cur]?.parentId || null;
    }

    // Render tree edges colored by branch.
    for (const n of Object.values(nodes)) {
      if (!n.parentId) continue;
      const from = positions.get(n.parentId);
      const to = positions.get(n.id);
      if (!from || !to) continue;
      const branch = session.branches[n.branchId];
      const colorVar = `var(--branch-${(branch?.colorIndex ?? 0) % 6})`;
      const onPath = activePath.has(n.id) && activePath.has(n.parentId);
      const edge = svgEl("path", {
        class: "mm-edge",
        "data-active-path": onPath ? "true" : "false",
        d: bezierPath(from.x + from.w / 2, from.y, to.x - to.w / 2 - 4, to.y),
        stroke: colorVar,
        "marker-end": "url(#arrow-tree)",
      });
      this.edgesLayer.append(edge);
    }

    // Render thought nodes.
    for (const n of Object.values(nodes)) {
      const p = positions.get(n.id);
      if (!p) continue;
      const onPath = activePath.has(n.id);
      const isActiveHead = n.id === session.activeNodeId;
      const isSelected = this.selectedId === n.id || this.peekingNodeId === n.id;
      const branch = session.branches[n.branchId];
      const colorVar = `var(--branch-${(branch?.colorIndex ?? 0) % 6})`;

      const g = svgEl("g", {
        class: "mm-node",
        "data-active-path": onPath ? "true" : "false",
        "data-focus": isActiveHead ? "true" : "false",
        "data-selected": isSelected ? "true" : "false",
        transform: `translate(${p.x - p.w / 2} ${p.y - p.h / 2})`,
      });

      g.append(svgEl("rect", { class: "mm-node-card", width: p.w, height: p.h, rx: 11 }));
      // Left branch accent strip.
      g.append(svgEl("rect", { x: 0, y: 8, width: 4, height: p.h - 16, rx: 2, fill: colorVar }));

      const kindText = svgEl("text", {
        x: 13,
        y: 19,
        fill: colorVar,
        "font-size": 9.5,
        "font-weight": 700,
        "letter-spacing": "0.04em",
      });
      kindText.textContent = `${n.kind.toUpperCase()}${isActiveHead ? " · NOW" : ""}`;

      const title = svgEl("text", { class: "mm-node-title", x: 13, y: 37 });
      title.textContent = truncate(n.title, 20);

      const sub = svgEl("text", { class: "mm-node-sub", x: 13, y: 53 });
      const artBadge = n.artifacts?.length ? ` · ${n.artifacts.length} visual` : "";
      sub.textContent = truncate(`${branch?.name || "main"}${artBadge}`, 24);

      g.append(kindText, title, sub);

      if (n.isSplitPoint) {
        g.append(
          svgEl("polygon", {
            class: "mm-split-diamond",
            points: `${p.w - 12},2 ${p.w - 4},10 ${p.w - 12},18 ${p.w - 20},10`,
          }),
        );
      }

      if (n.artifacts?.length > 0) {
        g.append(
          svgEl("circle", {
            cx: p.w - 12,
            cy: p.h - 12,
            r: 4,
            fill: "var(--status-mauve)",
          }),
        );
      }

      this.attachNodeDrag(g, n.id, () => {
        this.selectedId = n.id;
        this.render();
        this.onSelectThought?.(n);
      });
      this.nodesLayer.append(g);
    }
  }
}
