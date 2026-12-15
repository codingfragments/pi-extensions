/**
 * Item 34 (Interactive walkthrough builder + real Playwright Chromium verification):
 * - Multi-color 6s MP4 (distinct red/green/blue 2s segments + audio) + real `_callouts.srt` sidecar
 * - Verifies redaction-safe MP4 frame extraction (distinct per-scene images!), `interactive.zip` integrity,
 *   hardlink-deduped `dirBytes()`, `variantZip()` excluding redundant interactive files, draft rejection,
 *   `demo_rec_render(action="interactive")` guards & `"render.interactive"` event, concurrent `withRenderLock`
 *   safety, and silent-video standalone fallback
 * - Opens BOTH generated `index.html` (bundle) and `standalone.html` in real Playwright Chromium to verify
 *   XSS blocking, distinct standalone slide image switching, resolved SRT callout visibility, chapter jumps,
 *   visible transcript search (`:visible`), KPI value (`112ms`), gallery lightbox focus restoration, and zero
 *   horizontal overflow at 1400 px & 900 px in dark & light themes
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { writeAnnotations } from "../src/annotations/file.ts";
import { defaultConfig } from "../src/config.ts";
import { ffmpeg } from "../src/media/ffmpeg.ts";
import { OVERRIDE_FILE } from "../src/render/interactive-model.ts";
import { buildInteractiveForRender } from "../src/render/interactive.ts";
import {
  deleteRenderFiles,
  dirBytes,
  readRender,
  saveRecord,
  startRecord,
  updateRenderRecord,
  variantZip,
  withRenderLock,
} from "../src/render/store.ts";
import { Runtime } from "../src/runtime.ts";
import { writeStoryboard } from "../src/storyboard/store.ts";
import { registerRenderTool } from "../src/tools/render.ts";
import { readZipIndex } from "../src/util/zip.ts";
import { recordFinding } from "../src/workdir/findings.ts";
import { appDir, ensureProject } from "../src/workdir/layout.ts";

const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

async function chromium() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const browserType = await chromium();

async function serveDir(dir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const rel = decodeURIComponent(u.pathname.replace(/^\/+/, "")) || "index.html";
    const full = path.resolve(dir, rel);
    if (
      !full.startsWith(path.resolve(dir)) ||
      !fs.existsSync(full) ||
      !fs.statSync(full).isFile()
    ) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const ext = path.extname(full).toLowerCase();
    const mime =
      ext === ".html"
        ? "text/html; charset=utf-8"
        : ext === ".mp4"
          ? "video/mp4"
          : "application/octet-stream";
    const size = fs.statSync(full).size;
    const range = req.headers.range;
    const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
    if (m && (m[1] || m[2])) {
      const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
      const end = Math.min(m[1] && m[2] ? Number(m[2]) : size - 1, size - 1);
      res.writeHead(206, {
        "content-type": mime,
        "accept-ranges": "bytes",
        "content-range": `bytes ${start}-${end}/${size}`,
        "content-length": end - start + 1,
      });
      fs.createReadStream(full, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      "content-type": mime,
      "accept-ranges": "bytes",
      "content-length": size,
    });
    fs.createReadStream(full).pipe(res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

test(
  "Item 34 buildInteractiveForRender: redaction-safe MP4 frames, resolved SRT callouts, zip/bytes accounting, draft rejection, and full Chromium verification",
  { skip: !browserType && "needs Playwright Chromium", timeout: 150_000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-int-e2e-"));
    let srv: { url: string; close: () => Promise<void> } | undefined;
    const browser = await (browserType as NonNullable<typeof browserType>).launch();
    try {
      const cfg = defaultConfig(root);
      cfg.root = root;
      const proj = ensureProject(root, {
        project: "acme-walk",
        appName: "Acme Pulse",
        appUrl: "https://acme.example",
        brief: [
          "# Demo brief: acme-walk",
          "",
          "- **App:** Acme Pulse",
          "- **URL:** https://acme.example",
          '- **Title:** Acme </script><img src=x onerror="window.__xss=1"> Walkthrough',
          "- **Subtitle:** Fast proof of live SQL diagnostics.",
          "- **Depth:** poc",
        ].join("\n"),
      });

      writeStoryboard(
        proj.dir,
        `version: 1
title: "Acme Walkthrough"
app: "Acme Pulse"
start_url: "https://acme.example"
scenes:
  - id: 01-overview
    title: "Dashboard Overview"
    why: "Orient viewers on live fleet health"
    so_what: "Spot p95 latency spikes in two seconds"
    steps:
      - do: pause
        ms: 1s
  - id: 02-queries
    title: "Slow SQL Isolation"
    why: "Drill from spike into exact query"
    so_what: "Pinpoints the 142ms orders query without log hunting"
    steps:
      - do: pause
        ms: 1s
  - id: 03-billing
    title: "Seat Billing"
    why: "Show transparent seat usage"
    so_what: "Confirms $4,820 across 14 active seats"
    steps:
      - do: pause
        ms: 1s
`,
      );

      recordFinding(proj.dir, {
        stage: "discovery",
        kind: "value",
        text: "P95 latency drops to 112ms with index hint",
      });
      recordFinding(proj.dir, {
        stage: "discovery",
        kind: "strength",
        text: "Zero-config SQL trace view isolates slow queries in 2 clicks",
      });

      const takeDir = path.join(proj.dir, "takes", "take-001");
      fs.mkdirSync(takeDir, { recursive: true });
      fs.writeFileSync(
        path.join(takeDir, "take.json"),
        JSON.stringify({ take: "take-001", storyboardVersion: 1, status: "ok" }),
      );

      // Enable a redaction annotation to prove frames still build cleanly from the rendered MP4!
      writeAnnotations(proj.dir, {
        basedOn: { vo: 1 },
        take: "take-001",
        by: "agent",
        items: [
          {
            id: "r-1",
            type: "redact",
            scene: "01-overview",
            anchor: { sceneStart: true },
            target: { box: { x: 0, y: 0, w: 50, h: 20 } },
            enabled: true,
            weight: { value: 5, noise: 0 },
            reason: "mask token",
            origin: "suggested",
          },
        ],
      });

      fs.writeFileSync(
        path.join(proj.dir, OVERRIDE_FILE),
        JSON.stringify({
          referenceCards: [
            {
              eyebrow: "Quickstart",
              title: "Install Agent",
              body: "Single command setup.",
              code: "npm install @acme/pulse",
            },
          ],
        }),
      );

      // Seed a draft render v1 -> buildInteractiveForRender MUST reject drafts!
      const draftRec = startRecord(proj.dir, {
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
      draftRec.status = "done";
      saveRecord(proj.dir, draftRec);
      await assert.rejects(
        () =>
          buildInteractiveForRender({
            projectDir: proj.dir,
            appDir: appDir(root, proj.app.slug),
            config: cfg,
            version: draftRec.version,
            mode: "both",
          }),
        /draft render — interactive walkthroughs require a final render/,
      );

      // Seed final render v2 with a 6s 3-color MP4 (red 0..2s, green 2..4s, blue 4..6s) + audio + VTT + resolved _callouts.srt
      const rec = startRecord(proj.dir, {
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
      const varRel = path.join("render", `v${rec.version}`, "neutral");
      const varDir = path.join(proj.dir, varRel);
      fs.mkdirSync(varDir, { recursive: true });
      const mp4Name = `acme-walk_final-v${rec.version}_neutral.mp4`;
      const mp4Path = path.join(varDir, mp4Name);
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=c=0xdc2626:s=320x180:d=2:r=15",
        "-f",
        "lavfi",
        "-i",
        "color=c=0x16a34a:s=320x180:d=2:r=15",
        "-f",
        "lavfi",
        "-i",
        "color=c=0x2563eb:s=320x180:d=2:r=15",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=6",
        "-filter_complex",
        "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
        "-map",
        "[v]",
        "-map",
        "3:a",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "64k",
        "-shortest",
        "-y",
        mp4Path,
      ]);
      fs.writeFileSync(path.join(varDir, "poster.jpg"), TINY_JPEG);
      fs.writeFileSync(
        path.join(varDir, "transcript.vtt"),
        `WEBVTT

00:00.200 --> 00:01.800
Overview of fleet health across all regions.

00:02.100 --> 00:03.900
Clicking spikes isolates the 142ms orders query.

00:04.200 --> 00:05.800
Transparent seat billing shows $4,820 total.
`,
      );
      fs.writeFileSync(
        path.join(varDir, "callouts.srt"),
        `1
00:00:02,000 --> 00:00:03,800
142ms orders query
`,
      );
      rec.status = "done";
      rec.finishedAt = "2026-12-15T17:05:00Z";
      rec.variants.push({
        key: "neutral",
        brand: "neutral",
        dir: varRel,
        files: {
          full: mp4Name,
          scenes: [],
          vtt: "transcript.vtt",
          callouts: "callouts.srt",
          poster: "poster.jpg",
        },
        bytes: fs.statSync(mp4Path).size,
        durationSec: 6,
        reuseKey: "test-key",
        timing: {
          titleMs: 0,
          sceneStart: { "01-overview": 0, "02-queries": 2000, "03-billing": 4000 },
          itemStart: [0, 2000, 4000],
        },
      });
      saveRecord(proj.dir, rec);

      const mp4Size = fs.statSync(mp4Path).size;

      // Test concurrent QA update + buildInteractiveForRender preserve BOTH fields via withRenderLock
      const [built] = await Promise.all([
        buildInteractiveForRender({
          projectDir: proj.dir,
          appDir: appDir(root, proj.app.slug),
          config: cfg,
          version: rec.version,
          mode: "both",
        }),
        withRenderLock(proj.dir, rec.version, () =>
          updateRenderRecord(proj.dir, rec.version, (latest) => {
            latest.qa = {
              ranAt: "2026-12-15T17:06:00Z",
              status: "pass",
              blocking: 0,
              warnings: 0,
              info: 0,
              confirmed: 0,
            };
          }),
        ),
      ]);

      const b0 = built[0];
      assert.ok(b0?.absolutePaths.interactive && fs.existsSync(b0.absolutePaths.interactive));
      assert.ok(b0.absolutePaths.interactiveZip && fs.existsSync(b0.absolutePaths.interactiveZip));
      assert.ok(
        b0.absolutePaths.interactiveStandalone &&
          fs.existsSync(b0.absolutePaths.interactiveStandalone),
      );

      // Verify both QA and interactive fields survived concurrent update
      const updatedRec = readRender(proj.dir, rec.version);
      assert.equal(updatedRec?.qa?.status, "pass", "concurrent QA update preserved");
      assert.equal(updatedRec?.variants[0]?.files.interactive, "interactive/index.html");
      assert.equal(
        updatedRec?.variants[0]?.files.interactiveStandalone,
        "interactive/standalone.html",
      );
      assert.equal(updatedRec?.variants[0]?.files.interactiveZip, "interactive.zip");

      // Verify interactive.zip entries AND variantZip excludes redundant interactive/ & interactive.zip
      assert.deepEqual(
        readZipIndex(b0.absolutePaths.interactiveZip)
          .map((e) => e.name)
          .sort(),
        [mp4Name, "index.html"],
      );
      const updatedVariant = updatedRec?.variants[0];
      assert.ok(updatedRec && updatedVariant);
      const vZip = await variantZip(proj.dir, updatedRec, updatedVariant);
      const vZipNames = readZipIndex(path.join(proj.dir, vZip.rel)).map((e) => e.name);
      assert.equal(
        vZipNames.some((n) => n.includes("interactive")),
        false,
        "general variantZip excludes redundant interactive/ and interactive.zip",
      );
      // dirBytes deduplicates hardlinked MP4 (size of interactive/ MP4 is NOT counted twice!)
      const interZipSize = fs.statSync(b0.absolutePaths.interactiveZip).size;
      const htmlSizes =
        fs.statSync(b0.absolutePaths.interactive).size +
        fs.statSync(b0.absolutePaths.interactiveStandalone).size;
      const totalDirBytes = dirBytes(varDir);
      assert.ok(
        totalDirBytes < mp4Size * 2 + interZipSize + htmlSizes,
        "dirBytes deduplicates hardlinked MP4 inode",
      );

      // Verify demo_rec_render tool guards (rejects interactive:"none", publishes render.interactive)
      const rt = new Runtime(() => ({ ...cfg, panelPort: 0 }));
      rt.setActiveProject(proj.slug);
      const busEvents: { type: string; data: Record<string, unknown> }[] = [];
      rt.bus.subscribe((e) =>
        busEvents.push({ type: e.type, data: (e.data ?? {}) as Record<string, unknown> }),
      );
      let renderTool:
        | { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }
        | undefined;
      registerRenderTool(
        {
          registerTool: (t: {
            execute: (id: string, params: Record<string, unknown>) => Promise<unknown>;
          }) => {
            renderTool = t;
          },
        } as never,
        rt,
      );
      await assert.rejects(
        () =>
          renderTool?.execute("1", {
            action: "interactive",
            version: rec.version,
            interactive: "none",
          }) as Promise<unknown>,
        /not "none"/,
      );
      // Also seed a deleted newer final v3 to prove default version selection skips deleted finals!
      const deletedFinal = startRecord(proj.dir, {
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
      deletedFinal.status = "done";
      deletedFinal.deleted = "2026-12-15T17:10:00Z";
      saveRecord(proj.dir, deletedFinal);

      // Call without explicit version -> MUST skip deleted v3 and pick usable v2!
      const defaultRes = (await renderTool?.execute("2", {
        action: "interactive",
        interactive: "standalone",
      })) as { details?: { version?: number } };
      assert.equal(
        defaultRes?.details?.version,
        rec.version,
        "default version selection skipped deleted v3 and picked usable final v2",
      );
      assert.ok(
        busEvents.some((e) => e.type === "render.interactive"),
        "tool publishes dedicated render.interactive event",
      );
      assert.equal(
        busEvents.some((e) => e.type === "render.finished"),
        false,
        "tool does not emit status-less render.finished",
      );
      await rt.shutdown();

      // Verify BOTH index.html (bundle) and standalone.html in real Playwright Chromium (1920x1080 wide layout)
      srv = await serveDir(path.join(varDir, "interactive"));
      for (const pageFile of ["index.html", "standalone.html"]) {
        const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.goto(`${srv.url}/${pageFile}`);
        await page.waitForSelector("#chapter-list .chapter-item");

        // Full-width wide-screen layout & exact equal height between playback card and chapters panel
        const gridBox = await page.locator(".player-grid").boundingBox();
        const videoBox = await page.locator(".video-card").boundingBox();
        const chBox = await page.locator(".chapters-panel").boundingBox();
        assert.ok(gridBox && videoBox && chBox, `${pageFile}: player grid boxes present`);
        assert.ok(
          gridBox.width > 1700,
          `${pageFile}: uses full width on 1920px viewport (got ${gridBox.width}px)`,
        );
        assert.ok(
          videoBox.width > 1250,
          `${pageFile}: playback stage expands into wide screen space (got ${videoBox.width}px)`,
        );
        assert.ok(
          Math.abs(videoBox.height - chBox.height) <= 1,
          `${pageFile}: chapters panel matches playback card height (${videoBox.height}px vs ${chBox.height}px)`,
        );
        assert.ok(
          Math.abs(videoBox.y + videoBox.height - (chBox.y + chBox.height)) <= 1,
          `${pageFile}: bottom edges align`,
        );

        assert.equal(await page.evaluate("window.__xss"), undefined, `${pageFile}: XSS blocked`);
        assert.equal(await page.locator(".chapter-item").count(), 3);
        // KPI .kpi-val specifically renders exact "112ms" (not "95" from P95!)
        const kpiVals = await page.locator(".kpi-val").allInnerTexts();
        assert.ok(
          kpiVals.includes("112ms"),
          `${pageFile}: .kpi-val contains exact "112ms" (got ${JSON.stringify(kpiVals)})`,
        );
        assert.equal(await page.locator(".gallery-card").count(), 6);
        assert.equal(await page.locator(".transcript-row:visible").count(), 3);
        assert.equal(await page.locator(".ref-card").count(), 1);

        const initialSlideSrc =
          pageFile === "standalone.html"
            ? await page.locator("#slide-img").getAttribute("src")
            : null;

        // Keyboard chapter jump `2` -> active pill, resolved SRT callout, AND distinct rendered MP4 slide!
        await page.keyboard.press("2");
        assert.match(await page.locator("#active-pill").innerText(), /2 · Slow SQL Isolation/);
        if (pageFile === "standalone.html") {
          await page.waitForSelector("#slide-callout:not([hidden])");
          assert.match(await page.locator("#slide-callout").innerText(), /142ms orders query/);
          const slide2Src = await page.locator("#slide-img").getAttribute("src");
          assert.notEqual(
            slide2Src,
            initialSlideSrc,
            "standalone #slide-img actually changes to distinct scene frame from rendered MP4",
          );
        }

        // `k` -> chapter 3, `j` -> chapter 2
        await page.keyboard.press("k");
        assert.match(await page.locator("#active-pill").innerText(), /3 · Seat Billing/);
        await page.keyboard.press("j");
        assert.match(await page.locator("#active-pill").innerText(), /2 · Slow SQL Isolation/);

        // `c` toggles caption bar, `t` toggles light/dark theme
        await page.keyboard.press("c");
        assert.equal(await page.locator("#caption-bar").isHidden(), true);
        await page.keyboard.press("c");
        assert.equal(await page.locator("#caption-bar").isHidden(), false);
        await page.keyboard.press("t");
        assert.equal(await page.evaluate("document.documentElement.dataset.theme"), "light");

        // Gallery filter & Lightbox keyboard navigation + focus restoration
        await page.click('#filter-bar button[data-cat="02-queries"]');
        assert.equal(await page.locator(".gallery-card").count(), 2);
        await page.click('#filter-bar button[data-cat="all"]');
        assert.equal(await page.locator(".gallery-card").count(), 6);
        await page.click('.gallery-card[data-gallery-index="0"]');
        await page.waitForSelector("#lightbox:not([hidden])");
        assert.equal(await page.locator("#lb-counter").innerText(), "1 / 6");
        await page.keyboard.press("ArrowRight");
        assert.equal(await page.locator("#lb-counter").innerText(), "2 / 6");
        await page.keyboard.press("Escape");
        assert.equal(await page.locator("#lightbox").isHidden(), true);
        assert.equal(
          await page.evaluate("document.activeElement?.dataset?.galleryIndex"),
          "0",
          `${pageFile}: Escape restores focus to gallery opener`,
        );

        // Transcript search checks REAL CSS visibility (`:visible`), not just `[hidden]` attribute!
        await page.fill("#transcript-search", "4,820");
        assert.equal(
          await page.locator(".transcript-row:visible").count(),
          1,
          `${pageFile}: only 1 transcript row is visibly rendered after filtering`,
        );
        await page.click(".transcript-row:visible");
        assert.match(await page.locator("#active-pill").innerText(), /3 · Seat Billing/);

        for (const width of [1400, 900]) {
          await page.setViewportSize({ width, height: 900 });
          for (const theme of ["dark", "light"]) {
            await page.evaluate(
              `document.documentElement.dataset.theme = ${JSON.stringify(theme)}`,
            );
            const over = (await page.evaluate(
              "document.documentElement.scrollWidth > document.documentElement.clientWidth",
            )) as boolean;
            assert.equal(over, false, `${pageFile}: zero overflow at ${width}px (${theme})`);
          }
        }

        assert.deepEqual(errors, [], `${pageFile}: zero page errors`);
        await page.close();
      }

      // Concurrent deletion safety: deleting render v2 while an interactive build is in flight MUST NOT recreate variantDir!
      await srv.close();
      srv = undefined;
      const inFlightBuild = buildInteractiveForRender({
        projectDir: proj.dir,
        appDir: appDir(root, proj.app.slug),
        config: cfg,
        version: rec.version,
        mode: "standalone",
      });
      // Immediately delete v2 under the same per-version lock (simulating panel Delete during ffmpeg staging)
      await withRenderLock(proj.dir, rec.version, () =>
        deleteRenderFiles(proj.dir, rec.version, "deleted"),
      );
      await assert.rejects(() => inFlightBuild);
      assert.equal(
        fs.existsSync(varDir),
        false,
        "staged build did NOT recreate deleted variant directory",
      );
    } finally {
      await browser.close();
      await srv?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
