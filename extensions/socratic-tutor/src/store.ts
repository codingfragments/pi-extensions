import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  Artifact,
  ArtifactInput,
  BranchInfo,
  CelebrationEvent,
  ChoiceChip,
  Concept,
  ConceptSnapshot,
  ConceptStatus,
  DependencyEdge,
  DialogMessage,
  DifficultyMode,
  SessionSummary,
  SkillLevel,
  ThoughtKind,
  ThoughtNode,
  TutorPhase,
  TutorSession,
} from "./types.ts";

const LEVEL_BAR_WIDTH = 10;
const SOLID = "\u2588";
const LIGHT = "\u2591";

export function defaultStoreDir(): string {
  if (process.env.PI_SOCRATIC_TUTOR_DIR) return process.env.PI_SOCRATIC_TUTOR_DIR;
  return path.join(os.homedir(), ".local", "share", "pi-socratic-tutor", "sessions");
}

export function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return slug || "topic";
}

export function makeId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

export function clampLevel(n: number): SkillLevel {
  const clamped = Math.max(0, Math.min(5, Math.round(n)));
  return clamped as SkillLevel;
}

export function overallPercent(session: TutorSession): number {
  if (session.concepts.length === 0) return 0;
  const sum = session.concepts.reduce((acc, c) => acc + c.level, 0);
  return Math.round((sum / (session.concepts.length * 5)) * 100);
}

export function snapshotConcepts(concepts: Concept[]): ConceptSnapshot[] {
  return concepts.map((c) => ({
    id: c.id,
    level: c.level,
    status: c.status,
    evidenceCount: c.evidenceCount,
    unpromptedRecallPassed: c.unpromptedRecallPassed,
    misconceptions: [...c.misconceptions],
  }));
}

export function restoreConceptsFromSnapshot(
  concepts: Concept[],
  snapshot: ConceptSnapshot[],
): void {
  const byId = new Map(snapshot.map((s) => [s.id, s]));
  for (const concept of concepts) {
    const snap = byId.get(concept.id);
    if (!snap) {
      concept.level = 0;
      concept.status = "unseen";
      concept.evidenceCount = 0;
      concept.unpromptedRecallPassed = false;
      concept.misconceptions = [];
      continue;
    }
    concept.level = snap.level;
    concept.status = snap.status;
    concept.evidenceCount = snap.evidenceCount;
    concept.unpromptedRecallPassed = snap.unpromptedRecallPassed;
    concept.misconceptions = [...snap.misconceptions];
  }
}

export function renderBar(percentOrLevel: number, max = 5): string {
  const ratio = max > 0 ? Math.max(0, Math.min(1, percentOrLevel / max)) : 0;
  const filled = Math.round(ratio * LEVEL_BAR_WIDTH);
  return SOLID.repeat(filled) + LIGHT.repeat(LEVEL_BAR_WIDTH - filled);
}

export function renderAsciiSkillMap(session: TutorSession): string {
  const pct = overallPercent(session);
  const overallBar = renderBar(pct, 100);
  const header = `${`Topic: ${session.topic}`.padEnd(40)}overall: ${overallBar} ${pct}%`;
  const rule = "-".repeat(Math.max(65, header.length));
  const lines = [header, rule];
  if (session.concepts.length === 0) {
    lines.push("  (diagnostic in progress — subskills not yet mapped)");
  } else {
    for (const c of session.concepts) {
      const prefix = c.parentId ? "  " : "";
      const label = `${prefix}${c.title}`.slice(0, 22).padEnd(22);
      const bar = renderBar(c.level, 5);
      let tag = "";
      if (session.focusConceptId === c.id) tag = "  <- current focus";
      else if (c.level >= 5) tag = "  * mastery";
      else if (c.level >= 4) tag = "  * independent";
      else if (c.status === "review") tag = "  ~ review";
      lines.push(`${label} [${bar}]  ${c.level}/5${tag}`);
    }
  }
  lines.push(rule);
  return lines.join("\n");
}

export function exportSaveState(session: TutorSession): string {
  const branch = session.branches[session.activeBranchId];
  const lineage = getLineage(session);
  const lines: string[] = [
    "SOCRATIC_TUTOR_STATE v1",
    `topic: ${session.topic}`,
    `phase: ${session.phase} | target: ${session.targetLevel}/5 | difficulty: ${session.difficulty} | branch: ${branch?.name ?? "main"}`,
    "skills:",
  ];
  for (const c of session.concepts) {
    const focus = session.focusConceptId === c.id ? " [focus]" : "";
    const parent = c.parentId ? ` (under ${c.parentId})` : "";
    const misc = c.misconceptions.length ? ` | misconceptions: ${c.misconceptions.join("; ")}` : "";
    lines.push(
      `  - ${c.id}: ${c.title}${parent} = ${c.level}/5 (${c.status}, checks=${c.evidenceCount}${c.unpromptedRecallPassed ? ", recall=yes" : ""})${focus}${misc}`,
    );
  }
  if (session.dependencies.length > 0) {
    lines.push("dependencies:");
    for (const d of session.dependencies) {
      lines.push(`  - ${d.from} --${d.kind}--> ${d.to}${d.label ? ` (${d.label})` : ""}`);
    }
  }
  const splits = lineage.filter((n) => n.isSplitPoint);
  if (splits.length > 0) {
    lines.push("split-points:");
    for (const n of splits) {
      lines.push(`  - ${n.id}: ${n.title}${n.splitReason ? ` — ${n.splitReason}` : ""}`);
    }
  }
  const recent = lineage.slice(-5);
  if (recent.length > 0) {
    lines.push("covered:");
    for (const n of recent) {
      lines.push(`  - [${n.kind}] ${n.title}: ${n.summary}`);
    }
  }
  return lines.join("\n");
}

export interface ParsedSaveState {
  topic: string;
  phase?: TutorPhase;
  targetLevel?: 4 | 5;
  difficulty?: DifficultyMode;
  concepts: Array<{
    id: string;
    title: string;
    level: SkillLevel;
    status: ConceptStatus;
    misconceptions: string[];
    focus?: boolean;
  }>;
  dependencies: DependencyEdge[];
}

export function parseSaveState(raw: string): ParsedSaveState | null {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let topic = "";
  let phase: TutorPhase | undefined;
  let targetLevel: 4 | 5 | undefined;
  let difficulty: DifficultyMode | undefined;
  const concepts: ParsedSaveState["concepts"] = [];
  const dependencies: DependencyEdge[] = [];
  let section = "";

  for (const line of lines) {
    if (line.startsWith("topic:")) {
      topic = line.slice("topic:".length).trim();
      continue;
    }
    if (line.startsWith("phase:")) {
      const mPhase = line.match(/phase:\s*(diagnostic|teaching|review|assessment|completed)/);
      if (mPhase?.[1]) phase = mPhase[1] as TutorPhase;
      const mTarget = line.match(/target:\s*(4|5)\/5/);
      if (mTarget?.[1]) targetLevel = Number(mTarget[1]) as 4 | 5;
      const mDiff = line.match(/difficulty:\s*(easier|normal|harder)/);
      if (mDiff?.[1]) difficulty = mDiff[1] as DifficultyMode;
      continue;
    }
    if (line === "skills:") {
      section = "skills";
      continue;
    }
    if (line === "dependencies:") {
      section = "dependencies";
      continue;
    }
    if (line === "split-points:" || line === "covered:") {
      section = "other";
      continue;
    }
    if (section === "skills" && line.startsWith("- ")) {
      const body = line.slice(2);
      const m = body.match(/^([^:]+):\s*(.+?)\s*=\s*([0-5])\/5(?:\s*\(([^)]*)\))?(.*)$/);
      if (m) {
        const id = m[1]?.trim() ?? makeId("c");
        const title = (m[2] ?? id).replace(/\s*\(under [^)]+\)$/, "").trim();
        const level = clampLevel(Number(m[3] ?? 0));
        const meta = m[4] ?? "";
        const rest = m[5] ?? "";
        const statusMatch = meta.match(/^(unseen|diagnostic|active|review|mastered)/);
        const status: ConceptStatus =
          (statusMatch?.[1] as ConceptStatus | undefined) ??
          (level >= 4 ? "mastered" : level > 0 ? "active" : "unseen");
        const focus = rest.includes("[focus]");
        const miscMatch = rest.match(/misconceptions:\s*(.+)$/);
        const misconceptions = miscMatch?.[1]
          ? miscMatch[1]
              .split(";")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
        concepts.push({ id, title, level, status, misconceptions, focus });
      }
    } else if (section === "dependencies" && line.startsWith("- ")) {
      const m = line
        .slice(2)
        .match(
          /^(\S+)\s+--(prerequisite|builds_on|contrasts_with|applies_to)-->\s+(\S+)(?:\s+\((.+)\))?$/,
        );
      if (m?.[1] && m[2] && m[3]) {
        dependencies.push({
          from: m[1],
          to: m[3],
          kind: m[2] as DependencyEdge["kind"],
          label: m[4]?.trim(),
        });
      }
    }
  }
  if (!topic) return null;
  return { topic, phase, targetLevel, difficulty, concepts, dependencies };
}

export interface CreateSessionInput {
  topic: string;
  targetLevel?: 4 | 5;
  concepts?: Array<{
    id?: string;
    title: string;
    parentId?: string;
    level?: number;
    status?: ConceptStatus;
    notes?: string;
  }>;
  dependencies?: DependencyEdge[];
  openingSummary?: string;
}

export function createSession(input: CreateSessionInput): TutorSession {
  const now = new Date().toISOString();
  const id = `${slugify(input.topic)}-${crypto.randomBytes(3).toString("hex")}`;
  const concepts: Concept[] = (input.concepts ?? []).map((c, idx) => ({
    id: c.id?.trim() || slugify(c.title) || `c-${idx + 1}`,
    title: c.title.trim(),
    parentId: c.parentId,
    level: clampLevel(c.level ?? 0),
    status: c.status ?? "unseen",
    evidenceCount: 0,
    unpromptedRecallPassed: false,
    notes: c.notes,
    misconceptions: [],
  }));
  const dependencies = (input.dependencies ?? []).map((d) => ({ ...d }));
  const rootId = "n-root";
  const branchId = "b-main";
  const rootNode: ThoughtNode = {
    id: rootId,
    parentId: null,
    branchId,
    timestamp: now,
    kind: "start",
    title: input.topic.trim(),
    summary: input.openingSummary?.trim() || `Started Socratic session on ${input.topic.trim()}.`,
    isSplitPoint: true,
    splitReason: "Session origin",
    messages: [],
    artifacts: [],
    skillSnapshot: snapshotConcepts(concepts),
    phase: "diagnostic",
  };
  const mainBranch: BranchInfo = {
    id: branchId,
    name: "Main path",
    colorIndex: 0,
    createdAt: now,
    forkedFromNodeId: null,
    headNodeId: rootId,
  };
  return {
    version: 1,
    id,
    topic: input.topic.trim(),
    createdAt: now,
    updatedAt: now,
    phase: "diagnostic",
    targetLevel: input.targetLevel ?? 4,
    difficulty: "normal",
    streak: 0,
    bestStreak: 0,
    concepts,
    dependencies,
    nodes: { [rootId]: rootNode },
    rootNodeId: rootId,
    branches: { [branchId]: mainBranch },
    activeBranchId: branchId,
    activeNodeId: rootId,
  };
}

export function getLineage(session: TutorSession, nodeId?: string): ThoughtNode[] {
  const result: ThoughtNode[] = [];
  let cursor: string | null = nodeId ?? session.activeNodeId;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node: ThoughtNode | undefined = session.nodes[cursor];
    if (!node) break;
    result.push(node);
    cursor = node.parentId;
  }
  result.reverse();
  return result;
}

export function getDialogForNode(
  session: TutorSession,
  nodeId?: string,
): Array<{
  nodeId: string;
  nodeTitle: string;
  nodeKind: ThoughtKind;
  isSplitPoint: boolean;
  splitReason?: string;
  conceptId?: string;
  messages: DialogMessage[];
  artifacts: Artifact[];
}> {
  return getLineage(session, nodeId).map((n) => ({
    nodeId: n.id,
    nodeTitle: n.title,
    nodeKind: n.kind,
    isSplitPoint: n.isSplitPoint,
    splitReason: n.splitReason,
    conceptId: n.conceptId,
    messages: n.messages,
    artifacts: n.artifacts,
  }));
}

export interface AddTutorTurnInput {
  kind: ThoughtKind;
  title: string;
  summary: string;
  prompt: string;
  conceptId?: string;
  isSplitPoint?: boolean;
  splitReason?: string;
  choices?: ChoiceChip[];
  artifact?: ArtifactInput;
  phase?: TutorPhase;
  streakDelta?: number;
}

export function addTutorTurn(session: TutorSession, input: AddTutorTurnInput): ThoughtNode {
  const now = new Date().toISOString();
  const nodeId = makeId("n");
  const branch = session.branches[session.activeBranchId];
  if (input.phase) session.phase = input.phase;
  if (input.conceptId) {
    session.focusConceptId = input.conceptId;
    const concept = session.concepts.find((c) => c.id === input.conceptId);
    if (concept && concept.status === "unseen") concept.status = "active";
  }
  if (typeof input.streakDelta === "number") {
    if (input.streakDelta > 0) {
      session.streak += input.streakDelta;
      if (session.streak > session.bestStreak) session.bestStreak = session.streak;
    } else if (input.streakDelta < 0) {
      session.streak = 0;
    }
  }

  const artifacts: Artifact[] = [];
  if (input.artifact) {
    artifacts.push({
      ...input.artifact,
      id: input.artifact.id || makeId("art"),
    } as Artifact);
  }

  const msg: DialogMessage = {
    id: makeId("m"),
    role: "tutor",
    content: input.prompt,
    timestamp: now,
    choices: input.choices?.length ? input.choices : undefined,
    artifactIds: artifacts.length ? artifacts.map((a) => a.id) : undefined,
  };

  const node: ThoughtNode = {
    id: nodeId,
    parentId: session.activeNodeId,
    branchId: session.activeBranchId,
    timestamp: now,
    kind: input.kind,
    title: input.title.trim(),
    summary: input.summary.trim(),
    conceptId: input.conceptId,
    isSplitPoint: Boolean(input.isSplitPoint || input.kind === "decision"),
    splitReason: input.splitReason?.trim(),
    messages: [msg],
    artifacts,
    skillSnapshot: snapshotConcepts(session.concepts),
    focusConceptId: session.focusConceptId,
    phase: session.phase,
  };

  session.nodes[nodeId] = node;
  session.activeNodeId = nodeId;
  if (branch) branch.headNodeId = nodeId;
  session.updatedAt = now;
  return node;
}

export function addLearnerReply(
  session: TutorSession,
  text: string,
  role: "learner" | "system" = "learner",
): DialogMessage {
  const now = new Date().toISOString();
  const node = session.nodes[session.activeNodeId];
  const msg: DialogMessage = {
    id: makeId("m"),
    role,
    content: text.trim(),
    timestamp: now,
  };
  if (node) {
    node.messages.push(msg);
  }
  session.updatedAt = now;
  return msg;
}

export function attachArtifact(
  session: TutorSession,
  artifactInput: ArtifactInput,
  nodeId?: string,
): Artifact {
  const targetId = nodeId ?? session.activeNodeId;
  const node = session.nodes[targetId];
  if (!node) throw new Error(`Unknown thought node: ${targetId}`);
  const artifact = {
    ...artifactInput,
    id: artifactInput.id || makeId("art"),
  } as Artifact;
  node.artifacts.push(artifact);
  const lastTutor = [...node.messages].reverse().find((m) => m.role === "tutor");
  if (lastTutor) {
    lastTutor.artifactIds = [...(lastTutor.artifactIds ?? []), artifact.id];
  }
  session.updatedAt = new Date().toISOString();
  return artifact;
}

export interface UpdateSkillMapInput {
  concepts?: Array<{
    id: string;
    title?: string;
    parentId?: string;
    level?: number;
    status?: ConceptStatus;
    evidenceDelta?: number;
    unpromptedRecallPassed?: boolean;
    notes?: string;
    addMisconception?: string;
    resolveMisconception?: string;
    reason?: string;
  }>;
  addDependencies?: DependencyEdge[];
  removeDependencies?: Array<{ from: string; to: string }>;
  focusConceptId?: string;
  phase?: TutorPhase;
  difficulty?: DifficultyMode;
  targetLevel?: 4 | 5;
}

export function updateSkillMap(
  session: TutorSession,
  input: UpdateSkillMapInput,
): CelebrationEvent[] {
  const celebrations: CelebrationEvent[] = [];
  const wasCompleted = session.phase === "completed";

  if (input.targetLevel) session.targetLevel = input.targetLevel;
  if (input.difficulty) session.difficulty = input.difficulty;
  if (input.phase) session.phase = input.phase;
  if (input.focusConceptId !== undefined) {
    session.focusConceptId = input.focusConceptId || undefined;
  }

  for (const patch of input.concepts ?? []) {
    let existing = session.concepts.find((c) => c.id === patch.id);
    if (!existing) {
      existing = {
        id: patch.id,
        title: patch.title?.trim() || patch.id,
        parentId: patch.parentId,
        level: clampLevel(patch.level ?? 0),
        status: patch.status ?? "unseen",
        evidenceCount: Math.max(0, patch.evidenceDelta ?? 0),
        unpromptedRecallPassed: Boolean(patch.unpromptedRecallPassed),
        notes: patch.notes,
        misconceptions: patch.addMisconception ? [patch.addMisconception.trim()] : [],
      };
      session.concepts.push(existing);
      continue;
    }

    const prevLevel = existing.level;
    if (patch.title) existing.title = patch.title.trim();
    if (patch.parentId !== undefined) existing.parentId = patch.parentId || undefined;
    if (patch.notes !== undefined) existing.notes = patch.notes;
    if (typeof patch.evidenceDelta === "number") {
      existing.evidenceCount = Math.max(0, existing.evidenceCount + patch.evidenceDelta);
    }
    if (typeof patch.unpromptedRecallPassed === "boolean") {
      existing.unpromptedRecallPassed = patch.unpromptedRecallPassed;
    }
    if (patch.addMisconception?.trim()) {
      const m = patch.addMisconception.trim();
      if (!existing.misconceptions.includes(m)) existing.misconceptions.push(m);
    }
    if (patch.resolveMisconception?.trim()) {
      const needle = patch.resolveMisconception.trim().toLowerCase();
      existing.misconceptions = existing.misconceptions.filter(
        (m) => !m.toLowerCase().includes(needle),
      );
    }

    if (typeof patch.level === "number") {
      const nextLevel = clampLevel(patch.level);
      existing.level = nextLevel;
      if (nextLevel > prevLevel) {
        session.streak += 1;
        if (session.streak > session.bestStreak) session.bestStreak = session.streak;
        celebrations.push({
          kind: nextLevel >= session.targetLevel ? "mastered" : "level_up",
          conceptId: existing.id,
          conceptTitle: existing.title,
          fromLevel: prevLevel,
          toLevel: nextLevel,
          reason: patch.reason,
        });
      } else if (nextLevel < prevLevel) {
        session.streak = 0;
        celebrations.push({
          kind: "level_down",
          conceptId: existing.id,
          conceptTitle: existing.title,
          fromLevel: prevLevel,
          toLevel: nextLevel,
          reason: patch.reason,
        });
      }
    }

    if (patch.status) {
      existing.status = patch.status;
    } else if (existing.level >= session.targetLevel) {
      existing.status = "mastered";
    } else if (existing.level > 0 && existing.status === "unseen") {
      existing.status = "active";
    }
  }

  for (const edge of input.addDependencies ?? []) {
    const dup = session.dependencies.some(
      (d) => d.from === edge.from && d.to === edge.to && d.kind === edge.kind,
    );
    if (!dup) session.dependencies.push({ ...edge });
  }

  for (const rem of input.removeDependencies ?? []) {
    session.dependencies = session.dependencies.filter(
      (d) => !(d.from === rem.from && d.to === rem.to),
    );
  }

  if (session.phase === "completed" && !wasCompleted) {
    celebrations.push({
      kind: "completed",
      reason: `Completed mastery course on ${session.topic}`,
    });
  }

  // Keep the active thought node's snapshot aligned with updates made on this turn.
  const active = session.nodes[session.activeNodeId];
  if (active) {
    active.skillSnapshot = snapshotConcepts(session.concepts);
    active.focusConceptId = session.focusConceptId;
    active.phase = session.phase;
  }

  session.updatedAt = new Date().toISOString();
  return celebrations;
}

export function findArtifactNode(
  session: TutorSession,
  artifactId: string,
): ThoughtNode | undefined {
  for (const node of Object.values(session.nodes)) {
    if (node.artifacts.some((a) => a.id === artifactId)) return node;
  }
  return undefined;
}

function unlinkArtifactFromMessages(node: ThoughtNode, artifactId: string): void {
  for (const msg of node.messages) {
    if (msg.artifactIds) {
      msg.artifactIds = msg.artifactIds.filter((id) => id !== artifactId);
      if (msg.artifactIds.length === 0) msg.artifactIds = undefined;
    }
  }
}

function linkArtifactToLastTutor(node: ThoughtNode, artifactId: string): void {
  const lastTutor = [...node.messages].reverse().find((m) => m.role === "tutor");
  if (lastTutor) {
    lastTutor.artifactIds = [...(lastTutor.artifactIds ?? []), artifactId];
  }
}

export function moveArtifact(
  session: TutorSession,
  artifactId: string,
  targetNodeId: string,
): { fromNodeId: string; toNodeId: string } | null {
  const source = findArtifactNode(session, artifactId);
  if (!source) return null;
  const target = session.nodes[targetNodeId];
  if (!target) throw new Error(`Unknown target thought node: ${targetNodeId}`);
  if (source.id === target.id) return { fromNodeId: source.id, toNodeId: target.id };

  const artifact = source.artifacts.find((a) => a.id === artifactId);
  if (!artifact) return null;
  source.artifacts = source.artifacts.filter((a) => a.id !== artifactId);
  unlinkArtifactFromMessages(source, artifactId);
  target.artifacts.push(artifact);
  linkArtifactToLastTutor(target, artifactId);
  session.updatedAt = new Date().toISOString();
  return { fromNodeId: source.id, toNodeId: target.id };
}

export function removeArtifact(session: TutorSession, artifactId: string): boolean {
  const source = findArtifactNode(session, artifactId);
  if (!source) return false;
  source.artifacts = source.artifacts.filter((a) => a.id !== artifactId);
  unlinkArtifactFromMessages(source, artifactId);
  session.updatedAt = new Date().toISOString();
  return true;
}

export function toggleSplitPoint(
  session: TutorSession,
  nodeId: string,
  isSplitPoint: boolean,
  reason?: string,
): ThoughtNode {
  const node = session.nodes[nodeId];
  if (!node) throw new Error(`Unknown thought node: ${nodeId}`);
  node.isSplitPoint = isSplitPoint;
  if (reason !== undefined) node.splitReason = reason.trim() || undefined;
  session.updatedAt = new Date().toISOString();
  return node;
}

export interface PivotInput {
  targetNodeId: string;
  branchName?: string;
  pivotPrompt?: string;
}

export function pivotFromNode(
  session: TutorSession,
  input: PivotInput,
): { branch: BranchInfo; node: ThoughtNode; ancestor: ThoughtNode } {
  const ancestor = session.nodes[input.targetNodeId];
  if (!ancestor) throw new Error(`Unknown thought node: ${input.targetNodeId}`);

  // Mark the ancestor as a split-point so the fork is highlighted on the mindmap.
  ancestor.isSplitPoint = true;
  if (!ancestor.splitReason) {
    ancestor.splitReason = input.pivotPrompt?.trim() || "Branched from here";
  }

  const now = new Date().toISOString();
  const branchCount = Object.keys(session.branches).length;
  const branchId = makeId("b");
  const branchName =
    input.branchName?.trim() || `Branch ${branchCount + 1}: ${ancestor.title.slice(0, 28)}`;

  // Restore exact skill state from the ancestor snapshot.
  restoreConceptsFromSnapshot(session.concepts, ancestor.skillSnapshot);
  session.focusConceptId = ancestor.focusConceptId;
  session.phase = ancestor.phase;
  session.streak = 0;

  const newNodeId = makeId("n");
  const reason = input.pivotPrompt?.trim() || `Pivoting from "${ancestor.title}"`;
  const messages: DialogMessage[] = [
    {
      id: makeId("m"),
      role: "system",
      content: `Pivoted back to "${ancestor.title}" -> ${branchName}`,
      timestamp: now,
    },
  ];
  if (input.pivotPrompt?.trim()) {
    messages.push({
      id: makeId("m"),
      role: "learner",
      content: input.pivotPrompt.trim(),
      timestamp: now,
    });
  }

  const newNode: ThoughtNode = {
    id: newNodeId,
    parentId: ancestor.id,
    branchId,
    timestamp: now,
    kind: "pivot",
    title: branchName,
    summary: reason,
    conceptId: ancestor.conceptId,
    isSplitPoint: false,
    messages,
    artifacts: [],
    skillSnapshot: snapshotConcepts(session.concepts),
    focusConceptId: session.focusConceptId,
    phase: session.phase,
  };

  const branch: BranchInfo = {
    id: branchId,
    name: branchName,
    colorIndex: branchCount % 6,
    createdAt: now,
    forkedFromNodeId: ancestor.id,
    headNodeId: newNodeId,
    pivotReason: reason,
  };

  session.branches[branchId] = branch;
  session.nodes[newNodeId] = newNode;
  session.activeBranchId = branchId;
  session.activeNodeId = newNodeId;
  session.updatedAt = now;

  return { branch, node: newNode, ancestor };
}

export function switchBranch(session: TutorSession, branchId: string): BranchInfo {
  const branch = session.branches[branchId];
  if (!branch) throw new Error(`Unknown branch: ${branchId}`);
  const head = session.nodes[branch.headNodeId];
  if (!head) throw new Error(`Missing head node for branch ${branchId}`);

  restoreConceptsFromSnapshot(session.concepts, head.skillSnapshot);
  session.focusConceptId = head.focusConceptId;
  session.phase = head.phase;
  session.activeBranchId = branchId;
  session.activeNodeId = head.id;
  session.updatedAt = new Date().toISOString();
  return branch;
}

export function summarizeSession(session: TutorSession): SessionSummary {
  return {
    id: session.id,
    topic: session.topic,
    phase: session.phase,
    overallPercent: overallPercent(session),
    conceptCount: session.concepts.length,
    branchCount: Object.keys(session.branches).length,
    nodeCount: Object.keys(session.nodes).length,
    updatedAt: session.updatedAt,
  };
}

export class SessionStore {
  private readonly dir: string;
  private readonly cache = new Map<string, TutorSession>();

  constructor(dir = defaultStoreDir()) {
    this.dir = dir;
    this.loadAll();
  }

  get directory(): string {
    return this.dir;
  }

  private filePath(id: string): string {
    const safe = id.replace(/[^a-zA-Z0-9_-]/g, "");
    return path.join(this.dir, `${safe}.json`);
  }

  loadAll(): void {
    this.cache.clear();
    if (!fs.existsSync(this.dir)) return;
    for (const entry of fs.readdirSync(this.dir)) {
      if (!entry.endsWith(".json")) continue;
      try {
        const raw = fs.readFileSync(path.join(this.dir, entry), "utf8");
        const parsed = JSON.parse(raw) as TutorSession;
        if (parsed && parsed.version === 1 && parsed.id && parsed.nodes) {
          this.cache.set(parsed.id, parsed);
        }
      } catch {
        // Ignore corrupt/partial files so one bad file never breaks startup.
      }
    }
  }

  get(id: string): TutorSession | undefined {
    return this.cache.get(id);
  }

  listSummaries(): SessionSummary[] {
    return [...this.cache.values()]
      .map(summarizeSession)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  save(session: TutorSession): void {
    this.cache.set(session.id, session);
    fs.mkdirSync(this.dir, { recursive: true });
    const target = this.filePath(session.id);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(session, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, target);
  }

  delete(id: string): boolean {
    const existed = this.cache.delete(id);
    const target = this.filePath(id);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
      return true;
    }
    return existed;
  }
}
