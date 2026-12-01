export function stepKeyDelta(key: string): -1 | 0 | 1;
export function stepState(
  keys: readonly string[],
  current: string | null | undefined,
): {
  index: number;
  total: number;
  hasPrev: boolean;
  hasNext: boolean;
  target(delta: number): string | null;
};
