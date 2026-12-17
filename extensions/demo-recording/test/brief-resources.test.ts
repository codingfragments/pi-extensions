/**
 * Feedback #2 — Full brief prose (`## Background`, `## Notes for discovery`, `Must show`, `Must avoid`)
 * inside Project → Brief (`#/project?group=brief`) + unified Linked Resources list & popup preview modal.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { listProjectResources, resolveSafeResourceFile } from "../src/panel/project-routes.ts";
import { Runtime } from "../src/runtime.ts";
import { extractBriefProse, extractBriefResources } from "../src/workdir/brief.ts";
import { recordInput } from "../src/workdir/inputs.ts";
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

test("Feedback #2 unit: extractBriefProse, extractBriefResources & resolveSafeResourceFile security", () => {
  const sample = [
    "# Demo brief: cf-diary",
    "",
    "- **App:** Diary generator",
    "- **URL:** http://127.0.0.1:4270/",
    "- **Must show:** Golden path and PDF export",
    "- **Must avoid:** Unfinished paths",
    "",
    "## Background",
    "E-paper note-taking ecosystem.",
    "See `context/background-research.md` and https://example.com/study.",
    "```md",
    "## Heading inside fenced code block must NOT split sections",
    "```",
    "",
    "## Notes for discovery",
    "- Single-page workspace at http://127.0.0.1:4270/",
    "- Ignore bad scheme javascript:alert(1)",
    "",
    "## Placeholder section",
    "_TODO_",
  ].join("\n");

  const prose = extractBriefProse(sample);
  assert.equal(prose.length, 2, "extracts Background & Notes, ignores _TODO_ and fenced ##");
  assert.equal(prose[0]?.heading, "Background");
  assert.match(prose[0]?.body ?? "", /Heading inside fenced code block/);
  assert.equal(prose[1]?.heading, "Notes for discovery");

  const refs = extractBriefResources(sample);
  assert.ok(refs.some((r) => r.kind === "file" && r.ref === "context/background-research.md"));
  assert.ok(refs.some((r) => r.kind === "url" && r.ref === "https://example.com/study"));
  assert.equal(
    refs.some((r) => r.ref.startsWith("javascript:")),
    false,
    "javascript: URLs never extracted",
  );

  // resolveSafeResourceFile containment checks (blocks ../, symlinks escaping context/, non-context files)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-res-sec-"));
  try {
    const proj = ensureProject(root, {
      project: "sec-test",
      appName: "SecApp",
      appUrl: "http://127.0.0.1:9000",
    });
    fs.mkdirSync(path.join(proj.dir, "context"), { recursive: true });
    fs.writeFileSync(path.join(proj.dir, "context", "research.md"), "# Research\nFacts.");
    const secret = path.join(root, "secret.txt");
    fs.writeFileSync(secret, "TOP SECRET");
    fs.symlinkSync(secret, path.join(proj.dir, "context", "leak.md"));

    assert.equal(resolveSafeResourceFile(proj.dir, "brief.md").relPath, "brief.md");
    assert.equal(
      resolveSafeResourceFile(proj.dir, "context/research.md").relPath,
      "context/research.md",
    );
    assert.throws(
      () => resolveSafeResourceFile(proj.dir, "../secret.txt"),
      /invalid resource path/,
    );
    assert.throws(() => resolveSafeResourceFile(proj.dir, "state.json"), /brief\.md.*context\//);
    assert.throws(() => resolveSafeResourceFile(proj.dir, "context/leak.md"), /escapes context\//);
    assert.throws(() => resolveSafeResourceFile(proj.dir, "context/missing.md"), /does not exist/);

    // listProjectResources skips escaping symlinks and flags missing brief-cited files
    const items = listProjectResources(
      proj.dir,
      "See `context/research.md` and `context/missing-doc.md`.",
      [],
    );
    assert.equal(
      items.some((i) => i.ref === "context/leak.md"),
      false,
      "escaping symlink omitted",
    );
    assert.equal(items.find((i) => i.ref === "context/research.md")?.missing, undefined);
    assert.equal(items.find((i) => i.ref === "context/missing-doc.md")?.missing, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Feedback #2 API: GET /api/project returns prose & resources; GET /api/resource previews text/image/binary & enforces truncation/containment", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-res-api-"));
  const cfg = defaultConfig(root);
  cfg.root = root;
  cfg.panelPort = 0;
  const proj = ensureProject(root, {
    project: "cf-diary-test",
    appName: "Diary generator",
    appUrl: "http://127.0.0.1:4270/",
    brief: [
      "# Demo brief: cf-diary-test",
      "",
      "- **App:** Diary generator",
      "- **URL:** http://127.0.0.1:4270/",
      "- **Must show:** Golden path & options tour",
      "- **Must avoid:** Broken paths",
      "- **Language:** English",
      "",
      "## Background",
      "Full citations in `context/background-research.md` and https://example.org/epaper.",
      "",
      "## Notes for discovery",
      "- Single-page workspace.",
    ].join("\n"),
  });
  fs.mkdirSync(path.join(proj.dir, "context"), { recursive: true });
  fs.writeFileSync(
    path.join(proj.dir, "context", "background-research.md"),
    "# E-Paper Research\n\nGoodnotes reports 25M+ monthly active users.\n",
  );
  fs.writeFileSync(path.join(proj.dir, "context", "huge.txt"), "A".repeat(300 * 1024));
  fs.writeFileSync(
    path.join(proj.dir, "context", "diagram.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  );
  fs.writeFileSync(path.join(proj.dir, "context", "deck.pdf"), Buffer.from("%PDF-1.4\n"));
  recordInput(proj.dir, {
    stage: "brief",
    source: "chat",
    kind: "source",
    text: "User provided study link",
    refs: ["https://example.org/study"],
  });

  const rt = new Runtime(() => cfg);
  rt.setActiveProject(proj.slug);
  try {
    const panel = await rt.ensurePanel();
    const base = `http://127.0.0.1:${panel.port}`;
    const auth = { authorization: `Bearer ${panel.token}` };

    const projJson = (await (await fetch(`${base}/api/project`, { headers: auth })).json()) as {
      facts: { mustShow: string; mustAvoid: string; language: string };
      prose: { heading: string; body: string }[];
      resources: { ref: string; kind: string; sources: string[] }[];
    };
    assert.equal(projJson.facts.mustShow, "Golden path & options tour");
    assert.equal(projJson.facts.mustAvoid, "Broken paths");
    assert.equal(projJson.facts.language, "English");
    assert.deepEqual(
      projJson.prose.map((s) => s.heading),
      ["Background", "Notes for discovery"],
    );
    const bgRes = projJson.resources.find((r) => r.ref === "context/background-research.md");
    assert.ok(bgRes?.sources.includes("context") && bgRes.sources.includes("brief"));
    assert.ok(projJson.resources.some((r) => r.ref === "https://example.org/study"));

    // Preview text file
    const textRes = (await (
      await fetch(
        `${base}/api/resource?path=${encodeURIComponent("context/background-research.md")}`,
        {
          headers: auth,
        },
      )
    ).json()) as { kind: string; content: string; truncated: boolean };
    assert.equal(textRes.kind, "text");
    assert.equal(textRes.truncated, false);
    assert.match(textRes.content, /Goodnotes reports 25M\+/);

    // Preview > 256 KB text file -> truncated cleanly
    const hugeRes = (await (
      await fetch(`${base}/api/resource?path=${encodeURIComponent("context/huge.txt")}`, {
        headers: auth,
      })
    ).json()) as { kind: string; truncated: boolean; content: string };
    assert.equal(hugeRes.kind, "text");
    assert.equal(hugeRes.truncated, true);
    assert.equal(hugeRes.content.length, 256 * 1024);

    // Preview image & binary
    const imgRes = (await (
      await fetch(`${base}/api/resource?path=${encodeURIComponent("context/diagram.png")}`, {
        headers: auth,
      })
    ).json()) as { kind: string; mediaPath: string };
    assert.equal(imgRes.kind, "image");
    assert.equal(imgRes.mediaPath, "context/diagram.png");

    const binRes = (await (
      await fetch(`${base}/api/resource?path=${encodeURIComponent("context/deck.pdf")}`, {
        headers: auth,
      })
    ).json()) as { kind: string; ext: string };
    assert.equal(binRes.kind, "binary");
    assert.equal(binRes.ext, ".pdf");

    // Path traversal rejected (400)
    const badRes = await fetch(`${base}/api/resource?path=..%2Fstate.json`, { headers: auth });
    assert.equal(badRes.status, 400);
  } finally {
    await rt.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Feedback #2 (Chromium E2E): Brief renders Must show/avoid + Background prose + Linked resources popup preview",
  { skip: !browserType && "needs Playwright Chromium", timeout: 90_000 },
  async () => {
    if (!browserType) return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-res-e2e-"));
    const cfg = defaultConfig(root);
    cfg.root = root;
    cfg.panelPort = 0;
    const proj = ensureProject(root, {
      project: "cf-diary-e2e",
      appName: "Diary generator",
      appUrl: "http://127.0.0.1:4270/",
      brief: [
        "# Demo brief: cf-diary-e2e",
        "",
        "- **App:** Diary generator",
        "- **URL:** http://127.0.0.1:4270/",
        "- **Must show:** Golden path and PDF export",
        "- **Must avoid:** Unfinished tabs",
        "- **Language:** English",
        "",
        "## Background",
        "Handwritten digital planning ecosystem. Citations in `context/background-research.md`.",
        "",
        "## Notes for discovery",
        "- Single-page workspace.",
      ].join("\n"),
    });
    fs.mkdirSync(path.join(proj.dir, "context"), { recursive: true });
    fs.writeFileSync(
      path.join(proj.dir, "context", "background-research.md"),
      "# E-Paper Research\n\nreMarkable surpassed 2.8M+ installed base.\n",
    );

    const rt = new Runtime(() => cfg);
    rt.setActiveProject(proj.slug);
    let browser: import("playwright").Browser | undefined;
    try {
      const panel = await rt.ensurePanel();
      browser = await browserType.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));

      // 1. Open Project -> Brief: verify Must show/avoid, prose sections & linked resources!
      await page.goto(`${panel.url}#/project?group=brief`);
      await page.waitForSelector("[data-brief-prose]");
      const proseText = await page.locator("[data-brief-prose]").innerText();
      assert.match(proseText, /Background/);
      assert.match(proseText, /Handwritten digital planning ecosystem/);
      assert.match(proseText, /Notes for discovery/);

      // 2. Click `context/background-research.md` -> popup opens with actual file content!
      await page.click(
        'button[data-act="open-resource"][data-resource="context/background-research.md"]',
      );
      await page.waitForSelector(
        '[data-resource-modal="context/background-research.md"] [data-resource-content]',
      );
      assert.match(
        await page.locator("[data-resource-content]").innerText(),
        /reMarkable surpassed 2\.8M\+/,
      );
      await page.keyboard.press("Escape");
      await page.waitForFunction("!document.querySelector('[data-resource-modal]')");

      // 3. Click "View raw brief.md…" -> popup shows full raw brief.md!
      await page.click('button[data-act="open-raw-brief"]');
      await page.waitForSelector('[data-resource-modal="brief.md"] [data-resource-content]');
      assert.match(await page.locator("[data-resource-content]").innerText(), /## Background/);
      await page.keyboard.press("Escape");

      // 4. Open Project -> Sources & context -> clicking resource opens the same popup!
      await page.goto(`${panel.url}#/project?group=sources`);
      await page.waitForSelector(
        'button[data-act="open-resource"][data-resource="context/background-research.md"]',
      );
      await page.click(
        'button[data-act="open-resource"][data-resource="context/background-research.md"]',
      );
      await page.waitForSelector(
        '[data-resource-modal="context/background-research.md"] [data-resource-content]',
      );

      assert.deepEqual(errors, [], "zero page errors");
      await page.close();
    } finally {
      await browser?.close().catch(() => {});
      await rt.shutdown().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
