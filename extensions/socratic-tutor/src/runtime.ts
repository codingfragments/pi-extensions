import {
  type QuickCommand,
  formatFocusConcept,
  formatLearnerReply,
  formatPivotMessage,
  formatQuickCommand,
  formatStartSessionPrompt,
  formatSwitchBranchMessage,
} from "./bridge.ts";
import { openInBrowser } from "./open.ts";
import { type ServerHandle, startTutorServer } from "./server.ts";
import {
  type AddTutorTurnInput,
  type CreateSessionInput,
  type PivotInput,
  SessionStore,
  type UpdateSkillMapInput,
  addLearnerReply,
  addTutorTurn,
  attachArtifact,
  clampLevel,
  createSession,
  exportSaveState,
  findArtifactNode,
  moveArtifact,
  parseSaveState,
  pivotFromNode,
  removeArtifact,
  renderAsciiSkillMap,
  slugify,
  snapshotConcepts,
  switchBranch,
  toggleSplitPoint,
  updateSkillMap,
} from "./store.ts";
import type {
  AgentActivity,
  Artifact,
  ArtifactInput,
  CelebrationEvent,
  SessionSummary,
  SseEvent,
  ThoughtNode,
  TutorSession,
} from "./types.ts";

export interface PiSender {
  sendUserMessage: (content: string, options?: { deliverAs?: "steer" | "followUp" }) => void;
  appendEntry?: (customType: string, data?: unknown) => void;
}

export const ACTIVE_SESSION_ENTRY = "socratic-tutor-active";

export class TutorRuntime {
  readonly store: SessionStore;
  private readonly sender?: PiSender;
  private activeSessionId: string | null = null;
  private server: ServerHandle | null = null;
  private readonly listeners = new Set<(event: SseEvent) => void>();
  private agent: AgentActivity = { state: "idle" };
  private statusListeners = new Set<() => void>();

  constructor(opts?: { storeDir?: string; sender?: PiSender }) {
    this.store = new SessionStore(opts?.storeDir);
    this.sender = opts?.sender;
  }

  subscribe(fn: (event: SseEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onStatusChange(fn: () => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  private emit(event: SseEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // One misbehaving listener must not break others.
      }
    }
  }

  private notifyStatus(): void {
    for (const fn of this.statusListeners) {
      try {
        fn();
      } catch {
        // Ignore status callback errors.
      }
    }
  }

  private broadcastState(): void {
    this.emit({
      type: "state",
      session: this.getActiveSession(),
      sessions: this.listSessions(),
      agent: this.agent,
    });
    this.notifyStatus();
  }

  getActiveSession(): TutorSession | null {
    if (!this.activeSessionId) return null;
    return this.store.get(this.activeSessionId) ?? null;
  }

  getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  listSessions(): SessionSummary[] {
    return this.store.listSummaries();
  }

  getAgentActivity(): AgentActivity {
    return this.agent;
  }

  setAgentActivity(activity: AgentActivity): void {
    this.agent = activity;
    this.emit({ type: "agent_status", agent: activity });
    this.notifyStatus();
  }

  getServerUrl(): string | null {
    return this.server?.url ?? null;
  }

  isServerRunning(): boolean {
    return this.server !== null;
  }

  async ensureServer(opts?: { port?: number; open?: boolean; token?: string }): Promise<string> {
    if (!this.server) {
      this.server = await startTutorServer({
        runtime: this,
        port: opts?.port ?? 48720,
        token: opts?.token,
      });
      this.notifyStatus();
    }
    if (opts?.open) {
      openInBrowser(this.server.url);
    }
    return this.server.url;
  }

  async stopServer(): Promise<void> {
    if (!this.server) return;
    const handle = this.server;
    this.server = null;
    await handle.close();
    this.notifyStatus();
  }

  private persistActivePointer(sessionId: string | null): void {
    if (this.sender?.appendEntry) {
      this.sender.appendEntry(ACTIVE_SESSION_ENTRY, { sessionId });
    }
  }

  selectSession(sessionId: string): TutorSession {
    const found = this.store.get(sessionId);
    if (!found) throw new Error(`Unknown tutoring session: ${sessionId}`);
    this.activeSessionId = found.id;
    this.persistActivePointer(found.id);
    this.broadcastState();
    return found;
  }

  restoreSessionPointer(sessionId: string | null): void {
    if (sessionId && this.store.get(sessionId)) {
      this.activeSessionId = sessionId;
      this.notifyStatus();
    }
  }

  startSession(input: CreateSessionInput): TutorSession {
    const existing = this.getActiveSession();
    const existingRoot = existing?.nodes[existing.rootNodeId];
    const isEmptyShell =
      existing !== null &&
      existing.concepts.length === 0 &&
      Object.keys(existing.nodes).length === 1 &&
      existingRoot !== undefined &&
      existingRoot.messages.length === 0 &&
      existingRoot.artifacts.length === 0;

    if (isEmptyShell && existing && existingRoot) {
      const now = new Date().toISOString();
      existing.topic = input.topic.trim();
      existing.targetLevel = input.targetLevel ?? existing.targetLevel;
      existing.concepts = (input.concepts ?? []).map((c, idx) => ({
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
      existing.dependencies = (input.dependencies ?? []).map((d) => ({ ...d }));
      existingRoot.title = existing.topic;
      existingRoot.summary =
        input.openingSummary?.trim() || `Started Socratic session on ${existing.topic}.`;
      existingRoot.skillSnapshot = snapshotConcepts(existing.concepts);
      existing.updatedAt = now;
      this.store.save(existing);
      this.broadcastState();
      return existing;
    }

    const session = createSession(input);
    this.store.save(session);
    this.activeSessionId = session.id;
    this.persistActivePointer(session.id);
    this.broadcastState();
    return session;
  }

  startSessionFromUi(topic: string, targetLevel: 4 | 5 = 4): TutorSession {
    const clean = topic.trim();
    if (!clean) throw new Error("Topic is required");
    const session = this.startSession({ topic: clean, targetLevel });
    this.sendToPi(formatStartSessionPrompt(clean, targetLevel));
    return session;
  }

  deleteSession(sessionId: string): boolean {
    const deleted = this.store.delete(sessionId);
    if (this.activeSessionId === sessionId) {
      const next = this.store.listSummaries()[0];
      this.activeSessionId = next?.id ?? null;
      this.persistActivePointer(this.activeSessionId);
    }
    this.broadcastState();
    return deleted;
  }

  importStateBlock(raw: string): TutorSession {
    const parsed = parseSaveState(raw);
    if (!parsed) throw new Error("Could not parse saved state block (missing 'topic:').");
    const session = createSession({
      topic: parsed.topic,
      targetLevel: parsed.targetLevel ?? 4,
      concepts: parsed.concepts.map((c) => ({
        id: c.id,
        title: c.title,
        level: c.level,
        status: c.status,
      })),
      dependencies: parsed.dependencies,
      openingSummary: "Resumed from saved state block.",
    });
    if (parsed.phase) session.phase = parsed.phase;
    if (parsed.difficulty) session.difficulty = parsed.difficulty;
    const focus = parsed.concepts.find((c) => c.focus);
    if (focus) session.focusConceptId = focus.id;
    for (const c of parsed.concepts) {
      const target = session.concepts.find((x) => x.id === c.id);
      if (target) target.misconceptions = [...c.misconceptions];
    }
    const root = session.nodes[session.rootNodeId];
    if (root) {
      root.focusConceptId = session.focusConceptId;
      root.phase = session.phase;
    }
    this.store.save(session);
    this.activeSessionId = session.id;
    this.persistActivePointer(session.id);
    this.broadcastState();
    return session;
  }

  exportCurrentState(): { text: string; ascii: string } {
    const session = this.requireActive();
    return {
      text: exportSaveState(session),
      ascii: renderAsciiSkillMap(session),
    };
  }

  recordTutorTurn(input: AddTutorTurnInput): ThoughtNode {
    const session = this.requireActive();
    const node = addTutorTurn(session, input);
    this.store.save(session);
    this.broadcastState();
    return node;
  }

  recordVisual(artifact: ArtifactInput, nodeId?: string): Artifact {
    const session = this.requireActive();
    const added = attachArtifact(session, artifact, nodeId);
    this.store.save(session);
    this.broadcastState();
    return added;
  }

  moveArtifactById(
    artifactId: string,
    targetNodeId: string,
  ): { artifactId: string; fromNodeId: string; toNodeId: string } {
    const session = this.requireActive();
    if (!findArtifactNode(session, artifactId)) {
      throw new Error(`Unknown artifact: ${artifactId}`);
    }
    const moved = moveArtifact(session, artifactId, targetNodeId);
    if (!moved) throw new Error(`Could not move artifact ${artifactId}`);
    this.store.save(session);
    this.broadcastState();
    return { artifactId, ...moved };
  }

  removeArtifactById(artifactId: string): boolean {
    const session = this.requireActive();
    const removed = removeArtifact(session, artifactId);
    if (removed) {
      this.store.save(session);
      this.broadcastState();
    }
    return removed;
  }

  applyMapUpdate(input: UpdateSkillMapInput): CelebrationEvent[] {
    const session = this.requireActive();
    const events = updateSkillMap(session, input);
    this.store.save(session);
    this.broadcastState();
    for (const event of events) {
      this.emit({ type: "celebration", event });
    }
    return events;
  }

  handleLearnerReply(text: string): void {
    const session = this.requireActive();
    const clean = text.trim();
    if (!clean) throw new Error("Reply cannot be empty");
    addLearnerReply(session, clean, "learner");
    this.store.save(session);
    this.broadcastState();
    this.sendToPi(formatLearnerReply(session, clean));
  }

  handleQuickCommand(command: QuickCommand, extra?: string): void {
    const session = this.requireActive();
    const labelMap: Record<QuickCommand, string> = {
      progress: "show progress",
      harder: "harder",
      easier: "easier",
      just_tell_me: "just tell me",
      save_state: "save state",
      review: "spaced review",
    };
    if (command === "harder") session.difficulty = "harder";
    if (command === "easier") session.difficulty = "easier";
    addLearnerReply(session, labelMap[command], "system");
    this.store.save(session);
    this.broadcastState();
    this.sendToPi(formatQuickCommand(session, command, extra));
  }

  handleFocusConcept(conceptId: string): void {
    const session = this.requireActive();
    const concept = session.concepts.find((c) => c.id === conceptId);
    if (!concept) throw new Error(`Unknown concept: ${conceptId}`);
    session.focusConceptId = concept.id;
    addLearnerReply(session, `Focus shifted to "${concept.title}"`, "system");
    this.store.save(session);
    this.broadcastState();
    this.sendToPi(formatFocusConcept(session, concept.id));
  }

  handleToggleSplitPoint(nodeId: string, isSplitPoint: boolean, reason?: string): ThoughtNode {
    const session = this.requireActive();
    const node = toggleSplitPoint(session, nodeId, isSplitPoint, reason);
    this.store.save(session);
    this.broadcastState();
    return node;
  }

  handlePivot(input: PivotInput): { branchId: string; newNodeId: string } {
    const session = this.requireActive();
    const { branch, node, ancestor } = pivotFromNode(session, input);
    this.store.save(session);
    this.emit({
      type: "pivot",
      branchId: branch.id,
      fromNodeId: ancestor.id,
      newNodeId: node.id,
    });
    this.broadcastState();
    this.sendToPi(formatPivotMessage(session, ancestor.id, branch.name, input.pivotPrompt));
    return { branchId: branch.id, newNodeId: node.id };
  }

  handleSwitchBranch(branchId: string): void {
    const session = this.requireActive();
    switchBranch(session, branchId);
    this.store.save(session);
    this.broadcastState();
    this.sendToPi(formatSwitchBranchMessage(session, branchId));
  }

  private requireActive(): TutorSession {
    const session = this.getActiveSession();
    if (!session) throw new Error("No active tutoring session. Start one first.");
    return session;
  }

  private sendToPi(message: string): void {
    if (!this.sender) return;
    try {
      this.sender.sendUserMessage(message, { deliverAs: "followUp" });
    } catch {
      // If session is idle or doesn't accept deliverAs, fall back cleanly.
      try {
        this.sender.sendUserMessage(message);
      } catch {
        this.emit({
          type: "notice",
          level: "warn",
          text: "Could not deliver message to Pi session — check the terminal.",
        });
      }
    }
  }

  async shutdown(): Promise<void> {
    await this.stopServer();
    this.listeners.clear();
    this.statusListeners.clear();
  }
}
