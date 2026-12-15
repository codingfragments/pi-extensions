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
  resolveLaneStartUrl,
} from "../src/discovery/lane-worker.ts";
import { dedupeLaneFindings, sliceLaneBudgets } from "../src/discovery/merge.ts";
import { runDoctor } from "../src/doctor.ts";
import { resolveLaneModelSpecs, visionRoleModelStatus } from "../src/models.ts";
import { profileEntryFromEvent } from "../src/profile/store.ts";

test("S6 config: discovery.lanes and roles.researcher.model validation, env override, and config-edit", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-s6-cfg-"));
  try {
    const def = defaultConfig(home);
    assert.equal(def.discovery.lanes, 1);
    assert.equal(def.roles.researcher, undefined);
    assert.ok(OPTIONAL_KEYS.includes("roles.researcher.model"));
    assert.ok(CONFIG_DOCS["discovery.lanes"]);
    assert.ok(CONFIG_DOCS["roles.researcher.model"]);

    const cfgFile = path.join(home, "config.json");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        discovery: { lanes: 3 },
        roles: { researcher: { model: ["anthropic/claude-sonnet-4-5", "openai/gpt-5.4-mini"] } },
      }),
    );
    const resolved = resolveConfig({ env: { DEMO_REC_CONFIG: cfgFile }, home });
    assert.equal(resolved.discovery.lanes, 3);
    assert.deepEqual(resolved.roles.researcher?.model, [
      "anthropic/claude-sonnet-4-5",
      "openai/gpt-5.4-mini",
    ]);

    // Env override for researcher model
    const withEnv = resolveConfig({
      env: {
        DEMO_REC_CONFIG: cfgFile,
        DEMO_REC_RESEARCHER_MODEL: "openai/gpt-5.4",
      },
      home,
    });
    assert.deepEqual(withEnv.roles.researcher?.model, ["openai/gpt-5.4"]);

    // Invalid lane counts refused
    for (const bad of [0, 7, 2.5, "3"]) {
      fs.writeFileSync(cfgFile, JSON.stringify({ discovery: { lanes: bad } }));
      assert.throws(
        () => resolveConfig({ env: { DEMO_REC_CONFIG: cfgFile }, home }),
        /discovery\.lanes/,
      );
    }

    // planChange accepts discovery.lanes and roles.researcher.model
    fs.writeFileSync(cfgFile, "{}\n");
    const p1 = planChange({ global: cfgFile }, "global", "discovery.lanes", 3, {
      env: { DEMO_REC_CONFIG: cfgFile },
      home,
    });
    assert.equal(p1.after, 3);
    const p2 = planChange(
      { global: cfgFile },
      "global",
      "roles.researcher.model",
      ["anthropic/claude-sonnet-4-5"],
      { env: { DEMO_REC_CONFIG: cfgFile }, home },
    );
    assert.deepEqual(p2.after, ["anthropic/claude-sonnet-4-5"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("S6 vision model guard and doctor check", async () => {
  const models = new Map<
    string,
    { provider: string; id: string; api: string; input: string[]; contextWindow: number }
  >([
    [
      "anthropic/claude-sonnet-4-5",
      {
        provider: "anthropic",
        id: "claude-sonnet-4-5",
        api: "anthropic",
        input: ["text", "image"],
        contextWindow: 200_000,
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
      },
    ],
  ]);
  const registry = {
    find: (p: string, id: string) => models.get(`${p}/${id}`),
    hasConfiguredAuth: () => true,
  };

  assert.deepEqual(
    resolveLaneModelSpecs(undefined, { provider: "anthropic", id: "claude-sonnet-4-5" }),
    ["anthropic/claude-sonnet-4-5"],
  );
  assert.deepEqual(
    resolveLaneModelSpecs(["openai/text-only-mini"], {
      provider: "anthropic",
      id: "claude-sonnet-4-5",
    }),
    ["openai/text-only-mini"],
  );

  const st = visionRoleModelStatus(
    ["openai/text-only-mini", "anthropic/claude-sonnet-4-5"],
    registry,
  );
  assert.equal(st[0]?.ok, false);
  assert.match(st[0]?.reason ?? "", /image/);
  assert.equal(st[1]?.ok, true);
  assert.equal(st[1]?.hasVision, true);

  // pickVisionModel skips text-only and picks image-capable model
  const picked = pickVisionModel(["openai/text-only-mini", "anthropic/claude-sonnet-4-5"], {
    find: registry.find,
    complete: async () => ({ content: [] }),
  });
  assert.equal(picked.spec, "anthropic/claude-sonnet-4-5");

  assert.throws(
    () =>
      pickVisionModel(["openai/text-only-mini"], {
        find: registry.find,
        complete: async () => ({ content: [] }),
      }),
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

test("S6 pure helpers: budget slicing, finding dedupe, action parser, startUrl guard, and profile mapping", () => {
  const slices = sliceLaneBudgets({ screens: 30, actions: 90, minutes: 12 }, 3);
  assert.equal(slices.length, 3);
  assert.deepEqual(slices[0], { discoveryScreens: 10, discoveryActions: 30, discoveryMinutes: 12 });

  // Dedupe collapses similar findings across lanes and merges both screens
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
    {
      lane: "lane-2",
      area: "Billing",
      finding: {
        kind: "value",
        text: "Monthly invoice total is $4,820 across 14 seats",
        screen: "20261215-120000/l2-s003",
      },
    },
  ]);
  assert.equal(dedupedCount, 1);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0]?.lanes, ["lane-1", "lane-2"]);
  assert.equal(merged[0]?.evidence.length, 2);

  // Action parser handles markdown fences and validates shapes
  const a1 = parseLaneAction(
    '```json\n{"op":"act","step":"click","target":{"role":"button","name":"Inspect"}}\n```',
  );
  assert.equal(a1.op, "act");
  if (a1.op === "act") assert.equal(a1.step, "click");
  const a2 = parseLaneAction('{"op":"finding","kind":"meaning","text":"Clear contrast"}');
  assert.equal(a2.op, "finding");
  assert.throws(
    () => parseLaneAction('{"op":"finding","kind":"bogus","text":"x"}'),
    /invalid finding kind/,
  );
  assert.throws(() => parseLaneAction("not json"), /no JSON object/);

  // Same-origin guard on startUrl
  assert.equal(
    resolveLaneStartUrl("http://127.0.0.1:4100/", "/billing"),
    "http://127.0.0.1:4100/billing",
  );
  assert.throws(
    () => resolveLaneStartUrl("http://127.0.0.1:4100/", "https://evil.example/steal"),
    /same-origin|origin/,
  );

  // Profile store maps discovery.lanes-finished cleanly
  const pe = profileEntryFromEvent({
    seq: 1,
    at: "2026-12-15T12:00:00.000Z",
    type: "discovery.lanes-finished",
    data: { session: "20261215-120000", wallMs: 4200, laneCount: 3, speedup: 2.4, findings: 5 },
  });
  assert.equal(pe?.stage, "discovery");
  assert.equal(pe?.op, "lanes");
  assert.equal(pe?.ms, 4200);
});
