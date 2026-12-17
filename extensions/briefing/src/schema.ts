export const MAX_BRIEFING_BYTES = 1024 * 1024; // 1 MiB
export const MAX_FENCED_BLOCK_BYTES = 128 * 1024; // 128 KiB
export const MAX_CHUNKS = 10;
export const MAX_KEY_POINTS = 8;
export const MAX_REMEMBER = 4;
export const MAX_TRAY_CONTEXT = 6;
export const MAX_TRAY_OPEN_QUESTIONS = 5;
export const MAX_TOP_QUESTIONS = 6;
export const MAX_CHUNK_QUESTIONS = 4;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
export const MAX_TRADEOFFS = 4;

export const MAX_ANNOTATIONS = 500;
export const MAX_QUOTE_CHARS = 2_000;
export const MAX_COMMENT_CHARS = 4_000;
export const MAX_LOCATION_CHARS = 300;
export const MAX_SURROUNDING_CHARS = 1_000;
export const MAX_HEADING_PATH = 6;
export const MAX_VISUAL_MARKUPS = 50;
export const MAX_MARKUP_ITEMS = 100;
export const MAX_FREEHAND_POINTS = 500;
export const MAX_TREE_NODES = 60;
export const MAX_TREE_DEPTH = 8;
export const MAX_NOTES = 100;
export const MAX_USER_TEXT_CHARS = 20_000;
export const MAX_SUBMISSION_BYTES = 8 * 1024 * 1024; // 8 MiB

export type QuestionOption = {
  label: string;
  description?: string | null;
  tradeoffs?: string[] | null;
  recommended?: boolean | null;
};

export type BriefingQuestion = {
  question: string;
  context?: string | null;
  options?: QuestionOption[] | null;
  multiSelect?: boolean | null;
};

export type BriefingChunk = {
  title: string;
  purpose?: string | null;
  mainPoint: string;
  keyPoints?: string[] | null;
  details?: string | null;
  remember?: string[] | null;
  questions?: BriefingQuestion[] | null;
};

export type BriefingTray = {
  runningSummary?: string | null;
  keyContext?: string[] | null;
  openQuestions?: string[] | null;
};

export type DecisionTreeOption = {
  label: string;
  description?: string | null;
  tradeoffs?: string[] | null;
  recommended?: boolean | null;
  nextNodeId?: string | null;
};

export type DecisionTreeNodeSpec = {
  id: string;
  title: string;
  question: string;
  context?: string | null;
  options?: DecisionTreeOption[] | null;
  multiSelect?: boolean | null;
  summary?: string | null;
  terminal?: boolean | null;
};

export type DecisionTreeMode = "dynamic" | "static" | "hybrid";

export type DecisionTreeSpec = {
  title?: string | null;
  goal?: string | null;
  mode?: DecisionTreeMode | null;
  maxDepth?: number | null;
  rootId: string;
  nodes: DecisionTreeNodeSpec[];
};

export type DecisionTreeNodeState = {
  id: string;
  parentId?: string;
  branchLabel?: string;
  title: string;
  question: string;
  context?: string;
  options?: DecisionTreeOption[];
  multiSelect?: boolean;
  terminal?: boolean;
  selected: string[];
  answer: string;
  decisionSummary?: string;
  branchSynthesis?: string;
  status: "unanswered" | "answered";
  source: "seed" | "static" | "llm";
  depth: number;
  updatedAt: number;
};

export type DecisionTreeEdge = {
  from: string;
  to: string;
  label?: string;
  parentSelected?: string[];
  parentAnswer?: string;
  parentDecisionSummary?: string;
};

export type DecisionTreeState = {
  activeNodeId: string;
  nodes: Record<string, DecisionTreeNodeState>;
  edges: DecisionTreeEdge[];
  synthesis?: string;
  updatedAt: number;
};

export type DecisionTreePathItem = {
  nodeId: string;
  title: string;
  question: string;
  selected: string[];
  answer: string;
  decisionSummary?: string;
};

export type DecisionTreeExploredNode = {
  nodeId: string;
  parentId?: string;
  branchLabel?: string;
  title: string;
  question: string;
  selected: string[];
  answer: string;
  decisionSummary?: string;
  status: "answered" | "unanswered";
};

export type DecisionTreeFeedback = {
  activePath: DecisionTreePathItem[];
  exploredNodes: DecisionTreeExploredNode[];
  synthesis?: string;
};

export type BriefingSpec = {
  title: string;
  goal: string;
  chunks: BriefingChunk[];
  tray?: BriefingTray | null;
  questions?: BriefingQuestion[] | null;
  decisionTree?: DecisionTreeSpec | null;
  completionPrompt?: string | null;
};

export type QuestionAnswer = {
  question: string;
  section?: string;
  selected: string[];
  answer: string;
  status: "answered" | "unresolved";
};

export type AnnotationContext = {
  targetMode: "selection" | "element";
  elementKind?: string;
  headingPath?: string[];
  surroundingText?: string;
};

export type InlineAnnotation = {
  id?: string;
  location: string;
  sectionIndex?: number;
  region?: string;
  startOffset?: number;
  endOffset?: number;
  prefix?: string;
  suffix?: string;
  quote: string;
  comment: string;
  target?: Record<string, string>;
  context?: AnnotationContext;
};

export type VisualMarkupKind =
  | "pin"
  | "box"
  | "arrow"
  | "freehand"
  | "mermaid-node"
  | "mermaid-edge";

export type VisualMarkupItem = {
  number: number;
  kind: VisualMarkupKind;
  color: string;
  comment: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  x2?: number;
  y2?: number;
  points?: Array<{ x: number; y: number }>;
  nodeId?: string;
  nodeLabel?: string;
};

export type VisualMarkup = {
  id?: string;
  location: string;
  sectionIndex?: number;
  mediaKind: "image" | "mermaid";
  mediaKey?: string;
  sourceAlt?: string;
  sourceSrc?: string;
  mermaidSource?: string;
  annotatedImageName?: string;
  annotatedImageUrl?: string;
  annotatedImagePath?: string;
  items: VisualMarkupItem[];
};

export type BriefingFeedback = {
  questions: QuestionAnswer[];
  annotations: InlineAnnotation[];
  notes: string[];
  visualMarkups?: VisualMarkup[];
  decisionTree?: DecisionTreeFeedback;
};

export type BriefingStatus = "active" | "completed" | "cancelled";

export type BriefingOutcome =
  | { briefingId: string; status: "pending"; url?: string }
  | { briefingId: string; status: "completed"; feedback: BriefingFeedback; url?: string }
  | { briefingId: string; status: "cancelled"; feedback: BriefingFeedback; url?: string };

export type BriefingSummary = {
  briefingId: string;
  title: string;
  goal: string;
  status: BriefingStatus;
  url: string;
  sessionId?: string;
  harness?: string;
  chunkCount: number;
  questionCount: number;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
};

/** Canonical JSON Schema compatible with Pi's registerTool and MCP ListTools. */
export const BRIEFING_JSON_SCHEMA = {
  type: "object",
  title: "Briefing",
  description:
    "A paced browser briefing: semantic chunks in dependency order, optional context panel, and questions. Every prose field accepts Markdown (GFM tables, fenced code with a language tag, ```mermaid fences for flows/architecture/state, ```vega-lite fences for charts, and `![alt](path)` images/videos from an https URL or a local PNG/JPEG/GIF/WebP/MP4/MOV/WebM file).",
  additionalProperties: false,
  required: ["title", "goal", "chunks"],
  properties: {
    title: {
      type: "string",
      description: "Short title for the briefing.",
    },
    goal: {
      type: "string",
      description: "The user's current goal or the outcome this presentation supports.",
    },
    chunks: {
      type: "array",
      minItems: 1,
      maxItems: MAX_CHUNKS,
      description: "1-10 semantic chunks in the order the user should encounter them.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "mainPoint"],
        properties: {
          title: {
            type: "string",
            description: "Short descriptive title for this semantic chunk.",
          },
          purpose: {
            type: ["string", "null"],
            description: "One sentence explaining why this chunk matters to the user's goal.",
          },
          mainPoint: {
            type: "string",
            description: "The single main claim or idea. Keep it concise and self-contained.",
          },
          keyPoints: {
            type: ["array", "null"],
            maxItems: MAX_KEY_POINTS,
            items: { type: "string" },
            description:
              "Aim for 3-5 supporting points; use up to 8 only when keeping one semantic chunk coherent.",
          },
          details: {
            type: ["string", "null"],
            description:
              "Optional supporting explanation, tables, code, diagrams, or charts that belong on this section.",
          },
          remember: {
            type: ["array", "null"],
            maxItems: MAX_REMEMBER,
            items: { type: "string" },
            description: "1-4 memory anchors needed later.",
          },
          questions: {
            type: ["array", "null"],
            maxItems: MAX_CHUNK_QUESTIONS,
            description:
              "0-4 questions that depend on this section, shown at the bottom of this card right under their context. Prefer these over top-level questions whenever a question refers to one section.",
            items: questionSchema(),
          },
        },
      },
    },
    tray: {
      type: ["object", "null"],
      additionalProperties: false,
      description:
        "Optional Context panel content: stable context, running summary, and open questions.",
      properties: {
        runningSummary: {
          type: ["string", "null"],
          description: "Compact synthesis that remains visible throughout.",
        },
        keyContext: {
          type: ["array", "null"],
          maxItems: MAX_TRAY_CONTEXT,
          items: { type: "string" },
          description: "Stable context the user should not have to remember.",
        },
        openQuestions: {
          type: ["array", "null"],
          maxItems: MAX_TRAY_OPEN_QUESTIONS,
          items: { type: "string" },
          description: "Unresolved questions to keep visible.",
        },
      },
    },
    questions: {
      type: ["array", "null"],
      maxItems: MAX_TOP_QUESTIONS,
      description:
        "0-6 questions that span the whole briefing, shown on the final review screen. A question about one section belongs in that chunk's `questions` instead.",
      items: questionSchema(),
    },
    decisionTree: {
      type: ["object", "null"],
      additionalProperties: false,
      required: ["rootId", "nodes"],
      description:
        "Optional interactive decision tree for live brainstorming of dependent decisions. Renders a live SVG graph where answering a node expands the next level (dynamically via Pi's fast model pass in dynamic/hybrid mode, or via static `nextNodeId` links on any harness). Users can click any earlier node to backtrack or fork new branches.",
      properties: {
        title: {
          type: ["string", "null"],
          description: "Short heading for the decision tree step.",
        },
        goal: {
          type: ["string", "null"],
          description: "Brainstorming goal used to guide dynamic follow-up questions.",
        },
        mode: {
          type: ["string", "null"],
          enum: ["dynamic", "static", "hybrid", null],
          description:
            "Expansion mode: `dynamic` (LLM expands every answer in Pi), `static` (uses `nextNodeId` links only), or `hybrid` (follows `nextNodeId` when matched, else expands dynamically in Pi). Default: `dynamic`.",
        },
        maxDepth: {
          type: ["integer", "null"],
          minimum: 1,
          maximum: MAX_TREE_DEPTH,
          description: "Maximum branching depth before wrapping up (1-8, default 4).",
        },
        rootId: { type: "string", description: "ID of the starting root node in `nodes`." },
        nodes: {
          type: "array",
          minItems: 1,
          maxItems: MAX_TREE_NODES,
          description:
            "Seed nodes (at minimum the root node, plus any optional static branch targets).",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "title", "question"],
            properties: {
              id: { type: "string", description: "Unique short slug id (e.g. 'root', 'auth')." },
              title: {
                type: "string",
                description: "Short node label shown on the live graph (2-6 words).",
              },
              question: { type: "string", description: "Decision question for this node." },
              context: {
                type: ["string", "null"],
                description: "Optional Markdown context for this decision.",
              },
              multiSelect: {
                type: ["boolean", "null"],
                description: "Allow multiple selections on this node.",
              },
              summary: { type: ["string", "null"], description: "Optional short node summary." },
              terminal: {
                type: ["boolean", "null"],
                description: "True if this node concludes its branch.",
              },
              options: {
                type: ["array", "null"],
                minItems: MIN_OPTIONS,
                maxItems: MAX_OPTIONS,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["label"],
                  properties: {
                    label: { type: "string" },
                    description: { type: ["string", "null"] },
                    tradeoffs: {
                      type: ["array", "null"],
                      maxItems: MAX_TRADEOFFS,
                      items: { type: "string" },
                    },
                    recommended: { type: ["boolean", "null"] },
                    nextNodeId: {
                      type: ["string", "null"],
                      description:
                        "Optional static target node id in `nodes` when this option is chosen.",
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    completionPrompt: {
      type: ["string", "null"],
      description: "Short heading for the final review screen.",
    },
  },
} as const;

function questionSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["question"],
    description:
      "A question for the user. With options it is a choice (the user can still answer in their own words instead); without options it is an open question. Answers are never required: an unanswered question returns as `unresolved`.",
    properties: {
      question: {
        type: "string",
        description: "The concrete question for the user.",
      },
      context: {
        type: ["string", "null"],
        description: "Only the context needed to answer it.",
      },
      multiSelect: {
        type: ["boolean", "null"],
        description:
          "Allow several options at once, for independent rather than mutually exclusive choices.",
      },
      options: {
        type: ["array", "null"],
        minItems: MIN_OPTIONS,
        maxItems: MAX_OPTIONS,
        description:
          "Omit for an open question, or provide 2-4 meaningfully distinct options with the recommended one first.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["label"],
          properties: {
            label: { type: "string", description: "Short option label." },
            description: {
              type: ["string", "null"],
              description: "What this option means and when it fits.",
            },
            tradeoffs: {
              type: ["array", "null"],
              maxItems: MAX_TRADEOFFS,
              items: { type: "string" },
              description: "Concrete implications or tradeoffs.",
            },
            recommended: {
              type: ["boolean", "null"],
              description: "Mark true only when recommending this option.",
            },
          },
        },
      },
    },
  } as const;
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

function assertObject(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) {
      throw new ValidationError(`Unknown field ${JSON.stringify(key)} at ${path}`);
    }
  }
}

function assertNonEmptyString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`${path} must be a non-empty string`);
  }
  checkFencedBlockSizes(value, path);
  return value;
}

function assertOptionalString(value: unknown, path: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new ValidationError(`${path} must be a string or null`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  checkFencedBlockSizes(value, path);
  return value;
}

function assertOptionalStringArray(
  value: unknown,
  max: number,
  path: string,
): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new ValidationError(`${path} must be an array`);
  }
  if (value.length > max) {
    throw new ValidationError(`${path} has ${value.length} items; maximum is ${max}`);
  }
  return value.map((item, idx) => assertNonEmptyString(item, `${path}[${idx}]`));
}

function checkFencedBlockSizes(text: string, path: string): void {
  const fenceRegex = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm;
  let match: RegExpExecArray | null = fenceRegex.exec(text);
  while (match !== null) {
    const blockBytes = Buffer.byteLength(match[0], "utf8");
    if (blockBytes > MAX_FENCED_BLOCK_BYTES) {
      throw new ValidationError(
        `Fenced block at ${path} is ${blockBytes} bytes; maximum is ${MAX_FENCED_BLOCK_BYTES} bytes`,
      );
    }
    match = fenceRegex.exec(text);
  }
}

function validateQuestion(raw: unknown, path: string): BriefingQuestion {
  const obj = assertObject(raw, path);
  assertAllowedKeys(obj, ["question", "context", "options", "multiSelect"], path);

  const question = assertNonEmptyString(obj.question, `${path}.question`);
  const context = assertOptionalString(obj.context, `${path}.context`);

  let multiSelect: boolean | undefined;
  if (obj.multiSelect !== undefined && obj.multiSelect !== null) {
    if (typeof obj.multiSelect !== "boolean") {
      throw new ValidationError(`${path}.multiSelect must be a boolean`);
    }
    multiSelect = obj.multiSelect;
  }

  let options: QuestionOption[] | undefined;
  if (obj.options !== undefined && obj.options !== null) {
    if (!Array.isArray(obj.options)) {
      throw new ValidationError(`${path}.options must be an array`);
    }
    if (
      obj.options.length > 0 &&
      (obj.options.length < MIN_OPTIONS || obj.options.length > MAX_OPTIONS)
    ) {
      throw new ValidationError(
        `${path}.options must have ${MIN_OPTIONS}-${MAX_OPTIONS} options (got ${obj.options.length})`,
      );
    }
    if (obj.options.length > 0) {
      const seenLabels = new Set<string>();
      options = obj.options.map((rawOpt, idx) => {
        const optPath = `${path}.options[${idx}]`;
        const opt = assertObject(rawOpt, optPath);
        assertAllowedKeys(opt, ["label", "description", "tradeoffs", "recommended"], optPath);
        const label = assertNonEmptyString(opt.label, `${optPath}.label`).trim();
        if (seenLabels.has(label)) {
          throw new ValidationError(
            `Duplicate option label ${JSON.stringify(label)} at ${path}.options`,
          );
        }
        seenLabels.add(label);
        const description = assertOptionalString(opt.description, `${optPath}.description`);
        const tradeoffs = assertOptionalStringArray(
          opt.tradeoffs,
          MAX_TRADEOFFS,
          `${optPath}.tradeoffs`,
        );
        let recommended: boolean | undefined;
        if (opt.recommended !== undefined && opt.recommended !== null) {
          if (typeof opt.recommended !== "boolean") {
            throw new ValidationError(`${optPath}.recommended must be a boolean`);
          }
          recommended = opt.recommended;
        }
        return {
          label,
          ...(description !== undefined ? { description } : {}),
          ...(tradeoffs !== undefined ? { tradeoffs } : {}),
          ...(recommended !== undefined ? { recommended } : {}),
        };
      });
    }
  }

  return {
    question,
    ...(context !== undefined ? { context } : {}),
    ...(options !== undefined ? { options } : {}),
    ...(multiSelect !== undefined ? { multiSelect } : {}),
  };
}

function validateDecisionTreeSpec(raw: unknown, path: string): DecisionTreeSpec {
  const obj = assertObject(raw, path);
  assertAllowedKeys(obj, ["title", "goal", "mode", "maxDepth", "rootId", "nodes"], path);

  const title = assertOptionalString(obj.title, `${path}.title`);
  const goal = assertOptionalString(obj.goal, `${path}.goal`);
  let mode: DecisionTreeMode = "dynamic";
  if (obj.mode !== undefined && obj.mode !== null) {
    if (obj.mode !== "dynamic" && obj.mode !== "static" && obj.mode !== "hybrid") {
      throw new ValidationError(`${path}.mode must be "dynamic", "static", or "hybrid"`);
    }
    mode = obj.mode;
  }

  let maxDepth = 4;
  if (obj.maxDepth !== undefined && obj.maxDepth !== null) {
    if (
      typeof obj.maxDepth !== "number" ||
      !Number.isInteger(obj.maxDepth) ||
      obj.maxDepth < 1 ||
      obj.maxDepth > MAX_TREE_DEPTH
    ) {
      throw new ValidationError(`${path}.maxDepth must be an integer 1..${MAX_TREE_DEPTH}`);
    }
    maxDepth = obj.maxDepth;
  }

  const rootId = assertNonEmptyString(obj.rootId, `${path}.rootId`).trim();
  if (!Array.isArray(obj.nodes) || obj.nodes.length < 1 || obj.nodes.length > MAX_TREE_NODES) {
    throw new ValidationError(`${path}.nodes must be an array of 1-${MAX_TREE_NODES} nodes`);
  }

  const seenIds = new Set<string>();
  const nodes: DecisionTreeNodeSpec[] = obj.nodes.map((rawNode, idx) => {
    const nPath = `${path}.nodes[${idx}]`;
    const node = assertObject(rawNode, nPath);
    assertAllowedKeys(
      node,
      ["id", "title", "question", "context", "options", "multiSelect", "summary", "terminal"],
      nPath,
    );
    const id = assertNonEmptyString(node.id, `${nPath}.id`).trim();
    if (id.length > 64) {
      throw new ValidationError(`${nPath}.id must be <= 64 chars`);
    }
    if (seenIds.has(id)) {
      throw new ValidationError(`Duplicate node id ${JSON.stringify(id)} at ${path}.nodes`);
    }
    seenIds.add(id);

    const nTitle = assertNonEmptyString(node.title, `${nPath}.title`).trim();
    const question = assertNonEmptyString(node.question, `${nPath}.question`);
    const context = assertOptionalString(node.context, `${nPath}.context`);
    const summary = assertOptionalString(node.summary, `${nPath}.summary`);

    let multiSelect: boolean | undefined;
    if (node.multiSelect !== undefined && node.multiSelect !== null) {
      if (typeof node.multiSelect !== "boolean") {
        throw new ValidationError(`${nPath}.multiSelect must be a boolean`);
      }
      multiSelect = node.multiSelect;
    }

    let terminal: boolean | undefined;
    if (node.terminal !== undefined && node.terminal !== null) {
      if (typeof node.terminal !== "boolean") {
        throw new ValidationError(`${nPath}.terminal must be a boolean`);
      }
      terminal = node.terminal;
    }

    let options: DecisionTreeOption[] | undefined;
    if (node.options !== undefined && node.options !== null) {
      if (!Array.isArray(node.options)) {
        throw new ValidationError(`${nPath}.options must be an array`);
      }
      if (
        node.options.length > 0 &&
        (node.options.length < MIN_OPTIONS || node.options.length > MAX_OPTIONS)
      ) {
        throw new ValidationError(
          `${nPath}.options must have ${MIN_OPTIONS}-${MAX_OPTIONS} options`,
        );
      }
      if (node.options.length > 0) {
        const seenLabels = new Set<string>();
        options = node.options.map((rawOpt, oIdx) => {
          const oPath = `${nPath}.options[${oIdx}]`;
          const opt = assertObject(rawOpt, oPath);
          assertAllowedKeys(
            opt,
            ["label", "description", "tradeoffs", "recommended", "nextNodeId"],
            oPath,
          );
          const label = assertNonEmptyString(opt.label, `${oPath}.label`).trim();
          if (seenLabels.has(label)) {
            throw new ValidationError(
              `Duplicate option label ${JSON.stringify(label)} at ${nPath}.options`,
            );
          }
          seenLabels.add(label);
          const description = assertOptionalString(opt.description, `${oPath}.description`);
          const tradeoffs = assertOptionalStringArray(
            opt.tradeoffs,
            MAX_TRADEOFFS,
            `${oPath}.tradeoffs`,
          );
          const nextNodeId = assertOptionalString(opt.nextNodeId, `${oPath}.nextNodeId`)?.trim();
          let recommended: boolean | undefined;
          if (opt.recommended !== undefined && opt.recommended !== null) {
            if (typeof opt.recommended !== "boolean") {
              throw new ValidationError(`${oPath}.recommended must be a boolean`);
            }
            recommended = opt.recommended;
          }
          return {
            label,
            ...(description !== undefined ? { description } : {}),
            ...(tradeoffs !== undefined ? { tradeoffs } : {}),
            ...(recommended !== undefined ? { recommended } : {}),
            ...(nextNodeId !== undefined ? { nextNodeId } : {}),
          };
        });
      }
    }

    return {
      id,
      title: nTitle,
      question,
      ...(context !== undefined ? { context } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(multiSelect !== undefined ? { multiSelect } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(terminal !== undefined ? { terminal } : {}),
    };
  });

  if (!seenIds.has(rootId)) {
    throw new ValidationError(
      `${path}.rootId ${JSON.stringify(rootId)} not found in ${path}.nodes`,
    );
  }
  const nodeById = new Map<string, DecisionTreeNodeSpec>();
  for (const node of nodes) {
    nodeById.set(node.id, node);
    for (const opt of node.options ?? []) {
      if (opt.nextNodeId && !seenIds.has(opt.nextNodeId)) {
        throw new ValidationError(
          `Option ${JSON.stringify(opt.label)} on node ${JSON.stringify(node.id)} references unknown nextNodeId ${JSON.stringify(opt.nextNodeId)}`,
        );
      }
    }
  }

  // Reject static cycles via 3-color DFS so static branching cannot loop infinitely.
  const color = new Map<string, 0 | 1 | 2>();
  const dfsCycle = (id: string) => {
    color.set(id, 1);
    const n = nodeById.get(id);
    for (const opt of n?.options ?? []) {
      if (!opt.nextNodeId) continue;
      const c = color.get(opt.nextNodeId) ?? 0;
      if (c === 1) {
        throw new ValidationError(
          `Static cycle detected in ${path}.nodes involving ${JSON.stringify(id)} -> ${JSON.stringify(opt.nextNodeId)}`,
        );
      }
      if (c === 0) dfsCycle(opt.nextNodeId);
    }
    color.set(id, 2);
  };
  for (const node of nodes) {
    if ((color.get(node.id) ?? 0) === 0) dfsCycle(node.id);
  }

  return {
    ...(title !== undefined ? { title } : {}),
    ...(goal !== undefined ? { goal } : {}),
    mode,
    maxDepth,
    rootId,
    nodes,
  };
}

export function validateBriefingSpec(raw: unknown): BriefingSpec {
  const serializedBytes = Buffer.byteLength(JSON.stringify(raw ?? null), "utf8");
  if (serializedBytes > MAX_BRIEFING_BYTES) {
    throw new ValidationError(
      `Briefing payload is ${serializedBytes} bytes; maximum is ${MAX_BRIEFING_BYTES} bytes`,
    );
  }

  const obj = assertObject(raw, "briefing");
  assertAllowedKeys(
    obj,
    ["title", "goal", "chunks", "tray", "questions", "decisionTree", "completionPrompt"],
    "briefing",
  );

  const title = assertNonEmptyString(obj.title, "briefing.title").trim();
  const goal = assertNonEmptyString(obj.goal, "briefing.goal").trim();
  const completionPrompt = assertOptionalString(obj.completionPrompt, "briefing.completionPrompt");

  if (!Array.isArray(obj.chunks) || obj.chunks.length < 1 || obj.chunks.length > MAX_CHUNKS) {
    throw new ValidationError(`briefing.chunks must be an array of 1-${MAX_CHUNKS} chunks`);
  }

  const chunks: BriefingChunk[] = obj.chunks.map((rawChunk, idx) => {
    const cPath = `briefing.chunks[${idx}]`;
    const chunk = assertObject(rawChunk, cPath);
    assertAllowedKeys(
      chunk,
      ["title", "purpose", "mainPoint", "keyPoints", "details", "remember", "questions"],
      cPath,
    );

    const cTitle = assertNonEmptyString(chunk.title, `${cPath}.title`).trim();
    const purpose = assertOptionalString(chunk.purpose, `${cPath}.purpose`);
    const mainPoint = assertNonEmptyString(chunk.mainPoint, `${cPath}.mainPoint`);
    const keyPoints = assertOptionalStringArray(
      chunk.keyPoints,
      MAX_KEY_POINTS,
      `${cPath}.keyPoints`,
    );
    const details = assertOptionalString(chunk.details, `${cPath}.details`);
    const remember = assertOptionalStringArray(chunk.remember, MAX_REMEMBER, `${cPath}.remember`);

    let questions: BriefingQuestion[] | undefined;
    if (chunk.questions !== undefined && chunk.questions !== null) {
      if (!Array.isArray(chunk.questions)) {
        throw new ValidationError(`${cPath}.questions must be an array`);
      }
      if (chunk.questions.length > MAX_CHUNK_QUESTIONS) {
        throw new ValidationError(
          `${cPath}.questions has ${chunk.questions.length} items; maximum is ${MAX_CHUNK_QUESTIONS}`,
        );
      }
      if (chunk.questions.length > 0) {
        questions = chunk.questions.map((q, qIdx) =>
          validateQuestion(q, `${cPath}.questions[${qIdx}]`),
        );
      }
    }

    return {
      title: cTitle,
      mainPoint,
      ...(purpose !== undefined ? { purpose } : {}),
      ...(keyPoints !== undefined ? { keyPoints } : {}),
      ...(details !== undefined ? { details } : {}),
      ...(remember !== undefined ? { remember } : {}),
      ...(questions !== undefined ? { questions } : {}),
    };
  });

  let tray: BriefingTray | undefined;
  if (obj.tray !== undefined && obj.tray !== null) {
    const tObj = assertObject(obj.tray, "briefing.tray");
    assertAllowedKeys(tObj, ["runningSummary", "keyContext", "openQuestions"], "briefing.tray");
    const runningSummary = assertOptionalString(
      tObj.runningSummary,
      "briefing.tray.runningSummary",
    );
    const keyContext = assertOptionalStringArray(
      tObj.keyContext,
      MAX_TRAY_CONTEXT,
      "briefing.tray.keyContext",
    );
    const openQuestions = assertOptionalStringArray(
      tObj.openQuestions,
      MAX_TRAY_OPEN_QUESTIONS,
      "briefing.tray.openQuestions",
    );
    tray = {
      ...(runningSummary !== undefined ? { runningSummary } : {}),
      ...(keyContext !== undefined ? { keyContext } : {}),
      ...(openQuestions !== undefined ? { openQuestions } : {}),
    };
  }

  let questions: BriefingQuestion[] | undefined;
  if (obj.questions !== undefined && obj.questions !== null) {
    if (!Array.isArray(obj.questions)) {
      throw new ValidationError("briefing.questions must be an array");
    }
    if (obj.questions.length > MAX_TOP_QUESTIONS) {
      throw new ValidationError(
        `briefing.questions has ${obj.questions.length} items; maximum is ${MAX_TOP_QUESTIONS}`,
      );
    }
    if (obj.questions.length > 0) {
      questions = obj.questions.map((q, qIdx) =>
        validateQuestion(q, `briefing.questions[${qIdx}]`),
      );
    }
  }

  let decisionTree: DecisionTreeSpec | undefined;
  if (obj.decisionTree !== undefined && obj.decisionTree !== null) {
    decisionTree = validateDecisionTreeSpec(obj.decisionTree, "briefing.decisionTree");
  }

  return {
    title,
    goal,
    chunks,
    ...(tray !== undefined ? { tray } : {}),
    ...(questions !== undefined ? { questions } : {}),
    ...(decisionTree !== undefined ? { decisionTree } : {}),
    ...(completionPrompt !== undefined ? { completionPrompt } : {}),
  };
}

export type ExpectedQuestion = {
  key: string;
  question: string;
  section?: string;
  options: Set<string>;
  multiSelect: boolean;
};

export function collectExpectedQuestions(spec: BriefingSpec): ExpectedQuestion[] {
  const out: ExpectedQuestion[] = [];
  spec.chunks.forEach((chunk, cIdx) => {
    (chunk.questions ?? []).forEach((q, qIdx) => {
      out.push({
        key: `chunk:${cIdx}:${qIdx}`,
        question: q.question,
        section: chunk.title,
        options: new Set((q.options ?? []).map((o) => o.label)),
        multiSelect: Boolean(q.multiSelect),
      });
    });
  });
  (spec.questions ?? []).forEach((q, qIdx) => {
    out.push({
      key: `review:${qIdx}`,
      question: q.question,
      section: undefined,
      options: new Set((q.options ?? []).map((o) => o.label)),
      multiSelect: Boolean(q.multiSelect),
    });
  });
  return out;
}

export type FeedbackValidationOptions = {
  resolveSnapshot?: (name: string) => { path: string; url?: string } | undefined;
};

const MARKUP_KINDS = new Set<VisualMarkupKind>([
  "pin",
  "box",
  "arrow",
  "freehand",
  "mermaid-node",
  "mermaid-edge",
]);
const SNAPSHOT_NAME_RE = /^annotated-[a-f0-9]{16}\.png$/;

function assertUnitCoord(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < -0.05 || value > 1.05) {
    throw new ValidationError(`${path} must be a normalized coordinate in [0, 1]`);
  }
  return Math.max(0, Math.min(1, value));
}

function validateAnnotationContext(raw: unknown, path: string): AnnotationContext {
  const obj = assertObject(raw, path);
  assertAllowedKeys(obj, ["targetMode", "elementKind", "headingPath", "surroundingText"], path);
  if (obj.targetMode !== "selection" && obj.targetMode !== "element") {
    throw new ValidationError(`${path}.targetMode must be "selection" or "element"`);
  }
  let elementKind: string | undefined;
  if (obj.elementKind !== undefined) {
    if (
      typeof obj.elementKind !== "string" ||
      obj.elementKind.trim().length === 0 ||
      obj.elementKind.length > 64
    ) {
      throw new ValidationError(`${path}.elementKind must be a non-empty string <= 64 chars`);
    }
    elementKind = obj.elementKind.trim();
  }
  let headingPath: string[] | undefined;
  if (obj.headingPath !== undefined) {
    if (!Array.isArray(obj.headingPath) || obj.headingPath.length > MAX_HEADING_PATH) {
      throw new ValidationError(
        `${path}.headingPath must be an array of <= ${MAX_HEADING_PATH} strings`,
      );
    }
    headingPath = obj.headingPath.map((h, i) => {
      if (typeof h !== "string" || h.trim().length === 0 || h.length > MAX_LOCATION_CHARS) {
        throw new ValidationError(`${path}.headingPath[${i}] must be a non-empty string`);
      }
      return h.trim();
    });
  }
  let surroundingText: string | undefined;
  if (obj.surroundingText !== undefined) {
    if (
      typeof obj.surroundingText !== "string" ||
      obj.surroundingText.length > MAX_SURROUNDING_CHARS
    ) {
      throw new ValidationError(
        `${path}.surroundingText must be a string <= ${MAX_SURROUNDING_CHARS} chars`,
      );
    }
    const trimmed = obj.surroundingText.trim();
    if (trimmed) surroundingText = trimmed;
  }
  return {
    targetMode: obj.targetMode,
    ...(elementKind ? { elementKind } : {}),
    ...(headingPath && headingPath.length > 0 ? { headingPath } : {}),
    ...(surroundingText ? { surroundingText } : {}),
  };
}

function validateVisualMarkup(
  raw: unknown,
  path: string,
  options?: FeedbackValidationOptions,
): VisualMarkup {
  const obj = assertObject(raw, path);
  assertAllowedKeys(
    obj,
    [
      "id",
      "location",
      "sectionIndex",
      "mediaKind",
      "mediaKey",
      "sourceAlt",
      "sourceSrc",
      "mermaidSource",
      "annotatedImageName",
      "items",
    ],
    path,
  );

  if (
    typeof obj.location !== "string" ||
    obj.location.trim().length === 0 ||
    obj.location.length > MAX_LOCATION_CHARS
  ) {
    throw new ValidationError(
      `${path}.location must be a non-empty string <= ${MAX_LOCATION_CHARS} chars`,
    );
  }
  if (obj.mediaKind !== "image" && obj.mediaKind !== "mermaid") {
    throw new ValidationError(`${path}.mediaKind must be "image" or "mermaid"`);
  }
  let sectionIndex: number | undefined;
  if (obj.sectionIndex !== undefined) {
    if (
      typeof obj.sectionIndex !== "number" ||
      !Number.isInteger(obj.sectionIndex) ||
      obj.sectionIndex < 0
    ) {
      throw new ValidationError(`${path}.sectionIndex must be a non-negative integer`);
    }
    sectionIndex = obj.sectionIndex;
  }
  let sourceAlt: string | undefined;
  if (obj.sourceAlt !== undefined) {
    if (typeof obj.sourceAlt !== "string" || obj.sourceAlt.length > MAX_LOCATION_CHARS) {
      throw new ValidationError(
        `${path}.sourceAlt must be a string <= ${MAX_LOCATION_CHARS} chars`,
      );
    }
    const t = obj.sourceAlt.trim();
    if (t) sourceAlt = t;
  }
  let sourceSrc: string | undefined;
  if (obj.sourceSrc !== undefined) {
    if (typeof obj.sourceSrc !== "string" || obj.sourceSrc.length > 2_000) {
      throw new ValidationError(`${path}.sourceSrc must be a string <= 2000 chars`);
    }
    const t = obj.sourceSrc.trim();
    if (t) sourceSrc = t;
  }
  let mermaidSource: string | undefined;
  if (obj.mermaidSource !== undefined) {
    if (
      typeof obj.mermaidSource !== "string" ||
      obj.mermaidSource.length > MAX_FENCED_BLOCK_BYTES
    ) {
      throw new ValidationError(`${path}.mermaidSource exceeds maximum size`);
    }
    const t = obj.mermaidSource.trim();
    if (t) mermaidSource = t;
  }
  let annotatedImageName: string | undefined;
  let annotatedImagePath: string | undefined;
  let annotatedImageUrl: string | undefined;
  if (obj.annotatedImageName !== undefined) {
    if (
      typeof obj.annotatedImageName !== "string" ||
      !SNAPSHOT_NAME_RE.test(obj.annotatedImageName)
    ) {
      throw new ValidationError(`${path}.annotatedImageName is not a valid snapshot name`);
    }
    annotatedImageName = obj.annotatedImageName;
    if (options?.resolveSnapshot) {
      const resolved = options.resolveSnapshot(annotatedImageName);
      if (!resolved) {
        throw new ValidationError(`${path}.annotatedImageName does not exist for this briefing`);
      }
      annotatedImagePath = resolved.path;
      if (resolved.url) annotatedImageUrl = resolved.url;
    }
  }

  if (!Array.isArray(obj.items) || obj.items.length === 0 || obj.items.length > MAX_MARKUP_ITEMS) {
    throw new ValidationError(`${path}.items must contain 1-${MAX_MARKUP_ITEMS} markup items`);
  }

  const items: VisualMarkupItem[] = obj.items.map((rawItem, idx) => {
    const iPath = `${path}.items[${idx}]`;
    const it = assertObject(rawItem, iPath);
    assertAllowedKeys(
      it,
      [
        "number",
        "kind",
        "color",
        "comment",
        "x",
        "y",
        "w",
        "h",
        "x2",
        "y2",
        "points",
        "nodeId",
        "nodeLabel",
      ],
      iPath,
    );
    if (typeof it.number !== "number" || !Number.isInteger(it.number) || it.number < 1) {
      throw new ValidationError(`${iPath}.number must be a positive integer`);
    }
    if (typeof it.kind !== "string" || !MARKUP_KINDS.has(it.kind as VisualMarkupKind)) {
      throw new ValidationError(`${iPath}.kind is invalid`);
    }
    if (typeof it.color !== "string" || it.color.trim().length === 0 || it.color.length > 32) {
      throw new ValidationError(`${iPath}.color must be a non-empty string <= 32 chars`);
    }
    if (typeof it.comment !== "string" || it.comment.length > MAX_COMMENT_CHARS) {
      throw new ValidationError(`${iPath}.comment must be a string <= ${MAX_COMMENT_CHARS} chars`);
    }
    const kind = it.kind as VisualMarkupKind;
    const out: VisualMarkupItem = {
      number: it.number,
      kind,
      color: it.color.trim(),
      comment: it.comment.trim(),
    };
    if (it.x !== undefined) out.x = assertUnitCoord(it.x, `${iPath}.x`);
    if (it.y !== undefined) out.y = assertUnitCoord(it.y, `${iPath}.y`);
    if (it.w !== undefined) out.w = assertUnitCoord(it.w, `${iPath}.w`);
    if (it.h !== undefined) out.h = assertUnitCoord(it.h, `${iPath}.h`);
    if (it.x2 !== undefined) out.x2 = assertUnitCoord(it.x2, `${iPath}.x2`);
    if (it.y2 !== undefined) out.y2 = assertUnitCoord(it.y2, `${iPath}.y2`);
    if (it.points !== undefined) {
      if (!Array.isArray(it.points) || it.points.length > MAX_FREEHAND_POINTS) {
        throw new ValidationError(
          `${iPath}.points must be an array of <= ${MAX_FREEHAND_POINTS} points`,
        );
      }
      out.points = it.points.map((pt, pIdx) => {
        const ptObj = assertObject(pt, `${iPath}.points[${pIdx}]`);
        assertAllowedKeys(ptObj, ["x", "y"], `${iPath}.points[${pIdx}]`);
        return {
          x: assertUnitCoord(ptObj.x, `${iPath}.points[${pIdx}].x`),
          y: assertUnitCoord(ptObj.y, `${iPath}.points[${pIdx}].y`),
        };
      });
    }
    if (it.nodeId !== undefined) {
      if (typeof it.nodeId !== "string" || it.nodeId.length > 200) {
        throw new ValidationError(`${iPath}.nodeId must be a string <= 200 chars`);
      }
      const t = it.nodeId.trim();
      if (t) out.nodeId = t;
    }
    if (it.nodeLabel !== undefined) {
      if (typeof it.nodeLabel !== "string" || it.nodeLabel.length > MAX_LOCATION_CHARS) {
        throw new ValidationError(
          `${iPath}.nodeLabel must be a string <= ${MAX_LOCATION_CHARS} chars`,
        );
      }
      const t = it.nodeLabel.trim();
      if (t) out.nodeLabel = t;
    }
    return out;
  });

  return {
    location: obj.location.trim(),
    ...(sectionIndex !== undefined ? { sectionIndex } : {}),
    mediaKind: obj.mediaKind,
    ...(typeof obj.mediaKey === "string" && obj.mediaKey.trim()
      ? { mediaKey: obj.mediaKey.trim().slice(0, 120) }
      : {}),
    ...(sourceAlt ? { sourceAlt } : {}),
    ...(sourceSrc ? { sourceSrc } : {}),
    ...(mermaidSource ? { mermaidSource } : {}),
    ...(annotatedImageName ? { annotatedImageName } : {}),
    ...(annotatedImageUrl ? { annotatedImageUrl } : {}),
    ...(annotatedImagePath ? { annotatedImagePath } : {}),
    items,
  };
}

function validateDecisionTreeFeedback(raw: unknown, path: string): DecisionTreeFeedback {
  const obj = assertObject(raw, path);
  assertAllowedKeys(obj, ["activePath", "exploredNodes", "synthesis"], path);

  if (!Array.isArray(obj.activePath) || obj.activePath.length > MAX_TREE_NODES) {
    throw new ValidationError(`${path}.activePath must be an array of <= ${MAX_TREE_NODES} items`);
  }
  const activePath: DecisionTreePathItem[] = obj.activePath.map((rawItem, idx) => {
    const p = `${path}.activePath[${idx}]`;
    const it = assertObject(rawItem, p);
    assertAllowedKeys(
      it,
      ["nodeId", "title", "question", "selected", "answer", "decisionSummary"],
      p,
    );
    const nodeId = assertNonEmptyString(it.nodeId, `${p}.nodeId`).trim();
    const title = assertNonEmptyString(it.title, `${p}.title`).trim();
    const question = assertNonEmptyString(it.question, `${p}.question`);
    if (!Array.isArray(it.selected) || it.selected.some((s) => typeof s !== "string")) {
      throw new ValidationError(`${p}.selected must be an array of strings`);
    }
    if (typeof it.answer !== "string" || it.answer.length > MAX_USER_TEXT_CHARS) {
      throw new ValidationError(`${p}.answer must be a string <= ${MAX_USER_TEXT_CHARS} chars`);
    }
    const decisionSummary = assertOptionalString(it.decisionSummary, `${p}.decisionSummary`);
    return {
      nodeId,
      title,
      question,
      selected: Array.from(new Set(it.selected as string[])),
      answer: it.answer.trim(),
      ...(decisionSummary ? { decisionSummary: decisionSummary.slice(0, 500) } : {}),
    };
  });

  if (!Array.isArray(obj.exploredNodes) || obj.exploredNodes.length > MAX_TREE_NODES * 2) {
    throw new ValidationError(
      `${path}.exploredNodes must be an array of <= ${MAX_TREE_NODES * 2} items`,
    );
  }
  const exploredNodes: DecisionTreeExploredNode[] = obj.exploredNodes.map((rawNode, idx) => {
    const p = `${path}.exploredNodes[${idx}]`;
    const it = assertObject(rawNode, p);
    assertAllowedKeys(
      it,
      [
        "nodeId",
        "parentId",
        "branchLabel",
        "title",
        "question",
        "selected",
        "answer",
        "decisionSummary",
        "status",
      ],
      p,
    );
    const nodeId = assertNonEmptyString(it.nodeId, `${p}.nodeId`).trim();
    const parentId = assertOptionalString(it.parentId, `${p}.parentId`)?.trim();
    const branchLabel = assertOptionalString(it.branchLabel, `${p}.branchLabel`)?.trim();
    const title = assertNonEmptyString(it.title, `${p}.title`).trim();
    const question = assertNonEmptyString(it.question, `${p}.question`);
    if (!Array.isArray(it.selected) || it.selected.some((s) => typeof s !== "string")) {
      throw new ValidationError(`${p}.selected must be an array of strings`);
    }
    if (typeof it.answer !== "string" || it.answer.length > MAX_USER_TEXT_CHARS) {
      throw new ValidationError(`${p}.answer must be a string <= ${MAX_USER_TEXT_CHARS} chars`);
    }
    if (it.status !== "answered" && it.status !== "unanswered") {
      throw new ValidationError(`${p}.status must be "answered" or "unanswered"`);
    }
    const decisionSummary = assertOptionalString(it.decisionSummary, `${p}.decisionSummary`);
    return {
      nodeId,
      ...(parentId ? { parentId } : {}),
      ...(branchLabel ? { branchLabel } : {}),
      title,
      question,
      selected: Array.from(new Set(it.selected as string[])),
      answer: it.answer.trim(),
      ...(decisionSummary ? { decisionSummary: decisionSummary.slice(0, 500) } : {}),
      status: it.status,
    };
  });

  const synthesis = assertOptionalString(obj.synthesis, `${path}.synthesis`);
  return {
    activePath,
    exploredNodes,
    ...(synthesis ? { synthesis: synthesis.slice(0, 4000) } : {}),
  };
}

export function validateFeedbackSubmission(
  spec: BriefingSpec,
  raw: unknown,
  options?: FeedbackValidationOptions,
): BriefingFeedback {
  const bytes = Buffer.byteLength(JSON.stringify(raw ?? null), "utf8");
  if (bytes > MAX_SUBMISSION_BYTES) {
    throw new ValidationError(
      `Submission payload is ${bytes} bytes; maximum is ${MAX_SUBMISSION_BYTES}`,
    );
  }
  const obj = assertObject(raw, "submission");
  assertAllowedKeys(
    obj,
    ["questions", "annotations", "notes", "visualMarkups", "decisionTree"],
    "submission",
  );

  const expected = collectExpectedQuestions(spec);
  if (!Array.isArray(obj.questions)) {
    throw new ValidationError("submission.questions must be an array");
  }
  if (obj.questions.length !== expected.length) {
    throw new ValidationError(
      `submission.questions has ${obj.questions.length} entries; expected ${expected.length}`,
    );
  }

  const questions: QuestionAnswer[] = obj.questions.map((rawAns, idx) => {
    const aPath = `submission.questions[${idx}]`;
    const ans = assertObject(rawAns, aPath);
    assertAllowedKeys(ans, ["question", "section", "selected", "answer", "status"], aPath);
    const exp = expected[idx];

    if (ans.question !== exp.question) {
      throw new ValidationError(`${aPath}.question does not match expected question`);
    }
    if (exp.section !== undefined && ans.section !== undefined && ans.section !== exp.section) {
      throw new ValidationError(`${aPath}.section does not match expected section`);
    }
    if (!Array.isArray(ans.selected) || ans.selected.some((s) => typeof s !== "string")) {
      throw new ValidationError(`${aPath}.selected must be an array of strings`);
    }
    const selected = Array.from(new Set(ans.selected as string[]));
    if (exp.options.size === 0 && selected.length > 0) {
      throw new ValidationError(`${aPath}.selected must be empty for an open question`);
    }
    if (!exp.multiSelect && selected.length > 1) {
      throw new ValidationError(`${aPath}.selected allows at most one option`);
    }
    for (const choice of selected) {
      if (!exp.options.has(choice)) {
        throw new ValidationError(
          `${aPath}.selected contains unknown option ${JSON.stringify(choice)}`,
        );
      }
    }
    if (typeof ans.answer !== "string") {
      throw new ValidationError(`${aPath}.answer must be a string`);
    }
    if (ans.answer.length > MAX_USER_TEXT_CHARS) {
      throw new ValidationError(`${aPath}.answer exceeds ${MAX_USER_TEXT_CHARS} characters`);
    }
    const trimmedAnswer = ans.answer.trim();
    const computedStatus: "answered" | "unresolved" =
      selected.length > 0 || trimmedAnswer.length > 0 ? "answered" : "unresolved";
    if (ans.status !== undefined && ans.status !== computedStatus) {
      throw new ValidationError(
        `${aPath}.status is ${JSON.stringify(ans.status)}; expected ${JSON.stringify(computedStatus)}`,
      );
    }

    return {
      question: exp.question,
      ...(exp.section !== undefined ? { section: exp.section } : {}),
      selected,
      answer: trimmedAnswer,
      status: computedStatus,
    };
  });

  if (!Array.isArray(obj.annotations)) {
    throw new ValidationError("submission.annotations must be an array");
  }
  if (obj.annotations.length > MAX_ANNOTATIONS) {
    throw new ValidationError(`submission.annotations exceeds ${MAX_ANNOTATIONS} items`);
  }
  const annotations: InlineAnnotation[] = obj.annotations.map((rawAnn, idx) => {
    const p = `submission.annotations[${idx}]`;
    const ann = assertObject(rawAnn, p);
    assertAllowedKeys(
      ann,
      [
        "id",
        "location",
        "sectionIndex",
        "region",
        "startOffset",
        "endOffset",
        "prefix",
        "suffix",
        "quote",
        "comment",
        "target",
        "context",
      ],
      p,
    );
    if (
      typeof ann.location !== "string" ||
      ann.location.trim().length === 0 ||
      ann.location.length > MAX_LOCATION_CHARS
    ) {
      throw new ValidationError(
        `${p}.location must be a non-empty string <= ${MAX_LOCATION_CHARS} chars`,
      );
    }
    if (
      typeof ann.quote !== "string" ||
      ann.quote.trim().length === 0 ||
      ann.quote.length > MAX_QUOTE_CHARS
    ) {
      throw new ValidationError(
        `${p}.quote must be a non-empty string <= ${MAX_QUOTE_CHARS} chars`,
      );
    }
    if (
      typeof ann.comment !== "string" ||
      ann.comment.trim().length === 0 ||
      ann.comment.length > MAX_COMMENT_CHARS
    ) {
      throw new ValidationError(
        `${p}.comment must be a non-empty string <= ${MAX_COMMENT_CHARS} chars`,
      );
    }
    let target: Record<string, string> | undefined;
    if (ann.target !== undefined) {
      const tObj = assertObject(ann.target, `${p}.target`);
      target = {};
      for (const [k, v] of Object.entries(tObj)) {
        if (typeof v !== "string") {
          throw new ValidationError(`${p}.target.${k} must be a string`);
        }
        target[k] = v;
      }
    }
    let context: AnnotationContext | undefined;
    if (ann.context !== undefined) {
      context = validateAnnotationContext(ann.context, `${p}.context`);
    }
    return {
      location: ann.location.trim(),
      quote: ann.quote.trim(),
      comment: ann.comment.trim(),
      ...(target ? { target } : {}),
      ...(context ? { context } : {}),
    };
  });

  if (!Array.isArray(obj.notes)) {
    throw new ValidationError("submission.notes must be an array");
  }
  if (obj.notes.length > MAX_NOTES) {
    throw new ValidationError(`submission.notes exceeds ${MAX_NOTES} items`);
  }
  const notes: string[] = [];
  obj.notes.forEach((rawNote, idx) => {
    if (typeof rawNote !== "string") {
      throw new ValidationError(`submission.notes[${idx}] must be a string`);
    }
    if (rawNote.length > MAX_USER_TEXT_CHARS) {
      throw new ValidationError(
        `submission.notes[${idx}] exceeds ${MAX_USER_TEXT_CHARS} characters`,
      );
    }
    const trimmed = rawNote.trim();
    if (trimmed.length > 0) notes.push(trimmed);
  });

  let visualMarkups: VisualMarkup[] | undefined;
  if (obj.visualMarkups !== undefined) {
    if (!Array.isArray(obj.visualMarkups)) {
      throw new ValidationError("submission.visualMarkups must be an array");
    }
    if (obj.visualMarkups.length > MAX_VISUAL_MARKUPS) {
      throw new ValidationError(`submission.visualMarkups exceeds ${MAX_VISUAL_MARKUPS} items`);
    }
    if (obj.visualMarkups.length > 0) {
      visualMarkups = obj.visualMarkups.map((rawMarkup, idx) =>
        validateVisualMarkup(rawMarkup, `submission.visualMarkups[${idx}]`, options),
      );
    }
  }

  let decisionTree: DecisionTreeFeedback | undefined;
  if (obj.decisionTree !== undefined) {
    decisionTree = validateDecisionTreeFeedback(obj.decisionTree, "submission.decisionTree");
  }

  return {
    questions,
    annotations,
    notes,
    ...(visualMarkups ? { visualMarkups } : {}),
    ...(decisionTree ? { decisionTree } : {}),
  };
}

export function emptyFeedbackFor(spec: BriefingSpec): BriefingFeedback {
  const expected = collectExpectedQuestions(spec);
  return {
    questions: expected.map((exp) => ({
      question: exp.question,
      ...(exp.section !== undefined ? { section: exp.section } : {}),
      selected: [],
      answer: "",
      status: "unresolved",
    })),
    annotations: [],
    notes: [],
  };
}

export function summarizeFeedback(feedback: BriefingFeedback): string {
  const answered = feedback.questions.filter((q) => q.status === "answered").length;
  const unresolved = feedback.questions.length - answered;
  const markupCount = feedback.visualMarkups?.length ?? 0;
  const treeSteps =
    feedback.decisionTree?.activePath.filter(
      (s) => s.selected.length > 0 || s.answer.trim().length > 0,
    ).length ?? 0;
  const parts = [
    `${answered} answered`,
    `${unresolved} unresolved`,
    `${feedback.annotations.length} inline comments`,
  ];
  if (markupCount > 0) {
    parts.push(`${markupCount} visual ${markupCount === 1 ? "markup" : "markups"}`);
  }
  if (treeSteps > 0) {
    parts.push(`${treeSteps} tree ${treeSteps === 1 ? "decision" : "decisions"}`);
  }
  parts.push(`${feedback.notes.length} notes`);
  return parts.join(", ");
}

export function buildPiGuidelines(proactive: boolean): string[] {
  const triggerRule = proactive
    ? "Use brief_user whenever the user asks for a briefing, and proactively for detailed multi-part answers that would take more than a couple of paragraphs. Keep short, simple answers in chat."
    : "Use brief_user ONLY when the user explicitly asks for a briefing (or runs /brief). Never open a briefing proactively on your own.";

  return [
    triggerRule,
    "Finish your research and reasoning first, then call brief_user once with 3-8 semantic chunks (at most 10) in dependency order: one main idea per chunk, 3-5 keyPoints each (at most 8), focused details, stable context in tray, and questions placed on the chunk they depend on (top-level questions only for whole-briefing decisions).",
    "Give choices 2-4 distinct options with the recommended option first and marked (`recommended: true`), or omit options for open questions. To refer back to an earlier chunk, link `[text](#section-N)` (1-based).",
    "Markdown fields support GFM tables, fenced code blocks, ```mermaid diagrams, ```vega-lite charts, and `![alt](path)` images/videos (https URL or local PNG/JPEG/GIF/WebP/MP4/MOV/WebM path). Use rich blocks only when they clarify.",
    "brief_user returns immediately with the briefing URL so Pi stays interactive — do NOT repeat the briefing content in chat and do NOT act on unanswered questions yet. Share the link in one short sentence and wait; submitted feedback arrives automatically in a follow-up message.",
    "When briefing feedback arrives, respond ONLY to the feedback: act on question answers, treat any `unresolved` question as still open (never as approval), address every context-rooted inline comment using its location, element context, and quote, act on any image/Mermaid visual markups (numbered annotations and annotated PNG snapshots), and act on free-standing notes.",
  ];
}

export function buildMcpInstructions(proactive: boolean): string {
  const triggerRule = proactive
    ? "Use brief_user when the user asks for a briefing or for detailed multi-part answers where paced reading and structured feedback beat a long chat reply."
    : "Use brief_user when the user explicitly asks for a briefing.";

  return [
    triggerRule,
    "Finish research first, then call brief_user to open the browser briefing and get `{ briefingId, url }`.",
    "Show the user the link, then call await_briefing(briefingId) to wait for submission (do not busy-poll). If await_briefing returns `{ status: 'pending' }`, either call await_briefing again or tell the user they can say 'done' and use get_briefing_result(briefingId).",
    "When completed feedback returns, respond ONLY to the feedback: act on answers, treat `unresolved` questions as open (never approval), address inline comments, and act on notes.",
  ].join("\n");
}
