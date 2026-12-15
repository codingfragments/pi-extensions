/**
 * Embedded contextual feedback loop in the browser:
 * - Header button & Cmd/Ctrl+Shift+F open the capture modal with auto-captured screen context
 * - Screenshot upload (and server Playwright snapshot) + save updates header open-count badge
 * - #/feedback backlog screen: filter by status/kind/project, triage Approve -> Start -> Shipped,
 *   resolution note, screenshot lightbox, Copy Approved Markdown, delete with danger dialog
 * - Zero horizontal overflow at 1400 px and 900 px in Macchiato and Latte
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { seedPanelProject } from "./helpers/panel-seed.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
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

test(
  "embedded feedback: capture modal, screenshot upload, backlog triage, lightbox, and responsive layout",
  { skip: !browserType && "needs Playwright Chromium", timeout: 150_000 },
  async () => {
    process.env.DEMO_REC_NO_OPEN = "1";
    const seed = seedPanelProject();
    const shotFile = path.join(seed.root, "sample.png");
    fs.writeFileSync(shotFile, PNG_1X1);

    const rt = new Runtime(
      () => ({
        ...resolveConfig({ env: { DEMO_REC_CONFIG: path.join(seed.root, "none.json") } }),
        root: seed.root,
        panelPort: 0,
      }),
      {
        sendUserMessage: () => undefined,
        sendMessage: () => undefined,
        appendEntry: () => undefined,
      } as never,
    );
    rt.setActiveProject(seed.slug);
    const panel = await rt.ensurePanel();
    const browser = await (browserType as NonNullable<typeof browserType>).launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));

      // Stub clipboard so Copy Approved works headlessly
      await page.addInitScript(`(() => {
        let lastCopied = "";
        Object.defineProperty(window, "__lastCopied", { get: () => lastCopied });
        Object.defineProperty(navigator, "clipboard", {
          value: {
            writeText: async (text) => {
              lastCopied = text;
            },
          },
          configurable: true,
        });
      })()`);

      await page.goto(`${panel.url}#/storyboard`);
      await page.waitForSelector("[data-act=feedback]");

      // Open capture modal via Cmd/Ctrl+Shift+F shortcut
      await page.keyboard.press("Control+Shift+F");
      await page.waitForSelector("[data-feedback-modal]");
      const ctxText = await page.locator(".ds-fb-ctx").innerText();
      assert.match(ctxText, /#\/storyboard/);
      assert.match(ctxText, /project:keycraft/);

      // Fill kind=bug, priority=high, title, notes, and attach screenshot via file input
      await page.click("[data-fb-kind=bug]");
      await page.click("[data-fb-priority=high]");
      await page.fill("[data-fb-title]", "Scene preview flickers when stepping fast");
      await page.fill("[data-fb-notes]", "Reproduced pressing ] three times quickly.");
      await page.setInputFiles("[data-fb-file]", shotFile);
      await page.waitForSelector(".ds-fb-preview img");

      // Save
      await page.click("[data-act=feedback-save]");
      await page.waitForSelector("[data-feedback-modal]", { state: "detached" });

      // Header badge now shows 1 open item
      await page.waitForSelector("[data-act=feedback] .ds-fb-dot");
      assert.equal(await page.locator("[data-act=feedback] .ds-fb-dot").innerText(), "1");

      // Open modal via header button and jump to Backlog
      await page.click("[data-act=feedback]");
      await page.waitForSelector("[data-act=open-feedback-backlog]");
      await page.click("[data-act=open-feedback-backlog]");
      await page.waitForSelector("[data-screen=feedback]");

      // New tab shows item #1
      await page.waitForSelector("[data-fb-item='1']");
      const card = page.locator("[data-fb-item='1']");
      assert.match(await card.innerText(), /Scene preview flickers when stepping fast/);
      assert.match(await card.innerText(), /project:keycraft/);

      // Open screenshot lightbox and close with Escape
      await card.locator("[data-act=fb-view-shot]").click();
      await page.waitForSelector(".ds-fb-lightbox img");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".ds-fb-lightbox", { state: "detached" });

      // Expand details and add resolution note
      await card.locator("[data-act=fb-toggle-details]").click();
      await page.waitForSelector(".ds-fb-json");
      await card.locator("[data-act=fb-res-add]").click();
      await card.locator("[data-fb-res-input]").fill("Track in PR #192");
      await card.locator("[data-act=fb-res-save]").click();
      await page.waitForSelector(".ds-fb-res-row");
      assert.match(await card.innerText(), /Track in PR #192/);

      // Triage: Approve -> switch to Approved tab -> Copy Approved for Agent
      await card.locator("[data-act=fb-approve]").click();
      await page.click("[data-fb-status-tab=approved]");
      await page.waitForSelector("[data-fb-item='1'][data-fb-status=approved]");

      await page.click("[data-act=fb-copy-approved]");
      await page.waitForFunction("window.__lastCopied.length > 0");
      const copied = (await page.evaluate("window.__lastCopied")) as string;
      assert.match(copied, /#1 \[bug · high · approved\] Scene preview flickers/);
      assert.match(copied, /Track in PR #192/);

      // Start -> Shipped
      await page.locator("[data-fb-item='1'] [data-act=fb-start]").click();
      await page.click("[data-fb-status-tab=in_progress]");
      await page.waitForSelector("[data-fb-item='1'][data-fb-status=in_progress]");
      await page.locator("[data-fb-item='1'] [data-act=fb-shipped]").click();
      await page.click("[data-fb-status-tab=shipped]");
      await page.waitForSelector("[data-fb-item='1'][data-fb-status=shipped]");

      // Check layout & zero horizontal overflow at 1400 px and 900 px in Macchiato & Latte
      for (const width of [1400, 900]) {
        await page.setViewportSize({ width, height: 900 });
        for (const theme of ["macchiato", "latte"]) {
          await page.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
          const overflow = (await page.evaluate(
            "document.documentElement.scrollWidth > document.documentElement.clientWidth",
          )) as boolean;
          assert.equal(overflow, false, `no horizontal overflow at ${width}px (${theme})`);
        }
      }

      // Delete via danger confirm dialog
      await page.locator("[data-fb-item='1'] [data-act=fb-delete]").click();
      await page.waitForSelector(".modal.dialog.danger");
      await page.click(".modal.dialog [data-confirm]");
      await page.waitForSelector("[data-fb-item='1']", { state: "detached" });

      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await rt.shutdown();
      fs.rmSync(seed.root, { recursive: true, force: true });
    }
  },
);
