// The pure part of the discovery panel (item 10, D3): when a session looks stalled, and how an area's measured state reads.
// No browser imports, so tests can load it.

/** No look, action or plan change for this long while a session is open: say so (the Director may only be thinking). */
export const STALL_MS = 60_000;
/** The Director's turn ended while the session is still open: a short grace, then say so. */
export const SETTLED_GRACE_MS = 15_000;

const ACTIVITY = new Set([
  "discovery.opened",
  "discovery.look",
  "discovery.act",
  "discovery.progress",
  "discovery.lanes-announced",
  "discovery.lane-progress",
  "discovery.lanes-finished",
]);

/**
 * null while things move, else { kind: "quiet" | "director-stopped", sinceMs }. A session is open from `discovery.opened` to
 * `discovery.closed`; "quiet" is no discovery activity for STALL_MS; "director-stopped" is the Director's run settled after the
 * last activity and the session is still open (nothing will move it).
 */
export function stallOf(events, now = Date.now()) {
  let open = false;
  let lanesRunning = false;
  let lastAt = null;
  let settledAt = null;
  for (const e of events) {
    const at = Date.parse(e.at);
    if (!Number.isFinite(at)) continue;
    if (e.type === "discovery.opened") {
      open = true;
      lanesRunning = false;
      settledAt = null;
    } else if (e.type === "discovery.closed") {
      open = false;
      lanesRunning = false;
    } else if (e.type === "discovery.lanes-announced") {
      lanesRunning = true;
    } else if (e.type === "discovery.lanes-finished") {
      lanesRunning = false;
    } else if (e.type === "director.started") settledAt = null;
    else if (e.type === "director.settled") settledAt = at;
    if (ACTIVITY.has(e.type)) lastAt = at;
  }
  // Parallel lane model calls can legitimately take up to 90s; suppress ordinary stall warnings while fanout runs.
  if (!open || lanesRunning || lastAt === null) return null;
  if (settledAt !== null && settledAt >= lastAt && now - settledAt >= SETTLED_GRACE_MS)
    return { kind: "director-stopped", sinceMs: now - settledAt };
  if (now - lastAt >= STALL_MS) return { kind: "quiet", sinceMs: now - lastAt };
  return null;
}

const minutes = (ms) => Math.max(1, Math.round(ms / 60_000));
/** "45 s" under two minutes, else "3 min": a stall is read in seconds first. */
const age = (ms) => (ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${minutes(ms)} min`);

/** The words for a stall. */
export function stallWords(s) {
  return s.kind === "director-stopped"
    ? `The Director has stopped, but the discovery session is still open (${age(s.sinceMs)}). Nothing will move it until you ask it to continue.`
    : `No activity for ${age(s.sinceMs)}. The Director may be thinking, or it may have lost the thread.`;
}

/** How an area reads: [tone, icon, word]. Never colour alone. */
export const AREA_WORDS = {
  done: ["ok", "✓", "seen and done"],
  "done-empty": ["warn", "!", "marked done, nothing seen"],
  current: ["info", "◔", "in hand"],
  seen: ["info", "●", "seen"],
  todo: ["neutral", "○", "not yet"],
  dropped: ["neutral", "–", "left out"],
};

/**
 * One segment per declared area, from what the engine MEASURED there (D3): done and seen is full, done with nothing seen is dashed and says so,
 * seen is part filled, the one in hand is outlined, a dropped area is dimmed and says it was left out. The words are in the label and the
 * title (counts), never the colour alone.
 */
export function areaSegment(a, weight) {
  const n = (a.looks ?? 0) + (a.acts ?? 0);
  const counts =
    a.looks === undefined
      ? ""
      : ` · ${a.looks} look${a.looks === 1 ? "" : "s"}, ${a.acts} action${a.acts === 1 ? "" : "s"}`;
  const base = { key: a.name, weight, title: `${a.name}${counts}` };
  switch (a.status) {
    case "done":
      return { ...base, label: a.name, done: 1, state: "done" };
    case "done-empty":
      return {
        ...base,
        label: `${a.name} (marked done, nothing seen)`,
        title: `${a.name}: marked done, but nothing was seen there`,
        done: 0,
        state: "todo",
        restarted: true,
      };
    case "dropped":
      return { ...base, label: `${a.name} (left out)`, done: 0, state: "dropped" };
    case "current":
      return { ...base, label: a.name, done: Math.min(0.9, n / 12), state: "current" };
    case "seen":
      return { ...base, label: a.name, done: Math.min(0.9, Math.max(0.2, n / 12)), state: "seen" };
    default:
      return { ...base, label: a.name, done: 0, state: "todo" };
  }
}

/** The mark of a finding's kind (the Findings list and the evidence popup show the same one). */
export const KIND_ICON = {
  strength: "＋",
  weakness: "−",
  friction: "≈",
  value: "#",
  "use-case": "◆",
  length: "⏱",
  meaning: "◎",
  other: "•",
  error: "▲",
  fallback: "↺",
  retry: "⟳",
  "dead-time": "⌛",
  blocked: "⛔",
  "state-change": "✎",
  bugfix: "⚒",
};

/** Where in the report an evidence id is cited: [{ part, text }] for the found, research and guidance items that name it. */
export function citedBy(report, id) {
  if (!report) return [];
  const out = [];
  report.found.forEach(
    (x, i) => x.evidence.includes(id) && out.push({ part: `found ${i + 1}`, text: x.text }),
  );
  report.research.forEach(
    (x, i) => x.evidence.includes(id) && out.push({ part: `research ${i + 1}`, text: x.text }),
  );
  const words = { useCases: "use case", mustShow: "must show", risks: "risk", avoid: "avoid" };
  for (const [k, w] of Object.entries(words))
    (report.guidance[k] ?? []).forEach(
      (x, i) => x.evidence.includes(id) && out.push({ part: `${w} ${i + 1}`, text: x.title }),
    );
  return out;
}

/** The findings that cite a screen id (`<session>/sNNN` or `<session>/lN-sNNN`) as evidence. */
export const findingsAtScreen = (findings, id) =>
  findings.filter((f) => f.evidence.some((e) => e.type === "screen" && e.id === id));

/** How one parallel lane's state reads: [tone, icon, word]. Never colour alone. */
export const LANE_WORDS = {
  running: ["info", "◔", "exploring"],
  done: ["ok", "✓", "done"],
  budget: ["warn", "!", "budget used"],
  cancelled: ["neutral", "–", "cancelled"],
  failed: ["err", "!", "failed"],
};

/**
 * Reduce live bus events into the latest S6 parallel-lane fanout snapshot for the current session:
 * `{ session, fanoutSeq, model, running, status, laneCount, lanes: [...] }`, or null when no lanes ran.
 */
export function laneSnapshots(events) {
  let state = null;
  for (const e of events ?? []) {
    const d = e?.data ?? {};
    if (
      e.type === "discovery.opened" ||
      e.type === "project.active" ||
      e.type === "discovery.forgotten"
    ) {
      state = null;
      continue;
    }
    if (e.type === "discovery.closed") {
      if (state) state = { ...state, running: false };
      continue;
    }
    if (e.type === "discovery.lanes-announced") {
      const announcedLanes = Array.isArray(d.lanes) ? d.lanes : null;
      const areas = Array.isArray(d.areas) ? d.areas : [];
      const per = d.perLaneBudget ?? {};
      const byName = new Map();
      if (announcedLanes?.length) {
        for (const item of announcedLanes) {
          const index = Number(item.index ?? byName.size + 1);
          const lane = String(item.lane ?? `lane-${index}`);
          byName.set(lane, {
            lane,
            index,
            area: String(item.area ?? lane),
            status: "running",
            screens: 0,
            maxScreens: Number(per.discoveryScreens ?? 0),
            actions: 0,
            maxActions: Number(per.discoveryActions ?? 0),
            findings: 0,
            latestScreen: null,
            latestMedia: null,
            note: "starting…",
          });
        }
      } else {
        // Fallback for older events without explicit allocated indices: use distinct non-lane placeholder keys.
        areas.forEach((area, i) => {
          const key = `pending:${i}`;
          byName.set(key, {
            lane: `lane-${i + 1}`,
            index: i + 1,
            area: String(area),
            status: "running",
            screens: 0,
            maxScreens: Number(per.discoveryScreens ?? 0),
            actions: 0,
            maxActions: Number(per.discoveryActions ?? 0),
            findings: 0,
            latestScreen: null,
            latestMedia: null,
            note: "starting…",
          });
        });
      }
      state = {
        session: d.session ?? null,
        fanoutSeq: Number(d.fanoutSeq ?? 1),
        model: d.model ?? null,
        running: true,
        status: "running",
        laneCount: Number(d.laneCount ?? byName.size),
        at: e.seq ?? 0,
        byName,
      };
      continue;
    }
    if (e.type === "discovery.lane-progress") {
      if (
        !state ||
        (d.session && state.session && d.session !== state.session) ||
        (d.fanoutSeq && state.fanoutSeq && Number(d.fanoutSeq) > state.fanoutSeq)
      ) {
        state = {
          session: d.session ?? null,
          fanoutSeq: Number(d.fanoutSeq ?? 1),
          model: null,
          running: true,
          status: "running",
          laneCount: 0,
          at: e.seq ?? 0,
          byName: new Map(),
        };
      }
      const lane = String(d.lane ?? `lane-${d.index ?? 1}`);
      let prev = state.byName.get(lane);
      // Replace any matching fallback `pending:*` placeholder by area cleanly.
      if (!prev) {
        for (const [k, v] of state.byName) {
          if (k.startsWith("pending:") && v.area === String(d.area ?? "")) {
            prev = v;
            state.byName.delete(k);
            break;
          }
        }
      }
      state.byName.set(lane, {
        lane,
        index: Number(d.index ?? prev?.index ?? state.byName.size + 1),
        area: String(d.area ?? prev?.area ?? lane),
        status: String(d.status ?? prev?.status ?? "running"),
        screens: Number(d.screens ?? prev?.screens ?? 0),
        maxScreens: Number(d.maxScreens ?? prev?.maxScreens ?? 0),
        actions: Number(d.actions ?? prev?.actions ?? 0),
        maxActions: Number(d.maxActions ?? prev?.maxActions ?? 0),
        findings: Number(d.findings ?? prev?.findings ?? 0),
        latestScreen: d.latestScreen ?? prev?.latestScreen ?? null,
        latestMedia: d.latestMedia ?? prev?.latestMedia ?? null,
        note: String(d.note ?? prev?.note ?? ""),
      });
      state.at = e.seq ?? state.at;
      continue;
    }
    if (e.type === "discovery.lanes-finished" && state) {
      state.running = false;
      state.status = String(d.status ?? (d.cancelled ? "cancelled" : "done"));
      state.at = e.seq ?? state.at;
      state.message = typeof d.message === "string" ? d.message : null;
      for (const item of state.byName.values()) {
        if (item.status === "running") {
          item.status = d.cancelled ? "cancelled" : "done";
        }
      }
    }
  }
  if (!state) return null;
  const lanes = [...state.byName.values()].sort((a, b) => a.index - b.index);
  return {
    session: state.session,
    fanoutSeq: state.fanoutSeq,
    model: state.model,
    running: state.running,
    status: state.status,
    laneCount: Math.max(state.laneCount, lanes.length),
    at: state.at,
    message: state.message ?? null,
    lanes,
  };
}
