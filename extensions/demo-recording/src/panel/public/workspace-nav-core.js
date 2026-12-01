// Pure navigation rules for the unified review workspace (item 27, R4-2/3/4, D-R4-27):
// Storyboard, Voice over and Annotations share the same stepping math and keyboard mapping.

/** Keyboard key → step delta (-1 previous, +1 next, 0 ignored). */
export function stepKeyDelta(key) {
  if (key === "[" || key === "k" || key === "K") return -1;
  if (key === "]" || key === "j" || key === "J") return 1;
  return 0;
}

/** Position and neighbour keys within an ordered list of item keys. */
export function stepState(keys, current) {
  const total = keys.length;
  const index = current !== undefined && current !== null ? keys.indexOf(current) : -1;
  return {
    index,
    total,
    hasPrev: index > 0,
    hasNext: index >= 0 && index < total - 1,
    target(delta) {
      if (index < 0 || !delta) return null;
      const next = index + delta;
      return next >= 0 && next < total ? keys[next] : null;
    },
  };
}
