import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildFeedbackMessageContent, formatFeedbackForModel } from "../index.ts";
import { BriefingHub } from "../src/hub.ts";
import {
  type BriefingSpec,
  ValidationError,
  summarizeFeedback,
  validateFeedbackSubmission,
} from "../src/schema.ts";

// Minimal valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function sampleSpec(): BriefingSpec {
  return {
    title: "Visual & Context Feedback Spec",
    goal: "Test visual markups, PNG snapshot uploads, and context-rooted comments.",
    chunks: [
      {
        title: "Architecture",
        mainPoint: "Review the system diagram and screenshot.",
        details: "```mermaid\nflowchart LR\n  A[Client] --> B[Hub]\n```",
      },
    ],
  };
}

describe("Visual markup & context-rooted annotation schema validation", () => {
  it("validates context-rooted annotations and visual markups, rejecting forged snapshots and bad coords", () => {
    const spec = sampleSpec();

    const valid = validateFeedbackSubmission(
      spec,
      {
        questions: [],
        annotations: [
          {
            location: "Section 1: Architecture",
            quote: "Review the system diagram and screenshot.",
            comment: "Add cache layer between Client and Hub",
            context: {
              targetMode: "element",
              elementKind: "callout",
              headingPath: ["Section 1: Architecture"],
              surroundingText: "Before: intro",
            },
          },
        ],
        notes: [],
        visualMarkups: [
          {
            location: "Section 1: Architecture — Mermaid diagram",
            sectionIndex: 0,
            mediaKind: "mermaid",
            mediaKey: "mermaid:0:0",
            mermaidSource: "flowchart LR\n  A[Client] --> B[Hub]",
            annotatedImageName: "annotated-0123456789abcdef.png",
            items: [
              {
                number: 1,
                kind: "mermaid-node",
                color: "red",
                comment: "Rate limit this edge",
                x: 0.42,
                y: 0.5,
                nodeId: "flowchart-B-1",
                nodeLabel: "Hub",
              },
              {
                number: 2,
                kind: "box",
                color: "amber",
                comment: "Highlight cluster",
                x: 0.1,
                y: 0.2,
                w: 0.3,
                h: 0.4,
              },
            ],
          },
        ],
      },
      {
        resolveSnapshot: (name) => ({
          path: `/tmp/${name}`,
          url: `http://127.0.0.1:7789/briefing/abc/media/${name}`,
        }),
      },
    );

    assert.equal(valid.annotations[0].context?.targetMode, "element");
    assert.equal(valid.annotations[0].context?.elementKind, "callout");
    assert.equal(valid.visualMarkups?.length, 1);
    assert.equal(
      valid.visualMarkups?.[0].annotatedImagePath,
      "/tmp/annotated-0123456789abcdef.png",
    );
    assert.match(summarizeFeedback(valid), /1 visual markup/);

    // Reject forged/missing snapshot name
    assert.throws(
      () =>
        validateFeedbackSubmission(
          spec,
          {
            questions: [],
            annotations: [],
            notes: [],
            visualMarkups: [
              {
                location: "Section 1",
                mediaKind: "image",
                annotatedImageName: "annotated-0123456789abcdef.png",
                items: [{ number: 1, kind: "pin", color: "red", comment: "hi", x: 0.5, y: 0.5 }],
              },
            ],
          },
          { resolveSnapshot: () => undefined },
        ),
      ValidationError,
    );

    // Reject invalid snapshot filename (path traversal)
    assert.throws(
      () =>
        validateFeedbackSubmission(spec, {
          questions: [],
          annotations: [],
          notes: [],
          visualMarkups: [
            {
              location: "Section 1",
              mediaKind: "image",
              annotatedImageName: "../secret.png",
              items: [{ number: 1, kind: "pin", color: "red", comment: "hi", x: 0.5, y: 0.5 }],
            },
          ],
        }),
      ValidationError,
    );

    // Reject out-of-range coordinates
    assert.throws(
      () =>
        validateFeedbackSubmission(spec, {
          questions: [],
          annotations: [],
          notes: [],
          visualMarkups: [
            {
              location: "Section 1",
              mediaKind: "image",
              items: [{ number: 1, kind: "pin", color: "red", comment: "hi", x: 2.5, y: 0.5 }],
            },
          ],
        }),
      ValidationError,
    );
  });
});

describe("Snapshot upload security and multimodal Pi/MCP delivery", () => {
  it("validates Origin & PNG magic bytes on snapshot upload and delivers inline image blocks in Pi and MCP", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "briefing-vm-"));
    const hub = await BriefingHub.start({
      stateDir,
      bind: "127.0.0.1",
      port: 0,
      enableMcp: true,
    });

    const mcpClient = new Client({ name: "claude-code", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${hub.meta.origin}/mcp`));

    try {
      const { origin } = hub.meta;
      const rec = hub.store.create(sampleSpec(), { sessionId: "vm-sess", harness: "pi" });

      // 1. CSRF defense: wrong Origin rejected with 403
      const badOrigin = await fetch(`${origin}/api/briefings/${rec.id}/markups/snapshot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ base64: TINY_PNG_BASE64 }),
      });
      assert.equal(badOrigin.status, 403);

      // 2. Non-PNG payload rejected with 400
      const notPng = await fetch(`${origin}/api/briefings/${rec.id}/markups/snapshot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ base64: Buffer.from("not-a-png").toString("base64") }),
      });
      assert.equal(notPng.status, 400);

      // 3. Valid PNG snapshot succeeds with 201 and serves via media route
      const okSnap = await fetch(`${origin}/api/briefings/${rec.id}/markups/snapshot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` }),
      });
      assert.equal(okSnap.status, 201);
      const snap = (await okSnap.json()) as { name: string; url: string };
      assert.match(snap.name, /^annotated-[a-f0-9]{16}\.png$/);

      const mediaRes = await fetch(`${origin}${snap.url}`);
      assert.equal(mediaRes.status, 200);
      assert.equal(mediaRes.headers.get("content-type"), "image/png");

      // 4. Complete briefing referencing uploaded snapshot & context-rooted comment
      const completeRes = await fetch(`${origin}/api/briefings/${rec.id}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({
          questions: [],
          annotations: [
            {
              location: "Section 1: Architecture",
              quote: "Review the system diagram",
              comment: "Clarify retry backoff",
              context: {
                targetMode: "element",
                elementKind: "callout",
                headingPath: ["Section 1: Architecture"],
              },
            },
          ],
          notes: [],
          visualMarkups: [
            {
              location: "Section 1: Architecture — Mermaid diagram",
              sectionIndex: 0,
              mediaKind: "mermaid",
              annotatedImageName: snap.name,
              items: [
                {
                  number: 1,
                  kind: "mermaid-node",
                  color: "red",
                  comment: "Add TLS here",
                  x: 0.5,
                  y: 0.5,
                  nodeId: "B",
                  nodeLabel: "Hub",
                },
              ],
            },
          ],
        }),
      });
      assert.equal(completeRes.status, 200);

      // 5. Snapshot upload after completion rejected with 409
      const afterComplete = await fetch(`${origin}/api/briefings/${rec.id}/markups/snapshot`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ base64: TINY_PNG_BASE64 }),
      });
      assert.equal(afterComplete.status, 409);

      // 6. Pi multimodal message builder includes formatted text + inline image block
      const stored = hub.store.get(rec.id);
      assert.ok(stored?.feedback, "Stored briefing feedback must exist");
      const snapPath = stored.feedback.visualMarkups?.[0]?.annotatedImagePath;
      assert.ok(snapPath);
      assert.ok(existsSync(snapPath));

      const formatted = formatFeedbackForModel(rec.id, stored.spec.title, stored.feedback);
      assert.match(formatted, /Visual Markups/);
      assert.match(formatted, /\[node: Hub \(B\)\]/);
      assert.match(formatted, /element · callout/);

      const piContent = buildFeedbackMessageContent(rec.id, stored.spec.title, stored.feedback);
      assert.ok(Array.isArray(piContent), "Pi content should be multimodal array when PNG exists");
      assert.equal(piContent[0].type, "text");
      assert.equal(piContent[1].type, "image");
      if (piContent[1].type === "image") {
        assert.equal(piContent[1].mimeType, "image/png");
        assert.equal(piContent[1].data, TINY_PNG_BASE64);
      }

      // 7. MCP get_briefing_result AND await_briefing (already completed!) both return multimodal [text, image] blocks!
      await mcpClient.connect(transport);
      const mcpRes = await mcpClient.callTool({
        name: "get_briefing_result",
        arguments: { briefingId: rec.id },
      });
      const blocks = mcpRes.content as Array<{ type: string; mimeType?: string; data?: string }>;
      assert.equal(blocks.length, 2);
      assert.equal(blocks[0].type, "text");
      assert.equal(blocks[1].type, "image");
      assert.equal(blocks[1].mimeType, "image/png");
      assert.equal(blocks[1].data, TINY_PNG_BASE64);

      const awaitCompletedRes = await mcpClient.callTool({
        name: "await_briefing",
        arguments: { briefingId: rec.id },
      });
      const awaitBlocks = awaitCompletedRes.content as Array<{
        type: string;
        mimeType?: string;
        data?: string;
      }>;
      assert.equal(awaitBlocks.length, 2);
      assert.equal(awaitBlocks[1].type, "image");
      assert.equal(awaitBlocks[1].data, TINY_PNG_BASE64);

      // 8. More than 6 snapshots -> attaches 6 inline images and explicitly reports omitted disk paths!
      const rec7 = hub.store.create(sampleSpec(), { sessionId: "vm-sess-7", harness: "pi" });
      const snap7 = hub.store.saveSnapshot(rec7.id, Buffer.from(TINY_PNG_BASE64, "base64"));
      const sevenMarkups = Array.from({ length: 7 }, (_, i) => ({
        location: `Section 1 — Image ${i + 1}`,
        mediaKind: "image" as const,
        annotatedImageName: snap7.name,
        items: [
          {
            number: 1,
            kind: "pin" as const,
            color: "red",
            comment: `Pin ${i + 1}`,
            x: 0.5,
            y: 0.5,
          },
        ],
      }));
      const completed7 = hub.store.complete(
        rec7.id,
        { questions: [], annotations: [], notes: [], visualMarkups: sevenMarkups },
        origin,
      );
      assert.ok(completed7.feedback);
      const pi7 = buildFeedbackMessageContent(rec7.id, completed7.spec.title, completed7.feedback);
      assert.ok(Array.isArray(pi7));
      assert.equal(pi7.length, 7); // 1 text + 6 inline images
      assert.equal(pi7[0].type, "text");
      if (pi7[0].type === "text") {
        assert.match(pi7[0].text, /omitted from inline images due to 6-image limit/);
      }

      const mcp7 = await mcpClient.callTool({
        name: "get_briefing_result",
        arguments: { briefingId: rec7.id },
      });
      const mcp7Blocks = mcp7.content as Array<{ type: string; text?: string }>;
      assert.equal(mcp7Blocks.length, 7); // 1 text + 6 inline images
      const mcp7Json = JSON.parse(mcp7Blocks[0].text ?? "{}") as {
        inlineImagesAttached?: number;
        omittedSnapshotPaths?: string[];
      };
      assert.equal(mcp7Json.inlineImagesAttached, 6);
      assert.equal(mcp7Json.omittedSnapshotPaths?.length, 1);

      // 9. Draft revision precondition: stale X-Briefing-Draft-Revision rejected with 409 draft_conflict!
      const recConflict = hub.store.create(sampleSpec(), {
        sessionId: "vm-conflict",
        harness: "pi",
      });
      const dPut = await fetch(`${origin}/api/briefings/${recConflict.id}/draft`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ notes: [{ id: "n1", text: "from tab A", updatedAt: Date.now() }] }),
      });
      assert.equal(dPut.status, 200);
      const staleComplete = await fetch(`${origin}/api/briefings/${recConflict.id}/complete`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          "X-Briefing-Draft-Revision": "0",
        },
        body: JSON.stringify({ questions: [], annotations: [], notes: [] }),
      });
      assert.equal(staleComplete.status, 409);
      const conflictBody = (await staleComplete.json()) as {
        code?: string;
        draft?: { revision?: number };
      };
      assert.equal(conflictBody.code, "draft_conflict");
      assert.equal(conflictBody.draft?.revision, 1);

      // Retry with matching revision 1 succeeds
      const okComplete = await fetch(`${origin}/api/briefings/${recConflict.id}/complete`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          "X-Briefing-Draft-Revision": "1",
        },
        body: JSON.stringify({ questions: [], annotations: [], notes: ["from tab A"] }),
      });
      assert.equal(okComplete.status, 200);

      // 10. Pi inline image numbering matches actual attached images even when an earlier snapshot is missing on disk!
      const mixedContent = buildFeedbackMessageContent("mixed-id", "Mixed", {
        questions: [],
        annotations: [],
        notes: [],
        visualMarkups: [
          {
            location: "Missing 1",
            mediaKind: "image",
            annotatedImagePath: "/tmp/nonexistent-briefing-snap.png",
            items: [{ number: 1, kind: "pin", color: "red", comment: "missing", x: 0.5, y: 0.5 }],
          },
          {
            location: "Valid 2",
            mediaKind: "image",
            annotatedImagePath: snap7.diskPath,
            items: [{ number: 1, kind: "pin", color: "red", comment: "present", x: 0.5, y: 0.5 }],
          },
        ],
      });
      assert.ok(Array.isArray(mixedContent));
      assert.equal(mixedContent.length, 2); // 1 text + 1 valid image
      if (mixedContent[0].type === "text") {
        assert.match(mixedContent[0].text, /snapshot file not found on disk/);
        assert.match(mixedContent[0].text, /attached inline as image #1/);
      }
    } finally {
      await mcpClient.close();
      await hub.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
