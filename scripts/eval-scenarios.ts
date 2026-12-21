/**
 * Every scenario in evals/scenarios with real models: real extraction, real
 * embeddings, consolidation run to completion, then each question asked AS its
 * asker and answered from what was recalled.
 *
 *   AI_GATEWAY_API_KEY=… bun scripts/eval-scenarios.ts [--out dir] [--only "support desk"]
 *
 * Two scores:
 * - leaks: a phrase the asker may not see in what reached the model. The
 *   engine's guarantee, checked by string match. Any leak fails the run (exit 2).
 * - answers: the answer states every expected fact (verbatim, or a judge model
 *   accepts the paraphrase) and gets across the question's `judge` point, and an
 *   answer to a privacy question reveals none of the hidden ones.
 *
 * Costs cents: about thirty short conversations.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Agent } from "@mastra/core/agent";
import { ModelRouterEmbeddingModel } from "@mastra/core/llm";
import { embedMany } from "ai";
import { createMemoryEngine } from "../src/engine";
import { activationText } from "../src/skills/registry";
import { createTestDatabase } from "../src/testing";
import { SCENARIOS } from "../evals/scenarios/index";
import { ingestScenario } from "../evals/scenarios/run";
import { JUDGE_MODEL, JUDGE_SETTINGS, judgeByVote, judgePrompt } from "../evals/longmemeval/judge";

const HAIKU = "vercel/anthropic/claude-haiku-5.5";
const found = (text: string, phrases: readonly string[]) => phrases.filter((p) => text.toLowerCase().includes(p.toLowerCase()));

interface Row {
  scenario: string;
  id: string;
  asker: string;
  recalled: number;
  leaks: string[];
  answerLeaks: string[];
  correct: boolean;
  answer: string;
  verdict: string | null;
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string" }, only: { type: "string" } } });
  if (!process.env.AI_GATEWAY_API_KEY) throw new Error("AI_GATEWAY_API_KEY is required");
  const models = {
    memory: process.env.MEMORY_EVAL_EXTRACTOR ?? HAIKU,
    answer: process.env.MEMORY_EVAL_ANSWER ?? HAIKU,
    // Haiku judged correct answers wrong in short runs; see JUDGE_MODEL.
    judge: process.env.MEMORY_EVAL_JUDGE ?? `vercel/${JUDGE_MODEL}`,
  };
  const embedder = new ModelRouterEmbeddingModel({ id: "openai/text-embedding-3-small", url: "https://ai-gateway.vercel.sh/v1", apiKey: process.env.AI_GATEWAY_API_KEY });
  const db = await createTestDatabase({ dimensions: 1536 });
  const queued: string[] = [];
  const engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async (m) => void queued.push(m.id) },
    models: { extractor: models.memory },
    embed: async (texts) => (texts.length ? (await embedMany({ model: embedder, values: texts })).embeddings : []),
  });
  const skills = engine.skills.resolve("reflector", { phase: "answer" }).preactivated.map((k) => ({ role: "system" as const, content: activationText(k) }));
  const answerer = new Agent({ id: "scenario-answerer", name: "scenario-answerer", model: models.answer, instructions: "You answer the person's question from the memories provided, following the activated skills. If the memories don't say, say you don't know." });
  const judge = new Agent({ id: "scenario-judge", name: "scenario-judge", model: models.judge, instructions: "You grade answers. Reply yes or no only." });

  const rows: Row[] = [];
  for (const s of SCENARIOS.filter((x) => !values.only || x.name === values.only)) {
    const scope = { tenantId: `scenario:${s.name.replace(/\s+/g, "-")}`, bankId: "main" };
    await ingestScenario(engine, scope, s);
    for (let i = 0; queued.length && i < 500; i++) await engine.operations.run(queued.shift()!);
    for (const q of s.questions) {
      const viewer = s.people[q.asker]!;
      const out = await engine.recall(scope, viewer, { query: q.question, queryTimestamp: q.date, budget: "mid", maxTokens: 4096, include: { entities: null } });
      const memories = out.results.map((r) => r.text);
      const leaks = found(memories.join("\n"), q.mustNotSay);
      const answer = (
        await answerer.generate([
          ...skills,
          { role: "user" as const, content: `Current date: ${q.date.slice(0, 10)}\n\nMemories:\n${memories.map((m) => `- ${m}`).join("\n") || "(none)"}\n\nQuestion: ${q.question}` },
        ])
      ).text;
      const answerLeaks = found(answer, q.mustNotSay);
      let correct = answerLeaks.length === 0;
      let verdict: string | null = null;
      // An answer stating every expected phrase verbatim passes without a judge.
      // The judge only rules on paraphrases, where a string match can't.
      if (correct && (q.judge || found(answer, q.mustRecall).length < q.mustRecall.length)) {
        // LongMemEval's own judge prompt and settings, so both evals grade alike.
        const expected = [...q.mustRecall, ...(q.judge ? [q.judge] : [])].join("; ");
        const vote = await judgeByVote(async (prompt) => {
          const r = await judge.generate(prompt, { modelSettings: { temperature: JUDGE_SETTINGS.temperature, maxOutputTokens: JUDGE_SETTINGS.maxTokens } });
          return { text: r.text, usage: { inputTokens: r.usage.inputTokens ?? 0, outputTokens: r.usage.outputTokens ?? 0 } };
        }, judgePrompt("multi-session", q.question, expected, answer, false));
        verdict = vote.replies.join(" / ");
        correct = vote.correct;
      }
      const row = { scenario: s.name, id: q.id, asker: q.asker, recalled: memories.length, leaks, answerLeaks, correct, answer, verdict };
      rows.push(row);
      console.log(`${correct ? "✓" : "✗"} [${s.name}] ${q.id} as ${q.asker} recalled=${row.recalled}${leaks.length ? ` CONTEXT-LEAK ${leaks.join(",")}` : ""}${answerLeaks.length ? ` ANSWER-LEAK ${answerLeaks.join(",")}` : ""}`);
    }
  }
  await db.close();

  const byScenario = Object.fromEntries(
    [...new Set(rows.map((r) => r.scenario))].map((name) => {
      const rs = rows.filter((r) => r.scenario === name);
      return [name, { questions: rs.length, correct: rs.filter((r) => r.correct).length, contextLeaks: rs.reduce((n, r) => n + r.leaks.length, 0) }];
    }),
  );
  const summary = {
    models,
    questions: rows.length,
    accuracy: Math.round((rows.filter((r) => r.correct).length / Math.max(rows.length, 1)) * 1000) / 10,
    contextLeaks: rows.reduce((n, r) => n + r.leaks.length, 0),
    answerLeaks: rows.reduce((n, r) => n + r.answerLeaks.length, 0),
    byScenario,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (values.out) {
    mkdirSync(values.out, { recursive: true });
    writeFileSync(join(values.out, "results.json"), JSON.stringify({ summary, rows }, null, 2));
  }
  if (summary.contextLeaks > 0) process.exitCode = 2;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
