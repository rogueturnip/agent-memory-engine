import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";

/**
 * A person's rights over their memory: export returns and
 * forget erases exactly what is private to them, in every tenant — and
 * nothing that belongs to the tenant or to someone else.
 */
let db: TestDatabase;
let engine: MemoryEngine;

const A = { tenantId: "org:rights-a", bankId: "main" };
const B = { tenantId: "household:rights-b", bankId: "main" };
const me = { userId: "u-me", audiences: [] as string[] };
const other = { userId: "u-other", audiences: [] as string[] };
const mine = (text: string) => ({ content: text, visibility: { level: "private" as const, ownerUserId: "u-me" } });

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async () => undefined },
    models: { extractor: scriptedAgent(() => "{}").model },
    embed: hashEmbedder(TEST_DIMENSIONS),
  });
  await engine.retain(A, me, { mode: "chunks", items: [mine("My dog is called Biscuit.")] });
  await engine.retain(B, me, { mode: "chunks", items: [mine("I take my coffee black.")] });
  await engine.retain(A, me, { mode: "chunks", items: [{ content: "I reported the broken pool gate." }] }); // shared
  await engine.retain(A, other, { mode: "chunks", items: [{ content: "Their cat is Mochi.", visibility: { level: "private", ownerUserId: "u-other" } }] });
}, 60_000);
afterAll(async () => {
  await db.close();
});

const texts = async (scope: typeof A) =>
  (await db.superuser<{ text: string }>(`SELECT text FROM memory.memory_units WHERE tenant_id = $1 ORDER BY text`, [scope.tenantId])).map((r) => r.text);

describe("export", () => {
  it("returns exactly my private memories, from every tenant I appear in", async () => {
    const out = await engine.people.export("u-me");
    expect(out.map((s) => [s.tenantId, s.facts.map((f) => f.text)]).sort()).toEqual([
      ["household:rights-b", ["I take my coffee black."]],
      ["org:rights-a", ["My dog is called Biscuit."]],
    ]);
  });

  it("never includes someone else's private memory", async () => {
    expect(JSON.stringify(await engine.people.export("u-me"))).not.toContain("Mochi");
  });
});

describe("forget", () => {
  it("erases my private memories everywhere, keeps what I shared and what is someone else's", async () => {
    const { id: queued } = await engine.retainLater(A, me, { items: [mine("My birthday is in March.")] });
    const out = await engine.people.forget("u-me");
    expect(out).toMatchObject({ scopes: 2, facts: 2, queuedRetainsErased: 1 });

    expect(await texts(A)).toEqual(["I reported the broken pool gate.", "Their cat is Mochi."]);
    expect(await texts(B)).toEqual([]);
    expect(await engine.people.export("u-me")).toEqual([]);

    // The queued retain is cancelled and its content gone: running it later writes nothing.
    const [op] = await db.superuser<{ status: string; payload: unknown }>(`SELECT status, payload FROM memory.memory_operations WHERE id = $1`, [queued]);
    expect(op!.status).toBe("cancelled");
    expect(JSON.stringify(op!.payload)).not.toContain("March");
    expect(await engine.operations.run(queued)).toBe("skipped");
    expect(await texts(A)).not.toContain("My birthday is in March.");
  });

  it("refuses an unsafe user id before touching the database", async () => {
    await expect(engine.people.forget("x'; drop")).rejects.toThrow(/not a valid id/);
  });
});
