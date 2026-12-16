/**
 * Item 38 PR 1 — Autopilot Run Lease tests:
 *   - User-only grant validation (`grantedBy: "panel" | "cli"`), bounds & atomic persistence
 *   - Wall-time expiry auto-transition (`active` -> `expired`) & project-slug isolation
 *   - Intermediate stage auto-advance (`storyboard`, `recording`, `vo`, `annotations`) stamping
 *     `acceptedMeta[stage][v] = { by: "autopilot", leaseId, at }`, NEVER allowing `render`!
 *   - TTS spend ceiling fail-closed blocking, recording auto-heal cap (3), QA fix-pass cap (2)
 *   - `unacceptStage` clears provenance metadata
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  activeAutopilotLease,
  autoAdvanceStage,
  consumeAutopilotHeal,
  consumeAutopilotQaFix,
  consumeAutopilotTake,
  consumeAutopilotTts,
  formatAutopilotStatus,
  readAutopilotLease,
  remainingAutopilotMs,
  startAutopilotLease,
  stopAutopilotLease,
} from "../src/autopilot/lease.ts";
import { writeStoryboard } from "../src/storyboard/store.ts";
import { ensureProject } from "../src/workdir/layout.ts";
import { readState, unacceptStage } from "../src/workdir/state.ts";

test("Item 38 autopilot lease: grant validation, expiry, project isolation, caps & provenance", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-ap-"));
  try {
    const proj = ensureProject(root, {
      project: "ap-demo",
      appName: "ApApp",
      appUrl: "http://127.0.0.1:9000",
    });
    writeStoryboard(
      proj.dir,
      `version: 1\nstart_url: "/"\nscenes:\n  - id: 01-home\n    title: "Home"\n    steps:\n      - do: goto\n        url: "/"\n`,
    );

    // Invalid granter or out-of-range caps rejected
    assert.throws(
      () =>
        startAutopilotLease(proj.dir, proj.slug, {
          grantedBy: "agent" as never,
        }),
      /granted by "panel" or "cli"/,
    );
    assert.throws(
      () => startAutopilotLease(proj.dir, proj.slug, { grantedBy: "cli", maxWallMin: 2 }),
      /maxWallMin/,
    );
    assert.throws(
      () => startAutopilotLease(proj.dir, proj.slug, { grantedBy: "cli", maxAutoHeals: 9 }),
      /maxAutoHeals/,
    );

    const t0 = new Date("2026-12-16T08:00:00Z");
    const lease = startAutopilotLease(proj.dir, proj.slug, {
      grantedBy: "cli",
      maxWallMin: 30,
      maxTtsChars: 1000,
      maxAutoHeals: 3,
      maxQaFixPasses: 2,
      now: t0,
    });
    assert.equal(lease.status, "active");
    assert.equal(remainingAutopilotMs(lease, t0), 30 * 60_000);
    assert.match(formatAutopilotStatus(lease, t0), /ACTIVE/);

    // Project isolation: mismatched project slug NEVER gets an active lease!
    assert.equal(activeAutopilotLease(proj.dir, "other-project", t0), undefined);
    assert.ok(activeAutopilotLease(proj.dir, proj.slug, t0));

    // Auto-advance storyboard stamps provenance `by: "autopilot"` + `leaseId`
    const adv = autoAdvanceStage(proj.dir, proj.slug, "storyboard", 1, t0);
    assert.equal(adv.advanced, true);
    const st = readState(proj.dir);
    assert.equal(st?.acceptedMeta?.storyboard?.["1"]?.by, "autopilot");
    assert.equal(st?.acceptedMeta?.storyboard?.["1"]?.leaseId, lease.id);
    assert.equal(readAutopilotLease(proj.dir, t0)?.counters.autoApprovals, 1);

    // Final `render` can NEVER be auto-approved even if called directly!
    const badRender = autoAdvanceStage(proj.dir, proj.slug, "render" as never, 1, t0);
    assert.equal(badRender.advanced, false);

    // Unaccept cleans up acceptedMeta
    unacceptStage(proj.dir, "storyboard", 1);
    assert.equal(readState(proj.dir)?.acceptedMeta?.storyboard?.["1"], undefined);

    // Take consumption works while active
    const tk = consumeAutopilotTake(proj.dir, proj.slug, t0);
    assert.equal(tk.ok, true);
    assert.equal(readAutopilotLease(proj.dir, t0)?.counters.takesStarted, 1);

    // Auto-heal cap = 3 -> 1, 2, 3 succeed; 4th blocks lease!
    assert.equal(consumeAutopilotHeal(proj.dir, proj.slug, t0).ok, true);
    assert.equal(consumeAutopilotHeal(proj.dir, proj.slug, t0).ok, true);
    assert.equal(consumeAutopilotHeal(proj.dir, proj.slug, t0).ok, true);
    const heal4 = consumeAutopilotHeal(proj.dir, proj.slug, t0);
    assert.equal(heal4.ok, false);
    assert.equal(readAutopilotLease(proj.dir, t0)?.status, "blocked");

    // Start fresh lease to test QA fix cap (2) and TTS spend cap (1000 chars)
    const l2 = startAutopilotLease(proj.dir, proj.slug, {
      grantedBy: "panel",
      maxWallMin: 15,
      maxTtsChars: 1000,
      maxAutoHeals: 3,
      maxQaFixPasses: 2,
      now: t0,
    });
    assert.equal(l2.status, "active");
    assert.equal(consumeAutopilotQaFix(proj.dir, proj.slug, t0).ok, true);
    assert.equal(consumeAutopilotQaFix(proj.dir, proj.slug, t0).ok, true);
    const qa3 = consumeAutopilotQaFix(proj.dir, proj.slug, t0);
    assert.equal(qa3.ok, false);
    assert.equal(readAutopilotLease(proj.dir, t0)?.status, "blocked");

    // Fresh lease for TTS spend ceiling
    startAutopilotLease(proj.dir, proj.slug, {
      grantedBy: "panel",
      maxWallMin: 15,
      maxTtsChars: 1000,
      now: t0,
    });
    assert.equal(consumeAutopilotTts(proj.dir, proj.slug, 600, t0).ok, true);
    const overTts = consumeAutopilotTts(proj.dir, proj.slug, 500, t0);
    assert.equal(overTts.ok, false);
    assert.equal(readAutopilotLease(proj.dir, t0)?.status, "blocked");
    assert.equal(
      readAutopilotLease(proj.dir, t0)?.counters.ttsCharsSpent,
      600,
      "over-cap spend rejected without debiting",
    );

    // Fresh lease for wall-time expiry & manual stop
    startAutopilotLease(proj.dir, proj.slug, {
      grantedBy: "cli",
      maxWallMin: 10,
      now: t0,
    });
    const afterExpiry = new Date(t0.getTime() + 10 * 60_000 + 1);
    assert.equal(activeAutopilotLease(proj.dir, proj.slug, afterExpiry), undefined);
    assert.equal(readAutopilotLease(proj.dir, afterExpiry)?.status, "expired");

    startAutopilotLease(proj.dir, proj.slug, { grantedBy: "cli", maxWallMin: 20, now: t0 });
    const stopped = stopAutopilotLease(proj.dir, {
      status: "stopped",
      reason: "user clicked Stop",
      now: t0,
    });
    assert.equal(stopped?.status, "stopped");
    assert.equal(activeAutopilotLease(proj.dir, proj.slug, t0), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
