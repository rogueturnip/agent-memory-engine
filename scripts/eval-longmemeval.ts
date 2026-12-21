/**
 * Score the memory engine on LongMemEval.
 *
 *   bun run --filter @rogueturnip/agent-memory-engine eval:longmemeval -- --variant oracle --sample 20
 *   … --ids 1d4da289,8464fc84     re-run named questions only (checking one skill change for cents)
 *   … --no-consolidate            score raw facts only (no observations), to measure what consolidation adds
 *   … --answer reflect            answer with engine.reflect (the tool-using agent) instead of one recall + an answerer
 *   … --held-out-from 1           a fresh sample disjoint from seed 1's, to check changes tuned on that set
 *   … --keep-covered-facts        keep raw facts an observation already covers (the engine drops them by default)
 *
 * Costs real money (every question's history is extracted by a model), so it
 * is never part of CI. Start with a small `--sample` to price a full run.
 *
 * Environment (all model ids are Mastra router ids):
 *   AI_GATEWAY_API_KEY        required
 *   MEMORY_EVAL_EXTRACTOR     the engine's extractor   (default vercel/anthropic/claude-haiku-5.5)
 *   MEMORY_EVAL_CONSOLIDATOR  facts → observations     (default: the extractor)
 *   MEMORY_EVAL_ANSWER        the answering model      (default vercel/anthropic/claude-haiku-5.5)
 *   MEMORY_EVAL_JUDGE         the judge                (default JUDGE_MODEL in evals/longmemeval/judge.ts)
 *   MEMORY_EVAL_EMBEDDER      embeddings               (default openai/text-embedding-3-small, 1536 dims)
 *
 * The data is cached in ~/.cache/agent-memory-engine-evals (downloaded on first use, never committed).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Agent } from "@mastra/core/agent";
import { ModelRouterEmbeddingModel } from "@mastra/core/llm";
import { createGateway, embedMany, rerank } from "ai";
import { formatDay } from "../src/recall/render";
import { activationText } from "../src/skills/registry";
import { createMemoryEngine } from "../src/engine";
import { createTestDatabase } from "../src/testing";
import type { SqlPool } from "../src/db";
import { renderAll } from "../src/migrations";
import { DATASET_URL, VARIANTS, heldOutSample, loadQuestions, type Variant } from "../evals/longmemeval/dataset";
import { JUDGE_MODEL, JUDGE_REFERENCE, JUDGE_SETTINGS, JUDGE_VOTES } from "../evals/longmemeval/judge";
import { runSet, summarize, type QuestionResult, type Summary, type Usage } from "../evals/longmemeval/run";

const DIMENSIONS = 1536;
/** Every memory job defaults to a cheap, fast model. */
const HAIKU = "vercel/anthropic/claude-haiku-5.5";

async function main() {
  const { values } = parseArgs({
    options: {
      variant: { type: "string", default: "oracle" },
      sample: { type: "string", default: "20" },
      seed: { type: "string", default: "1" },
      /**
       * Sample only questions OUTSIDE earlier samples: a held-out set for changes tuned on them.
       * `1` excludes seed 1's sample; `1,2` also excludes the set `--held-out-from 1 --seed 2` drew.
       */
      "held-out-from": { type: "string" },
      out: { type: "string" },
      ids: { type: "string" },
      "no-consolidate": { type: "boolean" },
      answer: { type: "string", default: "recall" },
      /** Keep the ingested database here and reuse it: answer-side experiments then cost only the answers. */
      db: { type: "string" },
      /**
       * A real Postgres (with pgvector) instead of the in-process one. PGlite is
       * single-threaded and pins one core on an S-variant ingestion; a local
       * container is not. Ingestion reuse then uses `--db` only to name the manifest.
       */
      pg: { type: "string" },
      /** A gateway reranking model, e.g. cohere/rerank-v5-pro. */
      reranker: { type: "string" },
      "recall-tokens": { type: "string", default: "4096" },
      /** Give the answerer the source excerpts behind the recalled facts. */
      chunks: { type: "boolean" },
      /** `time`: hand the answerer its memories oldest first instead of by relevance. */
      order: { type: "string", default: "relevance" },
      /** Keep raw facts an observation already covers. The engine drops them by default (§11). */
      "keep-covered-facts": { type: "boolean" },
      /** Let the answerer reason before it writes (Anthropic thinking / OpenAI reasoning effort). */
      think: { type: "boolean" },
      /** `basic`: the two-line instruction. `skill`: the memory-answering skill. */
      prompt: { type: "string", default: "basic" },
      /** Questions ingested in parallel (separate tenants). Consolidation usage is then pooled, not per question. */
      concurrency: { type: "string", default: "1" },
      /** Sessions of one question retained in parallel. */
      "session-concurrency": { type: "string", default: "1" },
    },
  });
  const variant = values.variant as Variant;
  if (!(variant in VARIANTS)) throw new Error(`--variant must be one of ${Object.keys(VARIANTS).join(", ")}`);
  if (!process.env.AI_GATEWAY_API_KEY) throw new Error("AI_GATEWAY_API_KEY is required");

  const cache = join(homedir(), ".cache", "agent-memory-engine-evals");
  mkdirSync(cache, { recursive: true });
  const file = join(cache, VARIANTS[variant]);
  if (!existsSync(file)) {
    console.log(`downloading ${DATASET_URL(variant)} …`);
    const res = await fetch(DATASET_URL(variant));
    if (!res.ok) throw new Error(`download failed: ${res.status}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  const all = loadQuestions(file);
  const ids = values.ids?.split(",").map((x) => x.trim()).filter(Boolean);
  const heldOutFrom = values["held-out-from"]?.split(",").map(Number) ?? [];
  const questions = ids ? all.filter((q) => ids.includes(q.question_id)) : heldOutSample(all, Number(values.sample), Number(values.seed), heldOutFrom);
  const missing = ids?.filter((id) => !questions.some((q) => q.question_id === id)) ?? [];
  if (missing.length) throw new Error(`unknown question id(s): ${missing.join(", ")}`);

  const models = {
    extractor: process.env.MEMORY_EVAL_EXTRACTOR ?? HAIKU,
    answer: process.env.MEMORY_EVAL_ANSWER ?? HAIKU,
    judge: process.env.MEMORY_EVAL_JUDGE ?? `vercel/${JUDGE_MODEL}`,
    embedder: process.env.MEMORY_EVAL_EMBEDDER ?? "openai/text-embedding-3-small",
    consolidator: process.env.MEMORY_EVAL_CONSOLIDATOR ?? process.env.MEMORY_EVAL_EXTRACTOR ?? HAIKU,
  };
  const [provider, ...rest] = models.embedder.split("/");
  if (!provider || rest.length === 0) throw new Error("MEMORY_EVAL_EMBEDDER must look like provider/model");
  // The full "provider/model" id, as a host's embedder passes it to the gateway.
  const embedderId: `${string}/${string}` = `${provider}/${rest.join("/")}`;
  const embedder = new ModelRouterEmbeddingModel({ id: embedderId, url: "https://ai-gateway.vercel.sh/v1", apiKey: process.env.AI_GATEWAY_API_KEY });

  const db: { pool: SqlPool; close(): Promise<void> } = values.pg
    ? await openPostgres(values.pg)
    : await createTestDatabase({ dimensions: DIMENSIONS, ...(values.db ? { dataDir: values.db } : {}) });
  // The ingestion manifest beside a reused database: which questions are in it, and what they wrote.
  const manifestPath = values.db ? `${values.db.replace(/\/$/, "")}.ingested.json` : null;
  const manifest: Record<string, { factIds: string[]; usage: Usage; consolidate: Usage; ms: number }> =
    manifestPath && existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, "utf8")) as never) : {};
  const gw = createGateway({ apiKey: process.env.AI_GATEWAY_API_KEY });
  const reranker = values.reranker
    ? {
        kind: "scoring" as const,
        async rerank(query: string, documents: string[]): Promise<number[]> {
          if (documents.length === 0) return [];
          const out = await rerank({ model: gw.rerankingModel(values.reranker!), query, documents });
          const scores = new Array<number>(documents.length).fill(0);
          for (const r of out.ranking) scores[r.originalIndex] = r.score;
          return scores;
        },
      }
    : undefined;
  // Background work (consolidation) is delivered in-process and drained before each question.
  const queued: string[] = [];
  const consolidate = values["no-consolidate"] !== true;
  const engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async (msg) => void (consolidate && queued.push(msg.id)) },
    models: { extractor: models.extractor, consolidator: models.consolidator, reflector: models.answer },
    config: { enableAutoConsolidation: consolidate },
    ...(reranker ? { reranker } : {}),
    embed: async (texts) => (texts.length ? (await embedMany({ model: embedder, values: texts })).embeddings : []),
  });

  const thinking = values.think
    ? { providerOptions: { anthropic: { thinking: { type: "enabled" as const, budgetTokens: 2048 } }, openai: { reasoningEffort: "medium" } } }
    : {};
  const answerer = new Agent({
    id: "eval-answerer",
    name: "eval-answerer",
    model: models.answer,
    instructions:
      "You answer a question about the user's past conversations using ONLY the memories provided. " +
      "Reason about dates relative to the current date given. If the memories do not contain the answer, say you don't know.",
  });
  const judge = new Agent({ id: "eval-judge", name: "eval-judge", model: models.judge, instructions: "You are a strict grader." });
  const usageOf = (u: { inputTokens?: number; outputTokens?: number } | undefined): Usage => ({ inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0 });

  // PREFLIGHT: one tiny call to each model BEFORE paying for any extraction.
  // A misconfigured model must fail here, not after the whole set is ingested.
  await answerer.generate("Reply with the word ok.");
  if (reranker) await reranker.rerank("preflight", ["the preflight check"]);
  const answerSkills = values.prompt === "skill" ? engine.skills.resolve("reflector", { phase: "answer" }).preactivated.map((k) => ({ role: "system" as const, content: activationText(k) })) : [];
  await judge.generate("Answer yes or no only: is 2 greater than 1?", {
    modelSettings: { temperature: JUDGE_SETTINGS.temperature, maxOutputTokens: JUDGE_SETTINGS.maxTokens },
  });
  await engine.banks.ensure({ tenantId: "eval:preflight", bankId: "main" });
  await engine.retain({ tenantId: "eval:preflight", bankId: "main" }, { userId: "eval-user", audiences: [] }, {
    items: [{ content: "The preflight check ran." }],
  });
  // …and the consolidator, through the real queue path.
  while (queued.length > 0) {
    const id = queued.shift()!;
    const result = await engine.operations.run(id);
    if (result !== "completed") {
      const op = await engine.operations.get({ tenantId: "eval:preflight", bankId: "main" }, id);
      throw new Error(`preflight consolidation ${result}: ${op?.errorMessage ?? "no error recorded"}`);
    }
  }

  const started = Date.now();
  const results: QuestionResult[] = await runSet(
    {
      engine,
      answer: async ({ question, questionDate, memories, sources, scope }) => {
        if (values.answer === "reflect") {
          const out = await engine.reflect(scope, { userId: "eval-user", audiences: [] }, { query: question, asOf: questionDate, budget: "mid" });
          return { text: out.text, usage: out.usage };
        }
        const body =
          `Current date: ${formatDay(questionDate)}\n\nMemories:\n${memories.map((m) => `- ${m}`).join("\n") || "(none)"}` +
          (sources.length ? `\n\nSource excerpts:\n${sources.map((x) => `---\n${x}`).join("\n")}` : "") +
          `\n\nQuestion: ${question}`;
        const out = await answerer.generate([...answerSkills, { role: "user" as const, content: body }], thinking);
        return { text: out.text, usage: usageOf(out.usage) };
      },
      judge: async (prompt) => {
        const out = await judge.generate(prompt, { modelSettings: { temperature: JUDGE_SETTINGS.temperature, maxOutputTokens: JUDGE_SETTINGS.maxTokens } });
        return { text: out.text, usage: usageOf(out.usage) };
      },
      recall: { maxTokens: Number(values["recall-tokens"]), chunks: values.chunks === true, order: values.order === "time" ? "time" : "relevance", preferObservations: values["keep-covered-facts"] ? false : undefined },
      ingestConcurrency: Number(values.concurrency),
      sessionConcurrency: Number(values["session-concurrency"]),
      cache: {
        get: (id) => {
          const m = manifest[id];
          return m ? { ...m, factIds: new Set(m.factIds) } : undefined;
        },
        put: (id, ing) => {
          if (!manifestPath) return;
          manifest[id] = { factIds: [...ing.factIds], usage: ing.usage, consolidate: ing.consolidate, ms: ing.ms };
          writeFileSync(manifestPath, JSON.stringify(manifest));
        },
      },
      settle: async (scope) => {
        const usage: Usage = { inputTokens: 0, outputTokens: 0 };
        for (let guard = 0; queued.length > 0 && guard < 1000; guard++) {
          const id = queued.shift()!;
          const result = await engine.operations.run(id);
          const op = await engine.operations.get(scope, id);
          const u = op?.resultMetadata["usage"] as Usage | undefined;
          // A deferred run re-queues itself; its usage so far is counted when it finally completes.
          if (u && result !== "deferred") {
            usage.inputTokens += u.inputTokens;
            usage.outputTokens += u.outputTokens;
          }
          if (result === "failed") console.warn(`consolidation failed for ${scope.tenantId}: ${op?.errorMessage ?? "unknown"}`);
        }
        return usage;
      },
    },
    questions,
    (r) => console.log(`${r.correct ? "✓" : "✗"} ${r.questionId} [${r.type}${r.abstention ? ", abstention" : ""}] facts=${r.factsRetained} recalled=${r.recalled} leaked=${r.leaked}${r.error ? ` ERROR ${r.error}` : ""}`),
  );
  await db.close();

  const summary = summarize(results);
  const outDir = values.out ?? join("evals", "out", `${new Date().toISOString().replace(/[:.]/g, "-")}-${variant}-${questions.length}`);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "results.jsonl"), results.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const meta: Meta = {
    variant,
    sample: questions.length,
    seed: Number(values.seed),
    models,
    answerMode: values.answer === "reflect" ? "reflect" : "recall",
    setup: { reranker: values.reranker ?? null, recallTokens: Number(values["recall-tokens"]), chunks: values.chunks === true, prompt: values.prompt ?? "basic", order: values.order!, think: values.think === true, reusedIngestion: Object.keys(manifest).length > 0 },
  };
  writeFileSync(join(outDir, "summary.json"), JSON.stringify({ meta, judgeReference: JUDGE_REFERENCE, minutes: (Date.now() - started) / 60_000, summary }, null, 2));
  writeFileSync(join(outDir, "report.md"), report(meta, summary));
  console.log(report(meta, summary));
  // The leakage gate: a non-zero score fails the run, whatever the accuracy.
  if (summary.leakedFacts > 0) process.exitCode = 2;
}

/** A real Postgres for big runs: the engine's schema is applied once, then reused. */
async function openPostgres(url: string): Promise<{ pool: SqlPool; close(): Promise<void> }> {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: url, max: 16 });
  const { rows } = await pool.query<{ ok: boolean }>(`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'memory') AS ok`);
  if (!rows[0]?.ok) await pool.query(renderAll({ dimensions: DIMENSIONS }));
  return { pool: pool as unknown as SqlPool, close: () => pool.end() };
}

interface Meta {
  variant: string;
  sample: number;
  seed: number;
  models: { extractor: string; consolidator: string; answer: string; judge: string; embedder: string };
  answerMode: "recall" | "reflect";
  setup: { reranker: string | null; recallTokens: number; chunks: boolean; prompt: string; order: string; think: boolean; reusedIngestion: boolean };
}

function report(meta: Meta, s: Summary): string {
  const rows = Object.entries(s.byType)
    .sort()
    .map(([t, v]) => `| ${t} | ${v.n} | ${v.accuracy ?? "—"}% |`);
  const deviation =
    (meta.models.judge.endsWith(JUDGE_REFERENCE.model) ? "" : `\n> **Judge differs from LongMemEval's reference (${JUDGE_REFERENCE.model}); this score is not directly comparable with published ones.**\n`) +
    `\n> Each answer is the majority of ${JUDGE_VOTES} judge verdicts (the reference takes one).\n`;
  return `# LongMemEval — ${meta.variant}, ${meta.sample} questions
${deviation}
Judge: \`${meta.models.judge}\`, temperature ${JUDGE_SETTINGS.temperature}, max ${JUDGE_SETTINGS.maxTokens} output tokens, LongMemEval's judge prompts.${s.errors ? ` **${s.errors} question(s) errored and are scored wrong.**` : ""}

**Accuracy: ${s.accuracy ?? "—"}%** · abstention ${s.abstention.accuracy ?? "—"}% (${s.abstention.n}) · evidence recall ${s.evidenceRecall ?? "—"}% · **leaked facts: ${s.leakedFacts}** ${s.leakedFacts === 0 ? "(pass)" : "(FAIL)"}

| Ability | n | Accuracy |
|---|---|---|
${rows.join("\n")}

Tokens — extract ${s.tokens.extract.inputTokens}/${s.tokens.extract.outputTokens}, consolidate ${s.tokens.consolidate.inputTokens}/${s.tokens.consolidate.outputTokens}, answer ${s.tokens.answer.inputTokens}/${s.tokens.answer.outputTokens}, judge ${s.tokens.judge.inputTokens}/${s.tokens.judge.outputTokens} (in/out).
Latency — retain p50 ${s.latencyMs.retainP50} ms, p95 ${s.latencyMs.retainP95} ms; recall p50 ${s.latencyMs.recallP50} ms, p95 ${s.latencyMs.recallP95} ms.
Answers — ${meta.answerMode === "reflect" ? "engine.reflect (tool-using agent)" : "one recall + an answering model"}. Setup — reranker ${meta.setup.reranker ?? "none"}, recall ${meta.setup.recallTokens} tokens, source excerpts ${meta.setup.chunks ? "on" : "off"}, prompt ${meta.setup.prompt}, order ${meta.setup.order}${meta.setup.think ? ", thinking" : ""}${meta.setup.reusedIngestion ? ", reused ingestion" : ""}.
Models — ${Object.entries(meta.models).map(([k, v]) => `${k} \`${v}\``).join(", ")}. Seed ${meta.seed}.
`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
