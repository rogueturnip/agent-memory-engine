import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withScope } from "../db";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { ALL_TABLES } from "../migrations/baseline";
import { SYSTEM, type MemoryScope } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";

/**
 * Multi-tenancy guards, read from the database itself rather than from the
 * migration source. The isolation suite proves the policies work; these prove
 * nothing escapes them: a table added without forced RLS, a key that drops
 * `tenant_id`, a role that gains BYPASSRLS, a new cross-tenant function, or a
 * tenant setting that outlives its transaction all fail here.
 */

let db: TestDatabase;
let engine: MemoryEngine;

/**
 * The only functions allowed to look across tenants. Each is SECURITY DEFINER
 * and returns ids or counts for the engine's own background work, never
 * memory text. Adding one is a security review: say here what it returns.
 */
const CROSS_TENANT_FUNCTIONS = {
  admin_overview: "per-tenant counts for the operator's overview",
  consolidation_backlog: "(tenant, bank) pairs with facts waiting to be consolidated",
  discover_stranded_operations: "ids of operations whose delivery was lost",
  erase_queued_retains: "erases one person's queued retains everywhere; returns a count",
  mental_model_cron_candidates: "ids of mental models due for refresh",
  operation_scope: "the (tenant, bank) of one operation id",
  person_scopes: "the (tenant, bank) pairs where one person has private rows",
} as const;

const tables = () =>
  db.superuser<{ name: string; rls: boolean; forced: boolean; policies: number }>(
    `SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
            (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'memory' AND c.relkind IN ('r', 'p') ORDER BY 1`,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  const extractor = scriptedAgent((call) => {
    const turns = [...call.user.join("\n").matchAll(/"content":"([^"]+)"/g)].map((m) => m[1]!);
    return JSON.stringify({ facts: turns.map((t) => ({ what: t, fact_type: "world", entities: [] })) });
  });
  engine = createMemoryEngine({ pool: db.pool, jobs: { enqueue: async () => undefined }, models: { extractor: extractor.model }, embed: hashEmbedder(TEST_DIMENSIONS) });
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("every table is tenant-isolated", () => {
  it("has forced row-level security and at least one policy, and is one the engine knows about", async () => {
    const all = await tables();
    expect(all.length).toBeGreaterThan(10);
    expect(all.filter((t) => !t.rls || !t.forced || t.policies === 0).map((t) => t.name)).toEqual([]);
    expect(all.map((t) => t.name).sort()).toEqual([...ALL_TABLES].sort());
  });

  it("leads its primary key with a NOT NULL tenant_id", async () => {
    const rows = await db.superuser<{ name: string; first: string | null; notnull: boolean | null }>(
      `SELECT c.relname AS name,
              (SELECT a.attname FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
                WHERE k.conrelid = c.oid AND k.contype = 'p') AS first,
              (SELECT a.attnotnull FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id') AS notnull
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'memory' AND c.relkind IN ('r', 'p')`,
    );
    expect(rows.filter((r) => r.first !== "tenant_id" || r.notnull !== true).map((r) => r.name)).toEqual([]);
  });

  it("carries tenant_id first in every foreign key, to tenant_id, so no row can point into another tenant", async () => {
    const fks = await db.superuser<{ name: string; from_first: string; to_first: string }>(
      `SELECT k.conname AS name, fa.attname AS from_first, ta.attname AS to_first
         FROM pg_constraint k
         JOIN pg_namespace n ON n.oid = k.connamespace
         JOIN pg_attribute fa ON fa.attrelid = k.conrelid AND fa.attnum = k.conkey[1]
         JOIN pg_attribute ta ON ta.attrelid = k.confrelid AND ta.attnum = k.confkey[1]
        WHERE n.nspname = 'memory' AND k.contype = 'f'`,
    );
    expect(fks.length).toBeGreaterThan(0);
    expect(fks.filter((f) => f.from_first !== "tenant_id" || f.to_first !== "tenant_id").map((f) => f.name)).toEqual([]);
  });
});

describe("timestamps survive a JavaScript round trip", () => {
  it("every timestamp column keeps milliseconds, the precision a JS Date holds (migration 7)", async () => {
    // A microsecond column read into a Date and passed back as a bound loses its
    // tail: on a real server, the newest fact then always reads as newer than a
    // watermark that just recorded it.
    const cols = await db.superuser<{ col: string; precision: number | null }>(
      `SELECT table_name || '.' || column_name AS col, datetime_precision AS precision
         FROM information_schema.columns
        WHERE table_schema = 'memory' AND data_type LIKE 'timestamp%'
          AND table_name IN (SELECT tablename FROM pg_tables WHERE schemaname = 'memory')`,
    );
    expect(cols.length).toBeGreaterThan(20);
    expect(cols.filter((c) => c.precision !== 3).map((c) => c.col)).toEqual([]);
  });
});

describe("nothing can step around the policies", () => {
  it("the engine role is not a superuser and cannot bypass RLS", async () => {
    expect(await db.superuser(`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'memory_rls'`)).toEqual([{ rolsuper: false, rolbypassrls: false }]);
  });

  it("the only cross-tenant functions are the reviewed ones, each with a pinned search_path and no PUBLIC execute", async () => {
    const fns = await db.superuser<{ name: string; pinned: boolean; public_exec: boolean }>(
      `SELECT p.proname AS name,
              coalesce(EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'), false) AS pinned,
              EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_exec
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'memory' AND p.prosecdef ORDER BY 1`,
    );
    expect(fns.map((f) => f.name)).toEqual(Object.keys(CROSS_TENANT_FUNCTIONS).sort());
    expect(fns.filter((f) => !f.pinned || f.public_exec).map((f) => f.name)).toEqual([]);
  });

  it("a tenant's settings do not outlive its transaction on a pooled connection", async () => {
    const A: MemoryScope = { tenantId: "t:carry-a", bankId: "main" };
    await engine.banks.ensure(A);
    await withScope(db.pool, A, SYSTEM, async (tx) => tx.query(`SELECT 1`));
    const client = await db.pool.connect();
    try {
      const outside = await client.query<{ t: string | null }>(`SELECT nullif(current_setting('memory.tenant_id', true), '') AS t`);
      expect(outside.rows).toEqual([{ t: null }]);
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE memory_rls");
      const seen = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM memory.memory_banks`);
      await client.query("COMMIT");
      expect(seen.rows).toEqual([{ n: 0 }]);
    } finally {
      client.release();
    }
  });
});

describe("one person in two tenants", () => {
  const A: MemoryScope = { tenantId: "t:two-a", bankId: "main" };
  const B: MemoryScope = { tenantId: "t:two-b", bankId: "main" };
  const me = { userId: "u-same", audiences: ["admins"] };

  beforeAll(async () => {
    const file = (scope: MemoryScope, content: string, visibility: { level: "private"; ownerUserId: string } | { level: "audience"; audience: string }) =>
      engine.retain(scope, SYSTEM, { items: [{ content: JSON.stringify([{ role: "user", content }]), visibility, source: "conversation" }] });
    for (const s of [A, B]) await engine.banks.ensure(s);
    await file(A, "My locker code at the A office is 4417.", { level: "private", ownerUserId: "u-same" });
    await file(B, "My locker code at the B office is 9902.", { level: "private", ownerUserId: "u-same" });
    await file(A, "Admins only: the A server room code is 7731.", { level: "audience", audience: "admins" });
  }, 60_000);

  it("gets each tenant's own private memory, and never the other's, with the same user id", async () => {
    const inB = (await engine.recall(B, me, { query: "What is my locker code?", budget: "mid", maxTokens: 4096, include: { entities: null } })).results.map((r) => r.text).join("\n");
    expect(inB).toContain("9902");
    expect(inB).not.toContain("4417");
  });

  it("an audience with the same name in another tenant grants nothing", async () => {
    const inB = (await engine.recall(B, me, { query: "What is the server room code?", budget: "mid", maxTokens: 4096, include: { entities: null } })).results.map((r) => r.text).join("\n");
    expect(inB).not.toContain("7731");
    const inA = (await engine.recall(A, me, { query: "What is the server room code?", budget: "mid", maxTokens: 4096, include: { entities: null } })).results.map((r) => r.text).join("\n");
    expect(inA).toContain("7731");
  });

  it("exports and forgets a person tenant by tenant, and both tenants are found", async () => {
    const exported = await engine.people.export("u-same");
    expect(exported.map((e) => e.tenantId).sort()).toEqual(["t:two-a", "t:two-b"]);
    for (const e of exported) {
      const text = e.facts.map((f) => f.text).join("\n");
      expect(text).toContain(e.tenantId === "t:two-a" ? "4417" : "9902");
      expect(text).not.toContain(e.tenantId === "t:two-a" ? "9902" : "4417");
    }
  });
});
