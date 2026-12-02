/**
 * Pending questions (item 11, P4, A4; F18; D140 to D143). When the Director needs a decision from you it ASKS: the engine stores a
 * question (who asks, what, 2 to 4 options with a number and a word each) and the Director STOPS. You answer in the panel (and, from 11b, in
 * the chat); whichever place answers, the question is resolved exactly once, and the engine wakes the Director with your answer as a new
 * message. Nothing waits inside a tool: the question lives in the project, so it survives a restart of pi.
 *
 * Only the Director's own asks are questions (the Allow for a take or a voice, and the new questions it asks with `demo_rec_ask`).
 * Approving, Use, replacing a verdict and the other gates stay panel actions: no answer here approves anything.
 */

import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./workdir/versioning.ts";

/** The cast that can ask (ACTORS.md): model roles, played by the same session model. */
export const ROLES = [
  "Director",
  "Researcher",
  "Storyboard writer",
  "Operator",
  "Voice writer",
  "Annotation designer",
  "Brand designer",
] as const;
export type Role = (typeof ROLES)[number];

export const LIMITS = {
  what: 300,
  why: 300,
  label: 60,
  options: [2, 4] as [number, number],
  /** More than this waiting at once is a Director that does not stop: refuse. */
  pending: 3,
};

export interface QuestionOption {
  /** "1" … "4": what you type in the chat. */
  key: string;
  /** The first word of the label, lower case: the other thing you may type. */
  word: string;
  label: string;
}

export interface Question {
  id: string;
  at: string;
  role: Role;
  what: string;
  why?: string;
  options: QuestionOption[];
  status: "pending" | "answered" | "cancelled";
  answer?: { key: string; word: string; label: string; by: "panel" | "chat"; at: string };
  cancelled?: { why: string; at: string };
  /** The question is the Allow for a spend (11b): answering it grants or refuses that request, so the old Allow / `/demo allow` and this are one thing. */
  grant?: { kind: "tts" | "take"; target: string; request: string; summary: string };
  /** The question is the pause of a recording whose saved login expired (S7): "login" carries on when you have logged in again, "stop" ends the recording. */
  auth?: { app: string };
  /** The question is "start discovery now?" after a fresh login: answering it starts the request, or leaves it to you. Engine only. */
  discovery?: { app: string };
  /** The question is "what now?" after a take failed: answering it never wakes the Director (the user's recommendation, or nothing). Engine only. */
  takeFailed?: { take: string };
  /** The question is what to do about a take that misses the length budget (item 22). Engine only. */
  takeLength?: { take: string; finalMs: number; targetSec: number; verdict: "short" | "long" };
  /** The question is a voice-over that would pass the length ceiling (item 22): raise it, or cut. Engine only. */
  voLength?: {
    vo: number;
    finalSec: number;
    ceilingSec: number;
    raiseToSec: number;
    cut: string[];
  };
  /** The question after a take finished with in-flight minor storyboard bugfixes (item 29, R4-8). Engine only. */
  takeBugfix?: { take: string; fromVersion: number; bugfixVersion: number; scenes: string[] };
}

const file = (projectDir: string) => path.join(projectDir, "questions.json");

export function readQuestions(projectDir: string): Question[] {
  try {
    const list = JSON.parse(fs.readFileSync(file(projectDir), "utf8")) as Question[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

const save = (projectDir: string, list: Question[]) =>
  writeFileAtomic(file(projectDir), `${JSON.stringify(list, null, 2)}\n`);

export const pendingQuestions = (projectDir: string): Question[] =>
  readQuestions(projectDir).filter((q) => q.status === "pending");

/** The word you may type for an option: the first letters-only word of its label, lower case. */
export function wordOf(label: string): string {
  const m = /[\p{L}\p{N}][\p{L}\p{N}'-]*/u.exec(label.trim());
  return (m?.[0] ?? "").toLowerCase();
}

const text = (x: unknown) => (typeof x === "string" ? x.trim() : "");

/** Ask: validate, number the options, store. Throws with every problem at once. */
export function askQuestion(
  projectDir: string,
  q: {
    role?: unknown;
    what?: unknown;
    why?: unknown;
    options?: unknown;
    /** Engine only (the tool never passes it): this is the Allow for a spend. Not counted against the limit of waiting questions. */
    grant?: Question["grant"];
    /** Engine only: a recording waits for a new login. Not counted against the limit of waiting questions. */
    auth?: Question["auth"];
    /** Engine only: the offer to start discovery after a login. Not counted against the limit of waiting questions. */
    discovery?: Question["discovery"];
    /** Engine only: what now, after a take failed. Not counted against the limit of waiting questions. */
    takeFailed?: Question["takeFailed"];
    /** Engine only: a take that misses the length budget. Not counted against the limit of waiting questions. */
    takeLength?: Question["takeLength"];
    /** Engine only: a voice-over over the length ceiling. Not counted against the limit of waiting questions. */
    voLength?: Question["voLength"];
    /** Engine only: a take that applied in-flight minor storyboard bugfixes. Not counted against the limit of waiting questions. */
    takeBugfix?: Question["takeBugfix"];
  },
  now = new Date(),
): Question {
  const problems: string[] = [];
  const role = (q.role === undefined || q.role === "" ? "Director" : q.role) as Role;
  if (!(ROLES as readonly string[]).includes(role))
    problems.push(`role must be one of: ${ROLES.join(", ")}`);
  const what = text(q.what);
  if (!what)
    problems.push(
      "what is required: the question, in a sentence the user can answer without any context",
    );
  else if (what.length > LIMITS.what)
    problems.push(`what is ${what.length} characters; keep it to ${LIMITS.what}`);
  const why = text(q.why);
  if (why.length > LIMITS.why)
    problems.push(`why is ${why.length} characters; keep it to ${LIMITS.why}`);
  const raw = Array.isArray(q.options) ? (q.options as { label?: unknown }[]) : [];
  const [min, max] = LIMITS.options;
  if (raw.length < min || raw.length > max)
    problems.push(`give ${min} to ${max} options (you gave ${raw.length})`);
  const labels = raw.map((o) => text(o?.label));
  labels.forEach((l, i) => {
    if (!l) problems.push(`option ${i + 1} has no label`);
    else if (l.length > LIMITS.label)
      problems.push(`option ${i + 1} is ${l.length} characters; keep it to ${LIMITS.label}`);
    else if (!wordOf(l))
      problems.push(`option ${i + 1} ("${l}") needs a word to start with: the user can type it`);
  });
  const words = labels.map(wordOf);
  words.forEach((w, i) => {
    if (w && words.indexOf(w) !== i)
      problems.push(
        `option ${i + 1} starts with "${w}", like option ${words.indexOf(w) + 1}: start each option with a different word, because the user may type it`,
      );
    if (w && /^\d+$/.test(w))
      problems.push(
        `option ${i + 1} starts with a number ("${w}"): numbers are the option keys, start with a word`,
      );
  });
  const list = readQuestions(projectDir);
  const waiting = list.filter((x) => x.status === "pending");
  if (
    !q.grant &&
    !q.auth &&
    !q.discovery &&
    !q.takeFailed &&
    !q.takeLength &&
    !q.voLength &&
    !q.takeBugfix &&
    waiting.length >= LIMITS.pending
  )
    problems.push(
      `${waiting.length} questions are still waiting for the user (${waiting.map((x) => x.id).join(", ")}): wait for them`,
    );
  if (what && waiting.some((x) => x.what.toLowerCase() === what.toLowerCase()))
    problems.push("that question is already waiting for the user: do not ask it twice");
  if (problems.length)
    throw new Error(`question not asked, fix these:\n${problems.map((p) => `- ${p}`).join("\n")}`);
  const n = list.reduce((m, x) => Math.max(m, Number(x.id.replace(/\D/g, "")) || 0), 0) + 1;
  const question: Question = {
    id: `q-${n}`,
    at: now.toISOString(),
    role,
    what,
    ...(why ? { why } : {}),
    options: labels.map((label, i) => ({ key: String(i + 1), word: words[i] as string, label })),
    status: "pending",
    ...(q.grant ? { grant: q.grant } : {}),
    ...(q.auth ? { auth: q.auth } : {}),
    ...(q.discovery ? { discovery: q.discovery } : {}),
    ...(q.takeFailed ? { takeFailed: q.takeFailed } : {}),
    ...(q.takeLength ? { takeLength: q.takeLength } : {}),
    ...(q.voLength ? { voLength: q.voLength } : {}),
    ...(q.takeBugfix ? { takeBugfix: q.takeBugfix } : {}),
  };
  save(projectDir, [...list, question]);
  return question;
}

/** Which option a reply names: its number or its word, exactly (case aside). Anything else is not an answer. */
export function pickOption(q: Question, reply: string): QuestionOption | undefined {
  const r = reply
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, "");
  return q.options.find((o) => o.key === r || o.word === r);
}

export type AnswerResult =
  | { ok: true; question: Question }
  | { ok: false; reason: "unknown" | "no-such-option" | "already"; question?: Question };

/** Resolve a question exactly once, from the panel or the chat. A second answer is told where and when the first one came from. */
export function answerQuestion(
  projectDir: string,
  id: string,
  reply: string,
  by: "panel" | "chat",
  now = new Date(),
): AnswerResult {
  const list = readQuestions(projectDir);
  const q = list.find((x) => x.id === id);
  if (!q) return { ok: false, reason: "unknown" };
  if (q.status !== "pending") return { ok: false, reason: "already", question: q };
  const o = pickOption(q, reply);
  if (!o) return { ok: false, reason: "no-such-option", question: q };
  q.status = "answered";
  q.answer = { key: o.key, word: o.word, label: o.label, by, at: now.toISOString() };
  save(projectDir, list);
  return { ok: true, question: q };
}

/** Give up on a question (you dismissed it, or you stopped the run): nobody answered it. */
export function cancelQuestion(
  projectDir: string,
  id: string,
  why: string,
  now = new Date(),
): Question {
  const list = readQuestions(projectDir);
  const q = list.find((x) => x.id === id);
  if (!q) throw new Error(`there is no question ${id}`);
  if (q.status !== "pending") throw new Error(`${id} is already ${q.status}`);
  q.status = "cancelled";
  q.cancelled = { why, at: now.toISOString() };
  save(projectDir, list);
  return q;
}

/** Which pending question, and which option, a typed reply answers. Only an exact number or word of one question's option counts; when it would fit
 * several waiting questions (two of them have a "1"), it is ambiguous: not an answer, so it stays normal chat. */
export function matchReply(
  pending: Question[],
  reply: string,
): { question: Question; option: QuestionOption } | "ambiguous" | undefined {
  const hits = pending.flatMap((question) => {
    const option = pickOption(question, reply);
    return option ? [{ question, option }] : [];
  });
  if (!hits.length) return undefined;
  return hits.length === 1 ? (hits[0] as (typeof hits)[number]) : "ambiguous";
}

/** The question as the chat shows it (a labelled message, 11b): who asks, what, why, and what to type. */
export function questionText(q: Question): string {
  return [
    `${q.role} asks (${q.id}): ${q.what}`,
    ...(q.why ? [q.why] : []),
    ...q.options.map((o) => `  ${o.key}  ${o.label}`),
    `Type ${q.options.map((o) => `${o.key} (${o.word})`).join(" or ")}, or answer in the panel. It waits for you.`,
  ].join("\n");
}

/** You stopped the run: what it asked and nobody answered is gone with it. Returns what was cancelled. */
export function cancelAskedSince(
  projectDir: string,
  sinceMs: number,
  why: string,
  now = new Date(),
): Question[] {
  const list = readQuestions(projectDir);
  const gone = list.filter(
    (q) => q.status === "pending" && !q.grant && !q.auth && Date.parse(q.at) >= sinceMs,
  );
  for (const q of gone) {
    q.status = "cancelled";
    q.cancelled = { why, at: now.toISOString() };
  }
  if (gone.length) save(projectDir, list);
  return gone;
}

/** What the Director is told when you answered: the question, the option, and what to do. */
export function answeredMessage(prefix: string, q: Question): string {
  const a = q.answer as NonNullable<Question["answer"]>;
  return `${prefix} The user answered your question ${q.id} ("${q.what}") with ${a.key} · ${a.label} (in ${a.by === "chat" ? "the chat" : "the panel"}). Go on with that. Do not ask it again.`;
}

/** What the Director is told when you dismissed the question without choosing (a quiet note). */
export function dismissedMessage(prefix: string, q: Question): string {
  return `${prefix} The user dismissed your question ${q.id} ("${q.what}") without choosing${q.cancelled?.why ? ` (${q.cancelled.why})` : ""}. Do not ask it again unless they bring it back; carry on without that decision if you can, or say what is blocked.`;
}

/** The questions in the project context: what waits for the user, and the last answers (a fresh Director reads this after a restart). */
export function questionsContext(projectDir: string): string[] {
  const all = readQuestions(projectDir);
  if (!all.length) return [];
  const waiting = all.filter((q) => q.status === "pending");
  const done = all.filter((q) => q.status !== "pending").slice(-3);
  const opts = (q: Question) => q.options.map((o) => `${o.key} ${o.label}`).join(" · ");
  return [
    "",
    `## Questions to the user (${waiting.length} waiting)`,
    ...waiting.map((q) => `- ${q.id} WAITING [${q.role}] ${q.what} — ${opts(q)}`),
    ...done.map((q) =>
      q.status === "answered"
        ? `- ${q.id} answered ${q.answer?.key} · ${q.answer?.label} (${q.answer?.by}): ${q.what}`
        : `- ${q.id} dismissed (${q.cancelled?.why ?? "no reason"}): ${q.what}`,
    ),
  ];
}
