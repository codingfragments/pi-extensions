// Pure helpers for reviewing & editing [CUT] trim ranges on manual takes (Item 36b).
// Zero browser imports so unit tests can import directly.

/** Format milliseconds as `m:ss.d` (e.g. `1:04.2`). */
export function formatTrimClock(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const totalTenths = Math.round(safe / 100);
  const tenths = totalTenths % 10;
  const totalSec = Math.floor(totalTenths / 10);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}.${tenths}`;
}

/**
 * Parse a user-typed clock (`m:ss`, `m:ss.d`, or plain seconds like `12.5`) into ms.
 * Returns `null` when invalid.
 */
export function parseTrimClock(text) {
  if (typeof text !== "string") return null;
  const s = text.trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? Math.round(n * 1000) : null;
  }
  const m = /^(\d+):(\d{1,2})(?:\.(\d{1,3}))?$/.exec(s);
  if (!m) return null;
  const mins = Number(m[1]);
  const secs = Number(m[2]);
  if (secs >= 60) return null;
  const frac = m[3] ? Number(m[3].padEnd(3, "0")) : 0;
  return (mins * 60 + secs) * 1000 + frac;
}

/** Clamp a single cut range into `[0, durationMs]`. */
export function clampCut(cut, durationMs) {
  const max = Math.max(0, Math.round(Number(durationMs) || 0));
  const startMs = Math.max(0, Math.min(max, Math.round(Number(cut.startMs) || 0)));
  const endMs = Math.max(startMs, Math.min(max, Math.round(Number(cut.endMs) || startMs)));
  return {
    startMs,
    endMs,
    ...(cut.note ? { note: String(cut.note) } : {}),
  };
}

/** Add a new cut range centered around `atMs` (default 2 s before, 0.5 s after). */
export function addCutAround(cuts, atMs, durationMs, note = "") {
  const max = Math.max(0, Math.round(Number(durationMs) || 0));
  const startMs = Math.max(0, Math.round(atMs - 2000));
  const endMs = Math.min(max, Math.max(startMs + 500, Math.round(atMs + 500)));
  return [...cuts, clampCut({ startMs, endMs, note }, max)].sort((a, b) => a.startMs - b.startMs);
}

/** Update one cut range by index and return a new array. */
export function updateCutAt(cuts, index, patch, durationMs) {
  return cuts.map((c, i) => (i === index ? clampCut({ ...c, ...patch }, durationMs) : c));
}

/** Remove one cut range by index. */
export function removeCutAt(cuts, index) {
  return cuts.filter((_, i) => i !== index);
}

const MERGE_GAP_MS = 10;

/** Total excised ms (merging overlaps and gaps <= 10 ms to match server `normalizeCutRanges`). */
export function totalCutMs(cuts, durationMs) {
  const max = Math.max(0, Math.round(Number(durationMs) || 0));
  const sorted = cuts
    .map((c) => clampCut(c, max))
    .filter((c) => c.endMs > c.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  if (!sorted.length) return 0;
  let total = 0;
  let curStart = sorted[0].startMs;
  let curEnd = sorted[0].endMs;
  for (let i = 1; i < sorted.length; i++) {
    const nxt = sorted[i];
    if (nxt.startMs <= curEnd + MERGE_GAP_MS) {
      curEnd = Math.max(curEnd, nxt.endMs);
    } else {
      total += curEnd - curStart;
      curStart = nxt.startMs;
      curEnd = nxt.endMs;
    }
  }
  return total + (curEnd - curStart);
}
