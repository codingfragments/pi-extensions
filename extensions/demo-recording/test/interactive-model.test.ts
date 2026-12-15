import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CONFIG_DOCS, planChange } from "../src/config-edit.ts";
import { defaultConfig, resolveConfig } from "../src/config.ts";
import { escHtml, safeJsonForScript } from "../src/render/interactive-html.ts";
import {
  OVERRIDE_FILE,
  extractKpisFromFindings,
  parseVttCues,
  readInteractiveOverride,
  safeHttpUrl,
} from "../src/render/interactive-model.ts";
import type { Finding } from "../src/workdir/findings.ts";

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

test("Item 34 VTT parser handles MM:SS and HH:MM:SS timestamps, multi-line cues, and tags", () => {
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
});

test("Item 34 KPI extraction prioritizes USE findings and extracts headline numbers", () => {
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
      kind: "strength",
      text: "Zero-flake replay achieves 12.5× speedup across CI suites",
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
  assert.equal(kpis[1]?.value, "12.5×");
});

test("Item 34 interactive.json override validation and XSS/URL safety", () => {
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

    // Reject javascript: URL
    fs.writeFileSync(
      path.join(dir, OVERRIDE_FILE),
      JSON.stringify({ ctaUrl: "javascript:alert(1)" }),
    );
    assert.throws(() => readInteractiveOverride(dir), /http\(s\) URL/);

    // Reject missing KPI fields
    fs.writeFileSync(path.join(dir, OVERRIDE_FILE), JSON.stringify({ kpis: [{ label: "Only" }] }));
    assert.throws(() => readInteractiveOverride(dir), /label.*value/);

    // URL & script escaping helpers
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
