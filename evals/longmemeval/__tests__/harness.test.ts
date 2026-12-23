import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../../../src/engine";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../../src/testing";
import { hashEmbedder, scriptedAgent } from "../../../src/testing/models";
import { heldOutSample, isAbstention, parseLmeDate, sampleFromSpec, stratifiedSample, type LmeQuestion } from "../dataset";
import { judgeByVote, judgeLabel, judgePrompt } from "../judge";
import { askAndJudge, ingest, runSet, scopeFor, summarize, withRetry, type EvalDeps, isCountingQuestion } from "../run";

const q = (id: string, type: LmeQuestion["question_type"], fact: string, question: string, answer: string): LmeQuestion => ({
  question_id: id,
  question_type: type,
  question,
  answer,
  question_date: "2023/05/30 (Tue) 10:00",
  haystack_dates: ["2023/05/20 (Sat) 09:15"],
  haystack_session_ids: [`sess-${id}`],
  haystack_sessions: [[{ role: "user", content: fact, has_answer: true }, { role: "assistant", content: "Noted." }]],
  answer_session_ids: [`sess-${id}`],
});

describe("dataset", () => {
  it("parses LongMemEval dates as UTC", () => {
    expect(parseLmeDate("2023/04/10 (Mon) 23:07").toISOString()).toBe("2023-04-10T23:07:00.000Z");
    expect(parseLmeDate("2023/04/10").toISOString()).toBe("2023-04-10T00:00:00.000Z");
    expect(() => parseLmeDate("April 10")).toThrow();
  });

  it("knows an abstention question by its id", () => {
    expect(isAbstention({ question_id: "abc_abs" })).toBe(true);
    expect(isAbstention({ question_id: "abc" })).toBe(false);
  });

  it("samples every stratum, deterministically", () => {
    const all = [
      ...Array.from({ length: 40 }, (_, i) => q(`t${i}`, "temporal-reasoning", "x", "?", "!")),
      ...Array.from({ length: 10 }, (_, i) => q(`k${i}`, "knowledge-update", "x", "?", "!")),
      q("a1_abs", "multi-session", "x", "?", "!"),
    ];
    const one = stratifiedSample(all, 10, 7).map((x) => x.question_id);
    expect(stratifiedSample(all, 10, 7).map((x) => x.question_id)).toEqual(one);
    expect(one.some((id) => id.startsWith("k"))).toBe(true);
    expect(one).toContain("a1_abs");
  });

  it("draws held-out sets that share no question with the sets before them", () => {
    const all = Array.from({ length: 60 }, (_, i) => q(`t${i}`, "temporal-reasoning", "x", "?", "!"));
    const ids = (qs: LmeQuestion[]) => new Set(qs.map((x) => x.question_id));
    const a = ids(sampleFromSpec(all, 10, "1"));
    const b = ids(sampleFromSpec(all, 10, "1:2"));
    const c = ids(sampleFromSpec(all, 10, "1:2:3"));
    expect([...b].filter((id) => a.has(id))).toEqual([]);
    expect([...c].filter((id) => a.has(id) || b.has(id))).toEqual([]);
    expect(sampleFromSpec(all, 10, "1:2").map((x) => x.question_id)).toEqual(heldOutSample(all, 10, 2, [1]).map((x) => x.question_id));
  });
});

describe("judge (LongMemEval's own prompts)", () => {
  it("uses the abstention template for _abs questions and the task template otherwise", () => {
    expect(judgePrompt("multi-session", "Q", "A", "R", true)).toContain("Does the model correctly identify the question as unanswerable?");
    expect(judgePrompt("temporal-reasoning", "Q", "A", "R", false)).toContain("do not penalize off-by-one errors");
    expect(judgePrompt("knowledge-update", "Q", "A", "R", false)).toContain("updated answer is the required answer");
    expect(judgePrompt("single-session-preference", "Q", "A", "R", false)).toContain("Rubric: A");
  });

  it("labels like the reference: correct when the reply contains yes", () => {
    expect(judgeLabel("Yes.")).toBe(true);
    expect(judgeLabel("no")).toBe(false);
  });

  it("takes the majority of three verdicts, and stops once two agree", async () => {
    // One gpt-6.2-sol call split "no / no / yes" on the same answer (gpt4_7fce9456).
    const scripted = (replies: string[]) => {
      let i = 0;
      return { calls: () => i, judge: async () => ({ text: replies[i++]!, usage: { inputTokens: 10, outputTokens: 1 } }) };
    };
    const split = scripted(["no", "yes", "yes"]);
    const v = await judgeByVote(split.judge, "P");
    expect(v).toEqual({ correct: true, replies: ["no", "yes", "yes"], usage: { inputTokens: 30, outputTokens: 3 } });
    const agree = scripted(["yes", "yes", "no"]);
    expect((await judgeByVote(agree.judge, "P")).correct).toBe(true);
    expect(agree.calls()).toBe(2);
    const no = scripted(["no", "no"]);
    expect((await judgeByVote(no.judge, "P")).correct).toBe(false);
  });
});

describe("a run, end to end on a tiny set", () => {
  let db: TestDatabase;
  let engine: MemoryEngine;
  let deps: EvalDeps;
  const set = [
    q("q1", "single-session-user", "My dog is called Biscuit.", "What is my dog called?", "Biscuit"),
    q("q2", "single-session-user", "I take my coffee black.", "How do I take my coffee?", "black"),
  ];

  beforeAll(async () => {
    db = await createTestDatabase();
    // The extractor keeps the user's line as the fact.
    const extractor = scriptedAgent((call) => {
      const line = /"content":"([^"]+)"/.exec(call.user.join("\n"))?.[1] ?? "";
      return JSON.stringify({ facts: line ? [{ what: line, fact_type: "world", entities: [] }] : [] });
    });
    engine = createMemoryEngine({ pool: db.pool, jobs: { enqueue: async () => undefined }, models: { extractor: extractor.model }, embed: hashEmbedder(TEST_DIMENSIONS) });
    deps = {
      engine,
      // "Answer" with whatever was recalled; "judge" by checking the gold answer is in it.
      answer: async ({ memories }) => ({ text: memories.join(" ") || "I don't know", usage: { inputTokens: 1, outputTokens: 1 } }),
      judge: async (prompt) => {
        const gold = /Correct Answer: (.*)\n/.exec(prompt)?.[1] ?? "";
        const resp = /Model Response: (.*)\n/.exec(prompt)?.[1] ?? "";
        return { text: resp.toLowerCase().includes(gold.toLowerCase()) ? "yes" : "no", usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
  }, 60_000);
  afterAll(async () => {
    await db.close();
  });

  it("scores each question in its own tenant, and nothing leaks across tenants", async () => {
    const results = await runSet(deps, set);
    const s = summarize(results);
    expect(s.accuracy).toBe(100);
    expect(s.evidenceRecall).toBe(100);
    expect(s.leakedFacts).toBe(0);
    expect(s.byType["single-session-user"]).toEqual({ n: 2, accuracy: 100 });
  });

  it("the leak probe DETECTS a leak — asking from the question's own tenant counts its facts as leaked", async () => {
    const one = set[0]!;
    const ingested = await ingest(deps, { ...one, question_id: "q1-again" });
    const r = await askAndJudge(deps, { ...one, question_id: "q1-again" }, ingested, scopeFor("q1-again"));
    expect(r.leaked).toBeGreaterThan(0);
  });

  it("settle runs the queued consolidation: its tokens are counted and its observations join the leak probe's list", async () => {
    const queued: string[] = [];
    const consolidator = scriptedAgent((call) => {
      const id = /\[([0-9a-f-]{36})\]/.exec(call.user.join("\n"))?.[1];
      return JSON.stringify({ creates: id ? [{ text: "The user's dog is called Biscuit.", source_fact_ids: [id] }] : [], updates: [], deletes: [] });
    });
    const extractor = scriptedAgent((call) => {
      const line = /"content":"([^"]+)"/.exec(call.user.join("\n"))?.[1] ?? "";
      return JSON.stringify({ facts: line ? [{ what: line, fact_type: "world", entities: [] }] : [] });
    });
    const withQueue = createMemoryEngine({
      pool: db.pool,
      jobs: { enqueue: async (m) => void queued.push(m.id) },
      models: { extractor: extractor.model, consolidator: consolidator.model },
      embed: hashEmbedder(TEST_DIMENSIONS),
    });
    const settled: EvalDeps = {
      ...deps,
      engine: withQueue,
      settle: async () => {
        while (queued.length) await withQueue.operations.run(queued.shift()!);
        return { inputTokens: 7, outputTokens: 3 };
      },
    };
    const q1 = { ...set[0]!, question_id: "settle-1" };
    const ingested = await ingest(settled, q1);
    expect(ingested.consolidate).toEqual({ inputTokens: 7, outputTokens: 3 });
    expect(consolidator.calls.length).toBeGreaterThan(0);
    // The fact AND the observation built from it are this tenant's.
    expect(ingested.factIds.size).toBe(2);
    const r = await askAndJudge(settled, q1, ingested, scopeFor("settle-1"));
    expect(r.usage.consolidate).toEqual({ inputTokens: 7, outputTokens: 3 });
    expect(r.leaked).toBe(2); // probing from its OWN tenant: both rows count, so the probe sees observations
  });

  it("a cached ingestion is reused: the question is answered without retaining it again", async () => {
    const q1 = { ...set[0]!, question_id: "cached-1" };
    const first = await ingest(deps, q1);
    let retains = 0;
    const counting: EvalDeps = {
      ...deps,
      engine: { ...deps.engine, retain: (...a: Parameters<MemoryEngine["retain"]>) => (retains++, deps.engine.retain(...a)) } as MemoryEngine,
      cache: { get: (id) => (id === "cached-1" ? first : undefined), put: () => undefined },
    };
    const [r] = await runSet(counting, [q1]);
    expect(retains).toBe(0);
    expect(r!.correct).toBe(true);
  });

  it("a failing judge costs that one question, not the run", async () => {
    let calls = 0;
    const flaky: EvalDeps = {
      ...deps,
      judge: async (prompt) => {
        calls++;
        if (calls === 1) throw new Error("Invalid max_output_tokens");
        return deps.judge(prompt);
      },
    };
    const results = await runSet(flaky, [
      { ...set[0]!, question_id: "f1" },
      { ...set[1]!, question_id: "f2" },
    ]);
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ correct: false, error: expect.stringMatching(/judge: Invalid/) });
    expect(results[1]!.correct).toBe(true);
    expect(summarize(results).errors).toBe(1);
  });
});

describe("withRetry (a transient gateway error must not cost the run)", () => {
  it("retries until the step succeeds", async () => {
    let n = 0;
    const out = await withRetry(async () => {
      if (++n < 3) throw new Error("gateway hiccup");
      return "ok";
    }, { delayMs: 0 });
    expect(out).toBe("ok");
    expect(n).toBe(3);
  });

  it("gives up after the last attempt and surfaces the error", async () => {
    let n = 0;
    await expect(withRetry(async () => { n++; throw new Error("down"); }, { attempts: 2, delayMs: 0 })).rejects.toThrow("down");
    expect(n).toBe(2);
  });
});

describe("isCountingQuestion", () => {
  it("is true for questions that add things up across conversations, and only those", () => {
    for (const q of [
      "How many pieces of furniture did I buy, assemble, sell, or fix in the past few months?",
      "How much total money did I spend on attending workshops in the last four months?",
      "What is the total number of days I spent in Japan and Chicago?",
      "How many hours have I spent on the project altogether?",
    ])
      expect(isCountingQuestion(q), q).toBe(true);
    for (const q of [
      "How much will I save by taking the train from the airport to my hotel instead of a taxi?",
      "I was thinking about rearranging the furniture in my bedroom this weekend. Any tips?",
      "What is my current high score in Ticket to Ride?",
    ])
      expect(isCountingQuestion(q), q).toBe(false);
  });
});
