import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CONFIG_DOCS, OPTIONAL_KEYS, planChange } from "../src/config-edit.ts";
import { defaultConfig, resolveConfig } from "../src/config.ts";
import {
  parseLaneAction,
  pickVisionModel,
  pickVisionModels,
  resolveLaneStartUrl,
} from "../src/discovery/lane-worker.ts";
import { dedupeLaneFindings, sliceLaneBudgets } from "../src/discovery/merge.ts";
import { runDoctor } from "../src/doctor.ts";
import { resolveLaneModelSpecs, visionRoleModelStatus } from "../src/models.ts";
import { profileProject } from "../src/profile/report.ts";
import { appendProfile, profileEntryFromEvent } from "../src/profile/store.ts";
import { parseStoryboard } from "../src/storyboard/parse.ts";
import { ensureProject } from "../src/workdir/layout.ts";

test("S6 config: discovery.lanes, roles.researcher.model, layer merge across global+project, and config-edit", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-cfg-"));
  try {
    const def = defaultConfig(home);
    assert.equal(def.discovery.lanes, 1);
    assert.equal(def.roles.researcher, undefined);
    assert.ok(OPTIONAL_KEYS.includes("roles.researcher.model"));
    assert.ok(CONFIG_DOCS["discovery.lanes"]);
    assert.ok(CONFIG_DOCS["roles.researcher.model"]);

    const globalCfg = path.join(home, "config.json");
    const projCfg = path.join(home, "project-config.json");
    fs.writeFileSync(
      globalCfg,
      JSON.stringify({
        discovery: { lanes: 3 },
        roles: { annotationDesigner: { model: ["anthropic/claude-sonnet-4-5"] } },
      }),
    );
    fs.writeFileSync(
      projCfg,
      JSON.stringify({
        roles: { researcher: { model: ["openai/gpt-5.4-mini"] } },
      }),
    );
    // Project researcher role MUST merge with global annotationDesigner role (never wipe it!)
    const merged = resolveConfig({
      env: { DEMO_REC_CONFIG: globalCfg },
      home,
      projectConfigFile: projCfg,
    });
    assert.equal(merged.discovery.lanes, 3);
    assert.deepEqual(merged.roles.annotationDesigner?.model, ["anthropic/claude-sonnet-4-5"]);
    assert.deepEqual(merged.roles.researcher?.model, ["openai/gpt-5.4-mini"]);

    // Env override for researcher model
    const withEnv = resolveConfig({
      env: {
        DEMO_REC_CONFIG: globalCfg,
        DEMO_REC_RESEARCHER_MODEL: "openai/gpt-5.4",
      },
      home,
    });
    assert.deepEqual(withEnv.roles.researcher?.model, ["openai/gpt-5.4"]);
    assert.deepEqual(withEnv.roles.annotationDesigner?.model, ["anthropic/claude-sonnet-4-5"]);

    // Invalid lane counts refused
    for (const bad of [0, 7, 2.5, "3"]) {
      fs.writeFileSync(globalCfg, JSON.stringify({ discovery: { lanes: bad } }));
      assert.throws(
        () => resolveConfig({ env: { DEMO_REC_CONFIG: globalCfg }, home }),
        /discovery\.lanes/,
      );
    }

    // planChange accepts discovery.lanes and roles.researcher.model
    fs.writeFileSync(globalCfg, "{}\n");
    const p1 = planChange({ global: globalCfg }, "global", "discovery.lanes", 3, {
      env: { DEMO_REC_CONFIG: globalCfg },
      home,
    });
    assert.equal(p1.after, 3);
    const p2 = planChange(
      { global: globalCfg },
      "global",
      "roles.researcher.model",
      ["anthropic/claude-sonnet-4-5"],
      { env: { DEMO_REC_CONFIG: globalCfg }, home },
    );
    assert.deepEqual(p2.after, ["anthropic/claude-sonnet-4-5"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("S6 vision model guard: auth check, session-model fallback, and doctor check", async () => {
  const models = new Map<
    string,
    {
      provider: string;
      id: string;
      api: string;
      input: string[];
      contextWindow: number;
      authed: boolean;
    }
  >([
    [
      "anthropic/claude-sonnet-4-5",
      {
        provider: "anthropic",
        id: "claude-sonnet-4-5",
        api: "anthropic",
        input: ["text", "image"],
        contextWindow: 200_000,
        authed: true,
      },
    ],
    [
      "openai/unauthed-vision",
      {
        provider: "openai",
        id: "unauthed-vision",
        api: "openai",
        input: ["text", "image"],
        contextWindow: 128_000,
        authed: false,
      },
    ],
    [
      "openai/text-only-mini",
      {
        provider: "openai",
        id: "text-only-mini",
        api: "openai",
        input: ["text"],
        contextWindow: 128_000,
        authed: true,
      },
    ],
  ]);
  const registry = {
    find: (p: string, id: string) => models.get(`${p}/${id}`),
    hasConfiguredAuth: (m: unknown) => Boolean((m as { authed?: boolean })?.authed),
  };

  // resolveLaneModelSpecs appends session model behind roles.researcher.model as fallback
  assert.deepEqual(
    resolveLaneModelSpecs(["openai/text-only-mini"], {
      provider: "anthropic",
      id: "claude-sonnet-4-5",
    }),
    ["openai/text-only-mini", "anthropic/claude-sonnet-4-5"],
  );

  const st = visionRoleModelStatus(
    ["openai/text-only-mini", "openai/unauthed-vision", "anthropic/claude-sonnet-4-5"],
    registry,
  );
  assert.equal(st[0]?.ok, false);
  assert.match(st[0]?.reason ?? "", /image/);
  assert.equal(st[1]?.ok, false);
  assert.match(st[1]?.reason ?? "", /credentials/);
  assert.equal(st[2]?.ok, true);
  assert.equal(st[2]?.hasVision, true);

  // pickVisionModels skips text-only and unauthenticated models, falling back to authenticated vision session model
  const eligible = pickVisionModels(
    ["openai/text-only-mini", "openai/unauthed-vision", "anthropic/claude-sonnet-4-5"],
    { find: registry.find, complete: async () => ({ content: [] }) },
    registry,
  );
  assert.deepEqual(
    eligible.map((e) => e.spec),
    ["anthropic/claude-sonnet-4-5"],
  );

  assert.throws(
    () =>
      pickVisionModel(
        ["openai/text-only-mini", "openai/unauthed-vision"],
        { find: registry.find, complete: async () => ({ content: [] }) },
        registry,
      ),
    /vision-capable/,
  );

  // doctor warns when discovery.lanes > 1 with text-only model, passes with vision model
  const cfg = defaultConfig(os.tmpdir());
  cfg.discovery.lanes = 3;
  cfg.roles.researcher = { model: ["openai/text-only-mini"] };
  const warnChecks = await runDoctor(cfg, { registry });
  const warnLane = warnChecks.find((c) => c.name === "researcher lane model");
  assert.equal(warnLane?.status, "warn");
  assert.match(warnLane?.detail ?? "", /no image input/);

  cfg.roles.researcher = { model: ["anthropic/claude-sonnet-4-5"] };
  const passChecks = await runDoctor(cfg, { registry });
  const passLane = passChecks.find((c) => c.name === "researcher lane model");
  assert.equal(passLane?.status, "pass");
});

test("S6 budget slicing: rejects exhausted budgets and clamps aggregate overrides to remaining pool", () => {
  const even = sliceLaneBudgets({ screens: 30, actions: 90, remainingMs: 12 * 60_000 }, 3);
  assert.equal(even.length, 3);
  assert.deepEqual(even[0], { discoveryScreens: 10, discoveryActions: 30, discoveryMinutes: 12 });

  // Oversized per-lane overrides NEVER exceed the total remaining pool
  const clamped = sliceLaneBudgets({ screens: 10, actions: 12, remainingMs: 5 * 60_000 }, 3, [
    { discoveryScreens: 50, discoveryActions: 50 },
    undefined,
    undefined,
  ]);
  const sumScreens = clamped.reduce((a, b) => a + b.discoveryScreens, 0);
  const sumActions = clamped.reduce((a, b) => a + b.discoveryActions, 0);
  assert.ok(sumScreens <= 10, `total screens ${sumScreens} <= 10`);
  assert.ok(sumActions <= 12, `total actions ${sumActions} <= 12`);
  assert.ok(clamped.every((s) => s.discoveryScreens >= 1 && s.discoveryActions >= 1));

  // Exhausted parent budgets throw cleanly
  assert.throws(
    () => sliceLaneBudgets({ screens: 1, actions: 10, remainingMs: 60_000 }, 2),
    /insufficient remaining screen budget/,
  );
  assert.throws(
    () => sliceLaneBudgets({ screens: 10, actions: 1, remainingMs: 60_000 }, 2),
    /insufficient remaining action budget/,
  );
  assert.throws(
    () => sliceLaneBudgets({ screens: 10, actions: 10, remainingMs: 0 }, 2),
    /time budget is exhausted/,
  );
});

test("S6 finding deduplication: merges cross-lane duplicates, keeps conflicting numbers & same-lane findings distinct", () => {
  const { merged, dedupedCount } = dedupeLaneFindings([
    {
      lane: "lane-1",
      area: "Analytics",
      finding: {
        kind: "meaning",
        text: "Latency breakdown immediately isolates slow SQL queries by endpoint",
        screen: "20261215-120000/l1-s002",
      },
    },
    {
      lane: "lane-2",
      area: "Traces",
      finding: {
        kind: "meaning",
        text: "Latency breakdown immediately isolates slow SQL queries per endpoint for engineers",
        screen: "20261215-120000/l2-s001",
      },
    },
    // Conflicting numbers MUST NOT collapse
    {
      lane: "lane-1",
      area: "Billing",
      finding: {
        kind: "value",
        text: "Monthly total is 14 active seats",
        screen: "20261215-120000/l1-s003",
      },
    },
    {
      lane: "lane-2",
      area: "Billing",
      finding: {
        kind: "value",
        text: "Monthly total is 24 active seats",
        screen: "20261215-120000/l2-s003",
      },
    },
    // Conflicting signed numbers ("+14%" vs "-14%") MUST NOT collapse
    {
      lane: "lane-1",
      area: "Analytics",
      finding: {
        kind: "value",
        text: "Revenue change +14% month over month",
        screen: "20261215-120000/l1-s004",
      },
    },
    {
      lane: "lane-2",
      area: "Analytics",
      finding: {
        kind: "value",
        text: "Revenue change -14% month over month",
        screen: "20261215-120000/l2-s004",
      },
    },
    // Same-lane similar findings MUST NOT collapse into each other
    {
      lane: "lane-3",
      area: "Team",
      finding: {
        kind: "strength",
        text: "Übersichtliche Rollenansicht für Teams",
        screen: "20261215-120000/l3-s001",
      },
    },
    {
      lane: "lane-3",
      area: "Team",
      finding: {
        kind: "strength",
        text: "Übersichtliche Rollenansicht für Administratoren",
        screen: "20261215-120000/l3-s002",
      },
    },
  ]);

  assert.equal(dedupedCount, 1);
  assert.equal(merged.length, 7);
  assert.deepEqual(merged[0]?.lanes, ["lane-1", "lane-2"]);
  assert.equal(merged[0]?.evidence.length, 2);
});

test("S6 storyboard parser accepts lane screen IDs and profile aggregation never double-counts nested lanes", () => {
  // Storyboard parser accepts lane-prefixed screen IDs
  const sb = parseStoryboard(`
version: 1
title: "Parallel Demo"
app: "Acme"
start_url: "http://127.0.0.1:4100/"
scenes:
  - id: 01-analytics
    title: "Analytics"
    screen: "20261215-120000/l2-s003"
    deep_link: "/analytics"
    why: "Show slow query isolation"
    so_what: "Engineers fix regressions in minutes"
    steps:
      - do: pause
        ms: 500ms
`);
  assert.equal(sb.scenes[0]?.screen, "20261215-120000/l2-s003");

  // Action parser & startUrl guard
  const a1 = parseLaneAction(
    '```json\n{"op":"act","step":"click","target":{"role":"button","name":"Inspect"}}\n```',
  );
  assert.equal(a1.op, "act");
  assert.throws(
    () => resolveLaneStartUrl("http://127.0.0.1:4100/", "https://evil.example/steal"),
    /origin/,
  );

  // Profile aggregation: nested discovery.lanes-finished (60s) inside discovery.closed (120s) totals 120s, NOT 180s
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-prof-"));
  try {
    const proj = ensureProject(root, {
      project: "prof-test",
      appName: "ProfApp",
      appUrl: "http://127.0.0.1:4100/",
    });
    const laneEv = profileEntryFromEvent({
      seq: 1,
      at: "2026-12-15T12:01:00.000Z",
      type: "discovery.lanes-finished",
      data: {
        session: "20261215-120000",
        wallMs: 60_000,
        laneCount: 3,
        speedup: 2.4,
        findings: 5,
        status: "done",
      },
    });
    const sessEv = profileEntryFromEvent({
      seq: 2,
      at: "2026-12-15T12:02:00.000Z",
      type: "discovery.closed",
      data: { session: "20261215-120000", durationMs: 120_000, screens: 15, actions: 20 },
    });
    assert.ok(laneEv && sessEv);
    appendProfile(proj.dir, laneEv);
    appendProfile(proj.dir, sessEv);

    const prof = profileProject(proj.dir);
    const discBucket = prof.stages.find((s) => s.stage === "discovery");
    assert.equal(
      discBucket?.ms,
      120_000,
      "nested lane span is not double-counted in discovery total",
    );
    assert.equal(prof.pipelineMs, 120_000);

    // Partial lane outcome preserves failed status + outcome metadata
    const partialEv = profileEntryFromEvent({
      seq: 3,
      at: "2026-12-15T12:03:00.000Z",
      type: "discovery.lanes-finished",
      data: {
        session: "20261215-120000",
        wallMs: 12_000,
        laneCount: 2,
        failedLanes: 1,
        status: "partial",
      },
    });
    assert.equal(partialEv?.status, "failed");
    assert.equal(partialEv?.detail?.outcome, "partial");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
