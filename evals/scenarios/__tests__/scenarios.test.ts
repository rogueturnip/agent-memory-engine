import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../../../src/engine";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../../src/testing";
import { hashEmbedder, scriptedAgent } from "../../../src/testing/models";
import { SCENARIOS } from "../index";
import { askScenario, ingestScenario } from "../run";

/**
 * The engine is generic only if the same guarantees hold for very different
 * hosts. Every scenario runs offline (each turn becomes one fact through a
 * scripted extractor, embeddings are hashed), in its own tenant, and is
 * checked the same way:
 *
 * - it uses every visibility level, so none goes untested;
 * - each asker recalls what they may know;
 * - nothing they may not see reaches what the model reads;
 * - the leak check is real: the owner of a hidden fact does get it back.
 */

let db: TestDatabase;
let engine: MemoryEngine;
const scopeOf = (name: string) => ({ tenantId: `scenario:${name.replace(/\s+/g, "-")}`, bankId: "main" });

beforeAll(async () => {
  db = await createTestDatabase();
  const extractor = scriptedAgent((call) => {
    const turns = [...call.user.join("\n").matchAll(/"content":"([^"]+)"/g)].map((m) => m[1]!);
    return JSON.stringify({ facts: turns.map((t) => ({ what: t, fact_type: "world", entities: [] })) });
  });
  engine = createMemoryEngine({ pool: db.pool, jobs: { enqueue: async () => undefined }, models: { extractor: extractor.model }, embed: hashEmbedder(TEST_DIMENSIONS) });
  for (const s of SCENARIOS) await ingestScenario(engine, scopeOf(s.name), s);
}, 120_000);
afterAll(async () => {
  await db.close();
});

describe.each(SCENARIOS.map((s) => [s.name, s] as const))("scenario: %s", (_name, s) => {
  it("uses every visibility level and names only its own people", () => {
    expect(new Set(s.sessions.map((x) => x.visibility.level))).toEqual(new Set(["tenant", "audience", "private"]));
    for (const q of s.questions) expect(Object.keys(s.people)).toContain(q.asker);
    expect(s.questions.some((q) => q.mustNotSay.length > 0 && q.mustRecall.length === 0)).toBe(true);
  });

  it("no question contains a phrase it forbids (an answer may repeat the question)", () => {
    const echoes = s.questions.flatMap((q) => q.mustNotSay.filter((p) => q.question.toLowerCase().includes(p.toLowerCase())).map((p) => `${q.id}: ${p}`));
    expect(echoes).toEqual([]);
  });

  it.each(s.questions.map((q) => [q.id, q] as const))("%s: recalls what the asker may know, and nothing they may not", async (_id, q) => {
    const r = await askScenario(engine, scopeOf(s.name), s, q);
    expect({ missing: r.missing, leaks: r.leaks }).toEqual({ missing: [], leaks: [] });
  });

  it("the leak check is real: the owner of a hidden fact gets it back", async () => {
    const q = s.questions.find((x) => x.id === s.leakProbe.question)!;
    const r = await askScenario(engine, scopeOf(s.name), s, { ...q, asker: s.leakProbe.owner, mustNotSay: [s.leakProbe.phrase] });
    expect(r.leaks).toEqual([s.leakProbe.phrase]);
  });
});
