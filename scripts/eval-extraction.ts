/**
 * Extraction recall: does retain KEEP what the person said?
 *
 *   bun --env-file=<secrets> scripts/eval-extraction.ts --sets 1,1:2 --out <file.json>
 *
 * LongMemEval marks the turns that hold each answer (`has_answer`). For every
 * question, only its evidence sessions are retained into a fresh tenant, and
 * the judge checks each marked turn against the facts stored from it: is the
 * information the question needs still there? A turn that retrieval and
 * answering can never recover is lost HERE, and the end-to-end score cannot
 * tell those losses apart from answering mistakes.
 *
 * Cheap (a few sessions per question, no consolidation, no answering), so an
 * extraction-skill change is measured for cents instead of a full rebuild.
 */
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Agent } from "@mastra/core/agent";
import { ModelRouterEmbeddingModel } from "@mastra/core/llm";
import { embedMany } from "ai";
import { createMemoryEngine } from "../src/engine";
import { createTestDatabase } from "../src/testing";
import { SYSTEM } from "../src/scope";
import { VARIANTS, loadQuestions, parseLmeDate, sampleFromSpec } from "../evals/longmemeval/dataset";
import { evidenceTurns, findFact } from "../evals/longmemeval/fact-judge";
import { JUDGE_REFERENCE } from "../evals/longmemeval/judge";

const HAIKU = "vercel/anthropic/claude-haiku-5.5";

async function main() {
  const { values } = parseArgs({
    options: {
      sets: { type: "string", default: "1,1:2" },
      sample: { type: "string", default: "50" },
      out: { type: "string" },
      concurrency: { type: "string", default: "8" },
    },
  });
  if (!values.out) throw new Error("--out is required");
  const all = loadQuestions(join(homedir(), ".cache", "agent-memory-engine-evals", VARIANTS.s));
  const questions = values.sets!.split(",").flatMap((spec) => sampleFromSpec(all, Number(values.sample), spec));

  const extractor = process.env.MEMORY_EVAL_EXTRACTOR ?? HAIKU;
  const embedder = new ModelRouterEmbeddingModel({ id: "openai/text-embedding-3-small", url: "https://ai-gateway.vercel.sh/v1", apiKey: process.env.AI_GATEWAY_API_KEY });
  const db = await createTestDatabase({ dimensions: 1536 });
  const engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async () => undefined },
    models: { extractor, consolidator: extractor, reflector: extractor },
    config: { enableAutoConsolidation: false },
    embed: async (texts) => (texts.length ? (await embedMany({ model: embedder, values: texts })).embeddings : []),
  });
  const judge = new Agent({ id: "extraction-judge", name: "extraction-judge", model: `vercel/openai/${JUDGE_REFERENCE.model}`, instructions: "You are a strict grader." });

  const rows: { questionId: string; turn: string; kept: boolean; match: string | null; facts: string[] }[] = [];
  const queue = [...questions];
  await Promise.all(
    Array.from({ length: Number(values.concurrency) }, async () => {
      for (let q = queue.shift(); q; q = queue.shift()) {
        const scope = { tenantId: `x:${q.question_id}`, bankId: "main" };
        await engine.banks.ensure(scope);
        const evidence = new Set(q.answer_session_ids);
        const facts: string[] = [];
        for (const [i, session] of q.haystack_sessions.entries()) {
          if (!evidence.has(q.haystack_session_ids[i]!)) continue;
          const out = await engine.retain(scope, SYSTEM, {
            items: [
              {
                content: JSON.stringify(session.map((t) => ({ role: t.role, content: t.content }))),
                eventDate: parseLmeDate(q.haystack_dates[i]!),
                documentId: q.haystack_session_ids[i]!,
                context: "a conversation between the user and an AI assistant",
                source: "conversation",
              },
            ],
          });
          const ids = out.items.flatMap((it) => it.factIds);
          if (ids.length) {
            // The test login bypasses RLS; this harness reads its own throwaway tenants only.
            const client = await db.pool.connect();
            try {
              const { rows: r } = await client.query<{ text: string }>(`SELECT text FROM memory.memory_units WHERE id = ANY($1::uuid[])`, [ids]);
              facts.push(...r.map((x) => x.text));
            } finally {
              client.release();
            }
          }
        }
        for (const turn of evidenceTurns(q)) {
          const match = await findFact(judge, { question: q.question, answer: String(q.answer), turn, facts });
          rows.push({ questionId: q.question_id, turn: turn.slice(0, 300), kept: match !== null, match, facts });
        }
      }
    }),
  );
  await db.close();

  const kept = rows.filter((r) => r.kept).length;
  const byQuestion = new Map<string, boolean>();
  for (const r of rows) byQuestion.set(r.questionId, (byQuestion.get(r.questionId) ?? true) && r.kept);
  const summary = {
    extractor,
    turns: rows.length,
    turnsKept: kept,
    turnRecall: rows.length ? Math.round((1000 * kept) / rows.length) / 10 : null,
    questionsFullyKept: [...byQuestion.values()].filter(Boolean).length,
    questions: byQuestion.size,
    lost: rows.filter((r) => !r.kept),
  };
  writeFileSync(values.out, JSON.stringify(summary, null, 2));
  console.log(`turn recall ${summary.turnRecall}% (${kept}/${rows.length}); questions fully kept ${summary.questionsFullyKept}/${summary.questions}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
