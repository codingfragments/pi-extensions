import { MindmapController } from "./mindmap.js";
import { buildWidgetDocument, renderArtifactCard, renderMarkdown } from "./visuals.js";

const TOKEN_STORAGE_KEY = "socratic-tutor-token";
const THEME_STORAGE_KEY = "socratic-tutor-theme";

function captureToken() {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get("token");
  if (fromUrl) {
    try {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, fromUrl);
    } catch {
      // ignore storage failure
    }
    url.searchParams.delete("token");
    window.history.replaceState({}, "", url.pathname + url.search + url.hash);
    return fromUrl;
  }
  try {
    return sessionStorage.getItem(TOKEN_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

const TOKEN = captureToken();

const state = {
  session: null,
  sessions: [],
  agent: { state: "idle" },
  peekingNodeId: null,
  selectedTargetLevel: 4,
  pivotTargetNodeId: null,
  lastDialogSignature: "",
};

const $ = (id) => document.getElementById(id);

const els = {
  topicTitle: $("topic-title"),
  phasePill: $("phase-pill"),
  branchSelect: $("branch-select"),
  connDot: $("connection-dot"),
  connLabel: $("connection-label"),
  streakPill: $("streak-pill"),
  streakCount: $("streak-count"),
  masteryBtn: $("mastery-ring-btn"),
  ringFill: $("ring-fill"),
  ringLabel: $("ring-label"),
  btnSessions: $("btn-sessions"),
  btnExport: $("btn-export"),
  btnTheme: $("btn-theme"),
  tabMapCount: $("tab-map-count"),
  tabSkillCount: $("tab-skill-count"),
  mapSvg: $("mindmap-svg"),
  mapViewport: $("mindmap-viewport"),
  mapEdges: $("mindmap-edges"),
  mapNodes: $("mindmap-nodes"),
  mapEmpty: $("map-empty"),
  mapLegend: $("map-legend"),
  inspector: $("node-inspector"),
  inspectorKind: $("inspector-kind"),
  inspectorTitle: $("inspector-title"),
  inspectorBody: $("inspector-body"),
  inspectorMeta: $("inspector-meta"),
  inspectorActions: $("inspector-actions"),
  inspectorClose: $("inspector-close"),
  timelineTrack: $("timeline-track"),
  peekBanner: $("peek-banner"),
  peekTitle: $("peek-title"),
  btnPeekPivot: $("btn-peek-pivot"),
  btnPeekExit: $("btn-peek-exit"),
  welcomeView: $("welcome-view"),
  welcomeSaved: $("welcome-saved"),
  welcomeSavedList: $("welcome-saved-list"),
  startForm: $("start-form"),
  startTopicInput: $("start-topic-input"),
  dialogStream: $("dialog-stream"),
  agentIndicator: $("agent-indicator"),
  agentIndicatorText: $("agent-indicator-text"),
  composerWrap: $("composer-wrap"),
  replyForm: $("reply-form"),
  replyInput: $("reply-input"),
  btnSend: $("btn-send"),
  btnMarkSplit: $("btn-mark-split"),
  skillList: $("skill-list"),
  branchList: $("branch-list"),
  branchCountLabel: $("branch-count-label"),
  btnCopyAscii: $("btn-copy-ascii"),
  pivotDialog: $("pivot-dialog"),
  pivotForm: $("pivot-form"),
  pivotContext: $("pivot-context"),
  pivotSnapshotPreview: $("pivot-snapshot-preview"),
  pivotBranchName: $("pivot-branch-name"),
  pivotPrompt: $("pivot-prompt"),
  sessionsDialog: $("sessions-dialog"),
  modalNewForm: $("modal-new-form"),
  modalTopicInput: $("modal-topic-input"),
  sessionsList: $("sessions-list"),
  importForm: $("import-form"),
  importTextarea: $("import-textarea"),
  exportDialog: $("export-dialog"),
  exportStatePre: $("export-state-pre"),
  btnCopyState: $("btn-copy-state"),
  widgetDialog: $("widget-dialog"),
  widgetModalTitle: $("widget-modal-title"),
  widgetDialogBody: $("widget-dialog-body"),
  toastRegion: $("toast-region"),
  confettiCanvas: $("confetti-canvas"),
};

async function apiGet(path) {
  const res = await fetch(path, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    cache: "no-store",
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function apiPost(path, body = {}) {
  const res = await fetch(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(text, tone = "info") {
  const el = document.createElement("div");
  el.className = "toast";
  el.dataset.tone = tone;
  el.textContent = text;
  els.toastRegion.append(el);
  setTimeout(() => el.remove(), 3800);
}

function overallPercent(session) {
  if (!session?.concepts?.length) return 0;
  const sum = session.concepts.reduce((acc, c) => acc + (c.level || 0), 0);
  return Math.round((sum / (session.concepts.length * 5)) * 100);
}

function getLineage(session, nodeId) {
  if (!session) return [];
  const out = [];
  let cur = nodeId || session.activeNodeId;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const n = session.nodes[cur];
    if (!n) break;
    out.push(n);
    cur = n.parentId;
  }
  out.reverse();
  return out;
}

function launchConfetti(intensity = 42) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const canvas = els.confettiCanvas;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  const colors = ["#8aadf4", "#a6da95", "#c6a0f6", "#f5a97f", "#eed49f", "#91d7e3"];
  const particles = Array.from({ length: intensity }, () => ({
    x: canvas.width * (0.3 + Math.random() * 0.4),
    y: canvas.height * 0.25,
    vx: (Math.random() - 0.5) * 9,
    vy: -4 - Math.random() * 6,
    size: 5 + Math.random() * 5,
    color: colors[Math.floor(Math.random() * colors.length)],
    rot: Math.random() * Math.PI,
    vr: (Math.random() - 0.5) * 0.25,
    life: 75 + Math.random() * 35,
  }));

  const tick = () => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    let alive = 0;
    for (const p of particles) {
      if (p.life <= 0) continue;
      alive += 1;
      p.life -= 1;
      p.vy += 0.22;
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.vr;
      ctx.save();
      ctx.globalAlpha = Math.min(1, p.life / 25);
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size / 3, p.size, p.size * 0.65);
      ctx.restore();
    }
    if (alive > 0) requestAnimationFrame(tick);
    else ctx.clearRect(0, 0, canvas.width, canvas.height);
  };
  requestAnimationFrame(tick);
}

const mindmap = new MindmapController({
  svg: els.mapSvg,
  viewport: els.mapViewport,
  edgesLayer: els.mapEdges,
  nodesLayer: els.mapNodes,
  emptyEl: els.mapEmpty,
  legendEl: els.mapLegend,
  onSelectConcept: (concept) => openConceptInspector(concept),
  onSelectThought: (node) => openThoughtInspector(node),
});

function setActiveTab(tab) {
  document.body.setAttribute("data-active-tab", tab);
  for (const btn of document.querySelectorAll(".tab-btn")) {
    btn.setAttribute("aria-selected", btn.dataset.tab === tab ? "true" : "false");
  }
  if (tab === "mindmap") {
    requestAnimationFrame(() => mindmap.fitToView());
  }
}

function setMapMode(mode) {
  document.body.setAttribute("data-map-mode", mode);
  for (const btn of document.querySelectorAll("[data-map-mode]")) {
    if (btn.tagName === "BUTTON") {
      btn.setAttribute("aria-selected", btn.dataset.mapMode === mode ? "true" : "false");
    }
  }
  closeInspector();
  mindmap.setMode(mode);
}

function closeInspector() {
  els.inspector.hidden = true;
  mindmap.setSelection(null);
}

function openConceptInspector(concept) {
  const session = state.session;
  if (!session) return;
  els.inspectorKind.className = "pill pill-info";
  els.inspectorKind.textContent = `subskill · ${concept.level}/5`;
  els.inspectorTitle.textContent = concept.title;
  els.inspectorBody.textContent =
    concept.notes ||
    (concept.status === "mastered"
      ? "Mastered! Ready for spaced review or teaching-grade edge cases."
      : "Click 'Focus & drill' to ask the tutor to work on this subskill next.");
  const metaParts = [
    `Status: ${concept.status}`,
    `Verified checks: ${concept.evidenceCount}`,
    concept.unpromptedRecallPassed ? "Unprompted recall: passed" : "Unprompted recall: pending",
  ];
  if (concept.misconceptions?.length) {
    metaParts.push(`Misconceptions: ${concept.misconceptions.join("; ")}`);
  }
  els.inspectorMeta.textContent = metaParts.join(" · ");
  els.inspectorActions.innerHTML = "";

  const focusBtn = document.createElement("button");
  focusBtn.type = "button";
  focusBtn.className = "btn btn-accent btn-sm";
  focusBtn.textContent = "Focus & drill";
  focusBtn.addEventListener("click", async () => {
    try {
      await apiPost("/api/focus", { conceptId: concept.id });
      closeInspector();
      setActiveTab("dialog");
      toast(`Shifted focus to "${concept.title}"`, "info");
    } catch (err) {
      toast(err.message, "err");
    }
  });
  els.inspectorActions.append(focusBtn);
  els.inspector.hidden = false;
}

function openThoughtInspector(node) {
  const session = state.session;
  if (!session) return;
  const branch = session.branches[node.branchId];
  els.inspectorKind.className = node.isSplitPoint ? "pill pill-peach" : "pill pill-mauve";
  els.inspectorKind.textContent = node.isSplitPoint ? `${node.kind} · split-point` : node.kind;
  els.inspectorTitle.textContent = node.title;
  els.inspectorBody.textContent = node.summary;

  const snapMastered = (node.skillSnapshot || []).filter(
    (s) => s.level >= session.targetLevel,
  ).length;
  els.inspectorMeta.textContent = [
    `Branch: ${branch?.name || node.branchId}`,
    node.splitReason ? `Split: ${node.splitReason}` : null,
    `Snapshot: ${snapMastered}/${(node.skillSnapshot || []).length} at target`,
  ]
    .filter(Boolean)
    .join(" · ");

  els.inspectorActions.innerHTML = "";

  const peekBtn = document.createElement("button");
  peekBtn.type = "button";
  peekBtn.className = "btn btn-ghost btn-sm";
  peekBtn.textContent = state.peekingNodeId === node.id ? "Exit peek" : "Peek snapshot";
  peekBtn.addEventListener("click", () => {
    if (state.peekingNodeId === node.id) {
      exitPeekMode();
    } else {
      enterPeekMode(node.id);
      setActiveTab("dialog");
    }
  });

  const pivotBtn = document.createElement("button");
  pivotBtn.type = "button";
  pivotBtn.className = "btn btn-accent btn-sm";
  pivotBtn.textContent = "Pivot from here ⎇";
  pivotBtn.addEventListener("click", () => openPivotModal(node.id));

  const splitBtn = document.createElement("button");
  splitBtn.type = "button";
  splitBtn.className = "btn btn-ghost btn-sm";
  splitBtn.textContent = node.isSplitPoint ? "Unmark split" : "Mark split ⎇";
  splitBtn.addEventListener("click", async () => {
    try {
      await apiPost("/api/split", {
        nodeId: node.id,
        isSplitPoint: !node.isSplitPoint,
        reason: node.isSplitPoint ? "" : "Marked by learner",
      });
      closeInspector();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  els.inspectorActions.append(peekBtn, pivotBtn, splitBtn);

  if (branch && branch.id !== session.activeBranchId) {
    const switchBtn = document.createElement("button");
    switchBtn.type = "button";
    switchBtn.className = "btn btn-ghost btn-sm";
    switchBtn.textContent = `Switch to "${branch.name}"`;
    switchBtn.addEventListener("click", async () => {
      try {
        await apiPost("/api/branch", { branchId: branch.id });
        exitPeekMode();
        closeInspector();
        toast(`Switched to branch "${branch.name}"`, "info");
      } catch (err) {
        toast(err.message, "err");
      }
    });
    els.inspectorActions.append(switchBtn);
  }

  els.inspector.hidden = false;
}

function enterPeekMode(nodeId) {
  const session = state.session;
  if (!session || !session.nodes[nodeId]) return;
  if (nodeId === session.activeNodeId) {
    exitPeekMode();
    return;
  }
  state.peekingNodeId = nodeId;
  mindmap.setPeekingNode(nodeId);
  renderAll();
}

function exitPeekMode() {
  state.peekingNodeId = null;
  mindmap.setPeekingNode(null);
  renderAll();
}

function openPivotModal(nodeId) {
  const session = state.session;
  const node = session?.nodes[nodeId];
  if (!session || !node) return;
  state.pivotTargetNodeId = nodeId;
  els.pivotContext.textContent = `Forking a new branch from "${node.title}" (${node.kind}). Your previous branch stays preserved so you can switch back anytime.`;

  const snapList = (node.skillSnapshot || [])
    .map((s) => {
      const c = session.concepts.find((x) => x.id === s.id);
      return `${c?.title || s.id}: ${s.level}/5`;
    })
    .join(" · ");
  els.pivotSnapshotPreview.textContent = snapList
    ? `Skill snapshot restored at this point: ${snapList}`
    : "Skill map will rewind to this point in time.";

  els.pivotBranchName.value = "";
  els.pivotPrompt.value = "";
  els.pivotDialog.showModal();
  els.pivotPrompt.focus();
}

function openWidgetLightbox(artifact) {
  const theme = document.documentElement.getAttribute("data-theme") || "dark";
  els.widgetModalTitle.textContent = artifact.title;
  els.widgetDialogBody.innerHTML = "";
  const frame = document.createElement("iframe");
  frame.className = "widget-frame";
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.title = artifact.title;
  frame.srcdoc = buildWidgetDocument(artifact.html, theme);
  els.widgetDialogBody.append(frame);
  els.widgetDialog.showModal();
}

function renderHeader() {
  const session = state.session;
  if (!session) {
    els.topicTitle.textContent = "Socratic Tutor";
    els.phasePill.hidden = true;
    els.branchSelect.hidden = true;
    els.streakPill.hidden = true;
    els.masteryBtn.hidden = true;
    els.btnExport.hidden = true;
    els.tabMapCount.textContent = "0";
    els.tabSkillCount.textContent = "0";
    return;
  }

  els.topicTitle.textContent = session.topic;
  els.phasePill.hidden = false;
  els.phasePill.textContent = session.phase;
  els.phasePill.className =
    session.phase === "completed"
      ? "pill pill-ok"
      : session.phase === "assessment"
        ? "pill pill-peach"
        : session.phase === "review"
          ? "pill pill-mauve"
          : "pill pill-info";

  const branches = Object.values(session.branches || {});
  els.branchSelect.hidden = false;
  els.branchSelect.innerHTML = "";
  for (const b of branches) {
    const opt = document.createElement("option");
    opt.value = b.id;
    opt.textContent = `⎇ ${b.name}`;
    opt.selected = b.id === session.activeBranchId;
    els.branchSelect.append(opt);
  }

  els.streakPill.hidden = !(session.streak > 0);
  els.streakCount.textContent = String(session.streak);

  const pct = overallPercent(session);
  els.masteryBtn.hidden = false;
  els.ringLabel.textContent = `${pct}%`;
  const circ = 94.25;
  els.ringFill.style.strokeDashoffset = String((circ * (1 - pct / 100)).toFixed(2));

  els.btnExport.hidden = false;
  els.tabMapCount.textContent = String(Object.keys(session.nodes || {}).length);
  els.tabSkillCount.textContent = String(session.concepts?.length || 0);
}

function renderTimeline() {
  const session = state.session;
  els.timelineTrack.innerHTML = "";
  if (!session) return;
  const lineage = getLineage(session, session.activeNodeId);
  for (const n of lineage) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tl-node";
    btn.dataset.current = n.id === session.activeNodeId ? "true" : "false";
    btn.dataset.peeking = n.id === state.peekingNodeId ? "true" : "false";
    btn.title = `${n.title}: ${n.summary}`;
    if (n.isSplitPoint) {
      const mark = document.createElement("span");
      mark.className = "tl-split-mark";
      mark.textContent = "◆";
      btn.append(mark);
    }
    const lbl = document.createElement("span");
    lbl.textContent = n.title.length > 22 ? `${n.title.slice(0, 21)}…` : n.title;
    btn.append(lbl);
    btn.addEventListener("click", () => {
      if (n.id === session.activeNodeId) {
        exitPeekMode();
      } else {
        enterPeekMode(n.id);
      }
      openThoughtInspector(n);
    });
    els.timelineTrack.append(btn);
  }
}

function renderDialog() {
  const session = state.session;
  if (!session) {
    els.welcomeView.hidden = false;
    els.dialogStream.hidden = true;
    els.composerWrap.hidden = true;
    els.peekBanner.hidden = true;
    renderWelcomeSaved();
    return;
  }

  els.welcomeView.hidden = true;
  els.dialogStream.hidden = false;

  const isPeeking = Boolean(state.peekingNodeId && session.nodes[state.peekingNodeId]);
  els.peekBanner.hidden = !isPeeking;
  els.composerWrap.hidden = isPeeking;
  if (isPeeking) {
    const peekNode = session.nodes[state.peekingNodeId];
    els.peekTitle.textContent = `${peekNode.title} (${peekNode.kind})`;
  }

  const targetNodeId = isPeeking ? state.peekingNodeId : session.activeNodeId;
  const lineage = getLineage(session, targetNodeId);
  const sig = JSON.stringify({
    id: session.id,
    targetNodeId,
    theme: document.documentElement.getAttribute("data-theme"),
    beats: lineage.map((n) => [
      n.id,
      n.isSplitPoint,
      n.messages.length,
      n.artifacts.map((a) => a.id),
    ]),
  });
  if (sig === state.lastDialogSignature) return;
  state.lastDialogSignature = sig;

  els.dialogStream.innerHTML = "";

  lineage.forEach((node, idx) => {
    const isLatestBeat = !isPeeking && idx === lineage.length - 1;
    const hasMessages = node.messages.length > 0 || node.artifacts.length > 0;
    if (!hasMessages && node.kind === "start") return;

    const group = document.createElement("article");
    group.className = "beat-group";
    group.dataset.nodeId = node.id;

    const head = document.createElement("div");
    head.className = "beat-header";

    const left = document.createElement("div");
    left.className = "beat-header-left";
    const kindPill = document.createElement("span");
    kindPill.className = node.isSplitPoint ? "pill pill-peach" : "pill pill-info";
    kindPill.textContent = node.isSplitPoint ? `◆ ${node.kind}` : node.kind;
    const titleSpan = document.createElement("span");
    titleSpan.className = "beat-title";
    titleSpan.textContent = node.title;
    left.append(kindPill, titleSpan);

    const actions = document.createElement("div");
    actions.className = "beat-actions";

    const splitBtn = document.createElement("button");
    splitBtn.type = "button";
    splitBtn.className = "mini-btn";
    splitBtn.title = node.isSplitPoint ? "Unmark split-point" : "Mark as split-point";
    splitBtn.textContent = node.isSplitPoint ? "◆ Split" : "◇ Split";
    splitBtn.addEventListener("click", async () => {
      try {
        await apiPost("/api/split", {
          nodeId: node.id,
          isSplitPoint: !node.isSplitPoint,
          reason: node.isSplitPoint ? "" : "Bookmarked from dialog",
        });
      } catch (err) {
        toast(err.message, "err");
      }
    });

    const pivotBtn = document.createElement("button");
    pivotBtn.type = "button";
    pivotBtn.className = "mini-btn";
    pivotBtn.title = "Fork a new branch starting from this beat";
    pivotBtn.textContent = "Pivot ⎇";
    pivotBtn.addEventListener("click", () => openPivotModal(node.id));

    actions.append(splitBtn, pivotBtn);
    head.append(left, actions);
    group.append(head);

    const renderedArtifactIds = new Set();
    const artifactsById = new Map((node.artifacts || []).map((a) => [a.id, a]));
    const learnerRepliedAfterTutor = node.messages.some((m) => m.role === "learner");

    for (const msg of node.messages) {
      const card = document.createElement("div");
      card.className = "msg-card";
      card.dataset.role = msg.role;

      const body = document.createElement("div");
      body.className = "msg-body";
      body.innerHTML = renderMarkdown(msg.content);
      card.append(body);

      for (const artId of msg.artifactIds || []) {
        const art = artifactsById.get(artId);
        if (art) {
          renderedArtifactIds.add(art.id);
          card.append(renderArtifactCard(art, { onExpand: openWidgetLightbox }));
        }
      }

      if (
        msg.role === "tutor" &&
        msg.choices?.length &&
        isLatestBeat &&
        !learnerRepliedAfterTutor
      ) {
        const row = document.createElement("div");
        row.className = "choice-row";
        for (const ch of msg.choices) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "choice-chip";
          btn.textContent = ch.label;
          btn.addEventListener("click", () => submitReply(ch.value || ch.label));
          row.append(btn);
        }
        card.append(row);
      }

      group.append(card);
    }

    // Any artifact attached without a message link still renders right on this beat.
    for (const art of node.artifacts || []) {
      if (renderedArtifactIds.has(art.id)) continue;
      group.append(renderArtifactCard(art, { onExpand: openWidgetLightbox }));
    }

    els.dialogStream.append(group);
  });

  if (els.dialogStream.children.length === 0) {
    const empty = document.createElement("div");
    empty.className = "msg-card";
    empty.dataset.role = "system";
    empty.textContent = "Waiting for the tutor to kick off the diagnostic...";
    els.dialogStream.append(empty);
  }

  requestAnimationFrame(() => {
    els.dialogStream.scrollTop = els.dialogStream.scrollHeight;
  });
}

function renderSkillsAndBranches() {
  const session = state.session;
  els.skillList.innerHTML = "";
  els.branchList.innerHTML = "";
  if (!session) return;

  // If peeking a historical node, show the skill levels from that snapshot!
  const peekNode = state.peekingNodeId ? session.nodes[state.peekingNodeId] : null;
  const snapById = peekNode ? new Map((peekNode.skillSnapshot || []).map((s) => [s.id, s])) : null;

  if (!session.concepts?.length) {
    const p = document.createElement("p");
    p.className = "meta-text";
    p.textContent = "Subskills will populate once the tutor initializes the skill map.";
    els.skillList.append(p);
  } else {
    for (const c of session.concepts) {
      const snap = snapById?.get(c.id);
      const level = snap ? snap.level : c.level;
      const status = snap ? snap.status : c.status;
      const checks = snap ? snap.evidenceCount : c.evidenceCount;
      const misconceptions = snap ? snap.misconceptions : c.misconceptions;
      const isFocus = (peekNode ? peekNode.focusConceptId : session.focusConceptId) === c.id;

      const card = document.createElement("div");
      card.className = "skill-card";
      card.dataset.focus = isFocus ? "true" : "false";
      card.dataset.child = c.parentId ? "true" : "false";

      const top = document.createElement("div");
      top.className = "skill-top";
      const name = document.createElement("span");
      name.className = "skill-name";
      name.textContent = c.title;
      const lvl = document.createElement("span");
      lvl.className = "skill-level-text";
      lvl.textContent = `${level}/5`;
      top.append(name, lvl);

      const pips = document.createElement("div");
      pips.className = "skill-pips";
      for (let i = 1; i <= 5; i += 1) {
        const pip = document.createElement("span");
        pip.className = "pip";
        pip.dataset.filled = i <= level ? "true" : "false";
        pip.dataset.mastered = i <= level && level >= session.targetLevel ? "true" : "false";
        pips.append(pip);
      }

      const foot = document.createElement("div");
      foot.className = "skill-foot";
      const statusSpan = document.createElement("span");
      statusSpan.textContent = `${status} · ${checks} check${checks === 1 ? "" : "s"}`;
      foot.append(statusSpan);

      if (!peekNode) {
        const focusBtn = document.createElement("button");
        focusBtn.type = "button";
        focusBtn.className = "mini-btn";
        focusBtn.textContent = isFocus ? "Focused" : "Focus";
        focusBtn.disabled = isFocus;
        focusBtn.addEventListener("click", async () => {
          try {
            await apiPost("/api/focus", { conceptId: c.id });
            setActiveTab("dialog");
          } catch (err) {
            toast(err.message, "err");
          }
        });
        foot.append(focusBtn);
      }

      card.append(top, pips, foot);

      if (misconceptions?.length) {
        const misc = document.createElement("div");
        misc.className = "misc-list";
        misc.textContent = `Watch out: ${misconceptions.join("; ")}`;
        card.append(misc);
      }

      els.skillList.append(card);
    }
  }

  const branches = Object.values(session.branches || {});
  els.branchCountLabel.textContent = `${branches.length} path${branches.length === 1 ? "" : "s"}`;
  for (const b of branches) {
    const card = document.createElement("div");
    card.className = "branch-card";
    card.dataset.active = b.id === session.activeBranchId ? "true" : "false";

    const dot = document.createElement("span");
    dot.className = "branch-dot";
    dot.style.background = `var(--branch-${b.colorIndex % 6})`;

    const meta = document.createElement("div");
    meta.className = "branch-meta";
    const name = document.createElement("div");
    name.className = "branch-name";
    name.textContent = b.name;
    const sub = document.createElement("div");
    sub.className = "meta-text";
    sub.textContent = b.pivotReason || "Origin path";
    meta.append(name, sub);

    card.append(dot, meta);

    if (b.id !== session.activeBranchId) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mini-btn";
      btn.textContent = "Switch";
      btn.addEventListener("click", async () => {
        try {
          await apiPost("/api/branch", { branchId: b.id });
          exitPeekMode();
          toast(`Switched to "${b.name}"`, "info");
        } catch (err) {
          toast(err.message, "err");
        }
      });
      card.append(btn);
    }
    els.branchList.append(card);
  }
}

function renderSavedList(container, allowDelete = false) {
  container.innerHTML = "";
  if (!state.sessions.length) {
    const p = document.createElement("p");
    p.className = "meta-text";
    p.textContent = "No saved sessions yet.";
    container.append(p);
    return;
  }
  for (const s of state.sessions) {
    const row = document.createElement("div");
    row.className = "saved-item";
    const meta = document.createElement("div");
    meta.className = "branch-meta";
    const title = document.createElement("div");
    title.className = "branch-name";
    title.textContent = s.topic;
    const sub = document.createElement("div");
    sub.className = "meta-text";
    sub.textContent = `${s.overallPercent}% · ${s.phase} · ${s.branchCount} branch${s.branchCount === 1 ? "" : "es"}`;
    meta.append(title, sub);

    const actions = document.createElement("div");
    actions.style.display = "flex";
    actions.style.gap = "6px";

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className =
      s.id === state.session?.id ? "btn btn-ghost btn-sm" : "btn btn-accent btn-sm";
    openBtn.textContent = s.id === state.session?.id ? "Active" : "Open";
    openBtn.disabled = s.id === state.session?.id;
    openBtn.addEventListener("click", async () => {
      try {
        await apiPost("/api/sessions/select", { sessionId: s.id });
        exitPeekMode();
        els.sessionsDialog.close();
      } catch (err) {
        toast(err.message, "err");
      }
    });
    actions.append(openBtn);

    if (allowDelete) {
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "mini-btn";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", async () => {
        try {
          await apiPost("/api/sessions/delete", { sessionId: s.id });
        } catch (err) {
          toast(err.message, "err");
        }
      });
      actions.append(delBtn);
    }

    row.append(meta, actions);
    container.append(row);
  }
}

function renderWelcomeSaved() {
  const hasSaved = state.sessions.length > 0;
  els.welcomeSaved.hidden = !hasSaved;
  if (hasSaved) renderSavedList(els.welcomeSavedList, false);
}

function renderAgentStatus() {
  const busy = state.agent && state.agent.state !== "idle";
  els.agentIndicator.hidden = !busy;
  if (busy) {
    els.agentIndicatorText.textContent = state.agent.detail || "Tutor is thinking...";
  }
}

function renderAll() {
  renderHeader();
  mindmap.update(state.session);
  renderTimeline();
  renderDialog();
  renderSkillsAndBranches();
  renderAgentStatus();
  if (els.sessionsDialog.open) {
    renderSavedList(els.sessionsList, true);
  }
}

async function submitReply(text) {
  const clean = text.trim();
  if (!clean) return;
  try {
    els.replyInput.value = "";
    await apiPost("/api/reply", { text: clean });
  } catch (err) {
    toast(err.message, "err");
  }
}

// EVENT WIRING
for (const btn of document.querySelectorAll(".tab-btn")) {
  btn.addEventListener("click", () => setActiveTab(btn.dataset.tab));
}
for (const btn of document.querySelectorAll("[data-map-mode]")) {
  if (btn.tagName === "BUTTON") {
    btn.addEventListener("click", () => setMapMode(btn.dataset.mapMode));
  }
}
for (const btn of document.querySelectorAll("[data-target-level]")) {
  btn.addEventListener("click", () => {
    state.selectedTargetLevel = Number(btn.dataset.targetLevel) === 5 ? 5 : 4;
    for (const b of document.querySelectorAll("[data-target-level]")) {
      b.setAttribute(
        "aria-pressed",
        Number(b.dataset.targetLevel) === state.selectedTargetLevel ? "true" : "false",
      );
    }
  });
}
for (const btn of document.querySelectorAll("[data-sample-topic]")) {
  btn.addEventListener("click", () => {
    els.startTopicInput.value = btn.dataset.sampleTopic || "";
    els.startTopicInput.focus();
  });
}
for (const btn of document.querySelectorAll("[data-close-modal]")) {
  btn.addEventListener("click", () => {
    const dlg = $(btn.dataset.closeModal);
    if (dlg) dlg.close();
  });
}

$("btn-zoom-in").addEventListener("click", () => mindmap.zoomBy(1.18));
$("btn-zoom-out").addEventListener("click", () => mindmap.zoomBy(0.84));
$("btn-zoom-fit").addEventListener("click", () => mindmap.fitToView());
$("btn-reset-layout").addEventListener("click", () => mindmap.resetLayout());
els.inspectorClose.addEventListener("click", closeInspector);
els.masteryBtn.addEventListener("click", () => setActiveTab("skills"));

els.btnPeekExit.addEventListener("click", exitPeekMode);
els.btnPeekPivot.addEventListener("click", () => {
  if (state.peekingNodeId) openPivotModal(state.peekingNodeId);
});

els.branchSelect.addEventListener("change", async () => {
  const branchId = els.branchSelect.value;
  if (!branchId || branchId === state.session?.activeBranchId) return;
  try {
    await apiPost("/api/branch", { branchId });
    exitPeekMode();
  } catch (err) {
    toast(err.message, "err");
  }
});

els.startForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const topic = els.startTopicInput.value.trim();
  if (!topic) return;
  try {
    await apiPost("/api/sessions/start", { topic, targetLevel: state.selectedTargetLevel });
    els.startTopicInput.value = "";
    toast(`Starting diagnostic for "${topic}"`, "ok");
  } catch (err) {
    toast(err.message, "err");
  }
});

els.replyForm.addEventListener("submit", (e) => {
  e.preventDefault();
  submitReply(els.replyInput.value);
});

els.replyInput.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    e.preventDefault();
    submitReply(els.replyInput.value);
  }
});

for (const btn of document.querySelectorAll("[data-quick]")) {
  btn.addEventListener("click", async () => {
    const command = btn.dataset.quick;
    try {
      await apiPost("/api/command", { command });
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

els.btnMarkSplit.addEventListener("click", async () => {
  const session = state.session;
  if (!session) return;
  const active = session.nodes[session.activeNodeId];
  if (!active) return;
  try {
    await apiPost("/api/split", {
      nodeId: active.id,
      isSplitPoint: !active.isSplitPoint,
      reason: active.isSplitPoint ? "" : "Marked by learner",
    });
    toast(active.isSplitPoint ? "Removed split-point" : "Bookmarked split-point ◆", "info");
  } catch (err) {
    toast(err.message, "err");
  }
});

els.pivotForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.pivotTargetNodeId) return;
  try {
    await apiPost("/api/pivot", {
      targetNodeId: state.pivotTargetNodeId,
      branchName: els.pivotBranchName.value.trim() || undefined,
      pivotPrompt: els.pivotPrompt.value.trim() || undefined,
    });
    els.pivotDialog.close();
    exitPeekMode();
    closeInspector();
    setActiveTab("dialog");
    toast("Forked new branch — pivoting!", "ok");
  } catch (err) {
    toast(err.message, "err");
  }
});

els.btnSessions.addEventListener("click", () => {
  renderSavedList(els.sessionsList, true);
  els.sessionsDialog.showModal();
});

els.modalNewForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const topic = els.modalTopicInput.value.trim();
  if (!topic) return;
  try {
    await apiPost("/api/sessions/start", { topic, targetLevel: 4 });
    els.modalTopicInput.value = "";
    els.sessionsDialog.close();
    exitPeekMode();
    setActiveTab("dialog");
  } catch (err) {
    toast(err.message, "err");
  }
});

els.importForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = els.importTextarea.value.trim();
  if (!text) return;
  try {
    await apiPost("/api/sessions/import", { text });
    els.importTextarea.value = "";
    els.sessionsDialog.close();
    exitPeekMode();
    toast("Restored saved state!", "ok");
  } catch (err) {
    toast(err.message, "err");
  }
});

els.btnExport.addEventListener("click", async () => {
  try {
    const data = await apiGet("/api/sessions/export");
    els.exportStatePre.textContent = `${data.text}\n\n${data.ascii}`;
    els.exportDialog.showModal();
  } catch (err) {
    toast(err.message, "err");
  }
});

els.btnCopyState.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(els.exportStatePre.textContent || "");
    toast("Copied save state to clipboard", "ok");
  } catch {
    toast("Could not access clipboard", "warn");
  }
});

els.btnCopyAscii.addEventListener("click", async () => {
  try {
    const data = await apiGet("/api/sessions/export");
    await navigator.clipboard.writeText(data.ascii);
    toast("Copied ASCII skill map!", "ok");
  } catch (err) {
    toast(err.message, "err");
  }
});

els.btnTheme.addEventListener("click", () => {
  const cur = document.documentElement.getAttribute("data-theme") || "dark";
  const next = cur === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // ignore
  }
  state.lastDialogSignature = "";
  renderDialog();
});

// Keyboard shortcuts (ignored when typing in form controls).
document.addEventListener("keydown", (e) => {
  const tag = e.target?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (e.key === "1") setActiveTab("dialog");
  else if (e.key === "2") setActiveTab("mindmap");
  else if (e.key === "3") setActiveTab("skills");
  else if (e.key === "f") mindmap.fitToView();
  else if (e.key === "Escape") {
    if (!els.inspector.hidden) closeInspector();
    else if (state.peekingNodeId) exitPeekMode();
  }
});

// SSE LIVE CONNECTION
function connectEvents() {
  els.connDot.dataset.state = "connecting";
  els.connLabel.textContent = "Connecting...";
  const es = new EventSource(`/events?token=${encodeURIComponent(TOKEN)}`);

  es.onopen = () => {
    els.connDot.dataset.state = "live";
    els.connLabel.textContent = "Live";
  };

  es.onmessage = (msg) => {
    try {
      const ev = JSON.parse(msg.data);
      if (ev.type === "state") {
        state.session = ev.session;
        state.sessions = ev.sessions || [];
        state.agent = ev.agent || { state: "idle" };
        if (state.peekingNodeId && !state.session?.nodes?.[state.peekingNodeId]) {
          state.peekingNodeId = null;
        }
        renderAll();
      } else if (ev.type === "agent_status") {
        state.agent = ev.agent || { state: "idle" };
        renderAgentStatus();
      } else if (ev.type === "celebration") {
        const c = ev.event;
        if (c.kind === "completed") {
          launchConfetti(85);
          toast(`Mastery complete! ${c.reason || ""}`, "ok");
        } else if (c.kind === "mastered") {
          launchConfetti(55);
          toast(`Mastered "${c.conceptTitle}" (${c.toLevel}/5)!`, "ok");
        } else if (c.kind === "level_up") {
          launchConfetti(30);
          toast(`Level up: "${c.conceptTitle}" ${c.fromLevel} -> ${c.toLevel}/5`, "ok");
        } else if (c.kind === "level_down") {
          toast(
            `Spaced review slip on "${c.conceptTitle}" (${c.fromLevel} -> ${c.toLevel}/5) — revisiting`,
            "warn",
          );
        }
      } else if (ev.type === "notice") {
        toast(ev.text, ev.level === "error" ? "err" : ev.level === "warn" ? "warn" : "info");
      }
    } catch {
      // ignore malformed event
    }
  };

  es.onerror = () => {
    els.connDot.dataset.state = "error";
    els.connLabel.textContent = "Reconnecting...";
    es.close();
    setTimeout(connectEvents, 2000);
  };
}

window.__tutorUp = true;
connectEvents();
