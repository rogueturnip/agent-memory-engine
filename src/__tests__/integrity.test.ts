import { PGlite } from "@electric-sql/pglite";
import { btree_gin } from "@electric-sql/pglite/contrib/btree_gin";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { vector } from "@electric-sql/pglite-pgvector";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withScope } from "../db";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { canonical, createChain } from "../integrity";
import { MIGRATIONS } from "../migrations";
import { SYSTEM, type MemoryScope, type Viewer } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";

/**
 * The hash chain (issue #7, part 3): a change made around the engine, even by a superuser with
 * triggers off, shows in `integrity.verify`. Tampering here goes through `db.fixture`, which runs
 * as the superuser with every trigger off: the strongest position short of rewriting the chain.
 */

let db: TestDatabase;
let engine: MemoryEngine;
let keyed: MemoryEngine;
let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:ic${++n}`, bankId: "main" });
const ana: Viewer = { userId: "u-ana", audiences: [] };

/** Each line said is one fact. */
const extractor = scriptedAgent((call) => {
  const said = /Content:\n([\s\S]*)$/.exec(call.user.join("\n"))?.[1] ?? "";
  return JSON.stringify({ facts: said.split("\n").filter((l) => l.trim()).map((what) => ({ what: what.trim(), fact_type: "world", entities: [] })) });
});
const make = (integrity?: { key: string }) =>
  createMemoryEngine({ pool: db.pool, jobs: { enqueue: async () => undefined }, models: { extractor: extractor.model }, embed: hashEmbedder(TEST_DIMENSIONS), ...(integrity ? { integrity } : {}) });

async function said(e: MemoryEngine, scope: MemoryScope, content: string, documentId?: string) {
  return (await e.retain(scope, SYSTEM, { items: [{ content, ...(documentId ? { documentId } : {}) }] })).items[0]!.factIds;
}

beforeAll(async () => {
  db = await createTestDatabase();
  engine = make();
  keyed = make({ key: "a-key-only-the-host-holds" });
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("verify", () => {
  it("finds nothing wrong after everything the engine does: retain, correct, retract, revise, forget", async () => {
    const scope = fresh();
    const [fee] = await said(engine, scope, "The pool fee is $50.\nThe pool opens in May.");
    await engine.curation.correct(scope, { actor: SYSTEM }, fee!, "The pool fee is $40.");
    const [code] = await said(engine, scope, "The gate code is 1234.");
    await engine.curation.retract(scope, { actor: SYSTEM }, code!, "That was the old code.");
    await said(engine, scope, "Plan A.", "plans");
    await said(engine, scope, "Plan B.", "plans");
    await engine.documents.forget(scope, ["plans"]);
    await engine.retain(scope, ana, { items: [{ content: "My locker is 12.", visibility: { level: "private", ownerUserId: "u-ana" } }] });
    await engine.people.forget("u-ana");

    const report = await engine.integrity.verify(scope);
    expect(report).toMatchObject({ ok: true, sealed: true, broken: null, changed: [], missing: [], unchained: [], unsealed: 0, needsKey: false });
    expect(report.facts).toBe(4); // the $50 fee (now history), May, the $40 fee, the gate code (retracted)
    expect(report.forgotten).toHaveLength(3); // Plan A, Plan B, the locker
    expect(report.head?.seq).toBe(report.entries);
    // A tombstone holds a hash and an id, never a word of what was forgotten.
    const words = await db.superuser<{ row: string }>(`SELECT row_to_json(c)::text AS row FROM memory.memory_chain c WHERE tenant_id = $1`, [scope.tenantId]);
    expect(words.map((w) => w.row).join(" ")).not.toMatch(/locker|Plan|pool|gate/i);
  });

  it("shows a fact edited with triggers off, and a status put back", async () => {
    const scope = fresh();
    const [a, b] = await said(engine, scope, "The gate code is 1234.\nThe pool opens in May.");
    await engine.curation.retract(scope, { actor: SYSTEM }, b!, "Wrong.");
    await db.fixture(`UPDATE memory.memory_units SET text = 'The gate code is 0000.' WHERE id = $1`, [a]);
    await db.fixture(`UPDATE memory.memory_units SET status = 'active' WHERE id = $1`, [b]);
    const report = await engine.integrity.verify(scope);
    expect(report.ok).toBe(false);
    expect(report.changed).toEqual([
      { id: a, what: "content" },
      { id: b, what: "status" },
    ]);
  });

  it("shows a fact deleted around a forget path as missing, and one slipped in as unchained", async () => {
    const scope = fresh();
    const [gone] = await said(engine, scope, "The gate code is 1234.");
    await db.fixture(`DELETE FROM memory.memory_units WHERE id = $1`, [gone]);
    const [forged] = await db.fixture<{ id: string }>(
      `INSERT INTO memory.memory_units (tenant_id, bank_id, id, text, fact_type) VALUES ($1, 'main', gen_random_uuid(), 'The board approved a $10,000 payment.', 'world') RETURNING id::text AS id`,
      [scope.tenantId],
    );
    const report = await engine.integrity.verify(scope);
    expect(report).toMatchObject({ ok: false, missing: [gone], unchained: [forged!.id] });
    // Sealing a sealed bank adds nothing: it would bless the forged fact.
    expect(await engine.integrity.seal(scope)).toEqual({ sealed: 0 });
    expect((await engine.integrity.verify(scope)).unchained).toEqual([forged!.id]);
  });

  it("shows an edited entry as a broken chain, from that entry on", async () => {
    const scope = fresh();
    await said(engine, scope, "One.\nTwo.\nThree.");
    await db.fixture(`UPDATE memory.memory_chain SET content_hash = 'x' WHERE tenant_id = $1 AND seq = 2`, [scope.tenantId]);
    expect((await engine.integrity.verify(scope)).broken).toBe(2);
  });

  it("a forged entry cannot pass without the key, even with a correctly computed plain hash", async () => {
    const scope = fresh();
    await said(keyed, scope, "The gate code is 1234.");
    expect((await keyed.integrity.verify(scope)).ok).toBe(true);
    // A tamperer with full database access writes a fact and a chain entry that follows the rules,
    // with the only hash they can compute: plain SHA-256.
    const [f] = await db.fixture<Record<string, unknown>>(
      `INSERT INTO memory.memory_units (tenant_id, bank_id, id, text, fact_type) VALUES ($1, 'main', gen_random_uuid(), 'Forged.', 'world') RETURNING id::text AS id, *`,
      [scope.tenantId],
    );
    const plain = createChain();
    const [last] = await db.superuser<{ seq: string; hash: string }>(`SELECT seq::text AS seq, hash FROM memory.memory_chain c WHERE tenant_id = $1 ORDER BY c.seq DESC LIMIT 1`, [scope.tenantId]);
    const seq = Number(last!.seq) + 1;
    const at = new Date().toISOString();
    const content = plain.digest(canonical(f!));
    for (const asKeyed of [false, true]) {
      const hash = plain.digest([last!.hash, seq, "insert", f!["id"], content, asKeyed, at].join("\n"));
      await db.fixture(`DELETE FROM memory.memory_chain WHERE tenant_id = $1 AND seq = $2`, [scope.tenantId, seq]);
      await db.fixture(`INSERT INTO memory.memory_chain (tenant_id, bank_id, seq, unit_id, kind, content_hash, keyed, hash, at) VALUES ($1, 'main', $2, $3, 'insert', $4, $5, $6, $7)`, [
        scope.tenantId,
        seq,
        f!["id"],
        content,
        asKeyed,
        hash,
        at,
      ]);
      expect((await keyed.integrity.verify(scope)).broken).toBe(seq);
    }
    // Without the key, the keyed chain cannot be checked at all, and says so.
    expect((await engine.integrity.verify(scope)).needsKey).toBe(true);
  });
});

describe("the chain table", () => {
  it("refuses any change and any delete outside deleting the bank, even for a superuser", async () => {
    const scope = fresh();
    await said(engine, scope, "One.");
    const asEngine = withScope(db.pool, scope, SYSTEM, (tx) => tx.query(`UPDATE memory.memory_chain SET hash = 'x' WHERE tenant_id = $1`, [scope.tenantId]));
    // The engine's role has no UPDATE on the chain at all; the trigger is the second lock.
    await expect(asEngine).rejects.toThrow(/permission denied|append-only/);
    await expect(db.superuser(`DELETE FROM memory.memory_chain WHERE tenant_id = $1`, [scope.tenantId])).rejects.toThrow(/append-only/);
    await engine.banks.delete(scope);
    expect(await db.superuser(`SELECT 1 FROM memory.memory_chain WHERE tenant_id = $1`, [scope.tenantId])).toEqual([]);
  });

  it("two retains into one bank at once never fork the chain", async () => {
    const scope = fresh();
    await Promise.all([said(engine, scope, "One.\nTwo."), said(engine, scope, "Three."), said(engine, scope, "Four.\nFive.")]);
    expect(await engine.integrity.verify(scope)).toMatchObject({ ok: true, entries: 5, facts: 5 });
  });
});

describe("banks from before 0.3.0", () => {
  it("migration 12 marks existing banks unsealed; seal chains their facts once; a sealed bank stays sealed", async () => {
    const pg = await PGlite.create({ extensions: { vector, pg_trgm, btree_gin } });
    try {
      const upTo = MIGRATIONS.findIndex((m) => m.id === "0012_integrity_chain");
      for (const m of MIGRATIONS.slice(0, upTo)) await pg.exec(m.render({ dimensions: TEST_DIMENSIONS }));
      await pg.exec(`INSERT INTO memory.memory_banks (tenant_id, bank_id) VALUES ('org:old', 'main')`);
      await pg.exec(MIGRATIONS[upTo]!.render({ dimensions: TEST_DIMENSIONS }));
      await pg.exec(MIGRATIONS[upTo]!.render({ dimensions: TEST_DIMENSIONS })); // safe to run again
      await pg.exec(`INSERT INTO memory.memory_banks (tenant_id, bank_id) VALUES ('org:new', 'main')`);
      const banks = await pg.query(`SELECT tenant_id, integrity FROM memory.memory_banks ORDER BY tenant_id`);
      expect(banks.rows).toEqual([
        { tenant_id: "org:new", integrity: "sealed" },
        { tenant_id: "org:old", integrity: "unsealed" },
      ]);
      await pg.exec(`UPDATE memory.memory_banks SET integrity = 'sealed' WHERE tenant_id = 'org:old'`);
      await expect(pg.exec(`UPDATE memory.memory_banks SET integrity = 'unsealed' WHERE tenant_id = 'org:old'`)).rejects.toThrow(/stays sealed/);
    } finally {
      await pg.close();
    }
  }, 60_000); // builds a database from every migration: slow on a busy machine

  it("an unsealed bank reports its facts unsealed, not tampered, until seal runs", async () => {
    const scope = fresh();
    await said(engine, scope, "Old one.\nOld two.");
    // As a bank from before 0.3.0 looks: facts, no chain.
    await db.fixture(`DELETE FROM memory.memory_chain WHERE tenant_id = $1`, [scope.tenantId]);
    await db.fixture(`UPDATE memory.memory_banks SET integrity = 'unsealed' WHERE tenant_id = $1`, [scope.tenantId]);
    expect(await engine.integrity.verify(scope)).toMatchObject({ ok: false, sealed: false, unsealed: 2, unchained: [], missing: [] });
    expect(await engine.integrity.seal(scope)).toEqual({ sealed: 2 });
    expect(await engine.integrity.verify(scope)).toMatchObject({ ok: true, sealed: true, unsealed: 0 });
    expect(await engine.integrity.seal(scope)).toEqual({ sealed: 0 });
  });
});
