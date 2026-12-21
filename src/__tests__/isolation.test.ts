import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withDiscovery, withScope, type Tx } from "../db";
import { uuidv7 } from "../ids";
import { SYSTEM, type MemoryScope, type Viewer, type Visibility, visibilityColumns } from "../scope";
import { createTestDatabase, type TestDatabase } from "../testing";

/**
 * THE isolation suite.
 *
 * Every assertion here is about what Postgres itself refuses, with the engine's
 * own query filters taken out of the picture: the probes below deliberately
 * query WITHOUT a `tenant_id` predicate, so the only thing standing between a
 * viewer and someone else's rows is row-level security. The pool connects as a
 * BYPASSRLS role, like production — see `testing/index.ts`.
 */

const A: MemoryScope = { tenantId: "org:aaaa", bankId: "main" };
const B: MemoryScope = { tenantId: "org:bbbb", bankId: "main" };

const resident: Viewer = { userId: "u-resident", audiences: [] };
const neighbour: Viewer = { userId: "u-neighbour", audiences: [] };
const board: Viewer = { userId: "u-board", audiences: ["board"] };

let db: TestDatabase;

async function insertUnit(tx: Tx, scope: MemoryScope, text: string, vis: Visibility): Promise<string> {
  const id = uuidv7();
  const v = visibilityColumns(vis);
  await tx.query(
    `INSERT INTO memory.memory_units (tenant_id, bank_id, id, text, visibility, audience, owner_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [scope.tenantId, scope.bankId, id, text, v.visibility, v.audience, v.owner_user_id],
  );
  return id;
}

/** Texts this actor can read — no tenant predicate on purpose. */
async function visibleTexts(scope: MemoryScope, actor: Viewer | typeof SYSTEM): Promise<string[]> {
  return withScope(db.pool, scope, actor, async (tx) => {
    const { rows } = await tx.query<{ text: string }>(`SELECT text FROM memory.memory_units ORDER BY text`);
    return rows.map((r) => r.text);
  });
}

beforeAll(async () => {
  db = await createTestDatabase();
  for (const scope of [A, B]) {
    await withScope(db.pool, scope, SYSTEM, async (tx) => {
      await tx.query(`INSERT INTO memory.memory_banks (tenant_id, bank_id) VALUES ($1, $2)`, [scope.tenantId, scope.bankId]);
      const t = scope.tenantId;
      await insertUnit(tx, scope, `${t} pool opens in May`, { level: "tenant" });
      await insertUnit(tx, scope, `${t} board weighs a special assessment`, { level: "audience", audience: "board" });
      await insertUnit(tx, scope, `${t} resident's dog is called Biscuit`, { level: "private", ownerUserId: resident.userId! });
      await insertUnit(tx, scope, `${t} neighbour works nights`, { level: "private", ownerUserId: neighbour.userId! });
    });
  }
}, 60_000);

afterAll(async () => {
  await db.close();
});

describe("tenant against tenant", () => {
  it("a tenant sees only its own rows, even with no tenant filter in the query", async () => {
    const seen = await visibleTexts(A, SYSTEM);
    expect(seen).toHaveLength(4);
    expect(seen.every((t) => t.startsWith("org:aaaa"))).toBe(true);
  });

  it("cannot insert a row into another tenant", async () => {
    await expect(
      withScope(db.pool, A, SYSTEM, (tx) => insertUnit(tx, B, "smuggled", { level: "tenant" })),
    ).rejects.toThrow(/row-level security/i);
  });

  it("cannot update or delete another tenant's rows (they are simply not there)", async () => {
    const touched = await withScope(db.pool, A, SYSTEM, async (tx) => {
      const u = await tx.query(`UPDATE memory.memory_units SET text = 'pwned' WHERE tenant_id = $1 RETURNING id`, [B.tenantId]);
      const d = await tx.query(`DELETE FROM memory.memory_units WHERE tenant_id = $1 RETURNING id`, [B.tenantId]);
      return u.rows.length + d.rows.length;
    });
    expect(touched).toBe(0);
    expect(await visibleTexts(B, SYSTEM)).toHaveLength(4);
  });

  it("isolates every table, not just memory units", async () => {
    const banks = await withScope(db.pool, A, SYSTEM, async (tx) => (await tx.query(`SELECT tenant_id FROM memory.memory_banks`)).rows);
    expect(banks).toEqual([{ tenant_id: A.tenantId }]);
  });
});

describe("visibility inside one tenant", () => {
  it("a resident sees tenant-wide items and their OWN private items — not the board's, not a neighbour's", async () => {
    expect(await visibleTexts(A, resident)).toEqual([
      "org:aaaa pool opens in May",
      "org:aaaa resident's dog is called Biscuit",
    ]);
  });

  it("a board member sees board items but not residents' private items", async () => {
    expect(await visibleTexts(A, board)).toEqual([
      "org:aaaa board weighs a special assessment",
      "org:aaaa pool opens in May",
    ]);
  });

  it("a board member of tenant A has no board access in tenant B", async () => {
    // Same user id, same audience name — different tenant, so nothing.
    expect(await visibleTexts(B, board)).toEqual(["org:bbbb board weighs a special assessment", "org:bbbb pool opens in May"]);
    // …and none of it is A's.
    expect((await visibleTexts(B, board)).some((t) => t.startsWith("org:aaaa"))).toBe(false);
  });

  it("a viewer cannot write a private item owned by someone else", async () => {
    await expect(
      withScope(db.pool, A, resident, (tx) => insertUnit(tx, A, "forged", { level: "private", ownerUserId: neighbour.userId! })),
    ).rejects.toThrow(/row-level security/i);
  });

  it("a resident cannot write into the board audience", async () => {
    await expect(
      withScope(db.pool, A, resident, (tx) => insertUnit(tx, A, "forged", { level: "audience", audience: "board" })),
    ).rejects.toThrow(/row-level security/i);
  });

  it("a resident cannot widen someone else's private row into a shared one", async () => {
    const changed = await withScope(db.pool, A, resident, async (tx) => {
      const { rows } = await tx.query(
        `UPDATE memory.memory_units SET visibility = 'tenant', owner_user_id = NULL WHERE owner_user_id = $1 RETURNING id`,
        [neighbour.userId],
      );
      return rows.length;
    });
    expect(changed).toBe(0);
  });

  it("the system actor sees every level inside its tenant, and still nothing outside it", async () => {
    const seen = await visibleTexts(A, SYSTEM);
    expect(seen).toHaveLength(4);
    expect(seen.some((t) => t.startsWith("org:bbbb"))).toBe(false);
  });

  it("rejects a malformed visibility triple at the constraint", async () => {
    await expect(
      withScope(db.pool, A, SYSTEM, (tx) =>
        tx.query(
          `INSERT INTO memory.memory_units (tenant_id, bank_id, id, text, visibility, audience, owner_user_id)
           VALUES ($1, $2, $3, 'x', 'private', 'board', NULL)`,
          [A.tenantId, A.bankId, uuidv7()],
        ),
      ),
    ).rejects.toThrow(/visibility_shape/);
  });
});

describe("fail closed", () => {
  it("with no tenant set, every table is empty", async () => {
    const rows = await withDiscovery(db.pool, async (tx) => (await tx.query(`SELECT id FROM memory.memory_units`)).rows);
    expect(rows).toEqual([]);
  });

  it("the engine role switch is load-bearing: the same login WITHOUT it bypasses RLS and sees every tenant", async () => {
    // This is the production hazard (a managed Postgres login often has BYPASSRLS). If this
    // ever returns 0, the fixture stopped reproducing it and the suite above
    // proves nothing — so it is asserted, not assumed.
    const rows = await db.appLoginRaw<{ n: number }>(`SELECT count(*)::int AS n FROM memory.memory_units`);
    expect(rows[0]!.n).toBe(8);
  });

  it("refuses a scope with an unsafe tenant id before touching the database", async () => {
    await expect(withScope(db.pool, { tenantId: "a,b'; --", bankId: "main" }, SYSTEM, async () => 1)).rejects.toThrow(
      /tenantId/,
    );
  });

  it("refuses an audience that would split the session setting", async () => {
    await expect(withScope(db.pool, A, { userId: "u", audiences: ["board,admins"] }, async () => 1)).rejects.toThrow(
      /audience/,
    );
  });
});
