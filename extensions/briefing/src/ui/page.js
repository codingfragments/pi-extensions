(() => {
  const briefingId = window.__BRIEFING_ID__;
  const state = {
    spec: null,
    status: "active",
    feedback: null,
    step: 0, // 0..chunks.length-1 are chunks, chunks.length is review
    draft: { revision: 0, step: 0, answers: {}, annotations: [], notes: [], markups: {} },
    serverTreeUpdatedAt: null,
    nodeEditVersions: new Map(),
    localVersion: 0,
    syncedVersion: 0,
    renderGen: 0,
    contextRenderGen: 0,
    seenQuestionKeys: new Set(),
    pendingSelection: null,
    cancelArmed: false,
    deleteArmedId: null,
    saveTimer: null,
    saving: false,
    savingPromise: null,
  };

  // DOM refs
  const $ = (id) => document.getElementById(id);
  const topbarTitle = $("topbar-title");
  const progressFill = $("progress-fill");
  const progressLabel = $("progress-label");
  const syncStatus = $("sync-status");
  const statusBanner = $("status-banner");
  const sidebar = $("sidebar");
  const btnSidebar = $("btn-sidebar");
  const btnSidebarClose = $("btn-sidebar-close");
  const sidebarBadge = $("sidebar-badge");
  const tabOutline = $("tab-outline");
  const tabNotes = $("tab-notes");
  const panelOutline = $("panel-outline");
  const panelNotes = $("panel-notes");
  const notesCountBadge = $("notes-count-badge");
  const noteInput = $("note-input");
  const btnAddNote = $("btn-add-note");
  const notesList = $("notes-list");
  const commentsSummaryWrap = $("comments-summary-wrap");
  const commentsList = $("comments-list");
  const card = $("card");
  const pager = $("pager");
  const btnPrev = $("btn-prev");
  const btnNext = $("btn-next");
  const pagerHint = $("pager-hint");
  const btnContext = $("btn-context");
  const contextModal = $("context-modal");
  const btnContextClose = $("btn-context-close");
  const contextBody = $("context-body");
  const diagramModal = $("diagram-modal");
  const btnDiagramClose = $("btn-diagram-close");
  const diagramModalBody = $("diagram-modal-body");
  const selectionBtn = $("selection-btn");
  const commentPopover = $("comment-popover");
  const btnTheme = $("btn-theme");
  const hljsLight = $("hljs-theme-light");
  const hljsDark = $("hljs-theme-dark");
  const markupEditor = window.BriefingMarkupEditor
    ? window.BriefingMarkupEditor.create({ briefingId })
    : null;
  const questionTree = window.BriefingQuestionTree
    ? window.BriefingQuestionTree.create({
        briefingId,
        renderMarkdownHtml: (md) => renderMarkdownHtml(md),
        getLiveNode: (nodeId) => state.draft.decisionTree?.nodes?.[nodeId] || null,
        getLocalVersion: () => state.localVersion,
        getNodeEditVersion: (nodeId) => state.nodeEditVersions.get(nodeId) || 0,
        prepareForTreeExpand: async () => {
          if (state.saveTimer) {
            clearTimeout(state.saveTimer);
            state.saveTimer = null;
          }
          if (state.savingPromise) {
            await state.savingPromise;
          }
          if (state.localVersion > state.syncedVersion) {
            await flushDraftSave();
          }
          if (state.status !== "active") {
            throw new Error(`Briefing is already ${state.status}`);
          }
          if (state.localVersion > state.syncedVersion) {
            throw new Error("Could not sync pending draft edits before expanding — please retry.");
          }
          return state.serverTreeUpdatedAt ?? undefined;
        },
        onNodeDraftChange: (nodeId, patch) => {
          const node = state.draft.decisionTree?.nodes?.[nodeId];
          if (!node) return;
          const nextSelected = Array.isArray(patch.selected) ? [...patch.selected] : [];
          const nextAnswer = typeof patch.answer === "string" ? patch.answer : "";
          node.selected = nextSelected;
          node.answer = nextAnswer;
          const hasContent = nextSelected.length > 0 || nextAnswer.trim().length > 0;
          node.status = hasContent ? "answered" : "unanswered";
          // Invalidate previous decisionSummary so edited nodes never submit stale summaries
          // (historical outgoing edge snapshots remain immutable).
          node.decisionSummary = undefined;
          node.updatedAt = Date.now();
          state.draft.decisionTree.updatedAt = node.updatedAt;
          state.nodeEditVersions.set(nodeId, (state.nodeEditVersions.get(nodeId) || 0) + 1);
          scheduleDraftSave();
        },
        onTreeUpdated: (tree, updatedDraft, meta) => {
          if (typeof tree?.updatedAt === "number") {
            state.serverTreeUpdatedAt = tree.updatedAt;
          }
          if (updatedDraft && typeof updatedDraft.revision === "number") {
            state.draft.revision = Math.max(state.draft.revision || 0, updatedDraft.revision);
          }
          const editedNodeId = meta?.editedNodeId;
          const isConflict = Boolean(meta?.isConflict);
          const isSaveOnly = meta?.mode === "save";
          const currentNodeVer = editedNodeId ? state.nodeEditVersions.get(editedNodeId) || 0 : 0;
          const nodeEditedDuringSave =
            !isConflict &&
            isSaveOnly &&
            Boolean(editedNodeId) &&
            typeof meta?.dispatchedNodeVersion === "number" &&
            currentNodeVer > meta.dispatchedNodeVersion;

          if (!isConflict && isSaveOnly) {
            // Merge server response with local tree so edits made to OTHER nodes while a
            // non-blocking save-only POST was in flight are preserved by ordinary timestamps;
            // only bump updatedAt for the dispatched node itself if it was directly edited.
            const merged = mergeDecisionTreesClient(tree, state.draft.decisionTree);
            if (nodeEditedDuringSave) {
              const liveEdited = state.draft.decisionTree?.nodes?.[editedNodeId]
                ? { ...state.draft.decisionTree.nodes[editedNodeId] }
                : null;
              if (liveEdited && merged?.nodes?.[editedNodeId]) {
                const serverNodeTs = tree.nodes?.[editedNodeId]?.updatedAt || 0;
                const bumpedTs = Math.max(Date.now(), liveEdited.updatedAt || 0, serverNodeTs + 1);
                liveEdited.updatedAt = bumpedTs;
                merged.nodes[editedNodeId] = liveEdited;
                merged.updatedAt = Math.max(merged.updatedAt || 0, bumpedTs);
              }
            }
            state.draft.decisionTree = merged;
            persistLocalCache();
            setSyncText(state.localVersion > state.syncedVersion ? "Saving..." : "Saved");
          } else {
            state.draft.decisionTree = tree;
            persistLocalCache();
            setSyncText(state.localVersion > state.syncedVersion ? "Saving..." : "Saved");
          }
          renderSidebar();
          renderCurrentScreen();
        },
        onTreeNodeSelected: (nodeId) => {
          if (!state.draft.decisionTree?.nodes?.[nodeId]) return;
          state.draft.decisionTree.activeNodeId = nodeId;
          state.draft.decisionTree.updatedAt = Date.now();
          scheduleDraftSave();
          renderSidebar();
          renderCurrentScreen();
        },
        rerender: () => {
          renderSidebar();
          renderCurrentScreen();
        },
      })
    : null;

  function treeStepIndex() {
    return state.spec?.decisionTree ? state.spec.chunks.length : -1;
  }

  function reviewStepIndex() {
    return (state.spec?.chunks.length || 0) + (state.spec?.decisionTree ? 1 : 0);
  }

  // Theme
  const savedTheme =
    localStorage.getItem("briefing-theme") ||
    (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("briefing-theme", theme);
    btnTheme.textContent = theme === "dark" ? "Light" : "Dark";
    if (hljsLight) hljsLight.disabled = theme === "dark";
    if (hljsDark) hljsDark.disabled = theme !== "dark";
    if (window.mermaid) {
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        theme: theme === "dark" ? "dark" : "neutral",
      });
    }
  }
  applyTheme(savedTheme);
  btnTheme.addEventListener("click", () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    applyTheme(next);
    if (state.spec) renderCurrentScreen();
  });

  // Helpers
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function makeId(prefix) {
    return `${prefix}-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
  }

  function localKey() {
    return `briefing-draft:${briefingId}`;
  }

  function activeMarkups() {
    const map = state.draft.markups || {};
    return Object.values(map).filter(
      (m) => m && !m.deleted && Array.isArray(m.items) && m.items.length > 0,
    );
  }

  function getMarkupForKey(mediaKey) {
    const map = state.draft.markups || {};
    const m = map[mediaKey];
    return m && !m.deleted ? m : null;
  }

  function saveVisualMarkup(result) {
    if (!state.draft.markups) state.draft.markups = {};
    state.draft.markups[result.mediaKey] = result;
    scheduleDraftSave();
    renderSidebar();
    if (state.step === reviewStepIndex()) {
      renderCurrentScreen();
    } else {
      updateMediaMarkupBadges();
    }
  }

  function updateMediaMarkupBadges() {
    for (const host of document.querySelectorAll("[data-media-key]")) {
      const key = host.dataset.mediaKey;
      const existing = getMarkupForKey(key);
      const badge = host.querySelector(".markup-count-badge");
      if (badge) {
        const count = existing ? existing.items.length : 0;
        const label = count === 1 ? "1 markup" : `${count} markups`;
        // Render badge label via CSS ::before (data-label) so zero text nodes pollute text-offset anchoring!
        badge.dataset.label = count > 0 ? label : "";
        badge.setAttribute("aria-label", count > 0 ? label : "");
        badge.classList.toggle("hidden", count === 0);
      }
    }
  }

  function setSyncText(text, isError) {
    syncStatus.textContent = text;
    syncStatus.classList.toggle("error", Boolean(isError));
  }

  function activeAnnotations() {
    return (state.draft.annotations || []).filter((a) => !a.deleted);
  }

  function activeNotes() {
    return (state.draft.notes || []).filter((n) => !n.deleted);
  }

  function questionKey(sectionIdx, qIdx) {
    return sectionIdx === null ? `review:${qIdx}` : `chunk:${sectionIdx}:${qIdx}`;
  }

  function getAnswer(key) {
    return state.draft.answers[key] || { selected: [], answer: "", updatedAt: 0 };
  }

  function isAnswered(key) {
    const ans = getAnswer(key);
    return (ans.selected && ans.selected.length > 0) || Boolean(ans.answer?.trim());
  }

  // Markdown + rich rendering
  function escapeAttr(str) {
    return String(str || "")
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
  }

  function createMarkedOptions() {
    if (!window.marked) return null;
    const renderer = new window.marked.Renderer();
    const defaultImage = renderer.image.bind(renderer);
    renderer.image = (token) => {
      const href = typeof token === "string" ? token : token?.href ? token.href : "";
      const title = typeof token === "object" && token ? token.title || "" : "";
      const text = typeof token === "object" && token ? token.text || "" : "";
      const cleanHref = String(href).split(/[?#]/, 1)[0];
      if (/\.(mp4|mov|webm)$/i.test(cleanHref)) {
        const titleAttr = title ? ` title="${escapeAttr(title)}"` : "";
        return `<video controls playsinline preload="metadata" src="${escapeAttr(href)}" aria-label="${escapeAttr(text)}"${titleAttr}></video>`;
      }
      return defaultImage(token);
    };
    return { gfm: true, breaks: false, renderer };
  }

  function renderMarkdownHtml(md) {
    if (!md) return "";
    const opts = createMarkedOptions();
    const rawHtml = window.marked ? window.marked.parse(String(md), opts) : String(md);
    return window.DOMPurify
      ? window.DOMPurify.sanitize(rawHtml, {
          ADD_TAGS: ["video", "source"],
          ADD_ATTR: [
            "controls",
            "playsinline",
            "preload",
            "src",
            "aria-label",
            "title",
            "class",
            "target",
          ],
        })
      : rawHtml;
  }

  async function enhanceRichBlocks(container) {
    // 1. Cross-section links (#section-N)
    for (const link of container.querySelectorAll('a[href^="#section-"]')) {
      link.addEventListener("click", (ev) => {
        ev.preventDefault();
        const n = Number(link.getAttribute("href").replace("#section-", ""));
        if (Number.isInteger(n) && n >= 1 && n <= state.spec.chunks.length) {
          goToStep(n - 1);
        }
      });
    }

    // 2. External links open in new tab safely
    for (const link of container.querySelectorAll("a[href]")) {
      const href = link.getAttribute("href") || "";
      if (/^https?:/i.test(href)) {
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener noreferrer");
      }
    }

    // 3. Mermaid, Vega-Lite, and Highlight.js code blocks
    const sectionIdx =
      container.dataset.sectionIndex !== undefined
        ? Number(container.dataset.sectionIndex)
        : undefined;
    const regionLocation = container.dataset.location || "Briefing";
    let mermaidIdx = 0;

    const codeBlocks = Array.from(container.querySelectorAll("pre > code"));
    for (let i = 0; i < codeBlocks.length; i++) {
      const codeEl = codeBlocks[i];
      const pre = codeEl.parentElement;
      const cls = codeEl.className || "";
      const source = codeEl.textContent || "";

      if (cls.includes("language-mermaid") && window.mermaid) {
        const mKey = `mermaid:${sectionIdx ?? "ctx"}:${mermaidIdx}`;
        mermaidIdx += 1;
        const wrap = el("div", "diagram-wrap");
        wrap.dataset.mediaKey = mKey;
        const target = el("div", "mermaid-host");
        const bar = el("div", "media-action-bar");
        const countBadge = el("span", "markup-count-badge hidden");
        const markupBtn = el("button", "ghost-btn markup-open-btn");
        markupBtn.type = "button";
        markupBtn.dataset.label = "Markup";
        markupBtn.setAttribute("aria-label", "Markup Mermaid diagram");
        const expandBtn = el("button", "ghost-btn");
        expandBtn.type = "button";
        expandBtn.dataset.label = "Expand";
        expandBtn.setAttribute("aria-label", "Expand Mermaid diagram");
        bar.appendChild(countBadge);
        if (state.status === "active" && markupEditor) {
          bar.appendChild(markupBtn);
        }
        bar.appendChild(expandBtn);
        wrap.appendChild(bar);
        wrap.appendChild(target);
        pre.replaceWith(wrap);
        try {
          const renderId = `mmd-${i}-${Math.random().toString(36).slice(2, 8)}`;
          const rendered = await window.mermaid.render(renderId, source);
          target.innerHTML = rendered.svg;
          expandBtn.addEventListener("click", () => {
            diagramModalBody.innerHTML = rendered.svg;
            diagramModal.classList.remove("hidden");
          });
          markupBtn.addEventListener("click", () => {
            const existing = getMarkupForKey(mKey);
            markupEditor.open({
              mediaKey: mKey,
              mediaKind: "mermaid",
              location: `${regionLocation} — Mermaid diagram`.slice(0, 300),
              sectionIndex: sectionIdx,
              mermaidSource: source,
              svgMarkup: rendered.svg,
              initialItems: existing ? existing.items : [],
              onSave: saveVisualMarkup,
            });
          });
        } catch (err) {
          target.appendChild(el("p", "error-text", `Mermaid render error: ${String(err)}`));
        }
        continue;
      }

      if (
        (cls.includes("language-vega-lite") || cls.includes("language-vega")) &&
        window.vegaEmbed
      ) {
        const wrap = el("div", "chart-wrap");
        const host = el("div");
        wrap.appendChild(host);
        pre.replaceWith(wrap);
        try {
          const specObj = JSON.parse(source);
          const isDark = document.documentElement.getAttribute("data-theme") === "dark";
          await window.vegaEmbed(host, specObj, {
            actions: false,
            ast: true,
            renderer: "svg",
            theme: isDark ? "dark" : undefined,
          });
        } catch (err) {
          host.appendChild(el("p", "error-text", `Chart render error: ${String(err)}`));
        }
        continue;
      }

      if (window.hljs) {
        try {
          window.hljs.highlightElement(codeEl);
        } catch {
          // Ignore unknown language.
        }
      }
    }

    // 4. Wrap inline images with Markup popup trigger & badge
    const imgs = Array.from(container.querySelectorAll("img"));
    imgs.forEach((img, imgIdx) => {
      if (img.closest(".image-markup-wrap")) return;
      const src = img.getAttribute("src") || "";
      const alt = img.getAttribute("alt") || "";
      const iKey = `image:${sectionIdx ?? "ctx"}:${imgIdx}:${src.slice(-24)}`;
      const wrap = el("div", "image-markup-wrap");
      wrap.dataset.mediaKey = iKey;
      const bar = el("div", "media-action-bar");
      const countBadge = el("span", "markup-count-badge hidden");
      bar.appendChild(countBadge);

      const openImageEditor = () => {
        if (state.status !== "active" || !markupEditor) return;
        const existing = getMarkupForKey(iKey);
        markupEditor.open({
          mediaKey: iKey,
          mediaKind: "image",
          location: `${regionLocation} — Image${alt ? `: ${alt}` : ""}`.slice(0, 300),
          sectionIndex: sectionIdx,
          sourceAlt: alt ? alt.slice(0, 300) : undefined,
          sourceSrc: src,
          initialItems: existing ? existing.items : [],
          onSave: saveVisualMarkup,
        });
      };

      if (state.status === "active" && markupEditor) {
        const markupBtn = el("button", "ghost-btn markup-open-btn");
        markupBtn.type = "button";
        markupBtn.dataset.label = "Markup";
        markupBtn.setAttribute("aria-label", "Markup image");
        markupBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openImageEditor();
        });
        bar.appendChild(markupBtn);
        img.title = "Click to mark up this image";
        img.addEventListener("click", openImageEditor);
      }

      img.parentNode.insertBefore(wrap, img);
      wrap.appendChild(img);
      wrap.appendChild(bar);
    });

    updateMediaMarkupBadges();
  }

  // Draft persistence (localStorage + debounced server PUT with timestamp merge)
  function mergeDraftSnapshots(base, incoming) {
    const answers = { ...(base.answers || {}) };
    if (incoming?.answers && typeof incoming.answers === "object") {
      for (const [k, val] of Object.entries(incoming.answers)) {
        if (!val || typeof val !== "object") continue;
        const prev = answers[k];
        const ts = typeof val.updatedAt === "number" ? val.updatedAt : 0;
        if (!prev || ts >= (prev.updatedAt || 0)) {
          answers[k] = {
            selected: Array.isArray(val.selected) ? [...val.selected] : [],
            answer: typeof val.answer === "string" ? val.answer : "",
            updatedAt: ts,
          };
        }
      }
    }

    const annMap = new Map();
    for (const a of base.annotations || []) annMap.set(a.id, { ...a });
    for (const a of incoming?.annotations || []) {
      if (!a || typeof a.id !== "string") continue;
      const prev = annMap.get(a.id);
      if (!prev || (a.updatedAt || 0) >= (prev.updatedAt || 0)) {
        annMap.set(a.id, { ...a });
      }
    }

    const noteMap = new Map();
    for (const n of base.notes || []) noteMap.set(n.id, { ...n });
    for (const n of incoming?.notes || []) {
      if (!n || typeof n.id !== "string") continue;
      const prev = noteMap.get(n.id);
      if (!prev || (n.updatedAt || 0) >= (prev.updatedAt || 0)) {
        noteMap.set(n.id, { ...n });
      }
    }

    const markups = { ...(base.markups || {}) };
    if (incoming?.markups && typeof incoming.markups === "object") {
      for (const [k, val] of Object.entries(incoming.markups)) {
        if (!val || typeof val !== "object") continue;
        const prev = markups[k];
        if (!prev || (val.updatedAt || 0) >= (prev.updatedAt || 0)) {
          markups[k] = { ...val, mediaKey: k };
        }
      }
    }

    const decisionTree = mergeDecisionTreesClient(base.decisionTree, incoming?.decisionTree);

    return {
      revision: Math.max(base.revision || 0, incoming?.revision || 0),
      step:
        incoming && typeof incoming.step === "number"
          ? incoming.step
          : typeof base.step === "number"
            ? base.step
            : 0,
      answers,
      annotations: Array.from(annMap.values()),
      notes: Array.from(noteMap.values()),
      markups,
      ...(decisionTree ? { decisionTree } : {}),
    };
  }

  function mergeDecisionTreesClient(baseTree, incomingTree) {
    if (!baseTree && !incomingTree) return undefined;
    if (!baseTree) return incomingTree;
    if (!incomingTree) return baseTree;
    const nodes = { ...(baseTree.nodes || {}) };
    for (const [id, n] of Object.entries(incomingTree.nodes || {})) {
      if (!n || typeof n !== "object") continue;
      const prev = nodes[id];
      if (!prev || (n.updatedAt || 0) >= (prev.updatedAt || 0)) {
        nodes[id] = { ...n };
      }
    }
    const edgeMap = new Map();
    for (const e of baseTree.edges || []) edgeMap.set(`${e.from}->${e.to}`, e);
    for (const e of incomingTree.edges || []) edgeMap.set(`${e.from}->${e.to}`, e);
    const incomingNewer = (incomingTree.updatedAt || 0) >= (baseTree.updatedAt || 0);
    const activeCandidate = incomingNewer ? incomingTree.activeNodeId : baseTree.activeNodeId;
    return {
      activeNodeId: nodes[activeCandidate] ? activeCandidate : baseTree.activeNodeId,
      nodes,
      edges: Array.from(edgeMap.values()),
      ...(incomingNewer
        ? incomingTree.synthesis || baseTree.synthesis
          ? { synthesis: incomingTree.synthesis || baseTree.synthesis }
          : {}
        : baseTree.synthesis || incomingTree.synthesis
          ? { synthesis: baseTree.synthesis || incomingTree.synthesis }
          : {}),
      updatedAt: Math.max(baseTree.updatedAt || 0, incomingTree.updatedAt || 0),
    };
  }

  function syncVisibleControlsFromDraft() {
    if (!state.spec) return;
    renderSidebar();
    // Sync question cards in place on both chunk and review screens without clobbering focused textareas
    for (const qCard of card.querySelectorAll(".question-card")) {
      const key = qCard.dataset.questionKey;
      if (!key) continue;
      const ans = getAnswer(key);
      for (const optBtn of qCard.querySelectorAll(".option-card")) {
        const label = optBtn.dataset.optionLabel;
        if (label !== undefined) {
          optBtn.classList.toggle("selected", (ans.selected || []).includes(label));
        }
      }
      const ta = qCard.querySelector("textarea.question-textarea");
      if (ta && document.activeElement !== ta && ta.value !== (ans.answer || "")) {
        ta.value = ans.answer || "";
      }
    }
    // On Review screen, refresh ONLY the read-only summary container so focused inputs and scroll stay intact
    const reviewSummaryHost = document.getElementById("review-summary-blocks");
    if (reviewSummaryHost) {
      populateReviewSummaryBlocks(reviewSummaryHost);
    }
    updateMediaMarkupBadges();
  }

  function populateReviewSummaryBlocks(host) {
    host.replaceChildren();
    const payload =
      state.status === "completed" && state.feedback ? state.feedback : buildSubmissionPayload();

    // Summary of questions
    const qBlock = el("div", "review-block");
    qBlock.appendChild(el("h3", "", `Questions (${payload.questions.length})`));
    if (payload.questions.length === 0) {
      qBlock.appendChild(el("p", "muted", "No questions in this briefing."));
    } else {
      for (const q of payload.questions) {
        const item = el("div", "review-item");
        const top = el("div", "dash-card-top");
        top.appendChild(el("strong", "", (q.section ? `[${q.section}] ` : "") + q.question));
        top.appendChild(el("span", `pill pill-${q.status}`, q.status));
        item.appendChild(top);
        if (q.selected.length > 0) {
          item.appendChild(el("div", "", `Selected: ${q.selected.join(", ")}`));
        }
        if (q.answer) {
          item.appendChild(el("div", "muted", `Answer: ${q.answer}`));
        }
        qBlock.appendChild(item);
      }
    }
    host.appendChild(qBlock);

    // Inline comments summary
    const cBlock = el("div", "review-block");
    cBlock.appendChild(el("h3", "", `Inline & element comments (${payload.annotations.length})`));
    if (payload.annotations.length === 0) {
      cBlock.appendChild(el("p", "muted", "No inline comments."));
    } else {
      for (const a of payload.annotations) {
        const item = el("div", "review-item");
        const head = el("div");
        head.appendChild(el("strong", "", a.location));
        if (a.context?.elementKind) {
          head.appendChild(
            el("span", "context-tag-chip", `${a.context.targetMode}: ${a.context.elementKind}`),
          );
        }
        item.appendChild(head);
        item.appendChild(el("div", "comment-quote-mini", `“${a.quote}”`));
        item.appendChild(el("div", "", a.comment));
        cBlock.appendChild(item);
      }
    }
    host.appendChild(cBlock);

    // Visual markups summary
    const vms = payload.visualMarkups || [];
    if (vms.length > 0) {
      const mBlock = el("div", "review-block");
      mBlock.appendChild(el("h3", "", `Visual markups (${vms.length})`));
      for (const vm of vms) {
        const item = el("div", "review-item");
        item.appendChild(
          el("strong", "", `${vm.location} [${vm.mediaKind}] (${vm.items.length} markups)`),
        );
        const previewUrl =
          vm.annotatedImageUrl ||
          (vm.annotatedImageName
            ? `/briefing/${encodeURIComponent(briefingId)}/media/${encodeURIComponent(vm.annotatedImageName)}`
            : null);
        if (previewUrl) {
          const thumb = document.createElement("img");
          thumb.className = "review-markup-thumb";
          thumb.alt = `Annotated ${vm.mediaKind}`;
          thumb.src = previewUrl;
          item.appendChild(thumb);
        }
        for (const it of vm.items) {
          const label = it.nodeLabel ? ` [${it.nodeLabel}]` : "";
          item.appendChild(
            el("div", "", `#${it.number} (${it.kind})${label}: ${it.comment || "(highlight)"}`),
          );
        }
        mBlock.appendChild(item);
      }
      host.appendChild(mBlock);
    }

    // Decision tree summary
    if (payload.decisionTree?.activePath?.length > 0) {
      const tBlock = el("div", "review-block");
      tBlock.appendChild(
        el("h3", "", `Interactive Decision Tree (${payload.decisionTree.activePath.length} steps)`),
      );
      if (payload.decisionTree.synthesis) {
        const synth = el("div", "tree-synthesis-banner");
        synth.appendChild(el("strong", "", "Synthesis: "));
        synth.appendChild(document.createTextNode(payload.decisionTree.synthesis));
        tBlock.appendChild(synth);
      }
      payload.decisionTree.activePath.forEach((step, idx) => {
        const item = el("div", "review-item");
        item.appendChild(el("strong", "", `${idx + 1}. ${step.title} — ${step.question}`));
        if (step.selected.length > 0) {
          item.appendChild(el("div", "", `Selected: ${step.selected.join(", ")}`));
        }
        if (step.answer) {
          item.appendChild(el("div", "muted", `Answer: ${step.answer}`));
        }
        if (step.decisionSummary) {
          item.appendChild(el("div", "muted", `Summary: ${step.decisionSummary}`));
        }
        tBlock.appendChild(item);
      });
      host.appendChild(tBlock);
    }

    // Free-standing notes summary + quick add
    const nBlock = el("div", "review-block");
    nBlock.appendChild(el("h3", "", `Notes (${payload.notes.length})`));
    if (payload.notes.length === 0) {
      nBlock.appendChild(el("p", "muted", "No briefing-wide notes."));
    } else {
      for (const n of payload.notes) {
        nBlock.appendChild(el("div", "review-item", n));
      }
    }
    if (state.status === "active") {
      const quickAddBtn = el("button", "ghost-btn small", "+ Add a note");
      quickAddBtn.type = "button";
      quickAddBtn.addEventListener("click", () => {
        toggleSidebar(true);
        selectTab("notes");
        noteInput.focus();
      });
      nBlock.appendChild(quickAddBtn);
    }
    host.appendChild(nBlock);
  }

  function persistLocalCache() {
    try {
      localStorage.setItem(
        localKey(),
        JSON.stringify({
          draft: state.draft,
          dirty: state.localVersion > state.syncedVersion,
        }),
      );
    } catch {
      // Ignore quota errors.
    }
  }

  function scheduleDraftSave() {
    if (state.status !== "active") return;
    state.localVersion += 1;
    persistLocalCache();
    setSyncText("Saving...");
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(flushDraftSave, 450);
  }

  async function flushDraftSave() {
    if (state.status !== "active") return;
    if (state.savingPromise) {
      await state.savingPromise;
      if (state.localVersion <= state.syncedVersion) return;
    }
    if (state.saving) return;
    const flushingVersion = state.localVersion;
    const snapshot = JSON.parse(JSON.stringify(state.draft));
    state.saving = true;
    const run = (async () => {
      try {
        const res = await fetch(`/api/briefings/${encodeURIComponent(briefingId)}/draft`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(snapshot),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          if (res.status === 409 && body.status) {
            await reloadFromServer();
            return;
          }
          throw new Error(body.error || `Save failed (${res.status})`);
        }
        const data = await res.json();
        if (data?.draft) {
          const beforeJson = JSON.stringify({
            answers: state.draft.answers,
            annotations: state.draft.annotations,
            notes: state.draft.notes,
            markups: state.draft.markups || {},
            decisionTree: state.draft.decisionTree || null,
          });
          // Merge server response with any newer local edits made while PUT was in flight
          state.draft = mergeDraftSnapshots(data.draft, state.draft);
          state.draft.revision = data.draft.revision;
          if (typeof data.draft.decisionTree?.updatedAt === "number") {
            state.serverTreeUpdatedAt = data.draft.decisionTree.updatedAt;
          }
          const afterJson = JSON.stringify({
            answers: state.draft.answers,
            annotations: state.draft.annotations,
            notes: state.draft.notes,
            markups: state.draft.markups || {},
            decisionTree: state.draft.decisionTree || null,
          });
          if (beforeJson !== afterJson) {
            syncVisibleControlsFromDraft();
          }
        }
        state.syncedVersion = Math.max(state.syncedVersion, flushingVersion);
        persistLocalCache();
        if (state.localVersion > state.syncedVersion) {
          setSyncText("Saving...");
          if (state.saveTimer) clearTimeout(state.saveTimer);
          state.saveTimer = setTimeout(flushDraftSave, 200);
        } else {
          setSyncText("Saved");
        }
      } catch {
        setSyncText("Unsaved — offline", true);
      } finally {
        state.saving = false;
        state.savingPromise = null;
      }
    })();
    state.savingPromise = run;
    await run;
  }

  // Inline text-offset anchoring & highlighting
  function getTextOffset(container, node, offset) {
    const range = document.createRange();
    range.setStart(container, 0);
    range.setEnd(node, offset);
    return range.toString().length;
  }

  function findQuoteOffset(fullText, ann) {
    const quote = ann.quote || "";
    if (!quote) return -1;
    if (
      typeof ann.startOffset === "number" &&
      fullText.slice(ann.startOffset, ann.startOffset + quote.length) === quote
    ) {
      return ann.startOffset;
    }
    // Search with prefix/suffix context
    const matches = [];
    let idx = fullText.indexOf(quote);
    while (idx !== -1) {
      matches.push(idx);
      idx = fullText.indexOf(quote, idx + 1);
    }
    if (matches.length === 0) return -1;
    if (matches.length === 1) return matches[0];
    let bestIdx = matches[0];
    let bestScore = -1;
    for (const pos of matches) {
      let score = 0;
      if (ann.prefix && fullText.slice(Math.max(0, pos - ann.prefix.length), pos) === ann.prefix)
        score += 2;
      if (
        ann.suffix &&
        fullText.slice(pos + quote.length, pos + quote.length + ann.suffix.length) === ann.suffix
      )
        score += 2;
      if (typeof ann.startOffset === "number") {
        score -= Math.abs(pos - ann.startOffset) / 10000;
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = pos;
      }
    }
    return bestIdx;
  }

  function wrapTextRange(container, startOffset, endOffset, ann) {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const segments = [];
    let cursor = 0;
    let node = walker.nextNode();
    while (node) {
      const len = node.nodeValue.length;
      const segStart = Math.max(startOffset, cursor);
      const segEnd = Math.min(endOffset, cursor + len);
      if (segEnd > segStart) {
        segments.push({ node, start: segStart - cursor, end: segEnd - cursor });
      }
      cursor += len;
      if (cursor >= endOffset) break;
      node = walker.nextNode();
    }
    // Wrap from end to start so earlier nodes stay valid
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i];
      try {
        const range = document.createRange();
        range.setStart(seg.node, seg.start);
        range.setEnd(seg.node, seg.end);
        const mark = document.createElement("mark");
        mark.className = "inline-highlight";
        mark.tabIndex = 0;
        mark.dataset.annId = ann.id;
        mark.title = ann.comment;
        range.surroundContents(mark);
        mark.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openAnnotationViewer(ann, mark);
        });
        mark.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            openAnnotationViewer(ann, mark);
          }
        });
      } catch {
        // Ignore cross-element split edge cases.
      }
    }
  }

  // Context-rooted element helpers & gutter commenting
  function classifyElementKind(node) {
    if (!node || !node.tagName) return "text";
    if (node.classList.contains("main-point")) return "callout";
    if (node.classList.contains("remember-box")) return "remember";
    if (node.classList.contains("code-block-wrap")) return "code-block";
    const tag = node.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "li") return "list-item";
    if (tag === "tr") return "table-row";
    if (tag === "pre") return "code-block";
    if (tag === "p") return "paragraph";
    return tag;
  }

  function headingLevel(node) {
    const tag = node?.tagName?.toLowerCase() || "";
    const m = tag.match(/^h([1-6])$/);
    return m ? Number(m[1]) : null;
  }

  function collectHeadingPath(regionEl, targetEl) {
    const path = [];
    const loc = regionEl.dataset.location;
    if (loc) path.push(loc.slice(0, 300));
    const headings = Array.from(regionEl.querySelectorAll("h1, h2, h3, h4, h5, h6"));
    const stack = [];
    const targetLevel = headingLevel(targetEl);

    for (const h of headings) {
      if (h === targetEl) break;
      const pos = h.compareDocumentPosition(targetEl);
      if (!(pos & Node.DOCUMENT_POSITION_FOLLOWING)) break;
      const lvl = headingLevel(h);
      if (!lvl) continue;
      const txt = cleanBlockText(h).slice(0, 300);
      if (!txt) continue;
      while (stack.length > 0 && stack[stack.length - 1].level >= lvl) {
        stack.pop();
      }
      stack.push({ level: lvl, text: txt });
    }

    // If the target itself is a heading, drop any sibling/deeper headings from its parent path
    if (targetLevel !== null) {
      while (stack.length > 0 && stack[stack.length - 1].level >= targetLevel) {
        stack.pop();
      }
    }

    for (const entry of stack) {
      if (!path.includes(entry.text)) path.push(entry.text);
    }
    return path.slice(0, 6);
  }

  function cleanBlockText(node) {
    const clone = node.cloneNode(true);
    for (const b of clone.querySelectorAll(".block-comment-btn, .media-action-bar")) {
      b.remove();
    }
    return (clone.textContent || "").replace(/\s+/g, " ").trim();
  }

  function buildSurroundingContext(blockEl, targetMode, quote) {
    if (targetMode === "selection" && blockEl) {
      const text = cleanBlockText(blockEl);
      if (text && text !== quote) return text.slice(0, 400);
    }
    if (!blockEl) return undefined;
    const parts = [];
    if (blockEl.previousElementSibling) {
      const prev = cleanBlockText(blockEl.previousElementSibling).slice(0, 180);
      if (prev) parts.push(`Before: ${prev}`);
    }
    if (blockEl.nextElementSibling) {
      const next = cleanBlockText(blockEl.nextElementSibling).slice(0, 180);
      if (next) parts.push(`After: ${next}`);
    }
    return parts.length > 0 ? parts.join(" | ").slice(0, 500) : undefined;
  }

  function openBlockCommentsPopover(existingAnns, anchorEl, onAddAnother) {
    if (existingAnns.length === 1) {
      openAnnotationViewer(existingAnns[0], anchorEl, onAddAnother);
      return;
    }
    closePopover();
    const listWrap = el("div");
    listWrap.style.display = "flex";
    listWrap.style.flexDirection = "column";
    listWrap.style.gap = "8px";
    listWrap.style.maxHeight = "300px";
    listWrap.style.overflowY = "auto";

    for (const ann of existingAnns) {
      const item = el("div", "comment-ref-item");
      item.style.marginBottom = "0";
      item.appendChild(el("div", "", ann.comment));
      if (state.status === "active") {
        const acts = el("div", "popover-actions");
        const editBtn = el("button", "ghost-btn small", "Edit");
        editBtn.type = "button";
        editBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openCommentComposer({ rect: anchorEl.getBoundingClientRect(), region: ann.region }, ann);
        });
        const delBtn = el("button", "danger-btn small", "Delete");
        delBtn.type = "button";
        delBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (state.deleteArmedId !== ann.id) {
            state.deleteArmedId = ann.id;
            delBtn.textContent = "Confirm delete";
            return;
          }
          const live = state.draft.annotations.find((a) => a.id === ann.id);
          if (live) {
            live.deleted = true;
            live.updatedAt = Date.now();
          }
          closePopover();
          scheduleDraftSave();
          renderSidebar();
          if (ann.region === "context") renderContextPanel();
          else renderCurrentScreen();
        });
        acts.appendChild(editBtn);
        acts.appendChild(delBtn);
        item.appendChild(acts);
      }
      listWrap.appendChild(item);
    }

    const footer = el("div", "popover-actions");
    if (onAddAnother) {
      const addBtn = el("button", "primary-btn small", "+ Add comment");
      addBtn.type = "button";
      addBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        onAddAnother();
      });
      footer.appendChild(addBtn);
    }
    const closeBtn = el("button", "ghost-btn small", "Close");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", closePopover);
    footer.appendChild(closeBtn);

    commentPopover.replaceChildren(listWrap, footer);
    commentPopover.classList.remove("hidden");
    positionNearRect(commentPopover, anchorEl.getBoundingClientRect());
  }

  function decorateCommentableBlocks(container, regionId, sectionIndex) {
    // Wrap scrolling <pre> blocks in a non-scrolling .code-block-wrap so their gutter button is never clipped!
    for (const pre of Array.from(container.querySelectorAll("pre"))) {
      if (pre.closest(".diagram-wrap, .chart-wrap, .question-card, .code-block-wrap")) continue;
      const wrap = el("div", "code-block-wrap");
      pre.parentNode.insertBefore(wrap, pre);
      wrap.appendChild(pre);
    }

    const selector =
      ".main-point, .remember-box, .code-block-wrap, h1, h2, h3, h4, h5, h6, p, li, tr";
    const candidates = Array.from(container.querySelectorAll(selector));
    let blockIdx = 0;

    for (const node of candidates) {
      // Skip elements nested inside an already-decorated callout/remember/code/diagram/chart
      if (node.closest(".diagram-wrap, .chart-wrap, .question-card")) continue;
      if (node.parentElement?.closest(".main-point, .remember-box, .code-block-wrap, li, tr")) {
        continue;
      }
      if (node.tagName.toLowerCase() === "tr" && node.closest("thead")) continue;
      const text = cleanBlockText(node);
      if (!text) continue;

      const elementId = `${regionId}:${sectionIndex ?? "ctx"}:${blockIdx}`;
      blockIdx += 1;
      node.classList.add("commentable-block");
      node.dataset.blockId = elementId;
      node.dataset.elementKind = classifyElementKind(node);

      const blockComments = activeAnnotations().filter((a) => a.elementId === elementId);
      if (blockComments.length > 0) {
        node.classList.add("has-block-comment");
      }

      if (state.status !== "active" && blockComments.length === 0) continue;

      const btn = el("button", `block-comment-btn${blockComments.length > 0 ? " has-count" : ""}`);
      btn.type = "button";
      // Render label via CSS ::before so zero text nodes are injected into region textContent!
      btn.dataset.label = blockComments.length > 0 ? String(blockComments.length) : "+";
      btn.title =
        blockComments.length > 0
          ? `${blockComments.length} comment(s) on this ${node.dataset.elementKind}`
          : `Comment on this ${node.dataset.elementKind}`;
      btn.setAttribute("aria-label", btn.title);
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const existing = activeAnnotations().filter((a) => a.elementId === elementId);
        const openNew = () => {
          const quote = text.slice(0, 1800);
          const headingPath = collectHeadingPath(container, node);
          const surroundingText = buildSurroundingContext(node, "element", quote);
          openCommentComposer(
            {
              quote,
              region: regionId,
              location: (container.dataset.location || "Briefing").slice(0, 300),
              sectionIndex,
              elementId,
              rect: btn.getBoundingClientRect(),
              context: {
                targetMode: "element",
                elementKind: node.dataset.elementKind,
                ...(headingPath.length > 0 ? { headingPath } : {}),
                ...(surroundingText ? { surroundingText } : {}),
              },
            },
            null,
          );
        };
        if (existing.length > 0) {
          openBlockCommentsPopover(existing, btn, state.status === "active" ? openNew : undefined);
          return;
        }
        openNew();
      });
      node.prepend(btn);
    }
  }

  function applyHighlightsToRegion(container, regionId, sectionIndex) {
    const anns = activeAnnotations().filter((a) => {
      if (a.region !== regionId) return false;
      if (a.elementId) return false; // Element-level comments use block markers instead of text range wrapping
      if (sectionIndex !== undefined && a.sectionIndex !== sectionIndex) return false;
      return true;
    });
    if (anns.length > 0) {
      const fullText = container.textContent || "";
      const positioned = anns
        .map((ann) => ({ ann, start: findQuoteOffset(fullText, ann) }))
        .filter((item) => item.start >= 0)
        .sort((a, b) => b.start - a.start);
      for (const { ann, start } of positioned) {
        wrapTextRange(container, start, start + ann.quote.length, ann);
      }
    }
    decorateCommentableBlocks(container, regionId, sectionIndex);
  }

  // Selection comment UI
  function hideSelectionControls() {
    selectionBtn.classList.add("hidden");
    state.pendingSelection = null;
  }

  function closePopover() {
    commentPopover.classList.add("hidden");
    commentPopover.replaceChildren();
    state.deleteArmedId = null;
  }

  function positionNearRect(element, rect) {
    const top = Math.max(66, rect.bottom + window.scrollY + 8);
    const left = Math.min(
      window.scrollX + window.innerWidth - 360,
      Math.max(12, rect.left + window.scrollX),
    );
    element.style.top = `${top}px`;
    element.style.left = `${left}px`;
  }

  function captureCurrentSelection() {
    if (state.status !== "active") return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const quote = sel.toString().trim();
    if (!quote || quote.length > 2000) return null;
    const range = sel.getRangeAt(0);
    const startEl =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement;
    const endEl =
      range.endContainer.nodeType === Node.ELEMENT_NODE
        ? range.endContainer
        : range.endContainer.parentElement;
    const regionStart = startEl?.closest(".annotatable");
    const regionEnd = endEl?.closest(".annotatable");
    if (!regionStart || regionStart !== regionEnd) return null;

    const fullText = regionStart.textContent || "";
    const rawSelected = sel.toString();
    const leadingWs = rawSelected.length - rawSelected.trimStart().length;
    const rawStart =
      getTextOffset(regionStart, range.startContainer, range.startOffset) + leadingWs;
    const exactMatch = fullText.slice(rawStart, rawStart + quote.length) === quote;
    const resolvedStart = exactMatch
      ? rawStart
      : Math.max(0, fullText.indexOf(quote, Math.max(0, rawStart)));
    const endOffset = resolvedStart + quote.length;
    const rect = range.getBoundingClientRect();

    const anchorBlock =
      startEl?.closest(".commentable-block") ||
      startEl?.closest("p, li, tr, pre, h2, h3, h4, .main-point, .remember-box");
    const elementKind = anchorBlock ? classifyElementKind(anchorBlock) : "text";
    const headingPath = anchorBlock ? collectHeadingPath(regionStart, anchorBlock) : [];
    const surroundingText = buildSurroundingContext(anchorBlock, "selection", quote);

    return {
      quote,
      region: regionStart.dataset.region || "chunk",
      location: regionStart.dataset.location || "Briefing",
      sectionIndex:
        regionStart.dataset.sectionIndex !== undefined
          ? Number(regionStart.dataset.sectionIndex)
          : undefined,
      startOffset: resolvedStart,
      endOffset,
      prefix: fullText.slice(Math.max(0, resolvedStart - 32), resolvedStart),
      suffix: fullText.slice(endOffset, endOffset + 32),
      rect,
      context: {
        targetMode: "selection",
        elementKind,
        ...(headingPath.length > 0 ? { headingPath } : {}),
        ...(surroundingText ? { surroundingText } : {}),
      },
    };
  }

  function openCommentComposer(selInfo, existingAnn) {
    closePopover();
    selectionBtn.classList.add("hidden");
    const quoteEl = el(
      "p",
      "popover-quote",
      `“${existingAnn ? existingAnn.quote : selInfo.quote}”`,
    );
    const textarea = el("textarea", "popover-textarea");
    textarea.rows = 3;
    textarea.placeholder = "Write your inline comment (Cmd/Ctrl+Enter to save)...";
    textarea.value = existingAnn ? existingAnn.comment : "";

    const actions = el("div", "popover-actions");
    const cancelBtn = el("button", "ghost-btn small", "Cancel");
    cancelBtn.type = "button";
    const saveBtn = el("button", "primary-btn small", existingAnn ? "Update" : "Save");
    saveBtn.type = "button";

    const commit = () => {
      const comment = textarea.value.trim();
      if (!comment) return;
      if (existingAnn) {
        const live = state.draft.annotations.find((a) => a.id === existingAnn.id);
        if (live) {
          live.comment = comment;
          live.updatedAt = Date.now();
        }
      } else {
        state.draft.annotations.push({
          id: makeId("ann"),
          location: selInfo.location,
          sectionIndex: selInfo.sectionIndex,
          region: selInfo.region,
          ...(selInfo.elementId ? { elementId: selInfo.elementId } : {}),
          ...(selInfo.startOffset !== undefined ? { startOffset: selInfo.startOffset } : {}),
          ...(selInfo.endOffset !== undefined ? { endOffset: selInfo.endOffset } : {}),
          ...(selInfo.prefix !== undefined ? { prefix: selInfo.prefix } : {}),
          ...(selInfo.suffix !== undefined ? { suffix: selInfo.suffix } : {}),
          quote: selInfo.quote,
          comment,
          ...(selInfo.context ? { context: selInfo.context } : {}),
          updatedAt: Date.now(),
        });
      }
      closePopover();
      window.getSelection()?.removeAllRanges();
      scheduleDraftSave();
      renderSidebar();
      if (selInfo && selInfo.region === "context") {
        renderContextPanel();
      } else {
        renderCurrentScreen();
      }
    };

    cancelBtn.addEventListener("click", closePopover);
    saveBtn.addEventListener("click", commit);
    textarea.addEventListener("keydown", (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
        ev.preventDefault();
        commit();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        closePopover();
      }
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);
    commentPopover.replaceChildren(quoteEl, textarea, actions);
    commentPopover.classList.remove("hidden");
    positionNearRect(commentPopover, selInfo.rect);
    textarea.focus();
  }

  function openAnnotationViewer(ann, anchorEl, onAddAnother) {
    closePopover();
    const quoteEl = el("p", "popover-quote", `“${ann.quote}”`);
    const commentEl = el("p", "", ann.comment);
    commentEl.style.margin = "0 0 8px";
    commentEl.style.fontSize = "0.9rem";

    const actions = el("div", "popover-actions");
    if (onAddAnother) {
      const addBtn = el("button", "ghost-btn small", "+ Add");
      addBtn.type = "button";
      addBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        onAddAnother();
      });
      actions.appendChild(addBtn);
    }
    if (state.status === "active") {
      const editBtn = el("button", "ghost-btn small", "Edit");
      editBtn.type = "button";
      editBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openCommentComposer({ rect: anchorEl.getBoundingClientRect(), region: ann.region }, ann);
      });

      const delBtn = el("button", "danger-btn small", "Delete");
      delBtn.type = "button";
      delBtn.addEventListener("click", () => {
        if (state.deleteArmedId !== ann.id) {
          state.deleteArmedId = ann.id;
          delBtn.textContent = "Confirm delete";
          return;
        }
        const live = state.draft.annotations.find((a) => a.id === ann.id);
        if (live) {
          live.deleted = true;
          live.updatedAt = Date.now();
        }
        closePopover();
        scheduleDraftSave();
        renderSidebar();
        if (ann.region === "context") renderContextPanel();
        else renderCurrentScreen();
      });

      actions.appendChild(editBtn);
      actions.appendChild(delBtn);
    }
    const closeBtn = el("button", "ghost-btn small", "Close");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", closePopover);
    actions.appendChild(closeBtn);

    commentPopover.replaceChildren(quoteEl, commentEl, actions);
    commentPopover.classList.remove("hidden");
    positionNearRect(commentPopover, anchorEl.getBoundingClientRect());
  }

  document.addEventListener("mouseup", () => {
    setTimeout(() => {
      const info = captureCurrentSelection();
      if (!info) {
        hideSelectionControls();
        return;
      }
      state.pendingSelection = info;
      selectionBtn.classList.remove("hidden");
      const top = Math.max(64, info.rect.top + window.scrollY - 38);
      const left = Math.max(
        12,
        Math.min(
          window.innerWidth - 110,
          info.rect.left + window.scrollX + info.rect.width / 2 - 42,
        ),
      );
      selectionBtn.style.top = `${top}px`;
      selectionBtn.style.left = `${left}px`;
    }, 10);
  });

  selectionBtn.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
  });
  selectionBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (state.pendingSelection) {
      openCommentComposer(state.pendingSelection, null);
    }
  });

  document.addEventListener("click", (ev) => {
    const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
    const insidePopover = commentPopover.contains(ev.target) || path.includes(commentPopover);
    if (
      !commentPopover.classList.contains("hidden") &&
      !insidePopover &&
      ev.target !== selectionBtn &&
      !ev.target.closest("mark.inline-highlight")
    ) {
      closePopover();
    }
  });

  // Question rendering
  function renderQuestionCard(q, key) {
    const qCard = el("div", "question-card");
    qCard.dataset.questionKey = key;

    const heading = el("h3", "question-heading", q.question);
    qCard.appendChild(heading);

    if (q.context) {
      const ctx = el("div", "question-context");
      ctx.innerHTML = renderMarkdownHtml(q.context);
      qCard.appendChild(ctx);
    }

    const ans = getAnswer(key);
    const readOnly = state.status !== "active";

    if (Array.isArray(q.options) && q.options.length > 0) {
      const list = el("div", "options-list");
      for (const opt of q.options) {
        const optBtn = el("button", "option-card");
        optBtn.type = "button";
        optBtn.dataset.optionLabel = opt.label;
        optBtn.disabled = readOnly;
        const selected = (ans.selected || []).includes(opt.label);
        if (selected) optBtn.classList.add("selected");

        const head = el("div", "option-head");
        head.appendChild(el("span", "", opt.label));
        if (opt.recommended) {
          head.appendChild(el("span", "rec-tag", "Recommended"));
        }
        optBtn.appendChild(head);

        if (opt.description) {
          optBtn.appendChild(el("p", "option-desc", opt.description));
        }
        if (Array.isArray(opt.tradeoffs) && opt.tradeoffs.length > 0) {
          const ul = el("ul", "option-tradeoffs");
          for (const t of opt.tradeoffs) {
            ul.appendChild(el("li", "", t));
          }
          optBtn.appendChild(ul);
        }

        optBtn.addEventListener("click", () => {
          if (readOnly) return;
          const cur = getAnswer(key);
          let nextSel;
          if (q.multiSelect) {
            nextSel = cur.selected.includes(opt.label)
              ? cur.selected.filter((x) => x !== opt.label)
              : [...cur.selected, opt.label];
          } else {
            nextSel = cur.selected.includes(opt.label) ? [] : [opt.label];
          }
          state.draft.answers[key] = {
            selected: nextSel,
            answer: cur.answer || "",
            updatedAt: Date.now(),
          };
          scheduleDraftSave();
          renderSidebar();
          // Update selected visual state in place without losing scroll
          const children = Array.from(list.children);
          for (let idx = 0; idx < children.length; idx++) {
            children[idx].classList.toggle("selected", nextSel.includes(q.options[idx].label));
          }
        });

        list.appendChild(optBtn);
      }
      qCard.appendChild(list);
    }

    const label = el(
      "label",
      "question-own-label",
      Array.isArray(q.options) && q.options.length > 0
        ? "Your own answer or additional context (optional)"
        : "Your answer (optional)",
    );
    const textarea = el("textarea", "question-textarea");
    textarea.rows = 2;
    textarea.disabled = readOnly;
    textarea.value = ans.answer || "";
    textarea.placeholder = readOnly ? "" : "Type your response...";
    textarea.addEventListener("input", () => {
      const cur = getAnswer(key);
      state.draft.answers[key] = {
        selected: cur.selected || [],
        answer: textarea.value,
        updatedAt: Date.now(),
      };
      scheduleDraftSave();
      renderSidebar();
    });

    qCard.appendChild(label);
    qCard.appendChild(textarea);

    // Track when heading enters viewport so Next nudges only unseen unanswered questions
    if ("IntersectionObserver" in window) {
      const obs = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            state.seenQuestionKeys.add(key);
            obs.disconnect();
          }
        },
        { threshold: 0.4 },
      );
      obs.observe(heading);
    } else {
      state.seenQuestionKeys.add(key);
    }

    return qCard;
  }

  // Sidebar (Outline + Notes)
  function renderSidebar() {
    if (!state.spec) return;
    panelOutline.replaceChildren();

    state.spec.chunks.forEach((chunk, idx) => {
      const item = el("button", `outline-item${state.step === idx ? " active" : ""}`);
      item.type = "button";
      const left = el("span");
      left.appendChild(el("span", "outline-num", `${String(idx + 1)}.`));
      left.appendChild(document.createTextNode(chunk.title));
      item.appendChild(left);

      const qs = chunk.questions || [];
      const openCount = qs.filter((_q, qIdx) => !isAnswered(questionKey(idx, qIdx))).length;
      if (openCount > 0) {
        item.appendChild(el("span", "badge", `${openCount} open`));
      }
      item.addEventListener("click", () => goToStep(idx));
      panelOutline.appendChild(item);
    });

    if (state.spec.decisionTree) {
      const tIdx = treeStepIndex();
      const treeItem = el("button", `outline-item${state.step === tIdx ? " active" : ""}`);
      treeItem.type = "button";
      const left = el("span");
      left.appendChild(el("span", "outline-num", "◈"));
      left.appendChild(document.createTextNode(state.spec.decisionTree.title || "Decision Tree"));
      treeItem.appendChild(left);
      const nodeCount = state.draft.decisionTree?.nodes
        ? Object.keys(state.draft.decisionTree.nodes).length
        : 1;
      treeItem.appendChild(el("span", "badge", `${nodeCount}`));
      treeItem.addEventListener("click", () => goToStep(tIdx));
      panelOutline.appendChild(treeItem);
    }

    const reviewIdx = reviewStepIndex();
    const reviewItem = el("button", `outline-item${state.step === reviewIdx ? " active" : ""}`);
    reviewItem.type = "button";
    reviewItem.appendChild(el("span", "", "Review & Submit"));
    const topOpen = (state.spec.questions || []).filter(
      (_q, qIdx) => !isAnswered(questionKey(null, qIdx)),
    ).length;
    if (topOpen > 0) {
      reviewItem.appendChild(el("span", "badge", `${topOpen} open`));
    }
    reviewItem.addEventListener("click", () => goToStep(reviewIdx));
    panelOutline.appendChild(reviewItem);

    // Notes list
    const notes = activeNotes();
    const anns = activeAnnotations();
    const markups = activeMarkups();
    const totalCount = notes.length + anns.length + markups.length;
    sidebarBadge.textContent = String(totalCount);
    sidebarBadge.classList.toggle("hidden", totalCount === 0);
    notesCountBadge.textContent = String(notes.length);
    notesCountBadge.classList.toggle("hidden", notes.length === 0);

    notesList.replaceChildren();
    if (notes.length === 0) {
      notesList.appendChild(el("p", "muted", "No notes yet."));
    } else {
      for (const note of notes) {
        const box = el("div", "note-item");
        box.appendChild(el("div", "", note.text));
        if (state.status === "active") {
          const acts = el("div", "note-item-actions");
          const del = el("button", "ghost-btn small", "Remove");
          del.type = "button";
          del.addEventListener("click", () => {
            const live = state.draft.notes.find((n) => n.id === note.id);
            if (live) {
              live.deleted = true;
              live.updatedAt = Date.now();
            }
            scheduleDraftSave();
            renderSidebar();
            if (state.step === reviewStepIndex()) renderCurrentScreen();
          });
          acts.appendChild(del);
          box.appendChild(acts);
        }
        notesList.appendChild(box);
      }
    }

    commentsSummaryWrap.classList.toggle("hidden", anns.length === 0);
    commentsList.replaceChildren();
    for (const ann of anns) {
      const box = el("div", "comment-ref-item");
      const loc = el("strong", "", ann.location);
      loc.style.fontSize = "0.78rem";
      box.appendChild(loc);
      box.appendChild(el("div", "comment-quote-mini", `“${ann.quote.slice(0, 120)}”`));
      box.appendChild(el("div", "", ann.comment));
      if (typeof ann.sectionIndex === "number") {
        const jump = el("button", "ghost-btn small", "Jump to section");
        jump.type = "button";
        jump.style.marginTop = "6px";
        jump.addEventListener("click", () => goToStep(ann.sectionIndex));
        box.appendChild(jump);
      }
      commentsList.appendChild(box);
    }
  }

  function addNoteFromInput() {
    if (state.status !== "active") return;
    const text = noteInput.value.trim();
    if (!text) return;
    state.draft.notes.push({ id: makeId("note"), text, updatedAt: Date.now() });
    noteInput.value = "";
    scheduleDraftSave();
    renderSidebar();
    if (state.step === reviewStepIndex()) renderCurrentScreen();
  }

  btnAddNote.addEventListener("click", addNoteFromInput);
  noteInput.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      addNoteFromInput();
    }
  });

  // Context panel
  async function renderContextPanel() {
    if (!state.spec) return;
    const gen = ++state.contextRenderGen;
    contextBody.replaceChildren();
    const goalHeading = el("h3", "", "Goal");
    const goalP = el("div");
    goalP.innerHTML = renderMarkdownHtml(state.spec.goal);
    contextBody.appendChild(goalHeading);
    contextBody.appendChild(goalP);

    const tray = state.spec.tray;
    if (tray?.runningSummary) {
      contextBody.appendChild(el("h3", "", "Running summary"));
      const p = el("div");
      p.innerHTML = renderMarkdownHtml(tray.runningSummary);
      contextBody.appendChild(p);
    }
    if (tray && Array.isArray(tray.keyContext) && tray.keyContext.length > 0) {
      contextBody.appendChild(el("h3", "", "Key context"));
      const ul = el("ul");
      for (const item of tray.keyContext) {
        const li = el("li");
        li.innerHTML = renderMarkdownHtml(item);
        ul.appendChild(li);
      }
      contextBody.appendChild(ul);
    }
    if (tray && Array.isArray(tray.openQuestions) && tray.openQuestions.length > 0) {
      contextBody.appendChild(el("h3", "", "Open questions"));
      const ul = el("ul");
      for (const item of tray.openQuestions) {
        const li = el("li");
        li.innerHTML = renderMarkdownHtml(item);
        ul.appendChild(li);
      }
      contextBody.appendChild(ul);
    }
    // Enhance rich blocks (hljs, Mermaid, images) BEFORE applying inline highlights so marks survive!
    await enhanceRichBlocks(contextBody);
    if (gen !== state.contextRenderGen) return;
    applyHighlightsToRegion(contextBody, "context", undefined);
  }

  btnContext.addEventListener("click", () => {
    renderContextPanel();
    contextModal.classList.remove("hidden");
  });
  btnContextClose.addEventListener("click", () => contextModal.classList.add("hidden"));
  contextModal.addEventListener("click", (ev) => {
    if (ev.target === contextModal) contextModal.classList.add("hidden");
  });
  btnDiagramClose.addEventListener("click", () => diagramModal.classList.add("hidden"));
  diagramModal.addEventListener("click", (ev) => {
    if (ev.target === diagramModal) diagramModal.classList.add("hidden");
  });

  // Sidebar open/close & tabs
  function toggleSidebar(open) {
    const willOpen = open !== undefined ? open : sidebar.classList.contains("hidden");
    sidebar.classList.toggle("hidden", !willOpen);
    btnSidebar.setAttribute("aria-expanded", String(willOpen));
  }
  function selectTab(which) {
    const isOutline = which === "outline";
    tabOutline.classList.toggle("active", isOutline);
    tabOutline.setAttribute("aria-selected", String(isOutline));
    tabNotes.classList.toggle("active", !isOutline);
    tabNotes.setAttribute("aria-selected", String(!isOutline));
    panelOutline.classList.toggle("hidden", !isOutline);
    panelNotes.classList.toggle("hidden", isOutline);
  }
  btnSidebar.addEventListener("click", () => toggleSidebar());
  btnSidebarClose.addEventListener("click", () => toggleSidebar(false));
  tabOutline.addEventListener("click", () => selectTab("outline"));
  tabNotes.addEventListener("click", () => selectTab("notes"));

  // Build final submission payload
  function buildSubmissionPayload() {
    const questions = [];
    state.spec.chunks.forEach((chunk, cIdx) => {
      (chunk.questions || []).forEach((q, qIdx) => {
        const ans = getAnswer(questionKey(cIdx, qIdx));
        const selected = ans.selected || [];
        const answer = (ans.answer || "").trim();
        questions.push({
          question: q.question,
          section: chunk.title,
          selected,
          answer,
          status: selected.length > 0 || answer.length > 0 ? "answered" : "unresolved",
        });
      });
    });
    (state.spec.questions || []).forEach((q, qIdx) => {
      const ans = getAnswer(questionKey(null, qIdx));
      const selected = ans.selected || [];
      const answer = (ans.answer || "").trim();
      questions.push({
        question: q.question,
        selected,
        answer,
        status: selected.length > 0 || answer.length > 0 ? "answered" : "unresolved",
      });
    });

    const annotations = activeAnnotations().map((a) => ({
      location: a.location,
      quote: a.quote,
      comment: a.comment,
      ...(a.target ? { target: a.target } : {}),
      ...(a.context ? { context: a.context } : {}),
    }));
    const notes = activeNotes()
      .map((n) => n.text.trim())
      .filter(Boolean);
    const visualMarkups = activeMarkups().map((m) => ({
      location: m.location,
      ...(m.sectionIndex !== undefined ? { sectionIndex: m.sectionIndex } : {}),
      mediaKind: m.mediaKind,
      mediaKey: m.mediaKey,
      ...(m.sourceAlt ? { sourceAlt: m.sourceAlt } : {}),
      ...(m.sourceSrc ? { sourceSrc: m.sourceSrc } : {}),
      ...(m.mermaidSource ? { mermaidSource: m.mermaidSource } : {}),
      ...(m.annotatedImageName ? { annotatedImageName: m.annotatedImageName } : {}),
      items: m.items,
    }));

    const decisionTree =
      state.spec.decisionTree && state.draft.decisionTree && questionTree
        ? questionTree.buildDecisionTreeFeedback(state.draft.decisionTree)
        : undefined;

    return {
      questions,
      annotations,
      notes,
      ...(visualMarkups.length > 0 ? { visualMarkups } : {}),
      ...(decisionTree ? { decisionTree } : {}),
    };
  }

  async function submitBriefing(submitBtn, errorTarget) {
    submitBtn.disabled = true;
    submitBtn.textContent = "Submitting...";
    errorTarget.textContent = "";
    try {
      // 1. Flush any pending or in-flight local draft edits before reconciling.
      if (state.saveTimer) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
      if (state.savingPromise) {
        await state.savingPromise;
      }
      if (state.localVersion > state.syncedVersion) {
        await flushDraftSave();
      }

      // 2. Fetch authoritative latest server draft (abort if reconciliation fails).
      const latestRes = await fetch(`/api/briefings/${encodeURIComponent(briefingId)}`);
      if (!latestRes.ok) {
        throw new Error(`Could not reconcile latest draft before submit (${latestRes.status})`);
      }
      const latestData = await latestRes.json();
      if (latestData?.status && latestData.status !== "active") {
        await reloadFromServer();
        return;
      }
      if (latestData?.draft) {
        state.draft = mergeDraftSnapshots(latestData.draft, state.draft);
        state.draft.revision = latestData.draft.revision;
      }

      // 3. Submit with draft revision precondition; if another tab saved concurrently, merge & retry once.
      let data = null;
      let payload = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        payload = buildSubmissionPayload();
        const res = await fetch(`/api/briefings/${encodeURIComponent(briefingId)}/complete`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Briefing-Draft-Revision": String(state.draft.revision || 0),
          },
          body: JSON.stringify(payload),
        });
        data = await res.json().catch(() => ({}));
        if (res.status === 409 && data?.code === "draft_conflict" && data.draft && attempt === 0) {
          state.draft = mergeDraftSnapshots(data.draft, state.draft);
          state.draft.revision = data.draft.revision;
          syncVisibleControlsFromDraft();
          continue;
        }
        if (!res.ok) {
          throw new Error(data.error || `Submit failed (${res.status})`);
        }
        break;
      }

      state.status = "completed";
      state.feedback = data?.feedback || payload;
      try {
        localStorage.removeItem(localKey());
      } catch {}
      renderBanner();
      renderCurrentScreen();
      renderSidebar();
    } catch (err) {
      submitBtn.disabled = false;
      submitBtn.textContent = "Submit feedback";
      errorTarget.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  async function cancelBriefing(cancelBtn, errorTarget) {
    if (!state.cancelArmed) {
      state.cancelArmed = true;
      cancelBtn.textContent = "Confirm cancel";
      return;
    }
    cancelBtn.disabled = true;
    cancelBtn.textContent = "Cancelling...";
    errorTarget.textContent = "";
    try {
      const res = await fetch(`/api/briefings/${encodeURIComponent(briefingId)}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Cancel failed (${res.status})`);
      }
      if (data.status && data.status !== "cancelled") {
        await reloadFromServer();
        return;
      }
      state.status = "cancelled";
      try {
        localStorage.removeItem(localKey());
      } catch {}
      renderBanner();
      renderCurrentScreen();
      renderSidebar();
    } catch (err) {
      state.cancelArmed = false;
      cancelBtn.disabled = false;
      cancelBtn.textContent = "Cancel briefing";
      errorTarget.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  function renderBanner() {
    if (state.status === "completed") {
      statusBanner.textContent = "Submitted — feedback has been delivered back to your agent.";
      statusBanner.className = "status-banner";
    } else if (state.status === "cancelled") {
      statusBanner.textContent = "Cancelled — this briefing is closed.";
      statusBanner.className = "status-banner cancelled";
    } else {
      statusBanner.className = "status-banner hidden";
    }
  }

  // Render active chunk or review screen
  async function renderCurrentScreen() {
    if (!state.spec) return;
    const renderGen = ++state.renderGen;
    const step = state.step;
    hideSelectionControls();
    closePopover();
    state.cancelArmed = false;

    const totalChunks = state.spec.chunks.length;
    const tIdx = treeStepIndex();
    const rIdx = reviewStepIndex();
    const isTreeStep = tIdx >= 0 && step === tIdx;
    const isReview = step >= rIdx;

    const pct = Math.round(((Math.min(step, rIdx) + 1) / (rIdx + 1)) * 100);
    progressFill.style.width = `${pct}%`;
    progressLabel.textContent = isReview
      ? "Review & Submit"
      : isTreeStep
        ? `Decision Tree (${step + 1} of ${rIdx})`
        : `Step ${step + 1} of ${rIdx}`;

    card.replaceChildren();
    pager.classList.remove("hidden");
    btnPrev.disabled = step === 0;
    btnNext.classList.toggle("hidden", isReview);
    pagerHint.textContent = isReview
      ? ""
      : isTreeStep
        ? "Click any graph node to backtrack or fork a new branch"
        : "Select text to comment · ← / → to navigate";

    if (isTreeStep && questionTree) {
      questionTree.render(card, state.spec, state.draft, state.status);
      btnNext.textContent = "Review & Submit →";
    } else if (!isReview) {
      const chunk = state.spec.chunks[step];
      const annotatable = el("div", "annotatable");
      annotatable.dataset.region = "chunk";
      annotatable.dataset.sectionIndex = String(step);
      annotatable.dataset.location = `Section ${step + 1}: ${chunk.title}`;

      if (chunk.purpose) {
        annotatable.appendChild(el("p", "chunk-purpose", chunk.purpose));
      }
      annotatable.appendChild(el("h2", "chunk-title", chunk.title));

      const mainPoint = el("div", "main-point");
      mainPoint.innerHTML = renderMarkdownHtml(chunk.mainPoint);
      annotatable.appendChild(mainPoint);

      if (Array.isArray(chunk.keyPoints) && chunk.keyPoints.length > 0) {
        const ul = el("ul", "key-points");
        for (const kp of chunk.keyPoints) {
          const li = el("li");
          li.innerHTML = renderMarkdownHtml(kp);
          ul.appendChild(li);
        }
        annotatable.appendChild(ul);
      }

      if (chunk.details) {
        const details = el("div", "details-body");
        details.innerHTML = renderMarkdownHtml(chunk.details);
        annotatable.appendChild(details);
      }

      if (Array.isArray(chunk.remember) && chunk.remember.length > 0) {
        const box = el("div", "remember-box");
        box.appendChild(el("h3", "remember-title", "Remember"));
        const ul = el("ul");
        for (const r of chunk.remember) {
          const li = el("li");
          li.innerHTML = renderMarkdownHtml(r);
          ul.appendChild(li);
        }
        box.appendChild(ul);
        annotatable.appendChild(box);
      }

      card.appendChild(annotatable);
      await enhanceRichBlocks(annotatable);
      // Abort stale async render if user navigated away while Mermaid/Vega was rendering
      if (renderGen !== state.renderGen) return;
      applyHighlightsToRegion(annotatable, "chunk", step);

      if (Array.isArray(chunk.questions) && chunk.questions.length > 0) {
        const qSection = el("section", "questions-section");
        chunk.questions.forEach((q, qIdx) => {
          qSection.appendChild(renderQuestionCard(q, questionKey(step, qIdx)));
        });
        card.appendChild(qSection);
      }

      btnNext.textContent =
        step === totalChunks - 1
          ? state.spec.decisionTree
            ? "Decision Tree →"
            : "Review & Submit →"
          : "Next →";
    } else {
      // Review screen
      card.appendChild(el("p", "chunk-purpose", "Final review"));
      card.appendChild(el("h2", "chunk-title", state.spec.completionPrompt || "Review & Submit"));

      // Whole-briefing questions
      if (Array.isArray(state.spec.questions) && state.spec.questions.length > 0) {
        const qSection = el("section", "questions-section");
        qSection.style.marginTop = "8px";
        qSection.style.borderTop = "none";
        qSection.style.paddingTop = "0";
        state.spec.questions.forEach((q, qIdx) => {
          qSection.appendChild(renderQuestionCard(q, questionKey(null, qIdx)));
        });
        card.appendChild(qSection);
      }

      const summaryHost = el("div");
      summaryHost.id = "review-summary-blocks";
      populateReviewSummaryBlocks(summaryHost);
      card.appendChild(summaryHost);

      if (state.status === "active") {
        const errP = el("p", "error-text");
        card.appendChild(errP);

        const actions = el("div", "review-actions");
        const cancelBtn = el("button", "danger-btn", "Cancel briefing");
        cancelBtn.type = "button";
        cancelBtn.addEventListener("click", () => cancelBriefing(cancelBtn, errP));

        const submitBtn = el("button", "primary-btn", "Submit feedback");
        submitBtn.type = "button";
        submitBtn.addEventListener("click", () => {
          const unseen = findUnseenUnansweredQuestion();
          if (unseen) {
            nudgeQuestion(unseen);
            return;
          }
          submitBriefing(submitBtn, errP);
        });

        actions.appendChild(cancelBtn);
        actions.appendChild(submitBtn);
        card.appendChild(actions);
      }
    }

    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function findUnseenUnansweredQuestion() {
    const cards = Array.from(card.querySelectorAll(".question-card[data-question-key]"));
    for (const qCard of cards) {
      const key = qCard.dataset.questionKey;
      if (key && !isAnswered(key) && !state.seenQuestionKeys.has(key)) {
        return qCard;
      }
    }
    return null;
  }

  function nudgeQuestion(qCard) {
    const key = qCard.dataset.questionKey;
    state.seenQuestionKeys.add(key);
    qCard.classList.add("nudge-highlight");
    qCard.scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => qCard.classList.remove("nudge-highlight"), 1600);
  }

  function goToStep(nextStep) {
    if (!state.spec) return;
    const clamped = Math.max(0, Math.min(reviewStepIndex(), nextStep));
    state.step = clamped;
    state.draft.step = clamped;
    scheduleDraftSave();
    renderSidebar();
    renderCurrentScreen();
  }

  btnPrev.addEventListener("click", () => goToStep(state.step - 1));
  btnNext.addEventListener("click", () => {
    const unseen = findUnseenUnansweredQuestion();
    if (unseen) {
      nudgeQuestion(unseen);
      return;
    }
    goToStep(state.step + 1);
  });

  // Keyboard shortcuts
  document.addEventListener("keydown", (ev) => {
    const tag = ev.target?.tagName || "";
    const inField = tag === "INPUT" || tag === "TEXTAREA" || ev.target?.isContentEditable;

    if (ev.key === "Escape") {
      if (questionTree?.isBusy()) {
        questionTree.cancelBusy();
        return;
      }
      if (markupEditor?.isOpen()) {
        markupEditor.close();
        return;
      }
      if (!commentPopover.classList.contains("hidden")) {
        closePopover();
        return;
      }
      if (!diagramModal.classList.contains("hidden")) {
        diagramModal.classList.add("hidden");
        return;
      }
      if (!contextModal.classList.contains("hidden")) {
        contextModal.classList.add("hidden");
        return;
      }
      return;
    }

    if (
      inField ||
      questionTree?.isBusy() ||
      markupEditor?.isOpen() ||
      !contextModal.classList.contains("hidden") ||
      !diagramModal.classList.contains("hidden")
    ) {
      return;
    }

    if (ev.key === "ArrowLeft" && state.step > 0) {
      ev.preventDefault();
      goToStep(state.step - 1);
    } else if (ev.key === "ArrowRight" && state.spec && state.step < reviewStepIndex()) {
      ev.preventDefault();
      btnNext.click();
    } else if (ev.key === "n" && !ev.metaKey && !ev.ctrlKey) {
      ev.preventDefault();
      toggleSidebar(true);
      selectTab("notes");
      noteInput.focus();
    } else if (ev.key === "c" && !ev.metaKey && !ev.ctrlKey) {
      const info = captureCurrentSelection();
      if (info) {
        ev.preventDefault();
        openCommentComposer(info, null);
      }
    }
  });

  // Initial load
  async function reloadFromServer() {
    try {
      const res = await fetch(`/api/briefings/${encodeURIComponent(briefingId)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load briefing");

      state.spec = data.spec;
      state.status = data.status;
      state.feedback = data.feedback || null;
      state.draft = data.draft || {
        revision: 0,
        step: 0,
        answers: {},
        annotations: [],
        notes: [],
        markups: {},
      };
      if (!state.draft.markups) state.draft.markups = {};
      state.serverTreeUpdatedAt =
        typeof data.draft?.decisionTree?.updatedAt === "number"
          ? data.draft.decisionTree.updatedAt
          : null;

      // Merge any unsynced localStorage draft even when server revision is equal
      let restoredDirty = false;
      if (state.status === "active") {
        try {
          const rawCached = JSON.parse(localStorage.getItem(localKey()) || "null");
          const cachedDraft = rawCached?.draft ? rawCached.draft : rawCached;
          const isDirty = Boolean(rawCached?.dirty);
          if (
            cachedDraft &&
            typeof cachedDraft === "object" &&
            (isDirty ||
              (typeof cachedDraft.revision === "number" &&
                cachedDraft.revision > state.draft.revision))
          ) {
            state.draft = mergeDraftSnapshots(state.draft, cachedDraft);
            restoredDirty = true;
            scheduleDraftSave();
          }
        } catch {}
      }

      state.step = Math.max(0, Math.min(reviewStepIndex(), state.draft.step || 0));
      document.title = `${state.spec.title} — Briefing`;
      topbarTitle.textContent = state.spec.title;
      if (!restoredDirty) {
        setSyncText(state.status === "active" ? "Saved" : state.status);
      }

      // Dock sidebar automatically on wide screens
      if (window.innerWidth >= 1200) {
        toggleSidebar(true);
      }

      renderBanner();
      renderSidebar();
      await renderCurrentScreen();
    } catch (err) {
      card.replaceChildren(el("p", "error-text", `Could not load briefing: ${String(err)}`));
    }
  }

  reloadFromServer();
})();
