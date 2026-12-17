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
import {
  extractBriefProse,
  extractBriefResources,
  readBriefFacts,
  setBriefFacts,
} from "../src/workdir/brief.ts";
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

// Valid 1x1 red PNG (67 bytes) for real Chromium image decode verification
const VALID_PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("Feedback #2 unit: prose placeholders, fences, spaces/parens resource extraction, multiline mustShow & containment", () => {
  const sample = [
    "# Demo brief: cf-diary",
    "",
    "- **App:** Diary generator",
    "- **URL:** http://127.0.0.1:4270/",
    "- **Must show:** Golden path; PDF export",
    "- **Must avoid:** Unfinished paths",
    "",
    "## Background",
    "E-paper note-taking ecosystem. TODO: confirm supported languages.",
    "See `context/Research Notes.md` and (https://en.wikipedia.org/wiki/E-paper_(display)).",
    "````md",
    "```",
    "## Heading inside 4-backtick fence must NOT split sections",
    "```",
    "````",
    "~~~txt",
    "## Heading inside tilde fence must NOT split sections",
    "~~~",
    "",
    "## Italic Note",
    "_Keep the tone calm and practical throughout._",
    "",
    "## Notes for discovery",
    "- Single-page workspace at http://127.0.0.1:4270/",
    "- Ignore bad scheme javascript:alert(1)",
    "",
    "## Empty Stub",
    "_TODO_",
    "",
    "## Default Stub",
    "_Anything the agent should know (domain terms, constraints, sample accounts)._",
  ].join("\n");

  const prose = extractBriefProse(sample);
  assert.deepEqual(
    prose.map((s) => s.heading),
    ["Background", "Italic Note", "Notes for discovery"],
    "preserves mixed-TODO prose & italicized prose; omits _TODO_ & default stub; ignores fenced headings",
  );
  assert.match(prose[0]?.body ?? "", /4-backtick fence/);
  assert.match(prose[0]?.body ?? "", /tilde fence/);

  const refs = extractBriefResources(sample);
  assert.ok(
    refs.some((r) => r.kind === "file" && r.ref === "context/Research Notes.md"),
    "extracts backtick-delimited context path with spaces",
  );
  assert.ok(
    refs.some(
      (r) => r.kind === "url" && r.ref === "https://en.wikipedia.org/wiki/E-paper_(display)",
    ),
    "preserves balanced parentheses in URLs",
  );
  assert.equal(
    refs.some((r) => r.ref.startsWith("javascript:")),
    false,
    "javascript: URLs never extracted",
  );

  // Multiline Must show / Must avoid joins lines cleanly with `; ` AND preserves leading `--verbose` / `*.csv`!
  const updated = setBriefFacts(sample, {
    mustShow: "Create a project\n- Configure permissions\n--verbose\n*.csv",
    mustAvoid: "Billing page\nAdmin settings",
  });
  const facts = readBriefFacts(updated);
  assert.equal(facts.mustShow, "Create a project; Configure permissions; --verbose; *.csv");
  assert.equal(facts.mustAvoid, "Billing page; Admin settings");

  // resolveSafeResourceFile containment checks + fresh ensureProject() default stub omission + symlinked context/ dir check
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-res-sec-"));
  try {
    const proj = ensureProject(root, {
      project: "sec-test",
      appName: "SecApp",
      appUrl: "http://127.0.0.1:9000",
    });
    const freshBrief = fs.readFileSync(path.join(proj.dir, "brief.md"), "utf8");
    assert.deepEqual(
      extractBriefProse(freshBrief),
      [],
      "fresh ensureProject() default _TODO: ..._ Background stub is omitted from prose",
    );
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

test("Feedback #2 API: UTF-8 boundary truncation, NUL binary sniff, GIF=binary, non-context input refs & /api/project vs /api/context parity", async () => {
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
      "Full citations in `context/background-research.md`.",
    ].join("\n"),
  });
  fs.mkdirSync(path.join(proj.dir, "context"), { recursive: true });
  fs.writeFileSync(
    path.join(proj.dir, "context", "background-research.md"),
    "# E-Paper Research\n\nGoodnotes reports 25M+ monthly active users.\n",
  );
  // Multibyte UTF-8 crossing the exact 256 KiB boundary (256*1024 - 1 ASCII bytes + 4-byte emoji "🎉")
  const utf8Buf = Buffer.concat([
    Buffer.alloc(256 * 1024 - 1, 0x41),
    Buffer.from("🎉trailing", "utf8"),
  ]);
  fs.writeFileSync(path.join(proj.dir, "context", "utf8-edge.txt"), utf8Buf);
  // `.txt` containing NUL bytes MUST sniff as binary!
  fs.writeFileSync(
    path.join(proj.dir, "context", "fake-text.txt"),
    Buffer.from([0x41, 0x00, 0x42]),
  );
  // `.gif` is NOT in MEDIA_EXT -> classified as binary (no broken <img>!)
  fs.writeFileSync(path.join(proj.dir, "context", "anim.gif"), Buffer.from("GIF89a"));
  fs.writeFileSync(path.join(proj.dir, "context", "chart #1.png"), VALID_PNG_1X1);

  recordInput(proj.dir, {
    stage: "brief",
    source: "chat",
    kind: "source",
    text: "First note on study",
    refs: ["https://example.org/study", "docs/spec.md"],
  });
  recordInput(proj.dir, {
    stage: "brief",
    source: "chat",
    kind: "source",
    text: "Second note on study",
    refs: ["https://example.org/study"],
  });

  const rt = new Runtime(() => cfg);
  rt.setActiveProject(proj.slug);
  try {
    const panel = await rt.ensurePanel();
    const base = `http://127.0.0.1:${panel.port}`;
    const auth = { authorization: `Bearer ${panel.token}` };

    const projJson = (await (await fetch(`${base}/api/project`, { headers: auth })).json()) as {
      resources: {
        ref: string;
        previewable: string;
        notes?: { input: string; text: string }[];
      }[];
    };
    const ctxJson = (await (await fetch(`${base}/api/context`, { headers: auth })).json()) as {
      sources: { resources: typeof projJson.resources };
    };
    // Exact parity between /api/project and /api/context resource ordering & notes!
    assert.deepEqual(projJson.resources, ctxJson.sources.resources);

    // Non-context project-relative ref (`docs/spec.md`) preserved with previewable: "external-file"
    const specRef = projJson.resources.find((r) => r.ref === "docs/spec.md");
    assert.equal(specRef?.previewable, "external-file");
    assert.equal(specRef?.notes?.[0]?.text, "First note on study");

    // Duplicate URL ref retains BOTH notes with their input IDs!
    const studyRef = projJson.resources.find((r) => r.ref === "https://example.org/study");
    assert.equal(studyRef?.notes?.length, 2);

    // GIF classified as binary (matches server MEDIA_EXT)
    assert.equal(
      projJson.resources.find((r) => r.ref === "context/anim.gif")?.previewable,
      "binary",
    );

    // UTF-8 boundary truncation produces ZERO U+FFFD replacement characters!
    const utf8Res = (await (
      await fetch(`${base}/api/resource?path=${encodeURIComponent("context/utf8-edge.txt")}`, {
        headers: auth,
      })
    ).json()) as { kind: string; truncated: boolean; content: string };
    assert.equal(utf8Res.kind, "text");
    assert.equal(utf8Res.truncated, true);
    assert.equal(
      utf8Res.content.includes("\uFFFD"),
      false,
      "no corrupted trailing UTF-8 character",
    );

    // NUL-byte `.txt` sniffed as binary!
    const nulRes = (await (
      await fetch(`${base}/api/resource?path=${encodeURIComponent("context/fake-text.txt")}`, {
        headers: auth,
      })
    ).json()) as { kind: string };
    assert.equal(nulRes.kind, "binary");

    // Wrong `?project=` parameter rejected (400)
    const wrongProj = await fetch(
      `${base}/api/resource?path=${encodeURIComponent("context/background-research.md")}&project=other`,
      { headers: auth },
    );
    assert.equal(wrongProj.status, 400);
  } finally {
    await rt.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Feedback #2 (Chromium E2E): edit multiline Must show, decode PNG with '#' in filename, & project switch closes modal",
  { skip: !browserType && "needs Playwright Chromium", timeout: 90_000 },
  async () => {
    if (!browserType) return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-res-e2e-"));
    const cfg = defaultConfig(root);
    cfg.root = root;
    cfg.panelPort = 0;
    const projA = ensureProject(root, {
      project: "proj-a",
      appName: "Diary A",
      appUrl: "http://127.0.0.1:4270/",
      brief: [
        "# Demo brief: proj-a",
        "",
        "- **App:** Diary A",
        "- **URL:** http://127.0.0.1:4270/",
        "- **Must show:** Golden path",
        "- **Must avoid:** Unfinished tabs",
        "- **Language:** English",
        "",
        "## Background",
        "Project A notes. Citations in `context/research.md`.",
      ].join("\n"),
    });
    const projB = ensureProject(root, {
      project: "proj-b",
      appName: "Diary B",
      appUrl: "http://127.0.0.1:4271/",
      brief: "# Demo brief: proj-b\n\n- **App:** Diary B\n- **URL:** http://127.0.0.1:4271/\n",
    });
    fs.mkdirSync(path.join(projA.dir, "context"), { recursive: true });
    fs.writeFileSync(path.join(projA.dir, "context", "research.md"), "PROJECT_A_RESEARCH_BODY");
    fs.writeFileSync(path.join(projA.dir, "context", "chart #1.png"), VALID_PNG_1X1);
    fs.mkdirSync(path.join(projB.dir, "context"), { recursive: true });
    fs.writeFileSync(path.join(projB.dir, "context", "research.md"), "PROJECT_B_RESEARCH_BODY");

    const rt = new Runtime(() => cfg);
    rt.setActiveProject(projA.slug);
    let browser: import("playwright").Browser | undefined;
    try {
      const panel = await rt.ensurePanel();
      browser = await browserType.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));

      // 1. Project A Brief: edit multiline Must show, save via diff confirm, verify `; ` persisted!
      await page.goto(`${panel.url}#/project?group=brief`);
      await page.waitForSelector('[data-fact="mustShow"] textarea');
      await page.fill(
        '[data-fact="mustShow"] textarea',
        "Create diary\nCustomize grid\nExport PDF",
      );
      await page.click('button:has-text("Save facts")');
      const saveConfirm = page.locator('button[data-confirm="true"]');
      await saveConfirm.waitFor({ state: "visible" });
      await saveConfirm.click();
      await page.waitForFunction(
        'document.querySelector(\'[data-fact="mustShow"] textarea\')?.value === "Create diary; Customize grid; Export PDF"',
      );

      // 2. Open PNG containing '#' in filename -> verify real <img> loads & decodes (naturalWidth === 1)!
      await page.click('button[data-act="open-resource"][data-resource="context/chart #1.png"]');
      await page.waitForSelector('[data-resource-modal="context/chart #1.png"] img');
      const imgOk = (await page.evaluate(`new Promise((resolve) => {
        const img = document.querySelector('[data-resource-modal="context/chart #1.png"] img');
        if (img.complete) return resolve({ w: img.naturalWidth, h: img.naturalHeight });
        img.addEventListener("load", () => resolve({ w: img.naturalWidth, h: img.naturalHeight }), { once: true });
        img.addEventListener("error", () => resolve({ w: 0, h: 0 }), { once: true });
        setTimeout(() => resolve({ w: img.naturalWidth, h: img.naturalHeight }), 3000);
      })`)) as { w: number; h: number };
      assert.equal(imgOk.w, 1, "PNG with '#' in filename decoded cleanly via /media/project/");
      await page.keyboard.press("Escape");

      // 3. Open `context/research.md` in Project A, then switch externally to Project B -> modal MUST close (no A content over B)!
      await page.click('button[data-act="open-resource"][data-resource="context/research.md"]');
      await page.waitForSelector("[data-resource-content]");
      assert.match(
        await page.locator("[data-resource-content]").innerText(),
        /PROJECT_A_RESEARCH_BODY/,
      );
      rt.setActiveProject(projB.slug);
      await page.waitForFunction("!document.querySelector('[data-resource-modal]')");

      assert.deepEqual(errors, [], "zero page errors");
      await page.close();
    } finally {
      await browser?.close().catch(() => {});
      await rt.shutdown().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
