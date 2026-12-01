// Unified review workspace navigation (item 27, R4-2/3/4, D-R4-27): shared Prev/Next bar,
// tab-wide [ ] / J K shortcuts, detail-body scroll reset, and auto-centering the active row in the left list.
import { html, useEffect, useRef } from "/vendor/preact-htm.module.js";
import { stepKeyDelta, stepState } from "./workspace-nav-core.js";

const EDITABLE = "input, textarea, select, [contenteditable], [contenteditable=true]";

const isIgnoredKey = (e) =>
  e.defaultPrevented ||
  e.ctrlKey ||
  e.metaKey ||
  e.altKey ||
  (e.target instanceof Element && !!e.target.closest(EDITABLE)) ||
  !!document.querySelector(".modal-backdrop");

/**
 * Wire tab-wide [ / ] and J / K navigation for a list + sticky-detail workspace.
 * - Stepping via `go(delta)` (buttons or keys) smoothly scrolls the newly selected row in `listRef` to the center of the viewport.
 * - Clicking a row in the list directly leaves the page scroll untouched.
 * - Whenever `current` changes, the scrollable `bodyRef` resets to the top.
 */
export function useWorkspaceNav({ keys, current, onSelect, listRef, bodyRef }) {
  const st = stepState(keys, current);
  const centerTarget = useRef(null);
  const latest = useRef({ st, onSelect });
  latest.current = { st, onSelect };

  const go = (delta) => {
    const next = latest.current.st.target(delta);
    if (!next) return false;
    centerTarget.current = next;
    latest.current.onSelect(next);
    return true;
  };

  useEffect(() => {
    if (bodyRef?.current) bodyRef.current.scrollTop = 0;
    if (centerTarget.current && centerTarget.current === current && listRef?.current) {
      centerTarget.current = null;
      const escaped =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(current)
          : String(current).replace(/["\\]/g, "\\$&");
      const row = listRef.current.querySelector(`[data-key="${escaped}"]`);
      row?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    }
  }, [current]);

  useEffect(() => {
    const onKey = (e) => {
      if (isIgnoredKey(e)) return;
      const delta = stepKeyDelta(e.key);
      if (!delta) return;
      if (go(delta)) e.preventDefault();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return { ...st, go };
}

/** Compact Prev / Next bar pinned at the top of the sticky work area. */
export function WorkspaceStepBar({ step, noun = "item", label = "", extra = null }) {
  return html`<div class="ds-stepbar" role="region" aria-label=${`${noun} navigation`} data-stepbar>
    <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="step-prev" disabled=${!step.hasPrev}
      aria-label=${`Previous ${noun}`} title=${`Previous ${noun} ([ or K)`} onClick=${() => step.go(-1)}>‹ Prev</button>
    <span class="ds-small ds-muted ds-stepbar-pos" role="status" aria-live="polite" data-workspace-pos>${step.total ? `${step.index + 1} of ${step.total}` : "0 of 0"}${extra ? ` · ${extra}` : ""}</span>
    <button class="ds-btn ds-btn--ghost ds-btn--sm" type="button" data-act="step-next" disabled=${!step.hasNext}
      aria-label=${`Next ${noun}`} title=${`Next ${noun} (] or J)`} onClick=${() => step.go(1)}>Next ›</button>
    <span class="ds-grow"></span>
    ${label ? html`<span class="ds-small ds-muted ds-stepbar-label">${label}</span>` : null}
    <span class="ds-xs ds-muted ds-stepbar-keys" aria-hidden="true"><kbd class="ds-kbd">[</kbd> <kbd class="ds-kbd">]</kbd> · <kbd class="ds-kbd">J</kbd> <kbd class="ds-kbd">K</kbd></span>
  </div>`;
}

/**
 * Shared two-column review workspace (item 27, R4-2/3/4, D-R4-27): scrolling left list + bounded sticky right work area,
 * with tab-wide [ ] / J K stepping, detail-body scroll reset, and auto-centering the active row when stepping.
 */
export function SplitWorkspace({
  keys,
  current,
  onSelect,
  noun = "item",
  listLabel,
  detailLabel,
  narrow,
  list,
  detail,
  actionBar = null,
  showStepBar = true,
  stepLabel = "",
  stepExtra = null,
}) {
  const listRef = useRef(null);
  const bodyRef = useRef(null);
  const step = useWorkspaceNav({ keys, current, onSelect, listRef, bodyRef });
  return html`<div class="ds-root ds-workspace">
    <div class="ds-split">
      ${narrow}
      <section class="ds-split-list" ref=${listRef} aria-label=${listLabel}>${list}</section>
      <section class="ds-split-detail" aria-label=${detailLabel}>
        <div class="ds-detail-pin">
          ${showStepBar ? html`<${WorkspaceStepBar} step=${step} noun=${noun} label=${stepLabel} extra=${stepExtra} />` : null}
          <div class="ds-detail-body" ref=${bodyRef}>${typeof detail === "function" ? detail(step) : detail}</div>
          ${actionBar}
        </div>
      </section>
    </div>
  </div>`;
}
