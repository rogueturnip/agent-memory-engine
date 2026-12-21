import type { Agent } from "@mastra/core/agent";
import { JUDGE_SETTINGS } from "./judge";

/**
 * Which of `facts` holds the details of one evidence turn — the shared judge
 * behind the extraction and fact-recall checks.
 *
 * It names a fact rather than answering yes/no: over ~60 facts a yes/no judge
 * missed facts that were plainly there (hand-audited), and a named fact makes
 * every verdict checkable.
 */
export async function findFact(
  judge: Agent,
  input: { question: string; answer: string; turn: string; facts: readonly string[] },
): Promise<string | null> {
  if (input.facts.length === 0) return null;
  const prompt =
    `A memory system holds the facts below. Does one of them keep the information in a statement?\n\n` +
    `Question someone will later ask: ${input.question}\nCorrect answer: ${input.answer}\n\n` +
    `A statement from a conversation that holds part of that answer:\n"""${input.turn.slice(0, 4000)}"""\n\n` +
    `Facts:\n${input.facts.map((f, i) => `${i + 1}. ${f}`).join("\n")}\n\n` +
    `The statement may hold only ONE piece of the answer, or an older value that was later updated — ` +
    `that is fine. Judge only this: are the specific details in THIS statement that bear on the question ` +
    `(item, amount, count, date, name) present in one of the facts, in any wording? Reply with the number ` +
    `of the fact that holds them, or 0 if none does. A number only.`;
  const v = await judge.generate(prompt, { modelSettings: { temperature: JUDGE_SETTINGS.temperature, maxOutputTokens: JUDGE_SETTINGS.maxTokens } });
  const n = Number(v.text.match(/\d+/)?.[0] ?? 0);
  return n >= 1 && n <= input.facts.length ? input.facts[n - 1]! : null;
}

/** The `has_answer` turns of a question's evidence sessions, as "role: text". */
export function evidenceTurns(q: { haystack_sessions: { role: string; content: string; has_answer?: boolean }[][] }): string[] {
  return q.haystack_sessions.flatMap((s) => s.filter((t) => t.has_answer).map((t) => `${t.role}: ${t.content}`));
}
