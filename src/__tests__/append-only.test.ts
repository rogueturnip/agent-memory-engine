import { PGlite } from "@electric-sql/pglite";
import { btree_gin } from "@electric-sql/pglite/contrib/btree_gin";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { vector } from "@electric-sql/pglite-pgvector";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withScope } from "../db";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { MIGRATIONS } from "../migrations";
import { SYSTEM, type MemoryScope, type Viewer } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";

/**
 * Facts are append-only (issue #7): what a fact says never changes, and it is deleted only by
 * forgetting. These tests go past the engine, straight to the database, because the rule is the
 * database's, not a convention the engine keeps.
 */

let db: TestDatabase;
let engine: MemoryEngine;
let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:ao${++n}`, bankId: "main" });
const member: Viewer = { userId: "u-m", audiences: [] };

/** Stores each line of what was said as one fact. */
const extractor = scriptedAgent((call) => {
  const said = /Content:\n([\s\S]*)$/.exec(call.user.join("\n"))?.[1] ?? "";
  return JSON.stringify({ facts: said.split("\n").filter((l) => l.trim()).map((what) => ({ what: what.trim(), fact_type: "world", entities: [] })) });
});

async function oneFact(scope: MemoryScope, text = "The gate code is 1234.") {
  const out = await engine.retain(scope, SYSTEM, { mode: "chunks", items: [{ content: text }] });
  return out.items[0]!.factIds[0]!;
}
const statuses = (scope: MemoryScope) =>
  db.superuser<{ text: string; status: string }>(`SELECT text, status FROM memory.memory_units WHERE tenant_id = $1 AND fact_type <> 'observation' ORDER BY id`, [scope.tenantId]);

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({ pool: db.pool, jobs: { enqueue: async () => undefined }, models: { extractor: extractor.model }, embed: hashEmbedder(TEST_DIMENSIONS) });
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("the trigger", () => {
  it("refuses a change to what a fact says, even from the engine's own role, and even from a superuser", async () => {
    const scope = fresh();
    const id = await oneFact(scope);
    const asEngine = withScope(db.pool, scope, SYSTEM, (tx) => tx.query(`UPDATE memory.memory_units SET text = 'The gate code is 0000.' WHERE id = $1`, [id]));
    await expect(asEngine).rejects.toThrow(/append-only: what it says cannot change/);
    await expect(db.superuser(`UPDATE memory.memory_units SET occurred_start = now() WHERE id = $1`, [id])).rejects.toThrow(/append-only/);
    await expect(db.superuser(`UPDATE memory.memory_units SET visibility = 'private', owner_user_id = 'u-x' WHERE id = $1`, [id])).rejects.toThrow(/append-only/);
    expect(await statuses(scope)).toEqual([{ text: "The gate code is 1234.", status: "active" }]);
  });

  it("lets the status move forward only", async () => {
    const scope = fresh();
    const id = await oneFact(scope);
    await db.superuser(`UPDATE memory.memory_units SET status = 'superseded' WHERE id = $1`, [id]);
    await expect(db.superuser(`UPDATE memory.memory_units SET status = 'active' WHERE id = $1`, [id])).rejects.toThrow(/only moves forward/);
    await expect(db.superuser(`UPDATE memory.memory_units SET status = 'retracted' WHERE id = $1`, [id])).rejects.toThrow(/only moves forward/);
  });

  it("keeps bookkeeping writable: consolidation marks, and the vector (re-embedding after a model change)", async () => {
    const scope = fresh();
    const id = await oneFact(scope);
    await withScope(db.pool, scope, SYSTEM, async (tx) => {
      await tx.query(`UPDATE memory.memory_units SET consolidated_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await tx.query(`UPDATE memory.memory_units SET embedding = embedding WHERE id = $1`, [id]);
    });
  });

  it("refuses a delete outside a forget path, and allows it inside one", async () => {
    const scope = fresh();
    const id = await oneFact(scope);
    const del = (opts = {}) => withScope(db.pool, scope, SYSTEM, (tx) => tx.query(`DELETE FROM memory.memory_units WHERE id = $1 RETURNING id`, [id]), opts);
    await expect(del()).rejects.toThrow(/deleted only by forgetting/);
    await expect(db.superuser(`DELETE FROM memory.memory_units WHERE id = $1`, [id])).rejects.toThrow(/deleted only by forgetting/);
    expect((await del({ forget: "person" })).rows).toHaveLength(1);
  });

  it("leaves observations writable: they are derived, and consolidation rewrites them", async () => {
    const scope = fresh();
    await oneFact(scope);
    const [obs] = await db.superuser<{ id: string }>(
      `INSERT INTO memory.memory_units (tenant_id, bank_id, id, text, fact_type) VALUES ($1, 'main', gen_random_uuid(), 'A code exists', 'observation') RETURNING id`,
      [scope.tenantId],
    );
    await db.superuser(`UPDATE memory.memory_units SET text = 'The gate has a code' WHERE id = $1`, [obs!.id]);
    await db.superuser(`DELETE FROM memory.memory_units WHERE id = $1`, [obs!.id]);
  });
});

describe("history", () => {
  it("a revised document supersedes its old facts and keeps them; reads show only what is current", async () => {
    const scope = fresh();
    await engine.retain(scope, SYSTEM, { items: [{ content: "I live in Boulder.", documentId: "chat-1" }] });
    await engine.retain(scope, SYSTEM, { items: [{ content: "I live in Boulder.\nI moved to Denver in March.", documentId: "chat-1" }] });
    expect(await statuses(scope)).toEqual([
      { text: "I live in Boulder.", status: "superseded" },
      { text: "I live in Boulder.", status: "active" },
      { text: "I moved to Denver in March.", status: "active" },
    ]);
    const [link] = await db.superuser<{ kind: string; document_id: string }>(`SELECT kind, document_id FROM memory.memory_supersessions WHERE tenant_id = $1`, [scope.tenantId]);
    expect(link).toEqual({ kind: "revised", document_id: "chat-1" });
    const now = await engine.recall(scope, member, { query: "where do I live" });
    expect(now.results.map((f) => f.status)).toEqual(now.results.map(() => undefined));
    expect(now.results).toHaveLength(2);
    const then = await engine.recall(scope, member, { query: "where do I live", include: { history: true } });
    expect(then.results.map((f) => f.status ?? "active").sort()).toEqual(["active", "active", "superseded"]);
  });

  it("forgetting a document or a person takes the history too", async () => {
    const scope = fresh();
    await engine.retain(scope, SYSTEM, { items: [{ content: "Plan A.", documentId: "doc-1" }] });
    await engine.retain(scope, SYSTEM, { items: [{ content: "Plan B.", documentId: "doc-1" }] });
    expect((await engine.documents.forget(scope, ["doc-1"])).facts).toBe(2);
    expect(await statuses(scope)).toEqual([]);

    const mine = { level: "private" as const, ownerUserId: "u-p" };
    await engine.retain(scope, { userId: "u-p", audiences: [] }, { items: [{ content: "My old number.", documentId: "p-1", visibility: mine }] });
    await engine.retain(scope, { userId: "u-p", audiences: [] }, { items: [{ content: "My new number.", documentId: "p-1", visibility: mine }] });
    expect((await engine.people.forget("u-p")).facts).toBe(2);
    expect(await statuses(scope)).toEqual([]);
    expect(await db.superuser(`SELECT 1 FROM memory.memory_supersessions WHERE tenant_id = $1`, [scope.tenantId])).toEqual([]);
  });

  it("a person's export includes what they used to say, marked", async () => {
    const scope = fresh();
    const mine = { level: "private" as const, ownerUserId: "u-e" };
    const me = { userId: "u-e", audiences: [] };
    await engine.retain(scope, me, { items: [{ content: "I drink coffee.", documentId: "e-1", visibility: mine }] });
    await engine.retain(scope, me, { items: [{ content: "I quit coffee.", documentId: "e-1", visibility: mine }] });
    const out = await engine.people.export("u-e");
    expect(out.flatMap((s) => s.facts).map((f) => [f.text, f.status])).toEqual([
      ["I drink coffee.", "superseded"],
      ["I quit coffee.", "active"],
    ]);
  });

  it("an exported bank carries its history, and the copy has the same", async () => {
    const from = fresh();
    const to = fresh();
    await engine.retain(from, SYSTEM, { items: [{ content: "Version one.", documentId: "d" }] });
    await engine.retain(from, SYSTEM, { items: [{ content: "Version two.", documentId: "d" }] });
    await engine.transfer.clone(from, to);
    expect(await statuses(to)).toEqual(await statuses(from));
    expect(await db.superuser(`SELECT kind FROM memory.memory_supersessions WHERE tenant_id = $1`, [to.tenantId])).toEqual([{ kind: "revised" }]);
  });

  it("an archive from before 0.3.0 brings its curation archive in as retracted facts", async () => {
    const from = fresh();
    const to = fresh();
    await oneFact(from, "Kept.");
    const archive = await engine.transfer.export(from);
    const gone = { ...archive.tables.memory_units![0]!, id: "01900000-0000-7000-8000-00000000abcd", text: "Taken out.", invalidation_reason: "wrong", invalidated_at: "2026-01-02T00:00:00Z", entity_ids: null, causal_links: [] };
    delete (gone as Record<string, unknown>)["status"];
    // As 0.2 exported it: version 1, no chain.
    const legacy = { ...archive, version: 1, chain: undefined, integrity: undefined, tables: { ...archive.tables, memory_supersessions: [], memory_units_invalidated: [gone] } };
    await expect(engine.transfer.import(to, legacy)).rejects.toThrow(/allowUnverified/);
    expect((await engine.transfer.import(to, legacy, { allowUnverified: true })).verified).toBe(false);
    // The archived fact's id is older than the kept one's: compare by text, not order.
    expect((await statuses(to)).sort((x, y) => x.text.localeCompare(y.text))).toEqual([
      { text: "Kept.", status: "active" },
      { text: "Taken out.", status: "retracted" },
    ]);
    expect(await db.superuser(`SELECT kind, statement FROM memory.memory_supersessions WHERE tenant_id = $1`, [to.tenantId])).toEqual([{ kind: "retracts", statement: "wrong" }]);
  });
});

describe("migration 11", () => {
  it("turns the curation archive's facts into retracted facts with the reason, and empties the archive", async () => {
    const pg = await PGlite.create({ extensions: { vector, pg_trgm, btree_gin } });
    try {
      const upTo = MIGRATIONS.findIndex((m) => m.id === "0011_append_only_facts");
      for (const m of MIGRATIONS.slice(0, upTo)) await pg.exec(m.render({ dimensions: TEST_DIMENSIONS }));
      await pg.exec(`
        INSERT INTO memory.memory_banks (tenant_id, bank_id) VALUES ('org:m', 'main');
        INSERT INTO memory.memory_units_invalidated (tenant_id, bank_id, id, text, fact_type, visibility, owner_user_id, invalidation_reason, invalidated_at)
          VALUES ('org:m', 'main', '01900000-0000-7000-8000-000000000001', 'An old fact', 'world', 'private', 'u-1', 'it was wrong', '2026-01-02T00:00:00Z');`);
      await pg.exec(MIGRATIONS[upTo]!.render({ dimensions: TEST_DIMENSIONS }));
      // Idempotent: a second run changes nothing.
      await pg.exec(MIGRATIONS[upTo]!.render({ dimensions: TEST_DIMENSIONS }));
      const units = await pg.query(`SELECT text, status, visibility, owner_user_id FROM memory.memory_units`);
      expect(units.rows).toEqual([{ text: "An old fact", status: "retracted", visibility: "private", owner_user_id: "u-1" }]);
      const why = await pg.query(`SELECT kind, statement, visibility FROM memory.memory_supersessions`);
      expect(why.rows).toEqual([{ kind: "retracts", statement: "it was wrong", visibility: "private" }]);
      expect((await pg.query(`SELECT count(*)::int AS n FROM memory.memory_units_invalidated`)).rows).toEqual([{ n: 0 }]);
      // Every migration is safe to run again, migration 10 (which alters the old archive) included.
      for (const m of MIGRATIONS.slice(1)) await pg.exec(m.render({ dimensions: TEST_DIMENSIONS }));
      const forced = await pg.query<{ relforcerowsecurity: boolean }>(`SELECT relforcerowsecurity FROM pg_class WHERE relname IN ('memory_units', 'memory_supersessions')`);
      expect(forced.rows.map((r) => r.relforcerowsecurity)).toEqual([true, true]);
    } finally {
      await pg.close();
    }
  }, 60_000); // builds a database from every migration: slow on a busy machine
});
