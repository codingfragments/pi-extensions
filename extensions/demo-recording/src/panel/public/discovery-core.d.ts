export const STALL_MS: number;
export const SETTLED_GRACE_MS: number;
export function stallOf(
  events: { type: string; at: string }[],
  now?: number,
): { kind: "quiet" | "director-stopped"; sinceMs: number } | null;
export function stallWords(s: { kind: "quiet" | "director-stopped"; sinceMs: number }): string;
export const AREA_WORDS: Record<string, [string, string, string]>;
export function areaSegment(
  a: { name: string; status: string; looks?: number; acts?: number },
  weight: number,
): {
  key: string;
  weight: number;
  title: string;
  label: string;
  done: number;
  state: string;
  restarted?: boolean;
};
export const KIND_ICON: Record<string, string>;
export function citedBy(
  report:
    | {
        found: { text: string; evidence: string[] }[];
        research: { text: string; evidence: string[] }[];
        guidance: Record<string, { title: string; evidence: string[] }[]>;
      }
    | null
    | undefined,
  id: string,
): { part: string; text: string }[];
export function findingsAtScreen<T extends { evidence: { type: string; id?: string }[] }>(
  findings: T[],
  id: string,
): T[];
export const LANE_WORDS: Record<string, [string, string, string]>;
export interface LaneSnapshot {
  lane: string;
  index: number;
  area: string;
  status: string;
  screens: number;
  maxScreens: number;
  actions: number;
  maxActions: number;
  findings: number;
  latestScreen: string | null;
  latestMedia: string | null;
  note: string;
}
export function laneSnapshots(
  events: { type: string; at?: string; seq?: number; data?: Record<string, unknown> }[],
): {
  session: string | null;
  fanoutSeq: number;
  model: string | null;
  running: boolean;
  status: string;
  laneCount: number;
  at: number;
  message: string | null;
  lanes: LaneSnapshot[];
} | null;
