/**
 * Item 29 PR 1 — In-flight minor storyboard bugfixes during recording (R4-8, D-R4-29-1 to -6):
 *   - Config: `recording.maxInFlightFixes` (0..10, default 3).
 *   - Safety gate: same-or-safer level, never `blocked`, `prepClick` strictly `safe`.
 *   - Deterministic ARIA matcher: renamed buttons/links/headings, role compatibility, ambiguity refusal, `wait` targets.
 *   - Fast 1-step model fallback: JSON parsing + stubbed model proposing `{ target }` and `{ prepClick, target }`.
 *   - Storyboard patching & YAML serialization round-trips cleanly through `parseStoryboard`.
 *   - Real Chromium + ffmpeg recording test: repairs a renamed nav target in-flight, cleanly re-shots the scene,
 *     writes `inFlightFixes` to `take.json`, and respects `maxInFlightFixes: 0`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { type FixtureHandle, serveFixture } from "../src/fixture/server.ts";
import { hasBinary } from "../src/media/ffmpeg.ts";
import {
  createModelFixer,
  findDeterministicFix,
  isFixableStepError,
  isSafeReplacement,
  parseAriaTargets,
  parseModelFixJson,
  patchSceneStep,
  serializeBugfixStoryboard,
  stepTargetOf,
  withStepTarget,
} from "../src/recorder/inflight-fix.ts";
import { recordTake } from "../src/recorder/runner.ts";
import { parseStoryboard } from "../src/storyboard/parse.ts";
import type { Step } from "../src/storyboard/types.ts";

test("config: recording.maxInFlightFixes defaults to 3, 0 turns it off, out-of-range refused", () => {
  const read = (json: unknown) =>
    resolveConfig({
      env: { DEMO_REC_CONFIG: "/x.json" },
      home: "/h",
      readFile: () => JSON.stringify(json),
    });
  assert.equal(
    resolveConfig({ env: {}, home: "/h", readFile: () => undefined }).recording.maxInFlightFixes,
    3,
  );
  assert.equal(read({ recording: { maxInFlightFixes: 0 } }).recording.maxInFlightFixes, 0);
  assert.equal(read({ recording: { maxInFlightFixes: 5 } }).recording.maxInFlightFixes, 5);
  assert.throws(() => read({ recording: { maxInFlightFixes: -1 } }), /maxInFlightFixes/);
  assert.throws(() => read({ recording: { maxInFlightFixes: 11 } }), /maxInFlightFixes/);
});

test("parseAriaTargets extracts unique role+name items from Playwright ariaSnapshot YAML", () => {
  const yaml = `
- navigation "Main":
  - link "Dashboard"
  - link "Search"
  - link "Search"
  - button "Delete workspace"
- main:
  - heading "Overview" [level=1]
  - searchbox "Search accounts"
`;
  const items = parseAriaTargets(yaml);
  assert.deepEqual(items, [
    { role: "navigation", name: "Main" },
    { role: "link", name: "Dashboard" },
    { role: "link", name: "Search" },
    { role: "button", name: "Delete workspace" },
    { role: "heading", name: "Overview" },
    { role: "searchbox", name: "Search accounts" },
  ]);
});

test("isSafeReplacement enforces same-or-safer level, blocks destructive targets, and requires safe prepClick", () => {
  const safeClick: Step = { do: "click", target: { role: "link", name: "Search" } };
  const mutClick: Step = { do: "click", target: { role: "button", name: "Save view" } };

  assert.equal(
    isSafeReplacement(safeClick, safeClick.target, { role: "link", name: "Search issues" }).ok,
    true,
  );
  // Safe → mutating: refused!
  const promoted = isSafeReplacement(safeClick, safeClick.target, {
    role: "button",
    name: "Save search",
  });
  assert.equal(promoted.ok, false);
  // Safe → blocked: refused!
  const blocked = isSafeReplacement(safeClick, safeClick.target, {
    role: "button",
    name: "Delete workspace",
  });
  assert.equal(blocked.ok, false);
  // Mutating → mutating: allowed
  assert.equal(
    isSafeReplacement(mutClick, mutClick.target, { role: "button", name: "Save filter" }).ok,
    true,
  );
  // Mutating → blocked: refused
  assert.equal(
    isSafeReplacement(mutClick, mutClick.target, { role: "button", name: "Delete view" }).ok,
    false,
  );
  // prepClick must be strictly safe (even if original step is mutating)
  assert.equal(
    isSafeReplacement(
      mutClick,
      mutClick.target,
      { role: "button", name: "Save filter" },
      undefined,
      { role: "button", name: "More options" },
    ).ok,
    true,
  );
  assert.equal(
    isSafeReplacement(
      mutClick,
      mutClick.target,
      { role: "button", name: "Save filter" },
      undefined,
      { role: "button", name: "Create filter" },
    ).ok,
    false,
  );
});

test("findDeterministicFix matches minor typos and role shifts, supports wait targets, rejects ambiguity and unsafe targets", () => {
  const items = [
    { role: "link", name: "Dashboard" },
    { role: "link", name: "Search" },
    { role: "button", name: "Save search" },
    { role: "button", name: "Delete workspace" },
    { role: "heading", name: "Overview" },
    { role: "button", name: "Report A" },
    { role: "button", name: "Report B" },
  ];
  // Minor typo on a link
  const typoStep: Step = { do: "click", target: { role: "link", name: "Searchh" } };
  const f1 = findDeterministicFix(typoStep, items);
  assert.deepEqual(f1?.target, { role: "link", name: "Search" });
  assert.equal(f1?.kind, "deterministic");

  // Role shift within nav group (button -> link)
  const roleShift: Step = { do: "click", target: { role: "button", name: "Dashbord" } };
  assert.deepEqual(findDeterministicFix(roleShift, items)?.target, {
    role: "link",
    name: "Dashboard",
  });

  // Wait step target
  const waitStep: Step = {
    do: "wait",
    for: { role: "heading", name: "Overvew" },
    timeout: 5000,
  };
  assert.deepEqual(findDeterministicFix(waitStep, items)?.target, {
    role: "heading",
    name: "Overview",
  });

  // Ambiguous equally close targets -> refused
  const ambig: Step = { do: "click", target: { role: "button", name: "Report" } };
  assert.equal(findDeterministicFix(ambig, items), undefined);

  // Safe step must not match a mutating or blocked button even if close
  const unsafe: Step = { do: "click", target: { role: "button", name: "Delte workspace" } };
  assert.equal(findDeterministicFix(unsafe, items), undefined);

  // Incompatible role (typing into a heading) -> refused
  const badRole: Step = {
    do: "type",
    target: { role: "textbox", name: "Overview" },
    text: "hi",
  };
  assert.equal(findDeterministicFix(badRole, items), undefined);

  // isFixableStepError + stepTargetOf + withStepTarget
  assert.equal(isFixableStepError(typoStep, new Error("target not visible within 10000 ms")), true);
  assert.equal(isFixableStepError(waitStep, new Error("Timeout 5000ms exceeded")), true);
  assert.equal(isFixableStepError({ do: "pause", ms: 500 }, new Error("boom")), false);
  assert.deepEqual(stepTargetOf(waitStep), { role: "heading", name: "Overvew" });
  assert.deepEqual(stepTargetOf(withStepTarget(waitStep, { role: "heading", name: "Overview" })), {
    role: "heading",
    name: "Overview",
  });
});

test("model fallback parses JSON cleanly, supports prepClick, and respects giveUp", async () => {
  assert.deepEqual(
    parseModelFixJson(
      '```json\n{"target":{"role":"link","name":"Explore"},"prepClick":{"role":"button","name":"Menu"},"reason":"collapsed nav"}\n```',
    ),
    {
      target: { role: "link", name: "Explore" },
      prepClick: { role: "button", name: "Menu" },
      reason: "collapsed nav",
    },
  );
  assert.equal(parseModelFixJson('{"giveUp":true,"reason":"wrong page"}'), undefined);

  const fixer = createModelFixer(
    {
      find: () => ({ provider: "test", id: "m", api: "openai", reasoning: false }),
      complete: async () => ({
        stopReason: "stop",
        content: [
          {
            type: "text",
            text: '{"target":{"role":"link","name":"Search"},"prepClick":null,"reason":"renamed"}',
          },
        ],
      }),
    },
    ["test/m"],
  );
  const res = await fixer.propose({
    sceneId: "01-a",
    sceneTitle: "A",
    stepDo: "click",
    missingTarget: 'link "Find"',
    url: "http://example.test",
    ariaDigest: '- link "Search"',
  });
  assert.deepEqual(res, { target: { role: "link", name: "Search" }, reason: "renamed" });
});

test("patchSceneStep and serializeBugfixStoryboard produce a valid storyboard with prepClick and comments", () => {
  const sb = parseStoryboard(
    `start_url: /
scenes:
  - id: 01-a
    title: A
    steps:
      - { do: click, target: { role: link, name: Searchh }, mark: open-search }
`,
    { version: 2 },
  );
  const patched = {
    ...sb,
    scenes: [
      patchSceneStep(sb.scenes[0] as NonNullable<(typeof sb.scenes)[0]>, 0, {
        prepClick: { role: "button", name: "Nav" },
        target: { role: "link", name: "Search" },
      }),
    ],
  };
  assert.equal(patched.scenes[0]?.steps.length, 2);
  assert.deepEqual(patched.scenes[0]?.steps[0], {
    do: "click",
    target: { role: "button", name: "Nav" },
  });
  assert.deepEqual(patched.scenes[0]?.steps[1], {
    do: "click",
    target: { role: "link", name: "Search" },
    mark: "open-search",
  });
  const yaml = serializeBugfixStoryboard(patched, 2, "take-005", [
    {
      scene: "01-a",
      step: 0,
      stepDo: "click",
      kind: "model",
      mode: "reshot",
      fromTarget: { role: "link", name: "Searchh" },
      toTarget: { role: "link", name: "Search" },
      prepClick: { role: "button", name: "Nav" },
      reason: "opened nav first",
      atMs: 1200,
    },
  ]);
  assert.match(yaml, /# Automatic recording bugfix of storyboard v2 \(take-005\)/);
  const reparsed = parseStoryboard(yaml, { version: 3 });
  assert.equal(reparsed.scenes[0]?.steps.length, 2);
});

async function chromiumOk() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const chromium = await chromiumOk();
const skipRun = (!chromium || !hasBinary("ffmpeg")) && "needs Playwright Chromium + ffmpeg";

let fixture: FixtureHandle;
let root: string;
before(async () => {
  fixture = await serveFixture(0);
  root = fs.mkdtempSync(path.join(os.tmpdir(), "inflight-fix-"));
});
after(async () => {
  await fixture.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test(
  "real take: runner repairs a renamed nav target in-flight, cleanly re-shots the scene, writes take.json; maxInFlightFixes=0 disables it",
  { skip: skipRun, timeout: 240_000 },
  async () => {
    const sb = parseStoryboard(
      `start_url: /
scenes:
  - id: 01-nav
    title: Navigate to Search
    deep_link: /
    steps:
      - { do: click, target: { role: link, name: Searchh }, mark: opened-search, dwell: 200 }
`,
      { version: 1 },
    );
    const p1 = path.join(root, "p1");
    fs.mkdirSync(p1);
    const take = await recordTake({
      projectDir: p1,
      storyboard: sb,
      storyboardVersion: 1,
      baseUrl: fixture.url,
      viewport: { width: 1280, height: 720, dpr: 1 },
      fps: 30,
      seed: 7,
      maxRetriesPerScene: 0,
      maxInFlightFixes: 3,
      encode: false,
    });
    assert.equal(take.inFlightFixes?.length, 1);
    const fix = take.inFlightFixes?.[0];
    assert.equal(fix?.scene, "01-nav");
    assert.equal(fix?.kind, "deterministic");
    assert.equal(fix?.mode, "reshot");
    assert.deepEqual(fix?.fromTarget, { role: "link", name: "Searchh" });
    assert.deepEqual(fix?.toTarget, { role: "link", name: "Search" });
    assert.ok(
      take.events.some((e) => e.type === "inflight-fix" && e.scene === "01-nav"),
      "logged in events.jsonl after re-shot",
    );
    assert.ok(
      take.events.some((e) => e.mark === "opened-search"),
      "mark preserved on the repaired step",
    );
    const meta = JSON.parse(fs.readFileSync(path.join(take.takeDir, "take.json"), "utf8"));
    assert.equal(meta.status, "captured", "encode: false stops at captured after a clean run");
    assert.equal(meta.baseStoryboardVersion, 1);
    assert.equal(meta.inFlightFixes.length, 1);
    assert.deepEqual((take.patchedStoryboard?.scenes[0]?.steps[0] as { target: unknown })?.target, {
      role: "link",
      name: "Search",
    });

    // With maxInFlightFixes: 0, the exact same storyboard fails without repairing
    const p2 = path.join(root, "p2");
    fs.mkdirSync(p2);
    await assert.rejects(
      recordTake({
        projectDir: p2,
        storyboard: sb,
        storyboardVersion: 1,
        baseUrl: fixture.url,
        viewport: { width: 1280, height: 720, dpr: 1 },
        fps: 30,
        seed: 7,
        maxRetriesPerScene: 0,
        maxInFlightFixes: 0,
        encode: false,
      }),
      /target not visible.*Searchh/,
    );
  },
);
