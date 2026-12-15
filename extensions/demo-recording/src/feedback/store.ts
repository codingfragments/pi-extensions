/**
 * Global embedded contextual feedback backlog (modeled after Yarvis).
 *
 * Stored under `<root>/feedback/`:
 *   - `items.json`                     atomic JSON store `{ nextId, items }`
 *   - `.lock`                          cross-process advisory lock for read-modify-write
 *   - `shots/shot-*.{png,jpg,webp}`    optional attached screenshots
 *
 * Lives at the demo-recording root (outside any single project) so feedback
 * collected across real runs survives project switching, archiving, and
 * deletion, while every item records the active project, screen, and context.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const VALID_KINDS = ["feature", "bug", "polish", "idea"] as const;
export const VALID_STATUSES = ["new", "approved", "in_progress", "shipped", "dismissed"] as const;
export const VALID_PRIORITIES = ["low", "normal", "high"] as const;

export type FeedbackKind = (typeof VALID_KINDS)[number];
export type FeedbackStatus = (typeof VALID_STATUSES)[number];
export type FeedbackPriority = (typeof VALID_PRIORITIES)[number];

export interface FeedbackContext {
  route?: string;
  screen?: string;
  version?: number;
  item?: string;
  query?: Record<string, string>;
  project?: string | null;
  appName?: string | null;
  phase?: string | null;
  theme?: string;
  viewport?: string;
  drawerOpen?: boolean;
  directorWorking?: boolean;
  extensionVersion?: string;
  [key: string]: unknown;
}

export interface FeedbackItem {
  id: number;
  kind: FeedbackKind;
  status: FeedbackStatus;
  priority: FeedbackPriority;
  title: string;
  notes: string;
  project: string | null;
  appName: string | null;
  route: string;
  context: FeedbackContext;
  /** Relative filename inside `<root>/feedback/shots/`, e.g. `shot-...png`. */
  screenshot: string | null;
  resolutionNote: string;
  createdAt: string;
  updatedAt: string;
}

export interface FeedbackCounts {
  total: number;
  newCount: number;
  approvedCount: number;
  inProgressCount: number;
  shippedCount: number;
  dismissedCount: number;
}

export interface CreateFeedbackInput {
  kind?: string;
  priority?: string;
  title: string;
  notes?: string;
  project?: string | null;
  appName?: string | null;
  route?: string;
  context?: FeedbackContext;
  screenshot?: string | null;
}

export interface UpdateFeedbackInput {
  status?: string;
  kind?: string;
  priority?: string;
  title?: string;
  notes?: string;
  resolutionNote?: string;
}

export interface ListFeedbackFilter {
  status?: string;
  kind?: string;
  project?: string;
  /** Optional page size; omit (or pass `<= 0` / `undefined`) for all matching items. */
  limit?: number;
  /** Optional 0-based offset for pagination. */
  offset?: number;
}

export interface FeedbackPage {
  items: FeedbackItem[];
  totalMatching: number;
  hasMore: boolean;
}

interface StoreFile {
  nextId: number;
  items: FeedbackItem[];
}

export const MAX_SHOT_BYTES = 6 * 1024 * 1024;
const SHOT_NAME_RE = /^shot-[a-z0-9-]+\.(png|jpg|webp)$/;
const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 10_000;
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

const STATUS_RANK: Record<FeedbackStatus, number> = {
  approved: 0,
  in_progress: 1,
  new: 2,
  shipped: 3,
  dismissed: 4,
};

const PRIORITY_RANK: Record<FeedbackPriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
};

export const feedbackDir = (root: string) => path.join(root, "feedback");
export const feedbackShotsDir = (root: string) => path.join(feedbackDir(root), "shots");
const storePath = (root: string) => path.join(feedbackDir(root), "items.json");
const lockPath = (root: string) => path.join(feedbackDir(root), ".lock");
const recoverLockPath = (root: string) => path.join(feedbackDir(root), ".lock.recover");

function sleepMs(ms: number): void {
  Atomics.wait(SLEEP_ARR, 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isLockStale(file: string): { stale: boolean; raw: string } {
  const raw = fs.readFileSync(file, "utf8").trim();
  const pid = Number(raw.split(":")[0]);
  const st = fs.statSync(file);
  const deadHolder = Number.isInteger(pid) && pid > 0 && !isPidAlive(pid);
  const corruptAndStale =
    (!raw || !Number.isInteger(pid) || pid <= 0) && Date.now() - st.mtimeMs > LOCK_STALE_MS;
  return { stale: deadHolder || corruptAndStale, raw };
}

/**
 * Serialize stale-lock cleanup through `.lock.recover` and re-verify the exact
 * observed owner token before unlinking, so two contenders racing to recover a
 * dead lock can never delete a freshly acquired lock.
 */
function tryRecoverStaleLock(root: string, expectedRaw: string): void {
  const file = lockPath(root);
  const rec = recoverLockPath(root);
  const recOwner = `${process.pid}:${crypto.randomBytes(6).toString("hex")}`;
  let recFd: number | undefined;
  try {
    recFd = fs.openSync(rec, "wx");
    fs.writeFileSync(recFd, `${recOwner}\n`, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return;
    // If a previous recovery holder crashed, clear dead `.lock.recover` opportunistically.
    try {
      const info = isLockStale(rec);
      if (info.stale) {
        const trash = `${rec}.dead.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
        fs.renameSync(rec, trash);
        fs.unlinkSync(trash);
      }
    } catch {
      // Another contender handled it.
    }
    return;
  }

  try {
    const current = isLockStale(file);
    if (current.stale && current.raw === expectedRaw) {
      fs.unlinkSync(file);
    }
  } catch {
    // Already removed or replaced.
  } finally {
    try {
      fs.closeSync(recFd);
    } catch {
      // ignore
    }
    try {
      if (fs.readFileSync(rec, "utf8").trim() === recOwner) {
        fs.unlinkSync(rec);
      }
    } catch {
      // ignore
    }
  }
}

/**
 * Serialize read-modify-write transactions across concurrent Node/Pi processes
 * using an ownership-verified exclusive lock file:
 * - Never breaks a lock held by a live PID (even if old/paused).
 * - Serializes dead-PID recovery through `.lock.recover` with exact owner
 *   re-verification so racing contenders can never remove a freshly acquired lock.
 * - Verifies exact owner token on release before unlinking.
 */
export function withStoreLock<T>(
  root: string,
  fn: () => T,
  { timeoutMs = LOCK_TIMEOUT_MS }: { timeoutMs?: number } = {},
): T {
  const dir = feedbackDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const file = lockPath(root);
  const owner = `${process.pid}:${crypto.randomBytes(6).toString("hex")}`;
  const deadline = Date.now() + timeoutMs;
  let fd: number | undefined;

  while (fd === undefined) {
    try {
      fd = fs.openSync(file, "wx");
      fs.writeFileSync(fd, `${owner}\n`, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      try {
        const info = isLockStale(file);
        if (info.stale) {
          tryRecoverStaleLock(root, info.raw);
          continue;
        }
      } catch {
        // Lock disappeared while inspecting; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for feedback store lock (${file})`);
      }
      sleepMs(10 + Math.floor(Math.random() * 15));
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      if (fs.readFileSync(file, "utf8").trim() === owner) {
        fs.unlinkSync(file);
      }
    } catch {
      // ignore
    }
  }
}

function assertOneOf<T extends string>(field: string, value: string, allowed: readonly T[]): T {
  const norm = value.trim().toLowerCase();
  if ((allowed as readonly string[]).includes(norm)) return norm as T;
  throw new Error(`Invalid ${field} "${value}". Allowed: ${allowed.join(", ")}`);
}

function cleanFilter<T extends string>(
  field: string,
  value: string | undefined,
  allowed: readonly T[],
): T | undefined {
  if (!value) return undefined;
  const norm = value.trim().toLowerCase();
  if (!norm || norm === "all") return undefined;
  return assertOneOf(field, norm, allowed);
}

export function normalizeShotName(name: string | null | undefined): string | null {
  if (name === null || name === undefined) return null;
  const trimmed = String(name).trim();
  if (!trimmed) return null;
  if (!SHOT_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid screenshot name "${trimmed}"`);
  }
  return trimmed;
}

/** Resolve a validated screenshot filename to an absolute path under `<root>/feedback/shots/`. */
export function resolveScreenshotPath(
  root: string,
  name: string | null | undefined,
): string | null {
  const clean = normalizeShotName(name);
  if (!clean) return null;
  const dir = path.resolve(feedbackShotsDir(root));
  const full = path.resolve(dir, clean);
  if (!full.startsWith(dir + path.sep)) {
    throw new Error(`Screenshot path escapes shots dir: "${clean}"`);
  }
  return full;
}

function readStore(root: string): StoreFile {
  const file = storePath(root);
  if (!fs.existsSync(file)) return { nextId: 1, items: [] };
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<StoreFile>;
  const items = Array.isArray(raw.items) ? (raw.items as FeedbackItem[]) : [];
  const maxId = items.reduce((m, it) => (typeof it.id === "number" && it.id > m ? it.id : m), 0);
  const nextId =
    typeof raw.nextId === "number" && Number.isInteger(raw.nextId) && raw.nextId > maxId
      ? raw.nextId
      : maxId + 1;
  return { nextId, items };
}

function writeStore(root: string, data: StoreFile): void {
  const dir = feedbackDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const file = storePath(root);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function detectImageExt(buf: Buffer): "png" | "jpg" | "webp" | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "png";
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "jpg";
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "webp";
  }
  return null;
}

/** Decode a `data:image/...;base64,...` string and save it to `<root>/feedback/shots/`. */
export function saveScreenshotDataUrl(root: string, dataUrl: string): string {
  const m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(
    String(dataUrl ?? "").trim(),
  );
  if (!m) {
    throw new Error("Screenshot must be a base64 PNG, JPEG, or WebP data URL");
  }
  const b64 = m[2];
  if (!b64) {
    throw new Error("Screenshot must be a base64 PNG, JPEG, or WebP data URL");
  }
  const buf = Buffer.from(b64.replace(/\s+/g, ""), "base64");
  return saveScreenshotBuffer(root, buf);
}

/** Validate magic bytes and size, then write a screenshot buffer into `<root>/feedback/shots/`. */
export function saveScreenshotBuffer(root: string, buf: Buffer): string {
  if (buf.length === 0) throw new Error("Screenshot image is empty");
  if (buf.length > MAX_SHOT_BYTES) {
    throw new Error(
      `Screenshot is too large (${(buf.length / (1024 * 1024)).toFixed(1)} MB; max ${MAX_SHOT_BYTES / (1024 * 1024)} MB)`,
    );
  }
  const ext = detectImageExt(buf);
  if (!ext) throw new Error("Screenshot must be a valid PNG, JPEG, or WebP image");
  const dir = feedbackShotsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const name = `shot-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${ext}`;
  const full = path.join(dir, name);
  const tmp = `${full}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, full);
  return name;
}

/**
 * Safely remove an unattached screenshot file if it exists.
 * Checks the entire stored item collection under the store lock so a screenshot
 * referenced by ANY saved item (regardless of item count or whitespace) is never deleted.
 */
export function discardScreenshot(root: string, name: string | null | undefined): boolean {
  const clean = normalizeShotName(name);
  if (!clean) return false;
  const full = resolveScreenshotPath(root, clean);
  if (!full) return false;
  return withStoreLock(root, () => {
    const store = readStore(root);
    if (store.items.some((it) => it.screenshot === clean)) return false;
    if (!fs.existsSync(full)) return false;
    fs.unlinkSync(full);
    return true;
  });
}

export function createFeedback(
  root: string,
  input: CreateFeedbackInput,
  now = new Date(),
): FeedbackItem {
  const title = String(input.title ?? "").trim();
  if (!title) throw new Error("Feedback title cannot be empty");
  if (title.length > 240) throw new Error("Feedback title must be at most 240 characters");

  const kind = assertOneOf("kind", input.kind ?? "feature", VALID_KINDS);
  const priority = assertOneOf("priority", input.priority ?? "normal", VALID_PRIORITIES);
  const notes = String(input.notes ?? "").trim();
  const route = String(input.route ?? "#/project").trim() || "#/project";
  const project =
    typeof input.project === "string" && input.project.trim() ? input.project.trim() : null;
  const appName =
    typeof input.appName === "string" && input.appName.trim() ? input.appName.trim() : null;
  const screenshot = normalizeShotName(input.screenshot);
  const context: FeedbackContext =
    input.context && typeof input.context === "object" && !Array.isArray(input.context)
      ? { ...input.context }
      : {};

  return withStoreLock(root, () => {
    if (screenshot) {
      const full = resolveScreenshotPath(root, screenshot);
      if (!full || !fs.existsSync(full)) {
        throw new Error(`Referenced screenshot "${screenshot}" does not exist`);
      }
    }
    const store = readStore(root);
    const ts = now.toISOString();
    const item: FeedbackItem = {
      id: store.nextId,
      kind,
      status: "new",
      priority,
      title,
      notes,
      project,
      appName,
      route,
      context,
      screenshot,
      resolutionNote: "",
      createdAt: ts,
      updatedAt: ts,
    };
    store.nextId += 1;
    store.items.push(item);
    writeStore(root, store);
    return item;
  });
}

export function getFeedback(root: string, id: number): FeedbackItem | undefined {
  if (!Number.isInteger(id) || id < 1) return undefined;
  return readStore(root).items.find((it) => it.id === id);
}

function queryMatching(root: string, filter: ListFeedbackFilter): FeedbackItem[] {
  const status = cleanFilter("status", filter.status, VALID_STATUSES);
  const kind = cleanFilter("kind", filter.kind, VALID_KINDS);
  const projectRaw = filter.project?.trim();
  const project = projectRaw && projectRaw.toLowerCase() !== "all" ? projectRaw : undefined;

  const items = readStore(root).items.filter((it) => {
    if (status && it.status !== status) return false;
    if (kind && it.kind !== kind) return false;
    if (project && it.project !== project) return false;
    return true;
  });

  items.sort((a, b) => {
    const sr = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (sr !== 0) return sr;
    const pr = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
    if (pr !== 0) return pr;
    if (a.createdAt !== b.createdAt) return b.createdAt.localeCompare(a.createdAt);
    return b.id - a.id;
  });

  return items;
}

/** Return a paginated slice along with `totalMatching` and `hasMore`. */
export function listFeedbackPage(root: string, filter: ListFeedbackFilter = {}): FeedbackPage {
  const all = queryMatching(root, filter);
  const offset =
    typeof filter.offset === "number" && Number.isFinite(filter.offset) && filter.offset > 0
      ? Math.floor(filter.offset)
      : 0;
  const limit =
    typeof filter.limit === "number" && Number.isFinite(filter.limit) && filter.limit > 0
      ? Math.floor(filter.limit)
      : undefined;
  const items = limit !== undefined ? all.slice(offset, offset + limit) : all.slice(offset);
  return {
    items,
    totalMatching: all.length,
    hasMore: offset + items.length < all.length,
  };
}

export function listFeedback(root: string, filter: ListFeedbackFilter = {}): FeedbackItem[] {
  return listFeedbackPage(root, filter).items;
}

export function updateFeedback(
  root: string,
  id: number,
  patch: UpdateFeedbackInput,
  now = new Date(),
): FeedbackItem {
  return withStoreLock(root, () => {
    const store = readStore(root);
    const idx = store.items.findIndex((it) => it.id === id);
    const existing = idx >= 0 ? store.items[idx] : undefined;
    if (!existing) throw new Error(`Feedback item #${id} not found`);

    const status =
      patch.status !== undefined
        ? assertOneOf("status", patch.status, VALID_STATUSES)
        : existing.status;
    const kind =
      patch.kind !== undefined ? assertOneOf("kind", patch.kind, VALID_KINDS) : existing.kind;
    const priority =
      patch.priority !== undefined
        ? assertOneOf("priority", patch.priority, VALID_PRIORITIES)
        : existing.priority;
    let title = existing.title;
    if (patch.title !== undefined) {
      const t = String(patch.title).trim();
      if (!t) throw new Error("Feedback title cannot be empty");
      if (t.length > 240) throw new Error("Feedback title must be at most 240 characters");
      title = t;
    }
    const notes = patch.notes !== undefined ? String(patch.notes).trim() : existing.notes;
    const resolutionNote =
      patch.resolutionNote !== undefined
        ? String(patch.resolutionNote).trim()
        : existing.resolutionNote;

    const updated: FeedbackItem = {
      ...existing,
      status,
      kind,
      priority,
      title,
      notes,
      resolutionNote,
      updatedAt: now.toISOString(),
    };
    store.items[idx] = updated;
    writeStore(root, store);
    return updated;
  });
}

export function deleteFeedback(
  root: string,
  id: number,
  { removeScreenshot = true }: { removeScreenshot?: boolean } = {},
): boolean {
  return withStoreLock(root, () => {
    const store = readStore(root);
    const idx = store.items.findIndex((it) => it.id === id);
    if (idx < 0) return false;
    const [removed] = store.items.splice(idx, 1);
    writeStore(root, store);
    if (
      removeScreenshot &&
      removed?.screenshot &&
      !store.items.some((it) => it.screenshot === removed.screenshot)
    ) {
      try {
        const full = resolveScreenshotPath(root, removed.screenshot);
        if (full && fs.existsSync(full)) fs.unlinkSync(full);
      } catch {
        // Ignore cleanup errors on already-removed or invalid files
      }
    }
    return true;
  });
}

export function feedbackCounts(
  root: string,
  { project }: { project?: string } = {},
): FeedbackCounts {
  const projectRaw = project?.trim();
  const projectFilter = projectRaw && projectRaw.toLowerCase() !== "all" ? projectRaw : undefined;
  const counts: FeedbackCounts = {
    total: 0,
    newCount: 0,
    approvedCount: 0,
    inProgressCount: 0,
    shippedCount: 0,
    dismissedCount: 0,
  };
  for (const it of readStore(root).items) {
    if (projectFilter && it.project !== projectFilter) continue;
    counts.total++;
    switch (it.status) {
      case "new":
        counts.newCount++;
        break;
      case "approved":
        counts.approvedCount++;
        break;
      case "in_progress":
        counts.inProgressCount++;
        break;
      case "shipped":
        counts.shippedCount++;
        break;
      case "dismissed":
        counts.dismissedCount++;
        break;
    }
  }
  return counts;
}

/** Distinct non-null project slugs present in the feedback backlog, sorted. */
export function feedbackProjects(root: string): string[] {
  const set = new Set<string>();
  for (const it of readStore(root).items) {
    if (it.project) set.add(it.project);
  }
  return [...set].sort();
}

/**
 * Format matching feedback items as an agent-ready Markdown backlog prompt.
 * Exports all matching items by default unless an explicit `limit` is passed.
 */
export function exportFeedbackMarkdown(
  root: string,
  filter: ListFeedbackFilter = {},
): { markdown: string; count: number; totalMatching: number; truncated: boolean } {
  const page = listFeedbackPage(root, filter);
  const items = page.items;
  const scopeParts: string[] = [];
  const status = cleanFilter("status", filter.status, VALID_STATUSES);
  const kind = cleanFilter("kind", filter.kind, VALID_KINDS);
  const projectRaw = filter.project?.trim();
  const project = projectRaw && projectRaw.toLowerCase() !== "all" ? projectRaw : undefined;
  scopeParts.push(status ?? "all");
  if (kind) scopeParts.push(`kind:${kind}`);
  if (project) scopeParts.push(`project:${project}`);

  const lines: string[] = [
    `# demo-recording Feedback Backlog (${scopeParts.join(", ")} — ${items.length} ${items.length === 1 ? "item" : "items"}${page.hasMore ? ` of ${page.totalMatching}` : ""})`,
    "",
  ];
  if (items.length === 0) {
    lines.push("_No matching feedback items._", "");
    return { markdown: lines.join("\n"), count: 0, totalMatching: 0, truncated: false };
  }

  for (const it of items) {
    lines.push(`## #${it.id} [${it.kind} · ${it.priority} · ${it.status}] ${it.title}`);
    const meta = [
      `**Screen:** \`${it.route}\``,
      it.project ? `**Project:** \`${it.project}\`${it.appName ? ` (${it.appName})` : ""}` : null,
      `**Captured:** \`${it.createdAt}\``,
    ]
      .filter(Boolean)
      .join(" | ");
    lines.push(`- ${meta}`);
    if (it.notes) lines.push(`- **Details:** ${it.notes}`);
    const ctxKeys = Object.keys(it.context ?? {});
    if (ctxKeys.length > 0) {
      lines.push(`- **Context JSON:** \`${JSON.stringify(it.context)}\``);
    }
    if (it.screenshot) {
      const full = resolveScreenshotPath(root, it.screenshot);
      lines.push(`- **Screenshot:** \`${full ?? it.screenshot}\``);
    }
    if (it.resolutionNote) {
      lines.push(`- **Resolution:** ${it.resolutionNote}`);
    }
    lines.push("");
  }

  return {
    markdown: lines.join("\n"),
    count: items.length,
    totalMatching: page.totalMatching,
    truncated: page.hasMore,
  };
}
