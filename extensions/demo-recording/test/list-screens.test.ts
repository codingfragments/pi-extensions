/**
 * The list + inspector screens (Voice over, Storyboard, Annotations; the Brands editor shares the layout): the list is 22rem wide, a row's text wraps
 * and never runs into the detail, and the page is the ONLY scroll: nothing is pinned and nothing scrolls on its own, a wheel over the detail
 * scrolls the page like over the list (D145, which replaces D-R2-6; R3-2, R3-5). The action bar sticks to the bottom of the window. Measured with 40 rows of
 * long text at 1400 and 900 px; below the narrow threshold the list is a select.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { writeStoryboard } from "../src/storyboard/store.ts";
import { seedPanelProject } from "./helpers/panel-seed.ts";

async function chromium() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const browserType = await chromium();

const LONG =
  "a-very-long-name-for-this-row-that-has-to-wrap-inside-the-list-and-never-run-into-the-detail-column-on-the-right";
const N = 40;
const pad = (i: number) => String(i + 1).padStart(2, "0");

/** The seeded project with a 40-row list on each screen. */
function inflate(dir: string) {
  writeStoryboard(
    dir,
    `version: 3\napp: keycraft\nstart_url: /\nscenes:\n${Array.from({ length: N }, (_, i) => `  - id: s${pad(i)}\n    title: "${i + 1} ${LONG}"\n    steps:\n      - { do: pause, ms: 100 }\n`).join("")}`,
  );
  fs.writeFileSync(
    path.join(dir, "vo", "script.v9.md"),
    `---\ntake: take-001\n---\n${Array.from({ length: N }, (_, i) => `## s${pad(i)}-${LONG}\nSome narration for row ${i + 1}.\n`).join("\n")}`,
  );
  // the seeded annotation file, its first item repeated with long text (the shape the panel accepts)
  const seeded = JSON.parse(fs.readFileSync(path.join(dir, "annotations", "v1.json"), "utf8"));
  fs.writeFileSync(
    path.join(dir, "annotations", "v9.json"),
    JSON.stringify({
      ...seeded,
      version: 9,
      items: Array.from({ length: N }, (_, i) => ({
        ...seeded.items[0],
        id: `c${pad(i)}`,
        type: "callout",
        text: `${i + 1} the churn chart and the EMEA outlier, worth a look`.slice(0, 60), // the longest a callout may be
        reason: LONG,
      })),
    }),
  );
}

type Box = { top: number; bottom: number; right: number; width: number };
const SCREENS = [
  {
    name: "voice",
    hash: "#/voice/v9",
    row: ".ds-split-list .ds-item",
    inspector: ".ds-detail-pin",
  },
  {
    name: "storyboard",
    hash: "#/storyboard/v3",
    row: ".ds-split-list .ds-item",
    inspector: ".ds-detail-pin",
  },
  {
    name: "annotations",
    hash: "#/annotations/v9",
    row: ".ds-split-list .ds-item",
    inspector: ".ds-detail-pin",
  },
] as const;

test(
  "list screens: 22rem list, wrapping text that never reaches the detail, unified bounded sticky work area (D-R4-27)",
  { skip: !browserType && "needs Playwright Chromium", timeout: 240_000 },
  async () => {
    process.env.DEMO_REC_NO_OPEN = "1";
    const seed = seedPanelProject();
    inflate(seed.dir);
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
      for (const width of [1400, 900]) {
        for (const s of SCREENS) {
          const page = await browser.newPage({ viewport: { width, height: 800 } });
          const where = `${s.name} at ${width}`;
          await page.goto(`${panel.url}${s.hash}`);
          await page
            .locator(s.row)
            .nth(N - 1)
            .waitFor();
          await page.waitForFunction(
            "getComputedStyle(document.documentElement).getPropertyValue('--hwrap-h') === document.querySelector('.ds-hwrap').getBoundingClientRect().height + 'px'",
          );
          const box = async (sel: string): Promise<Box> =>
            (await page.evaluate(
              `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, right: r.right, width: r.width }; })()`,
            )) as Box;
          const head = (await page.evaluate(
            "document.querySelector('.ds-hwrap').getBoundingClientRect().height",
          )) as number;

          // the list is 22rem (352 px)
          const list = await box(".ds-split-list");
          assert.ok(
            Math.abs(list.width - 352) <= 2,
            `${where}: the list is ${list.width}px wide, not 22rem`,
          );
          // nothing in the list reaches past its right edge, and long text wrapped (more than one line) but is cut at three
          const out = (await page.evaluate(`(() => {
            const L = document.querySelector('.ds-split-list').getBoundingClientRect();
            const over = [...document.querySelectorAll('.ds-split-list *')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && r.right > L.right + 1; }).map((e) => e.className);
            const titles = [...document.querySelectorAll('.ds-split-list .ds-item-title')].map((e) => Math.round(e.getBoundingClientRect().height / parseFloat(getComputedStyle(e).lineHeight)));
            return { over: over.slice(0, 5), maxLines: Math.max(...titles), minLines: Math.min(...titles) };
          })()`)) as { over: string[]; maxLines: number; minLines: number };
          assert.deepEqual(out.over, [], `${where}: nothing runs past the list`);
          assert.ok(
            out.maxLines >= 2 && out.maxLines <= 3,
            `${where}: long titles wrap to 2 or 3 lines (${out.maxLines})`,
          );

          // unified bounded sticky work area (item 27, D-R4-27): `.ds-detail-pin` stays below the header as you scroll the long list,
          // capped above the bottom strip, with its inner `.ds-detail-body` scrolling only if an item overflows
          const pinPos = (await page.evaluate(
            "getComputedStyle(document.querySelector('.ds-detail-pin')).position",
          )) as string;
          assert.equal(pinPos, "sticky", `${where}: .ds-detail-pin is sticky`);
          const stripTop = (await page.evaluate(
            "document.querySelector('.ds-strip').getBoundingClientRect().top",
          )) as number;
          const splitTop =
            ((await box(".ds-split")).top as number) + ((await page.evaluate("scrollY")) as number);
          for (const y of [splitTop + 300, splitTop + 900]) {
            await page.evaluate(`window.scrollTo(0, ${y})`);
            const pin = await box(".ds-detail-pin");
            assert.ok(
              pin.top >= head - 2 && pin.top <= head + 24,
              `${where} at scroll ${y}: .ds-detail-pin stays pinned right under header (${pin.top} vs ${head})`,
            );
            assert.ok(
              pin.bottom <= stripTop + 2,
              `${where} at scroll ${y}: .ds-detail-pin never overlaps the strip (${pin.bottom} vs ${stripTop})`,
            );
          }
          // the action bar stays visible inside the pinned work area, and releases with the list at the bottom
          if (s.name !== "storyboard") {
            await page.evaluate(`window.scrollTo(0, ${splitTop + 300})`);
            const bar = await box(".ds-split-detail .ds-actionbar");
            assert.ok(
              bar.bottom <= stripTop + 2 && bar.top >= head,
              `${where}: the action bar stays visible inside the pinned detail (${bar.top}..${bar.bottom})`,
            );
          }
          await page.evaluate(
            "document.documentElement.scrollTo(0, document.documentElement.scrollHeight)",
          );
          const split = await box(".ds-split");
          const endPin = await box(".ds-detail-pin");
          assert.ok(
            endPin.bottom <= split.bottom + 2,
            `${where}: the pinned work area ends with the list (${endPin.bottom} vs ${split.bottom})`,
          );
          const endBar =
            s.name === "storyboard" ? null : await box(".ds-split-detail .ds-actionbar");
          if (endBar)
            assert.ok(
              endBar.bottom <= split.bottom + 2,
              `${where}: the action bar ends with the list (${endBar.bottom} vs ${split.bottom})`,
            );
          if (process.env.P3_SHOTS && s.name === "annotations" && width === 1400) {
            await page.evaluate("window.scrollTo(0, 900)");
            await page.screenshot({ path: `${process.env.P3_SHOTS}-${s.name}-${width}.png` });
          }
          await page.close();
        }
      }
      // narrow: the list is a select, and the detail unpins cleanly
      const narrow = await browser.newPage({ viewport: { width: 700, height: 800 } });
      await narrow.goto(`${panel.url}#/voice/v9`);
      await narrow.waitForSelector(".ds-split-bar select");
      assert.equal(await narrow.locator(".ds-split-list").isVisible(), false);
      assert.equal(
        await narrow.evaluate(
          "getComputedStyle(document.querySelector('.ds-detail-pin')).position",
        ),
        "static",
        "narrow viewport unpins the detail",
      );
      await narrow.close();
    } finally {
      await browser.close();
      await rt.shutdown();
      fs.rmSync(seed.root, { recursive: true, force: true });
    }
  },
);
