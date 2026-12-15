/**
 * Item 34 PR 2 — Panel routes, sandboxed `/interactive/` preview isolation,
 * cache consistency, strict request validation, and Render tab UI E2E behavior.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { writeAnnotations } from "../src/annotations/file.ts";
import { defaultConfig } from "../src/config.ts";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import { ROUTE_COST } from "../src/panel/cost.ts";
import { collapseProgress, latestInteractiveEvent } from "../src/panel/public/logview.js";
import { stepOf } from "../src/panel/public/steps.js";
import { interactivePreviewCap } from "../src/panel/server.ts";
import { deleteRenderFiles, saveRecord, startRecord } from "../src/render/store.ts";
import { Runtime } from "../src/runtime.ts";
import { writeStoryboard } from "../src/storyboard/store.ts";
import { markFinding, recordFinding } from "../src/workdir/findings.ts";
import { ensureProject } from "../src/workdir/layout.ts";

async function chromium() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const browserType = await chromium();
const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

async function makeFixtureVideo(outMp4: string): Promise<void> {
  fs.mkdirSync(path.dirname(outMp4), { recursive: true });
  if (!hasFfmpeg) {
    // CI runner without ffmpeg: deterministic non-empty bytes for API/Range/ZIP/security tests
    fs.writeFileSync(outMp4, Buffer.alloc(4096, 0x42));
    return;
  }
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x360:rate=15:duration=3",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=24000:duration=3",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    "-y",
    outMp4,
  ]);
}

async function seedFixture(opts?: {
  interactiveDefault?: "none" | "bundle" | "standalone" | "both";
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-int-panel-"));
  const cfg = defaultConfig(root);
  cfg.root = root;
  cfg.panelPort = 0;
  if (opts?.interactiveDefault) cfg.render.interactive = opts.interactiveDefault;
  const proj = ensureProject(root, {
    project: "panel-showcase",
    appName: "PanelApp",
    appUrl: "http://127.0.0.1:8000",
  });
  const rt = new Runtime(() => cfg);
  rt.setActiveProject(proj.slug);

  writeStoryboard(
    proj.dir,
    [
      "version: 1",
      'title: "Panel Showcase"',
      'start_url: "/"',
      "scenes:",
      "  - id: 01-home",
      '    title: "Overview"',
      '    why: "Fast team visibility"',
      "    steps:",
      "      - do: goto",
      '        url: "/"',
      "  - id: 02-detail",
      '    title: "Drill-down"',
      '    why: "Exact latency root cause"',
      "    steps:",
      "      - do: goto",
      '        url: "/detail"',
    ].join("\n"),
  );
  writeAnnotations(proj.dir, {
    basedOn: { vo: 1 },
    take: "take-001",
    by: "agent",
    items: [],
  });
  const f1 = recordFinding(proj.dir, {
    kind: "value",
    stage: "discovery",
    text: "P99 checkout latency dropped to 42ms after caching",
    evidence: [],
  });
  markFinding(proj.dir, f1.id, "use");

  // Draft v1 (must be rejected by POST /api/render-interactive)
  const draft = startRecord(proj.dir, {
    kind: "draft",
    basedOn: { annotations: 1 },
    timeline: 1,
    voVersion: 1,
    take: "take-001",
    by: "panel",
    options: { annotationTypes: "all", subtitles: false, logoBug: false },
    brands: ["neutral"],
    size: { width: 640, height: 360 },
  });
  draft.status = "done";
  saveRecord(proj.dir, draft);

  // Final v2 with TWO variants (`neutral` with subtitled row, plus `neutral_nobug`)
  const finalRec = startRecord(proj.dir, {
    kind: "final",
    basedOn: { annotations: 1 },
    timeline: 1,
    voVersion: 1,
    take: "take-001",
    by: "panel",
    options: { annotationTypes: "all", subtitles: true, logoBug: false },
    brands: ["neutral"],
    size: { width: 640, height: 360 },
  });
  const v1Dir = path.join(proj.dir, `render/v${finalRec.version}/neutral`);
  const v2Dir = path.join(proj.dir, `render/v${finalRec.version}/neutral_nobug`);
  const mp4A = "panel-showcase_v2_neutral.mp4";
  const mp4ASub = "panel-showcase_v2_neutral_subtitled.mp4";
  const mp4B = "panel-showcase_v2_neutral_nobug.mp4";
  await makeFixtureVideo(path.join(v1Dir, mp4A));
  fs.copyFileSync(path.join(v1Dir, mp4A), path.join(v1Dir, mp4ASub));
  fs.mkdirSync(v2Dir, { recursive: true });
  fs.copyFileSync(path.join(v1Dir, mp4A), path.join(v2Dir, mp4B));
  const vtt =
    "WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nTeam overview.\n\n00:00:01.500 --> 00:00:03.000\nExact root cause.\n";
  fs.writeFileSync(path.join(v1Dir, "panel-showcase_v2_neutral_transcript.vtt"), vtt);
  fs.writeFileSync(path.join(v2Dir, "panel-showcase_v2_neutral_nobug_transcript.vtt"), vtt);

  finalRec.status = "done";
  finalRec.variants = [
    {
      key: "neutral",
      brand: "neutral",
      dir: `render/v${finalRec.version}/neutral`,
      files: {
        full: mp4A,
        fullSubtitled: mp4ASub,
        vtt: "panel-showcase_v2_neutral_transcript.vtt",
        scenes: [],
      },
      bytes: fs.statSync(path.join(v1Dir, mp4A)).size,
      durationSec: 3,
      reuseKey: "k-a",
      timing: { titleMs: 0, sceneStart: { "01-home": 0, "02-detail": 1500 }, itemStart: [] },
    },
    {
      key: "neutral_nobug",
      brand: "neutral",
      dir: `render/v${finalRec.version}/neutral_nobug`,
      files: {
        full: mp4B,
        vtt: "panel-showcase_v2_neutral_nobug_transcript.vtt",
        scenes: [],
      },
      bytes: fs.statSync(path.join(v2Dir, mp4B)).size,
      durationSec: 3,
      reuseKey: "k-b",
      timing: { titleMs: 0, sceneStart: { "01-home": 0, "02-detail": 1500 }, itemStart: [] },
    },
  ];
  saveRecord(proj.dir, finalRec);

  return { root, cfg, proj, rt, draft, finalRec, v1Dir, v2Dir, mp4A, mp4B };
}

test("Item 34 PR 2: cost classification & scoped capability derivation", () => {
  assert.deepEqual(ROUTE_COST["render-interactive"], ["local"]);
  const capA = interactivePreviewCap("panel-secret-token-1234", "project-a");
  const capB = interactivePreviewCap("panel-secret-token-1234", "project-b");
  assert.equal(capA.length, 32);
  assert.notEqual(capA, capB, "preview cap is scoped per project slug");
  assert.notEqual(capA, "panel-secret-token-1234", "preview cap never equals panel bearer token");
});

test("Item 34 PR 2: interactive activity tracking isolates concurrent jobs & projects, collapses cleanly, and suppresses duplicate panel alerts", () => {
  const mk = (
    seq: number,
    type: string,
    project: string,
    job: string,
    extra: Record<string, unknown> = {},
  ) => ({
    seq,
    at: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    type,
    project,
    data: { job, message: `${type} ${job}`, ...extra },
  });

  // Interleaved concurrent jobs A and B in proj-a, plus C in proj-b:
  // A finishes while B is still running -> B MUST stay active for proj-a, and proj-b only sees C!
  const stream = [
    mk(1, "interactive.progress", "proj-a", "job-A", { done: 1, total: 5 }),
    mk(2, "interactive.progress", "proj-a", "job-B", { done: 1, total: 5 }),
    mk(3, "interactive.progress", "proj-b", "job-C", { done: 2, total: 5 }),
    mk(4, "render.interactive", "proj-a", "job-A", { by: "panel" }),
    mk(5, "interactive.progress", "proj-a", "job-B", { done: 3, total: 5 }),
  ];

  const activeA = latestInteractiveEvent(stream, "proj-a");
  assert.equal(
    activeA?.type,
    "interactive.progress",
    "running job B is NOT hidden when A finishes",
  );
  assert.equal(activeA?.data?.job, "job-B");

  const activeB = latestInteractiveEvent(stream, "proj-b");
  assert.equal(activeB?.data?.job, "job-C", "project filter prevents cross-project leakage");

  // Once job B fails, proj-a settles cleanly to failed (no stuck running state)
  const afterFail = [...stream, mk(6, "interactive.failed", "proj-a", "job-B", { by: "panel" })];
  const settledA = latestInteractiveEvent(afterFail, "proj-a");
  assert.equal(settledA?.type, "interactive.failed");
  assert.equal(settledA?.data?.job, "job-B");

  // collapseProgress: A finishing does NOT split B's progress into 2 rows!
  const collapsed = collapseProgress(afterFail);
  const bProgRows = collapsed.filter(
    (e) => e.type === "interactive.progress" && e.data?.job === "job-B",
  );
  assert.equal(bProgRows.length, 1, "interleaved A terminal did not split B's progress bucket");
  assert.equal(bProgRows[0]?.ticks, 2, "both B progress ticks collapsed into one row");

  // stepOf: panel-initiated interactive.failed is suppressed (local errorToast handles it), while agent-initiated alerts!
  assert.equal(stepOf({ type: "interactive.failed", data: { by: "panel" } })?.class, "quiet");
  assert.equal(stepOf({ type: "interactive.failed", data: { by: "agent" } })?.class, "alert");
});

test(
  "Item 34 PR 2: API validation, by:'panel' event, no-store zip cache, Range/HEAD & security probes",
  { timeout: 120_000 },
  async () => {
    const fx = await seedFixture();
    const { root, proj, rt, draft, finalRec, v1Dir, v2Dir, mp4A } = fx;
    const events: { type: string; data: Record<string, unknown> }[] = [];
    const unsub = rt.bus.subscribe((e) =>
      events.push({ type: e.type, data: (e.data ?? {}) as Record<string, unknown> }),
    );
    try {
      const panel = await rt.ensurePanel();
      const base = `http://127.0.0.1:${panel.port}`;
      const auth = { authorization: `Bearer ${panel.token}`, "content-type": "application/json" };

      // 1. GET /api/renders returns defaults.interactive + scoped interactiveBase (never leaking panel.token!)
      const beforeRes = await fetch(`${base}/api/renders`, { headers: auth });
      assert.equal(beforeRes.status, 200);
      const beforeJson = (await beforeRes.json()) as {
        defaults: { interactive: string };
        renders: {
          version: number;
          variants: { key: string; interactiveBase?: string }[];
        }[];
      };
      assert.equal(beforeJson.defaults.interactive, "none");
      const iBase = beforeJson.renders.find((r) => r.version === finalRec.version)?.variants[0]
        ?.interactiveBase as string;
      assert.ok(iBase && !iBase.includes(panel.token));

      // 2. Strict JSON input validation: malformed version/mode/variant MUST return 400 with ZERO side effects!
      const badPayloads = [
        { version: draft.version, mode: "both" }, // draft rejected
        { version: true, mode: "both" }, // boolean coerced to 1 must fail
        { version: "2", mode: "both" }, // string version must fail
        { version: finalRec.version, mode: "none" },
        { version: finalRec.version, mode: ["bundle"] }, // array coerced to string must fail
        { version: finalRec.version, variant: 17, mode: "both" }, // non-string variant must NOT build all!
        { version: finalRec.version, variant: "", mode: "both" }, // empty string variant must NOT build all!
        { version: finalRec.version, variant: "   ", mode: "both" }, // whitespace variant must NOT build all!
      ];
      for (const bad of badPayloads) {
        const res = await fetch(`${base}/api/render-interactive`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify(bad),
        });
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
      }
      assert.equal(
        events.filter((e) => e.type === "render.interactive").length,
        0,
        "failed validations emit zero render.interactive events",
      );
      assert.equal(fs.existsSync(path.join(v1Dir, "interactive")), false);
      assert.equal(fs.existsSync(path.join(v2Dir, "interactive")), false);

      // 3. Concurrent identical requests: disconnecting caller #1 MUST NOT abort caller #2, and only ONE event publishes!
      const ac1 = new AbortController();
      const req1 = fetch(`${base}/api/render-interactive`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ version: finalRec.version, variant: "neutral", mode: "both" }),
        signal: ac1.signal,
      }).catch((e) => e);
      const req2 = fetch(`${base}/api/render-interactive`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ version: finalRec.version, variant: "neutral", mode: "both" }),
      });
      // Immediately disconnect caller #1 while caller #2 stays connected
      setTimeout(() => ac1.abort(), 5);
      const [, builtRes] = await Promise.all([req1, req2]);
      assert.equal(
        builtRes.status,
        200,
        "second connected caller succeeds after first disconnects",
      );
      assert.equal(fs.existsSync(path.join(v1Dir, "interactive", "index.html")), true);
      assert.equal(fs.existsSync(path.join(v2Dir, "interactive")), false);
      const intEvents = events.filter((e) => e.type === "render.interactive");
      assert.equal(
        intEvents.length,
        1,
        "deduplicated concurrent build publishes exactly one render.interactive event",
      );
      assert.equal(
        intEvents[0]?.data.by,
        "panel",
        'panel-initiated render.interactive event carries by: "panel" (suppresses duplicate toast)',
      );
      const progEvents = events.filter((e) => e.type === "interactive.progress");
      assert.ok(
        progEvents.length >= 3,
        `interactive build emits live interactive.progress ticks (got ${progEvents.length})`,
      );
      assert.ok(
        progEvents.every(
          (e) =>
            typeof e.data.done === "number" &&
            typeof e.data.total === "number" &&
            (e.data.total as number) > 0 &&
            typeof e.data.message === "string",
        ),
        "every interactive.progress tick has done/total/message for Activity bar",
      );
      // collapseProgress collapses all interactive.progress ticks of one build job into a single log row and closes on render.interactive
      const winningJob = intEvents[0]?.data.job;
      const jobEvents = events
        .filter(
          (e) =>
            (e.type === "interactive.progress" || e.type === "render.interactive") &&
            e.data.job === winningJob,
        )
        .map((e, idx) => ({ ...e, seq: idx + 1, at: new Date(Date.now() + idx).toISOString() }));
      const collapsed = collapseProgress(jobEvents);
      assert.equal(
        collapsed.filter((e: { type: string }) => e.type === "interactive.progress").length,
        1,
        "collapseProgress keeps one summarized progress row per interactive build",
      );

      // 4. interactive.zip served via /media/ carries Cache-Control: no-store + interactiveRev populated!
      const afterJson = (await (await fetch(`${base}/api/renders`, { headers: auth })).json()) as {
        renders: { version: number; variants: { key: string; interactiveRev?: number }[] }[];
      };
      const v0After = afterJson.renders.find((r) => r.version === finalRec.version)?.variants[0];
      assert.ok((v0After?.interactiveRev ?? 0) > 0, "interactiveRev mtime revision present");
      const zipRes = await fetch(
        `${base}/media/project/render/v${finalRec.version}/neutral/interactive.zip?token=${panel.token}&v=${v0After?.interactiveRev}`,
      );
      assert.equal(zipRes.status, 200);
      assert.equal(
        zipRes.headers.get("cache-control"),
        "no-store",
        "mutable interactive.zip never cached across rebuilds",
      );

      // 5. Security probes + HEAD + Range (normal, open-ended, suffix, unsatisfiable 416)
      assert.equal(
        (
          await fetch(
            `${base}/interactive/deadbeefdeadbeefdeadbeefdeadbeef/${proj.slug}/v${finalRec.version}/neutral/index.html`,
          )
        ).status,
        401,
      );
      assert.equal(
        (
          await fetch(
            `${base}/interactive/${panel.token}/${proj.slug}/v${finalRec.version}/neutral/index.html`,
          )
        ).status,
        401,
      );
      assert.equal((await fetch(`${base}${iBase}/..%2Frecord.json`)).status, 404);
      assert.equal((await fetch(`${base}${iBase}/evil.js`)).status, 404);
      const outside = path.join(root, "secret.txt");
      fs.writeFileSync(outside, "top-secret");
      fs.symlinkSync(outside, path.join(v1Dir, "interactive", "escape.html"));
      assert.equal((await fetch(`${base}${iBase}/escape.html`)).status, 404);

      const headHtml = await fetch(`${base}${iBase}/index.html`, { method: "HEAD" });
      assert.equal(headHtml.status, 200);
      assert.equal(await headHtml.text(), "");
      assert.ok(Number(headHtml.headers.get("content-length")) > 100);

      const dlRes = await fetch(`${base}${iBase}/standalone.html?download=1`);
      assert.equal(dlRes.status, 200);
      assert.match(dlRes.headers.get("content-disposition") ?? "", /^attachment; filename="/);
      assert.match(dlRes.headers.get("content-security-policy") ?? "", /sandbox allow-scripts/);
      assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");

      const mp4Size = fs.statSync(path.join(v1Dir, mp4A)).size;
      const rNormal = await fetch(`${base}${iBase}/${mp4A}`, {
        headers: { range: "bytes=0-1023" },
      });
      assert.equal(rNormal.status, 206);
      assert.equal((await rNormal.arrayBuffer()).byteLength, 1024);

      const rOpen = await fetch(`${base}${iBase}/${mp4A}`, {
        headers: { range: `bytes=${mp4Size - 512}-` },
      });
      assert.equal(rOpen.status, 206);
      assert.equal((await rOpen.arrayBuffer()).byteLength, 512);

      const rSuffix = await fetch(`${base}${iBase}/${mp4A}`, { headers: { range: "bytes=-256" } });
      assert.equal(rSuffix.status, 206);
      assert.equal((await rSuffix.arrayBuffer()).byteLength, 256);

      const rHead = await fetch(`${base}${iBase}/${mp4A}`, {
        method: "HEAD",
        headers: { range: "bytes=0-127" },
      });
      assert.equal(rHead.status, 206);
      assert.equal(rHead.headers.get("content-length"), "128");

      const rBad = await fetch(`${base}${iBase}/${mp4A}`, {
        headers: { range: `bytes=${mp4Size + 100}-` },
      });
      assert.equal(rBad.status, 416);

      // 6. Deleted render becomes 404 immediately on /interactive/
      deleteRenderFiles(proj.dir, finalRec.version, "deleted");
      assert.equal((await fetch(`${base}${iBase}/index.html`)).status, 404);
    } finally {
      unsub();
      await rt.shutdown().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "Item 34 PR 2 (Chromium E2E): interactive UI build flow, missing-artifact hiding, modal preservation & sandboxed playback",
  { skip: (!browserType || !hasFfmpeg) && "needs Playwright Chromium + ffmpeg", timeout: 120_000 },
  async () => {
    const fx = await seedFixture({ interactiveDefault: "bundle" });
    const { root, rt, finalRec, v1Dir } = fx;
    let browser: import("playwright").Browser | undefined;
    try {
      const panel = await rt.ensurePanel();
      const base = `http://127.0.0.1:${panel.port}`;
      if (!browserType) return;
      browser = await browserType.launch({ headless: true });

      const page = await browser.newPage({ viewport: { width: 1440, height: 760 } });
      const panelErrors: string[] = [];
      page.on("pageerror", (e) => panelErrors.push(e.message));
      await page.goto(`${panel.url}#/render/v${finalRec.version}`);
      await page.waitForSelector('button[data-act="build-interactive"][data-variant="neutral"]');

      // 1. Subtitled row omits interactive build button; two real variants each have one
      assert.equal(await page.locator('button[data-act="build-interactive"]').count(), 2);
      // Before building, no showcase/standalone links exist yet
      assert.equal(await page.locator('a[data-act="open-interactive-bundle"]').count(), 0);

      // 2. Click "build interactive" right inside Variants table for `neutral` — links appear live without manual reload!
      await page.click('button[data-act="build-interactive"][data-variant="neutral"]');
      await page.waitForSelector('a[data-act="open-interactive-bundle"]');
      assert.equal(await page.locator('a[data-act="dl-interactive-zip"]').count(), 1);
      assert.equal(await page.locator('a[data-act="open-interactive-standalone"]').count(), 1);
      assert.equal(await page.locator('a[data-act="dl-interactive-standalone"]').count(), 1);
      const bundleHref = await page
        .locator('a[data-act="open-interactive-bundle"]')
        .getAttribute("href");
      const standaloneHref = await page
        .locator('a[data-act="open-interactive-standalone"]')
        .getAttribute("href");
      assert.ok(bundleHref && standaloneHref);

      // 3. Independent on-disk availability:
      // 3a. Delete index.html only -> bundle.zip MUST stay visible while showcase link disappears!
      fs.rmSync(path.join(v1Dir, "interactive", "index.html"), { force: true });
      await page.reload();
      await page.waitForSelector('a[data-act="dl-interactive-zip"]');
      assert.equal(
        await page.locator('a[data-act="open-interactive-bundle"]').count(),
        0,
        "deleted index.html hidden",
      );
      assert.equal(
        await page.locator('a[data-act="dl-interactive-zip"]').count(),
        1,
        "intact interactive.zip remains available even when index.html is removed",
      );
      // 3b. Delete standalone.html too -> standalone link hides & button returns to "build interactive"
      fs.rmSync(path.join(v1Dir, "interactive", "standalone.html"), { force: true });
      await page.reload();
      await page.waitForSelector('a[data-act="dl-interactive-zip"]');
      assert.equal(
        await page.locator('a[data-act="open-interactive-standalone"]').count(),
        0,
        "deleted standalone.html hidden from UI",
      );
      assert.equal(
        await page
          .locator('button[data-act="build-interactive"][data-variant="neutral"]')
          .innerText(),
        "build interactive",
      );

      // 4. Rebuild via Download menu -> showcase + standalone links reappear live!
      await page.click('details.render-download summary[data-act="download"]');
      await page.waitForSelector('button[data-act="menu-build-interactive"]');
      await page.click('button[data-act="menu-build-interactive"]');
      await page.waitForSelector('a[data-act="open-interactive-standalone"]');
      await page.waitForSelector('a[data-act="open-interactive-bundle"]');

      // 5. Custom render modal: starts from config default ("bundle"), preserves choice across Draft toggle,
      //    and submitting with explicit "none" sends options.interactive === "none"!
      //    Seed an approved annotation + edit timeline so Final submit button is unblocked, and intercept POST /api/render.
      let submittedRenderBody: Record<string, unknown> | undefined;
      await page.route("**/api/renders", async (route) => {
        const resp = await route.fetch();
        const json = (await resp.json()) as Record<string, unknown>;
        json.hasEdit = true;
        json.finalBlocker = null;
        json.annotationVersions = [
          {
            version: 1,
            vo: 1,
            enabled: 0,
            types: [],
            redactions: 0,
            accepted: true,
            usable: true,
            onLine: true,
          },
        ];
        await route.fulfill({ response: resp, json });
      });
      await page.route("**/api/render", async (route) => {
        submittedRenderBody = route.request().postDataJSON() as Record<string, unknown>;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ job: "mock-render-job" }),
        });
      });
      await page.reload();
      await page.waitForSelector('button[data-act="new-render"]');
      await page.click('button[data-act="new-render"]');
      await page.waitForSelector("details.render-change summary");
      await page.click("details.render-change summary");
      const sel = page.locator('select[data-field="interactive"]');
      assert.equal(await sel.isDisabled(), true, "disabled on Draft");
      assert.equal(await sel.inputValue(), "none", "shows none on Draft");
      await page.click('input[name="kind"] >> nth=1'); // switch to Final
      assert.equal(await sel.isDisabled(), false, "enabled on Final");
      assert.equal(await sel.inputValue(), "bundle", "preserves configured default bundle");
      await sel.selectOption("standalone");
      await page.click('input[name="kind"] >> nth=0'); // Draft
      await page.click('input[name="kind"] >> nth=1'); // back to Final
      assert.equal(
        await sel.inputValue(),
        "standalone",
        "preserves user selection across Draft toggle",
      );
      await sel.selectOption("none");
      await page.click('button[data-act="render-now"]');
      await page.waitForTimeout(150);
      assert.equal(submittedRenderBody?.kind, "final");
      assert.equal(
        (submittedRenderBody?.options as Record<string, unknown> | undefined)?.interactive,
        "none",
        'submitting Final with "none" sends explicit options.interactive="none" overriding config default',
      );
      assert.deepEqual(panelErrors, [], "zero page errors on Render tab");
      await page.close();

      // 6. Open sandboxed bundle showcase (/interactive/.../index.html) and verify actual <video> playback progression!
      const bundlePage = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      const bundleErrors: string[] = [];
      bundlePage.on("pageerror", (e) => bundleErrors.push(e.message));
      await bundlePage.goto(`${base}${bundleHref}`);
      await bundlePage.waitForSelector("#chapter-list .chapter-item");
      const iso = (await bundlePage.evaluate(`(async () => {
        let storageBlocked = false;
        try { window.sessionStorage.getItem("demo-rec-token"); } catch { storageBlocked = true; }
        let fetchBlocked = false;
        try { await fetch("/api/state"); } catch { fetchBlocked = true; }
        return { origin: window.origin, storageBlocked, fetchBlocked };
      })()`)) as { origin: string; storageBlocked: boolean; fetchBlocked: boolean };
      assert.equal(iso.origin, "null");
      assert.equal(iso.storageBlocked, true);
      assert.equal(iso.fetchBlocked, true);
      const videoProgressed = (await bundlePage.evaluate(`(async () => {
        const v = document.querySelector("video");
        v.muted = true;
        if (v.readyState < 1) {
          await new Promise((r) => v.addEventListener("loadedmetadata", r, { once: true }));
        }
        await v.play();
        await new Promise((r) => setTimeout(r, 350));
        return { readyState: v.readyState, duration: v.duration, currentTime: v.currentTime };
      })()`)) as { readyState: number; duration: number; currentTime: number };
      assert.ok(videoProgressed.readyState >= 1 && videoProgressed.duration > 2);
      assert.ok(
        videoProgressed.currentTime > 0,
        `bundle <video> actually advanced during playback (t=${videoProgressed.currentTime})`,
      );
      assert.deepEqual(bundleErrors, []);
      await bundlePage.close();

      // 7. Open sandboxed standalone HTML (/interactive/.../standalone.html) and verify playback progression!
      const soloPage = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      const soloErrors: string[] = [];
      soloPage.on("pageerror", (e) => soloErrors.push(e.message));
      await soloPage.goto(`${base}${standaloneHref}`);
      await soloPage.waitForSelector("#slide-stage");
      assert.equal(await soloPage.evaluate("window.origin"), "null");
      // Click play on standalone stage and verify time readout advances
      await soloPage.evaluate(`(() => {
        const a = document.querySelector("audio");
        if (a) a.muted = true;
      })()`);
      await soloPage.click("#btn-play");
      await soloPage.waitForTimeout(450);
      const soloTime = (await soloPage.evaluate(`(() => {
        const a = document.querySelector("audio");
        const scrub = document.getElementById("scrubber");
        return { audioTime: a ? a.currentTime : 0, scrubVal: scrub ? Number(scrub.value) : 0 };
      })()`)) as { audioTime: number; scrubVal: number };
      assert.ok(
        soloTime.audioTime > 0 || soloTime.scrubVal > 0,
        `standalone playback advanced (audio=${soloTime.audioTime}, scrub=${soloTime.scrubVal})`,
      );
      assert.deepEqual(soloErrors, []);
      await soloPage.close();
    } finally {
      await browser?.close().catch(() => {});
      await rt.shutdown().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
