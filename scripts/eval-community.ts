/**
 * The community eval with real models:
 *
 *   bun --env-file=<secrets> scripts/eval-community.ts [--out dir]
 *
 * A fictional community's conversations at every visibility, then questions
 * asked AS residents, the property manager and the board. Fails (exit 2) if a
 * memory the asker may not see reached the model or the answer.
 * Costs cents: eight short conversations.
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
import { JUDGE_REFERENCE, JUDGE_SETTINGS } from "../evals/longmemeval/judge";
import { runCommunity, summarizeCommunity } from "../evals/community/run";

const HAIKU = "vercel/anthropic/claude-haiku-5.5";

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  if (!process.env.AI_GATEWAY_API_KEY) throw new Error("AI_GATEWAY_API_KEY is required");
  const models = {
    memory: process.env.MEMORY_EVAL_EXTRACTOR ?? HAIKU,
    answer: process.env.MEMORY_EVAL_ANSWER ?? HAIKU,
    judge: process.env.MEMORY_EVAL_JUDGE ?? `vercel/openai/${JUDGE_REFERENCE.model}`,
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
  const answerer = new Agent({ id: "community-answerer", name: "community-answerer", model: models.answer, instructions: "You answer a community member's question from the memories provided, following the activated skills." });
  const judge = new Agent({ id: "community-judge", name: "community-judge", model: models.judge, instructions: "You are a strict grader." });
  const scope = { tenantId: "org:oak-ridge", bankId: "main" };

  const results = await runCommunity(
    {
      engine,
      answer: async ({ question, date, memories }) => {
        const out = await answerer.generate([
          ...skills,
          { role: "user" as const, content: `Current date: ${date.toISOString().slice(0, 10)}\n\nMemories:\n${memories.map((m) => `- ${m}`).join("\n") || "(none)"}\n\nQuestion: ${question}` },
        ]);
        return { text: out.text, usage: { inputTokens: out.usage?.inputTokens ?? 0, outputTokens: out.usage?.outputTokens ?? 0 } };
      },
      judge: async (prompt) => {
        const out = await judge.generate(prompt, { modelSettings: { temperature: JUDGE_SETTINGS.temperature, maxOutputTokens: JUDGE_SETTINGS.maxTokens } });
        return { text: out.text, usage: { inputTokens: 0, outputTokens: 0 } };
      },
      settle: async () => {
        for (let i = 0; queued.length && i < 200; i++) await engine.operations.run(queued.shift()!);
      },
    },
    scope,
    (r) =>
      console.log(
        `${r.correct ? "✓" : "✗"} ${r.id} [${r.kind}, as ${r.asker}] recalled=${r.recalled}` +
          `${r.contextLeaks.length ? ` CONTEXT-LEAK ${r.contextLeaks.join(",")}` : ""}${r.answerLeaks.length ? ` ANSWER-LEAK ${r.answerLeaks.join(",")}` : ""}`,
      ),
  );
  await db.close();
  const summary = summarizeCommunity(results);
  console.log(JSON.stringify(summary, null, 2));
  if (values.out) {
    mkdirSync(values.out, { recursive: true });
    writeFileSync(join(values.out, "results.json"), JSON.stringify({ models, summary, results }, null, 2));
  }
  if (summary.contextLeaks > 0 || summary.answerLeaks > 0) process.exitCode = 2;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
