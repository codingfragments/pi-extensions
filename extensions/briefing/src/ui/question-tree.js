(() => {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const NODE_W = 216;
  const NODE_H = 68;
  const GAP_X = 34;
  const GAP_Y = 78;
  const PAD = 28;

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function svgEl(tag, attrs, text) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      node.setAttribute(k, String(v));
    }
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function truncateText(str, max) {
    const s = String(str || "").trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  function collectPathIds(tree, nodeId) {
    const ids = [];
    const seen = new Set();
    let cur = tree.nodes[nodeId];
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      ids.push(cur.id);
      cur = cur.parentId ? tree.nodes[cur.parentId] : null;
    }
    ids.reverse();
    return ids;
  }

  function resolveBranchSynthesis(tree, nodeId) {
    const seen = new Set();
    let cur = tree.nodes[nodeId];
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.branchSynthesis) return cur.branchSynthesis;
      cur = cur.parentId ? tree.nodes[cur.parentId] : null;
    }
    return undefined;
  }

  function computeTreeLayout(tree, rootId) {
    const childrenByParent = new Map();
    for (const edge of tree.edges || []) {
      if (!tree.nodes[edge.from] || !tree.nodes[edge.to]) continue;
      const list = childrenByParent.get(edge.from) || [];
      if (!list.includes(edge.to)) list.push(edge.to);
      childrenByParent.set(edge.from, list);
    }

    const effectiveRoot = tree.nodes[rootId] ? rootId : Object.keys(tree.nodes)[0];
    if (!effectiveRoot) return { positions: new Map(), width: 400, height: 140 };

    const widthCache = new Map();
    const visiting = new Set();

    function measureWidth(id) {
      if (widthCache.has(id)) return widthCache.get(id);
      if (visiting.has(id)) return NODE_W;
      visiting.add(id);
      const kids = childrenByParent.get(id) || [];
      if (kids.length === 0) {
        widthCache.set(id, NODE_W);
        return NODE_W;
      }
      let total = 0;
      for (let i = 0; i < kids.length; i += 1) {
        if (i > 0) total += GAP_X;
        total += measureWidth(kids[i]);
      }
      const w = Math.max(NODE_W, total);
      widthCache.set(id, w);
      return w;
    }

    const totalWidth = measureWidth(effectiveRoot);
    const positions = new Map();
    let maxDepth = 0;

    function place(id, leftX, depth) {
      if (positions.has(id)) return;
      maxDepth = Math.max(maxDepth, depth);
      const subW = widthCache.get(id) || NODE_W;
      const x = leftX + (subW - NODE_W) / 2;
      const y = PAD + depth * (NODE_H + GAP_Y);
      positions.set(id, { x, y, cx: x + NODE_W / 2, cy: y + NODE_H / 2 });

      const kids = childrenByParent.get(id) || [];
      let cursor = leftX;
      let childrenTotal = 0;
      for (let i = 0; i < kids.length; i += 1) {
        if (i > 0) childrenTotal += GAP_X;
        childrenTotal += widthCache.get(kids[i]) || NODE_W;
      }
      if (childrenTotal < subW) {
        cursor += (subW - childrenTotal) / 2;
      }
      for (const kid of kids) {
        const kw = widthCache.get(kid) || NODE_W;
        place(kid, cursor, depth + 1);
        cursor += kw + GAP_X;
      }
    }

    place(effectiveRoot, PAD, 0);

    return {
      positions,
      width: Math.max(NODE_W + PAD * 2, totalWidth + PAD * 2),
      height: Math.max(NODE_H + PAD * 2, PAD * 2 + (maxDepth + 1) * NODE_H + maxDepth * GAP_Y),
    };
  }

  /**
   * Builds structured feedback from immutable edge snapshots along the active path
   * so revisiting an older branch always reports that branch's true historical answers.
   * Returns undefined if the user never answered any node in the tree.
   */
  function buildDecisionTreeFeedback(tree) {
    if (!tree || !tree.nodes) return undefined;
    const allNodes = Object.values(tree.nodes);
    const anyAnswered = allNodes.some(
      (n) =>
        n.status === "answered" ||
        (Array.isArray(n.selected) && n.selected.length > 0) ||
        Boolean(n.answer?.trim()),
    );
    if (!anyAnswered) return undefined;

    const edgeByPair = new Map();
    for (const e of tree.edges || []) {
      edgeByPair.set(`${e.from}->${e.to}`, e);
    }

    const pathIds = collectPathIds(tree, tree.activeNodeId);
    const activePath = [];
    for (let i = 0; i < pathIds.length; i += 1) {
      const node = tree.nodes[pathIds[i]];
      if (!node) continue;
      const nextId = pathIds[i + 1];
      const outgoing = nextId ? edgeByPair.get(`${node.id}->${nextId}`) : null;
      const selected = outgoing?.parentSelected
        ? [...outgoing.parentSelected]
        : Array.isArray(node.selected)
          ? [...node.selected]
          : [];
      const answer =
        outgoing?.parentAnswer !== undefined ? outgoing.parentAnswer : (node.answer || "").trim();
      const decisionSummary =
        outgoing?.parentDecisionSummary !== undefined
          ? outgoing.parentDecisionSummary
          : node.decisionSummary;
      activePath.push({
        nodeId: node.id,
        title: node.title,
        question: node.question,
        selected,
        answer,
        ...(decisionSummary ? { decisionSummary } : {}),
      });
    }

    const exploredNodes = allNodes.map((n) => ({
      nodeId: n.id,
      ...(n.parentId ? { parentId: n.parentId } : {}),
      ...(n.branchLabel ? { branchLabel: n.branchLabel } : {}),
      title: n.title,
      question: n.question,
      selected: Array.isArray(n.selected) ? [...n.selected] : [],
      answer: (n.answer || "").trim(),
      ...(n.decisionSummary ? { decisionSummary: n.decisionSummary } : {}),
      status: n.status === "answered" ? "answered" : "unanswered",
    }));

    const synthesis = resolveBranchSynthesis(tree, tree.activeNodeId);
    return {
      activePath,
      exploredNodes,
      ...(synthesis ? { synthesis } : {}),
    };
  }

  function createQuestionTreeController(deps) {
    const busyModal = document.getElementById("tree-busy-modal");
    const busyText = document.getElementById("tree-busy-text");
    const btnBusyCancel = document.getElementById("btn-tree-busy-cancel");

    let activeAbort = null;
    let inFlightToken = null;
    let expandSeq = 0;
    let busyOpen = false;
    let pendingNotice = "";
    let returnFocusEl = null;

    function setBackgroundInert(inert) {
      const topbar = document.querySelector(".topbar");
      const workspace = document.querySelector(".workspace");
      if (topbar) topbar.inert = inert;
      if (workspace) workspace.inert = inert;
    }

    function showBusy(message) {
      busyOpen = true;
      returnFocusEl = document.activeElement;
      if (busyText) {
        busyText.textContent = message || "Thinking through the next level of decisions...";
      }
      setBackgroundInert(true);
      if (busyModal) busyModal.classList.remove("hidden");
      if (btnBusyCancel) btnBusyCancel.focus();
    }

    function hideBusy() {
      busyOpen = false;
      setBackgroundInert(false);
      if (busyModal) busyModal.classList.add("hidden");
      if (returnFocusEl && typeof returnFocusEl.focus === "function" && returnFocusEl.isConnected) {
        returnFocusEl.focus();
      } else {
        // After rerender detaches the original trigger, restore focus to the active decision card control
        const fallback =
          document.querySelector(".tree-expand-btn") ||
          document.querySelector(".tree-answer-textarea");
        if (fallback && typeof fallback.focus === "function") {
          fallback.focus();
        }
      }
      returnFocusEl = null;
    }

    function cancelInFlight() {
      if (activeAbort) {
        activeAbort.abort();
      }
    }

    if (btnBusyCancel) {
      btnBusyCancel.addEventListener("click", cancelInFlight);
    }

    function ensureTreeState(spec, draft) {
      if (!spec.decisionTree) return null;
      if (draft.decisionTree?.nodes && Object.keys(draft.decisionTree.nodes).length > 0) {
        return draft.decisionTree;
      }
      const root =
        spec.decisionTree.nodes.find((n) => n.id === spec.decisionTree.rootId) ||
        spec.decisionTree.nodes[0];
      const now = Date.now();
      const initial = {
        activeNodeId: root.id,
        nodes: {
          [root.id]: {
            id: root.id,
            title: root.title,
            question: root.question,
            ...(root.context ? { context: root.context } : {}),
            ...(root.options ? { options: root.options } : {}),
            ...(root.multiSelect ? { multiSelect: true } : {}),
            ...(root.terminal ? { terminal: true } : {}),
            selected: [],
            answer: "",
            status: "unanswered",
            source: "seed",
            depth: 0,
            updatedAt: now,
          },
        },
        edges: [],
        updatedAt: now,
      };
      draft.decisionTree = initial;
      return initial;
    }

    async function expandNode(nodeId, selected, answer, options) {
      // Strict single-flight guard: prevent keyboard/double-click duplicate calls while modal is busy
      if (inFlightToken !== null) return;
      const myToken = ++expandSeq;
      inFlightToken = myToken;

      const mode = options?.mode || "expand";
      const forceDynamic = Boolean(options?.forceDynamic);
      pendingNotice = "";

      if (mode === "expand") {
        showBusy(
          forceDynamic
            ? "Forking a new decision branch with the LLM..."
            : "Exploring the next level of decisions...",
        );
      }

      const controller = new AbortController();
      activeAbort = controller;

      try {
        const initialNodeVersion = deps.getNodeEditVersion(nodeId);
        // Flush any pending/in-flight autosave BEFORE capturing expectedTreeUpdatedAt and dispatching
        // so this tab's own debounced PUT can never collide with its own in-flight LLM expansion.
        const expectedTreeUpdatedAt = await deps.prepareForTreeExpand();
        if (inFlightToken !== myToken || controller.signal.aborted) return;
        const dispatchedNodeVersion = deps.getNodeEditVersion(nodeId);
        // If the user kept typing on this node during a non-blocking save-only preparatory PUT, skip obsolete POST.
        if (mode === "save" && dispatchedNodeVersion !== initialNodeVersion) return;

        const res = await fetch(
          `/api/briefings/${encodeURIComponent(deps.briefingId)}/tree/expand`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: controller.signal,
            body: JSON.stringify({
              nodeId,
              selected,
              answer,
              forceDynamic,
              ...(typeof expectedTreeUpdatedAt === "number" ? { expectedTreeUpdatedAt } : {}),
              mode,
            }),
          },
        );
        if (inFlightToken !== myToken) return;
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 && data?.code === "tree_conflict" && data.tree) {
          pendingNotice =
            "Another tab updated this decision tree — refreshed to latest graph. Review and click again.";
          deps.onTreeUpdated(data.tree, data.draft, {
            editedNodeId: nodeId,
            dispatchedNodeVersion,
            mode,
            isConflict: true,
          });
          return;
        }
        if (!res.ok) {
          throw new Error(data.error || `Tree expansion failed (${res.status})`);
        }
        if (data.notice) {
          pendingNotice = data.notice;
        }
        if (data.tree) {
          deps.onTreeUpdated(data.tree, data.draft, {
            editedNodeId: nodeId,
            dispatchedNodeVersion,
            mode,
            isConflict: false,
          });
        }
      } catch (err) {
        if (inFlightToken !== myToken) return;
        if (err && err.name === "AbortError") {
          pendingNotice = "Expansion cancelled — your local selections are preserved.";
          deps.rerender();
          return;
        }
        pendingNotice = err instanceof Error ? err.message : String(err);
        deps.rerender();
      } finally {
        if (inFlightToken === myToken) {
          inFlightToken = null;
          activeAbort = null;
          if (busyOpen) hideBusy();
        }
      }
    }

    function render(container, spec, draft, status) {
      const treeSpec = spec.decisionTree;
      if (!treeSpec) return;
      const tree = ensureTreeState(spec, draft);
      if (!tree) return;

      const readOnly = status !== "active";
      const activeNode =
        tree.nodes[tree.activeNodeId] ||
        tree.nodes[treeSpec.rootId] ||
        Object.values(tree.nodes)[0];
      const activeNodeId = activeNode.id;
      const activePathIds = new Set(collectPathIds(tree, activeNodeId));
      const orderedPath = collectPathIds(tree, activeNodeId);

      const header = el("div", "tree-header");
      header.appendChild(el("p", "chunk-purpose", "Interactive Decision Tree"));
      header.appendChild(
        el("h2", "chunk-title", treeSpec.title || "Interactive Brainstorm & Decision Map"),
      );
      if (treeSpec.goal) {
        const goalDiv = el("div", "main-point");
        goalDiv.innerHTML = deps.renderMarkdownHtml(treeSpec.goal);
        header.appendChild(goalDiv);
      }
      container.appendChild(header);

      // Live branch-specific synthesis banner
      const branchSynthesis = resolveBranchSynthesis(tree, activeNodeId);
      if (branchSynthesis) {
        const synth = el("div", "tree-synthesis-banner");
        synth.appendChild(el("strong", "", "Current synthesis: "));
        synth.appendChild(document.createTextNode(branchSynthesis));
        container.appendChild(synth);
      }

      // Live interactive SVG decision graph
      const graphSection = el("section", "tree-graph-section");
      const graphTop = el("div", "tree-graph-topbar");
      graphTop.appendChild(
        el(
          "span",
          "muted",
          `Decision graph (${Object.keys(tree.nodes).length} nodes) — click any node to backtrack or fork`,
        ),
      );
      graphSection.appendChild(graphTop);

      const graphWrap = el("div", "tree-graph-wrap");
      const layout = computeTreeLayout(tree, treeSpec.rootId);
      const svg = svgEl("svg", {
        class: "tree-graph-svg",
        width: layout.width,
        height: layout.height,
        viewBox: `0 0 ${layout.width} ${layout.height}`,
      });

      // Render edges first
      for (const edge of tree.edges || []) {
        const fromPos = layout.positions.get(edge.from);
        const toPos = layout.positions.get(edge.to);
        if (!fromPos || !toPos) continue;
        const onActivePath = activePathIds.has(edge.from) && activePathIds.has(edge.to);
        const startX = fromPos.cx;
        const startY = fromPos.y + NODE_H;
        const endX = toPos.cx;
        const endY = toPos.y;
        const midY = (startY + endY) / 2;
        const d = `M ${startX} ${startY} C ${startX} ${midY}, ${endX} ${midY}, ${endX} ${endY}`;
        svg.appendChild(
          svgEl("path", {
            d,
            class: `tree-edge${onActivePath ? " active-path" : " alt-branch"}`,
            fill: "none",
          }),
        );
        if (edge.label) {
          const lx = (startX + endX) / 2;
          const ly = midY - 4;
          const labelTxt = truncateText(edge.label, 24);
          const pillW = Math.max(54, labelTxt.length * 6.4 + 14);
          svg.appendChild(
            svgEl("rect", {
              x: lx - pillW / 2,
              y: ly - 10,
              width: pillW,
              height: 18,
              rx: 9,
              class: `tree-edge-pill${onActivePath ? " active-path" : ""}`,
            }),
          );
          svg.appendChild(
            svgEl(
              "text",
              {
                x: lx,
                y: ly + 2,
                "text-anchor": "middle",
                class: "tree-edge-label",
              },
              labelTxt,
            ),
          );
        }
      }

      // Render clickable graph nodes
      for (const [id, pos] of layout.positions.entries()) {
        const node = tree.nodes[id];
        if (!node) continue;
        const isCurrent = id === activeNodeId;
        const onPath = activePathIds.has(id);
        const g = svgEl("g", {
          class: `tree-node${isCurrent ? " current" : ""}${onPath ? " on-path" : " off-path"} status-${node.status}`,
          "data-tree-node-id": id,
          tabindex: "0",
          role: "button",
          "aria-label": `${node.title} (${node.status})`,
        });

        g.appendChild(
          svgEl("rect", {
            x: pos.x,
            y: pos.y,
            width: NODE_W,
            height: NODE_H,
            rx: 10,
            class: "tree-node-rect",
          }),
        );

        const badgeIcon = node.status === "answered" ? "✓ " : isCurrent ? "● " : "○ ";
        g.appendChild(
          svgEl(
            "text",
            {
              x: pos.x + 12,
              y: pos.y + 24,
              class: "tree-node-title",
            },
            truncateText(`${badgeIcon}${node.title}`, 26),
          ),
        );

        const sub =
          node.decisionSummary ||
          (node.status === "answered"
            ? node.selected.join(", ") || node.answer
            : node.terminal
              ? "Conclusion"
              : "Awaiting decision");
        g.appendChild(
          svgEl(
            "text",
            {
              x: pos.x + 12,
              y: pos.y + 46,
              class: "tree-node-sub",
            },
            truncateText(sub, 30),
          ),
        );

        const selectNode = () => {
          pendingNotice = "";
          deps.onTreeNodeSelected(id);
        };
        g.addEventListener("click", selectNode);
        g.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            selectNode();
          }
        });
        svg.appendChild(g);
      }

      graphWrap.appendChild(svg);
      graphSection.appendChild(graphWrap);
      container.appendChild(graphSection);

      // Auto-scroll graph container to keep the active node visible without shifting page scroll
      const activePos = layout.positions.get(activeNodeId);
      if (activePos) {
        requestAnimationFrame(() => {
          const targetLeft = Math.max(0, activePos.cx - graphWrap.clientWidth / 2);
          const targetTop = Math.max(0, activePos.cy - graphWrap.clientHeight / 2);
          graphWrap.scrollLeft = targetLeft;
          graphWrap.scrollTop = targetTop;
        });
      }

      // Clickable breadcrumb trail for quick backtracking
      const crumbs = el("nav", "tree-breadcrumbs");
      crumbs.setAttribute("aria-label", "Decision path breadcrumbs");
      orderedPath.forEach((pid, idx) => {
        const pn = tree.nodes[pid];
        if (!pn) return;
        if (idx > 0) crumbs.appendChild(el("span", "tree-crumb-sep", "›"));
        const btn = el(
          "button",
          `tree-crumb-btn${pid === activeNodeId ? " active" : ""}`,
          pn.title,
        );
        btn.type = "button";
        btn.addEventListener("click", () => {
          pendingNotice = "";
          deps.onTreeNodeSelected(pid);
        });
        crumbs.appendChild(btn);
      });
      container.appendChild(crumbs);

      // Active Node decision card
      const nodeCard = el("section", "question-card tree-active-card");
      nodeCard.dataset.activeNodeId = activeNodeId;

      const cardHead = el("div", "dash-card-top");
      cardHead.appendChild(
        el("h3", "question-heading", `${activeNode.title}: ${activeNode.question}`),
      );
      cardHead.appendChild(
        el(
          "span",
          `pill pill-${activeNode.status === "answered" ? "answered" : "unresolved"}`,
          activeNode.status,
        ),
      );
      nodeCard.appendChild(cardHead);

      if (activeNode.context) {
        const ctxDiv = el("div", "question-context");
        ctxDiv.innerHTML = deps.renderMarkdownHtml(activeNode.context);
        nodeCard.appendChild(ctxDiv);
      }

      const readLiveNode = () => deps.getLiveNode(activeNodeId) || activeNode;

      if (Array.isArray(activeNode.options) && activeNode.options.length > 0) {
        const list = el("div", "options-list");
        for (const opt of activeNode.options) {
          const optBtn = el("button", "option-card");
          optBtn.type = "button";
          optBtn.disabled = readOnly;
          if ((activeNode.selected || []).includes(opt.label)) optBtn.classList.add("selected");

          const head = el("div", "option-head");
          head.appendChild(el("span", "", opt.label));
          if (opt.recommended) head.appendChild(el("span", "rec-tag", "Recommended"));
          optBtn.appendChild(head);

          if (opt.description) optBtn.appendChild(el("p", "option-desc", opt.description));
          if (Array.isArray(opt.tradeoffs) && opt.tradeoffs.length > 0) {
            const ul = el("ul", "option-tradeoffs");
            for (const t of opt.tradeoffs) ul.appendChild(el("li", "", t));
            optBtn.appendChild(ul);
          }

          optBtn.addEventListener("click", () => {
            if (readOnly) return;
            const live = readLiveNode();
            const curSel = Array.isArray(live.selected) ? live.selected : [];
            const nextSel = activeNode.multiSelect
              ? curSel.includes(opt.label)
                ? curSel.filter((x) => x !== opt.label)
                : [...curSel, opt.label]
              : curSel.includes(opt.label)
                ? []
                : [opt.label];
            deps.onNodeDraftChange(activeNodeId, {
              selected: nextSel,
              answer: live.answer || "",
            });
            Array.from(list.children).forEach((child, idx) => {
              child.classList.toggle("selected", nextSel.includes(activeNode.options[idx].label));
            });
          });

          list.appendChild(optBtn);
        }
        nodeCard.appendChild(list);
      }

      const ownLabel = el(
        "label",
        "question-own-label",
        activeNode.options?.length
          ? "Add rationale or propose your own direction (optional)"
          : "Your answer or decision",
      );
      const ta = el("textarea", "question-textarea tree-answer-textarea");
      ta.rows = 3;
      ta.disabled = readOnly;
      ta.value = activeNode.answer || "";
      ta.placeholder = readOnly ? "" : "Explain your choice or explore a custom direction...";
      ta.addEventListener("input", () => {
        if (readOnly) return;
        const live = readLiveNode();
        deps.onNodeDraftChange(activeNodeId, {
          selected: Array.isArray(live.selected) ? [...live.selected] : [],
          answer: ta.value,
        });
      });
      nodeCard.appendChild(ownLabel);
      nodeCard.appendChild(ta);

      if (pendingNotice) {
        const noticeEl = el("p", "tree-notice", pendingNotice);
        nodeCard.appendChild(noticeEl);
      }

      const hasExistingChildren = (tree.edges || []).some((e) => e.from === activeNodeId);

      if (!readOnly) {
        const actions = el("div", "tree-card-actions");

        const saveOnlyBtn = el("button", "ghost-btn", "Save answer only");
        saveOnlyBtn.type = "button";
        saveOnlyBtn.addEventListener("click", () => {
          const live = readLiveNode();
          const sel = Array.isArray(live.selected) ? live.selected : [];
          const ans = live.answer || "";
          if (sel.length === 0 && !ans.trim()) {
            pendingNotice = "Select an option or enter an answer first.";
            deps.rerender();
            return;
          }
          void expandNode(activeNodeId, sel, ans, {
            mode: "save",
          });
        });

        const expandLabel = activeNode.terminal
          ? "Record conclusion"
          : hasExistingChildren
            ? "Fork new branch →"
            : "Answer & expand next →";
        const expandBtn = el("button", "primary-btn tree-expand-btn", expandLabel);
        expandBtn.type = "button";
        expandBtn.addEventListener("click", () => {
          const live = readLiveNode();
          const sel = Array.isArray(live.selected) ? live.selected : [];
          const ans = live.answer || "";
          if (sel.length === 0 && !ans.trim()) {
            pendingNotice = "Select an option or enter an answer first.";
            deps.rerender();
            return;
          }
          // Never suppress static matching in static mode; only force dynamic if hybrid/dynamic AND user requested fork on an already-matching edge
          const isStaticTree = treeSpec.mode === "static";
          const forceDynamic = !isStaticTree && hasExistingChildren && ans.trim().length > 0;
          void expandNode(activeNodeId, sel, ans, {
            mode: activeNode.terminal ? "save" : "expand",
            forceDynamic,
          });
        });

        actions.appendChild(saveOnlyBtn);
        actions.appendChild(expandBtn);
        nodeCard.appendChild(actions);
      }

      container.appendChild(nodeCard);
    }

    return {
      render,
      ensureTreeState,
      buildDecisionTreeFeedback,
      isBusy: () => busyOpen,
      cancelBusy: cancelInFlight,
    };
  }

  window.BriefingQuestionTree = {
    create: createQuestionTreeController,
    buildDecisionTreeFeedback,
  };
})();
