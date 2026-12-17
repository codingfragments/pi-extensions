/**
 * Model guards (S5): catch silent capability gaps.
 *
 * - pi replaces every image with "(tool image omitted: model does not support
 *   images)" when the session model has no image input. Discovery and take
 *   analysis are vision-first (D4), so they warn loudly instead of running blind.
 * - The improvise chain is called directly through pi's registry; models that
 *   aren't available there silently fall back to `fallback:` texts.
 */

import { parseModelSpec } from "./recorder/improvise.ts";

export interface ModelInfo {
  provider: string;
  id: string;
  input?: string[];
  contextWindow?: number;
}

/** Warning text when the director model can't see images (undefined = fine). */
export function visionWarning(model: ModelInfo | undefined): string | undefined {
  if (!model) return undefined;
  if (model.input?.includes("image")) return undefined;
  return `⚠ The current model (${model.provider}/${model.id}) has no image input: pi drops every screenshot and keyframe, so this runs on page text only (blind to charts, layout, visual polish). Switch to a vision model for discovery and voice-over (e.g. a Claude Sonnet/Opus or GPT-5.6 model) — check \`pi --list-models\` (images column).`;
}

/** Warning when the context window is small for vision-heavy discovery. */
export function contextWarning(model: ModelInfo | undefined): string | undefined {
  if (!model?.contextWindow || model.contextWindow >= 190_000) return undefined;
  return `⚠ ${model.provider}/${model.id} has a ${Math.round(model.contextWindow / 1000)}k context; long discoveries (screenshots + page text) will be compacted. ≥ 200k recommended.`;
}

export interface RegistryLike {
  find(provider: string, id: string): unknown;
  hasConfiguredAuth?(model: never): boolean;
}

export interface ImproviseModelStatus {
  spec: string;
  ok: boolean;
  reason: string;
}

/** Which improvise models are usable through pi (found + authenticated). */
export function improviseModelStatus(
  specs: string[],
  registry: RegistryLike,
): ImproviseModelStatus[] {
  return specs.map((spec) => {
    let provider: string;
    let id: string;
    try {
      ({ provider, id } = parseModelSpec(spec));
    } catch (err) {
      return { spec, ok: false, reason: (err as Error).message };
    }
    try {
      const model = registry.find(provider, id) as ({ input?: string[] } & object) | undefined;
      if (!model) return { spec, ok: false, reason: "not in pi's model list" };
      if (registry.hasConfiguredAuth && !registry.hasConfiguredAuth(model as never)) {
        return {
          spec,
          ok: false,
          reason: `no credentials for provider "${provider}" in pi (run /login or set its API key)`,
        };
      }
      return { spec, ok: true, reason: "available" };
    } catch (err) {
      return { spec, ok: false, reason: (err as Error).message };
    }
  });
}

export interface RoleModelStatus extends ImproviseModelStatus {
  /** Context window in tokens, when pi knows it. */
  contextWindow?: number;
}

/** Model chain of a separate role run: found + authenticated, with its context window (S5 part 12). */
export function roleModelStatus(specs: string[], registry: RegistryLike): RoleModelStatus[] {
  const base = improviseModelStatus(specs, registry);
  return base.map((b) => {
    let cw: number | undefined;
    try {
      const { provider, id } = parseModelSpec(b.spec);
      cw = (registry.find(provider, id) as { contextWindow?: number } | undefined)?.contextWindow;
    } catch {
      // a malformed spec is already reported
    }
    return cw ? { ...b, contextWindow: cw } : b;
  });
}

/** A separate designer run sends the whole input pack in one message: ≥ 64k context. */
export const MIN_ROLE_CONTEXT = 64_000;

export interface VisionRoleModelStatus extends RoleModelStatus {
  hasVision: boolean;
}

/** Model chain for vision-required roles (e.g. S6 parallel discovery lanes): found + authenticated + image input. */
export function visionRoleModelStatus(
  specs: string[],
  registry: RegistryLike,
): VisionRoleModelStatus[] {
  return roleModelStatus(specs, registry).map((b) => {
    if (!b.ok) return { ...b, hasVision: false };
    try {
      const { provider, id } = parseModelSpec(b.spec);
      const m = registry.find(provider, id) as { input?: string[] } | undefined;
      const hasVision = Boolean(m?.input?.includes("image"));
      if (!hasVision) {
        return {
          ...b,
          ok: false,
          hasVision: false,
          reason: "no image input (parallel discovery lanes require a vision model)",
        };
      }
      return { ...b, hasVision: true };
    } catch {
      return { ...b, hasVision: false };
    }
  });
}

/** Candidate vision model specs for S6 parallel discovery lanes: roles.researcher.model → active session model fallback. */
export function resolveLaneModelSpecs(
  researcherModels: string[] | undefined,
  sessionModel: ModelInfo | undefined,
): string[] {
  const out: string[] = [];
  for (const s of researcherModels ?? []) {
    if (s && !out.includes(s)) out.push(s);
  }
  if (sessionModel) {
    const sm = `${sessionModel.provider}/${sessionModel.id}`;
    if (!out.includes(sm)) out.push(sm);
  }
  return out;
}
