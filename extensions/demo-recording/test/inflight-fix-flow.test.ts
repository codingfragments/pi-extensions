/**
 * Item 29 PR 2 — Bugfix storyboard persistence, combined engine findings, Operator question, and panel banners (R4-8, D-R4-29-6):
 *   - `finalizeInFlightFixes` writes an unapproved bugfix storyboard draft `v(N+1)` + `v(N+1).bugfix.json`, links `take.json`
 *     to `v(N+1)` (leaving approved `vN` immutable), publishes bus events, and asks the Operator question.
 *   - `engineFindings` combines all in-flight fixes of a take into one `bugfix` finding.
 *   - Answering the Operator question: "review" points to Storyboard (no turn); "discover" queues a quick discovery request on
 *     the drifted scenes; "leave" closes quietly.
 *   - Browser: Recording tab shows the warning badge & banner with link to the bugfix storyboard; Storyboard tab shows the
 *     recording-bugfix badge & notice listing every repaired step.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { readRequests } from "../src/discovery/requests.ts";
import { answerFor } from "../src/question-flow.ts";
import { pendingQuestions } from "../src/questions.ts";
import { type InFlightFixRecord, patchSceneStep } from "../src/recorder/inflight-fix.ts";
import { Runtime } from "../src/runtime.ts";
import { readBugfixMeta, readStoryboard } from "../src/storyboard/store.ts";
import { finalizeInFlightFixes } from "../src/tools/record.ts";
import { engineFindings } from "../src/workdir/findings.ts";
import { seedPanelProject } from "./helpers/panel-seed.ts";

function setupBugfixWorld() {
  process.env.DEMO_REC_NO_OPEN = "1";
  const seed = seedPanelProject();
  const cfg = path.join(seed.root, "c.json");
  fs.writeFileSync(cfg, "{}");
  const turns: string[] = [];
  const notes: string[] = [];
  const rt = new Runtime(
    () => ({ ...resolveConfig({ env: { DEMO_REC_CONFIG: cfg } }), root: seed.root, panelPort: 0 }),
    {
      sendUserMessage: (t: string) => turns.push(t),
      sendMessage: (m: { content: string }) => notes.push(m.content),
    } as never,
  );
  const notified: string[] = [];
  (rt as unknown as { notifyAgent: (t: string) => void }).notifyAgent = (t) => notified.push(t);
  rt.setActiveProject(seed.slug);

  const base = readStoryboard(seed.dir, 1);
  assert.ok(base, "seed has storyboard v1");
  const firstScene = base.storyboard.scenes[0];
  assert.ok(firstScene, "v1 has at least one scene");
  const fixes: InFlightFixRecord[] = [
    {
      scene: firstScene.id,
      step: 0,
      stepDo: firstScene.steps[0]?.do ?? "click",
      kind: "deterministic",
      mode: "reshot",
      fromTarget: { role: "link", name: "Searchh" },
      toTarget: { role: "link", name: "Search" },
      reason: 'matched link "Searchh" → link "Search" on the live page (92 % match)',
      atMs: 4200,
    },
  ];
  const patchedStoryboard = {
    ...base.storyboard,
    scenes: [
      patchSceneStep(firstScene, 0, { target: { role: "link", name: "Search" } }),
      ...base.storyboard.scenes.slice(1),
    ],
  };
  const takeDir = path.join(seed.dir, "takes", "take-090");
  fs.mkdirSync(takeDir, { recursive: true });
  fs.writeFileSync(
    path.join(takeDir, "take.json"),
    JSON.stringify({
      schema: 2,
      take: "take-090",
      storyboardVersion: 1,
      status: "ok",
      durationMs: 12_000,
      startedAt: "2026-11-15T10:00:00.000Z",
    }),
  );
  return { rt, seed, turns, notes, notified, takeDir, fixes, patchedStoryboard };
}

test("finalizeInFlightFixes writes unapproved bugfix draft v(N+1), links take.json, emits combined finding, and handles Operator question answers", async () => {
  const { rt, seed, turns, notified, takeDir, fixes, patchedStoryboard } = setupBugfixWorld();
  try {
    const events: string[] = [];
    rt.bus.subscribe((e) => events.push(e.type));

    const out = finalizeInFlightFixes(rt, rt.requireProject(), 1, {
      takeId: "take-090",
      takeDir,
      inFlightFixes: fixes,
      patchedStoryboard,
    });
    assert.ok(out);
    const bv = out.bugfixVersion;
    assert.ok(bv > 1, `created new draft version v${bv}`);
    assert.match(out.summary, /In-flight bugfixes \(1\): created unapproved bugfix storyboard/);

    // Bugfix metadata stored; approved v1 untouched
    const bfMeta = readBugfixMeta(seed.dir, bv);
    assert.equal(bfMeta?.fromVersion, 1);
    assert.equal(bfMeta?.take, "take-090");
    assert.equal(bfMeta?.fixes.length, 1);
    assert.ok(readStoryboard(seed.dir, 1), "approved v1 stays immutable");

    // take.json linked to new bugfix version
    const takeMeta = JSON.parse(fs.readFileSync(path.join(takeDir, "take.json"), "utf8"));
    assert.equal(takeMeta.storyboardVersion, bv);
    assert.equal(takeMeta.baseStoryboardVersion, 1);
    assert.equal(takeMeta.bugfixStoryboardVersion, bv);
    assert.equal(takeMeta.inFlightFixes.length, 1);

    // Bus events published
    assert.ok(events.includes("storyboard.written"));
    assert.ok(events.includes("take.inflight-fixed"));

    // Combined engine finding produced
    const findings = engineFindings(seed.dir).filter((f) => f.kind === "bugfix");
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.text ?? "", /take-090 applied 1 minor in-flight fix/);
    assert.match(findings[0]?.text ?? "", new RegExp(`bugfix storyboard v${bv} \\(from v1\\)`));
    assert.match(
      findings[0]?.suggestion ?? "",
      new RegExp(`review and approve bugfix storyboard v${bv}`),
    );

    // Operator question created: Review / Discover / Leave
    const [q] = pendingQuestions(seed.dir);
    assert.equal(q?.role, "Operator");
    assert.deepEqual(
      q?.options.map((o) => o.word),
      ["review", "discover", "leave"],
    );

    // Answering "review" points to Storyboard and starts no turn
    answerFor(rt, q?.id as string, "review", "panel");
    assert.ok(events.includes("take.bugfix-review-asked"));
    assert.deepEqual(turns, []);
    assert.deepEqual(notified, []);

    // Answering "discover" on another bugfix take queues a quick discovery request focused on the drifted scenes
    const take2Dir = path.join(seed.dir, "takes", "take-091");
    fs.mkdirSync(take2Dir, { recursive: true });
    fs.writeFileSync(
      path.join(take2Dir, "take.json"),
      JSON.stringify({ schema: 2, take: "take-091", storyboardVersion: 1, status: "ok" }),
    );
    finalizeInFlightFixes(rt, rt.requireProject(), 1, {
      takeId: "take-091",
      takeDir: take2Dir,
      inFlightFixes: fixes,
      patchedStoryboard,
    });
    const [q2] = pendingQuestions(seed.dir);
    assert.ok(q2);
    answerFor(rt, q2.id, "discover", "panel");
    const reqs = readRequests(seed.dir);
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0]?.preset, "quick");
    assert.deepEqual(reqs[0]?.areas, [fixes[0]?.scene]);
    assert.equal(notified.length, 1);
  } finally {
    await rt.shutdown();
    fs.rmSync(seed.root, { recursive: true, force: true });
  }
});

async function chromiumOk() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const browserType = await chromiumOk();

test(
  "Recording and Storyboard tabs show the in-flight bugfix warning banners and link directly to each other",
  { skip: !browserType && "needs Playwright Chromium", timeout: 120_000 },
  async () => {
    const { rt, seed, takeDir, fixes, patchedStoryboard } = setupBugfixWorld();
    const out = finalizeInFlightFixes(rt, rt.requireProject(), 1, {
      takeId: "take-090",
      takeDir,
      inFlightFixes: fixes,
      patchedStoryboard,
    });
    assert.ok(out);
    const bv = out.bugfixVersion;
    const panel = await rt.ensurePanel();
    const browser = await (browserType as NonNullable<typeof browserType>).launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));

      // Recording tab viewing take-090 shows the in-flight badge and warning banner
      await page.goto(`${panel.url}#/recording/v90`);
      await page.waitForSelector("[data-inflight-fixes=take-090]");
      assert.match(
        await page.locator("[data-inflight-badge]").first().innerText(),
        /1 in-flight fix/,
      );
      const banner = await page.locator("[data-inflight-fixes=take-090]").innerText();
      assert.match(banner, /take-090 applied 1 minor in-flight fix/);
      assert.match(banner, new RegExp(`bugfix storyboard v${bv} \\(from v1\\)`));
      assert.match(banner, /Searchh.*Search/);

      // Clicking "Review bugfix storyboard vN" opens Storyboard vN with the recording-bugfix notice
      await page.click("[data-act=review-bugfix]");
      await page.waitForSelector("[data-bugfix-notice]");
      assert.match(
        await page.locator("[data-bugfix-badge]").innerText(),
        /Recording bugfix \(from v1\)/,
      );
      const sbNotice = await page.locator("[data-bugfix-notice]").innerText();
      assert.match(sbNotice, /Automatic recording bugfix from v1 during take-090/);
      assert.match(sbNotice, /re-run discovery/);

      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await rt.shutdown();
      fs.rmSync(seed.root, { recursive: true, force: true });
    }
  },
);
