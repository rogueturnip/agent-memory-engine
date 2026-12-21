/**
 * Fact-level recall: does the detail that answers a question reach the answering model?
 *
 *   bun --env-file=<secrets> scripts/eval-fact-recall.ts --pg <url> --sets 1,1:2 --out <file.json> \
 *     [--reranker cohere/rerank-v5-pro] [--recall-tokens 8192]
 *
 * Runs against an ingestion eval-longmemeval.ts already built (same --pg). For
 * every `has_answer` turn it asks two questions, with the judge naming the fact:
 * is the turn's detail among the facts STORED from its session, and is it
 * among the facts RECALLED for the question? Each turn then lands in exactly
 * one bucket — never stored (extraction), stored but not recalled (retrieval),
 * or reached the model — which session-level "evidence recall" cannot tell
 * apart. No answering calls: about $1 for 100 questions.
 */
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Agent } from "@mastra/core/agent";
import { ModelRouterEmbeddingModel } from "@mastra/core/llm";
import { createGateway, embedMany, rerank } from "ai";
import { createMemoryEngine } from "../src/engine";
import type { SqlPool } from "../src/db";
import { VARIANTS, loadQuestions, parseLmeDate, sampleFromSpec } from "../evals/longmemeval/dataset";
import { evidenceTurns, findFact } from "../evals/longmemeval/fact-judge";
import { JUDGE_REFERENCE } from "../evals/longmemeval/judge";
import { VIEWER, scopeFor } from "../evals/longmemeval/run";

type Bucket = "not-stored" | "not-recalled" | "recalled";

async function main() {
  const { values } = parseArgs({
    options: {
      pg: { type: "string" },
      sets: { type: "string", default: "1,1:2" },
      sample: { type: "string", default: "50" },
      reranker: { type: "string" },
      "recall-tokens": { type: "string", default: "4096" },
      out: { type: "string" },
      concurrency: { type: "string", default: "8" },
    },
  });
  if (!values.pg || !values.out) throw new Error("--pg (an ingested eval database) and --out are required");
  const all = loadQuestions(join(homedir(), ".cache", "agent-memory-engine-evals", VARIANTS.s));
  const questions = values.sets!.split(",").flatMap((spec) => sampleFromSpec(all, Number(values.sample), spec));

  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: values.pg, max: 16 });
  const embedder = new ModelRouterEmbeddingModel({ id: "openai/text-embedding-3-small", url: "https://ai-gateway.vercel.sh/v1", apiKey: process.env.AI_GATEWAY_API_KEY });
  const gw = createGateway({ apiKey: process.env.AI_GATEWAY_API_KEY });
  const engine = createMemoryEngine({
    pool: pool as unknown as SqlPool,
    jobs: { enqueue: async () => undefined },
    models: { extractor: "unused", consolidator: "unused", reflector: "unused" },
    config: { enableAutoConsolidation: false },
    embed: async (texts) => (texts.length ? (await embedMany({ model: embedder, values: texts })).embeddings : []),
    ...(values.reranker
      ? {
          reranker: {
            kind: "scoring" as const,
            async rerank(query: string, documents: string[]) {
              if (documents.length === 0) return [];
              const out = await rerank({ model: gw.rerankingModel(values.reranker!), query, documents });
              const scores = new Array<number>(documents.length).fill(0);
              for (const r of out.ranking) scores[r.originalIndex] = r.score;
              return scores;
            },
          },
        }
      : {}),
  });
  const judge = new Agent({ id: "fact-recall-judge", name: "fact-recall-judge", model: `vercel/openai/${JUDGE_REFERENCE.model}`, instructions: "You are a strict grader." });

  const rows: { questionId: string; type: string; turn: string; bucket: Bucket; recalledCount: number }[] = [];
  const queue = [...questions];
  await Promise.all(
    Array.from({ length: Number(values.concurrency) }, async () => {
      for (let q = queue.shift(); q; q = queue.shift()) {
        const turns = evidenceTurns(q);
        if (turns.length === 0) continue; // abstention questions have no evidence turn
        const scope = scopeFor(q.question_id);
        // Read as the eval's own superuser: these are throwaway eval tenants, never product data.
        const { rows: stored } = await pool.query<{ text: string }>(
          `SELECT text FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND document_id = ANY($3) AND fact_type <> 'observation'`,
          [scope.tenantId, scope.bankId, q.answer_session_ids],
        );
        const recalled = await engine.recall(scope, VIEWER, {
          query: q.question,
          queryTimestamp: parseLmeDate(q.question_date).toISOString(),
          budget: "mid",
          maxTokens: Number(values["recall-tokens"]),
          include: { entities: null },
        });
        const recalledTexts = recalled.results.map((f) => f.text);
        for (const turn of turns) {
          const input = { question: q.question, answer: String(q.answer), turn };
          const inStore = await findFact(judge, { ...input, facts: stored.map((r) => r.text) });
          const bucket: Bucket = !inStore ? "not-stored" : (await findFact(judge, { ...input, facts: recalledTexts })) ? "recalled" : "not-recalled";
          rows.push({ questionId: q.question_id, type: q.question_type, turn: turn.slice(0, 300), bucket, recalledCount: recalledTexts.length });
        }
      }
    }),
  );
  await pool.end();

  const count = (b: Bucket, rs = rows) => rs.filter((r) => r.bucket === b).length;
  const byType = Object.fromEntries(
    [...new Set(rows.map((r) => r.type))].sort().map((t) => {
      const rs = rows.filter((r) => r.type === t);
      return [t, { turns: rs.length, recalled: count("recalled", rs), notRecalled: count("not-recalled", rs), notStored: count("not-stored", rs) }];
    }),
  );
  const summary = {
    setup: { reranker: values.reranker ?? null, recallTokens: Number(values["recall-tokens"]) },
    turns: rows.length,
    recalled: count("recalled"),
    notRecalled: count("not-recalled"),
    notStored: count("not-stored"),
    byType,
    misses: rows.filter((r) => r.bucket !== "recalled"),
  };
  writeFileSync(values.out, JSON.stringify(summary, null, 2));
  const pct = (n: number) => `${Math.round((1000 * n) / Math.max(1, rows.length)) / 10}%`;
  console.log(`${rows.length} evidence turns: reached the model ${pct(summary.recalled)}, stored but not recalled ${pct(summary.notRecalled)}, never stored ${pct(summary.notStored)}`);
  for (const [t, v] of Object.entries(byType)) console.log(`  ${t}: ${v.recalled}/${v.turns} recalled, ${v.notRecalled} not recalled, ${v.notStored} not stored`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
