/**
 * Item 34 PR 2 — Panel routes, sandboxed `/interactive/` preview isolation,
 * and Render tab UI controls (DownloadMenu, Variants table, Custom render modal).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { writeAnnotations } from "../src/annotations/file.ts";
import { defaultConfig } from "../src/config.ts";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import { ROUTE_COST } from "../src/panel/cost.ts";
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

async function makeFixtureVideo(outMp4: string): Promise<void> {
  fs.mkdirSync(path.dirname(outMp4), { recursive: true });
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

test("Item 34 PR 2: cost classification & scoped capability derivation", () => {
  assert.deepEqual(ROUTE_COST["render-interactive"], ["local"]);
  const capA = interactivePreviewCap("panel-secret-token-1234", "project-a");
  const capB = interactivePreviewCap("panel-secret-token-1234", "project-b");
  assert.equal(capA.length, 32);
  assert.notEqual(capA, capB, "preview cap is scoped per project slug");
  assert.notEqual(capA, "panel-secret-token-1234", "preview cap never equals panel bearer token");
});

test(
  "Item 34 PR 2: Render tab UI, POST /api/render-interactive, and sandboxed /interactive/ preview E2E",
  { timeout: 120_000 },
  async () => {
    const pw = await chromium();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-int-panel-"));
    const cfg = defaultConfig(root);
    cfg.root = root;
    cfg.panelPort = 0;
    const proj = ensureProject(root, {
      project: "panel-showcase",
      appName: "PanelApp",
      appUrl: "http://127.0.0.1:8000",
    });

    const rt = new Runtime(() => cfg);
    rt.setActiveProject(proj.slug);
    let browser: import("playwright").Browser | undefined;

    try {
      // Seed storyboard, annotations, finding, draft v1, and final v2 with real MP4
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

      // Final v2 with real MP4 + VTT + poster
      const finalRec = startRecord(proj.dir, {
        kind: "final",
        basedOn: { annotations: 1 },
        timeline: 1,
        voVersion: 1,
        take: "take-001",
        by: "panel",
        options: { annotationTypes: "all", subtitles: false, logoBug: false },
        brands: ["neutral"],
        size: { width: 640, height: 360 },
      });
      const varDir = path.join(proj.dir, `render/v${finalRec.version}/neutral`);
      const mp4Name = "panel-showcase_v2_neutral.mp4";
      await makeFixtureVideo(path.join(varDir, mp4Name));
      fs.writeFileSync(
        path.join(varDir, "panel-showcase_v2_neutral_transcript.vtt"),
        "WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nTeam overview.\n\n00:00:01.500 --> 00:00:03.000\nExact root cause.\n",
      );
      finalRec.status = "done";
      finalRec.variants = [
        {
          key: "neutral",
          brand: "neutral",
          dir: `render/v${finalRec.version}/neutral`,
          files: {
            full: mp4Name,
            vtt: "panel-showcase_v2_neutral_transcript.vtt",
            scenes: [],
          },
          bytes: fs.statSync(path.join(varDir, mp4Name)).size,
          durationSec: 3,
          reuseKey: "k-panel",
          timing: {
            titleMs: 0,
            sceneStart: { "01-home": 0, "02-detail": 1500 },
            itemStart: [],
          },
        },
      ];
      saveRecord(proj.dir, finalRec);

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
          variants: { key: string; interactiveBase?: string; files: Record<string, unknown> }[];
        }[];
      };
      assert.equal(beforeJson.defaults.interactive, "none");
      const v2Before = beforeJson.renders.find((r) => r.version === finalRec.version);
      assert.ok(v2Before?.variants[0]?.interactiveBase, "final variant exposes interactiveBase");
      const iBase = v2Before.variants[0].interactiveBase as string;
      assert.equal(
        iBase.includes(panel.token),
        false,
        "interactiveBase MUST NEVER contain the panel bearer token",
      );

      // 2. POST /api/render-interactive validation errors
      const badDraft = await fetch(`${base}/api/render-interactive`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ version: draft.version, mode: "both" }),
      });
      assert.equal(badDraft.status, 400);
      const badNone = await fetch(`${base}/api/render-interactive`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ version: finalRec.version, mode: "none" }),
      });
      assert.equal(badNone.status, 400);

      // 3. POST /api/render-interactive builds bundle + standalone on demand
      const builtRes = await fetch(`${base}/api/render-interactive`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ version: finalRec.version, variant: "neutral", mode: "both" }),
      });
      assert.equal(builtRes.status, 200);
      const builtJson = (await builtRes.json()) as {
        version: number;
        mode: string;
        results: {
          files: { interactive?: string; interactiveStandalone?: string; interactiveZip?: string };
        }[];
      };
      assert.equal(builtJson.version, finalRec.version);
      assert.equal(builtJson.results[0]?.files.interactive, "interactive/index.html");
      assert.equal(
        builtJson.results[0]?.files.interactiveStandalone,
        "interactive/standalone.html",
      );
      assert.equal(builtJson.results[0]?.files.interactiveZip, "interactive.zip");

      // 4. Security probes on /interactive/
      // Wrong cap -> 401
      const wrongCap = await fetch(
        `${base}/interactive/deadbeefdeadbeefdeadbeefdeadbeef/${proj.slug}/v${finalRec.version}/neutral/index.html`,
      );
      assert.equal(wrongCap.status, 401);
      // Real panel bearer token used as cap -> 401!
      const rawTokenAsCap = await fetch(
        `${base}/interactive/${panel.token}/${proj.slug}/v${finalRec.version}/neutral/index.html`,
      );
      assert.equal(rawTokenAsCap.status, 401, "panel bearer token cannot be used as preview cap");
      // Path traversal / non-whitelisted file -> 404
      assert.equal((await fetch(`${base}${iBase}/..%2Frecord.json`)).status, 404);
      assert.equal((await fetch(`${base}${iBase}/evil.js`)).status, 404);
      // Symlink escaping interactive dir -> 404
      const outside = path.join(root, "secret.txt");
      fs.writeFileSync(outside, "top-secret");
      const escLink = path.join(varDir, "interactive", "escape.html");
      fs.symlinkSync(outside, escLink);
      assert.equal((await fetch(`${base}${iBase}/escape.html`)).status, 404);
      // Download query param adds Content-Disposition attachment + sandbox CSP
      const dlRes = await fetch(`${base}${iBase}/standalone.html?download=1`);
      assert.equal(dlRes.status, 200);
      assert.match(dlRes.headers.get("content-disposition") ?? "", /^attachment; filename="/);
      assert.match(dlRes.headers.get("content-security-policy") ?? "", /sandbox allow-scripts/);
      assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");
      // Range request on sibling MP4 -> 206 Partial Content
      const rangeRes = await fetch(`${base}${iBase}/${mp4Name}`, {
        headers: { range: "bytes=0-1023" },
      });
      assert.equal(rangeRes.status, 206);

      // 5. Real Chromium E2E: Render tab UI + Sandboxed preview CSP verification!
      if (pw) {
        browser = await pw.launch({ headless: true });

        // 5a. Open panel Render tab
        const panelPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const panelErrors: string[] = [];
        panelPage.on("pageerror", (e) => panelErrors.push(e.message));
        await panelPage.goto(`${panel.url}#/render/v${finalRec.version}`);
        await panelPage.waitForSelector('details.render-download summary[data-act="download"]');

        // Open Download menu and confirm all interactive actions appear
        await panelPage.click('details.render-download summary[data-act="download"]');
        assert.equal(await panelPage.locator('a[data-act="menu-open-bundle"]').count(), 1);
        assert.equal(await panelPage.locator('a[data-act="menu-dl-zip"]').count(), 1);
        assert.equal(await panelPage.locator('a[data-act="menu-open-standalone"]').count(), 1);
        assert.equal(await panelPage.locator('a[data-act="menu-dl-standalone"]').count(), 1);
        assert.equal(
          await panelPage.locator('button[data-act="menu-build-interactive"]').count(),
          1,
        );

        // Open Custom render modal and confirm interactive selector (disabled on Draft, enabled on Final)
        await panelPage.click('button[data-act="new-render"]');
        await panelPage.waitForSelector("details.render-change summary");
        await panelPage.click("details.render-change summary");
        await panelPage.waitForSelector('select[data-field="interactive"]');
        assert.equal(
          await panelPage.locator('select[data-field="interactive"]').isDisabled(),
          true,
          "interactive selector disabled while Draft is selected",
        );
        await panelPage.click('input[name="kind"] >> nth=1');
        assert.equal(
          await panelPage.locator('select[data-field="interactive"]').isDisabled(),
          false,
          "interactive selector enabled when Final is selected",
        );
        assert.deepEqual(panelErrors, [], "zero page errors on Render tab");
        await panelPage.close();

        // 5b. Open sandboxed bundle showcase (/interactive/.../index.html)
        const bundlePage = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        const bundleErrors: string[] = [];
        bundlePage.on("pageerror", (e) => bundleErrors.push(e.message));
        await bundlePage.goto(`${base}${iBase}/index.html`);
        await bundlePage.waitForSelector("#chapter-list .chapter-item");

        // Verify opaque sandboxed origin & blocked sessionStorage + blocked /api/ fetch
        const iso = (await bundlePage.evaluate(`(async () => {
          let storageBlocked = false;
          try { window.sessionStorage.getItem("demo-rec-token"); } catch { storageBlocked = true; }
          let fetchBlocked = false;
          try { await fetch("/api/state"); } catch { fetchBlocked = true; }
          return { origin: window.origin, storageBlocked, fetchBlocked };
        })()`)) as { origin: string; storageBlocked: boolean; fetchBlocked: boolean };
        assert.equal(iso.origin, "null", "sandboxed preview runs in opaque origin");
        assert.equal(iso.storageBlocked, true, "sandboxed preview cannot read sessionStorage");
        assert.equal(iso.fetchBlocked, true, "sandboxed preview cannot fetch /api/state");

        // Verify <video> actually loads sibling ./mp4 inside sandbox!
        const videoReady = (await bundlePage.evaluate(`new Promise((resolve) => {
          const v = document.querySelector("video");
          const done = () => resolve({ readyState: v.readyState, duration: v.duration });
          if (v.readyState >= 1) return done();
          v.addEventListener("loadedmetadata", done, { once: true });
          setTimeout(done, 5000);
        })`)) as { readyState: number; duration: number };
        assert.ok(
          videoReady.readyState >= 1 && videoReady.duration > 2,
          `sandboxed <video> loaded sibling MP4 (readyState=${videoReady.readyState}, dur=${videoReady.duration})`,
        );
        assert.deepEqual(bundleErrors, [], "zero page errors in sandboxed bundle showcase");
        await bundlePage.close();

        // 5c. Open sandboxed standalone HTML (/interactive/.../standalone.html)
        const soloPage = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        const soloErrors: string[] = [];
        soloPage.on("pageerror", (e) => soloErrors.push(e.message));
        await soloPage.goto(`${base}${iBase}/standalone.html`);
        await soloPage.waitForSelector("#slide-stage");
        assert.equal(await soloPage.evaluate("window.origin"), "null");
        assert.deepEqual(soloErrors, [], "zero page errors in sandboxed standalone HTML");
        await soloPage.close();
      }

      // 6. Deleted render becomes 404 immediately on /interactive/
      deleteRenderFiles(proj.dir, finalRec.version, "deleted");
      assert.equal((await fetch(`${base}${iBase}/index.html`)).status, 404);
    } finally {
      await browser?.close().catch(() => {});
      await rt.shutdown().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
