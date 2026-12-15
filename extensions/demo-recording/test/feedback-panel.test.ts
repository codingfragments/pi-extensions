/**
 * Embedded contextual feedback loop in the browser:
 * - Real sequential typing in capture modal retains focus on every keystroke (Modal focus regression)
 * - Header button & Cmd/Ctrl+Shift+F open modal with auto-captured screen context
 * - Screenshot upload, Playwright server-side route snapshot, Escape cleanup, and in-flight cancel cleanup
 * - Cmd/Ctrl+Enter keyboard submit + double-press deduplication
 * - Delayed /api/state hydration and filter-switch during delayed mutation
 * - #/feedback backlog screen: filter by status/kind/project, Approve -> Start -> Shipped / Dismiss,
 *   resolution note, screenshot lightbox, Copy Approved Markdown, delete with danger dialog
 * - Zero horizontal overflow at 1400 px and 900 px in Macchiato and Latte (including long routes)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { feedbackShotsDir, listFeedback } from "../src/feedback/store.ts";
import { feedbackRoutes } from "../src/panel/feedback-routes.ts";
import { startPanel } from "../src/panel/server.ts";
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
  "embedded feedback: sequential typing focus, upload, triage, filters, lightbox, and responsive long-route layout",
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

      await page.goto(
        `${panel.url}#/storyboard/v1/01-very-long-scene-identifier-with-query-parameters-for-wrapping-check`,
      );
      await page.waitForFunction("window.__panelUp === true && window.__panelStateReady === true");

      // Open capture modal via Cmd/Ctrl+Shift+F shortcut
      await page.keyboard.press("Control+Shift+F");
      await page.waitForSelector("[data-feedback-modal]");
      const ctxText = await page.locator(".ds-fb-ctx").innerText();
      assert.match(ctxText, /#\/storyboard\/v1/);
      assert.match(ctxText, /project:keycraft/);

      // Regression (Blocker #1): sequential typing must NOT lose focus from title or notes
      await page.locator("[data-fb-title]").click();
      await page.keyboard.type("Scene preview flickers", { delay: 10 });
      assert.equal(
        await page.evaluate("document.activeElement?.hasAttribute('data-fb-title')"),
        true,
        "title input keeps focus while typing sequentially",
      );
      assert.equal(await page.locator("[data-fb-title]").inputValue(), "Scene preview flickers");

      await page.locator("[data-fb-notes]").click();
      await page.keyboard.type("Pressed ] three times.", { delay: 10 });
      assert.equal(
        await page.evaluate("document.activeElement?.hasAttribute('data-fb-notes')"),
        true,
        "notes textarea keeps focus while typing sequentially",
      );
      assert.equal(await page.locator("[data-fb-notes]").inputValue(), "Pressed ] three times.");

      // Check capture modal has zero horizontal overflow at 900px even with a long route chip
      await page.setViewportSize({ width: 900, height: 900 });
      assert.equal(
        await page.evaluate(
          "document.documentElement.scrollWidth > document.documentElement.clientWidth",
        ),
        false,
        "capture modal with long route chip does not overflow at 900px",
      );
      await page.setViewportSize({ width: 1400, height: 900 });

      // Pick kind=bug, priority=high, attach screenshot via file input, and save
      await page.click("[data-fb-kind=bug]");
      await page.click("[data-fb-priority=high]");
      await page.setInputFiles("[data-fb-file]", shotFile);
      await page.waitForSelector(".ds-fb-preview img");
      await page.click("[data-act=feedback-save]");
      await page.waitForSelector("[data-feedback-modal]", { state: "detached" });

      // Header badge shows 1 open item
      await page.waitForSelector("[data-act=feedback] .ds-fb-dot");
      assert.equal(await page.locator("[data-act=feedback] .ds-fb-dot").innerText(), "1");

      // Create a second item (polish) via header button + Cmd/Ctrl+Enter keyboard submit (rapid double-press dedupe)
      await page.click("[data-act=feedback]");
      await page.waitForSelector("[data-feedback-modal]");
      await page.click("[data-fb-kind=polish]");
      await page.locator("[data-fb-title]").click();
      await page.keyboard.type("Tighten footer padding");
      await Promise.all([
        page.keyboard.press("Control+Enter"),
        page.keyboard.press("Control+Enter"),
      ]);
      await page.waitForSelector("[data-feedback-modal]", { state: "detached" });
      assert.equal(listFeedback(seed.root).length, 2, "double Ctrl+Enter creates only one item");

      // Jump to Backlog from modal
      await page.click("[data-act=feedback]");
      await page.waitForSelector("[data-act=open-feedback-backlog]");
      await page.click("[data-act=open-feedback-backlog]");
      await page.waitForSelector("[data-screen=feedback]");

      // Filter by kind=bug and project=keycraft
      await page.waitForSelector("[data-fb-item='1']");
      await page.waitForSelector("[data-fb-item='2']");
      await page.click("[data-fb-kind-filter=bug]");
      await page.waitForSelector("[data-fb-item='2']", { state: "detached" });
      assert.equal(await page.locator("[data-fb-item='1']").count(), 1);
      await page.selectOption("[data-fb-project-filter]", "keycraft");
      assert.equal(await page.locator("[data-fb-item='1']").count(), 1);
      await page.click("[data-fb-kind-filter=all]");
      await page.waitForSelector("[data-fb-item='2']");

      // Dismiss item #2
      await page.locator("[data-fb-item='2'] [data-act=fb-dismiss]").click();
      await page.waitForSelector("[data-fb-item='2']", { state: "detached" });
      await page.click("[data-fb-status-tab=dismissed]");
      await page.waitForSelector("[data-fb-item='2'][data-fb-status=dismissed]");
      await page.click("[data-fb-status-tab=new]");
      await page.waitForSelector("[data-fb-item='1']");

      const card = page.locator("[data-fb-item='1']");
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

      // Triage: Approve -> Approved tab -> Copy Approved for Agent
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

      // Check backlog layout & zero horizontal overflow at 1400 px and 900 px in Macchiato & Latte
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

test(
  "embedded feedback regressions: Playwright snapshot + Escape cleanup, in-flight cancel cleanup, delayed state, and tab switch during delayed mutation",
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

      // 1. Delayed /api/state: open capture immediately while /api/state is still pending, then save
      let delayStateOnce = true;
      await page.route("**/api/state", async (route) => {
        if (delayStateOnce) {
          delayStateOnce = false;
          await new Promise((r) => setTimeout(r, 350));
        }
        await route.continue();
      });

      await page.goto(`${panel.url}#/project`);
      await page.waitForSelector("[data-act=feedback]");
      await page.click("[data-act=feedback]");
      await page.waitForSelector("[data-feedback-modal]");
      // Wait for state hydration chip to resolve to project:keycraft
      await page.waitForFunction(
        "document.querySelector('.ds-fb-ctx')?.textContent?.includes('project:keycraft')",
      );
      await page.locator("[data-fb-title]").click();
      await page.keyboard.type("Delayed state item");
      await page.click("[data-act=feedback-save]");
      await page.waitForSelector("[data-feedback-modal]", { state: "detached" });
      assert.equal(listFeedback(seed.root)[0]?.project, "keycraft");

      // 2. Playwright server-side "Snapshot route" renders a settled PNG preview, and Escape cleans it up + restores opener focus
      await page.click("[data-act=feedback]");
      await page.waitForSelector("[data-act=fb-snapshot-route]");
      await page.click("[data-act=fb-snapshot-route]");
      await page.waitForSelector(".ds-fb-preview img", { timeout: 25_000 });
      const shotsDir = feedbackShotsDir(seed.root);
      const shotFiles = fs.readdirSync(shotsDir);
      assert.equal(shotFiles.length, 1, "snapshot created one PNG on disk");
      const snapBytes = fs.statSync(path.join(shotsDir, shotFiles[0] as string)).size;
      assert.ok(snapBytes > 5_000, `snapshot PNG has real rendered content (${snapBytes} B)`);
      assert.equal(
        await page.evaluate("window.__panelPendingApis ?? 0"),
        0,
        "all panel API fetches settled",
      );
      await page.keyboard.press("Escape");
      await page.waitForSelector("[data-feedback-modal]", { state: "detached" });
      assert.equal(
        await page.evaluate("document.activeElement?.dataset?.act"),
        "feedback",
        "Escape restores focus to the header feedback button",
      );
      await page.waitForTimeout(150);
      assert.equal(fs.readdirSync(shotsDir).length, 0, "Escape cleaned up unsaved snapshot file");

      // 2b. Tab / Shift+Tab focus trap stays inside visible dialog controls even while Save is pending (hidden file input excluded)
      let delayCreateOnce = true;
      await page.route("**/api/feedback-create", async (route) => {
        if (delayCreateOnce) {
          delayCreateOnce = false;
          await new Promise((r) => setTimeout(r, 450));
        }
        await route.continue();
      });
      await page.click("[data-act=feedback]");
      await page.waitForSelector("[data-feedback-modal]");
      await page.locator("[data-fb-title]").click();
      await page.keyboard.type("Tab trap check");
      await page.click("[data-act=feedback-save]");
      // While save is pending, footer and screenshot buttons are disabled; Tab & Shift+Tab must stay in visible dialog controls
      await page.locator("[data-fb-notes]").focus();
      await page.keyboard.press("Tab");
      const afterForwardTab = (await page.evaluate(`(() => {
        const el = document.activeElement;
        const inModal = Boolean(el?.closest(".modal"));
        const hidden = Boolean(el?.closest("[hidden]") || el?.hasAttribute("hidden"));
        return { inModal, hidden };
      })()`)) as { inModal: boolean; hidden: boolean };
      assert.equal(afterForwardTab.inModal, true, "forward Tab stays inside modal during save");
      assert.equal(afterForwardTab.hidden, false, "forward Tab never lands on hidden file input");
      await page.keyboard.press("Shift+Tab");
      const afterReverseTab = (await page.evaluate(`(() => {
        const el = document.activeElement;
        const inModal = Boolean(el?.closest(".modal"));
        const hidden = Boolean(el?.closest("[hidden]") || el?.hasAttribute("hidden"));
        return { inModal, hidden };
      })()`)) as { inModal: boolean; hidden: boolean };
      assert.equal(
        afterReverseTab.inModal,
        true,
        "reverse Shift+Tab stays inside modal during save",
      );
      assert.equal(
        afterReverseTab.hidden,
        false,
        "reverse Shift+Tab never lands on hidden file input",
      );
      await page.waitForSelector("[data-feedback-modal]", { state: "detached" });

      // 3. Cancel during an in-flight delayed screenshot upload discards the late-arriving shot
      let delayShotOnce = true;
      await page.route("**/api/feedback-shot", async (route) => {
        if (delayShotOnce) {
          delayShotOnce = false;
          await new Promise((r) => setTimeout(r, 350));
        }
        await route.continue();
      });
      await page.click("[data-act=feedback]");
      await page.waitForSelector("[data-feedback-modal]");
      await page.setInputFiles("[data-fb-file]", shotFile);
      await page.waitForTimeout(50);
      await page.keyboard.press("Escape");
      await page.waitForSelector("[data-feedback-modal]", { state: "detached" });
      // Wait past the delayed upload + subsequent discard roundtrip
      await page.waitForTimeout(600);
      assert.equal(
        fs.readdirSync(shotsDir).length,
        0,
        "late screenshot from cancelled upload was discarded cleanly",
      );

      // 4. Filter switch during a delayed approval POST still displays the Approved item cleanly
      let delayUpdateOnce = true;
      await page.route("**/api/feedback-update", async (route) => {
        if (delayUpdateOnce) {
          delayUpdateOnce = false;
          await new Promise((r) => setTimeout(r, 300));
        }
        await route.continue();
      });
      await page.goto(`${panel.url}#/feedback`);
      await page.waitForSelector("[data-fb-item='1']");
      await page.locator("[data-fb-item='1'] [data-act=fb-approve]").click();
      // Immediately switch to Approved before the delayed POST returns
      await page.click("[data-fb-status-tab=approved]");
      await page.waitForSelector("[data-fb-item='1'][data-fb-status=approved]", { timeout: 5_000 });

      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await rt.shutdown();
      fs.rmSync(seed.root, { recursive: true, force: true });
    }
  },
);

test(
  "embedded feedback Playwright snapshot waits for delayed cascading screen API before capturing",
  { skip: !browserType && "needs Playwright Chromium", timeout: 120_000 },
  async () => {
    process.env.DEMO_REC_NO_OPEN = "1";
    const seed = seedPanelProject();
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

    // Delay dependent `/api/login` (conditionally mounted by Project -> LoginCard) by 600ms
    // so we prove server-side Playwright snapshot waits until cascading fetches settle.
    const tables = rt.routeTables();
    const origLogin = tables.get.login;
    assert.ok(origLogin);
    let loginFinishedAt = 0;
    tables.get.login = async (q) => {
      await new Promise((r) => setTimeout(r, 600));
      const res = await origLogin(q);
      loginFinishedAt = Date.now();
      return res;
    };

    const panelRef: { url?: string } = {};
    const fb = feedbackRoutes({
      root: () => seed.root,
      bus: rt.bus,
      activeProject: () => rt.activeProject(),
      panelUrl: () => panelRef.url,
    });
    const customPanel = await startPanel({
      bus: rt.bus,
      port: 0,
      getState: () => rt.snapshot(),
      get: { ...tables.get, ...fb.get },
      post: { ...tables.post, ...fb.post },
    });
    panelRef.url = customPanel.url;

    try {
      const res = await fetch(`http://127.0.0.1:${customPanel.port}/api/feedback-shot`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${customPanel.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          mode: "playwright",
          route: "#/project",
          width: 1200,
          height: 800,
          theme: "macchiato",
        }),
      });
      const finishedAt = Date.now();
      assert.equal(res.status, 200);
      const { screenshot } = (await res.json()) as { screenshot: string };
      assert.ok(loginFinishedAt > 0, "dependent /api/login route ran on the capture page");
      assert.ok(
        finishedAt >= loginFinishedAt,
        `snapshot completed (${finishedAt}) after delayed cascading /api/login finished (${loginFinishedAt})`,
      );
      const full = path.join(feedbackShotsDir(seed.root), screenshot);
      assert.ok(fs.statSync(full).size > 5_000, "rendered PNG has non-trivial content");
    } finally {
      await customPanel.close();
      await rt.shutdown();
      fs.rmSync(seed.root, { recursive: true, force: true });
    }
  },
);
