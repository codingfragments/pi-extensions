import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type DecisionTreeNodeSpec,
  type DecisionTreeNodeState,
  type DecisionTreeOption,
  type DecisionTreePathItem,
  type DecisionTreeSpec,
  type DecisionTreeState,
  MAX_OPTIONS,
  MAX_TRADEOFFS,
  MAX_TREE_DEPTH,
  MAX_TREE_NODES,
} from "./schema.ts";

export type TreeExpandRequestPayload = {
  requestId: string;
  briefingId: string;
  sessionId?: string;
  briefingTitle: string;
  briefingGoal: string;
  traySummary?: string;
  treeTitle?: string;
  treeGoal?: string;
  maxDepth: number;
  nodeId: string;
  currentDepth: number;
  activePath: DecisionTreePathItem[];
  currentNode: {
    id: string;
    title: string;
    question: string;
    context?: string;
    options?: DecisionTreeOption[];
  };
  selected: string[];
  answer: string;
  existingSiblingLabels: string[];
};

export type TreeExpandResponsePayload = {
  ok: boolean;
  error?: string;
  decisionSummary?: string;
  synthesis?: string;
  done?: boolean;
  nextNode?: {
    title: string;
    question: string;
    context?: string;
    multiSelect?: boolean;
    options?: DecisionTreeOption[];
  };
};

export function initDecisionTreeState(spec: DecisionTreeSpec): DecisionTreeState {
  const root = spec.nodes.find((n) => n.id === spec.rootId) ?? spec.nodes[0];
  const now = Date.now();
  const rootNode: DecisionTreeNodeState = {
    id: root.id,
    title: root.title,
    question: root.question,
    ...(root.context ? { context: root.context } : {}),
    ...(root.options ? { options: root.options } : {}),
    ...(root.multiSelect ? { multiSelect: true } : {}),
    ...(root.terminal ? { terminal: true } : {}),
    selected: [],
    answer: "",
    status: "unanswered",
    source: "seed",
    depth: 0,
    updatedAt: now,
  };
  return {
    activeNodeId: root.id,
    nodes: { [root.id]: rootNode },
    edges: [],
    updatedAt: now,
  };
}

export function collectTreePath(
  state: DecisionTreeState,
  targetNodeId: string,
): DecisionTreePathItem[] {
  const chain: DecisionTreeNodeState[] = [];
  const visited = new Set<string>();
  let cur: DecisionTreeNodeState | undefined = state.nodes[targetNodeId];
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    chain.push(cur);
    cur = cur.parentId ? state.nodes[cur.parentId] : undefined;
  }
  chain.reverse();
  return chain.map((n) => ({
    nodeId: n.id,
    title: n.title,
    question: n.question,
    selected: n.selected,
    answer: n.answer,
    ...(n.decisionSummary ? { decisionSummary: n.decisionSummary } : {}),
  }));
}

export function summarizeAnswerChoice(selected: string[], answer: string): string {
  const parts: string[] = [];
  if (selected.length > 0) parts.push(selected.join(" + "));
  if (answer.trim()) parts.push(answer.trim());
  const joined = parts.join(" — ").trim();
  return joined.length > 80 ? `${joined.slice(0, 77)}...` : joined || "Answered";
}

function nextUniqueNodeId(state: DecisionTreeState, prefix = "n"): string {
  let i = Object.keys(state.nodes).length + 1;
  while (state.nodes[`${prefix}-${i}`]) {
    i += 1;
  }
  return `${prefix}-${i}`;
}

export function findStaticNextNodeSpec(
  spec: DecisionTreeSpec,
  currentNode: DecisionTreeNodeState,
  selected: string[],
  answer: string,
): DecisionTreeNodeSpec | undefined {
  if (spec.mode === "dynamic") return undefined;
  // In hybrid mode, if the user wrote a custom override alongside or instead of a choice,
  // prefer dynamic LLM expansion when available unless an exact single static option matches without custom text.
  if (spec.mode === "hybrid" && answer.trim().length > 0) return undefined;
  if (selected.length !== 1) return undefined;
  const chosen = (currentNode.options ?? []).find((o) => o.label === selected[0]);
  if (!chosen?.nextNodeId) return undefined;
  return spec.nodes.find((n) => n.id === chosen.nextNodeId);
}

export function applyStaticBranch(
  spec: DecisionTreeSpec,
  state: DecisionTreeState,
  nodeId: string,
  selected: string[],
  answer: string,
  targetSpec: DecisionTreeNodeSpec,
): { tree: DecisionTreeState; nextNodeId: string } {
  const now = Date.now();
  const nodes: Record<string, DecisionTreeNodeState> = { ...state.nodes };
  const edges = [...state.edges];
  const parent = nodes[nodeId];
  if (!parent) throw new Error(`Tree node not found: ${nodeId}`);

  const branchLabel = summarizeAnswerChoice(selected, answer);
  const updatedParent: DecisionTreeNodeState = {
    ...parent,
    selected: [...selected],
    answer: answer.trim(),
    decisionSummary: parent.decisionSummary ?? branchLabel,
    status: "answered",
    updatedAt: now,
  };
  nodes[nodeId] = updatedParent;

  // Reuse an already-attached child matching this static target if it already exists under parent;
  // otherwise instantiate a fresh branch node (allowing safe re-entry on forks without cycles).
  const existingEdge = edges.find(
    (e) =>
      e.from === nodeId &&
      (e.to === targetSpec.id || nodes[e.to]?.title === targetSpec.title) &&
      e.label === branchLabel,
  );
  if (existingEdge && nodes[existingEdge.to]) {
    return {
      tree: {
        ...state,
        activeNodeId: existingEdge.to,
        nodes,
        edges,
        updatedAt: now,
      },
      nextNodeId: existingEdge.to,
    };
  }

  const childId = nodes[targetSpec.id]
    ? nextUniqueNodeId({ ...state, nodes }, targetSpec.id)
    : targetSpec.id;
  const childNode: DecisionTreeNodeState = {
    id: childId,
    parentId: nodeId,
    branchLabel,
    title: targetSpec.title,
    question: targetSpec.question,
    ...(targetSpec.context ? { context: targetSpec.context } : {}),
    ...(targetSpec.options ? { options: targetSpec.options } : {}),
    ...(targetSpec.multiSelect ? { multiSelect: true } : {}),
    ...(targetSpec.terminal ? { terminal: true } : {}),
    selected: [],
    answer: "",
    status: "unanswered",
    source: "static",
    depth: parent.depth + 1,
    updatedAt: now,
  };
  nodes[childId] = childNode;
  edges.push({ from: nodeId, to: childId, label: branchLabel });

  const path = collectTreePath({ ...state, nodes, edges }, childId);
  const synthesis =
    targetSpec.summary ??
    `Path: ${path
      .filter((p) => p.decisionSummary)
      .map((p) => `${p.title}: ${p.decisionSummary}`)
      .join(" → ")}`;

  return {
    tree: {
      activeNodeId: childId,
      nodes,
      edges,
      ...(synthesis ? { synthesis } : {}),
      updatedAt: now,
    },
    nextNodeId: childId,
  };
}

export function applyLlmExpansion(
  state: DecisionTreeState,
  nodeId: string,
  selected: string[],
  answer: string,
  response: TreeExpandResponsePayload,
): { tree: DecisionTreeState; nextNodeId: string } {
  const now = Date.now();
  const nodes: Record<string, DecisionTreeNodeState> = { ...state.nodes };
  const edges = [...state.edges];
  const parent = nodes[nodeId];
  if (!parent) throw new Error(`Tree node not found: ${nodeId}`);

  const branchLabel = summarizeAnswerChoice(selected, answer);
  const decisionSummary = response.decisionSummary?.trim() || branchLabel;
  nodes[nodeId] = {
    ...parent,
    selected: [...selected],
    answer: answer.trim(),
    decisionSummary: decisionSummary.slice(0, 240),
    status: "answered",
    updatedAt: now,
  };

  let activeNodeId = nodeId;
  if (!response.done && response.nextNode && Object.keys(nodes).length < MAX_TREE_NODES * 2) {
    const childId = nextUniqueNodeId({ ...state, nodes }, "n");
    const next = response.nextNode;
    nodes[childId] = {
      id: childId,
      parentId: nodeId,
      branchLabel: branchLabel.slice(0, 90),
      title: next.title.trim().slice(0, 120),
      question: next.question.trim().slice(0, 1000),
      ...(next.context ? { context: next.context.trim().slice(0, 2000) } : {}),
      ...(next.options && next.options.length >= 2
        ? { options: next.options.slice(0, MAX_OPTIONS) }
        : {}),
      ...(next.multiSelect ? { multiSelect: true } : {}),
      selected: [],
      answer: "",
      status: "unanswered",
      source: "llm",
      depth: parent.depth + 1,
      updatedAt: now,
    };
    edges.push({ from: nodeId, to: childId, label: branchLabel.slice(0, 90) });
    activeNodeId = childId;
  }

  return {
    tree: {
      activeNodeId,
      nodes,
      edges,
      ...(response.synthesis?.trim()
        ? { synthesis: response.synthesis.trim().slice(0, 2000) }
        : state.synthesis
          ? { synthesis: state.synthesis }
          : {}),
      updatedAt: now,
    },
    nextNodeId: activeNodeId,
  };
}

export function parseLlmTreeResponse(rawText: string): TreeExpandResponsePayload {
  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }
  const parsed = JSON.parse(cleaned) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("LLM response was not a JSON object");
  }

  const decisionSummary =
    typeof parsed.decisionSummary === "string" && parsed.decisionSummary.trim()
      ? parsed.decisionSummary.trim().slice(0, 240)
      : undefined;
  const synthesis =
    typeof parsed.synthesis === "string" && parsed.synthesis.trim()
      ? parsed.synthesis.trim().slice(0, 2000)
      : undefined;
  const done = Boolean(parsed.done);

  let nextNode: TreeExpandResponsePayload["nextNode"];
  if (
    !done &&
    parsed.nextNode &&
    typeof parsed.nextNode === "object" &&
    !Array.isArray(parsed.nextNode)
  ) {
    const n = parsed.nextNode as Record<string, unknown>;
    const title = typeof n.title === "string" ? n.title.trim() : "";
    const question = typeof n.question === "string" ? n.question.trim() : "";
    if (title && question) {
      const context =
        typeof n.context === "string" && n.context.trim() ? n.context.trim() : undefined;
      const multiSelect = typeof n.multiSelect === "boolean" ? n.multiSelect : undefined;
      let options: DecisionTreeOption[] | undefined;
      if (Array.isArray(n.options) && n.options.length >= 2) {
        const seen = new Set<string>();
        const cleanedOpts: DecisionTreeOption[] = [];
        for (const rawOpt of n.options.slice(0, MAX_OPTIONS)) {
          if (!rawOpt || typeof rawOpt !== "object") continue;
          const o = rawOpt as Record<string, unknown>;
          const label = typeof o.label === "string" ? o.label.trim().slice(0, 100) : "";
          if (!label || seen.has(label)) continue;
          seen.add(label);
          const desc =
            typeof o.description === "string" && o.description.trim()
              ? o.description.trim().slice(0, 400)
              : undefined;
          const tradeoffs = Array.isArray(o.tradeoffs)
            ? o.tradeoffs
                .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
                .slice(0, MAX_TRADEOFFS)
                .map((t) => t.trim().slice(0, 200))
            : undefined;
          const recommended = typeof o.recommended === "boolean" ? o.recommended : undefined;
          cleanedOpts.push({
            label,
            ...(desc ? { description: desc } : {}),
            ...(tradeoffs && tradeoffs.length > 0 ? { tradeoffs } : {}),
            ...(recommended ? { recommended: true } : {}),
          });
        }
        if (cleanedOpts.length >= 2) options = cleanedOpts;
      }
      nextNode = {
        title: title.slice(0, 120),
        question: question.slice(0, 1000),
        ...(context ? { context: context.slice(0, 2000) } : {}),
        ...(options ? { options } : {}),
        ...(multiSelect ? { multiSelect: true } : {}),
      };
    }
  }

  return {
    ok: true,
    ...(decisionSummary ? { decisionSummary } : {}),
    ...(synthesis ? { synthesis } : {}),
    done: done || !nextNode,
    ...(nextNode ? { nextNode } : {}),
  };
}

export async function expandTreeNodeWithPiModel(
  ctx: ExtensionContext,
  request: TreeExpandRequestPayload,
  signal?: AbortSignal,
): Promise<TreeExpandResponsePayload> {
  const model = ctx.model ?? ctx.scopedModels?.[0]?.model ?? ctx.modelRegistry.getAvailable()?.[0];
  if (!model) {
    return {
      ok: false,
      error: "No active model available in Pi modelRegistry for dynamic tree expansion",
    };
  }

  const maxDepth = Math.min(MAX_TREE_DEPTH, Math.max(1, request.maxDepth || 4));
  const atDepthLimit = request.currentDepth + 1 >= maxDepth;

  const systemPrompt = [
    "You are driving an interactive decision-tree brainstorm inside a browser briefing.",
    "Given the briefing goal, the path of prior decisions, and the user's answer to the current node, produce the single highest-leverage next dependent decision node — OR mark `done: true` if enough clarity has been reached (or if the depth limit is reached).",
    "Return ONLY valid JSON matching this exact shape (no prose outside JSON):",
    "{",
    '  "decisionSummary": "Short 4-10 word summary of the decision just made for the graph badge",',
    '  "synthesis": "1-2 sentence updated synthesis of the whole decision path so far",',
    '  "done": false,',
    '  "nextNode": {',
    '    "title": "Short 2-5 word graph node label",',
    '    "question": "Concrete next decision question that depends directly on the user\'s answer",',
    '    "context": "1-2 concise sentences of context for this next decision",',
    '    "multiSelect": false,',
    '    "options": [',
    '      { "label": "Distinct option 1", "description": "When it fits", "tradeoffs": ["Tradeoff A"], "recommended": true },',
    '      { "label": "Distinct option 2", "description": "When it fits", "tradeoffs": ["Tradeoff B"] }',
    "    ]",
    "  }",
    "}",
    "Rules:",
    "- Keep options to 2-4 crisp, meaningfully distinct choices (recommended first), or omit `options` for an open question.",
    "- If `done` is true, omit `nextNode` and give a crisp concluding `synthesis`.",
    "- Never repeat a question already answered in `activePath`.",
  ].join("\n");

  const userPrompt = JSON.stringify(
    {
      briefingTitle: request.briefingTitle,
      briefingGoal: request.briefingGoal,
      ...(request.traySummary ? { traySummary: request.traySummary } : {}),
      ...(request.treeTitle ? { treeTitle: request.treeTitle } : {}),
      ...(request.treeGoal ? { treeGoal: request.treeGoal } : {}),
      currentDepth: request.currentDepth,
      maxDepth,
      mustConcludeNow: atDepthLimit,
      activePath: request.activePath,
      currentNode: request.currentNode,
      userSelection: request.selected,
      userAnswer: request.answer,
      existingSiblingBranches: request.existingSiblingLabels,
    },
    null,
    2,
  );

  const stream = ctx.modelRegistry.streamSimple(
    model,
    {
      systemPrompt,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: userPrompt }],
          timestamp: Date.now(),
        },
      ],
    },
    { reasoning: "low", ...(signal ? { signal } : {}) },
  );

  const assistantMsg = await stream.result();
  if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
    return {
      ok: false,
      error: assistantMsg.errorMessage || `Model call ${assistantMsg.stopReason}`,
    };
  }

  const text = assistantMsg.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");

  const parsed = parseLlmTreeResponse(text);
  if (atDepthLimit) {
    return {
      ...parsed,
      done: true,
      nextNode: undefined,
    };
  }
  return parsed;
}
