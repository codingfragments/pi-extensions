import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BriefingHub } from "../src/hub.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const DEMO_PATH = join(TEST_DIR, "..", "src", "ui", "demo.json");

type PlaywrightLocator = {
  count(): Promise<number>;
  textContent(): Promise<string | null>;
  isVisible(): Promise<boolean>;
  evaluate<T = unknown>(fn: (el: never) => T): Promise<T>;
};

type PlaywrightPage = {
  on(event: string, listener: (arg: Error) => void): void;
  goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
  reload(opts?: Record<string, unknown>): Promise<unknown>;
  waitForSelector(selector: string, opts?: Record<string, unknown>): Promise<unknown>;
  waitForFunction(fn: () => unknown, opts?: Record<string, unknown>): Promise<unknown>;
  click(selector: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  textContent(selector: string): Promise<string | null>;
  evaluate<T = unknown>(fn: () => T): Promise<T>;
  locator(selector: string): PlaywrightLocator;
};

type PlaywrightModule = {
  chromium: {
    launch(opts?: { headless?: boolean }): Promise<{
      newContext(): Promise<{
        newPage(): Promise<PlaywrightPage>;
        close(): Promise<void>;
      }>;
      close(): Promise<void>;
    }>;
  };
};

async function loadPlaywright(): Promise<PlaywrightModule | undefined> {
  try {
    const req = createRequire(import.meta.url);
    const pw = req("playwright") as PlaywrightModule;
    if (pw?.chromium) return pw;
  } catch {
    // Fall through to explicit paths.
  }
  const candidates = [
    ...(process.env.PLAYWRIGHT_MODULE ? [pathToFileURL(process.env.PLAYWRIGHT_MODULE).href] : []),
    pathToFileURL(join(TEST_DIR, "..", "..", "..", "node_modules", "playwright", "index.js")).href,
  ];
  for (const mod of candidates) {
    try {
      const loaded = (await import(mod)) as PlaywrightModule & { default?: PlaywrightModule };
      const pw = loaded.chromium ? loaded : loaded.default;
      if (pw?.chromium) return pw;
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

describe("Browser SPA end-to-end (Playwright)", () => {
  it("loads briefing cleanly, renders Mermaid & Vega-Lite under strict CSP, supports inline commenting & Context commenting, persists drafts across reload, and submits structured feedback", async (t) => {
    const pw = await loadPlaywright();
    if (!pw) {
      t.skip("Playwright not installed in this environment");
      return;
    }

    const stateDir = mkdtempSync(join(tmpdir(), "briefing-e2e-"));
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: false,
    });

    let browser: Awaited<ReturnType<PlaywrightModule["chromium"]["launch"]>> | undefined;
    try {
      browser = await pw.chromium.launch({ headless: true });
    } catch {
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
      t.skip("Chromium browser binary not available");
      return;
    }

    try {
      const demoSpec = JSON.parse(readFileSync(DEMO_PATH, "utf8")) as Record<string, unknown>;
      const rec = hub.store.create(demoSpec, { sessionId: "e2e-sess", harness: "pi" });
      const url = `${hub.meta.origin}/briefing/${rec.id}`;

      const context = await browser.newContext();
      const page = await context.newPage();

      const pageErrors: string[] = [];
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      // 1. Open briefing and confirm zero JS/CSP bootstrap errors & title renders
      await page.goto(url, { waitUntil: "networkidle" });
      await page.waitForSelector(".chunk-title");
      const topTitle = await page.textContent("#topbar-title");
      assert.equal(topTitle, "Non-Blocking Briefing Architecture");
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);

      // 2. Mermaid diagram rendered to SVG on Chunk 1
      await page.waitForSelector(".diagram-wrap svg", { timeout: 10_000 });
      const mmdSvgCount = await page.locator(".diagram-wrap svg").count();
      assert.ok(mmdSvgCount >= 1, "Mermaid SVG should render");

      // 3. Select a passage in Chunk 1, click floating Comment button, save, then EDIT existing comment!
      await page.evaluate(() => {
        const el = document.querySelector(".main-point");
        if (!el) throw new Error("missing .main-point");
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const textNode = walker.nextNode();
        if (!textNode) throw new Error("missing text node");
        const range = document.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, Math.min(24, textNode.nodeValue?.length ?? 0));
        const sel = window.getSelection();
        if (!sel) throw new Error("missing selection");
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });

      await page.waitForSelector("#selection-btn:not(.hidden)");
      await page.click("#selection-btn");
      // Composer must stay open (no bubbling close!)
      await page.waitForSelector("#comment-popover:not(.hidden) textarea");
      await page.fill("#comment-popover textarea", "Initial comment");
      await page.click("#comment-popover .primary-btn");
      await page.waitForSelector("mark.inline-highlight");

      // Click the saved highlight, click Edit, update text, and save (regression for detached Edit button bubbling!)
      await page.click("mark.inline-highlight");
      await page.waitForSelector("#comment-popover:not(.hidden) button:has-text('Edit')");
      await page.click("#comment-popover button:has-text('Edit')");
      await page.waitForSelector("#comment-popover:not(.hidden) textarea");
      await page.fill("#comment-popover textarea", "Edited inline comment!");
      await page.click("#comment-popover .primary-btn");
      await page.waitForSelector("mark.inline-highlight");

      // 4. Open Context modal and attach a comment inside Context panel (above modal z-index!)
      await page.click("#btn-context");
      await page.waitForSelector("#context-modal:not(.hidden)");
      await page.evaluate(() => {
        const el = document.querySelector("#context-body");
        if (!el) throw new Error("missing #context-body");
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node: Node | null = walker.nextNode();
        while (node) {
          if (node.nodeValue && node.nodeValue.trim().length > 15) break;
          node = walker.nextNode();
        }
        if (!node) throw new Error("missing context text");
        const range = document.createRange();
        range.setStart(node, 0);
        range.setEnd(node, 15);
        const sel = window.getSelection();
        if (!sel) throw new Error("missing selection");
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });
      await page.waitForSelector("#selection-btn:not(.hidden)");
      await page.click("#selection-btn");
      await page.waitForSelector("#comment-popover:not(.hidden) textarea");
      await page.fill("#comment-popover textarea", "Context panel comment works!");
      await page.click("#comment-popover .primary-btn");
      await page.click("#btn-context-close");

      // 5. Select recommended option on Chunk 1 question
      await page.click(".option-card >> nth=0");

      // 6. Wait for debounced draft save, reload page, verify highlight & selection survive!
      await page.waitForFunction(
        () => document.getElementById("sync-status")?.textContent === "Saved",
      );
      await page.reload({ waitUntil: "networkidle" });
      await page.waitForSelector("mark.inline-highlight");
      const stillSelected = await page.locator(".option-card.selected").count();
      assert.equal(stillSelected, 1, "Selected option must persist across reload");

      // 7. Navigate to Chunk 2 and verify Vega-Lite chart renders under strict CSP (ast: true)
      await page.click("#btn-next");
      await page.waitForSelector(".chart-wrap svg", { timeout: 10_000 });
      const chartSvgCount = await page.locator(".chart-wrap svg").count();
      assert.ok(chartSvgCount >= 1, "Vega-Lite chart SVG should render under CSP");

      // 8. Add a free-standing note in sidebar
      await page.click("#btn-sidebar");
      const sidebarHidden = await page.locator("#sidebar.hidden").count();
      if (sidebarHidden > 0) await page.click("#btn-sidebar");
      await page.click("#tab-notes");
      await page.fill("#note-input", "End-to-end Playwright note.");
      await page.click("#btn-add-note");

      // 9. Advance to Review & Submit (first click may nudge an unseen review question; if still enabled, click again)
      await page.click("#btn-next");
      await page.waitForSelector(".review-actions .primary-btn");
      await page.click(".review-actions .primary-btn");
      const bannerAlreadyVisible = await page.locator("#status-banner:not(.hidden)").count();
      if (bannerAlreadyVisible === 0) {
        const enabledSubmit = await page
          .locator(".review-actions .primary-btn:not([disabled])")
          .count();
        if (enabledSubmit > 0) {
          await page.click(".review-actions .primary-btn");
        }
      }
      await page.waitForSelector("#status-banner:not(.hidden)");

      // 10. Confirm hub store persisted exact structured feedback (including EDITED comment) & zero page errors
      const finalRec = hub.store.get(rec.id);
      assert.equal(finalRec?.status, "completed");
      assert.equal(finalRec?.feedback?.questions[0].status, "answered");
      assert.equal(finalRec?.feedback?.questions[1].status, "unresolved");
      assert.equal(finalRec?.feedback?.annotations.length, 2);
      assert.ok(
        finalRec?.feedback?.annotations.some((a) => a.comment === "Edited inline comment!"),
        "Edited inline comment must survive reload and submit",
      );
      assert.equal(finalRec?.feedback?.notes[0], "End-to-end Playwright note.");
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);

      // 11. Two-page concurrent draft merge: Tab A's displayed selection must stay synced with merged server state!
      const rec2 = hub.store.create(demoSpec, { sessionId: "e2e-multi", harness: "pi" });
      const url2 = `${hub.meta.origin}/briefing/${rec2.id}`;
      const tabA = await context.newPage();
      const tabB = await context.newPage();
      await tabA.goto(url2, { waitUntil: "networkidle" });
      await tabB.goto(url2, { waitUntil: "networkidle" });
      await tabA.waitForSelector(".option-card");
      await tabB.waitForSelector(".option-card");

      // Tab A selects Option 0 and lets it save
      await tabA.click(".option-card >> nth=0");
      await tabA.waitForFunction(
        () => document.getElementById("sync-status")?.textContent === "Saved",
      );

      // Tab B selects Option 1 (newer timestamp) and lets it save
      await tabB.click(".option-card >> nth=1");
      await tabB.waitForFunction(
        () => document.getElementById("sync-status")?.textContent === "Saved",
      );

      // Tab A adds an unrelated note, triggering PUT merge which brings back Tab B's newer Option 1
      await tabA.click("#btn-sidebar");
      const hiddenA = await tabA.locator("#sidebar.hidden").count();
      if (hiddenA > 0) await tabA.click("#btn-sidebar");
      await tabA.click("#tab-notes");
      await tabA.fill("#note-input", "Tab A note");
      await tabA.click("#btn-add-note");
      await tabA.waitForFunction(
        () => document.getElementById("sync-status")?.textContent === "Saved",
      );

      // Tab A's visible UI MUST now reflect Option 1 (index 1) selected, NOT stale Option 0!
      const opt0Selected = await tabA
        .locator(".option-card >> nth=0")
        .evaluate((n: Element) => n.classList.contains("selected"));
      const opt1Selected = await tabA
        .locator(".option-card >> nth=1")
        .evaluate((n: Element) => n.classList.contains("selected"));
      assert.equal(opt0Selected, false, "Stale Option 0 must be cleared in Tab A UI");
      assert.equal(
        opt1Selected,
        true,
        "Newer server-merged Option 1 must be visibly selected in Tab A UI",
      );

      await context.close();
    } finally {
      await browser?.close();
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
