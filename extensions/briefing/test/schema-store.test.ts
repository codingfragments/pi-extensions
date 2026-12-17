import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MAX_TOTAL_ATTACHMENTS_BYTES, extractLocalAttachments } from "../src/attachments.ts";
import { loadConfig } from "../src/config.ts";
import { compareSemver, isCompatibleHubVersion, resolveNodeExecutable } from "../src/hub-client.ts";
import { MAX_AGENT_CREATE_BYTES } from "../src/hub.ts";
import {
  type BriefingSpec,
  MAX_BRIEFING_BYTES,
  ValidationError,
  validateBriefingSpec,
  validateFeedbackSubmission,
} from "../src/schema.ts";
import { BriefingStore, mergeDrafts } from "../src/store.ts";

function sampleSpec(): BriefingSpec {
  return {
    title: "Architecture Proposal",
    goal: "Decide between hub daemon and per-process server.",
    tray: {
      runningSummary: "Comparing daemon vs in-process lifecycle.",
      keyContext: ["Pure Node/TS", "Must survive /reload"],
    },
    chunks: [
      {
        title: "Hub Daemon",
        purpose: "Explain persistence across reloads.",
        mainPoint: "An on-demand local daemon keeps briefings alive across Pi restarts.",
        keyPoints: ["Lockfile prevents races", "SSE pushes completion instantly"],
        questions: [
          {
            question: "Which lifecycle should we use?",
            options: [
              { label: "On-demand daemon", recommended: true, tradeoffs: ["Needs lockfile"] },
              { label: "In-process", tradeoffs: ["Dies on reload"] },
            ],
          },
        ],
      },
      {
        title: "Rich Content",
        mainPoint: "Supports Markdown, Mermaid, and Vega-Lite.",
        questions: [
          {
            question: "Which renderers do you want?",
            multiSelect: true,
            options: [{ label: "Mermaid" }, { label: "Vega-Lite" }],
          },
        ],
      },
    ],
    questions: [
      {
        question: "Any other concerns?",
      },
    ],
  };
}

describe("schema validation", () => {
  it("accepts a valid briefing spec", () => {
    const validated = validateBriefingSpec(sampleSpec());
    assert.equal(validated.title, "Architecture Proposal");
    assert.equal(validated.chunks.length, 2);
  });

  it("rejects unknown top-level and nested fields", () => {
    assert.throws(() => validateBriefingSpec({ ...sampleSpec(), extra: 1 }), ValidationError);
    const badChunk = sampleSpec();
    (badChunk.chunks[0] as Record<string, unknown>).bogus = true;
    assert.throws(() => validateBriefingSpec(badChunk), ValidationError);
  });

  it("rejects duplicate option labels and invalid option counts", () => {
    const dup = sampleSpec();
    if (dup.chunks[0].questions?.[0]) {
      dup.chunks[0].questions[0].options = [{ label: "Same" }, { label: "Same" }];
    }
    assert.throws(() => validateBriefingSpec(dup), /Duplicate option label/);

    const single = sampleSpec();
    if (single.chunks[0].questions?.[0]) {
      single.chunks[0].questions[0].options = [{ label: "Only one" }];
    }
    assert.throws(() => validateBriefingSpec(single), /2-4 options/);
  });

  it("validates feedback strictly against briefing questions", () => {
    const spec = validateBriefingSpec(sampleSpec());

    const good = validateFeedbackSubmission(spec, {
      questions: [
        {
          question: "Which lifecycle should we use?",
          section: "Hub Daemon",
          selected: ["On-demand daemon"],
          answer: "Matches our reload workflow",
        },
        {
          question: "Which renderers do you want?",
          section: "Rich Content",
          selected: ["Mermaid", "Vega-Lite"],
          answer: "",
        },
        {
          question: "Any other concerns?",
          selected: [],
          answer: "",
        },
      ],
      annotations: [
        {
          location: "Section 1: Hub Daemon",
          quote: "Lockfile prevents races",
          comment: "Make sure stale locks from crashed PIDs are cleaned up.",
        },
      ],
      notes: ["Looks great overall."],
    });

    assert.equal(good.questions[0].status, "answered");
    assert.equal(good.questions[1].status, "answered");
    assert.equal(good.questions[2].status, "unresolved");
    assert.equal(good.annotations.length, 1);
    assert.equal(good.notes.length, 1);

    // Reject unknown option
    assert.throws(
      () =>
        validateFeedbackSubmission(spec, {
          questions: [
            { question: "Which lifecycle should we use?", selected: ["Unknown"], answer: "" },
            { question: "Which renderers do you want?", selected: [], answer: "" },
            { question: "Any other concerns?", selected: [], answer: "" },
          ],
          annotations: [],
          notes: [],
        }),
      /unknown option/,
    );

    // Reject multi-choice on single-select question
    assert.throws(
      () =>
        validateFeedbackSubmission(spec, {
          questions: [
            {
              question: "Which lifecycle should we use?",
              selected: ["On-demand daemon", "In-process"],
              answer: "",
            },
            { question: "Which renderers do you want?", selected: [], answer: "" },
            { question: "Any other concerns?", selected: [], answer: "" },
          ],
          annotations: [],
          notes: [],
        }),
      /at most one option/,
    );
  });
});

describe("attachments and config", () => {
  it("extracts local media attachments and skips https URLs", () => {
    const dir = mkdtempSync(join(tmpdir(), "briefing-att-"));
    try {
      const pngBytes = Buffer.from("89504e470d0a1a0a", "hex");
      writeFileSync(join(dir, "shot.png"), pngBytes);
      const spec = validateBriefingSpec({
        title: "Media Test",
        goal: "Check local image extraction",
        chunks: [
          {
            title: "Screenshots",
            mainPoint:
              "Local image ![local](shot.png?v=1) and remote ![remote](https://example.com/a.png)",
            details:
              "```markdown\n![example](shot.png)\n```\n\n   ~~~markdown\n![indented](shot.png)\n~~~~\n\n```markdown\r\n![crlf-inside](shot.png)\r\n```\r\n![crlf-outside](shot.png)",
          },
        ],
      });
      const { spec: rewritten, attachments } = extractLocalAttachments(spec, dir);
      assert.equal(attachments.length, 1);
      assert.equal(attachments[0].mime, "image/png");
      assert.match(rewritten.chunks[0].mainPoint, /__BRIEFING_MEDIA__\/[a-f0-9]{16}\.png/);
      assert.match(rewritten.chunks[0].mainPoint, /https:\/\/example\.com\/a\.png/);
      // Fenced code block examples (including indented, longer closing fences, and CRLF) must remain untouched
      assert.match(rewritten.chunks[0].details ?? "", /!\[example\]\(shot\.png\)/);
      assert.match(rewritten.chunks[0].details ?? "", /!\[indented\]\(shot\.png\)/);
      assert.match(rewritten.chunks[0].details ?? "", /!\[crlf-inside\]\(shot\.png\)/);
      assert.match(
        rewritten.chunks[0].details ?? "",
        /!\[crlf-outside\]\(__BRIEFING_MEDIA__\/[a-f0-9]{16}\.png\)/,
      );

      // Hub HTTP body budget must accommodate base64-expanded max attachments + spec
      assert.ok(
        MAX_AGENT_CREATE_BYTES >=
          Math.ceil((MAX_TOTAL_ATTACHMENTS_BYTES * 4) / 3) + MAX_BRIEFING_BYTES,
      );

      // Semver hub compatibility policy: prereleases < releases, never downgrade newer minor/patch
      assert.equal(compareSemver("1.0.0-beta.1", "1.0.0") < 0, true);
      assert.equal(compareSemver("1.0.0", "1.1.0") < 0, true);
      assert.equal(isCompatibleHubVersion("1.2.0", "1.0.0"), true);
      assert.equal(isCompatibleHubVersion("1.0.0-beta.1", "1.0.0"), false);
      assert.equal(isCompatibleHubVersion("0.9.0", "1.0.0"), false);
      assert.equal(isCompatibleHubVersion("2.0.0", "1.0.0"), false);

      // Compiled standalone Pi binary must resolve to "node" rather than spawning `pi` as the hub daemon
      assert.equal(
        resolveNodeExecutable("/Users/me/.local/share/mise/installs/pi/1.8.0/pi/pi", {}),
        "node",
      );
      assert.equal(resolveNodeExecutable("/usr/local/bin/node", {}), "/usr/local/bin/node");
      assert.equal(
        resolveNodeExecutable("/opt/pi/pi", { BRIEFING_NODE: "/custom/node" }),
        "/custom/node",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads config with strict unknown-key checking and opt-in proactive default", () => {
    const dir = mkdtempSync(join(tmpdir(), "briefing-cfg-"));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(cfgPath, JSON.stringify({ port: 8899, openBrowser: false }));
      const cfg = loadConfig({ configPath: cfgPath, env: {} });
      assert.equal(cfg.port, 8899);
      assert.equal(cfg.openBrowser, false);
      assert.equal(cfg.proactive, false);

      writeFileSync(cfgPath, JSON.stringify({ misspelled: true }));
      assert.throws(() => loadConfig({ configPath: cfgPath, env: {} }), /Unknown setting/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("BriefingStore persistence, draft merge, wait, and sweep", () => {
  it("persists briefings, merges concurrent drafts, reloads across restarts, and sweeps expired records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "briefing-store-"));
    try {
      const store1 = new BriefingStore(dir, { activeTtlMs: 5_000, finishedTtlMs: 1_000 });
      const created = store1.create(sampleSpec(), { sessionId: "sess-1", harness: "pi" });
      assert.equal(created.status, "active");

      const d1 = store1.saveDraft(created.id, {
        step: 1,
        answers: {
          "chunk:0:0": { selected: ["On-demand daemon"], answer: "v1", updatedAt: 100 },
        },
        annotations: [
          {
            id: "a1",
            location: "Section 1",
            quote: "Lockfile",
            comment: "first",
            updatedAt: 100,
          },
        ],
        notes: [{ id: "n1", text: "note 1", updatedAt: 100 }],
      });
      assert.equal(d1.revision, 1);

      // Merge second device's independent note + newer annotation edit while keeping older answer intact
      const d2 = mergeDrafts(d1, {
        answers: {
          "chunk:0:0": { selected: ["In-process"], answer: "stale", updatedAt: 50 },
        },
        annotations: [
          {
            id: "a2",
            location: "Section 2",
            quote: "Mermaid",
            comment: "second",
            updatedAt: 120,
          },
        ],
        notes: [{ id: "n2", text: "note 2", updatedAt: 130 }],
      });
      assert.equal(d2.answers["chunk:0:0"].selected[0], "On-demand daemon");
      assert.equal(d2.annotations.length, 2);
      assert.equal(d2.notes.length, 2);

      // Reload store from disk (simulates daemon restart)
      const store2 = new BriefingStore(dir, { activeTtlMs: 5_000, finishedTtlMs: 1_000 });
      const reloaded = store2.get(created.id);
      assert.ok(reloaded);
      assert.equal(reloaded.draft.revision, 1);

      // Event-driven wait wakes immediately on complete
      const waitPromise = store2.wait(created.id, 5_000);
      setTimeout(() => {
        store2.complete(created.id, {
          questions: [
            {
              question: "Which lifecycle should we use?",
              selected: ["On-demand daemon"],
              answer: "",
            },
            { question: "Which renderers do you want?", selected: ["Mermaid"], answer: "" },
            { question: "Any other concerns?", selected: [], answer: "None" },
          ],
          annotations: [],
          notes: ["Ship it"],
        });
      }, 30);

      const outcome = await waitPromise;
      assert.equal(outcome.status, "completed");
      if (outcome.status === "completed") {
        assert.equal(outcome.feedback.notes[0], "Ship it");
      }

      // Sweep expires finished record after TTL
      const removed = store2.sweep(Date.now() + 2_000);
      assert.equal(removed, 1);
      assert.equal(store2.get(created.id), undefined);

      // Active wait settles immediately when TTL sweep expires an active briefing
      const expiring = store2.create(sampleSpec(), { sessionId: "sess-exp", harness: "mcp" });
      const expWait = store2.wait(expiring.id, 10_000);
      setTimeout(() => {
        store2.sweep(Date.now() + 10_000);
      }, 25);
      const expOutcome = await expWait;
      assert.equal(expOutcome.status, "cancelled");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
