export type SkillLevel = 0 | 1 | 2 | 3 | 4 | 5;

export type ConceptStatus = "unseen" | "diagnostic" | "active" | "review" | "mastered";

export type DependencyKind = "prerequisite" | "builds_on" | "contrasts_with" | "applies_to";

export type TutorPhase = "diagnostic" | "teaching" | "review" | "assessment" | "completed";

export type DifficultyMode = "easier" | "normal" | "harder";

export type ThoughtKind =
  | "start"
  | "diagnostic"
  | "question"
  | "insight"
  | "explanation"
  | "misconception"
  | "decision"
  | "example"
  | "review"
  | "pivot"
  | "assessment";

export interface Concept {
  id: string;
  title: string;
  parentId?: string;
  level: SkillLevel;
  status: ConceptStatus;
  evidenceCount: number;
  unpromptedRecallPassed: boolean;
  notes?: string;
  misconceptions: string[];
}

export interface ConceptSnapshot {
  id: string;
  level: SkillLevel;
  status: ConceptStatus;
  evidenceCount: number;
  unpromptedRecallPassed: boolean;
  misconceptions: string[];
}

export interface DependencyEdge {
  from: string;
  to: string;
  kind: DependencyKind;
  label?: string;
}

export interface ChoiceChip {
  label: string;
  value?: string;
}

export interface SvgArtifact {
  id: string;
  type: "svg";
  title: string;
  caption?: string;
  svg: string;
}

export interface WidgetArtifact {
  id: string;
  type: "widget";
  title: string;
  caption?: string;
  html: string;
  height?: number;
}

export interface CodeArtifact {
  id: string;
  type: "code";
  title: string;
  caption?: string;
  language: string;
  code: string;
  expectedOutput?: string;
  revealPrompt?: string;
}

export interface ComparisonRow {
  aspect: string;
  left: string;
  right: string;
}

export interface ComparisonArtifact {
  id: string;
  type: "comparison";
  title: string;
  caption?: string;
  leftLabel: string;
  rightLabel: string;
  rows: ComparisonRow[];
}

export type Artifact = SvgArtifact | WidgetArtifact | CodeArtifact | ComparisonArtifact;

export type ArtifactInput =
  | (Omit<SvgArtifact, "id"> & { id?: string })
  | (Omit<WidgetArtifact, "id"> & { id?: string })
  | (Omit<CodeArtifact, "id"> & { id?: string })
  | (Omit<ComparisonArtifact, "id"> & { id?: string });

export interface DialogMessage {
  id: string;
  role: "tutor" | "learner" | "system";
  content: string;
  timestamp: string;
  choices?: ChoiceChip[];
  artifactIds?: string[];
}

export interface ThoughtNode {
  id: string;
  parentId: string | null;
  branchId: string;
  timestamp: string;
  kind: ThoughtKind;
  title: string;
  summary: string;
  conceptId?: string;
  isSplitPoint: boolean;
  splitReason?: string;
  messages: DialogMessage[];
  artifacts: Artifact[];
  skillSnapshot: ConceptSnapshot[];
  focusConceptId?: string;
  phase: TutorPhase;
}

export interface BranchInfo {
  id: string;
  name: string;
  colorIndex: number;
  createdAt: string;
  forkedFromNodeId: string | null;
  headNodeId: string;
  pivotReason?: string;
}

export interface TutorSession {
  version: 1;
  id: string;
  topic: string;
  createdAt: string;
  updatedAt: string;
  phase: TutorPhase;
  targetLevel: 4 | 5;
  difficulty: DifficultyMode;
  streak: number;
  bestStreak: number;
  focusConceptId?: string;
  concepts: Concept[];
  dependencies: DependencyEdge[];
  nodes: Record<string, ThoughtNode>;
  rootNodeId: string;
  branches: Record<string, BranchInfo>;
  activeBranchId: string;
  activeNodeId: string;
}

export interface SessionSummary {
  id: string;
  topic: string;
  phase: TutorPhase;
  overallPercent: number;
  conceptCount: number;
  branchCount: number;
  nodeCount: number;
  updatedAt: string;
}

export interface AgentActivity {
  state: "idle" | "thinking" | "tool";
  detail?: string;
  since?: string;
}

export interface CelebrationEvent {
  kind: "level_up" | "level_down" | "mastered" | "completed";
  conceptId?: string;
  conceptTitle?: string;
  fromLevel?: SkillLevel;
  toLevel?: SkillLevel;
  reason?: string;
}

export type SseEvent =
  | {
      type: "state";
      session: TutorSession | null;
      sessions: SessionSummary[];
      agent: AgentActivity;
    }
  | { type: "agent_status"; agent: AgentActivity }
  | { type: "celebration"; event: CelebrationEvent }
  | { type: "pivot"; branchId: string; fromNodeId: string; newNodeId: string }
  | { type: "notice"; level: "info" | "warn" | "error"; text: string };
