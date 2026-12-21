import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";
import { SYSTEM } from "../scope";

/**
 * Forgetting a SOURCE (src/documents.ts): a turn that quoted Gmail is erased
 * with everything derived from it — its facts, the observations they fed, the
 * names only it mentioned, a queued retain that would write it back — and
 * nothing else is touched. Real Postgres (PGlite), real RLS.
 */
let db: TestDatabase;
let engine: MemoryEngine;

const scope = { tenantId: "company:docs-forget", bankId: "main" };
const other = { tenantId: "company:docs-other", bankId: "main" };

async function units(tenantId: string) {
  return db.superuser<{ id: string; text: string; fact_type: string; document_id: string | null; consolidated_at: Date | null }>(
    `SELECT id, text, fact_type, document_id, consolidated_at FROM memory.memory_units WHERE tenant_id = $1 ORDER BY text`,
    [tenantId],
  );
}
const entityNames = async (tenantId: string) =>
  (await db.superuser<{ canonical_name: string }>(`SELECT canonical_name FROM memory.memory_entities WHERE tenant_id = $1 ORDER BY canonical_name`, [tenantId])).map((r) => r.canonical_name);

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async () => undefined },
    models: { extractor: scriptedAgent(() => "{}").model },
    embed: hashEmbedder(TEST_DIMENSIONS),
    config: { enableObservations: false },
  });
  // The Gmail turn, a plain turn that shares one name with it, and the same document id in another tenant.
  await engine.retain(scope, SYSTEM, {
    mode: "chunks",
    items: [{ content: "Dana Reyes emailed that the closing moved to Friday.", documentId: "turn:gmail", entities: [{ text: "Dana Reyes" }, { text: "Maple Street" }] }],
  });
  await engine.retain(scope, SYSTEM, { mode: "chunks", items: [{ content: "The listing on Maple Street went live.", documentId: "turn:plain", entities: [{ text: "Maple Street" }] }] });
  await engine.retain(other, SYSTEM, { mode: "chunks", items: [{ content: "Another tenant's turn.", documentId: "turn:gmail" }] });

  const all = await units(scope.tenantId);
  const gmail = all.find((u) => u.document_id === "turn:gmail")!.id;
  const plain = all.find((u) => u.document_id === "turn:plain")!.id;
  await db.superuser(`UPDATE memory.memory_units SET consolidated_at = now() WHERE tenant_id = $1`, [scope.tenantId]);
  // An observation built only from the Gmail fact, one built from both, and one from the plain fact alone.
  for (const [text, sources] of [
    ["Dana's closing is on Friday", [gmail]],
    ["Maple Street: closing Friday, listing live", [gmail, plain]],
    ["Maple Street listing is live", [plain]],
  ] as const) {
    await db.superuser(`INSERT INTO memory.memory_units (tenant_id, bank_id, id, text, fact_type, source_memory_ids) VALUES ($1, 'main', gen_random_uuid(), $2, 'observation', $3::uuid[])`, [
      scope.tenantId,
      text,
      sources,
    ]);
  }
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("documents.forget", () => {
  it("erases the document, its facts, every observation citing them and the names only it mentioned", async () => {
    // A retain of the same turn still queued: it must not write the turn back afterwards.
    const { id: queued } = await engine.retainLater(scope, SYSTEM, { items: [{ content: "Dana Reyes emailed again.", documentId: "turn:gmail" }] });

    const out = await engine.documents.forget(scope, ["turn:gmail"]);
    expect(out).toEqual({ documents: 1, facts: 1, observations: 2, entities: 1, queuedRetainsErased: 1, inFlight: 0 });

    const left = await units(scope.tenantId);
    expect(left.map((u) => u.text)).toEqual(["Maple Street listing is live", "The listing on Maple Street went live."]);
    // The plain fact fed a retired observation: it is re-queued so consolidation rebuilds what still holds.
    expect(left.find((u) => u.document_id === "turn:plain")!.consolidated_at).toBeNull();
    // "Dana Reyes" came only from the Gmail turn; "Maple Street" is still mentioned by the plain one.
    expect(await entityNames(scope.tenantId)).toEqual(["Maple Street"]);
    expect(await db.superuser(`SELECT 1 FROM memory.memory_documents WHERE tenant_id = $1 AND id = 'turn:gmail'`, [scope.tenantId])).toEqual([]);
    expect(await db.superuser(`SELECT 1 FROM memory.memory_chunks WHERE tenant_id = $1 AND document_id = 'turn:gmail'`, [scope.tenantId])).toEqual([]);

    const [op] = await db.superuser<{ status: string; payload: unknown }>(`SELECT status, payload FROM memory.memory_operations WHERE id = $1`, [queued]);
    expect(op!.status).toBe("cancelled");
    expect(JSON.stringify(op!.payload)).not.toContain("Dana");
    expect(await engine.operations.run(queued)).toBe("skipped");
    expect((await units(scope.tenantId)).map((u) => u.text)).not.toContain("Dana Reyes emailed again.");
  });

  it("never reaches another tenant's document of the same id", async () => {
    expect((await units(other.tenantId)).map((u) => u.text)).toEqual(["Another tenant's turn."]);
  });

  it("is idempotent: forgetting what is already gone erases nothing", async () => {
    expect(await engine.documents.forget(scope, ["turn:gmail"])).toEqual({ documents: 0, facts: 0, observations: 0, entities: 0, queuedRetainsErased: 0, inFlight: 0 });
  });

  it("counts a retain of the document that is running right now, so the caller erases again later", async () => {
    const { id } = await engine.retainLater(scope, SYSTEM, { items: [{ content: "Still being written.", documentId: "turn:running" }] });
    await db.superuser(`UPDATE memory.memory_operations SET status = 'processing' WHERE id = $1`, [id]);
    expect((await engine.documents.forget(scope, ["turn:running"])).inFlight).toBe(1);
  });

  it("refuses malformed ids before touching the database", async () => {
    await expect(engine.documents.forget(scope, [""])).rejects.toThrow(/non-empty/);
  });
});

describe("a turn filed private to its asker (GA-4: Google data in a shared tenant)", () => {
  const company = { tenantId: "company:docs-private", bankId: "main" };
  const asker = { userId: "u-asker", audiences: [] };
  const colleague = { userId: "u-colleague", audiences: [] };
  const texts = (out: { results: { text: string }[] }) => out.results.map((r) => r.text).join(" | ");

  it("a colleague's recall never surfaces it; the asker's does", async () => {
    await engine.retain(company, asker, {
      mode: "chunks",
      items: [{ content: "Priya's offer letter says the inspection deadline is March 3.", documentId: "turn:gmail-private", visibility: { level: "private", ownerUserId: "u-asker" } }],
    });
    expect(texts(await engine.recall(company, colleague, { query: "Priya inspection deadline" }))).not.toContain("Priya");
    expect(texts(await engine.recall(company, asker, { query: "Priya inspection deadline" }))).toContain("Priya");
  });
});
