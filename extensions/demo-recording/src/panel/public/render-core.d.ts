export interface QuickRenderPlan {
  kind: "final" | "draft";
  label: string;
  summary: string;
  disabled: boolean;
  blockedFinalWhy: string | null;
  body: Record<string, unknown>;
}
export function quickRenderPlan(data: Record<string, unknown>): QuickRenderPlan;
export function runOptionLabel(r: {
  kind: string;
  version: number;
  status: string;
  accepted?: boolean;
  deleted?: string | null;
  pruned?: boolean;
  basedOn?: { annotations?: number };
  qa?: { status: string; blocking: number; confirmed: number; high?: number } | null;
}): string;
