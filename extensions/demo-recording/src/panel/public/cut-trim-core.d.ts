export interface CutItem {
  startMs: number;
  endMs: number;
  note?: string;
}

export function formatTrimClock(ms: number): string;
export function parseTrimClock(text: string): number | null;
export function clampCut(cut: CutItem, durationMs: number): CutItem;
export function addCutAround(
  cuts: CutItem[],
  atMs: number,
  durationMs: number,
  note?: string,
): CutItem[];
export function updateCutAt(
  cuts: CutItem[],
  index: number,
  patch: Partial<CutItem>,
  durationMs: number,
): CutItem[];
export function removeCutAt(cuts: CutItem[], index: number): CutItem[];
export function totalCutMs(cuts: CutItem[], durationMs: number): number;
