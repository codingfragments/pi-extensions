import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { writeAnnotations } from "../src/annotations/file.ts";
import { CONFIG_DOCS, planChange } from "../src/config-edit.ts";
import { defaultConfig, resolveConfig } from "../src/config.ts";
import {
  escHtml,
  renderInteractiveHtml,
  safeJsonForScript,
} from "../src/render/interactive-html.ts";
import {
  OVERRIDE_FILE,
  buildInteractiveModel,
  extractKpisFromFindings,
  parseSrtCallouts,
  parseVttCues,
  readInteractiveOverride,
  resolveChapterSpans,
  safeHttpUrl,
} from "../src/render/interactive-model.ts";
import { startRecord } from "../src/render/store.ts";
import { writeStoryboard } from "../src/storyboard/store.ts";
import type { Finding } from "../src/workdir/findings.ts";
import { appDir, ensureProject } from "../src/workdir/layout.ts";

const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

test("Item 34 config: render.interactive validation, default, and config-edit", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-int-cfg-"));
  try {
    assert.equal(defaultConfig(home).render.interactive, "none");
    assert.ok(CONFIG_DOCS["render.interactive"]);

    const cfgFile = path.join(home, "config.json");
    for (const mode of ["none", "bundle", "standalone", "both"]) {
      fs.writeFileSync(cfgFile, JSON.stringify({ render: { interactive: mode } }));
      assert.equal(
        resolveConfig({ env: { DEMO_REC_CONFIG: cfgFile }, home }).render.interactive,
        mode,
      );
    }

    for (const bad of ["html", true, 2]) {
      fs.writeFileSync(cfgFile, JSON.stringify({ render: { interactive: bad } }));
      assert.throws(
        () => resolveConfig({ env: { DEMO_REC_CONFIG: cfgFile }, home }),
        /render\.interactive/,
      );
    }

    fs.writeFileSync(cfgFile, "{}\n");
    const p = planChange({ global: cfgFile }, "global", "render.interactive", "both", {
      env: { DEMO_REC_CONFIG: cfgFile },
      home,
    });
    assert.equal(p.after, "both");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Item 34 VTT & SRT parsers handle timestamps, comma ms, multi-line cues, and tags", () => {
  const vtt = `WEBVTT

NOTE intro comment

1
00:01.250 --> 00:04.500
<b>Welcome</b> to the walkthrough.
Here is line two.

2
01:02:03.400 --> 01:02:07.000 align:start
Latency drops to 112ms.
`;
  const cues = parseVttCues(vtt);
  assert.equal(cues.length, 2);
  assert.deepEqual(cues[0], {
    start: 1.25,
    end: 4.5,
    text: "Welcome to the walkthrough. Here is line two.",
  });
  assert.deepEqual(cues[1], {
    start: 3723.4,
    end: 3727,
    text: "Latency drops to 112ms.",
  });

  const srt = `1
00:00:02,150 --> 00:00:04,650
142ms orders query
`;
  const callouts = parseSrtCallouts(srt);
  assert.deepEqual(callouts, [{ start: 2.15, end: 4.65, text: "142ms orders query" }]);
});

test("Item 34 KPI extraction: skips identifier digits (P95 -> 112ms) and blocks ignored findings in report fallback", () => {
  const findings: Finding[] = [
    {
      id: "f-0001",
      at: "2026-12-15T10:00:00Z",
      source: "agent",
      stage: "discovery",
      kind: "value",
      text: "Ignored metric 999%",
      evidence: [],
      state: "ignore",
    },
    {
      id: "f-0002",
      at: "2026-12-15T10:01:00Z",
      source: "agent",
      stage: "discovery",
      kind: "value",
      text: "P95 latency drops to 112ms with index hint",
      evidence: [],
      state: "auto",
    },
    {
      id: "f-0003",
      at: "2026-12-15T10:02:00Z",
      source: "agent",
      stage: "discovery",
      kind: "value",
      text: "Monthly invoice total is $4,820 across 14 seats",
      evidence: [],
      state: "use",
    },
  ];
  const kpis = extractKpisFromFindings(findings);
  assert.equal(kpis.length, 2);
  assert.equal(kpis[0]?.value, "$4,820", "USE finding ranked first");
  assert.equal(kpis[1]?.value, "112ms", "extracts 112ms, NOT 95 from P95");

  // Report fallback MUST skip items whose evidence cites an ignored finding
  const ignoredOnly = findings.slice(0, 1);
  const fallbackKpis = extractKpisFromFindings(ignoredOnly, {
    found: [
      { text: "Leaked ignored metric 999%", evidence: ["f-0001"] },
      { text: "Clean highlight 42ms", evidence: ["20261215-100000/s001"] },
    ],
  });
  assert.equal(fallbackKpis.length, 1);
  assert.equal(fallbackKpis[0]?.value, "42ms");
});

test("Item 34 interactive.json strict override validation and XSS/URL safety", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-int-ovr-"));
  try {
    assert.equal(readInteractiveOverride(dir), undefined);

    // Valid override
    fs.writeFileSync(
      path.join(dir, OVERRIDE_FILE),
      JSON.stringify({
        eyebrow: "Q4 PoC",
        title: "Custom Walkthrough",
        ctaUrl: "https://acme.example/demo",
        ctaLabel: "Try Acme",
        hideGallery: false,
        hideTranscript: false,
        kpis: [{ label: "Speedup", value: "2.7×", sub: "3 parallel workers", tone: "ok" }],
        referenceCards: [
          { eyebrow: "CI", title: "Workflow", body: "Drop in:", code: "steps:\n  - run: npm test" },
        ],
      }),
    );
    const ov = readInteractiveOverride(dir);
    assert.equal(ov?.eyebrow, "Q4 PoC");
    assert.equal(ov?.ctaUrl, "https://acme.example/demo");
    assert.equal(ov?.kpis?.length, 1);
    assert.equal(ov?.referenceCards?.length, 1);

    // Strict rejection of bad types / unsupported enums / unsafe URLs
    fs.writeFileSync(
      path.join(dir, OVERRIDE_FILE),
      JSON.stringify({ ctaUrl: "javascript:alert(1)" }),
    );
    assert.throws(() => readInteractiveOverride(dir), /http\(s\) URL/);

    fs.writeFileSync(path.join(dir, OVERRIDE_FILE), JSON.stringify({ hideGallery: "yes" }));
    assert.throws(() => readInteractiveOverride(dir), /"hideGallery" must be a boolean/);

    fs.writeFileSync(
      path.join(dir, OVERRIDE_FILE),
      JSON.stringify({ kpis: [{ label: "A", value: "1", sub: "s", tone: "neon" }] }),
    );
    assert.throws(() => readInteractiveOverride(dir), /tone.*accent \| ok \| warn/);

    fs.writeFileSync(
      path.join(dir, OVERRIDE_FILE),
      JSON.stringify({ referenceCards: [{ title: "X", code: 123 }] }),
    );
    assert.throws(
      () => readInteractiveOverride(dir),
      /"referenceCards\[0\]\.code" must be a string/,
    );

    assert.equal(safeHttpUrl("javascript:alert(1)"), undefined);
    assert.equal(safeHttpUrl("https://example.com/a"), "https://example.com/a");
    assert.equal(
      escHtml("<img src=\"x\" onerror='1'>"),
      "&lt;img src=&quot;x&quot; onerror=&#39;1&#39;&gt;",
    );
    const json = safeJsonForScript({ s: "</script><script>alert(1)</script>\u2028" });
    assert.doesNotMatch(json, /<\/script>/i);
    assert.doesNotMatch(json, /\u2028/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Item 34 redaction safety, non-overlapping fallback spans, and single-logo brand rendering", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-int-red-"));
  try {
    const proj = ensureProject(root, {
      project: "red-test",
      appName: "RedApp",
      appUrl: "https://red.example",
    });
    writeStoryboard(
      proj.dir,
      `version: 1
title: "Redacted Demo"
app: "RedApp"
start_url: "https://red.example"
scenes:
  - id: 01-a
    title: "Scene A"
    steps: [{ do: pause, ms: 1s }]
  - id: 02-b
    title: "Scene B"
    steps: [{ do: pause, ms: 1s }]
  - id: 03-c
    title: "Scene C"
    steps: [{ do: pause, ms: 1s }]
`,
    );
    // Write raw keyframes in production analysis/keyframes path AND an enabled redaction annotation
    const kfDir = path.join(proj.dir, "takes", "take-001", "analysis", "keyframes", "01-a");
    fs.mkdirSync(kfDir, { recursive: true });
    fs.writeFileSync(path.join(kfDir, "000500-raw.jpg"), TINY_JPEG);
    fs.writeFileSync(
      path.join(proj.dir, "takes", "take-001", "take.json"),
      JSON.stringify({ take: "take-001", storyboardVersion: 1, status: "ok" }),
    );
    writeAnnotations(proj.dir, {
      basedOn: { vo: 1 },
      take: "take-001",
      by: "agent",
      items: [
        {
          id: "r-1",
          type: "redact",
          scene: "01-a",
          anchor: { sceneStart: true },
          target: { box: { x: 10, y: 10, w: 100, h: 30 } },
          enabled: true,
          weight: { value: 5, noise: 0 },
          reason: "PII",
          origin: "suggested",
        },
      ],
    });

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
    const variant = {
      key: "neutral",
      brand: "neutral",
      dir: "render/v1/neutral",
      files: { full: "v.mp4", scenes: [] },
      bytes: 10,
      durationSec: 6,
      reuseKey: "k",
      // Deliberately omit `timing` to verify non-overlapping proportional fallback spans!
    };
    fs.mkdirSync(path.join(proj.dir, variant.dir), { recursive: true });

    const spans = resolveChapterSpans(proj.dir, rec, variant);
    assert.deepEqual(
      spans.map((s) => [s.start, s.end]),
      [
        [0, 2],
        [2, 4],
        [4, 6],
      ],
      "proportional fallback chapter spans never overlap",
    );

    // Without renderedFramesByScene, an enabled redaction MUST NOT leak raw analysis/keyframes!
    const model = buildInteractiveModel({
      root,
      projectDir: proj.dir,
      appDir: appDir(root, proj.app.slug),
      record: rec,
      variant,
    });
    assert.equal(
      model.gallery.length,
      0,
      "raw unredacted keyframes omitted when redactions enabled",
    );

    // Missing referenced annotation file MUST ALSO fail closed (never assume zero redactions!)
    fs.rmSync(path.join(proj.dir, "annotations", "v1.json"), { force: true });
    const missingAnnModel = buildInteractiveModel({
      root,
      projectDir: proj.dir,
      appDir: appDir(root, proj.app.slug),
      record: rec,
      variant,
    });
    assert.equal(
      missingAnnModel.gallery.length,
      0,
      "missing referenced annotation file fails closed and never leaks raw screenshots",
    );

    // Single-logo brand renders logo without theme-hiding class
    model.brand.logoLightDataUrl = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
    model.brand.logoDarkDataUrl = undefined;
    const html = renderInteractiveHtml(model, { mode: "bundle" });
    assert.match(html, /class="brand-logo"/);
    assert.doesNotMatch(html, /class="brand-logo logo-dark-bg"/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
