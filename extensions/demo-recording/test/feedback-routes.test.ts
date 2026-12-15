import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import extension from "../index.ts";
import { resolveConfig } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { ensureProject } from "../src/workdir/layout.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString("base64")}`;

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-fb-routes-"));
}

test("feedback panel HTTP routes, /media/feedback auth, body limit isolation, and orphan discard guard", async () => {
  const root = tmpRoot();
  const prevRoot = process.env.DEMO_REC_ROOT;
  process.env.DEMO_REC_ROOT = root;
  const rt = new Runtime(() => ({
    ...resolveConfig({ env: { DEMO_REC_CONFIG: path.join(root, "none.json") } }),
    root,
    panelPort: 0,
  }));
  const panel = await rt.ensurePanel();
  const base = `http://127.0.0.1:${panel.port}`;
  const headers = {
    authorization: `Bearer ${panel.token}`,
    "content-type": "application/json",
  };

  try {
    // Upload screenshot via POST /api/feedback-shot (allows > 64KB, e.g. large PNG payload)
    const shotRes = await fetch(`${base}/api/feedback-shot`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dataUrl: PNG_DATA_URL }),
    });
    assert.equal(shotRes.status, 200);
    const { screenshot } = (await shotRes.json()) as { screenshot: string };
    assert.match(screenshot, /^shot-.*\.png$/);

    // Media route requires token and serves image when authorized
    const unauth = await fetch(`${base}/media/feedback/${screenshot}`);
    assert.equal(unauth.status, 401);
    const authMedia = await fetch(`${base}/media/feedback/${screenshot}?token=${panel.token}`);
    assert.equal(authMedia.status, 200);
    assert.equal(authMedia.headers.get("content-type"), "image/png");

    // Regular routes still enforce 64KB body cap (server rejects with 400 or destroys oversized stream)
    let hugeRejected = false;
    try {
      const hugeRes = await fetch(`${base}/api/feedback-create`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "x", notes: "a".repeat(80 * 1024) }),
      });
      hugeRejected = hugeRes.status === 400;
    } catch {
      hugeRejected = true;
    }
    assert.equal(hugeRejected, true, "regular POST route rejects > 64KB body");

    // feedback-shot accepts > 64KB image payloads cleanly
    const paddedPng = Buffer.concat([PNG_1X1, Buffer.alloc(75 * 1024)]);
    const bigShotRes = await fetch(`${base}/api/feedback-shot`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dataUrl: `data:image/png;base64,${paddedPng.toString("base64")}` }),
    });
    assert.equal(bigShotRes.status, 200);
    const { screenshot: bigShot } = (await bigShotRes.json()) as { screenshot: string };
    const discardBig = await fetch(`${base}/api/feedback-shot-discard`, {
      method: "POST",
      headers,
      body: JSON.stringify({ screenshot: bigShot }),
    });
    assert.equal(((await discardBig.json()) as { discarded: boolean }).discarded, true);

    // Create item referencing uploaded shot
    const createRes = await fetch(`${base}/api/feedback-create`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "bug",
        priority: "high",
        title: "Buttons wrap on 900px",
        notes: "Seen on Render tab",
        route: "#/render/v1",
        project: "meticulous",
        appName: "Meticulous",
        context: { screen: "render", viewport: "900x700" },
        screenshot,
      }),
    });
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()) as { item: { id: number; status: string } };
    assert.equal(created.item.id, 1);
    assert.equal(created.item.status, "new");

    // Trying to discard a shot attached to a saved item is a safe no-op
    const discardSaved = await fetch(`${base}/api/feedback-shot-discard`, {
      method: "POST",
      headers,
      body: JSON.stringify({ screenshot }),
    });
    assert.equal(discardSaved.status, 200);
    assert.equal(((await discardSaved.json()) as { discarded: boolean }).discarded, false);

    // Update status + resolution note
    const updRes = await fetch(`${base}/api/feedback-update`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: 1, status: "approved", resolutionNote: "Fix in next PR" }),
    });
    assert.equal(updRes.status, 200);

    // List & export
    const listRes = await fetch(`${base}/api/feedback?status=approved&project=meticulous`, {
      headers: { authorization: `Bearer ${panel.token}` },
    });
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as {
      items: { id: number; resolutionNote: string }[];
      counts: { approvedCount: number };
      projects: string[];
    };
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0]?.resolutionNote, "Fix in next PR");
    assert.equal(listed.counts.approvedCount, 1);
    assert.deepEqual(listed.projects, ["meticulous"]);

    const expRes = await fetch(`${base}/api/feedback-export?status=approved`, {
      headers: { authorization: `Bearer ${panel.token}` },
    });
    assert.equal(expRes.status, 200);
    const exported = (await expRes.json()) as { markdown: string; count: number };
    assert.equal(exported.count, 1);
    assert.match(exported.markdown, /Buttons wrap on 900px/);

    // Create item with explicit project override different from active project: must NOT inherit active appName
    ensureProject(root, {
      project: "active-one",
      appName: "Active App",
      appUrl: "https://a.example",
    });
    ensureProject(root, {
      project: "other-one",
      appName: "Other App",
      appUrl: "https://o.example",
    });
    rt.setActiveProject("active-one");
    const overrideRes = await fetch(`${base}/api/feedback-create`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Override check",
        project: "other-one",
      }),
    });
    assert.equal(overrideRes.status, 200);
    const overrideItem = (
      (await overrideRes.json()) as {
        item: { id: number; project: string; appName: string | null };
      }
    ).item;
    assert.equal(overrideItem.project, "other-one");
    assert.equal(overrideItem.appName, "Other App");
    await fetch(`${base}/api/feedback-delete`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: overrideItem.id }),
    });

    // Delete removes item and shot file
    const delRes = await fetch(`${base}/api/feedback-delete`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: 1 }),
    });
    assert.equal(delRes.status, 200);
    const afterDelMedia = await fetch(`${base}/media/feedback/${screenshot}?token=${panel.token}`);
    assert.equal(afterDelMedia.status, 404);
  } finally {
    await rt.shutdown();
    if (prevRoot === undefined) Reflect.deleteProperty(process.env, "DEMO_REC_ROOT");
    else process.env.DEMO_REC_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("demo_rec_feedback Pi tool and /demo feedback command work end-to-end", async () => {
  const root = tmpRoot();
  const prevRoot = process.env.DEMO_REC_ROOT;
  process.env.DEMO_REC_ROOT = root;

  const tools = new Map<
    string,
    {
      execute: (
        id: string,
        params: Record<string, unknown>,
      ) => Promise<{ content: { text?: string }[]; details?: Record<string, unknown> }>;
    }
  >();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const notices: { text: string; level: string }[] = [];

  const pi = {
    on: () => {},
    registerTool: (t: {
      name: string;
      execute: (
        id: string,
        params: Record<string, unknown>,
      ) => Promise<{ content: { text?: string }[]; details?: Record<string, unknown> }>;
    }) => tools.set(t.name, t),
    registerCommand: (
      name: string,
      c: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) => commands.set(name, c),
    registerMessageRenderer: () => {},
    sendUserMessage: () => {},
    sendMessage: () => {},
    appendEntry: () => {},
  };

  try {
    extension(pi as never);
    const fb = tools.get("demo_rec_feedback");
    assert.ok(fb, "demo_rec_feedback tool is registered");
    const demoCmd = commands.get("demo");
    assert.ok(demoCmd);

    const ctx = {
      ui: { notify: (text: string, level = "info") => notices.push({ text, level }) },
      sessionManager: { getEntries: () => [] },
    };

    // Create via tool (works even with no active project)
    const c1 = await fb.execute("1", {
      action: "create",
      title: "Add export button to Voice tab",
      kind: "feature",
      priority: "high",
      notes: "Helpful for quick reviews",
      route: "#/voice/v2",
      project: "acme",
    });
    assert.match(c1.content[0]?.text ?? "", /Created feedback #1/);

    // Approve & add resolution via /demo feedback set
    await demoCmd.handler("feedback set 1 approved --note Ready for next sprint", ctx);
    assert.match(notices.at(-1)?.text ?? "", /updated feedback #1 \[approved/);

    // Get via tool
    const got = await fb.execute("2", { action: "get", id: 1 });
    assert.match(got.content[0]?.text ?? "", /Ready for next sprint/);

    // Update to shipped via tool
    const upd = await fb.execute("3", {
      action: "update",
      id: 1,
      status: "shipped",
      resolutionNote: "Shipped in PR #192",
    });
    assert.match(upd.content[0]?.text ?? "", /shipped/);

    // List & export via tool
    const listed = await fb.execute("4", { action: "list", status: "shipped" });
    assert.match(listed.content[0]?.text ?? "", /1 shipped/);

    const exp = await fb.execute("5", { action: "export", status: "shipped" });
    assert.match(exp.content[0]?.text ?? "", /Shipped in PR #192/);
  } finally {
    if (prevRoot === undefined) Reflect.deleteProperty(process.env, "DEMO_REC_ROOT");
    else process.env.DEMO_REC_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
