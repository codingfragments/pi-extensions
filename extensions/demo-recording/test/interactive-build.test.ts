/**
 * Item 34 (Interactive walkthrough builder + real Playwright Chromium verification):
 * - Generates BOTH `bundle` (index.html + sibling MP4 + verified interactive.zip) AND `standalone`
 *   (single-file HTML with embedded MP3 audio + keyframes + callouts, zero MP4)
 * - Opens BOTH generated HTML files in real Chromium to verify:
 *   - XSS payload in title is safely escaped (0 script execution, 0 pageerrors)
 *   - Chapter jumps (click + keys `2`, `j`, `k`), synced captions + `c` toggle, theme `t` toggle
 *   - Gallery category filter pills + Lightbox (`ArrowRight`, `Escape` focus restoration)
 *   - Clickable transcript search & seek
 *   - Standalone slide switching & callout pill visibility
 *   - Zero horizontal overflow at 1400 px & 900 px in dark & light themes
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
import { readRender, saveRecord, startRecord } from "../src/render/store.ts";
import { writeStoryboard } from "../src/storyboard/store.ts";
import { readZipIndex } from "../src/util/zip.ts";
import { recordFinding } from "../src/workdir/findings.ts";
import { appDir, ensureProject } from "../src/workdir/layout.ts";

// Minimal valid 1x1 JPEG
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

/** Serve a directory over localhost for realistic video & HTML loading in Playwright. */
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
  "Item 34 buildInteractiveForRender: builds MP4 bundle (+ zip) and standalone HTML, both verified interactively in Chromium",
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

      // Seed take keyframes + take.json
      const takeDir = path.join(proj.dir, "takes", "take-001");
      for (const sc of ["01-overview", "02-queries", "03-billing"]) {
        const kfDir = path.join(takeDir, "keyframes", sc);
        fs.mkdirSync(kfDir, { recursive: true });
        fs.writeFileSync(path.join(kfDir, "000500-start.jpg"), TINY_JPEG);
        fs.writeFileSync(path.join(kfDir, "001500-mark.jpg"), TINY_JPEG);
      }
      fs.writeFileSync(
        path.join(takeDir, "take.json"),
        JSON.stringify({ take: "take-001", storyboardVersion: 1, status: "ok" }),
      );

      // Seed annotations v1 with one enabled callout on scene 02-queries
      writeAnnotations(proj.dir, {
        basedOn: { vo: 1 },
        take: "take-001",
        by: "agent",
        items: [
          {
            id: "a-1",
            type: "callout",
            scene: "02-queries",
            anchor: { sceneStart: true, offsetMs: 0 },
            durMs: 2500,
            text: "142ms orders query",
            enabled: true,
            weight: { value: 5, noise: 1 },
            reason: "key proof",
            origin: "suggested",
          },
        ],
      });

      // Seed optional interactive.json reference card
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

      // Seed completed final render v1 with a real 6-second MP4 (video + sine audio), poster & VTT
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
      const varRel = path.join("render", "v1", "neutral");
      const varDir = path.join(proj.dir, varRel);
      fs.mkdirSync(varDir, { recursive: true });
      const mp4Name = "acme-walk_final-v1_neutral.mp4";
      const mp4Path = path.join(varDir, mp4Name);
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=c=0x1b2025:s=320x180:d=6:r=15",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=6",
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
      rec.status = "done";
      rec.finishedAt = "2026-12-15T17:05:00Z";
      rec.variants.push({
        key: "neutral",
        brand: "neutral",
        dir: varRel,
        files: { full: mp4Name, scenes: [], vtt: "transcript.vtt", poster: "poster.jpg" },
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

      // Build BOTH bundle and standalone outputs without re-encoding MP4
      const built = await buildInteractiveForRender({
        projectDir: proj.dir,
        appDir: appDir(root, proj.app.slug),
        config: cfg,
        version: 1,
        mode: "both",
      });
      assert.equal(built.length, 1);
      const b0 = built[0];
      assert.ok(b0);
      assert.ok(b0.absolutePaths.interactive && fs.existsSync(b0.absolutePaths.interactive));
      assert.ok(b0.absolutePaths.interactiveZip && fs.existsSync(b0.absolutePaths.interactiveZip));
      assert.ok(
        b0.absolutePaths.interactiveStandalone &&
          fs.existsSync(b0.absolutePaths.interactiveStandalone),
      );

      // Verify interactive.zip contains both index.html and MP4
      const zipEntries = readZipIndex(b0.absolutePaths.interactiveZip)
        .map((e) => e.name)
        .sort();
      assert.deepEqual(zipEntries, [mp4Name, "index.html"]);

      // Verify render/v1.json updated with all three interactive file refs
      const updatedRec = readRender(proj.dir, 1);
      assert.equal(updatedRec?.variants[0]?.files.interactive, "interactive/index.html");
      assert.equal(
        updatedRec?.variants[0]?.files.interactiveStandalone,
        "interactive/standalone.html",
      );
      assert.equal(updatedRec?.variants[0]?.files.interactiveZip, "interactive.zip");

      // Standalone HTML has embedded audio data URI and NO <video> element
      const standaloneSrc = fs.readFileSync(b0.absolutePaths.interactiveStandalone, "utf8");
      assert.match(standaloneSrc, /data:audio\/mpeg;base64,/);
      assert.doesNotMatch(standaloneSrc, /<video\b/);

      // Serve interactive folder and verify BOTH index.html (bundle) and standalone.html in real Chromium
      srv = await serveDir(path.join(varDir, "interactive"));
      for (const pageFile of ["index.html", "standalone.html"]) {
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.goto(`${srv.url}/${pageFile}`);
        await page.waitForSelector("#chapter-list .chapter-item");

        // XSS neutralized
        assert.equal(await page.evaluate("window.__xss"), undefined, `${pageFile}: XSS blocked`);

        // 3 chapters, KPI cards, gallery cards, transcript rows, and reference card rendered
        assert.equal(await page.locator(".chapter-item").count(), 3);
        assert.ok((await page.locator(".kpi-card").count()) >= 2);
        assert.equal(await page.locator(".gallery-card").count(), 3);
        assert.equal(await page.locator(".transcript-row").count(), 3);
        assert.equal(await page.locator(".ref-card").count(), 1);

        // Keyboard chapter jump `2` updates active pill & synced caption (+ callout on standalone!)
        await page.keyboard.press("2");
        assert.match(await page.locator("#active-pill").innerText(), /2 · Slow SQL Isolation/);
        if (pageFile === "standalone.html") {
          await page.waitForSelector("#slide-callout:not([hidden])");
          assert.match(await page.locator("#slide-callout").innerText(), /142ms orders query/);
        }

        // `k` goes to chapter 3, `j` returns to chapter 2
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
        assert.equal(await page.locator(".gallery-card").count(), 1);
        await page.click('#filter-bar button[data-cat="all"]');
        assert.equal(await page.locator(".gallery-card").count(), 3);
        await page.click('.gallery-card[data-gallery-index="0"]');
        await page.waitForSelector("#lightbox:not([hidden])");
        assert.equal(await page.locator("#lb-counter").innerText(), "1 / 3");
        await page.keyboard.press("ArrowRight");
        assert.equal(await page.locator("#lb-counter").innerText(), "2 / 3");
        await page.keyboard.press("Escape");
        assert.equal(await page.locator("#lightbox").isHidden(), true);
        assert.equal(
          await page.evaluate("document.activeElement?.dataset?.galleryIndex"),
          "0",
          `${pageFile}: Escape restores focus to gallery opener`,
        );

        // Transcript search & clickable cue seek
        await page.fill("#transcript-search", "4,820");
        assert.equal(await page.locator(".transcript-row:not([hidden])").count(), 1);
        await page.click(".transcript-row:not([hidden])");
        assert.match(await page.locator("#active-pill").innerText(), /3 · Seat Billing/);

        // Zero horizontal overflow at 1400 px & 900 px in dark and light themes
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
    } finally {
      await browser.close();
      await srv?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
