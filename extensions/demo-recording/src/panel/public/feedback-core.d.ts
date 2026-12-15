export interface FeedbackKindOption {
  value: "feature" | "bug" | "polish" | "idea";
  label: string;
  glyph: string;
  tone: string;
}

export interface FeedbackPriorityOption {
  value: "low" | "normal" | "high";
  label: string;
}

export interface FeedbackStatusOption {
  value: "new" | "approved" | "in_progress" | "shipped" | "dismissed" | "all";
  label: string;
  countKey: string;
  tone: string;
}

export const FEEDBACK_KINDS: FeedbackKindOption[];
export const FEEDBACK_PRIORITIES: FeedbackPriorityOption[];
export const FEEDBACK_STATUSES: FeedbackStatusOption[];

export function kindMeta(kind: string): FeedbackKindOption;
export function statusMeta(status: string): FeedbackStatusOption;
export function countForStatus(
  counts: Record<string, number> | null | undefined,
  status: string,
): number;
export function openBadgeCount(counts: Record<string, number> | null | undefined): number;
export function buildScreenContext(opts?: {
  route?: {
    raw?: string;
    valid?: boolean;
    screen?: string;
    version?: number;
    item?: string;
    query?: Record<string, string>;
  } | null;
  state?: {
    project?: { slug?: string; app?: { name?: string }; state?: { phase?: string } } | null;
  } | null;
  theme?: string;
  viewport?: string;
  drawerOpen?: boolean;
  directorWorking?: boolean;
}): Record<string, unknown>;
export function contextChips(
  itemOrCtx: Record<string, unknown> | null | undefined,
): { label: string; tone: string }[];
export function safeBackHash(raw: unknown): string;
export function backLabelFor(hash: string): string;
export function shortTimestamp(iso: unknown): string;
