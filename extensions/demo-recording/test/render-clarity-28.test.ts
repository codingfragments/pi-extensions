/**
 * Item 28 — Render tab clarity (R4-5, D-R4-28-1 to -5):
 *   - Pure helpers (`render-core.js`): one-click default render plan from Config (`quickRenderPlan`)
 *     and concise title-dropdown labels (`runOptionLabel`).
 *   - Browser: selected render sits above the All renders list; one-click button renders Config defaults;
 *     Custom render… opens a modal dialog (closed by default, Esc closes); title dropdown switches renders;
 *     single-variant Variants starts collapsed; redundant `done` badge is omitted.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { quickRenderPlan, runOptionLabel } from "../src/panel/public/render-core.js";
import { Runtime } from "../src/runtime.ts";
import { seedPanelProject } from "./helpers/panel-seed.ts";

test("quickRenderPlan picks final with Config defaults when ready, and falls back to draft with reason when blocked", () => {
  const ready = quickRenderPlan({
    hasEdit: true,
    finalBlocker: null,
    defaults: {
      brand: "neutral",
      brands: ["neutral"],
      subtitles: false,
      logoBug: true,
      annotationTypes: "all",
      annotations: 2,
    },
    brands: [{ name: "neutral" }, { name: "acme" }],
    annotationVersions: [{ version: 2, accepted: true, usable: true }],
  });
  assert.equal(ready.kind, "final");
  assert.equal(ready.label, "Render final · neutral");
  assert.equal(ready.disabled, false);
  assert.equal(ready.blockedFinalWhy, null);
  assert.deepEqual(ready.body, {
    kind: "final",
    annotations: 2,
    brands: ["neutral"],
    options: { annotationTypes: "all", subtitles: false, logoBug: true },
  });

  const multi = quickRenderPlan({
    hasEdit: true,
    finalBlocker: null,
    defaults: {
      brand: "neutral",
      brands: ["neutral", "acme"],
      subtitles: true,
      logoBug: false,
      annotationTypes: ["chapter"],
      annotations: 2,
    },
    brands: [{ name: "neutral" }, { name: "acme" }],
    annotationVersions: [{ version: 2, accepted: true, usable: true }],
  });
  assert.equal(multi.label, "Render final · 2 brands · subtitles");
  assert.deepEqual(multi.body.brands, ["neutral", "acme"]);
  assert.deepEqual(multi.body.options, {
    annotationTypes: ["chapter"],
    subtitles: true,
    logoBug: false,
  });

  const blocked = quickRenderPlan({
    hasEdit: true,
    finalBlocker: "approve annotations first",
    defaults: { brand: "neutral", annotations: null },
    brands: [{ name: "neutral" }],
    annotationVersions: [{ version: 1, accepted: false, usable: false }],
  });
  assert.equal(blocked.kind, "draft");
  assert.equal(blocked.label, "Render draft · neutral");
  assert.equal(blocked.disabled, false);
  assert.equal(blocked.blockedFinalWhy, "approve annotations first");

  const noEdit = quickRenderPlan({
    hasEdit: false,
    finalBlocker: "no edit",
    defaults: { brand: "neutral" },
    brands: [{ name: "neutral" }],
  });
  assert.equal(noEdit.disabled, true);

  // Interactive defaults pass through for finals across bundle/standalone/both, omitted for "none" & drafts
  for (const mode of ["bundle", "standalone", "both"]) {
    const withInt = quickRenderPlan({
      hasEdit: true,
      finalBlocker: null,
      defaults: {
        brand: "neutral",
        brands: ["neutral"],
        subtitles: false,
        logoBug: true,
        annotationTypes: "all",
        interactive: mode,
        annotations: 2,
      },
      brands: [{ name: "neutral" }],
      annotationVersions: [{ version: 2, accepted: true, usable: true }],
    });
    assert.equal((withInt.body.options as Record<string, unknown>).interactive, mode);
    assert.match(withInt.summary, new RegExp(`interactive \\(${mode}\\)`));
  }
  const withNone = quickRenderPlan({
    hasEdit: true,
    finalBlocker: null,
    defaults: {
      brand: "neutral",
      brands: ["neutral"],
      interactive: "none",
      annotations: 2,
    },
    brands: [{ name: "neutral" }],
    annotationVersions: [{ version: 2, accepted: true, usable: true }],
  });
  assert.equal("interactive" in (withNone.body.options as Record<string, unknown>), false);
  const draftFallback = quickRenderPlan({
    hasEdit: true,
    finalBlocker: "approve annotations first",
    defaults: { brand: "neutral", interactive: "both", annotations: null },
    brands: [{ name: "neutral" }],
  });
  assert.equal(draftFallback.kind, "draft");
  assert.equal("interactive" in (draftFallback.body.options as Record<string, unknown>), false);
});

test("runOptionLabel summarizes kind, version, and standing concisely", () => {
  assert.equal(
    runOptionLabel({ kind: "final", version: 5, status: "done", accepted: true }),
    "Final v5 · Approved deliverable",
  );
  assert.equal(
    runOptionLabel({
      kind: "final",
      version: 4,
      status: "done",
      qa: { status: "pass", blocking: 0, confirmed: 0, high: 2 },
    }),
    "Final v4 · Passed · 2 to look at",
  );
  assert.equal(
    runOptionLabel({
      kind: "final",
      version: 3,
      status: "done",
      qa: { status: "blocked", blocking: 2, confirmed: 1 },
    }),
    "Final v3 · 1 hard stop(s)",
  );
  assert.equal(
    runOptionLabel({ kind: "draft", version: 1, status: "done", basedOn: {} }),
    "Draft v1 · no annotations",
  );
  assert.equal(
    runOptionLabel({ kind: "draft", version: 2, status: "done", deleted: "2026-10-01" }),
    "Draft v2 · Files deleted",
  );
});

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
  "Render tab: selected render above All renders, one-click Config render, Custom render modal, title dropdown, collapsed single-variant Variants",
  { skip: !browserType && "needs Playwright Chromium", timeout: 120_000 },
  async () => {
    process.env.DEMO_REC_NO_OPEN = "1";
    const seed = seedPanelProject();
    const cfg = path.join(seed.root, "c.json");
    fs.writeFileSync(cfg, "{}");
    const rt = new Runtime(() => ({
      ...resolveConfig({ env: { DEMO_REC_CONFIG: cfg } }),
      root: seed.root,
      panelPort: 0,
    }));
    rt.setActiveProject(seed.slug);
    const panel = await rt.ensurePanel();
    const browser = await (browserType as NonNullable<typeof browserType>).launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      const posted: Record<string, unknown>[] = [];
      await page.route("**/api/render", async (route) => {
        posted.push(JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>);
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ job: "render-test" }),
        });
      });

      await page.goto(`${panel.url}#/render`);
      await page.waitForSelector(".ds-run-detail");
      await page.waitForSelector(".ds-runs");

      // 1. Selected render comes ABOVE All renders
      const detailBox = await page.locator(".ds-run-detail").boundingBox();
      const runsBox = await page.locator(".ds-runs").boundingBox();
      assert.ok(detailBox && runsBox, "both sections exist");
      assert.ok(
        detailBox.y < runsBox.y,
        `selected render (${detailBox.y}) sits above All renders (${runsBox.y})`,
      );

      // 2. Single-variant Variants starts collapsed, and no redundant `done` badge on healthy finished runs
      const variantsOpen = await page.evaluate(
        `[...document.querySelectorAll('.ds-run-detail details.ds-section')].find((d) => /Variants/.test(d.querySelector('summary')?.textContent ?? ''))?.open`,
      );
      assert.equal(variantsOpen, false, "single-variant Variants starts collapsed");
      const heroBadges = await page.locator(".render-hero-head .ds-badge").allInnerTexts();
      assert.equal(
        heroBadges.some((b) => b.trim() === "done"),
        false,
        "no redundant 'done' badge on a finished render",
      );

      // 3. One-click default button shows Config plan and posts directly
      const quickBtn = page.locator("[data-act=quick-render]");
      assert.match(await quickBtn.innerText(), /^Render (final|draft) · neutral/);
      await quickBtn.click();
      await page.waitForFunction(() => true);
      for (let i = 0; i < 40 && !posted.length; i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(posted.length, 1, "one-click render posted");
      assert.deepEqual(posted[0]?.brands, ["neutral"]);

      // 4. Custom render… opens in a modal dialog (not inline) and closes on Escape
      assert.equal(await page.locator("#new-render").count(), 0);
      await page.click("[data-act=new-render]");
      await page.waitForSelector(".modal #new-render [data-act=render-now]");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".modal #new-render", { state: "detached" });

      // 5. Title dropdown switches renders immediately
      const pick = page.locator("[data-act=pick-render]");
      const options = await pick
        .locator("option")
        .evaluateAll((els) => els.map((e) => (e as unknown as { value: string }).value));
      assert.ok(options.length >= 2, `at least 2 renders in switcher (${options.join(",")})`);
      const currentVal = await pick.inputValue();
      const other = options.find((v) => v !== currentVal) as string;
      await pick.selectOption(other);
      await page.waitForSelector(`#render-${other}`);
      assert.equal(await pick.inputValue(), other);

      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await rt.shutdown();
      fs.rmSync(seed.root, { recursive: true, force: true });
    }
  },
);
