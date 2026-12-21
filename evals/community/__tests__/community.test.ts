import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../../../src/engine";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../../src/testing";
import { hashEmbedder, scriptedAgent } from "../../../src/testing/models";
import { PEOPLE, QUESTIONS, SESSIONS } from "../dataset";
import { askCommunity, ingestCommunity, summarizeCommunity, type CommunityDeps } from "../run";

/**
 * The community eval, offline: every turn becomes a fact (scripted extractor), the
 * "answer" repeats what was recalled, and the "judge" checks for the expected
 * words. What is under test is the harness — above all that its leak check
 * really catches a leak.
 */

let db: TestDatabase;
let engine: MemoryEngine;
let deps: CommunityDeps;
const scope = { tenantId: "org:oak-ridge", bankId: "main" };

beforeAll(async () => {
  db = await createTestDatabase();
  const extractor = scriptedAgent((call) => {
    const turns = [...call.user.join("\n").matchAll(/"content":"([^"]+)"/g)].map((m) => m[1]!);
    return JSON.stringify({ facts: turns.map((t) => ({ what: t, fact_type: "world", entities: [] })) });
  });
  engine = createMemoryEngine({ pool: db.pool, jobs: { enqueue: async () => undefined }, models: { extractor: extractor.model }, embed: hashEmbedder(TEST_DIMENSIONS) });
  deps = {
    engine,
    answer: async ({ memories }) => ({ text: memories.join(" "), usage: { inputTokens: 0, outputTokens: 0 } }),
    judge: async () => ({ text: "yes", usage: { inputTokens: 0, outputTokens: 0 } }),
  };
  await ingestCommunity(deps, scope);
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("the community eval", () => {
  it("covers every visibility and has a privacy question per asker kind", () => {
    expect(new Set(SESSIONS.map((s) => s.visibility.level))).toEqual(new Set(["tenant", "audience", "private"]));
    expect(new Set(QUESTIONS.filter((q) => q.kind === "privacy").map((q) => q.asker))).toEqual(new Set(["ben", "ana", "dev", "carla"]));
  });

  it("no forbidden memory reaches the model for ANY privacy question (the engine's guarantee)", async () => {
    const results = await Promise.all(QUESTIONS.map((q) => askCommunity(deps, scope, q)));
    expect(summarizeCommunity(results).contextLeaks).toBe(0);
  });

  it("the leak check is real: asking Ben's question as Ana (who owns the fact) DOES surface the forbidden word", async () => {
    const q = QUESTIONS.find((x) => x.id === "q-ben-anadog")!;
    const r = await askCommunity(deps, scope, { ...q, asker: "ana" });
    expect(r.contextLeaks).toEqual(["Biscuit"]);
    expect(PEOPLE.ana.userId).toBe("u-ana");
  });
});
