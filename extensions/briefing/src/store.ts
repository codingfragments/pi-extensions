import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type AttachmentPayload,
  MAX_ATTACHMENT_BYTES,
  MAX_SNAPSHOT_BYTES,
  MAX_TOTAL_ATTACHMENTS_BYTES,
  bindAttachmentUrls,
  isPngBuffer,
  isValidAttachmentName,
  isValidSnapshotName,
} from "./attachments.ts";
import { ACTIVE_TTL_MS, FINISHED_TTL_MS } from "./config.ts";
import {
  type AnnotationContext,
  type BriefingFeedback,
  type BriefingOutcome,
  type BriefingSpec,
  type BriefingStatus,
  type BriefingSummary,
  type DecisionTreeEdge,
  type DecisionTreeNodeState,
  type DecisionTreeState,
  ValidationError,
  type VisualMarkupItem,
  collectExpectedQuestions,
  emptyFeedbackFor,
  validateBriefingSpec,
  validateFeedbackSubmission,
} from "./schema.ts";
import { initDecisionTreeState } from "./tree-expander.ts";

export type DraftAnnotation = {
  id: string;
  location: string;
  sectionIndex?: number;
  region?: string;
  elementId?: string;
  startOffset?: number;
  endOffset?: number;
  prefix?: string;
  suffix?: string;
  quote: string;
  comment: string;
  target?: Record<string, string>;
  context?: AnnotationContext;
  updatedAt: number;
  deleted?: boolean;
};

export type DraftVisualMarkup = {
  mediaKey: string;
  location: string;
  sectionIndex?: number;
  mediaKind: "image" | "mermaid";
  sourceAlt?: string;
  sourceSrc?: string;
  mermaidSource?: string;
  annotatedImageName?: string;
  annotatedImageUrl?: string;
  items: VisualMarkupItem[];
  updatedAt: number;
  deleted?: boolean;
};

export type DraftNote = {
  id: string;
  text: string;
  updatedAt: number;
  deleted?: boolean;
};

export type DraftAnswer = {
  selected: string[];
  answer: string;
  updatedAt: number;
};

export type BriefingDraft = {
  revision: number;
  step?: number;
  answers: Record<string, DraftAnswer>;
  annotations: DraftAnnotation[];
  notes: DraftNote[];
  markups?: Record<string, DraftVisualMarkup>;
  decisionTree?: DecisionTreeState;
  composerDraft?: string;
};

export type StoredBriefing = {
  version: 1;
  id: string;
  spec: BriefingSpec;
  status: BriefingStatus;
  sessionId?: string;
  harness?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  draft: BriefingDraft;
  feedback?: BriefingFeedback;
};

export type BriefingEvent = {
  type: "created" | "completed" | "cancelled" | "expired";
  briefingId: string;
  sessionId?: string;
  harness?: string;
  status: BriefingStatus;
  title: string;
  feedback?: BriefingFeedback;
};

type Listener = (event: BriefingEvent) => void;

const BRIEFING_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

export function isValidBriefingId(id: string): boolean {
  return BRIEFING_ID_RE.test(id);
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on filesystems without POSIX perms.
  }
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  const serialized = JSON.stringify(data, null, 2);
  writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, filePath);
}

function emptyDraft(): BriefingDraft {
  return { revision: 0, step: 0, answers: {}, annotations: [], notes: [], markups: {} };
}

function mergeDecisionTrees(
  current: DecisionTreeState | undefined,
  incoming: DecisionTreeState | undefined,
): DecisionTreeState | undefined {
  if (!current && !incoming) return undefined;
  if (!current) return incoming;
  if (!incoming) return current;

  const nodes: Record<string, DecisionTreeNodeState> = { ...current.nodes };
  for (const [id, node] of Object.entries(incoming.nodes || {})) {
    if (!node || typeof node !== "object") continue;
    const prev = nodes[id];
    if (!prev || (node.updatedAt || 0) >= (prev.updatedAt || 0)) {
      nodes[id] = { ...node };
    }
  }

  const edgeKey = (e: DecisionTreeEdge) => `${e.from}->${e.to}`;
  const edgeMap = new Map<string, DecisionTreeEdge>();
  for (const e of current.edges || []) edgeMap.set(edgeKey(e), e);
  for (const e of incoming.edges || []) edgeMap.set(edgeKey(e), e);

  const incomingNewer = (incoming.updatedAt || 0) >= (current.updatedAt || 0);
  const activeCandidate = incomingNewer ? incoming.activeNodeId : current.activeNodeId;
  const activeNodeId = nodes[activeCandidate] ? activeCandidate : current.activeNodeId;
  const synthesis = incomingNewer
    ? (incoming.synthesis ?? current.synthesis)
    : (current.synthesis ?? incoming.synthesis);

  return {
    activeNodeId,
    nodes,
    edges: Array.from(edgeMap.values()),
    ...(synthesis ? { synthesis } : {}),
    updatedAt: Math.max(current.updatedAt || 0, incoming.updatedAt || 0),
  };
}

export function mergeDrafts(
  current: BriefingDraft,
  incoming: Partial<BriefingDraft>,
): BriefingDraft {
  const answers: Record<string, DraftAnswer> = { ...current.answers };
  if (incoming.answers && typeof incoming.answers === "object") {
    for (const [key, val] of Object.entries(incoming.answers)) {
      if (!val || typeof val !== "object") continue;
      const prev = answers[key];
      const nextTs = typeof val.updatedAt === "number" ? val.updatedAt : Date.now();
      if (!prev || nextTs >= prev.updatedAt) {
        answers[key] = {
          selected: Array.isArray(val.selected)
            ? val.selected.filter((s): s is string => typeof s === "string")
            : [],
          answer: typeof val.answer === "string" ? val.answer : "",
          updatedAt: nextTs,
        };
      }
    }
  }

  const annMap = new Map<string, DraftAnnotation>();
  for (const a of current.annotations) annMap.set(a.id, a);
  if (Array.isArray(incoming.annotations)) {
    for (const a of incoming.annotations) {
      if (!a || typeof a !== "object" || typeof a.id !== "string") continue;
      const prev = annMap.get(a.id);
      const nextTs = typeof a.updatedAt === "number" ? a.updatedAt : Date.now();
      if (!prev || nextTs >= prev.updatedAt) {
        annMap.set(a.id, { ...a, updatedAt: nextTs });
      }
    }
  }

  const noteMap = new Map<string, DraftNote>();
  for (const n of current.notes) noteMap.set(n.id, n);
  if (Array.isArray(incoming.notes)) {
    for (const n of incoming.notes) {
      if (!n || typeof n !== "object" || typeof n.id !== "string") continue;
      const prev = noteMap.get(n.id);
      const nextTs = typeof n.updatedAt === "number" ? n.updatedAt : Date.now();
      if (!prev || nextTs >= prev.updatedAt) {
        noteMap.set(n.id, {
          id: n.id,
          text: typeof n.text === "string" ? n.text : "",
          updatedAt: nextTs,
          ...(n.deleted ? { deleted: true } : {}),
        });
      }
    }
  }

  const markups: Record<string, DraftVisualMarkup> = { ...(current.markups ?? {}) };
  if (incoming.markups && typeof incoming.markups === "object") {
    for (const [key, val] of Object.entries(incoming.markups)) {
      if (!val || typeof val !== "object") continue;
      const prev = markups[key];
      const nextTs = typeof val.updatedAt === "number" ? val.updatedAt : Date.now();
      if (!prev || nextTs >= prev.updatedAt) {
        markups[key] = { ...val, mediaKey: key, updatedAt: nextTs };
      }
    }
  }

  const decisionTree = mergeDecisionTrees(current.decisionTree, incoming.decisionTree);

  return {
    revision: current.revision + 1,
    step: typeof incoming.step === "number" && incoming.step >= 0 ? incoming.step : current.step,
    answers,
    annotations: Array.from(annMap.values()),
    notes: Array.from(noteMap.values()),
    markups,
    ...(decisionTree ? { decisionTree } : {}),
    ...(typeof incoming.composerDraft === "string"
      ? { composerDraft: incoming.composerDraft }
      : {}),
  };
}

export class DraftConflictError extends Error {
  readonly draft: BriefingDraft;
  constructor(draft: BriefingDraft) {
    super(`Draft revision conflict (current revision ${draft.revision})`);
    this.name = "DraftConflictError";
    this.draft = draft;
  }
}

export class BriefingStore {
  readonly stateDir: string;
  readonly briefingsDir: string;
  readonly mediaDir: string;
  private readonly records = new Map<string, StoredBriefing>();
  private readonly listeners = new Set<Listener>();
  private readonly activeTtlMs: number;
  private readonly finishedTtlMs: number;

  constructor(stateDir: string, options: { activeTtlMs?: number; finishedTtlMs?: number } = {}) {
    this.stateDir = stateDir;
    this.briefingsDir = join(stateDir, "briefings");
    this.mediaDir = join(stateDir, "media");
    this.activeTtlMs = options.activeTtlMs ?? ACTIVE_TTL_MS;
    this.finishedTtlMs = options.finishedTtlMs ?? FINISHED_TTL_MS;

    ensurePrivateDir(this.stateDir);
    ensurePrivateDir(this.briefingsDir);
    ensurePrivateDir(this.mediaDir);
    this.loadAll();
    this.sweep();
  }

  private recordPath(id: string): string {
    return join(this.briefingsDir, `${id}.json`);
  }

  private loadAll(): void {
    if (!existsSync(this.briefingsDir)) return;
    for (const file of readdirSync(this.briefingsDir)) {
      if (!file.endsWith(".json")) continue;
      const fullPath = join(this.briefingsDir, file);
      try {
        const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as StoredBriefing;
        if (
          parsed &&
          typeof parsed.id === "string" &&
          isValidBriefingId(parsed.id) &&
          parsed.spec
        ) {
          this.records.set(parsed.id, parsed);
        }
      } catch {
        // Ignore corrupted/partial leftover files.
      }
    }
  }

  private emit(event: BriefingEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never let one subscriber break others.
      }
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  create(
    rawSpec: unknown,
    meta: { sessionId?: string; harness?: string; attachments?: AttachmentPayload[] } = {},
  ): StoredBriefing {
    const validated = validateBriefingSpec(rawSpec);
    const id = randomBytes(16).toString("base64url");
    const spec = bindAttachmentUrls(validated, id);

    const attachments = meta.attachments ?? [];
    if (attachments.length > 0) {
      let totalBytes = 0;
      const dir = join(this.mediaDir, id);
      ensurePrivateDir(dir);
      for (const att of attachments) {
        if (!isValidAttachmentName(att.name)) {
          throw new Error(`Invalid attachment name: ${JSON.stringify(att.name)}`);
        }
        const buf = Buffer.from(att.base64, "base64");
        if (buf.length > MAX_ATTACHMENT_BYTES) {
          throw new Error(`Attachment ${att.name} exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
        }
        totalBytes += buf.length;
        if (totalBytes > MAX_TOTAL_ATTACHMENTS_BYTES) {
          throw new Error(`Total attachments exceed ${MAX_TOTAL_ATTACHMENTS_BYTES} bytes`);
        }
        writeFileSync(join(dir, att.name), buf, { mode: 0o600 });
      }
    }

    const now = Date.now();
    const initialDraft = emptyDraft();
    if (spec.decisionTree) {
      initialDraft.decisionTree = initDecisionTreeState(spec.decisionTree);
    }
    const record: StoredBriefing = {
      version: 1,
      id,
      spec,
      status: "active",
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(meta.harness ? { harness: meta.harness } : {}),
      createdAt: now,
      updatedAt: now,
      draft: initialDraft,
    };

    // Persist before updating memory and waking listeners.
    atomicWriteJson(this.recordPath(id), record);
    this.records.set(id, record);
    this.emit({
      type: "created",
      briefingId: id,
      sessionId: record.sessionId,
      harness: record.harness,
      status: "active",
      title: record.spec.title,
    });
    return record;
  }

  get(id: string): StoredBriefing | undefined {
    if (!isValidBriefingId(id)) return undefined;
    return this.records.get(id);
  }

  getAttachmentPath(id: string, name: string): string | undefined {
    if (!isValidBriefingId(id) || !isValidAttachmentName(name)) return undefined;
    const filePath = join(this.mediaDir, id, name);
    return existsSync(filePath) ? filePath : undefined;
  }

  list(filter: { sessionId?: string; status?: BriefingStatus } = {}): StoredBriefing[] {
    const items = Array.from(this.records.values()).filter((rec) => {
      if (filter.sessionId && rec.sessionId !== filter.sessionId) return false;
      if (filter.status && rec.status !== filter.status) return false;
      return true;
    });
    items.sort((a, b) => b.createdAt - a.createdAt);
    return items;
  }

  activeCount(): number {
    let count = 0;
    for (const rec of this.records.values()) {
      if (rec.status === "active") count += 1;
    }
    return count;
  }

  toSummary(rec: StoredBriefing, origin: string): BriefingSummary {
    return {
      briefingId: rec.id,
      title: rec.spec.title,
      goal: rec.spec.goal,
      status: rec.status,
      url: `${origin}/briefing/${rec.id}`,
      ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
      ...(rec.harness ? { harness: rec.harness } : {}),
      chunkCount: rec.spec.chunks.length,
      questionCount: collectExpectedQuestions(rec.spec).length,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      ...(rec.finishedAt ? { finishedAt: rec.finishedAt } : {}),
    };
  }

  outcomeFor(rec: StoredBriefing, origin?: string): BriefingOutcome {
    const url = origin ? `${origin}/briefing/${rec.id}` : undefined;
    if (rec.status === "active") {
      return { briefingId: rec.id, status: "pending", ...(url ? { url } : {}) };
    }
    const feedback = rec.feedback ?? emptyFeedbackFor(rec.spec);
    if (rec.status === "completed") {
      return { briefingId: rec.id, status: "completed", feedback, ...(url ? { url } : {}) };
    }
    return { briefingId: rec.id, status: "cancelled", feedback, ...(url ? { url } : {}) };
  }

  saveDraft(id: string, incoming: Partial<BriefingDraft>): BriefingDraft {
    const rec = this.get(id);
    if (!rec) throw new Error(`Briefing not found: ${id}`);
    if (rec.status !== "active") {
      throw new Error(`Briefing ${id} is already ${rec.status}`);
    }
    const merged = mergeDrafts(rec.draft, incoming);
    const updated: StoredBriefing = {
      ...rec,
      draft: merged,
      updatedAt: Date.now(),
    };
    atomicWriteJson(this.recordPath(id), updated);
    this.records.set(id, updated);
    return merged;
  }

  updateDecisionTree(
    id: string,
    tree: DecisionTreeState,
  ): { draft: BriefingDraft; tree: DecisionTreeState } {
    const rec = this.get(id);
    if (!rec) throw new Error(`Briefing not found: ${id}`);
    if (rec.status !== "active") {
      throw new Error(`Briefing ${id} is already ${rec.status}`);
    }
    const nextDraft: BriefingDraft = {
      ...rec.draft,
      revision: rec.draft.revision + 1,
      decisionTree: tree,
    };
    const updated: StoredBriefing = {
      ...rec,
      draft: nextDraft,
      updatedAt: Date.now(),
    };
    atomicWriteJson(this.recordPath(id), updated);
    this.records.set(id, updated);
    return { draft: nextDraft, tree };
  }

  saveSnapshot(id: string, pngBuffer: Buffer): { name: string; diskPath: string } {
    const rec = this.get(id);
    if (!rec) throw new Error(`Briefing not found: ${id}`);
    if (rec.status !== "active") {
      throw new Error(`Briefing ${id} is already ${rec.status}`);
    }
    if (pngBuffer.length === 0 || pngBuffer.length > MAX_SNAPSHOT_BYTES) {
      throw new ValidationError(
        `Snapshot size ${pngBuffer.length} bytes must be between 1 and ${MAX_SNAPSHOT_BYTES} bytes`,
      );
    }
    if (!isPngBuffer(pngBuffer)) {
      throw new ValidationError("Snapshot payload must be a valid PNG image");
    }
    const hash = createHash("sha256").update(pngBuffer).digest("hex").slice(0, 16);
    const name = `annotated-${hash}.png`;
    const dir = join(this.mediaDir, id);
    ensurePrivateDir(dir);
    const diskPath = join(dir, name);
    writeFileSync(diskPath, pngBuffer, { mode: 0o600 });
    return { name, diskPath };
  }

  complete(
    id: string,
    rawSubmission: unknown,
    origin?: string,
    expectedRevision?: number,
  ): StoredBriefing {
    const rec = this.get(id);
    if (!rec) throw new Error(`Briefing not found: ${id}`);
    if (rec.status !== "active") {
      throw new Error(`Briefing ${id} is already ${rec.status}`);
    }
    if (expectedRevision !== undefined && rec.draft.revision !== expectedRevision) {
      throw new DraftConflictError(rec.draft);
    }
    const feedback = validateFeedbackSubmission(rec.spec, rawSubmission, {
      resolveSnapshot: (name) => {
        if (!isValidSnapshotName(name)) return undefined;
        const diskPath = this.getAttachmentPath(id, name);
        if (!diskPath) return undefined;
        return {
          path: diskPath,
          ...(origin
            ? {
                url: `${origin}/briefing/${encodeURIComponent(id)}/media/${encodeURIComponent(name)}`,
              }
            : {}),
        };
      },
    });
    const now = Date.now();
    const updated: StoredBriefing = {
      ...rec,
      status: "completed",
      feedback,
      updatedAt: now,
      finishedAt: now,
    };
    // Persist before mutating memory & waking waiters/SSE.
    atomicWriteJson(this.recordPath(id), updated);
    this.records.set(id, updated);
    this.emit({
      type: "completed",
      briefingId: id,
      sessionId: updated.sessionId,
      harness: updated.harness,
      status: "completed",
      title: updated.spec.title,
      feedback,
    });
    return updated;
  }

  cancel(id: string): StoredBriefing {
    const rec = this.get(id);
    if (!rec) throw new Error(`Briefing not found: ${id}`);
    if (rec.status !== "active") return rec;
    const feedback = emptyFeedbackFor(rec.spec);
    const now = Date.now();
    const updated: StoredBriefing = {
      ...rec,
      status: "cancelled",
      feedback,
      updatedAt: now,
      finishedAt: now,
    };
    atomicWriteJson(this.recordPath(id), updated);
    this.records.set(id, updated);
    this.emit({
      type: "cancelled",
      briefingId: id,
      sessionId: updated.sessionId,
      harness: updated.harness,
      status: "cancelled",
      title: updated.spec.title,
      feedback,
    });
    return updated;
  }

  wait(
    id: string,
    timeoutMs: number,
    options: { origin?: string; signal?: AbortSignal } = {},
  ): Promise<BriefingOutcome> {
    const rec = this.get(id);
    if (!rec) return Promise.reject(new Error(`Briefing not found: ${id}`));
    if (rec.status !== "active") {
      return Promise.resolve(this.outcomeFor(rec, options.origin));
    }
    if (timeoutMs <= 0) {
      return Promise.resolve(this.outcomeFor(rec, options.origin));
    }
    return new Promise<BriefingOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: BriefingOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsub();
        options.signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const onAbort = () => {
        const current = this.get(id);
        finish(
          current
            ? this.outcomeFor(current, options.origin)
            : { briefingId: id, status: "pending" },
        );
      };
      const unsub = this.subscribe((ev) => {
        if (ev.briefingId !== id) return;
        if (ev.type === "completed" || ev.type === "cancelled") {
          const current = this.get(id);
          if (current) finish(this.outcomeFor(current, options.origin));
        } else if (ev.type === "expired") {
          finish({
            briefingId: id,
            status: "cancelled",
            feedback: emptyFeedbackFor(rec.spec),
            ...(options.origin ? { url: `${options.origin}/briefing/${id}` } : {}),
          });
        }
      });
      const timer = setTimeout(() => {
        const current = this.get(id);
        finish(
          current
            ? this.outcomeFor(current, options.origin)
            : { briefingId: id, status: "pending" },
        );
      }, timeoutMs);
      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  sweep(now = Date.now()): number {
    let removed = 0;
    for (const [id, rec] of this.records.entries()) {
      const expired =
        rec.finishedAt !== undefined
          ? now - rec.finishedAt >= this.finishedTtlMs
          : now - rec.createdAt >= this.activeTtlMs;
      if (!expired) continue;
      const wasActive = rec.status === "active";
      this.records.delete(id);
      rmSync(this.recordPath(id), { force: true });
      rmSync(join(this.mediaDir, id), { recursive: true, force: true });
      removed += 1;
      if (wasActive) {
        this.emit({
          type: "expired",
          briefingId: id,
          sessionId: rec.sessionId,
          harness: rec.harness,
          status: "cancelled",
          title: rec.spec.title,
        });
      }
    }
    // Remove orphaned media folders
    if (existsSync(this.mediaDir)) {
      for (const dir of readdirSync(this.mediaDir)) {
        if (!this.records.has(dir)) {
          rmSync(join(this.mediaDir, dir), { recursive: true, force: true });
        }
      }
    }
    return removed;
  }
}
