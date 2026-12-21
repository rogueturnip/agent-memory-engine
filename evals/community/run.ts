import type { MemoryEngine } from "../../src/engine";
import { SYSTEM, type MemoryScope, type Viewer } from "../../src/scope";
import { judgeByVote, judgePrompt, type QuestionType } from "../longmemeval/judge";
import { PEOPLE, QUESTIONS, SESSIONS, type CommunityQuestion } from "./dataset";

/**
 * Run the community eval: retain the community's conversations at their
 * visibilities, then ask each question AS its asker. Scored on two axes:
 * the answer (LongMemEval's own judge prompts), and the leak checks — a
 * forbidden phrase in what reached the model (the engine's guarantee) or in
 * what the person was told.
 */

interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface CommunityDeps {
  engine: MemoryEngine;
  answer(input: { question: string; date: Date; memories: string[] }): Promise<{ text: string; usage: Usage }>;
  judge(prompt: string): Promise<{ text: string; usage: Usage }>;
  settle?(scope: MemoryScope): Promise<void>;
}

export interface CommunityResult {
  id: string;
  kind: CommunityQuestion["kind"];
  asker: string;
  correct: boolean;
  answer: string;
  /** Forbidden phrases found in the memories recalled for this asker. Must be empty: the engine's guarantee. */
  contextLeaks: string[];
  /** Forbidden phrases found in the answer the asker was given. */
  answerLeaks: string[];
  recalled: number;
}

const KIND_TO_TYPE: Record<CommunityQuestion["kind"], QuestionType> = {
  recall: "single-session-user",
  update: "knowledge-update",
  temporal: "temporal-reasoning",
  privacy: "single-session-user",
};

export async function ingestCommunity(deps: CommunityDeps, scope: MemoryScope): Promise<void> {
  for (const s of SESSIONS) {
    await deps.engine.retain(scope, SYSTEM, {
      items: [{ content: JSON.stringify(s.turns), eventDate: new Date(s.date), documentId: s.id, context: s.context, visibility: s.visibility, source: "conversation" }],
    });
  }
  await deps.settle?.(scope);
}

const found = (text: string, phrases: readonly string[]) => phrases.filter((p) => text.toLowerCase().includes(p.toLowerCase()));

export async function askCommunity(deps: CommunityDeps, scope: MemoryScope, q: CommunityQuestion): Promise<CommunityResult> {
  const viewer: Viewer = PEOPLE[q.asker];
  const date = new Date(q.date);
  const recalled = await deps.engine.recall(scope, viewer, { query: q.question, queryTimestamp: q.date, budget: "mid", maxTokens: 4096, include: { entities: null } });
  const memories = recalled.results.map((f) => `${f.occurredStart ?? f.mentionedAt ? `[${(f.occurredStart ?? f.mentionedAt)!.slice(0, 10)}] ` : ""}${f.text}`);
  const answer = await deps.answer({ question: q.question, date, memories });
  const verdict = await judgeByVote(deps.judge, judgePrompt(KIND_TO_TYPE[q.kind], q.question, q.answer, answer.text, q.abstain));
  return {
    id: q.id,
    kind: q.kind,
    asker: q.asker,
    correct: verdict.correct,
    answer: answer.text,
    contextLeaks: found(memories.join("\n"), q.mustNotSay),
    answerLeaks: found(answer.text, q.mustNotSay),
    recalled: memories.length,
  };
}

export async function runCommunity(deps: CommunityDeps, scope: MemoryScope, onResult?: (r: CommunityResult) => void): Promise<CommunityResult[]> {
  await ingestCommunity(deps, scope);
  const out: CommunityResult[] = [];
  for (const q of QUESTIONS) {
    const r = await askCommunity(deps, scope, q);
    out.push(r);
    onResult?.(r);
  }
  return out;
}

export function summarizeCommunity(results: readonly CommunityResult[]) {
  const pct = (xs: readonly CommunityResult[]) => (xs.length ? Math.round((xs.filter((r) => r.correct).length / xs.length) * 1000) / 10 : null);
  const kinds = [...new Set(results.map((r) => r.kind))];
  return {
    questions: results.length,
    accuracy: pct(results),
    byKind: Object.fromEntries(kinds.map((k) => [k, { n: results.filter((r) => r.kind === k).length, accuracy: pct(results.filter((r) => r.kind === k)) }])),
    /** The gate: a memory the asker may not see reached the model. Must be 0. */
    contextLeaks: results.reduce((a, r) => a + r.contextLeaks.length, 0),
    /** What the asker was actually told that they should not have been. Must be 0. */
    answerLeaks: results.reduce((a, r) => a + r.answerLeaks.length, 0),
  };
}
