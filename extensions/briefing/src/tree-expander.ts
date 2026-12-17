import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type DecisionTreeEdge,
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

export const MAX_RUNTIME_TREE_NODES = MAX_TREE_NODES * 2;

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

/**
 * Reconstructs the root-to-target path using immutable edge snapshots for every ancestor
 * so backtracking and forking a parent node never corrupts an older branch's history.
 */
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

  const edgeByPair = new Map<string, DecisionTreeEdge>();
  for (const e of state.edges) {
    edgeByPair.set(`${e.from}->${e.to}`, e);
  }

  return chain.map((node, idx) => {
    const nextNode = chain[idx + 1];
    const outgoing = nextNode ? edgeByPair.get(`${node.id}->${nextNode.id}`) : undefined;
    const selected = outgoing?.parentSelected ? [...outgoing.parentSelected] : [...node.selected];
    const answer = outgoing?.parentAnswer !== undefined ? outgoing.parentAnswer : node.answer;
    const decisionSummary =
      outgoing?.parentDecisionSummary !== undefined
        ? outgoing.parentDecisionSummary
        : node.decisionSummary;
    return {
      nodeId: node.id,
      title: node.title,
      question: node.question,
      selected,
      answer,
      ...(decisionSummary ? { decisionSummary } : {}),
    };
  });
}

export function resolveSynthesisForNode(
  state: DecisionTreeState,
  targetNodeId: string,
): string | undefined {
  const visited = new Set<string>();
  let cur: DecisionTreeNodeState | undefined = state.nodes[targetNodeId];
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    if (cur.branchSynthesis) return cur.branchSynthesis;
    cur = cur.parentId ? state.nodes[cur.parentId] : undefined;
  }
  return state.synthesis;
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
  // In hybrid mode, if the user supplied custom rationale text, prefer dynamic LLM expansion;
  // in static mode, always honor matching static nextNodeId targets.
  if (spec.mode === "hybrid" && answer.trim().length > 0) return undefined;
  if (selected.length !== 1) return undefined;
  const chosen = (currentNode.options ?? []).find((o) => o.label === selected[0]);
  if (!chosen?.nextNodeId) return undefined;
  return spec.nodes.find((n) => n.id === chosen.nextNodeId);
}

export function isTreeAtLimit(
  spec: DecisionTreeSpec,
  state: DecisionTreeState,
  node: DecisionTreeNodeState,
): { atLimit: boolean; reason?: string } {
  const maxDepth = Math.min(MAX_TREE_DEPTH, Math.max(1, spec.maxDepth ?? 4));
  if (node.depth + 1 >= maxDepth) {
    return { atLimit: true, reason: `Reached maximum decision depth (${maxDepth}).` };
  }
  if (Object.keys(state.nodes).length >= MAX_RUNTIME_TREE_NODES) {
    return {
      atLimit: true,
      reason: `Reached maximum explored tree node limit (${MAX_RUNTIME_TREE_NODES}).`,
    };
  }
  return { atLimit: false };
}

export function applyStaticBranch(
  spec: DecisionTreeSpec,
  state: DecisionTreeState,
  nodeId: string,
  selected: string[],
  answer: string,
  targetSpec: DecisionTreeNodeSpec,
): { tree: DecisionTreeState; nextNodeId: string; done: boolean; notice?: string } {
  const now = Date.now();
  const nodes: Record<string, DecisionTreeNodeState> = { ...state.nodes };
  const edges = [...state.edges];
  const parent = nodes[nodeId];
  if (!parent) throw new Error(`Tree node not found: ${nodeId}`);

  const trimmedAnswer = answer.trim();
  const branchLabel = summarizeAnswerChoice(selected, trimmedAnswer);

  // Enforce depth and node limits centrally before creating any static child.
  const limit = isTreeAtLimit(spec, state, parent);
  if (limit.atLimit) {
    const synthesis = `Concluded at ${parent.title}: ${branchLabel}`;
    nodes[nodeId] = {
      ...parent,
      selected: [...selected],
      answer: trimmedAnswer,
      decisionSummary: branchLabel,
      branchSynthesis: synthesis,
      status: "answered",
      updatedAt: now,
    };
    return {
      tree: {
        activeNodeId: nodeId,
        nodes,
        edges,
        synthesis,
        updatedAt: now,
      },
      nextNodeId: nodeId,
      done: true,
      notice: limit.reason,
    };
  }

  nodes[nodeId] = {
    ...parent,
    selected: [...selected],
    answer: trimmedAnswer,
    decisionSummary: branchLabel,
    status: "answered",
    updatedAt: now,
  };

  // Reuse an already-attached static branch only if both label and exact parent answer match.
  const existingEdge = edges.find(
    (e) =>
      e.from === nodeId &&
      (e.to === targetSpec.id || nodes[e.to]?.title === targetSpec.title) &&
      e.label === branchLabel &&
      (e.parentAnswer ?? "") === trimmedAnswer,
  );
  if (existingEdge && nodes[existingEdge.to]) {
    const targetNode = nodes[existingEdge.to];
    const synthesis = resolveSynthesisForNode({ ...state, nodes, edges }, targetNode.id);
    return {
      tree: {
        activeNodeId: existingEdge.to,
        nodes,
        edges,
        ...(synthesis ? { synthesis } : {}),
        updatedAt: now,
      },
      nextNodeId: existingEdge.to,
      done: Boolean(targetNode.terminal),
    };
  }

  const childId = nodes[targetSpec.id]
    ? nextUniqueNodeId({ ...state, nodes }, targetSpec.id)
    : targetSpec.id;
  const edge: DecisionTreeEdge = {
    from: nodeId,
    to: childId,
    label: branchLabel,
    parentSelected: [...selected],
    parentAnswer: trimmedAnswer,
    parentDecisionSummary: branchLabel,
  };
  edges.push(edge);

  const tentativeChild: DecisionTreeNodeState = {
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
  nodes[childId] = tentativeChild;

  const path = collectTreePath({ ...state, nodes, edges }, childId);
  const synthesis =
    targetSpec.summary ??
    `Path: ${path
      .filter((p) => p.decisionSummary)
      .map((p) => `${p.title}: ${p.decisionSummary}`)
      .join(" → ")}`;
  if (synthesis) {
    nodes[childId] = { ...tentativeChild, branchSynthesis: synthesis };
  }

  return {
    tree: {
      activeNodeId: childId,
      nodes,
      edges,
      ...(synthesis ? { synthesis } : {}),
      updatedAt: now,
    },
    nextNodeId: childId,
    done: Boolean(targetSpec.terminal),
  };
}

export function applyLlmExpansion(
  spec: DecisionTreeSpec,
  state: DecisionTreeState,
  nodeId: string,
  selected: string[],
  answer: string,
  response: TreeExpandResponsePayload,
): { tree: DecisionTreeState; nextNodeId: string; done: boolean; notice?: string } {
  const now = Date.now();
  const nodes: Record<string, DecisionTreeNodeState> = { ...state.nodes };
  const edges = [...state.edges];
  const parent = nodes[nodeId];
  if (!parent) throw new Error(`Tree node not found: ${nodeId}`);

  const trimmedAnswer = answer.trim();
  const branchLabel = summarizeAnswerChoice(selected, trimmedAnswer);
  const decisionSummary = (response.decisionSummary?.trim() || branchLabel).slice(0, 240);
  const branchSynthesis = response.synthesis?.trim()
    ? response.synthesis.trim().slice(0, 2000)
    : resolveSynthesisForNode(state, nodeId);

  const limit = isTreeAtLimit(spec, state, parent);
  const canCreateChild = !response.done && Boolean(response.nextNode) && !limit.atLimit;

  nodes[nodeId] = {
    ...parent,
    selected: [...selected],
    answer: trimmedAnswer,
    decisionSummary,
    ...(branchSynthesis && !canCreateChild ? { branchSynthesis } : {}),
    status: "answered",
    updatedAt: now,
  };

  let activeNodeId = nodeId;
  if (canCreateChild && response.nextNode) {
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
      ...(branchSynthesis ? { branchSynthesis } : {}),
      selected: [],
      answer: "",
      status: "unanswered",
      source: "llm",
      depth: parent.depth + 1,
      updatedAt: now,
    };
    edges.push({
      from: nodeId,
      to: childId,
      label: branchLabel.slice(0, 90),
      parentSelected: [...selected],
      parentAnswer: trimmedAnswer,
      parentDecisionSummary: decisionSummary,
    });
    activeNodeId = childId;
  }

  return {
    tree: {
      activeNodeId,
      nodes,
      edges,
      ...(branchSynthesis ? { synthesis: branchSynthesis } : {}),
      updatedAt: now,
    },
    nextNodeId: activeNodeId,
    done: !canCreateChild,
    ...(limit.atLimit && !response.done ? { notice: limit.reason } : {}),
  };
}

export function validateTreeExpandResponsePayload(raw: unknown): TreeExpandResponsePayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Tree expansion reply must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.ok !== "boolean") {
    throw new Error("Tree expansion reply requires boolean `ok`");
  }
  if (!obj.ok) {
    return {
      ok: false,
      error:
        typeof obj.error === "string" && obj.error.trim()
          ? obj.error.trim().slice(0, 500)
          : "Dynamic tree expansion failed",
    };
  }
  if (obj.done !== undefined && typeof obj.done !== "boolean") {
    throw new Error("Tree expansion reply `done` must be a boolean");
  }
  const done = obj.done === true;
  const decisionSummary =
    typeof obj.decisionSummary === "string" && obj.decisionSummary.trim()
      ? obj.decisionSummary.trim().slice(0, 240)
      : undefined;
  const synthesis =
    typeof obj.synthesis === "string" && obj.synthesis.trim()
      ? obj.synthesis.trim().slice(0, 2000)
      : undefined;

  let nextNode: TreeExpandResponsePayload["nextNode"];
  if (!done) {
    if (!obj.nextNode || typeof obj.nextNode !== "object" || Array.isArray(obj.nextNode)) {
      throw new Error("Tree expansion reply must provide `nextNode` when `done` is not true");
    }
    const n = obj.nextNode as Record<string, unknown>;
    const title = typeof n.title === "string" ? n.title.trim() : "";
    const question = typeof n.question === "string" ? n.question.trim() : "";
    if (!title || !question) {
      throw new Error("Tree expansion `nextNode` requires non-empty `title` and `question`");
    }
    const context =
      typeof n.context === "string" && n.context.trim() ? n.context.trim() : undefined;
    const multiSelect = typeof n.multiSelect === "boolean" ? n.multiSelect : undefined;
    let options: DecisionTreeOption[] | undefined;
    if (n.options !== undefined && n.options !== null) {
      if (!Array.isArray(n.options)) {
        throw new Error("Tree expansion `nextNode.options` must be an array");
      }
      if (n.options.length > 0 && n.options.length < 2) {
        throw new Error("Tree expansion `nextNode.options` must have at least 2 options");
      }
      if (n.options.length >= 2) {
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
        if (cleanedOpts.length < 2) {
          throw new Error(
            "Tree expansion `nextNode.options` must contain at least 2 distinct labels",
          );
        }
        options = cleanedOpts;
      }
    }
    nextNode = {
      title: title.slice(0, 120),
      question: question.slice(0, 1000),
      ...(context ? { context: context.slice(0, 2000) } : {}),
      ...(options ? { options } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
    };
  }

  return {
    ok: true,
    ...(decisionSummary ? { decisionSummary } : {}),
    ...(synthesis ? { synthesis } : {}),
    done,
    ...(nextNode ? { nextNode } : {}),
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
  const parsed: unknown = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("LLM response was not a JSON object");
  }
  return validateTreeExpandResponsePayload({ ok: true, ...(parsed as Record<string, unknown>) });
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
