/**
 * Storyboard types (IMPLEMENTATION_PLAN §3.2).
 *
 * S2 adds the authoring fields the director writes during discovery
 * (narration_outline, takeaway, screen thumbnail) and the step kinds/flags the
 * later slices execute: `scroll` (S2), `improvise` (validated now, recorded
 * from S3), `zoom`/`callout` flags (rendered in S5).
 */

export type Target =
  | { role: string; name?: string; exact?: boolean }
  | { text: string; exact?: boolean }
  | { label: string }
  | { css: string };

export type WaitFor = Target | { ms: number };

interface StepBase {
  /** Anchor name for the VO (`[@mark]`) — logged on the step's key event. */
  mark?: string;
  /** Pause after the step completes (ms). */
  dwell?: number;
  /**
   * A payoff: stay on the result this long after the step (ms, at most 6 s: HOLD_MAX_MS). It is also where the recorder holds to meet the scene's `time` (item 22); holds
   * never add up to more than a third of a scene.
   */
  hold?: number;
  /**
   * Post-step stability check override (Item 30, R3-23): `false` disables it for this step,
   * or a duration in ms (0..15000) sets an explicit cap overriding scene/config defaults.
   */
  settle?: false | number;
  /**
   * The director's intent for this moment, free text (S5 part 6, D32), e.g.
   * "the EMEA outlier is the story". Annotations are chosen later, in the
   * Annotations stage; this is only a hint for the annotation designer.
   */
  emphasis?: string;
  /** @deprecated Legacy flag (D14): parsed and converted into an `emphasis` hint ("suggest a zoom here"). */
  zoom?: boolean;
  /** @deprecated Legacy flag (D14): parsed and converted into an `emphasis` hint (suggested callout text). */
  callout?: string;
}

export type Step =
  | (StepBase & { do: "goto"; url: string })
  | (StepBase & { do: "move"; target: Target })
  | (StepBase & { do: "hover"; target: Target })
  | (StepBase & { do: "click"; target: Target })
  | (StepBase & { do: "type"; target?: Target; text: string; clear?: boolean })
  | (StepBase & { do: "press"; key: string })
  | (StepBase & { do: "wait"; for: WaitFor; timeout: number })
  | (StepBase & { do: "pause"; ms: number })
  | (StepBase & { do: "scroll"; target?: Target; dy?: number })
  | (StepBase & {
      do: "improvise";
      kind: "type";
      target: Target;
      /** What to invent, given the live screen (e.g. "a sharp follow-up question"). */
      prompt: string;
      max_chars: number;
      submit: boolean;
      /** Typed if the model is unavailable or too slow (else the scene fails and is retried). */
      fallback?: string;
      /** Send the screenshot too (slower; for charts/canvas the aria digest can't describe). */
      vision?: boolean;
    });

export type StepKind = Step["do"];

/** The agent's 1–5 view of an item (D77); it can only lower a measured confidence level. */
export interface AgentConfidence {
  score: number;
  why?: string;
}

export interface Scene {
  id: string;
  title: string;
  takeaway?: string;
  /** The narrative layer (item 23): the problem this scene addresses and who feels it. */
  why?: string;
  /** What the viewer should conclude from it. */
  so_what?: string;
  /** Optional: against the viewer's own tool or what they expect (the brief's "Compare with"). */
  contrast?: string;
  /** The director's intent for the whole scene (D32), e.g. "show that search is name-only". */
  emphasis?: string;
  deep_link?: string;
  /**
   * Post-navigation stability check override for steps in this scene (Item 30, R3-23):
   * `false` disables it, or a duration in ms (0..15000) overrides `recording.settleMaxMs`.
   */
  settle?: false | number;
  /**
   * How long this scene should be in the take, ms (item 22): the Director plans the scenes' times to the length budget, weighted by importance. When the steps end early
   * the recorder holds (at the steps with `hold`, else at the end) until the time is met, within the hold caps; a scene that runs longer is never cut.
   */
  time?: number;
  /** Discovery screenshot id (`<session>/sNNN`) used as the scene thumbnail in the panel. */
  screen?: string;
  /** Talking points for the VO (the VO itself is written from the take in S4). */
  narration_outline?: string[];
  /** Findings this scene covers (S5 part 5a): every "use" finding must be covered by a scene. */
  findings?: string[];
  /** The agent's own view (D77), only where it doubts the scene: 1–2 → low, 3 → at most medium. */
  confidence?: AgentConfidence;
  /** S1 only: draft narration for the naive `say` mux. Replaced by the VO script in S4. */
  narration?: string;
  steps: Step[];
}

export interface Storyboard {
  version: number;
  app?: string;
  /** Short demo title for the title card (≤ 60 chars), e.g. "What KeyCraft gets right — and what it makes up". */
  title?: string;
  /** One-paragraph pitch of the whole demo (shown at the top of the review). */
  summary?: string;
  start_url: string;
  scenes: Scene[];
}
