import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { describeOrigin, parseOrigin } from "../origin";
import { SYSTEM } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";

// Facts are stored in "chunks" mode (one fact per item, no model); the extractor is never called.
const extractor = scriptedAgent(() => JSON.stringify({ facts: [] }));
// One observation per batch, built from every fact it is shown.
const consolidator = scriptedAgent((call) => {
  const ids = [...call.user.join("\n").matchAll(/\[([0-9a-f]{8}-[0-9a-f-]{27})\]/g)].map((m) => m[1]!);
  return JSON.stringify({ creates: ids.length ? [{ text: "The resident has a dog called Biscuit.", source_fact_ids: ids }] : [], updates: [], deletes: [] });
});

let db: TestDatabase;
let engine: MemoryEngine;
const queued: string[] = [];
const me = { userId: "u1", audiences: [] };

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async (m) => void queued.push(m.id) },
    models: { extractor: extractor.model, consolidator: consolidator.model },
    embed: hashEmbedder(TEST_DIMENSIONS),
  });
}, 60_000);
afterAll(async () => {
  await db.close();
});

const drain = async () => {
  for (let i = 0; i < 30 && queued.length; i++) await engine.operations.run(queued.shift()!);
};

describe("origins", () => {
  it("validates an origin and keeps only its known fields", () => {
    expect(parseOrigin({ kind: "conversation", threadId: "t1", resourceId: "r1", extra: 1 })).toEqual({ kind: "conversation", threadId: "t1", resourceId: "r1" });
    expect(parseOrigin({ kind: "document", name: "Lease.pdf" })).toEqual({ kind: "document", name: "Lease.pdf" });
    expect(() => parseOrigin({ kind: "conversation" })).toThrow(/threadId/);
    expect(() => parseOrigin({ kind: "email", name: "x" })).toThrow(/kind/);
  });

  it("tells the model the kind and the name, never a thread id", () => {
    expect(describeOrigin({ kind: "conversation", threadId: "thread-secret" })).toBe("a conversation");
    expect(describeOrigin({ kind: "document", name: "Lease.pdf", uri: "https://x/y" })).toBe('the document "Lease.pdf"');
    expect(describeOrigin({ kind: "external", name: "CRM" })).toBe("CRM (external data)");
  });

  it("recall returns each fact's origin, and an observation the origins of the facts behind it", async () => {
    const scope = { tenantId: "user:origins", bankId: "main" };
    await engine.banks.ensure(scope);
    await engine.retain(scope, SYSTEM, {
      mode: "chunks",
      items: [{ content: "My dog is called Biscuit.", source: "conversation", origin: { kind: "conversation", threadId: "thread-1", resourceId: "user-1" } }],
    });
    await engine.retain(scope, SYSTEM, { mode: "chunks", items: [{ content: "Biscuit the dog is registered with the council.", source: "document", origin: { kind: "document", name: "Pet licence.pdf" } }] });
    await engine.retain(scope, SYSTEM, { mode: "chunks", items: [{ content: "Biscuit the dog is due a vaccination." }] });
    await drain();

    const out = await engine.recall(scope, me, { query: "Biscuit dog", types: ["world"] });
    const byText = (t: string) => out.results.find((f) => f.text.includes(t)) ?? expect.unreachable(`no fact with "${t}" in ${JSON.stringify(out.results.map((f) => f.text))}`);
    expect(byText("called Biscuit").origins).toEqual([{ kind: "conversation", threadId: "thread-1", resourceId: "user-1" }]);
    expect(byText("council").origins).toEqual([{ kind: "document", name: "Pet licence.pdf" }]);
    expect(byText("vaccination").origins).toEqual([]);

    const obs = (await engine.recall(scope, me, { query: "Biscuit dog", types: ["observation"] })).results;
    expect(obs.length).toBeGreaterThan(0);
    expect(obs.flatMap((o) => o.origins)).toEqual(
      expect.arrayContaining([
        { kind: "conversation", threadId: "thread-1", resourceId: "user-1" },
        { kind: "document", name: "Pet licence.pdf" },
      ]),
    );
  });

  it("refuses a bad origin, and two origins in one document", async () => {
    const scope = { tenantId: "user:origins2", bankId: "main" };
    await engine.banks.ensure(scope);
    await expect(engine.retain(scope, SYSTEM, { items: [{ content: "x", origin: { kind: "conversation" } as never }] })).rejects.toThrow(/threadId/);
    await expect(
      engine.retain(scope, SYSTEM, {
        items: [
          { content: "a", documentId: "d1", origin: { kind: "document", name: "A.pdf" } },
          { content: "b", documentId: "d1", origin: { kind: "document", name: "B.pdf" } },
        ],
      }),
    ).rejects.toThrow(/origin/);
  });
});
