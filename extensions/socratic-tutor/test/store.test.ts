import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  SessionStore,
  addLearnerReply,
  addTutorTurn,
  attachArtifact,
  createSession,
  exportSaveState,
  getLineage,
  moveArtifact,
  overallPercent,
  parseSaveState,
  pivotFromNode,
  removeArtifact,
  renderAsciiSkillMap,
  switchBranch,
  updateSkillMap,
} from "../src/store.ts";

describe("socratic-tutor store", () => {
  it("computes overall mastery and renders ASCII skill map with block bars", () => {
    const session = createSession({
      topic: "Raft Consensus",
      concepts: [
        { id: "terms", title: "Election terms", level: 4, status: "mastered" },
        { id: "log", title: "Log replication", level: 3, status: "active" },
        { id: "safety", title: "Leader completeness", level: 1, status: "active" },
      ],
      dependencies: [{ from: "terms", to: "log", kind: "prerequisite" }],
    });
    session.focusConceptId = "log";

    assert.equal(overallPercent(session), 53);
    const ascii = renderAsciiSkillMap(session);
    assert.match(ascii, /Topic: Raft Consensus/);
    assert.match(ascii, /53%/);
    assert.match(ascii, /\u2588/);
    assert.match(ascii, /\u2591/);
    assert.match(ascii, /Election terms.*4\/5.*independent/);
    assert.match(ascii, /Log replication.*3\/5.*<- current focus/);
  });

  it("emits celebration events on level up, mastery, demotion, and completion", () => {
    const session = createSession({
      topic: "TCP",
      targetLevel: 4,
      concepts: [{ id: "cwnd", title: "Congestion window", level: 1, status: "active" }],
    });

    const up = updateSkillMap(session, {
      concepts: [
        { id: "cwnd", level: 3, evidenceDelta: 2, unpromptedRecallPassed: true, reason: "solid" },
      ],
    });
    assert.equal(up.length, 1);
    assert.equal(up[0]?.kind, "level_up");
    assert.equal(session.streak, 1);

    const mastered = updateSkillMap(session, {
      concepts: [{ id: "cwnd", level: 4, addMisconception: "confuses rwnd and cwnd" }],
      phase: "completed",
    });
    assert.deepEqual(
      mastered.map((e) => e.kind),
      ["mastered", "completed"],
    );
    assert.equal(session.concepts[0]?.misconceptions.length, 1);

    const down = updateSkillMap(session, {
      concepts: [{ id: "cwnd", level: 2, resolveMisconception: "rwnd" }],
    });
    assert.equal(down[0]?.kind, "level_down");
    assert.equal(session.streak, 0);
    assert.equal(session.concepts[0]?.misconceptions.length, 0);
  });

  it("pivots back in time, restores exact skill snapshot, and preserves old branches", () => {
    const session = createSession({
      topic: "Rust Lifetimes",
      concepts: [
        { id: "borrow", title: "Borrow checker", level: 1, status: "active" },
        { id: "elision", title: "Lifetime elision", level: 0, status: "unseen" },
      ],
    });

    const beat1 = addTutorTurn(session, {
      kind: "question",
      title: "Shared vs mutable refs",
      summary: "Why aliasing + mutation breaks memory safety",
      prompt: "What happens if two mutable references point to the same Vec?",
      conceptId: "borrow",
      isSplitPoint: true,
      splitReason: "Core aliasing invariant",
    });
    addLearnerReply(session, "Reallocation could invalidate the second pointer.");
    updateSkillMap(session, {
      concepts: [{ id: "borrow", level: 3, evidenceDelta: 1 }],
    });

    const beat2 = addTutorTurn(session, {
      kind: "question",
      title: "Elision rules",
      summary: "Exploring lifetime elision on return references",
      prompt: "Given fn pick(a: &str, b: &str) -> &str, why does rustc refuse?",
      conceptId: "elision",
    });
    updateSkillMap(session, {
      concepts: [
        { id: "borrow", level: 4, evidenceDelta: 2, unpromptedRecallPassed: true },
        { id: "elision", level: 2, addMisconception: "assumes compiler picks first param" },
      ],
    });
    attachArtifact(session, {
      type: "code",
      title: "Ambiguous signature",
      language: "rust",
      code: "fn pick(a: &str, b: &str) -> &str { a }",
      expectedOutput: "error[E0106]: missing lifetime specifier",
    });

    assert.equal(session.concepts[0]?.level, 4);
    assert.equal(session.concepts[1]?.level, 2);
    assert.equal(getLineage(session).length, 3);

    // Pivot back to beat1 (where borrow was 3 and elision was 0!)
    const { branch, node } = pivotFromNode(session, {
      targetNodeId: beat1.id,
      branchName: "Deep dive on interior mutability",
      pivotPrompt: "What if we use RefCell instead?",
    });

    assert.equal(session.activeBranchId, branch.id);
    assert.equal(session.activeNodeId, node.id);
    assert.equal(node.parentId, beat1.id);
    assert.equal(session.concepts[0]?.level, 3);
    assert.equal(session.concepts[1]?.level, 0);
    assert.equal(session.concepts[1]?.misconceptions.length, 0);
    assert.deepEqual(
      getLineage(session).map((n) => n.id),
      [session.rootNodeId, beat1.id, node.id],
    );

    // Switch back to main branch -> restores beat2's skill levels!
    switchBranch(session, "b-main");
    assert.equal(session.activeNodeId, beat2.id);
    assert.equal(session.concepts[0]?.level, 4);
    assert.equal(session.concepts[1]?.level, 2);
    assert.equal(session.concepts[1]?.misconceptions.length, 1);
  });

  it("moves and removes artifacts between nodes", () => {
    const session = createSession({
      topic: "Pipes",
      concepts: [{ id: "p", title: "Pipes", level: 1, status: "active" }],
    });
    const n1 = addTutorTurn(session, {
      kind: "question",
      title: "Beat one",
      summary: "First beat",
      prompt: "Question one?",
    });
    const n2 = addTutorTurn(session, {
      kind: "question",
      title: "Beat two",
      summary: "Second beat",
      prompt: "Question two?",
    });
    const art = attachArtifact(session, {
      type: "svg",
      title: "Diagram",
      svg: "<svg></svg>",
    });

    // Landed on the active node (n2); move it back to n1.
    assert.equal(session.nodes[n2.id]?.artifacts.length, 1);
    const moved = moveArtifact(session, art.id, n1.id);
    assert.equal(moved?.fromNodeId, n2.id);
    assert.equal(moved?.toNodeId, n1.id);
    assert.equal(session.nodes[n1.id]?.artifacts.length, 1);
    assert.equal(session.nodes[n2.id]?.artifacts.length, 0);
    assert.ok(session.nodes[n1.id]?.messages.some((m) => m.artifactIds?.includes(art.id)));
    assert.ok(!session.nodes[n2.id]?.messages.some((m) => m.artifactIds?.includes(art.id)));

    assert.equal(removeArtifact(session, art.id), true);
    assert.equal(session.nodes[n1.id]?.artifacts.length, 0);
    assert.equal(removeArtifact(session, art.id), false);
  });

  it("round-trips save state export and parse", () => {
    const session = createSession({
      topic: "SQL Query Planner",
      targetLevel: 5,
      concepts: [
        { id: "scans", title: "Seq vs Index scan", level: 4, status: "mastered" },
        { id: "joins", title: "Hash vs Nested loop", level: 2, status: "active" },
      ],
      dependencies: [{ from: "scans", to: "joins", kind: "prerequisite", label: "cost model" }],
    });
    session.focusConceptId = "joins";
    session.concepts[1]?.misconceptions.push("index always faster");

    const block = exportSaveState(session);
    const parsed = parseSaveState(block);
    assert.ok(parsed);
    assert.equal(parsed.topic, "SQL Query Planner");
    assert.equal(parsed.targetLevel, 5);
    assert.equal(parsed.concepts.length, 2);
    assert.equal(parsed.concepts[0]?.level, 4);
    assert.equal(parsed.concepts[1]?.focus, true);
    assert.deepEqual(parsed.concepts[1]?.misconceptions, ["index always faster"]);
    assert.equal(parsed.dependencies.length, 1);
    assert.equal(parsed.dependencies[0]?.from, "scans");
    assert.equal(parsed.dependencies[0]?.to, "joins");
  });

  it("persists and reloads sessions atomically on disk", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tutor-store-"));
    try {
      const store1 = new SessionStore(tmp);
      const session = createSession({ topic: "Category Theory" });
      store1.save(session);
      assert.equal(store1.listSummaries().length, 1);

      const store2 = new SessionStore(tmp);
      const loaded = store2.get(session.id);
      assert.ok(loaded);
      assert.equal(loaded.topic, "Category Theory");

      assert.equal(store2.delete(session.id), true);
      assert.equal(store2.listSummaries().length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
