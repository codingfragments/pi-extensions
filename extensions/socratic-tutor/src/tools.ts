import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { TutorRuntime } from "./runtime.ts";
import { getLineage, overallPercent, renderAsciiSkillMap } from "./store.ts";
import type {
  ArtifactInput,
  ConceptStatus,
  DependencyKind,
  DifficultyMode,
  ThoughtKind,
  TutorPhase,
} from "./types.ts";

const ARTIFACT_FIELDS = {
  type: Type.Optional(StringEnum(["svg", "widget", "code", "comparison"])),
  title: Type.Optional(Type.String({ description: "Artifact card title" })),
  caption: Type.Optional(Type.String()),
  svg: Type.Optional(Type.String()),
  html: Type.Optional(Type.String()),
  height: Type.Optional(Type.Number()),
  language: Type.Optional(Type.String()),
  code: Type.Optional(Type.String()),
  expectedOutput: Type.Optional(Type.String()),
  revealPrompt: Type.Optional(Type.String()),
  leftLabel: Type.Optional(Type.String()),
  rightLabel: Type.Optional(Type.String()),
  rows: Type.Optional(
    Type.Array(Type.Object({ aspect: Type.String(), left: Type.String(), right: Type.String() })),
  ),
};

function artifactFromParams(params: {
  type?: string;
  title?: string;
  caption?: string;
  svg?: string;
  html?: string;
  height?: number;
  language?: string;
  code?: string;
  expectedOutput?: string;
  revealPrompt?: string;
  leftLabel?: string;
  rightLabel?: string;
  rows?: Array<{ aspect: string; left: string; right: string }>;
}): ArtifactInput | null {
  if (!params.type || !params.title?.trim()) return null;
  const base = { title: params.title, caption: params.caption };
  if (params.type === "svg") {
    return params.svg?.trim() ? { ...base, type: "svg", svg: params.svg } : null;
  }
  if (params.type === "widget") {
    return params.html?.trim()
      ? {
          ...base,
          type: "widget",
          html: params.html,
          height: params.height ? Math.max(140, Math.min(520, Math.round(params.height))) : 260,
        }
      : null;
  }
  if (params.type === "code") {
    return params.code?.trim()
      ? {
          ...base,
          type: "code",
          language: params.language?.trim() || "text",
          code: params.code,
          expectedOutput: params.expectedOutput,
          revealPrompt: params.revealPrompt,
        }
      : null;
  }
  return params.rows?.length
    ? {
        ...base,
        type: "comparison",
        leftLabel: params.leftLabel?.trim() || "Intuition",
        rightLabel: params.rightLabel?.trim() || "Reality",
        rows: params.rows,
      }
    : null;
}

const CONCEPT_STATUS_ENUM = StringEnum(["unseen", "diagnostic", "active", "review", "mastered"]);
const DEP_KIND_ENUM = StringEnum(["prerequisite", "builds_on", "contrasts_with", "applies_to"]);
const PHASE_ENUM = StringEnum(["diagnostic", "teaching", "review", "assessment", "completed"]);
const DIFFICULTY_ENUM = StringEnum(["easier", "normal", "harder"]);
const THOUGHT_KIND_ENUM = StringEnum([
  "diagnostic",
  "question",
  "insight",
  "explanation",
  "misconception",
  "decision",
  "example",
  "review",
  "assessment",
]);

function textResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

export function registerTutorTools(pi: ExtensionAPI, rt: TutorRuntime): void {
  pi.registerTool({
    name: "socratic_tutor_session",
    label: "Socratic Tutor Session",
    description:
      "Start, inspect, open, export, or import a Socratic Tutor web sidecar session. Use action='start' with a topic and 4-10 concrete subskills + dependency edges to initialize the mindmap and open the sidecar UI.",
    parameters: Type.Object({
      action: StringEnum(["start", "status", "open", "export_state", "import_state"]),
      topic: Type.Optional(Type.String({ description: "Topic title (for start)" })),
      targetLevel: Type.Optional(
        Type.Number({ description: "Mastery target: 4 (independent) or 5 (teach/edge cases)" }),
      ),
      openingSummary: Type.Optional(
        Type.String({ description: "One-line summary for the root node" }),
      ),
      concepts: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.Optional(Type.String({ description: "Short stable slug id" })),
            title: Type.String({ description: "Concrete subskill name" }),
            parentId: Type.Optional(
              Type.String({ description: "Parent concept id for 2-level trees" }),
            ),
            level: Type.Optional(Type.Number({ description: "Starting level 0-5 (default 0)" })),
            status: Type.Optional(CONCEPT_STATUS_ENUM),
            notes: Type.Optional(Type.String()),
          }),
        ),
      ),
      dependencies: Type.Optional(
        Type.Array(
          Type.Object({
            from: Type.String({ description: "Source / prerequisite concept id" }),
            to: Type.String({ description: "Target / dependent concept id" }),
            kind: DEP_KIND_ENUM,
            label: Type.Optional(Type.String({ description: "Optional short edge label" })),
          }),
        ),
      ),
      stateText: Type.Optional(
        Type.String({ description: "Saved state text block (for import_state)" }),
      ),
      openBrowser: Type.Optional(
        Type.Boolean({ description: "Open the web sidecar in browser (default true on start)" }),
      ),
    }),
    async execute(_toolCallId, params) {
      if (params.action === "open") {
        const url = await rt.ensureServer({ open: true });
        return textResult(`Socratic Tutor sidecar running at ${url}`, { url });
      }

      if (params.action === "start") {
        const topic = params.topic?.trim();
        if (!topic) return textResult("Missing topic for action='start'.", { error: true });
        const session = rt.startSession({
          topic,
          targetLevel: params.targetLevel === 5 ? 5 : 4,
          openingSummary: params.openingSummary,
          concepts: params.concepts?.map((c) => ({
            id: c.id,
            title: c.title,
            parentId: c.parentId,
            level: c.level,
            status: c.status as ConceptStatus | undefined,
            notes: c.notes,
          })),
          dependencies: params.dependencies?.map((d) => ({
            from: d.from,
            to: d.to,
            kind: d.kind as DependencyKind,
            label: d.label,
          })),
        });
        const url = await rt.ensureServer({ open: params.openBrowser ?? true });
        return textResult(
          [
            `Started Socratic Tutor session "${session.topic}" (${session.id}).`,
            `Sidecar UI: ${url}`,
            "",
            renderAsciiSkillMap(session),
          ].join("\n"),
          { sessionId: session.id, url },
        );
      }

      if (params.action === "import_state") {
        const raw = params.stateText?.trim();
        if (!raw)
          return textResult("Missing stateText for action='import_state'.", { error: true });
        const session = rt.importStateBlock(raw);
        const url = await rt.ensureServer({ open: params.openBrowser ?? true });
        return textResult(
          [
            `Restored Socratic Tutor session "${session.topic}" (${session.id}).`,
            `Sidecar UI: ${url}`,
            "",
            renderAsciiSkillMap(session),
          ].join("\n"),
          { sessionId: session.id, url },
        );
      }

      if (params.action === "export_state") {
        const exported = rt.exportCurrentState();
        return textResult(exported.text, exported);
      }

      // status
      const session = rt.getActiveSession();
      if (!session) {
        const saved = rt.listSessions();
        return textResult(
          saved.length
            ? `No active session. Saved sessions:\n${saved.map((s) => `- ${s.id}: ${s.topic} (${s.overallPercent}%)`).join("\n")}`
            : "No active Socratic Tutor session yet.",
          { saved },
        );
      }
      const branch = session.branches[session.activeBranchId];
      const lineage = getLineage(session);
      const splits = lineage.filter((n) => n.isSplitPoint);
      return textResult(
        [
          `Session: ${session.topic} (${session.id})`,
          `Phase: ${session.phase} | Target: ${session.targetLevel}/5 | Difficulty: ${session.difficulty} | Overall: ${overallPercent(session)}%`,
          `Branch: ${branch?.name ?? session.activeBranchId} (${Object.keys(session.branches).length} total) | Active node: ${session.activeNodeId}`,
          `Sidecar: ${rt.getServerUrl() ?? "stopped"}`,
          "",
          renderAsciiSkillMap(session),
          splits.length
            ? `\nSplit-points on active branch:\n${splits.map((n) => `- ${n.id}: ${n.title}${n.splitReason ? ` — ${n.splitReason}` : ""}`).join("\n")}`
            : "",
        ]
          .filter(Boolean)
          .join("\n"),
        { sessionId: session.id, activeNodeId: session.activeNodeId },
      );
    },
  });

  pi.registerTool({
    name: "socratic_tutor_turn",
    label: "Socratic Tutor Turn",
    description:
      "Publish a single tutor beat to the Socratic Tutor sidecar dialog and append a node to the train-of-thought mindmap. Always end with ONE question and wait for the learner's response. Set isSplitPoint=true on major forks, facts, or decisions the learner may want to pivot on later.",
    parameters: Type.Object({
      kind: THOUGHT_KIND_ENUM,
      title: Type.String({ description: "Short node label for the mindmap (3-7 words)" }),
      summary: Type.String({ description: "One-sentence summary of this beat for the timeline" }),
      prompt: Type.String({
        description: "The Markdown message shown to the learner (end with ONE question, no hints)",
      }),
      conceptId: Type.Optional(
        Type.String({ description: "Related subskill/concept id from the skill map" }),
      ),
      isSplitPoint: Type.Optional(
        Type.Boolean({
          description: "True if this beat is a pivotal fork, core claim, or decision point",
        }),
      ),
      splitReason: Type.Optional(
        Type.String({ description: "Why this beat is a notable split-point" }),
      ),
      choices: Type.Optional(
        Type.Array(
          Type.Object({
            label: Type.String({ description: "Quick-pick option label" }),
            value: Type.Optional(Type.String({ description: "Text submitted if clicked" })),
          }),
          { description: "Optional quick-pick choices (free-text reply always stays available)" },
        ),
      ),
      phase: Type.Optional(PHASE_ENUM),
      streakDelta: Type.Optional(
        Type.Number({ description: "+1 on solid learner answer, -1 to reset streak on miss" }),
      ),
      artifact: Type.Optional(
        Type.Object(ARTIFACT_FIELDS, {
          description:
            "Attach a visual to THIS beat atomically (preferred over a parallel socratic_tutor_visual call, which can race ahead of the beat)",
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      await rt.ensureServer({ open: false });
      const artifactInput = params.artifact ? artifactFromParams(params.artifact) : null;
      if (params.artifact && !artifactInput) {
        return textResult(
          "Incomplete artifact: provide type + title, plus the payload for that type (svg / html / code / rows).",
          { error: true },
        );
      }
      const node = rt.recordTutorTurn({
        kind: params.kind as ThoughtKind,
        title: params.title,
        summary: params.summary,
        prompt: params.prompt,
        conceptId: params.conceptId,
        isSplitPoint: params.isSplitPoint,
        splitReason: params.splitReason,
        choices: params.choices,
        phase: params.phase as TutorPhase | undefined,
        streakDelta: params.streakDelta,
        artifact: artifactInput ?? undefined,
      });
      return textResult(
        `Published beat ${node.id} ("${node.title}") on branch ${node.branchId}${node.isSplitPoint ? " [split-point]" : ""}${artifactInput ? ` with attached ${artifactInput.type} "${artifactInput.title}"` : ""}.`,
        { nodeId: node.id, branchId: node.branchId },
      );
    },
  });

  pi.registerTool({
    name: "socratic_tutor_map",
    label: "Socratic Tutor Skill & Dependency Map",
    description:
      "Update the skill map (levels 0-5, evidence counts, misconceptions, focus) and concept dependency mindmap. Levels must be earned strictly (2+ independent checks, >=1 unprompted recall). Lower levels when spaced review fails.",
    parameters: Type.Object({
      concepts: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.String({ description: "Concept id (new or existing)" }),
            title: Type.Optional(Type.String()),
            parentId: Type.Optional(Type.String()),
            level: Type.Optional(Type.Number({ description: "Earned level 0-5" })),
            status: Type.Optional(CONCEPT_STATUS_ENUM),
            evidenceDelta: Type.Optional(Type.Number({ description: "Increment checks count" })),
            unpromptedRecallPassed: Type.Optional(Type.Boolean()),
            notes: Type.Optional(Type.String()),
            addMisconception: Type.Optional(Type.String()),
            resolveMisconception: Type.Optional(Type.String()),
            reason: Type.Optional(Type.String({ description: "Why the level changed" })),
          }),
        ),
      ),
      addDependencies: Type.Optional(
        Type.Array(
          Type.Object({
            from: Type.String(),
            to: Type.String(),
            kind: DEP_KIND_ENUM,
            label: Type.Optional(Type.String()),
          }),
        ),
      ),
      removeDependencies: Type.Optional(
        Type.Array(
          Type.Object({
            from: Type.String(),
            to: Type.String(),
          }),
        ),
      ),
      focusConceptId: Type.Optional(Type.String()),
      phase: Type.Optional(PHASE_ENUM),
      difficulty: Type.Optional(DIFFICULTY_ENUM),
      targetLevel: Type.Optional(Type.Number({ description: "4 or 5" })),
    }),
    async execute(_toolCallId, params) {
      const events = rt.applyMapUpdate({
        concepts: params.concepts?.map((c) => ({
          ...c,
          status: c.status as ConceptStatus | undefined,
        })),
        addDependencies: params.addDependencies?.map((d) => ({
          ...d,
          kind: d.kind as DependencyKind,
        })),
        removeDependencies: params.removeDependencies,
        focusConceptId: params.focusConceptId,
        phase: params.phase as TutorPhase | undefined,
        difficulty: params.difficulty as DifficultyMode | undefined,
        targetLevel: params.targetLevel === 5 ? 5 : params.targetLevel === 4 ? 4 : undefined,
      });
      const session = rt.getActiveSession();
      const summary = events.length
        ? `Events: ${events.map((e) => `${e.kind}${e.conceptTitle ? ` (${e.conceptTitle} ${e.fromLevel}->${e.toLevel})` : ""}`).join(", ")}\n\n`
        : "";
      return textResult(`${summary}${session ? renderAsciiSkillMap(session) : "Updated map."}`, {
        events,
      });
    },
  });

  pi.registerTool({
    name: "socratic_tutor_visual",
    label: "Socratic Tutor Visual / Example",
    description:
      "Attach, move, or remove a graphic/interactive example on a thought node in the sidecar UI. Supports 'svg' (clean inline diagram), 'widget' (self-contained HTML/CSS/JS mini-demo in a sandboxed iframe), 'code' (formatted example with optional predict-before-reveal output), and 'comparison' (side-by-side mental-model table). NOTE: to attach a visual to a beat you are publishing in the same reply, prefer the turn tool's own `artifact` parameter — a parallel socratic_tutor_visual call can execute before the beat exists and land on the previous node. Use action='move'/'remove' to repair placement.",
    parameters: Type.Object({
      action: Type.Optional(StringEnum(["attach", "move", "remove"])),
      artifactId: Type.Optional(
        Type.String({ description: "Artifact id (required for move/remove)" }),
      ),
      type: Type.Optional(StringEnum(["svg", "widget", "code", "comparison"])),
      title: Type.Optional(Type.String({ description: "Short card title" })),
      caption: Type.Optional(Type.String({ description: "One-line context caption" })),
      nodeId: Type.Optional(
        Type.String({
          description:
            "Target thought node id (attach: defaults to active node; move: destination node)",
        }),
      ),
      svg: Type.Optional(
        Type.String({ description: "Complete <svg ...>...</svg> markup (for type='svg')" }),
      ),
      html: Type.Optional(
        Type.String({
          description:
            "Self-contained HTML/CSS/JS snippet for interactive demo (for type='widget'; runs in sandboxed iframe without network)",
        }),
      ),
      height: Type.Optional(
        Type.Number({ description: "Preferred widget height in px, 140-520 (default 260)" }),
      ),
      language: Type.Optional(Type.String({ description: "Code language (for type='code')" })),
      code: Type.Optional(Type.String({ description: "Code or example text (for type='code')" })),
      expectedOutput: Type.Optional(
        Type.String({
          description: "Hidden behind a 'Reveal outcome' toggle until the learner predicts",
        }),
      ),
      revealPrompt: Type.Optional(
        Type.String({ description: "Custom label for the reveal toggle button" }),
      ),
      leftLabel: Type.Optional(Type.String({ description: "Left column header (comparison)" })),
      rightLabel: Type.Optional(Type.String({ description: "Right column header (comparison)" })),
      rows: Type.Optional(
        Type.Array(
          Type.Object({
            aspect: Type.String(),
            left: Type.String(),
            right: Type.String(),
          }),
          { description: "Rows for type='comparison'" },
        ),
      ),
    }),
    async execute(_toolCallId, params) {
      const action = params.action ?? "attach";

      if (action === "move") {
        if (!params.artifactId?.trim() || !params.nodeId?.trim()) {
          return textResult("action='move' requires artifactId and nodeId (destination).", {
            error: true,
          });
        }
        const moved = rt.moveArtifactById(params.artifactId.trim(), params.nodeId.trim());
        return textResult(
          `Moved artifact ${moved.artifactId} from ${moved.fromNodeId} to ${moved.toNodeId}.`,
          moved,
        );
      }

      if (action === "remove") {
        if (!params.artifactId?.trim()) {
          return textResult("action='remove' requires artifactId.", { error: true });
        }
        const removed = rt.removeArtifactById(params.artifactId.trim());
        return removed
          ? textResult(`Removed artifact ${params.artifactId}.`, { removed: true })
          : textResult(`Unknown artifact: ${params.artifactId}`, { error: true });
      }

      if (!params.type) {
        return textResult("Missing type for action='attach'.", { error: true });
      }
      const artifactInput = artifactFromParams({ ...params, type: params.type });
      if (!artifactInput) {
        return textResult(
          `Incomplete ${params.type} artifact: provide title plus the payload for that type (svg / html / code / rows).`,
          { error: true },
        );
      }

      const added = rt.recordVisual(artifactInput, params.nodeId);
      return textResult(`Attached ${added.type} visual "${added.title}" (${added.id}).`, {
        artifactId: added.id,
      });
    },
  });
}
