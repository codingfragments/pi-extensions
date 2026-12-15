import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseFeedbackTokens, runFeedbackCommand } from "../src/feedback/cli.ts";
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
  resolveScreenshotPath,
  saveScreenshotBuffer,
  saveScreenshotDataUrl,
  updateFeedback,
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

// Valid 1x1 transparent PNG
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString("base64")}`;

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-fb-"));
}

test("feedback store: CRUD, validation, sorting, counts, projects, and Markdown export", () => {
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

    const a = createFeedback(
      root,
      {
        kind: "bug",
        priority: "normal",
        title: "Dropdown clips on narrow window",
        notes: "Happens at 900px width.",
        project: "meticulous",
        appName: "Meticulous",
        route: "#/storyboard/v2/01-intro",
        context: { screen: "storyboard", version: 2, viewport: "900x700" },
      },
      new Date("2026-12-15T08:00:00Z"),
    );
    assert.equal(a.id, 1);
    assert.equal(a.status, "new");
    assert.equal(a.project, "meticulous");

    const shot = saveScreenshotDataUrl(root, PNG_DATA_URL);
    const b = createFeedback(
      root,
      {
        kind: "feature",
        priority: "high",
        title: "Add keyboard shortcut to jump scenes",
        project: "sentry",
        appName: "Sentry",
        route: "#/voice/v1",
        screenshot: shot,
      },
      new Date("2026-12-15T08:05:00Z"),
    );
    assert.equal(b.id, 2);
    assert.equal(b.screenshot, shot);

    const c = createFeedback(
      root,
      {
        kind: "polish",
        priority: "low",
        title: "Tighten spacing on Render header",
        project: "meticulous",
        route: "#/render",
      },
      new Date("2026-12-15T08:10:00Z"),
    );

    // Approve #3 and start #1 -> sort order must be approved (#3), in_progress (#1), new (#2)
    updateFeedback(root, c.id, { status: "approved", resolutionNote: "Target next PR" });
    updateFeedback(root, a.id, { status: "in_progress" });

    const all = listFeedback(root);
    assert.deepEqual(
      all.map((it) => it.id),
      [3, 1, 2],
    );

    // Filters
    assert.deepEqual(
      listFeedback(root, { status: "approved" }).map((it) => it.id),
      [3],
    );
    assert.deepEqual(
      listFeedback(root, { kind: "feature" }).map((it) => it.id),
      [2],
    );
    assert.deepEqual(
      listFeedback(root, { project: "meticulous" }).map((it) => it.id),
      [3, 1],
    );
    assert.deepEqual(feedbackProjects(root), ["meticulous", "sentry"]);

    const counts = feedbackCounts(root);
    assert.equal(counts.total, 3);
    assert.equal(counts.approvedCount, 1);
    assert.equal(counts.inProgressCount, 1);
    assert.equal(counts.newCount, 1);

    const metCounts = feedbackCounts(root, { project: "meticulous" });
    assert.equal(metCounts.total, 2);
    assert.equal(metCounts.newCount, 0);

    // Markdown export includes approved details + resolution note, and screenshot path on all export
    const mdApproved = exportFeedbackMarkdown(root, { status: "approved" });
    assert.equal(mdApproved.count, 1);
    assert.match(mdApproved.markdown, /#3 \[polish · low · approved\] Tighten spacing/);
    assert.match(mdApproved.markdown, /Target next PR/);

    const mdAll = exportFeedbackMarkdown(root, { status: "all" });
    assert.equal(mdAll.count, 3);
    assert.match(mdAll.markdown, new RegExp(shot));

    // Delete item with screenshot removes shot file
    const shotPath = resolveScreenshotPath(root, shot);
    assert.ok(shotPath && fs.existsSync(shotPath));
    assert.equal(deleteFeedback(root, b.id), true);
    assert.equal(getFeedback(root, b.id), undefined);
    assert.equal(fs.existsSync(shotPath), false);
    assert.equal(deleteFeedback(root, 999), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("feedback store: screenshot validation and path-traversal safety", () => {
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

    const shot = saveScreenshotDataUrl(root, PNG_DATA_URL);
    assert.equal(discardScreenshot(root, shot), true);
    assert.equal(discardScreenshot(root, shot), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("feedback CLI parser and commands", () => {
  const root = tmpRoot();
  try {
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
      ["add", "Improve", "lightbox", "zoom", "--kind", "polish", "--notes", "Allow scroll zoom"],
      { slug: "demo-1", appName: "Acme" },
    );
    assert.match(addRes.text, /saved feedback #1/);
    assert.equal(addRes.changed?.id, 1);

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

test("feedback-core pure UI helpers", () => {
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
