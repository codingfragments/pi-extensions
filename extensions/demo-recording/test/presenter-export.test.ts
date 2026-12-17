/**
 * Item 36 (PR 1) — Comprehensive tests for PresenterDeck IR, production screenshot & take-keyframe
 * resolution, atomic concurrent export & cue versioning, canonical containment, optional LLM cue
 * polish edge cases, HTML print/clipboard behavior, strict lineage & validation, and Chromium E2E.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
  writePolishedCues,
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
import { appDir, ensureProject } from "../src/workdir/layout.ts";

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
// Minimal valid JPEG SOI..EOI bytes for production `.jpg` discovery & keyframe fixtures
const VALID_JPG_STUB = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

const LONG_MULTILINE_INPUT =
  "Line 1: configure 227 PPI grid with 12mm binding margin for reMarkable Paper Pro\nLine 2: verify hyperlinked weekly tabs across all 52 weeks without clipping.";

function makeProductionProject(root: string) {
  const proj = ensureProject(root, {
    project: "sb-export-test",
    appName: "DiaryGen",
    appUrl: "http://127.0.0.1:4270/",
  });
  const aDir = appDir(root, proj.app.slug);

  // Production discovery screenshot path: `<appDir>/discovery/<session>/screens/<id>.jpg`
  const screensDir = path.join(aDir, "discovery", "20261217-100000", "screens");
  fs.mkdirSync(screensDir, { recursive: true });
  fs.writeFileSync(path.join(screensDir, "s001.jpg"), VALID_JPG_STUB);

  // Production analyzed take keyframe fallback for scene 02-export on storyboard v1
  const takeDir = path.join(proj.dir, "takes", "take-001");
  const kfDir = path.join(takeDir, "analysis", "keyframes", "02-export");
  fs.mkdirSync(kfDir, { recursive: true });
  fs.writeFileSync(
    path.join(takeDir, "take.json"),
    JSON.stringify({ id: "take-001", status: "ok", storyboardVersion: 1, durationMs: 25_000 }),
  );
  fs.writeFileSync(path.join(kfDir, "01-mark.png"), VALID_PNG_1X1);

  // Unrelated take for storyboard v2 (must NOT be used as fallback for v1!)
  const take2Dir = path.join(proj.dir, "takes", "take-002");
  const kf2Dir = path.join(take2Dir, "analysis", "keyframes", "03-no-shot");
  fs.mkdirSync(kf2Dir, { recursive: true });
  fs.writeFileSync(
    path.join(take2Dir, "take.json"),
    JSON.stringify({ id: "take-002", status: "ok", storyboardVersion: 2, durationMs: 10_000 }),
  );
  fs.writeFileSync(path.join(kf2Dir, "01-wrong.png"), VALID_PNG_1X1);

  const yamlV1 = [
    "version: 1",
    'title: "DiaryGen <script>alert(1)</script> Live Demo"',
    'summary: "Turn device specs into print-ready e-paper PDFs."',
    "start_url: http://127.0.0.1:4270/",
    "scenes:",
    "  - id: 01-setup",
    '    title: "Configure Device & Grid"',
    "    time: 1000.5ms",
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
    '      - { do: type, target: { label: "Owner email" }, text: "alice@example.com", clear: true, mark: email }',
    `      - { do: type, target: { label: "Notes" }, text: ${JSON.stringify(LONG_MULTILINE_INPUT)}, mark: notes }`,
    "  - id: 02-export",
    '    title: "Export Ready PDF"',
    "    time: 20s",
    '    why: "Inspect the printable output immediately."',
    "    steps:",
    '      - { do: click, target: { role: button, name: "Preview" } }',
    '      - { do: goto, url: "http://127.0.0.1:4270/#export" }',
    '      - { do: improvise, kind: type, target: { role: textbox, name: "Subtitle" }, prompt: "Q3 planning theme", max_chars: 40, submit: true, fallback: "Q3 Focus Planner" }',
    "  - id: 03-no-shot",
    '    title: "Wrap-up"',
    "    time: 5s",
    "    steps:",
    "      - { do: pause, ms: 500 }",
  ].join("\n");
  writeStoryboard(proj.dir, yamlV1);

  // Storyboard v2 (no sensitive inputs)
  writeStoryboard(
    proj.dir,
    [
      "version: 2",
      'title: "Clean Storyboard v2"',
      "start_url: http://127.0.0.1:4270/",
      "scenes:",
      "  - id: 01-setup",
      '    title: "Clean Setup"',
      "    time: 10s",
      "    steps:",
      '      - { do: click, target: { role: button, name: "Start" }, mark: start }',
    ].join("\n"),
  );

  // VO v1 linked to take-001 (storyboard v1)
  const voRoot = path.join(proj.dir, "vo");
  fs.mkdirSync(voRoot, { recursive: true });
  fs.writeFileSync(
    path.join(voRoot, "script.v1.md"),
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
  // Malformed VO v2
  fs.writeFileSync(path.join(voRoot, "script.v2.md"), "not valid vo frontmatter", "utf8");

  return { proj, aDir };
}

test("Item 36 PR 1 unit: production screenshot/keyframe resolution, action semantics, exact cue time sum & strict lineage", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-unit-"));
  try {
    const { proj, aDir } = makeProductionProject(root);
    const deck = buildPresenterDeck(proj.dir, {
      appDir: aDir,
      storyboardVersion: 1,
      projectSlug: proj.slug,
    });

    assert.equal(deck.storyboardVersion, 1);
    assert.equal(deck.voVersion, 1, "auto-selects lineage-compatible VO v1 for storyboard v1");
    assert.equal(deck.scenes.length, 3);

    // P0-1: Production discovery screen (`<appDir>/discovery/.../screens/s001.jpg`) AND analyzed take keyframe fallback!
    assert.deepEqual(deck.scenes[0]?.screenAsset, {
      root: "app",
      relPath: "discovery/20261217-100000/screens/s001.jpg",
    });
    assert.deepEqual(deck.scenes[1]?.screenAsset, {
      root: "project",
      relPath: "takes/take-001/analysis/keyframes/02-export/01-mark.png",
    });
    // Scene 03 has a keyframe ONLY under take-002 (storyboard v2) -> MUST NOT bleed into v1!
    assert.equal(deck.scenes[2]?.screenAsset, undefined);

    // P1-8: Clear & Submit semantics preserved, non-initial `goto` NOT treated as scene.startUrl, cue times sum EXACTLY to 3000 ms!
    const scene0 = deck.scenes[0];
    assert.ok(scene0);
    assert.equal(scene0.cues.length, 3);
    assert.equal(
      scene0.cues.reduce((sum, c) => sum + c.estimatedMs, 0),
      scene0.estimatedMs,
      "cue durations sum exactly to normalized scene.estimatedMs even for fractional 1000.5ms",
    );
    assert.match(scene0.cues[1]?.actions[0]?.label ?? "", /^Clear and type into /);
    assert.equal(scene0.cues[1]?.actions[0]?.clear, true);

    const scene1 = deck.scenes[1];
    assert.ok(scene1);
    assert.equal(
      scene1.startUrl,
      undefined,
      "mid-scene goto after an initial click is NOT the scene starting URL",
    );
    assert.equal(scene1.cues[1]?.expectedUrl, "http://127.0.0.1:4270/#export");
    assert.match(scene1.cues[1]?.actions[1]?.label ?? "", /\(then press Enter\)$/);
    assert.equal(scene1.cues[1]?.actions[1]?.submit, true);

    // P1-7: Storyboard v2 does NOT inherit VO v1 from storyboard v1!
    const deckV2 = buildPresenterDeck(proj.dir, {
      appDir: aDir,
      storyboardVersion: 2,
      projectSlug: proj.slug,
    });
    assert.equal(deckV2.voVersion, undefined);
    // Explicit voVersion: 0 omits VO even on storyboard v1
    const noVo = buildPresenterDeck(proj.dir, {
      appDir: aDir,
      storyboardVersion: 1,
      voVersion: 0,
    });
    assert.equal(noVo.voVersion, undefined);
    assert.equal(noVo.scenes[0]?.voText, undefined);
    // Invalid explicit VO or malformed VO or mismatched cue sheet THROWS!
    assert.throws(
      () => buildPresenterDeck(proj.dir, { storyboardVersion: 1, voVersion: 99 }),
      /does not exist/,
    );
    assert.throws(
      () => buildPresenterDeck(proj.dir, { storyboardVersion: 1, voVersion: 2 }),
      /malformed/,
    );
    assert.throws(
      () => buildPresenterDeck(proj.dir, { storyboardVersion: 1, polishedCueVersion: 77 }),
      /does not exist/,
    );

    // P1-6: HTML embeds BOTH app JPEG & take PNG, escapes `<script>`, renders FULL multiline input visibly!
    const html = renderStorybookHtml(deck, proj.dir, { appDir: aDir, accentColor: "#2563eb" });
    assert.equal(html.includes("<script>alert(1)</script>"), false);
    assert.match(html, /data:image\/jpeg;base64,/);
    assert.match(html, /data:image\/png;base64,/);
    assert.ok(html.includes(LONG_MULTILINE_INPUT), "full untruncated multiline value visible");

    // Markdown + zip includes both app discovery JPEG and take keyframe PNG!
    const mdRes = renderStorybookMarkdown(deck, proj.dir, { appDir: aDir });
    assert.equal(mdRes.assets.length, 2);
    const meta = await exportStorybook(proj.dir, deck, { appDir: aDir, formats: ["html", "md"] });
    const exportDir = resolvePresenterExportDir(proj.dir, meta.id);
    assert.ok(exportDir);
    const zipNames = readZipIndex(path.join(exportDir, "storybook-md.zip"))
      .map((e) => e.name)
      .sort();
    assert.deepEqual(zipNames, [
      "assets/01-01-setup.jpg",
      "assets/02-02-export.png",
      "storybook.md",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Item 36 PR 1 concurrency, numeric sort & canonical symlink containment", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-conc-"));
  try {
    const { proj, aDir } = makeProductionProject(root);
    const deck1 = buildPresenterDeck(proj.dir, { appDir: aDir, storyboardVersion: 1 });
    const deck2 = buildPresenterDeck(proj.dir, { appDir: aDir, storyboardVersion: 2 });

    // P0-2: Concurrent exports with different decks allocate distinct IDs without corrupting each other!
    const [e1, e2] = await Promise.all([
      exportStorybook(proj.dir, deck1, { appDir: aDir, formats: ["html", "md"] }),
      exportStorybook(proj.dir, deck2, { appDir: aDir, formats: ["html", "md"] }),
    ]);
    assert.notEqual(e1.id, e2.id);
    const dir1 = resolvePresenterExportDir(proj.dir, e1.id);
    const dir2 = resolvePresenterExportDir(proj.dir, e2.id);
    assert.ok(dir1 && dir2);
    assert.match(fs.readFileSync(path.join(dir1, "storybook.html"), "utf8"), /Configure Device/);
    assert.match(fs.readFileSync(path.join(dir2, "storybook.html"), "utf8"), /Clean Storyboard v2/);

    // P2-12: Numeric suffix ordering puts `exp-10000` ahead of `exp-9999`!
    for (const id of ["exp-9999", "exp-10000"]) {
      const d = path.join(proj.dir, "presenter", "exports", id);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(
        path.join(d, "meta.json"),
        JSON.stringify({
          schema: 1,
          id,
          createdAt: new Date().toISOString(),
          storyboardVersion: 1,
          formats: ["html"],
          files: {},
          piiWarnings: [],
        }),
      );
    }
    const listed = listStorybookExports(proj.dir);
    assert.equal(listed[0]?.id, "exp-10000");
    assert.equal(listed[1]?.id, "exp-9999");

    // P0-2: Genuine parallel cross-process cue writers against a brand-new project (no `presenter/` dir yet!)
    const freshProj = ensureProject(root, {
      project: "fresh-conc-cues",
      appName: "Fresh",
      appUrl: "http://127.0.0.1:4270/",
    });
    const helperCode = `
      import { writePolishedCues } from "./extensions/demo-recording/src/presenter/polish.ts";
      const s = writePolishedCues(process.argv[1], {
        storyboardVersion: 1,
        model: process.argv[2],
        cues: { "01-setup#c1": [process.argv[2]] },
      });
      console.log(s.version);
    `;
    const runChild = (label: string) =>
      new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
        const ch = spawn(process.execPath, ["-e", helperCode, freshProj.dir, label]);
        let out = "";
        let err = "";
        ch.stdout.on("data", (d) => {
          out += String(d);
        });
        ch.stderr.on("data", (d) => {
          err += String(d);
        });
        ch.on("close", (code) => resolve({ code, out, err }));
      });
    const [rA, rB] = await Promise.all([runChild("proc-A"), runChild("proc-B")]);
    assert.equal(rA.code, 0, rA.err);
    assert.equal(rB.code, 0, rB.err);
    const sheets = listPolishedCueVersions(freshProj.dir, 1);
    assert.equal(sheets.length, 2);
    assert.deepEqual(
      sheets.map((s) => s.version),
      [1, 2],
    );
    assert.deepEqual(
      sheets.map((s) => s.model).sort(),
      ["proc-A", "proc-B"],
      "both concurrent payloads preserved with distinct versions",
    );
    assert.equal(readPolishedCues(freshProj.dir, 1)?.version, 1);
    assert.equal(readPolishedCues(freshProj.dir, 2)?.version, 2);

    // P1-3: Symlinked presenter/exports/cues roots rejected BEFORE write!
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside, { recursive: true });
    const badProj = ensureProject(root, {
      project: "symlink-bad",
      appName: "Bad",
      appUrl: "http://127.0.0.1:4270/",
    });
    fs.symlinkSync(outside, path.join(badProj.dir, "presenter"));
    assert.throws(
      () =>
        writePolishedCues(badProj.dir, {
          storyboardVersion: 1,
          model: "m",
          cues: { "a#c1": ["x"] },
        }),
      /non-symlinked directory/,
    );
    await assert.rejects(
      () => exportStorybook(badProj.dir, deck2, { formats: ["html"] }),
      /non-symlinked directory/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Item 36 PR 1 polish: fallback, lookup throw, abort, and no second model call on write failure", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-pol-edge-"));
  try {
    const { proj, aDir } = makeProductionProject(root);
    const deck = buildPresenterDeck(proj.dir, { appDir: aDir, storyboardVersion: 1 });

    // 1. First model throws in find(), second returns malformed JSON, third succeeds!
    const seen: string[] = [];
    const fallbackAccess: ModelAccess = {
      find: (provider, id) => {
        seen.push(`find:${provider}/${id}`);
        if (id === "throws") throw new Error("registry lookup boom");
        if (id === "missing") return undefined;
        return { provider, id, api: "test" };
      },
      complete: async (m) => {
        seen.push(`complete:${m.id}`);
        if (m.id === "bad-json") {
          return { content: [{ type: "text", text: "not json at all" }] };
        }
        return {
          content: [
            { type: "text", text: JSON.stringify({ cues: { "01-setup#c1": ["OK beat"] } }) },
          ],
        };
      },
    };
    const sheet = await polishPresenterDeck(proj.dir, deck, fallbackAccess, [
      "p/throws",
      "p/missing",
      "p/bad-json",
      "p/good",
    ]);
    assert.equal(sheet.model, "p/good");
    assert.deepEqual(sheet.cues["01-setup#c1"], ["OK beat"]);

    // 2. Abort right during completion MUST NOT persist a cue sheet!
    const ctrl = new AbortController();
    const abortAccess: ModelAccess = {
      find: (provider, id) => ({ provider, id, api: "test" }),
      complete: async () => {
        ctrl.abort();
        return {
          content: [{ type: "text", text: JSON.stringify({ cues: { "01-setup#c1": ["late"] } }) }],
        };
      },
    };
    await assert.rejects(
      () => polishPresenterDeck(proj.dir, deck, abortAccess, ["p/a", "p/b"], ctrl.signal),
      /cancelled/,
    );
    assert.equal(
      listPolishedCueVersions(proj.dir, 1).length,
      1,
      "aborted polish persisted nothing",
    );

    // 3. `stopReason: "aborted"` rejected cleanly
    const abortedRespAccess: ModelAccess = {
      find: (provider, id) => ({ provider, id, api: "test" }),
      complete: async () => ({ content: [], stopReason: "aborted" }),
    };
    await assert.rejects(
      () => polishPresenterDeck(proj.dir, deck, abortedRespAccess, ["p/a"]),
      /cancelled/,
    );

    // 4. Persistence failure after model success MUST NOT invoke a second model call!
    let calls = 0;
    const roDir = path.join(proj.dir, "presenter", "cues");
    fs.chmodSync(roDir, 0o555);
    try {
      const twoModelAccess: ModelAccess = {
        find: (provider, id) => ({ provider, id, api: "test" }),
        complete: async () => {
          calls++;
          return {
            content: [
              { type: "text", text: JSON.stringify({ cues: { "01-setup#c1": ["once"] } }) },
            ],
          };
        },
      };
      await assert.rejects(() =>
        polishPresenterDeck(proj.dir, deck, twoModelAccess, ["p/first", "p/second"]),
      );
      assert.equal(calls, 1, "write failure never retries a second paid model call");
    } finally {
      fs.chmodSync(roDir, 0o755);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Item 36 PR 1 API, Estimate & Chromium E2E: validation, print visibility, clipboard fallback & confirmCost", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-pres-api-"));
  const cfg = defaultConfig(root);
  cfg.root = root;
  cfg.panelPort = 0;
  const { proj } = makeProductionProject(root);
  const rt = new Runtime(() => ({
    ...cfg,
    improvise: { ...cfg.improvise, models: ["bad/throws", "good/fast"] },
  }));
  rt.setActiveProject(proj.slug);
  rt.bindModels({
    find: (provider: string, id: string) => {
      if (provider === "bad") throw new Error("lookup failed");
      return { provider, id, api: "test" };
    },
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

    // P1-9: Estimate for `presenter-polish` returns blocking designer metadata & model chain facts
    const estRes = await fetch(`${base}/api/estimate`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ action: "presenter-polish", storyboardVersion: 1 }),
    });
    assert.equal(estRes.status, 200);
    const est = (await estRes.json()) as {
      blocking: boolean;
      title: string;
      facts: [string, string][];
    };
    assert.equal(est.blocking, true);
    assert.match(est.title, /Polish presenter cue cards/);
    assert.ok(est.facts.some(([k]) => k === "Model chain"));

    // P2-10: Strict validation rejects empty formats, non-integer versions, and wrong project slug
    assert.equal(
      (
        await fetch(`${base}/api/presenter-export`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ formats: [] }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}/api/presenter-export`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ project: "other-proj", formats: ["html"] }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}/api/presenter-deck?version=1.5`, {
          headers: { authorization: `Bearer ${panel.token}` },
        })
      ).status,
      400,
    );
    // Explicit empty string parameters are rejected (not silently treated as omitted!)
    assert.equal(
      (
        await fetch(`${base}/api/presenter-deck?version=`, {
          headers: { authorization: `Bearer ${panel.token}` },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}/api/presenter-export`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ storyboardVersion: "", formats: ["html"] }),
        })
      ).status,
      400,
    );

    // Valid export for storyboard v1
    const expResp = await fetch(`${base}/api/presenter-export`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ project: proj.slug, storyboardVersion: 1, formats: ["html", "md"] }),
    });
    assert.equal(expResp.status, 200);
    const expJson = (await expResp.json()) as {
      export: {
        id: string;
        urls: { htmlPreview: string; mdZipDownload: string };
      };
    };

    if (browserType) {
      browser = await browserType.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));

      // Open Storyboard v1 -> Storybook... modal -> verify explicit None VO option & shared confirmCost dialog
      await page.goto(`${panel.url}#/storyboard/v1`);
      await page.waitForSelector('button[data-act="open-storybook"]');
      await page.click('button[data-act="open-storybook"]');
      await page.waitForSelector("[data-storybook-modal]");
      await page.waitForSelector('[data-vo-select] option[value="0"]', { state: "attached" });
      await page.waitForSelector("[data-pii-warnings]");

      // Polish cues uses shared confirmCost dialog showing "Model chain" fact!
      await page.click('button[data-act="polish-cues"]');
      await page.waitForSelector('[role="dialog"] button[data-confirm="true"]');
      const dlgText = await page.locator('[role="dialog"]').last().innerText();
      assert.match(dlgText, /Model chain/);
      await page.click('[role="dialog"] button[data-confirm="true"]');
      await page.waitForFunction('document.querySelector("[data-cue-select]")?.value === "1"');

      // Open exported HTML: test print-media visibility of full long multiline input AND clipboard rejection fallback!
      const htmlPage = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      await htmlPage.goto(`${base}${expJson.export.urls.htmlPreview}`);
      await htmlPage.waitForSelector("[data-input-value]");

      // P1-6: Under `@media print`, `.copy-btn` is hidden while `[data-input-value]` stays visible with full multiline text!
      await htmlPage.emulateMedia({ media: "print" });
      const printCheck = (await htmlPage.evaluate(`(() => {
        const vals = Array.from(document.querySelectorAll("[data-input-value]"));
        const longEl = vals.find((el) => el.textContent.includes("Line 2: verify hyperlinked"));
        const btn = document.querySelector(".copy-btn");
        return {
          hasLong: Boolean(longEl),
          longDisplay: longEl ? getComputedStyle(longEl).display : "",
          btnDisplay: btn ? getComputedStyle(btn).display : "",
        };
      })()`)) as { hasLong: boolean; longDisplay: string; btnDisplay: string };
      assert.equal(printCheck.hasLong, true);
      assert.notEqual(printCheck.longDisplay, "none");
      assert.equal(printCheck.btnDisplay, "none");
      await htmlPage.emulateMedia({ media: "screen" });

      // P2-11: Clipboard rejection falls through to execCommand fallback; execCommand=true marks `.copied`, execCommand=false marks `.copy-failed`!
      const clipResult = (await htmlPage.evaluate(`(async () => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: () => Promise.reject(new Error("blocked in sandbox")) },
        });
        let execMode = true;
        document.execCommand = () => execMode;
        const btn = document.querySelector(".copy-btn");
        btn.click();
        await new Promise((r) => setTimeout(r, 40));
        const okClass = btn.classList.contains("copied");
        execMode = false;
        btn.click();
        await new Promise((r) => setTimeout(r, 40));
        const failClass = btn.classList.contains("copy-failed");
        const failText = btn.textContent;
        return { okClass, failClass, failText };
      })()`)) as { okClass: boolean; failClass: boolean; failText: string };
      assert.equal(clipResult.okClass, true, "fallback execCommand=true marks copied");
      assert.equal(clipResult.failClass, true, "fallback execCommand=false marks copy-failed");
      assert.equal(clipResult.failText, "Select & copy");

      await htmlPage.close();
      assert.deepEqual(errors, [], "zero page errors");
      await page.close();
    }
  } finally {
    await browser?.close().catch(() => {});
    await rt.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
