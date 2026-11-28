/**
 * Item 26 — Panel quick fixes (R4-1, R4-6):
 *   R4-1: Next-action band ("N items wait for you") opens its menu without clipping it inside `.ds-next-clip`,
 *         and collapses cleanly with `overflow: hidden` when hidden.
 *   R4-6: Header project switcher is always reachable (1400 px and 900 px), shows the Director note, warns before
 *         switching because it changes the active project for the Director too, and respects Cancel vs Confirm.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { switchProjectDialog } from "../src/panel/public/projects-core.js";
import { askQuestion } from "../src/questions.ts";
import { Runtime } from "../src/runtime.ts";
import { ensureProject } from "../src/workdir/layout.ts";
import { seedPanelProject } from "./helpers/panel-seed.ts";

test("switchProjectDialog warns that switching affects the Director, and escalates while the Director is working", () => {
  const idle = switchProjectDialog("second", "first", false);
  assert.equal(idle.title, 'Switch active project to "second"?');
  assert.match(
    idle.text,
    /switches the active project for the Director in pi as well \(leaving "first"\)/,
  );
  assert.match(idle.text, /quiet note to work on "second" next/);
  assert.equal(idle.danger, false);

  const busy = switchProjectDialog("second", "first", true);
  assert.match(busy.text, /Director is currently working on the active project/);
  assert.equal(busy.danger, true);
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
  "R4-1: next-action band menu is not clipped when opened, navigates and closes on click, and clips only when hidden",
  { skip: !browserType && "needs Playwright Chromium", timeout: 120_000 },
  async () => {
    process.env.DEMO_REC_NO_OPEN = "1";
    const seed = seedPanelProject();
    // Add a pending question so the band shows a primary item AND at least one item in `band.more` ("N other item(s) need you" / "wait for you")
    askQuestion(seed.dir, {
      role: "Director",
      what: "Which angle for the intro?",
      options: [{ label: "Speed first" }, { label: "Accuracy first" }],
    });
    const rt = new Runtime(() => ({
      ...resolveConfig({ env: { DEMO_REC_CONFIG: path.join(seed.root, "none.json") } }),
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
      // Navigate to Config so the next-action band is visible (pointing elsewhere)
      await page.goto(`${panel.url}#/config`);
      await page.waitForSelector("[data-band-more] > summary");

      // While visible, `.ds-next-clip` must allow overflow so the floating menu is never clipped
      const clipOverflow = await page.evaluate(
        "getComputedStyle(document.querySelector('.ds-next-clip')).overflow",
      );
      assert.equal(
        clipOverflow,
        "visible",
        ".ds-next-clip allows menu overflow while band is visible",
      );

      await page.click("[data-band-more] > summary");
      await page.waitForSelector("[data-band-more][open] > ul a");

      const geo = (await page.evaluate(`(() => {
        const band = document.querySelector('.ds-next').getBoundingClientRect();
        const ul = document.querySelector('[data-band-more] > ul').getBoundingClientRect();
        const link = document.querySelector('[data-band-more] > ul a').getBoundingClientRect();
        const hit = document.elementFromPoint(link.left + link.width / 2, link.top + link.height / 2);
        return {
          bandBottom: band.bottom,
          ulTop: ul.top,
          ulHeight: ul.height,
          linkHeight: link.height,
          clickable: !!hit && !!hit.closest('[data-band-more] > ul'),
        };
      })()`)) as {
        bandBottom: number;
        ulTop: number;
        ulHeight: number;
        linkHeight: number;
        clickable: boolean;
      };
      assert.ok(geo.ulHeight >= 30, `opened menu has real height (${geo.ulHeight})`);
      assert.ok(geo.linkHeight >= 20, `menu item is visible (${geo.linkHeight})`);
      assert.equal(
        geo.clickable,
        true,
        "menu item is actually reachable and not clipped by the band",
      );

      // Clicking a menu item navigates and closes the dropdown
      await page.click("[data-band-more] > ul a");
      await page.waitForFunction(
        "!document.querySelector('[data-band-more]')?.hasAttribute('open')",
      );

      // When the band collapses (Close button), `.ds-next-clip` returns to overflow: hidden
      await page.goto(`${panel.url}#/config`);
      await page.waitForSelector("[data-act=close-band]");
      await page.click("[data-act=close-band]");
      await page.waitForSelector('.ds-next-wrap[data-hidden="true"]');
      const hiddenOverflow = await page.evaluate(
        "getComputedStyle(document.querySelector('.ds-next-clip')).overflow",
      );
      assert.equal(hiddenOverflow, "hidden", ".ds-next-clip clips when band is hidden");
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await rt.shutdown();
      fs.rmSync(seed.root, { recursive: true, force: true });
    }
  },
);

test(
  "R4-6: header project switcher works at 1400 px and 900 px, warns about the Director, and respects Cancel vs Confirm",
  { skip: !browserType && "needs Playwright Chromium", timeout: 120_000 },
  async () => {
    process.env.DEMO_REC_NO_OPEN = "1";
    const seed = seedPanelProject();
    ensureProject(seed.root, {
      project: "beta",
      appName: "Beta App",
      appUrl: "https://beta.example",
    });
    const notes: string[] = [];
    const rt = new Runtime(
      () => ({
        ...resolveConfig({ env: { DEMO_REC_CONFIG: path.join(seed.root, "none.json") } }),
        root: seed.root,
        panelPort: 0,
      }),
      {
        sendUserMessage: () => undefined,
        sendMessage: (m: { content: string }) => notes.push(m.content),
        appendEntry: () => undefined,
      } as never,
    );
    rt.setActiveProject(seed.slug);
    const panel = await rt.ensurePanel();
    const browser = await (browserType as NonNullable<typeof browserType>).launch();
    try {
      // Narrow 900 px window first: the switcher must still be visible and usable
      const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`${panel.url}#/storyboard`);
      await page.waitForSelector("[data-act=project-switcher]");
      const box900 = await page.locator("[data-act=project-switcher]").boundingBox();
      assert.ok(box900 && box900.width > 20 && box900.height >= 24, "visible at 900 px");

      // Open the dropdown: shows Director warning note, active project disabled, other project selectable
      await page.click("[data-act=project-switcher]");
      await page.waitForSelector("[data-switch-project=beta]");
      assert.match(
        await page.locator("[data-director-note]").innerText(),
        /active project for the Director/,
      );
      assert.equal(await page.locator("[data-switch-project=keycraft]").isDisabled(), true);

      // Click beta → confirmation dialog warns about Director; Cancel leaves keycraft active
      await page.click("[data-switch-project=beta]");
      await page.waitForSelector(".modal.dialog");
      assert.match(
        await page.locator(".modal.dialog").innerText(),
        /switches the active project for the Director in pi as well/,
      );
      await page.keyboard.press("Escape");
      await page.waitForSelector(".modal.dialog", { state: "detached" });
      assert.equal(rt.activeProjectSlug, "keycraft");

      // Now at 1400 px, confirm the switch: switches active project, updates header, notifies Director quietly
      await page.setViewportSize({ width: 1400, height: 900 });
      await page.click("[data-act=project-switcher]");
      await page.waitForSelector("[data-switch-project=beta]");
      await page.click("[data-switch-project=beta]");
      await page.waitForSelector(".modal.dialog [data-confirm]");
      await page.click(".modal.dialog [data-confirm]");
      await page.waitForFunction(
        "document.querySelector('[data-act=project-switcher]')?.innerText.trim() === 'beta'",
      );
      assert.equal(rt.activeProjectSlug, "beta");
      assert.ok(
        notes.some((n) => /switched the active project to "beta"/.test(n)),
        "Director received quiet note about the switch",
      );
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await rt.shutdown();
      fs.rmSync(seed.root, { recursive: true, force: true });
    }
  },
);
