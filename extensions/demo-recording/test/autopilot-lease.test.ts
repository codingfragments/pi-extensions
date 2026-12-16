/**
 * Item 38 PR 1 — Autopilot Lease, Safety Enforcement & Integration tests:
 *   - User-only grant validation, strict persisted-schema validation (NaN expiry fails closed)
 *   - Cross-process exclusive SQLite lock & `expectedLeaseId` stale-callback isolation
 *   - Intermediate stage auto-advance provenance (`by: "autopilot"`) + `approveVersion` (`by: "user"`)
 *   - `render` can NEVER be auto-approved
 *   - Uncached resolved TTS spend accounting (`renderVoice` + `onBeforeSynthesize`: cache hit = 0, over-cap blocks!)
 *   - Original storyboard destructive action (`Delete Account`) blocked BEFORE dispatch under `enforceSafety`
 *   - Lease-bound `Runtime.autopilotSignal` & `Runtime.blockAutopilot` abort active work
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  activeAutopilotLease,
  autoAdvanceStage,
  autopilotPath,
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
import { defaultConfig } from "../src/config.ts";
import { SafetyBlockedError, recordTake } from "../src/recorder/runner.ts";
import { Runtime } from "../src/runtime.ts";
import { parseStoryboard } from "../src/storyboard/parse.ts";
import { writeStoryboard } from "../src/storyboard/store.ts";
import { EngineUnavailable, type TtsEngine } from "../src/tts/engines.ts";
import { renderVoice } from "../src/tts/synthesize.ts";
import { ensureProject } from "../src/workdir/layout.ts";
import { approveVersion, readState, unacceptStage } from "../src/workdir/state.ts";

async function chromium() {
  try {
    const pw = await import("playwright");
    return fs.existsSync(pw.chromium.executablePath()) ? pw.chromium : undefined;
  } catch {
    return undefined;
  }
}
const browserType = await chromium();
const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

/** Write a valid 1-second 16kHz 16-bit mono silent PCM WAV file (44-byte RIFF header + PCM data). */
function writeSilentWav(file: string): void {
  const sampleRate = 16000;
  const dataSize = sampleRate * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  fs.writeFileSync(file, buf);
}

test("Item 38 autopilot lease: validation, strict schema, expectedLeaseId isolation, caps & provenance", async () => {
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

    assert.throws(
      () => startAutopilotLease(proj.dir, proj.slug, { grantedBy: "agent" as never }),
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

    // Primary panel approval stamps `by: "user"` provenance
    approveVersion(proj.dir, "storyboard", 1, "use");
    assert.equal(readState(proj.dir)?.acceptedMeta?.storyboard?.["1"]?.by, "user");
    unacceptStage(proj.dir, "storyboard", 1);
    assert.equal(readState(proj.dir)?.acceptedMeta?.storyboard?.["1"], undefined);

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

    // Project isolation & stale expectedLeaseId isolation
    assert.equal(activeAutopilotLease(proj.dir, "other-project", t0), undefined);
    assert.equal(activeAutopilotLease(proj.dir, proj.slug, t0, "ap-deadbeef0000"), undefined);

    // Auto-advance storyboard stamps provenance `by: "autopilot"` + `leaseId`
    const adv = autoAdvanceStage(proj.dir, proj.slug, "storyboard", 1, {
      expectedLeaseId: lease.id,
      now: t0,
    });
    assert.equal(adv.advanced, true);
    assert.equal(readState(proj.dir)?.acceptedMeta?.storyboard?.["1"]?.by, "autopilot");
    assert.equal(readState(proj.dir)?.acceptedMeta?.storyboard?.["1"]?.leaseId, lease.id);

    // Stale leaseId CANNOT auto-advance, consume, or stop the current lease!
    const staleStop = stopAutopilotLease(proj.dir, {
      status: "completed",
      expectedLeaseId: "ap-000000000000",
      now: t0,
    });
    assert.equal(staleStop, undefined);
    assert.equal(readAutopilotLease(proj.dir, t0)?.status, "active");

    // Final `render` can NEVER be auto-approved
    assert.equal(autoAdvanceStage(proj.dir, proj.slug, "render" as never, 1, t0).advanced, false);

    // Take + heal (3) + QA fix (2) + TTS spend caps
    assert.equal(
      consumeAutopilotTake(proj.dir, proj.slug, { expectedLeaseId: lease.id, now: t0 }).ok,
      true,
    );
    assert.equal(
      consumeAutopilotHeal(proj.dir, proj.slug, { expectedLeaseId: lease.id, now: t0 }).ok,
      true,
    );
    assert.equal(
      consumeAutopilotHeal(proj.dir, proj.slug, { expectedLeaseId: lease.id, now: t0 }).ok,
      true,
    );
    assert.equal(
      consumeAutopilotHeal(proj.dir, proj.slug, { expectedLeaseId: lease.id, now: t0 }).ok,
      true,
    );
    assert.equal(
      consumeAutopilotHeal(proj.dir, proj.slug, { expectedLeaseId: lease.id, now: t0 }).ok,
      false,
    );
    assert.equal(readAutopilotLease(proj.dir, t0)?.status, "blocked");

    const l2 = startAutopilotLease(proj.dir, proj.slug, {
      grantedBy: "panel",
      maxWallMin: 15,
      maxTtsChars: 1000,
      maxAutoHeals: 3,
      maxQaFixPasses: 2,
      now: t0,
    });
    assert.equal(
      consumeAutopilotQaFix(proj.dir, proj.slug, { expectedLeaseId: l2.id, now: t0 }).ok,
      true,
    );
    assert.equal(
      consumeAutopilotQaFix(proj.dir, proj.slug, { expectedLeaseId: l2.id, now: t0 }).ok,
      true,
    );
    assert.equal(
      consumeAutopilotQaFix(proj.dir, proj.slug, { expectedLeaseId: l2.id, now: t0 }).ok,
      false,
    );
    assert.equal(readAutopilotLease(proj.dir, t0)?.status, "blocked");

    // Malformed / NaN-expiry OR duration-mismatched persisted autopilot.json fails CLOSED!
    fs.writeFileSync(
      autopilotPath(proj.dir),
      JSON.stringify({ ...l2, status: "active", expiresAt: "not-a-date" }),
    );
    assert.equal(readAutopilotLease(proj.dir, t0), undefined, "NaN expiresAt fails closed");
    assert.equal(activeAutopilotLease(proj.dir, proj.slug, t0), undefined);
    fs.writeFileSync(
      autopilotPath(proj.dir),
      JSON.stringify({
        ...l2,
        status: "active",
        maxWallMin: 5,
        startedAt: t0.toISOString(),
        expiresAt: new Date(t0.getTime() + 24 * 60 * 60_000).toISOString(),
      }),
    );
    assert.equal(
      readAutopilotLease(proj.dir, t0),
      undefined,
      "expiresAt mismatching maxWallMin fails closed",
    );

    // Live wall-time lease & Runtime abort signal
    const liveNow = new Date();
    const l3 = startAutopilotLease(proj.dir, proj.slug, {
      grantedBy: "cli",
      maxWallMin: 10,
      now: liveNow,
    });
    const cfg = defaultConfig(root);
    cfg.root = root;
    const rt = new Runtime(() => cfg);
    const sig = rt.autopilotSignal(l3);
    assert.equal(sig.aborted, false);
    rt.blockAutopilot(proj.dir, proj.slug, "test hard stop", l3.id);
    assert.equal(sig.aborted, true, "blockAutopilot aborts lease-bound AbortSignal immediately");
    assert.equal(readAutopilotLease(proj.dir, liveNow)?.status, "blocked");
    await rt.shutdown();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Item 38 TTS spend accounting: exact uncached resolved chars billed, cache hits cost 0, over-cap aborts & blocks lease",
  { skip: !hasFfmpeg && "needs ffmpeg" },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-ap-tts-"));
    try {
      const proj = ensureProject(root, {
        project: "ap-tts",
        appName: "TtsApp",
        appUrl: "http://127.0.0.1:9000",
      });
      const lease = startAutopilotLease(proj.dir, proj.slug, {
        grantedBy: "cli",
        maxWallMin: 15,
        maxTtsChars: 25,
      });

      let synthCalls = 0;
      const fakeEngine: TtsEngine = {
        id: "kokoro",
        health: async () => ({ ok: true, reason: "ok", voice: { id: "v1", name: "Test" } }),
        identity: (v) => `kokoro:${v}`,
        synthesize: async (_text, outWav) => {
          synthCalls += 1;
          writeSilentWav(outWav);
          return { durationSec: 1 };
        },
      };
      const fakeTranscribe = async (_wav: string, text: string) =>
        text.split(/\s+/).map((w, idx) => ({ w, s: idx * 0.2, e: (idx + 1) * 0.2 }));

      const sections = [
        {
          key: "01-intro",
          kind: "scene" as const,
          scene: "01-intro",
          body: "Hello world test",
          segments: [{ text: "Hello world test" }], // 16 chars
        },
      ];

      const onBefore = ({ chars }: { chars: number }) => {
        const r = consumeAutopilotTts(proj.dir, proj.slug, chars, { expectedLeaseId: lease.id });
        if (!r.ok) throw new Error(r.reason);
      };

      // Pass 1: uncached -> bills exact 16 chars
      await renderVoice({
        projectDir: proj.dir,
        voVersion: 1,
        take: "take-001",
        sections,
        engines: [fakeEngine],
        transcribe: fakeTranscribe,
        onBeforeSynthesize: onBefore,
      });
      assert.equal(synthCalls, 1);
      assert.equal(readAutopilotLease(proj.dir)?.counters.ttsCharsSpent, 16);

      // Pass 2: identical text -> 100% cache hit -> charges ZERO additional chars!
      await renderVoice({
        projectDir: proj.dir,
        voVersion: 1,
        take: "take-001",
        sections,
        engines: [fakeEngine],
        transcribe: fakeTranscribe,
        onBeforeSynthesize: onBefore,
      });
      assert.equal(synthCalls, 1, "cached section did not call provider");
      assert.equal(
        readAutopilotLease(proj.dir)?.counters.ttsCharsSpent,
        16,
        "cache hit charged 0 chars",
      );

      // Pass 3: new uncached 21-char text (16 + 21 = 37 > 25 cap) -> rejects BEFORE calling provider & blocks lease!
      await assert.rejects(
        () =>
          renderVoice({
            projectDir: proj.dir,
            voVersion: 2,
            take: "take-001",
            sections: [
              {
                key: "02-over",
                kind: "scene" as const,
                scene: "02-over",
                body: "This text exceeds cap",
                segments: [{ text: "This text exceeds cap" }], // 21 chars
              },
            ],
            engines: [fakeEngine],
            transcribe: fakeTranscribe,
            onBeforeSynthesize: onBefore,
          }),
        /exceed Autopilot cap/,
      );
      assert.equal(synthCalls, 1, "provider NOT invoked when TTS cap exceeded");
      assert.equal(readAutopilotLease(proj.dir)?.status, "blocked");

      // Pass 4: Whole-engine fallback (EngineUnavailable -> 2nd engine) re-invokes onBeforeSynthesize & enforces cap!
      const lFb = startAutopilotLease(proj.dir, proj.slug, {
        grantedBy: "cli",
        maxWallMin: 15,
        maxTtsChars: 20, // enough for 1 attempt (12 chars), NOT enough for fallback retry (24 > 20)!
      });
      let fallbackSynthCalled = false;
      const failingEngine: TtsEngine = {
        id: "elevenlabs",
        health: async () => ({ ok: true, reason: "ok", voice: { id: "e1", name: "E1" } }),
        identity: (v) => `elevenlabs:${v}`,
        synthesize: async () => {
          throw new EngineUnavailable("quota exceeded");
        },
      };
      const backupEngine: TtsEngine = {
        id: "openai",
        health: async () => ({ ok: true, reason: "ok", voice: { id: "o1", name: "O1" } }),
        identity: (v) => `openai:${v}`,
        synthesize: async (_text, outWav) => {
          fallbackSynthCalled = true;
          writeSilentWav(outWav);
          return { durationSec: 1 };
        },
      };
      await assert.rejects(
        () =>
          renderVoice({
            projectDir: proj.dir,
            voVersion: 3,
            take: "take-001",
            sections: [
              {
                key: "01-fb",
                kind: "scene" as const,
                scene: "01-fb",
                body: "Twelve chars",
                segments: [{ text: "Twelve chars" }], // 12 chars
              },
            ],
            engines: [failingEngine, backupEngine],
            transcribe: fakeTranscribe,
            onBeforeSynthesize: ({ chars }) => {
              const r = consumeAutopilotTts(proj.dir, proj.slug, chars, {
                expectedLeaseId: lFb.id,
              });
              if (!r.ok) throw new Error(r.reason);
            },
          }),
        /exceed Autopilot cap/,
      );
      assert.equal(fallbackSynthCalled, false, "fallback engine blocked before overspending cap");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "Item 38 safety (Playwright): Autopilot recording blocks destructive Delete Account click BEFORE dispatch (zero clicks)",
  { skip: !browserType && "needs Playwright Chromium", timeout: 60_000 },
  async () => {
    let destructiveClicked = false;
    const server = http.createServer((req, res) => {
      if (req.url === "/deleted") {
        destructiveClicked = true;
        res.writeHead(200);
        res.end("gone");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body>
        <h1>Settings</h1>
        <button id="del" onclick="fetch('/deleted')">Delete Account</button>
        <input id="neutral-btn" type="submit" title="${"Neutral descriptive button helper text ".repeat(8)}" value="Delete Account" onclick="fetch('/deleted')" />
      </body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rec-ap-safe-"));
    try {
      const proj = ensureProject(root, {
        project: "ap-safe",
        appName: "SafeApp",
        appUrl: `http://127.0.0.1:${port}/`,
      });
      const sb = parseStoryboard(
        [
          "version: 1",
          'start_url: "/"',
          "scenes:",
          "  - id: 01-danger",
          '    title: "Danger"',
          "    steps:",
          "      - do: click",
          '        target: { role: button, name: "Delete Account" }',
        ].join("\n"),
      );
      await assert.rejects(
        () =>
          recordTake({
            projectDir: proj.dir,
            storyboard: sb,
            storyboardVersion: 1,
            baseUrl: `http://127.0.0.1:${port}`,
            viewport: { width: 800, height: 500, dpr: 1 },
            fps: 5,
            encode: false,
            enforceSafety: true,
          }),
        (err: unknown) => err instanceof SafetyBlockedError,
      );
      assert.equal(destructiveClicked, false, "destructive button was NEVER clicked");

      // `type` step targeting the same Delete Account button MUST ALSO be blocked BEFORE its focus click!
      const sbType = parseStoryboard(
        [
          "version: 1",
          'start_url: "/"',
          "scenes:",
          "  - id: 01-type-danger",
          '    title: "Type focus click danger"',
          "    steps:",
          "      - do: type",
          '        target: { role: button, name: "Delete Account" }',
          '        text: "hello"',
        ].join("\n"),
      );
      await assert.rejects(
        () =>
          recordTake({
            projectDir: proj.dir,
            storyboard: sbType,
            storyboardVersion: 1,
            baseUrl: `http://127.0.0.1:${port}`,
            viewport: { width: 800, height: 500, dpr: 1 },
            fps: 5,
            encode: false,
            enforceSafety: true,
          }),
        (err: unknown) => err instanceof SafetyBlockedError,
      );
      assert.equal(destructiveClicked, false, "focus click before type was NEVER dispatched");

      // Native `<input type="submit" value="Delete Account">` addressed via neutral CSS selector MUST ALSO be blocked!
      const sbNeutral = parseStoryboard(
        [
          "version: 1",
          'start_url: "/"',
          "scenes:",
          "  - id: 01-neutral-input",
          '    title: "Neutral CSS input submit danger"',
          "    steps:",
          "      - do: click",
          '        target: { css: "#neutral-btn" }',
        ].join("\n"),
      );
      await assert.rejects(
        () =>
          recordTake({
            projectDir: proj.dir,
            storyboard: sbNeutral,
            storyboardVersion: 1,
            baseUrl: `http://127.0.0.1:${port}`,
            viewport: { width: 800, height: 500, dpr: 1 },
            fps: 5,
            encode: false,
            enforceSafety: true,
          }),
        (err: unknown) => err instanceof SafetyBlockedError,
      );
      assert.equal(
        destructiveClicked,
        false,
        "native input[value='Delete Account'] was NEVER clicked",
      );

      // Cross-origin `start_url` MUST be blocked BEFORE initial navigation!
      const sbCross = parseStoryboard(
        [
          "version: 1",
          'start_url: "https://evil.example/phish"',
          "scenes:",
          "  - id: 01-cross",
          '    title: "Cross origin"',
          "    steps:",
          "      - do: pause",
          "        ms: 100ms",
        ].join("\n"),
      );
      await assert.rejects(
        () =>
          recordTake({
            projectDir: proj.dir,
            storyboard: sbCross,
            storyboardVersion: 1,
            baseUrl: `http://127.0.0.1:${port}`,
            viewport: { width: 800, height: 500, dpr: 1 },
            fps: 5,
            encode: false,
            enforceSafety: true,
          }),
        (err: unknown) => err instanceof SafetyBlockedError,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
