import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseFeedbackTokens, runFeedbackCommand } from "../src/feedback/cli.ts";
import { resolveFeedbackProjectMeta } from "../src/feedback/project-meta.ts";
import {
  MAX_SHOT_BYTES,
  createFeedback,
  deleteFeedback,
  discardScreenshot,
  exportFeedbackMarkdown,
  feedbackCounts,
  feedbackProjects,
  getFeedback,
  listFeedback,
  listFeedbackPage,
  resolveScreenshotPath,
  saveScreenshotBuffer,
  saveScreenshotDataUrl,
  updateFeedback,
  withStoreLock,
} from "../src/feedback/store.ts";
import {
  backLabelFor,
  buildScreenContext,
  contextChips,
  countForStatus,
  openBadgeCount,
  safeBackHash,
  shortTimestamp,
} from "../src/panel/public/feedback-core.js";
import { ensureProject } from "../src/workdir/layout.ts";

// Valid 1x1 transparent PNG
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString("base64")}`;

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-fb-"));
}

test("feedback store: CRUD, validation, full 5-status + priority + timestamp + ID sort order", () => {
  const root = tmpRoot();
  try {
    assert.throws(() => createFeedback(root, { title: "   " }), /cannot be empty/);
    assert.throws(
      () => createFeedback(root, { title: "Bad kind", kind: "invalid" }),
      /Invalid kind/,
    );
    assert.throws(
      () => createFeedback(root, { title: "Bad prio", priority: "urgent" }),
      /Invalid priority/,
    );

    const t1 = new Date("2026-12-15T08:00:00Z");
    const t2 = new Date("2026-12-15T08:05:00Z");

    // Equal timestamp tie-break (ID DESC) + priority order + all 5 statuses
    const i1 = createFeedback(root, { title: "new normal older", priority: "normal" }, t1);
    const i2 = createFeedback(root, { title: "new normal newer A", priority: "normal" }, t2);
    const i3 = createFeedback(root, { title: "new normal newer B", priority: "normal" }, t2);
    const i4 = createFeedback(root, { title: "new high", priority: "high" }, t1);
    const i5 = createFeedback(root, { title: "new low", priority: "low" }, t2);
    const i6 = createFeedback(root, { title: "approved normal", priority: "normal" }, t1);
    const i7 = createFeedback(root, { title: "in_progress normal", priority: "normal" }, t1);
    const i8 = createFeedback(root, { title: "shipped high", priority: "high" }, t2);
    const i9 = createFeedback(root, { title: "dismissed high", priority: "high" }, t2);

    updateFeedback(root, i6.id, { status: "approved", resolutionNote: "Target next PR" });
    updateFeedback(root, i7.id, { status: "in_progress" });
    updateFeedback(root, i8.id, { status: "shipped" });
    updateFeedback(root, i9.id, { status: "dismissed" });

    assert.deepEqual(
      listFeedback(root).map((it) => it.id),
      [
        i6.id, // approved
        i7.id, // in_progress
        i4.id, // new high
        i3.id, // new normal newer B (same ts as i2, higher id)
        i2.id, // new normal newer A
        i1.id, // new normal older
        i5.id, // new low
        i8.id, // shipped
        i9.id, // dismissed
      ],
    );

    const counts = feedbackCounts(root);
    assert.equal(counts.total, 9);
    assert.equal(counts.approvedCount, 1);
    assert.equal(counts.inProgressCount, 1);
    assert.equal(counts.newCount, 5);
    assert.equal(counts.shippedCount, 1);
    assert.equal(counts.dismissedCount, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("feedback store: filters, 201-item unbounded export, and pagination", () => {
  const root = tmpRoot();
  try {
    for (let n = 1; n <= 201; n++) {
      const it = createFeedback(root, {
        title: `Approved item ${n}`,
        kind: n % 2 === 0 ? "bug" : "feature",
        project: n <= 100 ? "alpha" : "beta",
        route: `#/storyboard/v${n}`,
      });
      updateFeedback(root, it.id, { status: "approved" });
    }

    assert.deepEqual(feedbackProjects(root), ["alpha", "beta"]);
    assert.equal(feedbackCounts(root, { project: "alpha" }).approvedCount, 100);

    // Export includes ALL 201 items with zero truncation
    const exported = exportFeedbackMarkdown(root, { status: "approved" });
    assert.equal(exported.count, 201);
    assert.equal(exported.totalMatching, 201);
    assert.equal(exported.truncated, false);
    assert.match(exported.markdown, /Approved item 1\b/);
    assert.match(exported.markdown, /Approved item 201\b/);

    // Pagination slice works cleanly
    const page1 = listFeedbackPage(root, { status: "approved", limit: 200, offset: 0 });
    assert.equal(page1.items.length, 200);
    assert.equal(page1.totalMatching, 201);
    assert.equal(page1.hasMore, true);

    const page2 = listFeedbackPage(root, { status: "approved", limit: 200, offset: 200 });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.hasMore, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("feedback store: screenshot reference protection beyond 500 items, normalization, and shared shots", () => {
  const root = tmpRoot();
  try {
    assert.throws(() => saveScreenshotDataUrl(root, "not-a-data-url"), /PNG, JPEG, or WebP/);
    assert.throws(
      () => saveScreenshotDataUrl(root, "data:image/png;base64,aGVsbG8gd29ybGQhISE="),
      /valid PNG, JPEG, or WebP/,
    );
    assert.throws(() => saveScreenshotBuffer(root, Buffer.alloc(MAX_SHOT_BYTES + 1)), /too large/);
    assert.throws(() => resolveScreenshotPath(root, "../items.json"), /Invalid screenshot name/);
    assert.throws(
      () => resolveScreenshotPath(root, "shot-a/../../x.png"),
      /Invalid screenshot name/,
    );
    assert.throws(
      () => createFeedback(root, { title: "Missing shot", screenshot: "shot-does-not-exist.png" }),
      /does not exist/,
    );

    // Save a screenshot referenced by an older dismissed item beyond index 500
    const oldShot = saveScreenshotDataUrl(root, PNG_DATA_URL);
    const oldItem = createFeedback(
      root,
      { title: "Very old dismissed item", screenshot: oldShot },
      new Date("2025-01-01T00:00:00Z"),
    );
    updateFeedback(root, oldItem.id, { status: "dismissed" });

    // Create 505 newer items so oldItem sits beyond the 500th sorted position
    for (let i = 0; i < 505; i++) {
      createFeedback(root, { title: `Newer ${i}` }, new Date("2026-12-15T08:00:00Z"));
    }

    // Discard with whitespace-padded name must STILL detect reference and refuse deletion
    assert.equal(discardScreenshot(root, `  ${oldShot}  `), false);
    const oldShotPath = resolveScreenshotPath(root, oldShot);
    assert.ok(oldShotPath && fs.existsSync(oldShotPath));

    // Shared screenshot: deleting only one referencing item keeps the file; deleting the second removes it
    const sharedShot = saveScreenshotDataUrl(root, PNG_DATA_URL);
    const s1 = createFeedback(root, { title: "Shared 1", screenshot: sharedShot });
    const s2 = createFeedback(root, { title: "Shared 2", screenshot: sharedShot });
    const sharedPath = resolveScreenshotPath(root, sharedShot);
    assert.ok(sharedPath && fs.existsSync(sharedPath));

    assert.equal(deleteFeedback(root, s1.id), true);
    assert.equal(fs.existsSync(sharedPath), true, "file stays while s2 still references it");
    assert.equal(deleteFeedback(root, s2.id), true);
    assert.equal(fs.existsSync(sharedPath), false, "file removed once no item references it");

    // Unreferenced shot can be discarded once
    const orphan = saveScreenshotDataUrl(root, PNG_DATA_URL);
    assert.equal(discardScreenshot(root, orphan), true);
    assert.equal(discardScreenshot(root, orphan), false);
    assert.equal(getFeedback(root, s1.id), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("feedback store: concurrent multi-process writes lose zero updates and keep unique IDs", async () => {
  const root = tmpRoot();
  const storeModule = path.resolve(import.meta.dirname, "..", "src", "feedback", "store.ts");
  const script = `
    import { createFeedback } from ${JSON.stringify(storeModule)};
    const root = process.argv[1];
    const worker = process.argv[2];
    for (let i = 0; i < 15; i++) {
      createFeedback(root, { title: worker + "-" + i, project: worker });
    }
  `;

  const runWorker = (name: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, root, name], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (c) => {
        stderr += String(c);
      });
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`worker ${name} exited ${code}: ${stderr}`));
      });
    });

  try {
    await Promise.all([runWorker("worker-a"), runWorker("worker-b")]);
    const all = listFeedback(root);
    assert.equal(all.length, 30, "all 30 concurrent writes persisted");
    const ids = new Set(all.map((it) => it.id));
    assert.equal(ids.size, 30, "all 30 IDs are unique");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("feedback store lock: protects paused live holder and releases immediately after SIGKILL", async () => {
  const root = tmpRoot();
  const storeModule = path.resolve(import.meta.dirname, "..", "src", "feedback", "store.ts");
  const holdScript = `
    import { withStoreLock } from ${JSON.stringify(storeModule)};
    const root = process.argv[1];
    const holdMs = Number(process.argv[2]);
    const arr = new Int32Array(new SharedArrayBuffer(4));
    withStoreLock(root, () => {
      process.stdout.write("LOCKED\\n");
      Atomics.wait(arr, 0, 0, holdMs);
    });
  `;

  const spawnHolder = (holdMs: number) =>
    new Promise<{ child: ReturnType<typeof spawn>; done: Promise<number | null> }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["--input-type=module", "-e", holdScript, root, String(holdMs)],
          {
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let out = "";
        let err = "";
        const done = new Promise<number | null>((res) => {
          child.on("close", (code) => res(code));
        });
        child.stderr.on("data", (c) => {
          err += String(c);
        });
        child.stdout.on("data", (c) => {
          out += String(c);
          if (out.includes("LOCKED")) resolve({ child, done });
        });
        child.on("close", (code) => {
          if (!out.includes("LOCKED")) reject(new Error(`holder exited ${code}: ${err}`));
        });
      },
    );

  try {
    // 1. Live paused holder: contending call times out cleanly and never breaks the live lock
    const h1 = await spawnHolder(350);
    assert.throws(
      () => withStoreLock(root, () => "should-not-run", { timeoutMs: 80 }),
      /Timed out waiting for feedback store lock/,
    );
    assert.equal(await h1.done, 0);
    const afterLive = createFeedback(root, { title: "After live holder" });
    assert.equal(afterLive.id, 1);

    // 2. Crash (SIGKILL) while holding lock: OS kernel releases lock immediately; 4 concurrent writers proceed cleanly
    const h2 = await spawnHolder(30_000);
    h2.child.kill("SIGKILL");
    await h2.done;

    const writeScript = `
      import { createFeedback } from ${JSON.stringify(storeModule)};
      const root = process.argv[1];
      const worker = process.argv[2];
      for (let i = 0; i < 10; i++) {
        createFeedback(root, { title: worker + "-" + i, project: worker });
      }
    `;
    const runWorker = (name: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["--input-type=module", "-e", writeScript, root, name],
          {
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stderr = "";
        child.stderr.on("data", (c) => {
          stderr += String(c);
        });
        child.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`worker ${name} exited ${code}: ${stderr}`));
        });
      });

    await Promise.all([runWorker("r1"), runWorker("r2"), runWorker("r3"), runWorker("r4")]);
    const all = listFeedback(root);
    assert.equal(all.length, 41, "SIGKILL crash + 4 concurrent writers lost zero updates");
    assert.equal(new Set(all.map((it) => it.id)).size, 41, "all 41 IDs are unique");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("feedback project metadata: explicit project override never inherits active appName", () => {
  const root = tmpRoot();
  try {
    ensureProject(root, { project: "proj-a", appName: "App Alpha", appUrl: "https://a.example" });
    ensureProject(root, { project: "proj-b", appName: "App Beta", appUrl: "https://b.example" });

    const active = { slug: "proj-a", appName: "App Alpha" };
    // Omitted -> uses active
    assert.deepEqual(resolveFeedbackProjectMeta(root, undefined, undefined, active), {
      project: "proj-a",
      appName: "App Alpha",
    });
    // Explicit existing other project -> uses proj-b's own appName
    assert.deepEqual(resolveFeedbackProjectMeta(root, "proj-b", undefined, active), {
      project: "proj-b",
      appName: "App Beta",
    });
    // Explicit unknown project -> appName is null, NEVER "App Alpha"
    assert.deepEqual(resolveFeedbackProjectMeta(root, "unknown-proj", undefined, active), {
      project: "unknown-proj",
      appName: null,
    });
    // Explicit null -> no project
    assert.deepEqual(resolveFeedbackProjectMeta(root, null, undefined, active), {
      project: null,
      appName: null,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("feedback CLI parser and commands (including explicit project override)", () => {
  const root = tmpRoot();
  try {
    ensureProject(root, { project: "demo-1", appName: "Acme", appUrl: "https://acme.example" });
    ensureProject(root, { project: "demo-2", appName: "BetaCo", appUrl: "https://beta.example" });

    const parsed = parseFeedbackTokens([
      "Fix",
      "alignment",
      "--kind",
      "bug",
      "--priority",
      "high",
      "--notes",
      "Header",
      "wraps",
      "awkwardly",
    ]);
    assert.deepEqual(parsed.positional, ["Fix", "alignment"]);
    assert.equal(parsed.flags.kind, "bug");
    assert.equal(parsed.flags.priority, "high");
    assert.equal(parsed.flags.notes, "Header wraps awkwardly");

    const addRes = runFeedbackCommand(
      root,
      [
        "add",
        "Improve",
        "lightbox",
        "zoom",
        "--kind",
        "polish",
        "--project",
        "demo-2",
        "--notes",
        "Allow scroll zoom",
      ],
      { slug: "demo-1", appName: "Acme" },
    );
    assert.match(addRes.text, /saved feedback #1/);
    const saved = getFeedback(root, 1);
    assert.equal(saved?.project, "demo-2");
    assert.equal(saved?.appName, "BetaCo");

    const setRes = runFeedbackCommand(root, ["set", "1", "approved", "--note", "Great idea"]);
    assert.match(setRes.text, /updated feedback #1 \[approved/);
    assert.match(setRes.text, /Great idea/);

    const showRes = runFeedbackCommand(root, ["show", "1"]);
    assert.match(showRes.text, /Allow scroll zoom/);
    assert.match(showRes.text, /Great idea/);

    const exportRes = runFeedbackCommand(root, ["export", "--status", "approved"]);
    assert.match(exportRes.text, /#1 \[polish · normal · approved\] Improve lightbox zoom/);

    const listRes = runFeedbackCommand(root, ["list", "--status", "approved"]);
    assert.match(listRes.text, /1 approved/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("feedback-core pure UI helpers (including pending-state context)", () => {
  const pending = buildScreenContext({
    route: { raw: "#/project", valid: true, screen: "project", query: {} },
    state: null,
    theme: "macchiato",
    viewport: "1400x900",
  });
  assert.equal(pending.statePending, true);
  assert.equal("project" in pending, false);
  assert.ok(contextChips(pending).some((c) => c.label === "project:loading…"));

  const ctx = buildScreenContext({
    route: {
      raw: "#/voice/v3/02-search",
      valid: true,
      screen: "voice",
      version: 3,
      item: "02-search",
      query: {},
    },
    state: { project: { slug: "acme", app: { name: "Acme" }, state: { phase: "voice" } } },
    theme: "latte",
    viewport: "1400x900",
    drawerOpen: true,
    directorWorking: false,
  });
  assert.equal(ctx.route, "#/voice/v3/02-search");
  assert.equal(ctx.project, "acme");
  assert.equal(ctx.phase, "voice");
  assert.equal(ctx.theme, "latte");

  const chips = contextChips(ctx);
  assert.ok(chips.some((c) => c.label === "#/voice/v3/02-search"));
  assert.ok(chips.some((c) => c.label === "project:acme"));
  assert.ok(chips.some((c) => c.label === "phase:voice"));

  assert.equal(openBadgeCount({ newCount: 2, approvedCount: 3, shippedCount: 5 }), 5);
  assert.equal(countForStatus({ inProgressCount: 4 }, "in_progress"), 4);
  assert.equal(safeBackHash("#/storyboard/v2"), "#/storyboard/v2");
  assert.equal(safeBackHash("#/feedback?from=x"), "#/project");
  assert.equal(safeBackHash("javascript:alert(1)"), "#/project");
  assert.equal(backLabelFor("#/annotations/v1"), "Annotations");
  assert.equal(shortTimestamp("2026-12-15T07:45:12.000Z"), "2026-12-15 07:45Z");
});
