import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractLocalAttachments } from "../src/attachments.ts";
import { BriefingHub } from "../src/hub.ts";
import { validateBriefingSpec } from "../src/schema.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const DEMO_PATH = join(TEST_DIR, "..", "src", "ui", "demo.json");

type PlaywrightLocator = {
  count(): Promise<number>;
  textContent(): Promise<string | null>;
  getAttribute(name: string): Promise<string | null>;
  isVisible(): Promise<boolean>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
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
  route(
    url: string | RegExp,
    handler: (route: {
      fulfill(opts: { status: number; contentType?: string; body?: string }): Promise<void>;
      continue(): Promise<void>;
    }) => Promise<void> | void,
  ): Promise<void>;
  unroute(url: string | RegExp): Promise<void>;
  keyboard: {
    press(key: string): Promise<void>;
  };
  mouse: {
    move(x: number, y: number): Promise<void>;
    down(): Promise<void>;
    up(): Promise<void>;
    click(x: number, y: number): Promise<void>;
  };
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
      const validatedDemo = validateBriefingSpec(JSON.parse(readFileSync(DEMO_PATH, "utf8")));
      const extractedDemo = extractLocalAttachments(validatedDemo, dirname(DEMO_PATH));
      assert.equal(extractedDemo.attachments.length, 1, "Demo must bundle sample mockup PNG");
      const rec = hub.store.create(extractedDemo.spec, {
        sessionId: "e2e-sess",
        harness: "pi",
        attachments: extractedDemo.attachments,
      });
      const url = `${hub.meta.origin}/briefing/${rec.id}`;

      const context = await browser.newContext();
      const page = await context.newPage();

      const pageErrors: string[] = [];
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      // 1. Open briefing and confirm zero JS/CSP bootstrap errors & title renders
      await page.goto(url, { waitUntil: "networkidle" });
      await page.waitForSelector(".chunk-title");
      const topTitle = await page.textContent("#topbar-title");
      assert.equal(topTitle, "Pi Briefing — Full Capability Showcase");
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

      // 7. Navigate to Chunk 2 (Image mockup + multiSelect) & Chunk 3 (Vega-Lite chart under strict CSP)
      await page.click("#btn-next");
      await page.waitForSelector(".image-markup-wrap img");
      // Select two options on Chunk 2's multiSelect question
      await page.click(".option-card >> nth=0");
      await page.click(".option-card >> nth=1");
      assert.equal(await page.locator(".option-card.selected").count(), 2);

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

      // 9. Jump directly to Review & Submit via Outline sidebar and submit
      await page.click("#tab-outline");
      await page.click(".outline-item:has-text('Review & Submit')");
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

      // 10. Confirm hub store persisted exact structured feedback (including EDITED comment & multiSelect!) & zero page errors
      const finalRec = hub.store.get(rec.id);
      assert.equal(finalRec?.status, "completed");
      assert.equal(finalRec?.feedback?.questions[0].status, "answered");
      assert.equal(finalRec?.feedback?.questions[1].status, "answered");
      assert.equal(finalRec?.feedback?.questions[1].selected.length, 2);
      assert.equal(finalRec?.feedback?.questions[2].status, "unresolved");
      assert.equal(finalRec?.feedback?.annotations.length, 2);
      assert.ok(
        finalRec?.feedback?.annotations.some((a) => a.comment === "Edited inline comment!"),
        "Edited inline comment must survive reload and submit",
      );
      assert.equal(finalRec?.feedback?.notes[0], "End-to-end Playwright note.");
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);

      // 11. Two-page concurrent draft merge: Tab A's displayed selection must stay synced with merged server state!
      const rec2 = hub.store.create(extractedDemo.spec, {
        sessionId: "e2e-multi",
        harness: "pi",
        attachments: extractedDemo.attachments,
      });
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

      // 12. Visual Markup Editor (Image + Mermaid) & Context-Rooted Element Commenting E2E!
      const tinyPngBase64 =
        "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAQklEQVR42u3PQQ0AAAwCoNm/9HI83BLk2gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwN4GD4AAAQ+kK6kAAAAASUVORK5CYII=";
      const visualSpec = {
        title: "Visual Markup & Element Comments",
        goal: "Verify image markup, Mermaid node snap, baked PNG export, and element gutter comments.",
        chunks: [
          {
            title: "Design Review",
            mainPoint: "Inspect both the diagram and the mock screenshot below.",
            keyPoints: ["First bullet item to comment on"],
            details:
              "### Architecture\n\n![Mockup screenshot](__BRIEFING_MEDIA__/abcdef0123456789.png)\n\n```mermaid\nflowchart LR\n  Client[Browser SPA] -->|SSE| Hub[Local Hub]\n```\n\n```typescript\nconst ok = true;\n```",
          },
        ],
      };
      const rec3 = hub.store.create(visualSpec, {
        sessionId: "e2e-visual",
        harness: "pi",
        attachments: [{ name: "abcdef0123456789.png", mime: "image/png", base64: tinyPngBase64 }],
      });
      const vPage = await context.newPage();
      const vErrors: string[] = [];
      vPage.on("pageerror", (err: Error) => vErrors.push(err.message));
      await vPage.goto(`${hub.meta.origin}/briefing/${rec3.id}`, { waitUntil: "networkidle" });
      await vPage.waitForSelector(".diagram-wrap svg", { timeout: 10_000 });
      await vPage.waitForSelector(".image-markup-wrap img");

      // 12a. Mark up the local image with a Box + comment and save baked PNG
      await vPage.click(".image-markup-wrap .markup-open-btn");
      await vPage.waitForSelector("#markup-modal:not(.hidden)");
      await vPage.click("#markup-toolbar button[data-tool='box']");
      const imgStage = await vPage.locator(".markup-stage-inner").boundingBox();
      assert.ok(imgStage, "Image markup stage must have bounding box");
      await vPage.mouse.move(imgStage.x + imgStage.width * 0.2, imgStage.y + imgStage.height * 0.2);
      await vPage.mouse.down();
      await vPage.mouse.move(imgStage.x + imgStage.width * 0.7, imgStage.y + imgStage.height * 0.7);
      await vPage.mouse.up();
      await vPage.waitForSelector(".markup-rail-textarea");
      await vPage.fill(".markup-rail-textarea", "Tighten spacing inside this card");
      await vPage.click("#btn-markup-save");
      await vPage.waitForSelector("#markup-modal", { state: "hidden" });
      const imgBadge = await vPage
        .locator(".image-markup-wrap .markup-count-badge")
        .getAttribute("data-label");
      assert.equal(imgBadge, "1 markup");
      // Verify zero text nodes inside .media-action-bar (text offsets remain completely clean)
      const imgActionText = await vPage.textContent(".image-markup-wrap .media-action-bar");
      assert.equal((imgActionText ?? "").trim(), "");

      // 12b. Mark up the Mermaid diagram: snap BOTH a Node AND an Edge, test modal keyboard isolation, save baked PNG!
      await vPage.click(".diagram-wrap .markup-open-btn");
      await vPage.waitForSelector("#markup-modal:not(.hidden)");
      await vPage.waitForSelector(".markup-base-svg-host svg g.node");
      // ArrowRight while modal is open must NOT advance underlying briefing!
      await vPage.keyboard.press("ArrowRight");
      assert.equal(await vPage.textContent("#progress-label"), "Step 1 of 1");

      const nodeBox = await vPage
        .locator(".markup-base-svg-host svg g.node >> nth=0")
        .boundingBox();
      assert.ok(nodeBox, "Mermaid node must have bounding box");
      await vPage.mouse.click(nodeBox.x + nodeBox.width / 2, nodeBox.y + nodeBox.height / 2);
      await vPage.waitForSelector(".markup-rail-textarea");
      // Verify pin badge aligns tightly with the clicked Mermaid node center (same coordinate system!)
      const pinBox = await vPage.locator(".markup-pin-badge >> nth=0").boundingBox();
      assert.ok(pinBox, "Rendered pin badge must have bounding box");
      const nodeCx = nodeBox.x + nodeBox.width / 2;
      const nodeCy = nodeBox.y + nodeBox.height / 2;
      const pinCx = pinBox.x + pinBox.width / 2;
      const pinCy = pinBox.y + pinBox.height / 2;
      assert.ok(
        Math.abs(pinCx - nodeCx) <= 5 && Math.abs(pinCy - nodeCy) <= 5,
        `Pin center (${pinCx},${pinCy}) diverged from Mermaid node center (${nodeCx},${nodeCy})`,
      );
      await vPage.fill(".markup-rail-textarea", "Add SSE reconnect indicator here");

      // Also click the Mermaid edge label/path to test semantic mermaid-edge snap!
      const edgeBox = await vPage
        .locator(".markup-base-svg-host svg g.edgeLabel >> nth=0")
        .boundingBox();
      assert.ok(edgeBox, "Mermaid edge label must have bounding box");
      await vPage.mouse.click(edgeBox.x + edgeBox.width / 2, edgeBox.y + edgeBox.height / 2);
      await vPage.fill(".markup-rail-textarea >> nth=1", "Encrypt SSE stream");

      await vPage.click("#btn-markup-save");
      await vPage.waitForSelector("#markup-modal", { state: "hidden" });
      const mmdBadge = await vPage
        .locator(".diagram-wrap .markup-count-badge")
        .getAttribute("data-label");
      assert.equal(mmdBadge, "2 markups");

      // 12c. Code-block gutter button must be visibly clickable outside scrolling <pre>, and multi-comment block thread must allow editing first & deleting second!
      const codeBtnBox = await vPage.locator(".code-block-wrap > .block-comment-btn").boundingBox();
      assert.ok(
        codeBtnBox && codeBtnBox.width > 10,
        "Code-block gutter button must be visible and unclipped",
      );
      await vPage.click(".code-block-wrap > .block-comment-btn");
      await vPage.waitForSelector("#comment-popover:not(.hidden) textarea");
      await vPage.fill("#comment-popover textarea", "Comment 1 on code block");
      await vPage.click("#comment-popover .primary-btn");
      await vPage.waitForSelector(".code-block-wrap.has-block-comment");

      // Add a SECOND comment to the same code block via '+ Add'
      await vPage.click(".code-block-wrap > .block-comment-btn");
      await vPage.waitForSelector("#comment-popover:not(.hidden) button:has-text('+ Add')");
      await vPage.click("#comment-popover button:has-text('+ Add')");
      await vPage.waitForSelector("#comment-popover:not(.hidden) textarea");
      await vPage.fill("#comment-popover textarea", "Comment 2 on code block");
      await vPage.click("#comment-popover .primary-btn");
      assert.equal(
        await vPage.locator(".code-block-wrap > .block-comment-btn").getAttribute("data-label"),
        "2",
      );

      // Open block thread -> edit first comment, delete second comment!
      await vPage.click(".code-block-wrap > .block-comment-btn");
      await vPage.waitForSelector("#comment-popover .comment-ref-item");
      await vPage.click("#comment-popover .comment-ref-item >> nth=0 >> button:has-text('Edit')");
      await vPage.waitForSelector("#comment-popover textarea");
      await vPage.fill("#comment-popover textarea", "Comment 1 edited!");
      await vPage.click("#comment-popover .primary-btn");

      await vPage.click(".code-block-wrap > .block-comment-btn");
      await vPage.waitForSelector("#comment-popover .comment-ref-item");
      await vPage.click("#comment-popover .comment-ref-item >> nth=1 >> button:has-text('Delete')");
      await vPage.click(
        "#comment-popover .comment-ref-item >> nth=1 >> button:has-text('Confirm delete')",
      );

      // 12d. Wait for draft save, reload page, confirm markups & edited code-block comment persist!
      await vPage.waitForFunction(
        () => document.getElementById("sync-status")?.textContent === "Saved",
      );
      await vPage.reload({ waitUntil: "networkidle" });
      await vPage.waitForSelector(".code-block-wrap.has-block-comment");
      assert.equal(
        await vPage.locator(".image-markup-wrap .markup-count-badge").getAttribute("data-label"),
        "1 markup",
      );
      assert.equal(
        await vPage.locator(".diagram-wrap .markup-count-badge").getAttribute("data-label"),
        "2 markups",
      );

      // 12e. Multi-tab submit reconciliation: open Tab 2 already on Review BEFORE a new note is added on Tab 1,
      // then submit from Tab 2 -> both markups & Tab 1's note MUST be preserved in final submission!
      const vTab2 = await context.newPage();
      await vTab2.goto(`${hub.meta.origin}/briefing/${rec3.id}`, { waitUntil: "networkidle" });
      await vTab2.click("#btn-next");
      await vTab2.waitForSelector(".review-markup-thumb");
      const thumbCount = await vTab2.locator(".review-markup-thumb").count();
      assert.equal(
        thumbCount,
        2,
        "Both image and Mermaid annotated PNG thumbnails must render on Review",
      );

      // Add a note on Tab 1 and wait for Saved while Tab 2 sits idle on Review
      await vPage.click("#btn-sidebar");
      const hiddenV = await vPage.locator("#sidebar.hidden").count();
      if (hiddenV > 0) await vPage.click("#btn-sidebar");
      await vPage.click("#tab-notes");
      await vPage.fill("#note-input", "Note added in Tab 1 before Tab 2 submits");
      await vPage.click("#btn-add-note");
      await vPage.waitForFunction(
        () => document.getElementById("sync-status")?.textContent === "Saved",
      );

      // Submit from Tab 2 -> reconciles latest server draft first!
      await vTab2.click(".review-actions .primary-btn");
      await vTab2.waitForSelector("#status-banner:not(.hidden)");

      const finalVisual = hub.store.get(rec3.id);
      assert.equal(finalVisual?.status, "completed");
      const visualFeedback = finalVisual?.feedback;
      assert.ok(visualFeedback, "Visual feedback must exist");
      assert.equal(visualFeedback.visualMarkups?.length, 2);
      const imgMarkup = visualFeedback.visualMarkups?.find((m) => m.mediaKind === "image");
      const mmdMarkup = visualFeedback.visualMarkups?.find((m) => m.mediaKind === "mermaid");
      assert.ok(imgMarkup?.annotatedImagePath, "Image markup must have verified on-disk PNG");
      assert.ok(mmdMarkup?.annotatedImagePath, "Mermaid markup must have verified on-disk PNG");
      // Verify baked Mermaid PNG is a real non-trivial image (>2KB, not blank)
      const mmdPngBytes = readFileSync(mmdMarkup.annotatedImagePath);
      assert.ok(
        mmdPngBytes.length > 2_000,
        `Expected non-blank Mermaid PNG (>2KB), got ${mmdPngBytes.length} bytes`,
      );
      assert.equal(imgMarkup.items[0].kind, "box");
      assert.equal(imgMarkup.items[0].comment, "Tighten spacing inside this card");
      assert.equal(mmdMarkup.items[0].kind, "mermaid-node");
      assert.ok(mmdMarkup.items[0].nodeLabel, "Mermaid node snap must capture nodeLabel");
      assert.equal(mmdMarkup.items[1].kind, "mermaid-edge");
      assert.equal(mmdMarkup.items[1].comment, "Encrypt SSE stream");
      assert.equal(visualFeedback.annotations.length, 1);
      assert.equal(visualFeedback.annotations[0].comment, "Comment 1 edited!");
      assert.equal(visualFeedback.annotations[0].context?.targetMode, "element");
      assert.equal(visualFeedback.annotations[0].context?.elementKind, "code-block");
      assert.ok(
        visualFeedback.notes.includes("Note added in Tab 1 before Tab 2 submits"),
        "Submitting from stale Review tab must reconcile latest server draft",
      );
      assert.deepEqual(vErrors, [], `Unexpected visual page errors: ${vErrors.join("; ")}`);

      // 13. Interactive Decision Tree E2E: live SVG graph, static branch, busy modal + LLM expansion, backtrack & fork, reload, and submit!
      const treePage = await context.newPage();
      const treeErrors: string[] = [];
      treePage.on("pageerror", (err: Error) => treeErrors.push(err.message));

      // Connect a mock SSE responder for session "e2e-tree" so dynamic expansion exercises the real modal busy dialog!
      const { HubClient } = await import("../src/hub-client.ts");
      const { loadConfig } = await import("../src/config.ts");
      const treeCfg = loadConfig({
        stateDir,
        hubUrl: hub.meta.origin,
        openBrowser: false,
        env: {},
      });
      const treeClient = new HubClient(treeCfg);
      let llmRound = 0;
      let sseReady = false;
      let cancelledByBrowser = false;
      const stopTreeSse = treeClient.subscribeEvents("e2e-tree", () => {}, {
        onReady: () => {
          sseReady = true;
        },
        onTreeExpandCancel: () => {
          cancelledByBrowser = true;
        },
        onTreeExpandRequest: (req) => {
          llmRound += 1;
          const round = llmRound;
          // Round 2 deliberately exceeds the 450ms autosave debounce (650ms) to prove autosave never collides!
          const delayMs = round === 1 ? 350 : round === 2 ? 650 : 120;
          setTimeout(() => {
            void treeClient
              .replyTreeExpand(req.briefingId, req.requestId, {
                ok: true,
                decisionSummary: `LLM summary #${round}`,
                synthesis: `Live synthesis after round ${round}`,
                done: false,
                nextNode: {
                  title: `Dynamic Level ${round}`,
                  question: `Dynamic follow-up #${round} based on ${req.answer || req.selected.join(", ")}?`,
                  options: [
                    { label: `Dynamic A${round}`, recommended: true },
                    { label: `Dynamic B${round}` },
                  ],
                },
              })
              .catch(() => {});
          }, delayMs);
        },
      });

      try {
        const sseDeadline = Date.now() + 2_000;
        while (!sseReady && Date.now() < sseDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(sseReady, true, "Tree SSE client should connect");

        const treeRec = hub.store.create(extractedDemo.spec, {
          sessionId: "e2e-tree",
          harness: "pi",
          attachments: extractedDemo.attachments,
        });
        await treePage.goto(`${hub.meta.origin}/briefing/${treeRec.id}`, {
          waitUntil: "networkidle",
        });

        // Jump directly to Decision Tree step from Outline
        await treePage.click(".outline-item:has-text('Interactive Rollout Brainstorm')");
        await treePage.waitForSelector(".tree-graph-svg g.tree-node");
        assert.equal(await treePage.locator(".tree-graph-svg g.tree-node").count(), 1);

        // 13a. Failed preparatory PUT (HTTP 500) must block expansion and preserve dirty cache across reload!
        await treePage.route(/\/draft$/, async (route) => {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "injected failure" }),
          });
        });
        await treePage.click(".tree-active-card .option-card >> nth=0");
        await treePage.click(".tree-expand-btn");
        await treePage.waitForSelector(".tree-notice");
        // Must NOT have expanded past 1 node while draft sync failed
        assert.equal(await treePage.locator(".tree-graph-svg g.tree-node").count(), 1);
        await treePage.unroute(/\/draft$/);
        // Reload restores dirty localStorage cache so the selected option survived!
        await treePage.reload({ waitUntil: "networkidle" });
        await treePage.waitForSelector(".tree-active-card .option-card.selected");

        // 13b. Static hybrid option on root -> expands canary-gate immediately (2 nodes)
        await treePage.click(".tree-expand-btn");
        await treePage.waitForFunction(
          () => document.querySelectorAll(".tree-graph-svg g.tree-node").length === 2,
        );

        // 13b. Dynamic LLM pass -> assert blocking modal (#tree-busy-modal) IS visible, background is inert,
        // and Cancel aborts the request while preserving the user's typed answer!
        await treePage.click(".tree-active-card .option-card >> nth=0");
        await treePage.fill(".tree-answer-textarea", "Strict p99 budget for search-idx");
        await treePage.click(".tree-expand-btn");
        await treePage.waitForSelector("#tree-busy-modal:not(.hidden)");
        const workspaceInert = await treePage.evaluate(() =>
          Boolean(
            (document.querySelector(".workspace") as HTMLElement & { inert?: boolean })?.inert,
          ),
        );
        assert.equal(
          workspaceInert,
          true,
          "Background workspace must be inert while busy modal is open",
        );
        await treePage.click("#btn-tree-busy-cancel");
        await treePage.waitForSelector("#tree-busy-modal", { state: "hidden" });
        const cancelDeadline = Date.now() + 2_000;
        while (!cancelledByBrowser && Date.now() < cancelDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(
          cancelledByBrowser,
          true,
          "Cancel button must notify Pi via tree_expand_cancel",
        );
        // Focus must be cleanly restored to the active decision card control after modal cancel + rerender
        const focusedClass = await treePage.evaluate(() => document.activeElement?.className ?? "");
        assert.match(focusedClass, /tree-expand-btn|tree-answer-textarea/);
        // User's typed answer must STILL be preserved in the textarea after cancelling!
        const preservedText = await treePage.evaluate(
          () =>
            (document.querySelector(".tree-answer-textarea") as HTMLTextAreaElement | null)
              ?.value ?? "",
        );
        assert.equal(preservedText, "Strict p99 budget for search-idx");

        // Now expand cleanly (round 2) -> adds 3rd node + synthesis banner!
        await treePage.click(".tree-expand-btn");
        await treePage.waitForFunction(
          () => document.querySelectorAll(".tree-graph-svg g.tree-node").length === 3,
        );
        await treePage.waitForSelector(".tree-synthesis-banner");

        // 13c. Backtrack to root in SVG graph, FORK a second branch -> 4 nodes total!
        await treePage.click(".tree-graph-svg g.tree-node[data-tree-node-id='root']");
        await treePage.waitForSelector(".tree-expand-btn:has-text('Fork new branch')");
        await treePage.click(".tree-active-card .option-card >> nth=1");
        await treePage.fill(".tree-answer-textarea", "Explore EU-West 24h bake fork");
        await treePage.click(".tree-expand-btn");
        await treePage.waitForFunction(
          () => document.querySelectorAll(".tree-graph-svg g.tree-node").length === 4,
        );

        // 13d. Revisit branch 1 (canary-gate), test save-only with delayed POST + newer typing surviving autosave & reload!
        await treePage.click(".tree-graph-svg g.tree-node[data-tree-node-id='canary-gate']");
        await treePage.waitForFunction(
          () => document.getElementById("sync-status")?.textContent === "Saved",
        );
        await treePage.route(/\/tree\/expand$/, async (route) => {
          await new Promise((r) => setTimeout(r, 200));
          await route.continue();
        });
        await treePage.click(".tree-active-card button:has-text('Save answer only')");
        await treePage.fill(".tree-answer-textarea", "Typed while save-only POST was in flight");
        await treePage.waitForFunction(
          () => document.getElementById("sync-status")?.textContent === "Saved",
        );
        await treePage.unroute(/\/tree\/expand$/);
        await treePage.reload({ waitUntil: "networkidle" });
        await treePage.waitForSelector(".tree-graph-svg g.tree-node");
        assert.equal(await treePage.locator(".tree-graph-svg g.tree-node").count(), 4);
        const survivedSaveOnly = await treePage.evaluate(
          () =>
            (document.querySelector(".tree-answer-textarea") as HTMLTextAreaElement | null)
              ?.value ?? "",
        );
        assert.equal(
          survivedSaveOnly,
          "Typed while save-only POST was in flight",
          "Newer text typed during delayed save-only POST must survive autosave and reload",
        );

        // 13e. Advance to Review & Submit -> Decision Tree summary renders and submits cleanly!
        await treePage.click("#btn-next");
        await treePage.waitForSelector(".review-actions .primary-btn");
        await treePage.click(".review-actions .primary-btn");
        const treeDone = await treePage.locator("#status-banner:not(.hidden)").count();
        if (treeDone === 0) {
          const enabledSub = await treePage
            .locator(".review-actions .primary-btn:not([disabled])")
            .count();
          if (enabledSub > 0) await treePage.click(".review-actions .primary-btn");
        }
        await treePage.waitForSelector("#status-banner:not(.hidden)");

        const savedTreeRec = hub.store.get(treeRec.id);
        assert.equal(savedTreeRec?.status, "completed");
        assert.ok(savedTreeRec?.feedback?.decisionTree, "DecisionTree feedback must be stored");
        assert.equal(savedTreeRec.feedback.decisionTree.exploredNodes.length, 4);
        assert.deepEqual(
          savedTreeRec.feedback.decisionTree.activePath[0].selected,
          ["Fastest safe canary"],
          "Revisiting branch 1 must preserve branch 1's original root decision!",
        );
        assert.deepEqual(treeErrors, [], `Unexpected tree page errors: ${treeErrors.join("; ")}`);
      } finally {
        stopTreeSse();
      }

      await context.close();
    } finally {
      await browser?.close();
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
