import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deleteBank, ensureBank, getBank, getTenantOverrides, setTenantOverrides, updateBank } from "../banks";
import { DEFAULT_CONFIG, resolveConfig } from "../config";
import { withScope } from "../db";
import { uuidv7 } from "../ids";
import { SYSTEM, type MemoryScope } from "../scope";
import { createTestDatabase, type TestDatabase } from "../testing";

let db: TestDatabase;
const scope: MemoryScope = { tenantId: "household:h1", bankId: "main" };
const run = <T,>(fn: Parameters<typeof withScope<T>>[3]) => withScope(db.pool, scope, SYSTEM, fn);
/** Deleting a bank forgets what it holds: the only kind of transaction that may delete a fact. */
const forget = <T,>(fn: Parameters<typeof withScope<T>>[3]) => withScope(db.pool, scope, SYSTEM, fn, { forget: "bank" });

beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("banks", () => {
  it("ensureBank is idempotent and never overwrites an existing bank", async () => {
    const first = await run((tx) => ensureBank(tx, scope, { name: "Home" }));
    const second = await run((tx) => ensureBank(tx, scope, { name: "Other" }));
    expect(first.name).toBe("Home");
    expect(second.name).toBe("Home");
    expect(second.disposition).toEqual({ skepticism: 3, literalism: 3, empathy: 3 });
  });

  it("updates merge disposition and config; null removes a config override", async () => {
    await run((tx) => updateBank(tx, scope, { disposition: { empathy: 5 }, config: { retainChunkSize: 1500, enableObservations: false } }));
    const after = await run((tx) => updateBank(tx, scope, { config: { enableObservations: null } }));
    expect(after.disposition).toEqual({ skepticism: 3, literalism: 3, empathy: 5 });
    expect(after.config).toEqual({ retainChunkSize: 1500 });
  });

  it("rejects an unknown config key and leaves the bank unchanged", async () => {
    await expect(run((tx) => updateBank(tx, scope, { config: { nope: true } }))).rejects.toThrow(/unknown key/);
    expect((await run((tx) => getBank(tx, scope)))!.config).toEqual({ retainChunkSize: 1500 });
  });

  it("rejects a disposition trait outside 1-5", async () => {
    await expect(run((tx) => updateBank(tx, scope, { disposition: { skepticism: 9 } }))).rejects.toThrow();
  });

  it("resolves global → tenant → bank", async () => {
    await run((tx) => setTenantOverrides(tx, scope.tenantId, { retainChunkSize: 2500, enableAutoConsolidation: false }));
    const [tenant, bank] = await run(async (tx) => [await getTenantOverrides(tx, scope.tenantId), (await getBank(tx, scope))!] as const);
    const cfg = resolveConfig(DEFAULT_CONFIG, tenant, bank.config);
    expect(cfg.retainChunkSize).toBe(1500);
    expect(cfg.enableAutoConsolidation).toBe(false);
  });

  it("deleting a bank cascades to its contents", async () => {
    await run((tx) =>
      tx.query(`INSERT INTO memory.memory_units (tenant_id, bank_id, id, text) VALUES ($1, $2, $3, 'x')`, [
        scope.tenantId,
        scope.bankId,
        uuidv7(),
      ]),
    );
    expect(await forget((tx) => deleteBank(tx, scope))).toBe(true);
    const left = await db.superuser<{ n: number }>(`SELECT count(*)::int AS n FROM memory.memory_units WHERE tenant_id = $1`, [scope.tenantId]);
    expect(left[0]!.n).toBe(0);
  });

  it("deleting a bank also removes the rows no foreign key cascades to — observation history holds observation text", async () => {
    const other: MemoryScope = { tenantId: scope.tenantId, bankId: "other" };
    await run((tx) => ensureBank(tx, scope));
    await withScope(db.pool, other, SYSTEM, (tx) => ensureBank(tx, other));
    const seed = (s: MemoryScope) =>
      withScope(db.pool, s, SYSTEM, async (tx) => {
        const id = uuidv7();
        await tx.query(`INSERT INTO memory.memory_observation_history (tenant_id, bank_id, observation_id, content) VALUES ($1, $2, $3, '{"previous_text":"secret"}')`, [s.tenantId, s.bankId, id]);
        await tx.query(`INSERT INTO memory.memory_graph_maintenance (tenant_id, bank_id, unit_id) VALUES ($1, $2, $3)`, [s.tenantId, s.bankId, id]);
        await tx.query(`INSERT INTO memory.memory_entity_maintenance (tenant_id, bank_id, entity_id) VALUES ($1, $2, $3)`, [s.tenantId, s.bankId, id]);
      });
    await seed(scope);
    await seed(other);
    expect(await forget((tx) => deleteBank(tx, scope))).toBe(true);
    for (const table of ["memory_observation_history", "memory_graph_maintenance", "memory_entity_maintenance"]) {
      const rows = await db.superuser<{ bank_id: string }>(`SELECT bank_id FROM memory.${table} WHERE tenant_id = $1`, [scope.tenantId]);
      // The deleted bank's rows are gone; the sibling bank's are untouched.
      expect(rows.map((r) => r.bank_id), table).toEqual(["other"]);
    }
  });
});
