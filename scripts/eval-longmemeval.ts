/**
 * Score the memory engine on LongMemEval.
 *
 *   bun run --filter @rogueturnip/agent-memory-engine eval:longmemeval -- --variant oracle --sample 20
 *   … --ids 1d4da289,8464fc84     re-run named questions only (checking one skill change for cents)
 *   … --no-consolidate            score raw facts only (no observations), to measure what consolidation adds
 *   … --answer reflect            answer with engine.reflect (the tool-using agent) instead of one recall + an answerer
 *   … --held-out-from 1           a fresh sample disjoint from seed 1's, to check changes tuned on that set
 *   … --keep-covered-facts        keep raw facts an observation already covers (the engine drops them by default)
 *   … --layout speaker            show memories headed by who said them (the person / both / the assistant)
 *   … --expand counts             a counting question also recalls each kind of thing it counts
 *   … --answer reflect-counts     counting questions go to engine.reflect; the rest to one recall
 *   … --reranker local:<hf id>     a cross-encoder on this machine (e.g. local:Xenova/bge-reranker-base), no gateway
 *   … --answer-votes 3            write 3 answers and keep the one most of them agree on
 *   … --profile                   before each answer, write the person's profile and put it in front of the answer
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
 *   Any model may be `ollama/<model>` (a local Ollama; OLLAMA_URL overrides the address).
 *   MEMORY_EVAL_DIMENSIONS    the vector size stored (default 1536). A longer embedding is cut to it and
 *                             renormalised, for models trained to be cut (Qwen3-Embedding: 2560 → 1536)
 *   MEMORY_EVAL_EMBED_PREFIX  `on`: mark queries and stored text the way the embedder was trained to
 *                             (EmbeddingGemma: both; Qwen3-Embedding: the query instruction only)
 *   MEMORY_EVAL_LOCAL_THINK   `on` keeps a local thinking model's reasoning (off by default: it's ~5x the tokens)
 *
 * The data is cached in ~/.cache/agent-memory-engine-evals (downloaded on first use, never committed).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Agent } from "@mastra/core/agent";
import { ModelRouterEmbeddingModel } from "@mastra/core/llm";
import { createGateway, embedMany, rerank } from "ai";
import { formatDay } from "../src/recall/render";
import { activationText } from "../src/skills/registry";
import { createMemoryEngine } from "../src/engine";
import { readProfile } from "../src/profile";
import { profileBlock } from "../src/reflect/prompt";
import { SYSTEM, type MemoryScope } from "../src/scope";
import { createTestDatabase } from "../src/testing";
import type { SqlPool } from "../src/db";
import { MIGRATIONS, renderAll } from "../src/migrations";
import { DATASET_URL, VARIANTS, heldOutSample, loadQuestions, type Variant } from "../evals/longmemeval/dataset";
import { JUDGE_MODEL, JUDGE_REFERENCE, JUDGE_SETTINGS, JUDGE_VOTES } from "../evals/longmemeval/judge";
import { runSet, summarize, type QuestionResult, type Summary, type Usage } from "../evals/longmemeval/run";

/** The embedder's vector size: 1536 for text-embedding-3-small; set MEMORY_EVAL_DIMENSIONS for another (768 for embeddinggemma). */
const DIMENSIONS = Number(process.env.MEMORY_EVAL_DIMENSIONS ?? 1536);
/** Every memory job defaults to a cheap, fast model. */
const HAIKU = "vercel/anthropic/claude-haiku-5.5";

/**
 * The text marks an embedder was trained with. EmbeddingGemma marks both sides; Qwen3-Embedding
 * gives the query an instruction and stored text none. Off, or another model: text as it is.
 */
function embedPrefixes(embedder: string, on: boolean): { query(q: string): string; doc(t: string): string } {
  const same = (t: string) => t;
  if (on && /embeddinggemma/i.test(embedder)) return { query: (q) => `task: search result | query: ${q}`, doc: (t) => `title: none | text: ${t}` };
  if (on && /qwen3-embedding/i.test(embedder))
    return { query: (q) => `Instruct: Given a question about a person's past conversations, find the memories that answer it\nQuery: ${q}`, doc: same };
  return { query: same, doc: same };
}

/**
 * A vector cut to the stored size and renormalised. Models trained for it (Qwen3-Embedding, OpenAI's
 * text-embedding-3) keep most of their quality when cut; pgvector's index stops at 2,000 dimensions.
 */
function fit(v: number[]): number[] {
  if (v.length <= DIMENSIONS) return v;
  const cut = v.slice(0, DIMENSIONS);
  const norm = Math.hypot(...cut) || 1;
  return cut.map((x) => x / norm);
}

/** A cross-encoder on this machine (transformers.js, ONNX): scores each (question, memory) pair, 0–1. */
async function localReranker(id: string) {
  const { AutoTokenizer, AutoModelForSequenceClassification } = await import("@huggingface/transformers");
  const tokenizer = await AutoTokenizer.from_pretrained(id);
  const model = await AutoModelForSequenceClassification.from_pretrained(id, { dtype: "q8" });
  const BATCH = 32;
  return {
    kind: "scoring" as const,
    async rerank(query: string, documents: string[]): Promise<number[]> {
      const scores: number[] = [];
      for (let i = 0; i < documents.length; i += BATCH) {
        const docs = documents.slice(i, i + BATCH);
        const inputs = await tokenizer(new Array<string>(docs.length).fill(query), { text_pair: docs, padding: true, truncation: true });
        const { logits } = (await model(inputs)) as { logits: { data: Float32Array } };
        for (const x of logits.data) scores.push(1 / (1 + Math.exp(-x)));
      }
      return scores;
    },
  };
}

/** The package's memory-answering skill as a host would pass it: `skills.extra`. */
/** Who asks every question: one person per tenant. */
const EVAL_VIEWER = { userId: "eval-user", audiences: [] as string[] };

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
      /** A gateway reranking model, e.g. cohere/rerank-v5-pro; or `local:<hf id>`, a cross-encoder run here. */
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
      /** `speaker`: memories headed by who said them. `flat`: one list. */
      layout: { type: "string", default: "flat" },
      dates: { type: "string", default: "absolute" },
      gate: { type: "string", default: "none" },
      sources: { type: "string", default: "raw" },
      "chunk-tokens": { type: "string", default: "4096" },
      tally: { type: "string", default: "none" },
      /** Answers written per question; the one most of them agree on is kept. */
      "answer-votes": { type: "string", default: "1" },
      /** `answering`: reflect also reads the memory-answering skill, added as a host's extra skill. */
      /** `counts`: counting questions also recall each kind of thing they count. */
      expand: { type: "string", default: "none" },
      /** Questions ingested in parallel (separate tenants). Consolidation usage is then pooled, not per question. */
      concurrency: { type: "string", default: "1" },
      /** Sessions of one question retained in parallel. */
      "session-concurrency": { type: "string", default: "1" },
      /**
       * The always-on profile (issue #9): after ingestion and consolidation, the tenant profile is
       * written (as of the question's date) and put in front of the answer, on the reflect and the
       * recall path alike. Each profile is saved to `profiles.jsonl` in the out dir.
       */
      profile: { type: "boolean" },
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
  // `ollama/<model>` runs that model on a local Ollama (OLLAMA_URL, default localhost) through its
  // OpenAI-compatible endpoint: the same config object any host passes for a self-hosted model.
  const ollamaUrl = `${(process.env.OLLAMA_URL ?? "http://localhost:11434").replace(/\/$/, "")}/v1`;
  const resolve = (id: string) => (id.startsWith("ollama/") ? { providerId: "ollama", modelId: id.slice("ollama/".length), url: ollamaUrl, apiKey: "ollama" } : id);
  // Bun's fetch gives up on any request after 300 s. A local model can take longer than that to read
  // a long consolidation prompt and answer it, so requests to Ollama get no time limit. Thinking
  // models (Gemma 4, Qwen 3.5) also write a hidden reasoning pass on every call, about five times
  // the tokens of the answer; it's turned off unless MEMORY_EVAL_LOCAL_THINK=on.
  const localThink = process.env.MEMORY_EVAL_LOCAL_THINK === "on";
  const stepLog = process.env.MEMORY_EVAL_STEP_LOG;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    if (!String(input instanceof Request ? input.url : input).startsWith(ollamaUrl)) return baseFetch(input, init);
    let body = init?.body;
    if (!localThink && typeof body === "string" && body.includes('"messages"')) body = JSON.stringify({ ...JSON.parse(body), reasoning_effort: "none" });
    if (!stepLog || typeof body !== "string" || !body.includes('"messages"')) return baseFetch(input, { ...init, body, timeout: false } as RequestInit);
    // MEMORY_EVAL_STEP_LOG=<file>: one line per chat call, with how long it took and how much it read.
    const t0 = Date.now();
    return baseFetch(input, { ...init, body, timeout: false } as RequestInit).then(async (res) => {
      const text = await res.clone().text().catch(() => "");
      const num = (k: string) => Number(new RegExp(`"${k}":\\s*(\\d+)`).exec(text)?.[1] ?? NaN);
      const sent = JSON.parse(body as string) as { messages: { content?: unknown }[]; tools?: unknown[]; max_tokens?: number; stream?: boolean };
      appendFileSync(stepLog, `${new Date().toISOString()} status=${res.status} stream=${sent.stream === true} max_tokens=${sent.max_tokens ?? "-"} ms=${Date.now() - t0} reply_chars=${text.length} chars=${JSON.stringify(sent.messages).length} messages=${sent.messages.length} tools=${sent.tools?.length ?? 0} prompt_tokens=${num("prompt_tokens")} completion_tokens=${num("completion_tokens")}\n`);
      return res;
    });
  }) as typeof fetch;
  const [provider, ...rest] = models.embedder.split("/");
  if (!provider || rest.length === 0) throw new Error("MEMORY_EVAL_EMBEDDER must look like provider/model");
  // The full "provider/model" id, as a host's embedder passes it to the gateway.
  const embedderId: `${string}/${string}` = `${provider}/${rest.join("/")}`;
  const embedder =
    provider === "ollama"
      ? new ModelRouterEmbeddingModel({ providerId: "ollama", modelId: rest.join("/"), url: ollamaUrl, apiKey: "ollama" })
      : new ModelRouterEmbeddingModel({ id: embedderId, url: "https://ai-gateway.vercel.sh/v1", apiKey: process.env.AI_GATEWAY_API_KEY });

  const prefix = embedPrefixes(models.embedder, process.env.MEMORY_EVAL_EMBED_PREFIX === "on");
  const db: { pool: SqlPool; close(): Promise<void> } = values.pg
    ? await openPostgres(values.pg)
    : await createTestDatabase({ dimensions: DIMENSIONS, ...(values.db ? { dataDir: values.db } : {}) });
  // The ingestion manifest beside a reused database: which questions are in it, and what they wrote.
  const manifestPath = values.db ? `${values.db.replace(/\/$/, "")}.ingested.json` : null;
  const manifest: Record<string, { factIds: string[]; usage: Usage; consolidate: Usage; ms: number }> =
    manifestPath && existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, "utf8")) as never) : {};
  const gw = createGateway({ apiKey: process.env.AI_GATEWAY_API_KEY });
  const reranker = values.reranker?.startsWith("local:")
    ? await localReranker(values.reranker.slice("local:".length))
    : values.reranker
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
    models: { extractor: resolve(models.extractor), consolidator: resolve(models.consolidator), reflector: resolve(models.answer) },
    config: { enableAutoConsolidation: consolidate },
    ...(reranker ? { reranker } : {}),
    embed: async (texts) => (texts.length ? (await embedMany({ model: embedder, values: texts.map(prefix.doc) })).embeddings.map(fit) : []),
    embedQuery: async (q) => fit((await embedMany({ model: embedder, values: [prefix.query(q)] })).embeddings[0]!),
  });

  const thinking = values.think
    ? { providerOptions: { anthropic: { thinking: { type: "enabled" as const, budgetTokens: 2048 } }, openai: { reasoningEffort: "medium" } } }
    : {};
  const answerer = new Agent({
    id: "eval-answerer",
    name: "eval-answerer",
    model: resolve(models.answer),
    instructions:
      "You answer a question about the user's past conversations using ONLY the memories provided. " +
      "Reason about dates relative to the current date given. If the memories do not contain the answer to a question of fact, say you don't know; " +
      "a request for advice or suggestions always gets them, shaped by what you know about the user.",
  });
  // Its own agent: the answerer's "say you don't know" instruction made it reply "I don't know." for terms.
  const expander = new Agent({ id: "eval-expander", name: "eval-expander", model: resolve(models.answer), instructions: "You write search terms." });
  const judge = new Agent({ id: "eval-judge", name: "eval-judge", model: resolve(models.judge), instructions: "You are a strict grader." });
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
  const profiles: { tenantId: string; question: string; outcome: string; text: string | null; usage: Usage | null }[] = [];
  const writeProfile = async (scope: MemoryScope, question: string, asOf: Date): Promise<string | null> => {
    await engine.ensureProfile(scope, SYSTEM, { refresh: false });
    const out = await engine.refreshProfile(scope, SYSTEM, { asOf }).catch((err: unknown) => {
      console.warn(`profile for ${scope.tenantId} failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    const text = (await readProfile(db.pool, scope, EVAL_VIEWER))?.text ?? null;
    profiles.push({ tenantId: scope.tenantId, question, outcome: out?.outcome ?? "failed", text, usage: out?.usage ?? null });
    return text;
  };
  const results: QuestionResult[] = await runSet(
    {
      engine,
      answer: async ({ question, questionDate, memoryText, sources, scope, counting }) => {
        // `--tally counts`: a counting question gets the ledger's count (rows picked by the model,
        // arithmetic by code) in front of its memories, and the plain answerer writes the answer.
        const profileText = values.profile ? await writeProfile(scope, question, questionDate) : null;
        const ledger = values.tally === "counts" && counting ? await engine.tally(scope, { userId: "eval-user", audiences: [] }, { question, asOf: questionDate }) : null;
        if (ledger && process.env.MEMORY_EVAL_TALLY_DEBUG) console.error(`TALLY ${question}\n${ledger.rows.map((r, i) => `${i + 1}. ${r.at?.slice(0, 10)} ${JSON.stringify(r.tally)} ${r.text.slice(0, 160)}`).join("\n")}\n${ledger.text}`);
        if (!ledger && (values.answer === "reflect" || (values.answer === "reflect-counts" && counting))) {
          const out = await engine.reflect(scope, { userId: "eval-user", audiences: [] }, { query: question, asOf: questionDate, budget: "mid", ...(values.profile ? { includeProfile: true } : {}) });
          if (process.env.MEMORY_EVAL_TRACE) console.error(`TRACE ${question}\n${out.toolTrace.map((t) => `${t.tool} ${JSON.stringify(t.args)}\n  → ${JSON.stringify(t.output ?? t.error).slice(0, 600)}`).join("\n")}\nANSWER ${out.text}`);
          return { text: out.text, usage: out.usage };
        }
        const gateUsage: Usage = { inputTokens: ledger?.usage.inputTokens ?? 0, outputTokens: ledger?.usage.outputTokens ?? 0 };
        let evidence = "";
        // `--gate quote`: before answering, the lines that state the answer are copied out, or NONE.
        // Small models abstain well on clean evidence and badly on noisy; this makes the evidence clean.
        if (values.gate === "quote" && memoryText) {
          const q = await expander.generate(
            [
              {
                role: "user" as const,
                content:
                  `Memories:\n${memoryText}\n\nQuestion: ${question}\n\n` +
                  "Copy, word for word, every memory line above that states a fact needed to answer the question, one per line. " +
                  "Copy only lines that state it, not lines that are merely about the same subject. If no line states it, reply NONE.",
              },
            ],
            { modelSettings: { temperature: 0 } },
          );
          gateUsage.inputTokens += usageOf(q.usage).inputTokens;
          gateUsage.outputTokens += usageOf(q.usage).outputTokens;
          const quoted = q.text.trim();
          evidence = /^none\.?$/i.test(quoted)
            ? "\n\nNo memory states this directly. If it is a question of fact, say you don't know and what you do know; a request for advice or suggestions still gets them."
            : `\n\nThe memories that state it:\n${quoted}`;
        }
        const body =
          `Current date: ${formatDay(questionDate)}\n\n` +
          (profileText ? `${profileBlock(profileText)}\n\n` : "") +
          (ledger?.text ? `${ledger.text}\n\n` : "") +
          `Memories:\n${memoryText || "(none)"}` +
          (sources.length
            ? values.sources === "turns"
              ? `\n\nWhere the memories came from (what was actually said, oldest first):\n${sources.join("\n")}`
              : `\n\nSource excerpts:\n${sources.map((x) => `---\n${x}`).join("\n")}`
            : "") +
          evidence +
          `\n\nQuestion: ${question}`;
        const votes = Math.max(1, Number(values["answer-votes"]));
        if (votes === 1) {
          const out = await answerer.generate([...answerSkills, { role: "user" as const, content: body }], thinking);
          const u = usageOf(out.usage);
          return { text: out.text, usage: { inputTokens: u.inputTokens + gateUsage.inputTokens, outputTokens: u.outputTokens + gateUsage.outputTokens } };
        }
        // Several answers at a warmer temperature, then the one most of them agree on (self-consistency).
        const usage: Usage = { ...gateUsage };
        const add = (u: Usage) => ((usage.inputTokens += u.inputTokens), (usage.outputTokens += u.outputTokens));
        const drafts: string[] = [];
        for (let i = 0; i < votes; i++) {
          const out = await answerer.generate([...answerSkills, { role: "user" as const, content: body }], { ...thinking, modelSettings: { temperature: 0.7 } });
          add(usageOf(out.usage));
          drafts.push(out.text);
        }
        const pick = await expander.generate(
          [
            {
              role: "user" as const,
              content:
                `Question: ${question}\n\n` +
                drafts.map((d, i) => `Answer ${i + 1}:\n${d}`).join("\n\n") +
                "\n\nWhich answer gives the conclusion (number, name, date, yes/no, or 'not known') that most of the answers reach? Reply with its number only.",
            },
          ],
          { modelSettings: { temperature: 0, maxOutputTokens: 10 } },
        );
        add(usageOf(pick.usage));
        const n = Number(/\d+/.exec(pick.text)?.[0] ?? "1");
        return { text: drafts[Math.min(Math.max(n, 1), drafts.length) - 1]!, usage };
      },
      ...(values.expand === "counts"
        ? {
            expand: async (question: string) => {
              const out = await expander.generate(
                [
                  {
                    role: "user" as const,
                    content:
                      `This question counts or totals things across past conversations:\n"${question}"\n\n` +
                      "List up to 8 short search terms for the specific kinds of thing it covers, including members of the category " +
                      "whose names do not contain the category word (for furniture: sofa, bed, mattress, bookshelf, table). " +
                      "Reply with the terms only, one per line.",
                  },
                ],
                { modelSettings: { temperature: 0, maxOutputTokens: 120 } },
              );
              const terms = out.text.split("\n").map((t) => t.replace(/^[\s\-*•\d.)]+/, "").trim()).filter((t) => t.length > 1 && t.length < 60);
              return { terms, usage: usageOf(out.usage) };
            },
          }
        : {}),
      judge: async (prompt) => {
        const out = await judge.generate(prompt, { modelSettings: { temperature: JUDGE_SETTINGS.temperature, maxOutputTokens: JUDGE_SETTINGS.maxTokens } });
        return { text: out.text, usage: usageOf(out.usage) };
      },
      recall: { sources: values.sources === "turns" ? "turns" : "raw", dates: values.dates === "relative" ? "relative" : "absolute", layout: values.layout === "speaker" ? "speaker" : "flat", maxTokens: Number(values["recall-tokens"]), chunks: values.chunks === true, chunkTokens: Number(values["chunk-tokens"]), order: values.order === "time" ? "time" : "relevance", preferObservations: values["keep-covered-facts"] ? false : undefined },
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
  if (profiles.length) writeFileSync(join(outDir, "profiles.jsonl"), profiles.map((p) => JSON.stringify(p)).join("\n") + "\n");
  const meta: Meta = {
    variant,
    sample: questions.length,
    seed: Number(values.seed),
    models,
    answerMode: values.answer === "reflect" ? "reflect" : values.answer === "reflect-counts" ? "reflect-counts" : "recall",
    setup: { tally: values.tally!, sources: values.sources!, gate: values.gate!, dates: values.dates!, prefixes: process.env.MEMORY_EVAL_EMBED_PREFIX === "on", votes: Number(values["answer-votes"]), layout: values.layout!, expand: values.expand!, reranker: values.reranker ?? null, recallTokens: Number(values["recall-tokens"]), chunks: values.chunks === true, prompt: values.prompt ?? "basic", order: values.order!, think: values.think === true, profile: values.profile === true, reusedIngestion: Object.keys(manifest).length > 0 },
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
  // A reused database from an older version gets the later migrations (each is idempotent).
  else for (const m of MIGRATIONS.slice(1)) await pool.query(m.render({ dimensions: DIMENSIONS }));
  return { pool: pool as unknown as SqlPool, close: () => pool.end() };
}

interface Meta {
  variant: string;
  sample: number;
  seed: number;
  models: { extractor: string; consolidator: string; answer: string; judge: string; embedder: string };
  answerMode: "recall" | "reflect" | "reflect-counts";
  setup: { tally: string; sources: string; gate: string; dates: string; prefixes: boolean; votes: number; layout: string; expand: string; reranker: string | null; recallTokens: number; chunks: boolean; prompt: string; order: string; think: boolean; profile: boolean; reusedIngestion: boolean };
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
Answers — ${meta.answerMode === "reflect" ? "engine.reflect (tool-using agent)" : meta.answerMode === "reflect-counts" ? "engine.reflect for counting questions, one recall + an answering model for the rest" : "one recall + an answering model"}. Setup — tally ${meta.setup.tally}, sources ${meta.setup.sources}, gate ${meta.setup.gate}, dates ${meta.setup.dates}, embed prefixes ${meta.setup.prefixes ? "on" : "off"}, votes ${meta.setup.votes}, layout ${meta.setup.layout}, expand ${meta.setup.expand}, reranker ${meta.setup.reranker ?? "none"}, recall ${meta.setup.recallTokens} tokens, source excerpts ${meta.setup.chunks ? "on" : "off"}, prompt ${meta.setup.prompt}, order ${meta.setup.order}${meta.setup.think ? ", thinking" : ""}${meta.setup.profile ? ", profile" : ""}${meta.setup.reusedIngestion ? ", reused ingestion" : ""}.
Models — ${Object.entries(meta.models).map(([k, v]) => `${k} \`${v}\``).join(", ")}. Seed ${meta.seed}.
`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
