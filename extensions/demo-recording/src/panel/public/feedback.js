// Embedded contextual feedback loop: capture modal (header button / Cmd+Shift+F)
// and backlog triage screen (#/feedback). Modeled after Yarvis; styled with ds/*.

import {
  html,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "/vendor/preact-htm.module.js";
import { Modal, api, copyText, media, post, useApi, useHashRoute } from "./core.js";
import { ask, errorToast, toast } from "./dialog.js";
import {
  FEEDBACK_KINDS,
  FEEDBACK_PRIORITIES,
  FEEDBACK_STATUSES,
  backLabelFor,
  contextChips,
  countForStatus,
  kindMeta,
  openBadgeCount,
  safeBackHash,
  shortTimestamp,
  statusMeta,
} from "./feedback-core.js";
import { formatRoute } from "./route.js";

const EDITABLE_SEL = "input, textarea, select, [contenteditable], [contenteditable=true]";
const PAGE_SIZE = 200;

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("Could not read image file"));
    reader.readAsDataURL(file);
  });
}

/** True when `[data-feedback-modal]` sits inside the currently topmost visible modal backdrop. */
function isTopmostFeedbackModal() {
  const all = document.querySelectorAll(".modal-backdrop");
  if (!all.length) return false;
  return Boolean(all[all.length - 1]?.querySelector("[data-feedback-modal]"));
}

/** Capture one frame from the browser's Screen Capture API (tab/window picker) as a PNG data URL. */
async function captureTabFrame() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error(
      "Tab capture is not available in this browser — use Snapshot route, paste, or upload.",
    );
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { displaySurface: "browser" },
    audio: false,
    preferCurrentTab: true,
  });
  try {
    const video = document.createElement("video");
    video.srcObject = stream;
    video.muted = true;
    await video.play();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const w = video.videoWidth || window.innerWidth;
    const h = video.videoHeight || window.innerHeight;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable");
    ctx.drawImage(video, 0, 0, w, h);
    return canvas.toDataURL("image/png");
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
}

/** Modal for capturing contextual feedback from any panel screen. */
export function FeedbackCaptureModal({ context, counts, onClose }) {
  const [, go] = useHashRoute();
  const titleRef = useRef(null);
  const fileRef = useRef(null);
  const [kind, setKind] = useState("feature");
  const [priority, setPriority] = useState("normal");
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [screenshot, setScreenshot] = useState(null);
  const [capturing, setCapturing] = useState(false);
  const [capturingHidden, setCapturingHidden] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState(null);

  // Synchronous lifecycle & concurrency refs prevent duplicate submits and orphan screenshot leaks.
  const shotRef = useRef(null);
  shotRef.current = screenshot;
  const closedRef = useRef(false);
  const savedRef = useRef(false);
  const savingRef = useRef(false);
  const capturingRef = useRef(false);
  const capturingHiddenRef = useRef(false);
  capturingHiddenRef.current = capturingHidden;
  const captureGenRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const discardShot = useCallback(async (name) => {
    if (!name) return;
    try {
      await post("/api/feedback-shot-discard", { screenshot: name });
    } catch {
      // ignore cleanup failures
    }
  }, []);

  const closeAndCleanup = useCallback(
    async (discardUnsaved = true) => {
      if (savingRef.current || closedRef.current) return;
      closedRef.current = true;
      captureGenRef.current += 1;
      const toDiscard = discardUnsaved && !savedRef.current ? shotRef.current : null;
      if (toDiscard) {
        shotRef.current = null;
        setScreenshot(null);
        await discardShot(toDiscard);
      }
      onCloseRef.current?.();
    },
    [discardShot],
  );

  // Stable Modal onClose handler so ModalBox effects never re-run on keystrokes.
  const handleModalClose = useCallback(() => {
    void closeAndCleanup(true);
  }, [closeAndCleanup]);

  // Safety net: if unmounted externally before saving, mark closed and clean up any unsaved shot.
  useEffect(
    () => () => {
      if (!closedRef.current) {
        closedRef.current = true;
        captureGenRef.current += 1;
        if (!savedRef.current && shotRef.current) {
          void discardShot(shotRef.current);
          shotRef.current = null;
        }
      }
    },
    [discardShot],
  );

  /**
   * Run a screenshot-producing operation with strict serialization and generation ownership.
   * Any result arriving after cancel/unmount or after a superseded generation is discarded immediately.
   */
  const runCapture = useCallback(
    async (fn, { hideModal = false } = {}) => {
      if (capturingRef.current || savingRef.current || closedRef.current) return;
      capturingRef.current = true;
      const gen = ++captureGenRef.current;
      setErr(null);
      setCapturing(true);
      if (hideModal) {
        capturingHiddenRef.current = true;
        setCapturingHidden(true);
        await new Promise((r) => setTimeout(r, 150));
      }
      try {
        const res = await fn();
        const nextShot = res?.screenshot ?? null;
        if (!nextShot) return;
        if (closedRef.current || gen !== captureGenRef.current) {
          void discardShot(nextShot);
          return;
        }
        const prev = shotRef.current;
        shotRef.current = nextShot;
        setScreenshot(nextShot);
        if (prev && prev !== nextShot) void discardShot(prev);
      } catch (e) {
        if (!closedRef.current && gen === captureGenRef.current && e?.name !== "AbortError") {
          setErr(String(e.message ?? e));
        }
      } finally {
        capturingRef.current = false;
        if (!closedRef.current) {
          if (hideModal) {
            capturingHiddenRef.current = false;
            setCapturingHidden(false);
          }
          setCapturing(false);
        }
      }
    },
    [discardShot],
  );

  const uploadFile = useCallback(
    (file) => {
      if (!file) return;
      if (!/^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) {
        setErr("Only PNG, JPEG, or WebP images are supported.");
        return;
      }
      void runCapture(async () => {
        const dataUrl = await fileToDataUrl(file);
        if (closedRef.current) return null;
        return post("/api/feedback-shot", { dataUrl });
      });
    },
    [runCapture],
  );

  const handleCaptureTab = () =>
    void runCapture(
      async () => {
        const dataUrl = await captureTabFrame();
        if (closedRef.current) return null;
        return post("/api/feedback-shot", { dataUrl });
      },
      { hideModal: true },
    );

  const handleSnapshotRoute = () =>
    void runCapture(() =>
      post("/api/feedback-shot", {
        mode: "playwright",
        route: context?.route ?? location.hash ?? "#/project",
        width: window.innerWidth,
        height: window.innerHeight,
        theme: document.documentElement.dataset.theme || "macchiato",
      }),
    );

  const handleRemoveShot = async () => {
    if (capturingRef.current || savingRef.current) return;
    const prev = shotRef.current;
    shotRef.current = null;
    setScreenshot(null);
    await discardShot(prev);
  };

  const handleSubmit = async () => {
    if (savingRef.current || capturingRef.current || closedRef.current) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setErr("Please enter a short summary first.");
      titleRef.current?.focus();
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setErr(null);
    try {
      const cleanCtx = { ...(context ?? {}) };
      const statePending = Boolean(cleanCtx.statePending);
      Reflect.deleteProperty(cleanCtx, "statePending");
      const payload = {
        kind,
        priority,
        title: trimmed,
        notes: notes.trim(),
        route: context?.route ?? "#/project",
        context: cleanCtx,
        screenshot: shotRef.current,
        ...(statePending
          ? {}
          : {
              project: context?.project ?? null,
              appName: context?.appName ?? null,
            }),
      };
      await post("/api/feedback-create", payload);
      savedRef.current = true;
      closedRef.current = true;
      toast("Feedback saved to backlog.", { kind: "info" });
      onCloseRef.current?.();
    } catch (e) {
      if (!closedRef.current) setErr(String(e.message ?? e));
    } finally {
      savingRef.current = false;
      if (!closedRef.current) setSaving(false);
    }
  };

  const submitRef = useRef(handleSubmit);
  submitRef.current = handleSubmit;
  const uploadFileRef = useRef(uploadFile);
  uploadFileRef.current = uploadFile;

  useLayoutEffect(() => {
    if (!capturingHidden) titleRef.current?.focus();
  }, [capturingHidden]);

  // Scoped Cmd/Ctrl+Enter submit and Cmd/Ctrl+V clipboard image paste (only when this modal is visible & topmost).
  useEffect(() => {
    const onKey = (e) => {
      if (capturingHiddenRef.current || closedRef.current || !isTopmostFeedbackModal()) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void submitRef.current();
      }
    };
    const onPaste = (e) => {
      if (capturingHiddenRef.current || closedRef.current || !isTopmostFeedbackModal()) return;
      const items = [...(e.clipboardData?.items ?? [])];
      const img = items.find((it) => it.kind === "file" && it.type.startsWith("image/"));
      if (!img) return;
      // Preserve normal text paste when focused inside an editable field and clipboard also has text.
      const inEditable = e.target instanceof Element && Boolean(e.target.closest(EDITABLE_SEL));
      if (inEditable && e.clipboardData?.getData("text/plain")) return;
      const file = img.getAsFile();
      if (file) {
        e.preventDefault();
        uploadFileRef.current(file);
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("paste", onPaste);
    };
  }, []);

  if (capturingHidden) return null;

  const chips = contextChips(context);
  const openCount = openBadgeCount(counts);
  const openBacklog = async () => {
    if (savingRef.current) return;
    const from =
      context?.route && !String(context.route).startsWith("#/feedback") ? context.route : "";
    await closeAndCleanup(true);
    go(formatRoute({ screen: "feedback", query: from ? { from } : {} }));
  };

  const headerActions = html`<button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" data-act="open-feedback-backlog" disabled=${saving} onClick=${openBacklog}>
    Backlog${openCount > 0 ? html` <span class="ds-badge" data-tone="accent">${openCount}</span>` : null}
  </button>`;

  const footer = html`<div class="ds-fb-foot">
    <span class="ds-xs ds-muted">Cmd/Ctrl+Enter save · Cmd/Ctrl+V paste shot · Esc cancel</span>
    <span class="ds-grow"></span>
    <button type="button" class="ds-btn ds-btn--ghost" disabled=${saving} onClick=${handleModalClose}>Cancel</button>
    <button type="button" class="ds-btn ds-btn--primary" data-act="feedback-save" disabled=${saving || capturing} onClick=${() => void handleSubmit()}>
      ${saving ? "Saving…" : "Save feedback"}
    </button>
  </div>`;

  return html`<${Modal} title="Capture contextual feedback" size="medium" actions=${headerActions} footer=${footer} onClose=${handleModalClose}>
    <div class="ds-fb-form" data-feedback-modal>
      <div class="ds-fb-ctx">
        <div class="ds-xs ds-muted ds-fb-ctx-label">Captured screen context</div>
        <div class="ds-fb-chips">
          ${chips.map((c, i) => html`<span key=${`${c.label}-${i}`} class="ds-badge ds-mono" data-tone=${c.tone}>${c.label}</span>`)}
        </div>
      </div>

      <div class="ds-fb-row">
        <div class="ds-fb-pills" role="group" aria-label="Feedback kind">
          ${FEEDBACK_KINDS.map(
            (opt) => html`<button
              key=${opt.value}
              type="button"
              class=${`ds-btn ds-btn--sm ${kind === opt.value ? "ds-btn--primary" : "ds-btn--ghost"}`}
              aria-pressed=${kind === opt.value ? "true" : "false"}
              data-fb-kind=${opt.value}
              onClick=${() => setKind(opt.value)}
            ><span aria-hidden="true">${opt.glyph}</span> ${opt.label}</button>`,
          )}
        </div>
        <div class="ds-fb-pills" role="group" aria-label="Priority">
          ${FEEDBACK_PRIORITIES.map(
            (p) => html`<button
              key=${p.value}
              type="button"
              class=${`ds-btn ds-btn--sm ${priority === p.value ? (p.value === "high" ? "ds-btn--danger" : "ds-btn--primary") : "ds-btn--ghost"}`}
              aria-pressed=${priority === p.value ? "true" : "false"}
              data-fb-priority=${p.value}
              onClick=${() => setPriority(p.value)}
            >${p.label}</button>`,
          )}
        </div>
      </div>

      <label class="ds-field">
        <span class="ds-label">Summary</span>
        <input
          ref=${titleRef}
          type="text"
          class="ds-input"
          data-fb-title
          placeholder="What would make this screen better? (short title)"
          value=${title}
          onInput=${(e) => setTitle(e.target.value)}
        />
      </label>

      <label class="ds-field">
        <span class="ds-label">Details (optional)</span>
        <textarea
          class="ds-textarea ds-textarea--compact"
          data-fb-notes
          placeholder="Friction observed, desired behavior, or reproduction notes…"
          value=${notes}
          onInput=${(e) => setNotes(e.target.value)}
        ></textarea>
      </label>

      <div
        class=${`ds-fb-shotbox${dragging ? " ds-fb-shotbox--drag" : ""}`}
        onDragOver=${(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave=${() => setDragging(false)}
        onDrop=${(e) => {
          e.preventDefault();
          setDragging(false);
          const file = e.dataTransfer?.files?.[0];
          if (file) uploadFile(file);
        }}
      >
        <div class="ds-fb-row">
          <div class="ds-fb-pills">
            <button type="button" class="ds-btn ds-btn--sm ds-btn--ghost" data-act="fb-capture-tab" disabled=${capturing || saving} onClick=${handleCaptureTab}>
              ${capturing ? "Capturing…" : screenshot ? "Retake screen" : "Capture screen"}
            </button>
            <button type="button" class="ds-btn ds-btn--sm ds-btn--ghost" data-act="fb-snapshot-route" disabled=${capturing || saving} title="Render the current route on the server with Playwright (no browser prompt)" onClick=${handleSnapshotRoute}>
              Snapshot route
            </button>
            <button type="button" class="ds-btn ds-btn--sm ds-btn--ghost" data-act="fb-upload-file" disabled=${capturing || saving} onClick=${() => fileRef.current?.click()}>
              Upload image
            </button>
            <input
              ref=${fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              hidden
              data-fb-file
              onChange=${(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) uploadFile(f);
              }}
            />
          </div>
          ${
            screenshot
              ? html`<button type="button" class="ds-btn ds-btn--sm ds-btn--ghost" data-act="fb-remove-shot" disabled=${capturing || saving} onClick=${() => void handleRemoveShot()}>Remove</button>`
              : html`<span class="ds-xs ds-muted">or paste with Cmd/Ctrl+V / drop image</span>`
          }
        </div>
        ${
          screenshot
            ? html`<div class="ds-fb-preview">
                <img src=${media("feedback", screenshot)} alt="Attached feedback screenshot preview" />
              </div>`
            : null
        }
      </div>

      ${err ? html`<div class="ds-notice" data-tone="err" role="alert"><span class="ds-status" data-tone="err" aria-hidden="true">!</span><div>${err}</div></div>` : null}
    </div>
  </${Modal}>`;
}

/** Backlog & triage view (#/feedback). */
export function FeedbackBacklog({ events, onOpenCapture }) {
  const [route] = useHashRoute();
  const [statusFilter, setStatusFilter] = useState("new");
  const [kindFilter, setKindFilter] = useState("all");
  const [projectFilter, setProjectFilter] = useState("all");
  const [pageLimit, setPageLimit] = useState(PAGE_SIZE);
  const [expandedId, setExpandedId] = useState(null);
  const [editingNoteId, setEditingNoteId] = useState(null);
  const [draftNote, setDraftNote] = useState("");
  const [lightbox, setLightbox] = useState(null);

  const qs = new URLSearchParams();
  if (statusFilter !== "all") qs.set("status", statusFilter);
  if (kindFilter !== "all") qs.set("kind", kindFilter);
  if (projectFilter !== "all") qs.set("project", projectFilter);
  qs.set("limit", String(pageLimit));
  const path = `/api/feedback?${qs.toString()}`;
  const { data, error, reload } = useApi(path, events, /^feedback\./);

  // Always invoke the latest reload for whichever filter is currently active.
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  const closeLightbox = useCallback(() => setLightbox(null), []);

  const items = data?.items ?? [];
  const totalMatching = data?.totalMatching ?? items.length;
  const hasMore = Boolean(data?.hasMore);
  const counts = data?.counts ?? {
    total: 0,
    newCount: 0,
    approvedCount: 0,
    inProgressCount: 0,
    shippedCount: 0,
    dismissedCount: 0,
  };
  const projects = data?.projects ?? [];
  const activeProject = data?.activeProject ?? null;

  const backHash = safeBackHash(route?.query?.from);
  const backLabel = backLabelFor(backHash);

  const changeStatusFilter = (next) => {
    setStatusFilter(next);
    setPageLimit(PAGE_SIZE);
  };
  const changeKindFilter = (next) => {
    setKindFilter(next);
    setPageLimit(PAGE_SIZE);
  };
  const changeProjectFilter = (next) => {
    setProjectFilter(next);
    setPageLimit(PAGE_SIZE);
  };

  const setStatus = async (item, status) => {
    try {
      await post("/api/feedback-update", { id: item.id, status });
      reloadRef.current();
    } catch (e) {
      errorToast(e, `update #${item.id}`);
    }
  };

  const saveResolution = async (item) => {
    try {
      await post("/api/feedback-update", { id: item.id, resolutionNote: draftNote });
      setEditingNoteId(null);
      reloadRef.current();
    } catch (e) {
      errorToast(e, `save note #${item.id}`);
    }
  };

  const removeItem = async (item) => {
    const ok = await ask({
      title: `Delete feedback #${item.id}?`,
      text: `Permanently delete “${item.title}”${item.screenshot ? " and its attached screenshot" : ""}?`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    try {
      await post("/api/feedback-delete", { id: item.id });
      toast(`Deleted feedback #${item.id}.`, { kind: "info" });
      reloadRef.current();
    } catch (e) {
      errorToast(e, `delete #${item.id}`);
    }
  };

  const copyMarkdown = async (scope) => {
    try {
      const q = new URLSearchParams();
      if (scope && scope !== "all") q.set("status", scope);
      if (projectFilter !== "all") q.set("project", projectFilter);
      const res = await api(`/api/feedback-export${q.toString() ? `?${q.toString()}` : ""}`);
      const copied = await copyText(res.markdown);
      toast(
        copied
          ? `Copied ${res.count} ${scope} feedback ${res.count === 1 ? "item" : "items"} as Markdown.`
          : "Could not access clipboard — check browser permissions.",
        { kind: copied ? "info" : "error" },
      );
    } catch (e) {
      errorToast(e, "export feedback");
    }
  };

  return html`<section class="ds-fb-page" data-screen="feedback">
    <header class="ds-fb-head">
      <div class="ds-fb-head-left">
        <a class="ds-btn ds-btn--ghost ds-btn--sm" href=${backHash}>← ${backLabel}</a>
        <div>
          <h1 class="ds-h1">Feedback backlog <span class="ds-mono ds-muted ds-small">(${counts.total})</span></h1>
          <p class="ds-small ds-muted">
            Capture ideas in context, triage &amp; approve winners, then pull via <code class="ds-mono">/demo feedback export</code> or <code class="ds-mono">demo_rec_feedback</code>.
          </p>
        </div>
      </div>
      <div class="ds-fb-head-actions">
        <button
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm"
          data-act="fb-copy-approved"
          disabled=${counts.approvedCount === 0}
          onClick=${() => void copyMarkdown("approved")}
        >Copy approved for agent (${counts.approvedCount})</button>
        <button
          type="button"
          class="ds-btn ds-btn--primary ds-btn--sm"
          data-act="fb-open-capture"
          onClick=${() => onOpenCapture?.()}
        >+ Capture feedback</button>
      </div>
    </header>

    <div class="ds-fb-filters">
      <div class="ds-fb-pills" role="group" aria-label="Filter by status">
        ${FEEDBACK_STATUSES.map((st) => {
          const n = countForStatus(counts, st.value);
          const active = statusFilter === st.value;
          return html`<button
            key=${st.value}
            type="button"
            aria-pressed=${active ? "true" : "false"}
            class=${`ds-btn ds-btn--sm ${active ? "ds-btn--primary" : "ds-btn--ghost"}`}
            data-fb-status-tab=${st.value}
            onClick=${() => changeStatusFilter(st.value)}
          >${st.label} <span class="ds-mono ds-xs">${n}</span></button>`;
        })}
      </div>

      <div class="ds-fb-filter-right">
        <div class="ds-fb-pills" role="group" aria-label="Filter by kind">
          ${["all", ...FEEDBACK_KINDS.map((k) => k.value)].map(
            (k) => html`<button
              key=${k}
              type="button"
              class=${`ds-btn ds-btn--sm ${kindFilter === k ? "ds-btn--primary" : "ds-btn--ghost"}`}
              aria-pressed=${kindFilter === k ? "true" : "false"}
              data-fb-kind-filter=${k}
              onClick=${() => changeKindFilter(k)}
            >${k === "all" ? "All kinds" : kindMeta(k).label}</button>`,
          )}
        </div>

        <label class="ds-fb-proj-filter">
          <span class="ds-sr-only">Filter by project</span>
          <select
            class="ds-select"
            aria-label="Filter by project"
            data-fb-project-filter
            value=${projectFilter}
            onChange=${(e) => changeProjectFilter(e.target.value)}
          >
            <option value="all">All projects</option>
            ${projects.map(
              (slug) =>
                html`<option key=${slug} value=${slug}>${slug}${slug === activeProject ? " (active)" : ""}</option>`,
            )}
          </select>
        </label>
      </div>
    </div>

    ${error ? html`<div class="ds-notice" data-tone="err" role="alert"><span class="ds-status" data-tone="err" aria-hidden="true">!</span><div>${error}</div></div>` : null}

    <div class="ds-fb-list">
      ${
        !data
          ? html`<p class="ds-muted ds-small">Loading feedback backlog…</p>`
          : items.length === 0
            ? html`<div class="ds-card ds-fb-empty">
                <p class="ds-small ds-muted">No feedback items in “${statusMeta(statusFilter).label}”.</p>
                <p class="ds-xs ds-muted">Press <kbd class="ds-kbd">Cmd/Ctrl+Shift+F</kbd> on any screen to capture feedback with automatic context.</p>
              </div>`
            : items.map((item) => {
                const km = kindMeta(item.kind);
                const sm = statusMeta(item.status);
                const chips = contextChips(item);
                const isExpanded = expandedId === item.id;
                const isEditingNote = editingNoteId === item.id;
                return html`<article key=${item.id} class="ds-card ds-fb-card" data-fb-item=${item.id} data-fb-status=${item.status}>
                  <div class="ds-fb-card-head">
                    <div class="ds-fb-card-title">
                      <span class="ds-mono ds-xs ds-muted">#${item.id}</span>
                      <span class="ds-badge" data-tone=${km.tone}>${km.label}</span>
                      <span class="ds-badge" data-tone=${sm.tone}>${sm.label}</span>
                      ${item.priority === "high" ? html`<span class="ds-badge" data-tone="warn">high</span>` : null}
                      ${item.priority === "low" ? html`<span class="ds-badge" data-tone="neutral">low</span>` : null}
                      <strong class="ds-fb-title-text">${item.title}</strong>
                    </div>
                    <div class="ds-fb-card-actions">
                      ${
                        item.status !== "approved"
                          ? html`<button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" data-act="fb-approve" onClick=${() => void setStatus(item, "approved")}>Approve</button>`
                          : null
                      }
                      ${
                        item.status === "approved"
                          ? html`<button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" data-act="fb-start" onClick=${() => void setStatus(item, "in_progress")}>Start</button>`
                          : null
                      }
                      ${
                        item.status !== "shipped"
                          ? html`<button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" data-act="fb-shipped" onClick=${() => void setStatus(item, "shipped")}>Shipped</button>`
                          : null
                      }
                      ${
                        item.status !== "dismissed"
                          ? html`<button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" data-act="fb-dismiss" onClick=${() => void setStatus(item, "dismissed")}>Dismiss</button>`
                          : null
                      }
                      <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" data-act="fb-delete" aria-label=${`Delete feedback #${item.id}`} onClick=${() => void removeItem(item)}>Delete</button>
                    </div>
                  </div>

                  ${item.notes ? html`<p class="ds-small ds-fb-notes">${item.notes}</p>` : null}

                  <div class="ds-fb-card-meta">
                    <div class="ds-fb-chips">
                      ${chips.map((c, i) => html`<span key=${`${c.label}-${i}`} class="ds-badge ds-mono" data-tone=${c.tone}>${c.label}</span>`)}
                      <span class="ds-xs ds-muted ds-mono">${shortTimestamp(item.createdAt)}</span>
                    </div>
                    <div class="ds-fb-pills">
                      ${
                        item.screenshot
                          ? html`<button
                              type="button"
                              class="ds-btn ds-btn--ghost ds-btn--sm"
                              data-act="fb-view-shot"
                              onClick=${() => setLightbox({ url: media("feedback", item.screenshot), title: `#${item.id} — ${item.title}` })}
                            >Screenshot</button>`
                          : null
                      }
                      <button
                        type="button"
                        class="ds-btn ds-btn--ghost ds-btn--sm"
                        data-act="fb-toggle-details"
                        onClick=${() => setExpandedId(isExpanded ? null : item.id)}
                      >${isExpanded ? "Hide context" : "Details"}</button>
                    </div>
                  </div>

                  ${
                    isEditingNote
                      ? html`<div class="ds-fb-res-edit">
                          <input
                            type="text"
                            class="ds-input"
                            data-fb-res-input
                            placeholder="Decision, sprint target, or PR link…"
                            value=${draftNote}
                            onInput=${(e) => setDraftNote(e.target.value)}
                            onKeyDown=${(e) => {
                              if (e.key === "Enter") void saveResolution(item);
                              if (e.key === "Escape") setEditingNoteId(null);
                            }}
                          />
                          <button type="button" class="ds-btn ds-btn--primary ds-btn--sm" data-act="fb-res-save" onClick=${() => void saveResolution(item)}>Save</button>
                          <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" onClick=${() => setEditingNoteId(null)}>Cancel</button>
                        </div>`
                      : item.resolutionNote
                        ? html`<div class="ds-fb-res-row ds-small">
                            <span><strong>Resolution:</strong> ${item.resolutionNote}</span>
                            <button
                              type="button"
                              class="ds-btn ds-btn--ghost ds-btn--sm"
                              data-act="fb-res-edit"
                              onClick=${() => {
                                setEditingNoteId(item.id);
                                setDraftNote(item.resolutionNote);
                              }}
                            >Edit note</button>
                          </div>`
                        : isExpanded
                          ? html`<div class="ds-fb-res-row">
                              <button
                                type="button"
                                class="ds-btn ds-btn--ghost ds-btn--sm"
                                data-act="fb-res-add"
                                onClick=${() => {
                                  setEditingNoteId(item.id);
                                  setDraftNote("");
                                }}
                              >+ Add triage / PR note</button>
                            </div>`
                          : null
                  }

                  ${
                    isExpanded
                      ? html`<pre class="ds-fb-json ds-mono ds-xs">${JSON.stringify(item.context ?? {}, null, 2)}</pre>`
                      : null
                  }
                </article>`;
              })
      }
      ${
        hasMore
          ? html`<div class="ds-fb-row">
              <span class="ds-xs ds-muted">Showing ${items.length} of ${totalMatching} matching items</span>
              <button
                type="button"
                class="ds-btn ds-btn--ghost ds-btn--sm"
                data-act="fb-load-more"
                onClick=${() => setPageLimit((n) => n + PAGE_SIZE)}
              >Show more</button>
            </div>`
          : null
      }
    </div>

    ${
      lightbox
        ? html`<${Modal} title=${lightbox.title} size="large" onClose=${closeLightbox}>
            <div class="ds-fb-lightbox">
              <img src=${lightbox.url} alt=${lightbox.title} />
            </div>
          </${Modal}>`
        : null
    }
  </section>`;
}
