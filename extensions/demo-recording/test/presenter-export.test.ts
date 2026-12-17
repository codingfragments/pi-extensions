/**
 * Item 36 (PR 1) — PresenterDeck IR, Optional LLM Cue Polish, Self-Contained HTML
 * & Markdown+Assets Zip Storybook Export, Sandboxed Capability Download, and Panel Modal E2E.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { renderStorybookHtml } from "../src/presenter/export-html.ts";
import { renderStorybookMarkdown } from "../src/presenter/export-md.ts";
import { buildPresenterDeck } from "../src/presenter/model.ts";
import {
  listPolishedCueVersions,
  polishPresenterDeck,
  readPolishedCues,
} from "../src/presenter/polish.ts";
import {
  exportStorybook,
  listStorybookExports,
  resolvePresenterExportDir,
} from "../src/presenter/store.ts";
import type { ModelAccess } from "../src/recorder/improvise.ts";
import { Runtime } from "../src/runtime.ts";
import { writeStoryboard } from "../src/storyboard/store.ts";
import { readZipIndex } from "../src/util/zip.ts";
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

const VALID_PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function makeTestProject(root: string) {
  const proj = ensureProject(root, {
    project: "sb-export-test",
    appName: "DiaryGen",
    appUrl: "http://127.0.0.1:4270/",
  });
  const discDir = path.join(proj.dir, "discovery", "20261217-100000");
  fs.mkdirSync(discDir, { recursive: true });
  fs.writeFileSync(path.join(discDir, "s001.png"), VALID_PNG_1X1);

  const yaml = [
    "version: 1",
    'title: "DiaryGen <script>alert(1)</script> Live Demo"',
    'summary: "Turn device specs into print-ready e-paper PDFs."',
    "start_url: http://127.0.0.1:4270/",
    "scenes:",
    "  - id: 01-setup",
    '    title: "Configure Device & Grid"',
    "    time: 30s",
    '    why: "Default templates ignore real e-paper DPI."',
    '    contrast: "Manual InDesign grids take hours."',
    '    takeaway: "One click locks 227 PPI margins."',
    '    so_what: "Zero wasted screen estate on reMarkable Pro."',
    "    screen: 20261217-100000/s001",
    "    narration_outline:",
    '      - "Pick the reMarkable Paper Pro preset"',
    '      - "Verify margins update live"',
    "    steps:",
    '      - { do: click, target: { role: button, name: "Device preset" }, mark: preset }',
    '      - { do: type, target: { label: "Owner email" }, text: "alice@example.com", mark: typed }',
    "  - id: 02-export",
    '    title: "Export Ready PDF"',
    "    time: 20s",
    '    why: "Inspect the printable output immediately."',
    "    deep_link: http://127.0.0.1:4270/#export",
    "    steps:",
    '      - { do: goto, url: "http://127.0.0.1:4270/#export" }',
    '      - { do: improvise, kind: type, target: { role: textbox, name: "Subtitle" }, prompt: "Q3 planning theme", max_chars: 40, submit: false, fallback: "Q3 Focus Planner" }',
  ].join("\n");
  writeStoryboard(proj.dir, yaml);

  // Add an optional VO v1 (`vo/script.v1.md`)
  const voDir = path.join(proj.dir, "vo");
  fs.mkdirSync(voDir, { recursive: true });
  fs.writeFileSync(
    path.join(voDir, "script.v1.md"),
    [
      "---",
      "take: take-001",
      "storyboard: 1",
      "---",
      "",
      "## 01-setup",
      "Choosing the reMarkable Paper Pro preset locks exact 227 PPI margins immediately.",
      "",
      "## 02-export",
      "Hit export and your hyperlinked PDF is ready to drop straight onto the tablet.",
    ].join("\n"),
    "utf8",
  );
  return proj;
}

test("Item 36 PR 1 unit: PresenterDeck IR, cue grouping, PII warnings, HTML escaping & Markdown zip", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-unit-"));
  try {
    const proj = makeTestProject(root);
    const deck = buildPresenterDeck(proj.dir, { projectSlug: proj.slug });

    assert.equal(deck.storyboardVersion, 1);
    assert.equal(deck.voVersion, 1);
    assert.equal(deck.scenes.length, 2);
    // Scene 01 has 2 marked steps -> 2 cues; Scene 02 has goto + improvise -> 1 cue = 3 total cues
    assert.equal(deck.scenes[0]?.cues.length, 2);
    assert.equal(deck.scenes[1]?.cues.length, 1);
    assert.equal(deck.totalCues, 3);
    assert.equal(deck.scenes[0]?.screenRelPath, "discovery/20261217-100000/s001.png");
    assert.match(deck.scenes[0]?.voText ?? "", /227 PPI margins/);

    // Privacy scan catches `alice@example.com` and masks it (raw email never in warning.masked)
    assert.equal(deck.piiWarnings.length, 1);
    assert.equal(deck.piiWarnings[0]?.kind, "email");
    assert.equal(deck.piiWarnings[0]?.masked.includes("alice@example.com"), false);

    // Self-contained HTML: strictly escapes `<script>`, embeds inline data:image/png, includes copy pills & collapsible VO
    const html = renderStorybookHtml(deck, proj.dir, { accentColor: "#2563eb" });
    assert.equal(
      html.includes("<script>alert(1)</script>"),
      false,
      "title script tag must be escaped",
    );
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /data:image\/png;base64,/);
    assert.match(html, /data-copy="Q3 Focus Planner"/);
    assert.match(html, /Full voice-over script/);
    assert.match(html, /Privacy check before sharing/);

    // Markdown + assets zip export
    const mdRes = renderStorybookMarkdown(deck, proj.dir);
    assert.equal(mdRes.assets.length, 1);
    assert.match(mdRes.markdown, /!\[Configure Device & Grid\]\(assets\/01-01-setup\.png\)/);
    assert.match(mdRes.markdown, /- \[ \] Type into field "Owner email"/);
    assert.match(mdRes.markdown, /<summary>Full voice-over script/);

    const meta = await exportStorybook(proj.dir, deck, { formats: ["html", "md"] });
    assert.equal(meta.id, "exp-0001");
    assert.ok(meta.files.html && meta.files.html.bytes > 500);
    assert.ok(meta.files.mdZip && meta.files.mdZip.bytes > 200);
    assert.equal(listStorybookExports(proj.dir).length, 1);

    const exportDir = resolvePresenterExportDir(proj.dir, meta.id);
    assert.ok(exportDir);
    const zipEntries = readZipIndex(path.join(exportDir, "storybook-md.zip"));
    assert.deepEqual(zipEntries.map((e) => e.name).sort(), [
      "assets/01-01-setup.png",
      "storybook.md",
    ]);
    // Reject traversal export IDs
    assert.equal(resolvePresenterExportDir(proj.dir, "../vo"), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Item 36 PR 1 unit: optional LLM cue polish persists versioned cue sheet and overlays deck", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-polish-"));
  try {
    const proj = makeTestProject(root);
    const rawDeck = buildPresenterDeck(proj.dir, { projectSlug: proj.slug });

    const fakeAccess: ModelAccess = {
      find: (provider, id) => ({ provider, id, api: "test" }),
      complete: async () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              cues: {
                "01-setup#c1": ["Default grids break DPI", "Pick Paper Pro preset"],
                "01-setup#c2": ["Enter owner email", "Live margins lock at 227 PPI"],
                "02-export#c1": ["One click hyperlinked PDF", "Ready for tablet drop"],
                "unknown#c99": ["Must be ignored"],
              },
            }),
          },
        ],
      }),
    };

    const sheet = await polishPresenterDeck(proj.dir, rawDeck, fakeAccess, ["fake/fast-1"]);
    assert.equal(sheet.version, 1);
    assert.equal(sheet.storyboardVersion, 1);
    assert.equal(sheet.model, "fake/fast-1");
    assert.equal(sheet.cues["unknown#c99"], undefined, "unknown cue ids stripped");
    assert.deepEqual(sheet.cues["01-setup#c1"], [
      "Default grids break DPI",
      "Pick Paper Pro preset",
    ]);

    assert.equal(listPolishedCueVersions(proj.dir, 1).length, 1);
    assert.equal(readPolishedCues(proj.dir, 1)?.version, 1);

    // Building deck automatically picks up latest polished cue sheet for storyboard v1
    const polishedDeck = buildPresenterDeck(proj.dir, { projectSlug: proj.slug });
    assert.equal(polishedDeck.polishedCueVersion, 1);
    assert.deepEqual(polishedDeck.scenes[0]?.cues[0]?.beats, [
      "Default grids break DPI",
      "Pick Paper Pro preset",
    ]);
    // Passing polishedCueVersion: 0 forces raw deterministic beats
    const forcedRaw = buildPresenterDeck(proj.dir, {
      projectSlug: proj.slug,
      polishedCueVersion: 0,
    });
    assert.equal(forcedRaw.polishedCueVersion, undefined);
    assert.match(forcedRaw.scenes[0]?.cues[0]?.beats[0] ?? "", /Why:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Item 36 PR 1 API & Chromium E2E: Storybook modal, sandboxed HTML preview CSP & download", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-api-"));
  const cfg = defaultConfig(root);
  cfg.root = root;
  cfg.panelPort = 0;
  const proj = makeTestProject(root);
  const rt = new Runtime(() => cfg);
  rt.setActiveProject(proj.slug);
  rt.bindModels({
    find: (provider: string, id: string) => ({ provider, id, api: "test" }),
    complete: async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            cues: { "01-setup#c1": ["Crisp polished bullet"] },
          }),
        },
      ],
    }),
  });

  let browser: import("playwright").Browser | undefined;
  try {
    const panel = await rt.ensurePanel();
    const base = `http://127.0.0.1:${panel.port}`;
    const auth = { authorization: `Bearer ${panel.token}`, "content-type": "application/json" };

    // 1. Export via POST /api/presenter-export
    const expResp = await fetch(`${base}/api/presenter-export`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ formats: ["html", "md"] }),
    });
    assert.equal(expResp.status, 200);
    const expJson = (await expResp.json()) as {
      export: {
        id: string;
        urls: { htmlPreview: string; htmlDownload: string; mdZipDownload: string };
      };
    };
    assert.equal(expJson.export.id, "exp-0001");

    // 2. Sandboxed HTML preview enforces opaque sandbox CSP & rejects wrong capability token
    const previewResp = await fetch(`${base}${expJson.export.urls.htmlPreview}`);
    assert.equal(previewResp.status, 200);
    assert.match(
      previewResp.headers.get("content-security-policy") ?? "",
      /^sandbox allow-scripts/,
    );
    assert.equal(previewResp.headers.get("x-content-type-options"), "nosniff");
    const htmlBody = await previewResp.text();
    assert.match(htmlBody, /Manual Presenter Storybook/);

    const badCap = await fetch(
      `${base}/presenter-export/deadbeef000000000000000000000000/${proj.slug}/exp-0001/storybook.html`,
    );
    assert.equal(badCap.status, 401);

    const zipResp = await fetch(`${base}${expJson.export.urls.mdZipDownload}`);
    assert.equal(zipResp.status, 200);
    assert.match(zipResp.headers.get("content-disposition") ?? "", /attachment; filename=/);

    // 3. Chromium E2E: open Storyboard tab -> Storybook... modal -> see PII warning & exports -> open HTML preview
    if (browserType) {
      browser = await browserType.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));

      await page.goto(`${panel.url}#/storyboard`);
      await page.waitForSelector('button[data-act="open-storybook"]');
      await page.click('button[data-act="open-storybook"]');
      await page.waitForSelector("[data-storybook-modal]");
      await page.waitForSelector("[data-pii-warnings]");
      await page.waitForSelector('[data-storybook-exports] a[data-act="preview-html"]');

      // Click Polish cue cards (LLM) -> confirm -> verify Polished v1 appears
      await page.click('button[data-act="polish-cues"]');
      const confirmBtn = page.locator('button[data-confirm="true"]');
      await confirmBtn.waitFor({ state: "visible" });
      await confirmBtn.click();
      await page.waitForFunction('document.querySelector("[data-cue-select]")?.value === "1"');

      // Open the exported HTML directly in a second page & verify zero script injection + Copy button works
      const previewHref = await page
        .locator('[data-storybook-exports] a[data-act="preview-html"]')
        .first()
        .getAttribute("href");
      assert.ok(previewHref);
      const htmlPage = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      await htmlPage.goto(`${base}${previewHref}`);
      await htmlPage.waitForSelector(".copy-btn");
      await htmlPage.click(".copy-btn");
      assert.equal(await htmlPage.locator("section.scene").count(), 2);
      await htmlPage.close();

      assert.deepEqual(errors, [], "zero page errors in Panel + Storybook modal");
      await page.close();
    }
  } finally {
    await browser?.close().catch(() => {});
    await rt.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
