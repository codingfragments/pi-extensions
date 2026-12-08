import { getLineage, renderAsciiSkillMap } from "./store.ts";
import type { TutorSession } from "./types.ts";

export const SIDECAR_PREFIX = "[socratic-tutor]";

export type QuickCommand =
  | "progress"
  | "harder"
  | "easier"
  | "just_tell_me"
  | "save_state"
  | "review";

export function formatLearnerReply(session: TutorSession, text: string): string {
  const branch = session.branches[session.activeBranchId];
  const focus = session.concepts.find((c) => c.id === session.focusConceptId);
  const header = `${SIDECAR_PREFIX} Learner reply (topic: "${session.topic}", branch: "${branch?.name ?? "Main path"}"${focus ? `, focus: ${focus.title} ${focus.level}/5` : ""}):`;
  return [
    header,
    "",
    text.trim(),
    "",
    "Evaluate strictly per Socratic Tutor rules. Update levels/misconceptions with socratic_tutor_map when earned (or demote on failed review), attach a visual/widget with socratic_tutor_visual whenever a diagram or interactive example clarifies the point, and publish your next single question via socratic_tutor_turn.",
  ].join("\n");
}

export function formatQuickCommand(
  session: TutorSession,
  command: QuickCommand,
  extra?: string,
): string {
  const base = `${SIDECAR_PREFIX} Learner command on "${session.topic}":`;
  switch (command) {
    case "progress":
      return `${base} "show progress". Summarize their current standing briefly and push the next single question via socratic_tutor_turn.`;
    case "harder":
      return `${base} "harder". Increase challenge (update difficulty="harder" in socratic_tutor_map) and pose a tougher, edge-case or adversarial question via socratic_tutor_turn.`;
    case "easier":
      return `${base} "easier". Step back slightly (update difficulty="easier" in socratic_tutor_map) and pose a smaller, scaffolded question via socratic_tutor_turn.`;
    case "just_tell_me":
      return `${base} "just tell me" (override Socratic mode for this question only). Give a crisp, direct explanation of the current question (with a helpful visual via socratic_tutor_visual if useful), then immediately re-test the same idea from a fresh angle via socratic_tutor_turn.`;
    case "save_state":
      return `${base} "save state". Confirm the saved state block via socratic_tutor_session(action="export_state").`;
    case "review":
      return `${base} Requesting a surprise spaced-review check${extra ? ` (${extra})` : ""}. Pick an earlier subskill and test unprompted recall via socratic_tutor_turn(kind="review").`;
  }
}

export function formatFocusConcept(session: TutorSession, conceptId: string): string {
  const concept = session.concepts.find((c) => c.id === conceptId);
  const label = concept ? `${concept.title} (${concept.id}, ${concept.level}/5)` : conceptId;
  return [
    `${SIDECAR_PREFIX} Learner clicked concept "${label}" in the mindmap and wants to focus here.`,
    "Shift focus to this concept (respecting prerequisites if a quick check is needed) using socratic_tutor_map and ask ONE targeted Socratic question via socratic_tutor_turn.",
  ].join("\n");
}

export function formatStartSessionPrompt(topic: string, targetLevel: 4 | 5 = 4): string {
  return [
    `${SIDECAR_PREFIX} Start a new interactive Socratic tutoring session in the web sidecar.`,
    `Topic: "${topic}" (target mastery: ${targetLevel}/5).`,
    "Steps:",
    "1. Call socratic_tutor_session(action='start', ...) with 4-10 concrete subskills (use parentId for a 2-level tree if broad) and meaningful dependency edges between them.",
    "2. Do NOT teach yet. Tell the learner in 1-2 sentences that you'll start with 3-5 quick diagnostic questions (easy to hard) to place their level.",
    "3. Publish diagnostic question #1 via socratic_tutor_turn(kind='diagnostic', ...) — ONE question only, no hints.",
  ].join("\n");
}

export function formatPivotMessage(
  session: TutorSession,
  ancestorNodeId: string,
  branchName: string,
  pivotPrompt?: string,
): string {
  const lineage = getLineage(session);
  const ancestor = session.nodes[ancestorNodeId];
  const pathLines = lineage
    .slice(-8)
    .map((n) => `  - [${n.kind}${n.isSplitPoint ? ", split-point" : ""}] ${n.title}: ${n.summary}`);

  return [
    `${SIDECAR_PREFIX} TIME-TRAVEL PIVOT on "${session.topic}"`,
    `Forked from node "${ancestor?.title ?? ancestorNodeId}" (${ancestorNodeId}) into new branch "${branchName}".`,
    pivotPrompt?.trim()
      ? `Learner's pivot direction: "${pivotPrompt.trim()}"`
      : "Learner wants to explore an alternate direction from this point.",
    "",
    "Restored skill map at this branch point:",
    renderAsciiSkillMap(session),
    "",
    "Active branch ancestry (ignore beats from other branches):",
    ...pathLines,
    "",
    "Continue strictly from this restored point on the new branch. Acknowledge the pivot in one sentence and ask ONE crisp Socratic question (via socratic_tutor_turn, and socratic_tutor_visual if a graphic/example helps) exploring the new angle.",
  ].join("\n");
}

export function formatSwitchBranchMessage(session: TutorSession, branchId: string): string {
  const branch = session.branches[branchId];
  const head = session.nodes[session.activeNodeId];
  return [
    `${SIDECAR_PREFIX} Switched active branch to "${branch?.name ?? branchId}" (head: "${head?.title ?? session.activeNodeId}").`,
    "Skill levels have been restored to this branch's head. Wait for the learner's next reply unless they asked a question.",
  ].join("\n");
}

export function buildSidecarSystemPrompt(session: TutorSession): string {
  const branch = session.branches[session.activeBranchId];
  const focus = session.concepts.find((c) => c.id === session.focusConceptId);
  return [
    "## Active Socratic Tutor Web Sidecar",
    `You are currently tutoring "${session.topic}" in the Socratic Tutor web sidecar (session: ${session.id}, phase: ${session.phase}, branch: "${branch?.name ?? "Main path"}", target: ${session.targetLevel}/5, difficulty: ${session.difficulty}${focus ? `, focus: ${focus.title} ${focus.level}/5` : ""}).`,
    "",
    "Core pedagogy (strict):",
    "- Teach via the Socratic/maieutic method: ask ONE question at a time, then stop. Never append hints or answers after the question.",
    "- Run 3-5 diagnostic questions (easy to hard) before teaching anything.",
    "- Levels 0-5 are earned strictly (2+ independent checks, >=1 unprompted recall). Never flatter; probe vague answers; interleave spaced review and lower levels on failed reviews.",
    "- Level 5 requires edge-case/adversarial defense AND teaching-grade explanation.",
    "",
    "Web sidecar synchronization rules:",
    "- ALWAYS publish every tutor question/explanation/assessment to the sidecar with `socratic_tutor_turn` (keep your terminal text reply brief — 1-2 lines mirroring the question — because the learner reads and answers in the sidecar).",
    "- Mark pivotal conceptual forks, key mental-model facts, or learner choices with `isSplitPoint: true` and a short `splitReason` so the learner can time-travel and pivot from them later.",
    "- Update subskill levels, misconceptions, focus, and concept dependencies with `socratic_tutor_map` whenever anything changes.",
    "- Use `socratic_tutor_visual` generously when a diagram (`svg`), interactive mini-demo (`widget` HTML/CSS/JS), predict-before-reveal snippet (`code`), or mental-model table (`comparison`) will make the concept click and keep the session fun.",
  ].join("\n");
}
