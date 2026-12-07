import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { TutorRuntime } from "../src/runtime.ts";

describe("socratic-tutor sidecar server", () => {
  let tmpDir = "";
  let runtime: TutorRuntime;
  let baseUrl = "";
  let token = "";
  const sentToPi: string[] = [];

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tutor-srv-"));
    runtime = new TutorRuntime({
      storeDir: tmpDir,
      sender: {
        sendUserMessage: (content) => sentToPi.push(content),
      },
    });
    token = "test-secret-token-123456";
    const fullUrl = await runtime.ensureServer({ port: 0, open: false, token });
    const parsed = new URL(fullUrl);
    baseUrl = `${parsed.protocol}//${parsed.host}`;
  });

  after(async () => {
    await runtime.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("blocks unauthenticated API requests and non-loopback Host headers", async () => {
    const unauth = await fetch(`${baseUrl}/api/state`);
    assert.equal(unauth.status, 401);

    const status = await new Promise<number>((resolve, reject) => {
      const parsed = new URL(baseUrl);
      const req = http.request(
        {
          host: "127.0.0.1",
          port: Number(parsed.port),
          path: "/api/state",
          headers: {
            Host: "evil.example.com",
            Authorization: `Bearer ${token}`,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 403);
  });

  it("serves static UI assets and blocks traversal", async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Socratic Tutor/);

    const jsRes = await fetch(`${baseUrl}/mindmap.js`);
    assert.equal(jsRes.status, 200);

    const bad = await fetch(`${baseUrl}/../server.ts`);
    assert.equal(bad.status, 404);
  });

  it("hydrates an untouched empty shell session in place without creating duplicates", () => {
    const shell = runtime.startSessionFromUi("justin buildfiles", 4);
    const countBefore = runtime.listSessions().length;
    const hydrated = runtime.startSession({
      topic: "just & justfile",
      targetLevel: 4,
      concepts: [{ id: "recipes", title: "Recipes" }],
      dependencies: [],
    });
    assert.equal(hydrated.id, shell.id);
    assert.equal(hydrated.topic, "just & justfile");
    assert.equal(hydrated.concepts.length, 1);
    assert.equal(runtime.listSessions().length, countBefore);
    runtime.deleteSession(shell.id);
  });

  it("handles full tutoring dialog, visuals, time-travel pivots, and SSE streaming", async () => {
    // Open an SSE stream and capture events.
    const sseEvents: Array<{ type: string }> = [];
    const controller = new AbortController();
    const sseReady = new Promise<void>((resolve) => {
      fetch(`${baseUrl}/events?token=${token}`, { signal: controller.signal })
        .then(async (res) => {
          assert.equal(res.status, 200);
          const reader = res.body?.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          while (reader) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const parts = buf.split("\n\n");
            buf = parts.pop() ?? "";
            for (const part of parts) {
              const line = part.split("\n").find((l) => l.startsWith("data: "));
              if (line) {
                sseEvents.push(JSON.parse(line.slice(6)) as { type: string });
                if (sseEvents.length === 1) resolve();
              }
            }
          }
        })
        .catch(() => {
          // expected on AbortController abort
        });
    });

    await sseReady;

    // Start session from UI
    const startRes = await fetch(`${baseUrl}/api/sessions/start`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ topic: "Event Loop", targetLevel: 4 }),
    });
    assert.equal(startRes.status, 200);
    assert.ok(sentToPi.some((m) => m.includes("Event Loop")));

    // Tutor populates concepts, a beat, and a visual widget
    runtime.applyMapUpdate({
      concepts: [
        { id: "micro", title: "Microtasks", level: 1, status: "active" },
        { id: "macro", title: "Macrotasks", level: 0, status: "unseen" },
      ],
      addDependencies: [{ from: "micro", to: "macro", kind: "contrasts_with" }],
    });
    const turn1 = runtime.recordTutorTurn({
      kind: "question",
      title: "Promise vs setTimeout",
      summary: "Ordering of microtask queue vs timer queue",
      prompt: "Which logs first: `Promise.resolve().then(...)` or `setTimeout(..., 0)`?",
      conceptId: "micro",
      isSplitPoint: true,
    });
    runtime.recordVisual({
      type: "widget",
      title: "Queue Simulator",
      html: "<button onclick='this.textContent=\"Microtask first!\"'>Step</button>",
    });

    // Learner replies from UI
    const replyRes = await fetch(`${baseUrl}/api/reply`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "Microtasks drain before the next timer callback." }),
    });
    assert.equal(replyRes.status, 200);
    assert.ok(sentToPi.some((m) => m.includes("Microtasks drain")));

    // Level up triggers celebration SSE event
    runtime.applyMapUpdate({
      concepts: [{ id: "micro", level: 4, evidenceDelta: 2, unpromptedRecallPassed: true }],
    });

    // Pivot back to turn1 via API
    const pivotRes = await fetch(`${baseUrl}/api/pivot`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        targetNodeId: turn1.id,
        branchName: "Starvation edge case",
        pivotPrompt: "What if microtasks recursively enqueue more microtasks?",
      }),
    });
    assert.equal(pivotRes.status, 200);
    const pivotData = (await pivotRes.json()) as { ok: boolean; branchId: string };
    assert.equal(pivotData.ok, true);
    assert.ok(sentToPi.some((m) => m.includes("TIME-TRAVEL PIVOT")));

    // Export state works
    const expRes = await fetch(`${baseUrl}/api/sessions/export`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(expRes.status, 200);
    const expData = (await expRes.json()) as { text: string; ascii: string };
    assert.match(expData.text, /SOCRATIC_TUTOR_STATE v1/);
    assert.match(expData.ascii, /Event Loop/);

    // Allow final SSE flush before closing stream
    await new Promise((r) => setTimeout(r, 40));
    controller.abort();

    assert.ok(sseEvents.some((e) => e.type === "state"));
    assert.ok(sseEvents.some((e) => e.type === "celebration"));
    assert.ok(sseEvents.some((e) => e.type === "pivot"));
  });
});
