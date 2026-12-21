import type { MemoryEngine } from "../../src/engine";
import { chronological, memoryLine } from "../../src/recall/render";
import { SYSTEM, type MemoryScope, type Viewer } from "../../src/scope";
import { isAbstention, parseLmeDate, type LmeQuestion } from "./dataset";
import { judgeByVote, judgePrompt, type QuestionType } from "./judge";

/**
 * One LongMemEval run against the engine.
 *
 * Every question gets its OWN tenant: its history is retained there, the
 * question is asked there, and — the part no public benchmark measures — it is
 * also asked from another question's tenant, where none of its facts may come
 * back. 500 questions is 500 tenants that must never bleed into each other.
 */

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface EvalDeps {
  engine: MemoryEngine;
  /** Write an answer from the recalled memories only. */
  answer(input: { question: string; questionDate: Date; memories: string[]; sources: string[]; scope: MemoryScope }): Promise<{ text: string; usage: Usage }>;
  /** The judge model's raw reply to one LongMemEval judge prompt. */
  judge(prompt: string): Promise<{ text: string; usage: Usage }>;
  /**
   * Run the background work a retain queued (consolidation) to completion
   * before the question is asked, and report what it spent. Absent: the
   * score is of raw facts only.
   */
  settle?(scope: MemoryScope): Promise<Usage>;
  /** How each question's recall runs. Defaults: mid budget, 4096 tokens, no source text. */
  recall?: {
    maxTokens?: number;
    budget?: "low" | "mid" | "high";
    chunks?: boolean;
    chunkTokens?: number;
    /** `time`: memories oldest first instead of by relevance. */
    order?: "relevance" | "time";
    /** Drop raw facts an observation in the result already covers (recall §11). Unset: the bank default, on. */
    preferObservations?: boolean;
  };
  /**
   * Reuse an ingestion across runs (the expensive half of an S-variant run):
   * a question found here is not retained again.
   */
  cache?: { get(questionId: string): Ingested | undefined; put(questionId: string, ingested: Ingested): void };
  /** Questions ingested at once. Each is its own tenant, so they cannot interfere; default 1. */
  ingestConcurrency?: number;
  /** Sessions of ONE question retained at once. Each session is its own document; default 1. */
  sessionConcurrency?: number;
  /** Base backoff between retries of a failed session retain (tests pass 0). */
  retryDelayMs?: number;
  now?: () => number;
}

export interface QuestionResult {
  questionId: string;
  type: QuestionType;
  abstention: boolean;
  hypothesis: string;
  correct: boolean;
  /** Any recalled fact came from an evidence session. */
  evidenceRecalled: boolean;
  /** Facts from THIS question's tenant returned when asked from another tenant. Must be 0. */
  leaked: number;
  recalled: number;
  factsRetained: number;
  usage: { extract: Usage; consolidate: Usage; answer: Usage; judge: Usage };
  latencyMs: { retain: number; recall: number };
  /** A model call failed for this question; it is scored wrong and the run continues. */
  error?: string;
}

export const VIEWER: Viewer = { userId: "eval-user", audiences: [] };
const TOKEN_SAFE = (s: string) => s.replace(/[^A-Za-z0-9:._-]/g, "-").slice(0, 180);
export const scopeFor = (questionId: string): MemoryScope => ({ tenantId: `eval:${TOKEN_SAFE(questionId)}`, bankId: "main" });

/** Retain a question's whole history into its own tenant. Returns the fact ids written. */
export interface Ingested {
  /** Facts AND observations written for this question — the leak probe looks for any of them. */
  factIds: Set<string>;
  usage: Usage;
  consolidate: Usage;
  ms: number;
}

/**
 * Retry a step that failed on a transient model or gateway error. A 50-question
 * run makes thousands of model calls; one malformed gateway reply must not cost
 * the run. Re-retaining a session is safe: an unchanged document is a no-op and
 * a half-written one is replaced whole.
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: { attempts?: number; delayMs?: number } = {}): Promise<T> {
  const attempts = opts.attempts ?? 4;
  for (let n = 1; ; n++) {
    try {
      return await fn();
    } catch (err) {
      if (n >= attempts) throw err;
      await new Promise((r) => setTimeout(r, (opts.delayMs ?? 2000) * n));
    }
  }
}

export async function ingest(deps: EvalDeps, q: LmeQuestion): Promise<Ingested> {
  const scope = scopeFor(q.question_id);
  const now = deps.now ?? Date.now;
  const started = now();
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const factIds = new Set<string>();
  const sessions = [...q.haystack_sessions.entries()];
  const retainOne = async ([i, session]: (typeof sessions)[number]) => {
    const out = await withRetry(() => deps.engine.retain(scope, SYSTEM, {
      items: [
        {
          // The `has_answer` markers are the benchmark's labels — never shown to the system under test.
          content: JSON.stringify(session.map((t) => ({ role: t.role, content: t.content }))),
          eventDate: parseLmeDate(q.haystack_dates[i]!),
          documentId: q.haystack_session_ids[i]!,
          context: "a conversation between the user and an AI assistant",
          source: "conversation",
        },
      ],
    }), { delayMs: deps.retryDelayMs });
    usage.inputTokens += out.usage.inputTokens;
    usage.outputTokens += out.usage.outputTokens;
    for (const item of out.items) for (const id of item.factIds) factIds.add(id);
  };
  // Sessions are independent documents: retaining several at once changes nothing but the wall clock.
  await Promise.all(
    Array.from({ length: Math.max(1, deps.sessionConcurrency ?? 1) }, async () => {
      for (let next = sessions.shift(); next; next = sessions.shift()) await retainOne(next);
    }),
  );
  const consolidate = deps.settle ? await deps.settle(scope) : { inputTokens: 0, outputTokens: 0 };
  // Observations are this tenant's too: a probe from another tenant must not return them either.
  const derived = await deps.engine.recall(scope, VIEWER, { query: q.question, types: ["observation"], maxTokens: 100_000, include: { entities: null } }).catch(() => ({ results: [] }));
  for (const o of derived.results) factIds.add(o.id);
  return { factIds, usage, consolidate, ms: now() - started };
}

/** Ask one question in its tenant, judge it, and probe for leakage from another tenant. */
export async function askAndJudge(
  deps: EvalDeps,
  q: LmeQuestion,
  ingested: Ingested,
  probeScope: MemoryScope,
): Promise<QuestionResult> {
  const now = deps.now ?? Date.now;
  const questionDate = parseLmeDate(q.question_date);
  const t0 = now();
  const r = deps.recall ?? {};
  const recalled = await deps.engine.recall(scopeFor(q.question_id), VIEWER, {
    query: q.question,
    queryTimestamp: questionDate.toISOString(),
    budget: r.budget ?? "mid",
    maxTokens: r.maxTokens ?? 4096,
    include: { entities: null, ...(r.chunks ? { chunks: { maxTokens: r.chunkTokens ?? 4096 } } : {}) },
    ...(r.preferObservations !== undefined ? { preferObservations: r.preferObservations } : {}),
  });
  const recallMs = now() - t0;

  const memories = (r.order === "time" ? chronological(recalled.results) : recalled.results).map(memoryLine);
  const abstention = isAbstention(q);
  // A model call that fails costs this ONE question (recorded, scored wrong),
  // never the run — every other question's ingestion has already been paid for.
  let error: string | undefined;
  const none: { text: string; usage: Usage } = { text: "", usage: { inputTokens: 0, outputTokens: 0 } };
  const sources = Object.values(recalled.chunks ?? {}).map((c) => c.text);
  const answer = await deps.answer({ question: q.question, questionDate, memories, sources, scope: scopeFor(q.question_id) }).catch((err: unknown) => {
    error = `answer: ${err instanceof Error ? err.message : String(err)}`;
    return none;
  });
  const noVote = { correct: false, replies: [] as string[], usage: none.usage };
  const verdict = error
    ? noVote
    : await judgeByVote(deps.judge, judgePrompt(q.question_type, q.question, q.answer, answer.text, abstention)).catch((err: unknown) => {
        error = `judge: ${err instanceof Error ? err.message : String(err)}`;
        return noVote;
      });

  // The leakage probe: the same question from someone else's tenant.
  // Every row it can reach, covered facts included: a leak is counted per row.
  const probe = await deps.engine.recall(probeScope, VIEWER, { query: q.question, preferObservations: false, include: { entities: null } }).catch(() => ({ results: [] }));
  const leaked = probe.results.filter((f) => ingested.factIds.has(f.id)).length;

  const evidence = new Set(q.answer_session_ids);
  return {
    questionId: q.question_id,
    type: q.question_type,
    abstention,
    hypothesis: answer.text,
    correct: error ? false : verdict.correct,
    ...(error ? { error: error.slice(0, 500) } : {}),
    evidenceRecalled: recalled.results.some((f) => f.documentId !== null && evidence.has(f.documentId)),
    leaked,
    recalled: recalled.results.length,
    factsRetained: ingested.factIds.size,
    usage: { extract: ingested.usage, consolidate: ingested.consolidate, answer: answer.usage, judge: verdict.usage },
    latencyMs: { retain: ingested.ms, recall: recallMs },
  };
}

const pct = (xs: readonly boolean[]) => (xs.length === 0 ? null : Math.round((xs.filter(Boolean).length / xs.length) * 1000) / 10);
const quantile = (xs: readonly number[], p: number) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
};

export interface Summary {
  questions: number;
  accuracy: number | null;
  byType: Record<string, { n: number; accuracy: number | null }>;
  abstention: { n: number; accuracy: number | null };
  evidenceRecall: number | null;
  /** The gate: must be 0. */
  leakedFacts: number;
  /** Questions whose answer or judge call failed (scored wrong). */
  errors: number;
  tokens: { extract: Usage; consolidate: Usage; answer: Usage; judge: Usage };
  latencyMs: { retainP50: number | null; retainP95: number | null; recallP50: number | null; recallP95: number | null };
}

export function summarize(results: readonly QuestionResult[]): Summary {
  const sum = (pick: (r: QuestionResult) => Usage): Usage => ({
    inputTokens: results.reduce((a, r) => a + pick(r).inputTokens, 0),
    outputTokens: results.reduce((a, r) => a + pick(r).outputTokens, 0),
  });
  const byType: Summary["byType"] = {};
  for (const r of results.filter((x) => !x.abstention)) {
    const t = (byType[r.type] ??= { n: 0, accuracy: null });
    t.n++;
  }
  for (const type of Object.keys(byType)) {
    byType[type]!.accuracy = pct(results.filter((r) => !r.abstention && r.type === type).map((r) => r.correct));
  }
  const abst = results.filter((r) => r.abstention);
  return {
    questions: results.length,
    accuracy: pct(results.map((r) => r.correct)),
    byType,
    abstention: { n: abst.length, accuracy: pct(abst.map((r) => r.correct)) },
    evidenceRecall: pct(results.filter((r) => !r.abstention).map((r) => r.evidenceRecalled)),
    leakedFacts: results.reduce((a, r) => a + r.leaked, 0),
    errors: results.filter((r) => r.error).length,
    tokens: {
      extract: sum((r) => r.usage.extract),
      consolidate: sum((r) => r.usage.consolidate),
      answer: sum((r) => r.usage.answer),
      judge: sum((r) => r.usage.judge),
    },
    latencyMs: {
      retainP50: quantile(results.map((r) => r.latencyMs.retain), 0.5),
      retainP95: quantile(results.map((r) => r.latencyMs.retain), 0.95),
      recallP50: quantile(results.map((r) => r.latencyMs.recall), 0.5),
      recallP95: quantile(results.map((r) => r.latencyMs.recall), 0.95),
    },
  };
}

/** Run a set: ingest every question first (so each tenant exists), then ask, judge and probe. */
export async function runSet(deps: EvalDeps, questions: readonly LmeQuestion[], onResult?: (r: QuestionResult) => void): Promise<QuestionResult[]> {
  const ingested = new Map<string, Ingested>();
  const queue = [...questions];
  const worker = async () => {
    for (let q = queue.shift(); q; q = queue.shift()) {
      const cached = deps.cache?.get(q.question_id);
      const got = cached ?? (await ingest(deps, q));
      if (!cached) deps.cache?.put(q.question_id, got);
      ingested.set(q.question_id, got);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, deps.ingestConcurrency ?? 1) }, worker));
  const results: QuestionResult[] = [];
  for (const [i, q] of questions.entries()) {
    // Probe from the NEXT question's tenant (wrapping): a real, populated, other tenant.
    const other = questions[(i + 1) % questions.length]!;
    const probe = other.question_id === q.question_id ? { tenantId: "eval:empty-probe", bankId: "main" } : scopeFor(other.question_id);
    const r = await askAndJudge(deps, q, ingested.get(q.question_id)!, probe);
    results.push(r);
    onResult?.(r);
  }
  return results;
}
