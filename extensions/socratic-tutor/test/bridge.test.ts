import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SIDECAR_PREFIX,
  buildSidecarSystemPrompt,
  formatLearnerReply,
  formatPivotMessage,
  formatQuickCommand,
} from "../src/bridge.ts";
import { addTutorTurn, createSession, pivotFromNode } from "../src/store.ts";

describe("socratic-tutor bridge", () => {
  it("formats learner replies with topic, branch, and focus context", () => {
    const session = createSession({
      topic: "HTTP/3 QUIC",
      concepts: [{ id: "hol", title: "Head-of-line blocking", level: 2, status: "active" }],
    });
    session.focusConceptId = "hol";

    const msg = formatLearnerReply(session, "Because TCP delivers one ordered byte stream.");
    assert.ok(msg.startsWith(SIDECAR_PREFIX));
    assert.match(msg, /HTTP\/3 QUIC/);
    assert.match(msg, /Head-of-line blocking 2\/5/);
    assert.match(msg, /socratic_tutor_turn/);
  });

  it("formats quick Socratic commands clearly", () => {
    const session = createSession({ topic: "Git Internals" });
    assert.match(formatQuickCommand(session, "harder"), /difficulty="harder"/);
    assert.match(formatQuickCommand(session, "just_tell_me"), /override Socratic mode/i);
    assert.match(formatQuickCommand(session, "review"), /spaced-review/i);
  });

  it("includes restored skill map and ancestry on time-travel pivots", () => {
    const session = createSession({
      topic: "Distributed Locks",
      concepts: [{ id: "fencing", title: "Fencing tokens", level: 2, status: "active" }],
    });
    const n1 = addTutorTurn(session, {
      kind: "decision",
      title: "GC pause scenario",
      summary: "Client pauses past lease TTL",
      prompt: "What happens if client A wakes up after its lock expired?",
      conceptId: "fencing",
      isSplitPoint: true,
    });
    const { branch } = pivotFromNode(session, {
      targetNodeId: n1.id,
      branchName: "Clock skew angle",
      pivotPrompt: "What if wall clocks drift instead of GC pauses?",
    });

    const msg = formatPivotMessage(
      session,
      n1.id,
      branch.name,
      "What if wall clocks drift instead of GC pauses?",
    );
    assert.match(msg, /TIME-TRAVEL PIVOT/);
    assert.match(msg, /Clock skew angle/);
    assert.match(msg, /Fencing tokens/);
    assert.match(msg, /GC pause scenario/);
    assert.match(msg, /wall clocks drift/);
  });

  it("builds a focused sidecar system prompt addendum", () => {
    const session = createSession({ topic: "B-Trees" });
    const prompt = buildSidecarSystemPrompt(session);
    assert.match(prompt, /socratic_tutor_turn/);
    assert.match(prompt, /socratic_tutor_visual/);
    assert.match(prompt, /isSplitPoint/);
  });
});
