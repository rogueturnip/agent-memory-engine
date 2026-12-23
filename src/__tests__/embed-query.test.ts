import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine } from "../engine";
import { SYSTEM } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";

/**
 * Embedding models such as EmbeddingGemma and Qwen3-Embedding want a search query marked apart from
 * the text it is searched against. `embedQuery` is that seam: the question goes through it, stored
 * text through `embed`.
 */

const VIEWER = { userId: "u1", audiences: [] };

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await db.close();
});

function engineWith(withQuery: boolean) {
  const hash = hashEmbedder(TEST_DIMENSIONS);
  const stored: string[] = [];
  const queries: string[] = [];
  const engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async () => undefined },
    models: { extractor: scriptedAgent(() => "{}").model },
    embed: async (texts) => (stored.push(...texts), hash(texts)),
    ...(withQuery ? { embedQuery: async (q: string) => (queries.push(q), (await hash([q]))[0]!) } : {}),
  });
  return { engine, stored, queries };
}

describe("embedQuery", () => {
  it("embeds the question through embedQuery and the stored text through embed", async () => {
    const { engine, stored, queries } = engineWith(true);
    const scope = { tenantId: "org:q1", bankId: "main" };
    await engine.retain(scope, SYSTEM, { mode: "chunks", items: [{ content: "The pool opens at 6am." }] });
    const r = await engine.recall(scope, VIEWER, { query: "When does the pool open?" });
    expect(r.results.map((f) => f.text)).toContain("The pool opens at 6am.");
    expect(queries).toEqual(["When does the pool open?"]);
    expect(stored).toContain("The pool opens at 6am.");
    expect(stored).not.toContain("When does the pool open?");
  });

  it("without it, the question goes through embed as before", async () => {
    const { engine, stored } = engineWith(false);
    const scope = { tenantId: "org:q2", bankId: "main" };
    await engine.retain(scope, SYSTEM, { mode: "chunks", items: [{ content: "The gym opens at 5am." }] });
    await engine.recall(scope, VIEWER, { query: "When does the gym open?" });
    expect(stored).toContain("When does the gym open?");
  });
});
