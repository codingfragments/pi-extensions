// Pure helpers for the embedded contextual feedback UI (tested in Node, no DOM imports).

export const FEEDBACK_KINDS = [
  { value: "feature", label: "Feature", glyph: "✦", tone: "accent" },
  { value: "bug", label: "Bug", glyph: "!", tone: "err" },
  { value: "polish", label: "Polish", glyph: "◈", tone: "info" },
  { value: "idea", label: "Idea", glyph: "○", tone: "neutral" },
];

export const FEEDBACK_PRIORITIES = [
  { value: "low", label: "Low" },
  { value: "normal", label: "Normal" },
  { value: "high", label: "High" },
];

export const FEEDBACK_STATUSES = [
  { value: "new", label: "New", countKey: "newCount", tone: "warn" },
  { value: "approved", label: "Approved", countKey: "approvedCount", tone: "ok" },
  { value: "in_progress", label: "In Progress", countKey: "inProgressCount", tone: "info" },
  { value: "shipped", label: "Shipped", countKey: "shippedCount", tone: "accent" },
  { value: "dismissed", label: "Dismissed", countKey: "dismissedCount", tone: "neutral" },
  { value: "all", label: "All", countKey: "total", tone: "neutral" },
];

export function kindMeta(kind) {
  return FEEDBACK_KINDS.find((k) => k.value === kind) ?? FEEDBACK_KINDS[0];
}

export function statusMeta(status) {
  return FEEDBACK_STATUSES.find((s) => s.value === status) ?? FEEDBACK_STATUSES[0];
}

export function countForStatus(counts, status) {
  if (!counts) return 0;
  const meta = FEEDBACK_STATUSES.find((s) => s.value === status);
  return meta ? Number(counts[meta.countKey] ?? 0) : 0;
}

export function openBadgeCount(counts) {
  if (!counts) return 0;
  return Number(counts.newCount ?? 0) + Number(counts.approvedCount ?? 0);
}

/** Build a structured context snapshot from the current panel route, state, and viewport. */
export function buildScreenContext({
  route,
  state,
  theme,
  viewport,
  drawerOpen = false,
  directorWorking = false,
} = {}) {
  const statePending = state === null || state === undefined;
  const proj = state?.project ?? null;
  const ctx = {
    route: route?.raw || "#/project",
    screen: route?.valid ? route.screen : "project",
    ...(route?.version !== undefined ? { version: route.version } : {}),
    ...(route?.item ? { item: route.item } : {}),
    ...(route?.query && Object.keys(route.query).length ? { query: route.query } : {}),
    ...(statePending
      ? { statePending: true }
      : {
          project: proj?.slug ?? null,
          appName: proj?.app?.name ?? null,
          phase: proj?.state?.phase ?? null,
        }),
    theme: theme || "macchiato",
    viewport: viewport || "unknown",
    drawerOpen: Boolean(drawerOpen),
    directorWorking: Boolean(directorWorking),
  };
  return ctx;
}

/** Concise read-only context chips for the capture modal and backlog cards. */
export function contextChips(itemOrCtx) {
  const ctx = itemOrCtx?.context ?? itemOrCtx ?? {};
  const chips = [];
  const route = itemOrCtx?.route ?? ctx.route;
  if (route) chips.push({ label: route, tone: "neutral" });
  const project = itemOrCtx?.project ?? ctx.project;
  if (project) chips.push({ label: `project:${project}`, tone: "accent" });
  else if (ctx.statePending) chips.push({ label: "project:loading…", tone: "neutral" });
  if (ctx.phase) chips.push({ label: `phase:${ctx.phase}`, tone: "info" });
  if (ctx.viewport && ctx.viewport !== "unknown") {
    chips.push({ label: ctx.viewport, tone: "neutral" });
  }
  if (ctx.theme) chips.push({ label: ctx.theme, tone: "neutral" });
  if (ctx.directorWorking) chips.push({ label: "director:working", tone: "warn" });
  return chips;
}

/** Sanitize `?from=` back-link for `#/feedback` so it always stays inside the panel and avoids loops. */
export function safeBackHash(raw) {
  if (typeof raw !== "string") return "#/project";
  const s = raw.trim();
  if (!s.startsWith("#/") || s.startsWith("#/feedback")) return "#/project";
  return s;
}

export function backLabelFor(hash) {
  const screen = String(hash ?? "")
    .replace(/^#\//, "")
    .split(/[/?]/)[0];
  const labels = {
    project: "Project",
    storyboard: "Storyboard",
    recording: "Recording",
    voice: "Voice over",
    annotations: "Annotations",
    render: "Render",
    config: "Config",
    projects: "Projects",
  };
  return labels[screen] ?? "Back";
}

/** Format an ISO UTC timestamp compactly (`2026-12-15 07:45Z`). */
export function shortTimestamp(iso) {
  if (typeof iso !== "string" || iso.length < 16) return "";
  return `${iso.slice(0, 16).replace("T", " ")}Z`;
}
