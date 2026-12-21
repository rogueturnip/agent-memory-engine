import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";

const model = scriptedAgent(() => JSON.stringify({ facts: [{ what: "The resident's dog is called Biscuit", fact_type: "world", entities: ["Biscuit"] }] }));
const base = { models: { extractor: model.model }, embed: hashEmbedder(TEST_DIMENSIONS) };

let db: TestDatabase;
let engine: MemoryEngine;

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({ ...base, pool: db.pool, jobs: { enqueue: async () => undefined }, config: { retainChunkSize: 4000 } });
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("createMemoryEngine", () => {
  it("resolves config global → tenant → bank through the facade", async () => {
    const scope = { tenantId: "vendor:v1", bankId: "main" };
    await engine.banks.ensure(scope, { name: "Acme Plumbing" });
    expect((await engine.config(scope)).retainChunkSize).toBe(4000); // constructor global

    await engine.tenants.setConfig(scope.tenantId, { retainChunkSize: 3500 });
    expect((await engine.config(scope)).retainChunkSize).toBe(3500); // tenant

    await engine.banks.update(scope, { config: { retainChunkSize: 2500 } });
    expect((await engine.config(scope)).retainChunkSize).toBe(2500); // bank

    await engine.banks.update(scope, { config: { retainChunkSize: null } });
    expect((await engine.config(scope)).retainChunkSize).toBe(3500); // tombstone falls back
  });

  it("keeps each tenant's config and banks to itself", async () => {
    const a = { tenantId: "company:c1", bankId: "main" };
    const b = { tenantId: "company:c2", bankId: "main" };
    await engine.banks.ensure(a);
    await engine.banks.ensure(b);
    await engine.tenants.setConfig(a.tenantId, { enableObservations: false });
    expect((await engine.config(a)).enableObservations).toBe(false);
    expect((await engine.config(b)).enableObservations).toBe(true);
    await engine.banks.delete(a);
    expect(await engine.banks.get(a)).toBeNull();
    expect(await engine.banks.get(b)).not.toBeNull();
  });

  it("reports a missing bank instead of inventing a config for it", async () => {
    await expect(engine.config({ tenantId: "household:h9", bankId: "main" })).rejects.toThrow(/not found/);
  });

  it("rejects an invalid global config at construction", () => {
    expect(() =>
      createMemoryEngine({ ...base, pool: db.pool, jobs: { enqueue: async () => undefined }, config: { retainChunkSize: 1 } }),
    ).toThrow();
  });

  it("the maintenance tick runs the queue sweep", async () => {
    expect(await engine.maintenance.tick()).toEqual({ resent: 0, recovered: 0, failed: 0, consolidationQueued: 0, refreshesQueued: 0 });
  });

  it("retains through the facade, creating the bank and keeping the item's visibility", async () => {
    const scope = { tenantId: "org:facade", bankId: "main" };
    const out = await engine.retain(scope, { userId: "u-res", audiences: [] }, {
      items: [{ content: "My dog is called Biscuit.", visibility: { level: "private", ownerUserId: "u-res" } }],
    });
    expect(out.items[0]!.factIds).toHaveLength(1);
    expect(await engine.banks.get(scope)).not.toBeNull();
    const rows = await db.superuser<{ visibility: string; owner_user_id: string }>(
      `SELECT visibility, owner_user_id FROM memory.memory_units WHERE tenant_id = $1`,
      [scope.tenantId],
    );
    expect(rows).toEqual([{ visibility: "private", owner_user_id: "u-res" }]);
  });

  it("retainLater checks the caller now, runs from the queue, then erases the queued content", async () => {
    const sent: { id: string; kind: string }[] = [];
    const queued = createMemoryEngine({ ...base, pool: db.pool, jobs: { enqueue: async (m) => void sent.push(m) } });
    const scope = { tenantId: "org:later", bankId: "main" };
    const resident = { userId: "u-res", audiences: [] as string[] };

    await expect(
      queued.retainLater(scope, resident, { items: [{ content: "x", visibility: { level: "audience", audience: "board" } }] }),
    ).rejects.toThrow(/cannot see/);

    const { id } = await queued.retainLater(scope, resident, {
      items: [{ content: "My dog is called Biscuit.", eventDate: new Date("2026-10-21T10:00:00Z"), visibility: { level: "private", ownerUserId: "u-res" } }],
    });
    expect(sent).toEqual([{ id, kind: "retain" }]);
    expect(await queued.operations.run(id)).toBe("completed");

    const [unit] = await db.superuser<{ owner_user_id: string; mentioned_at: Date }>(
      `SELECT owner_user_id, mentioned_at FROM memory.memory_units WHERE tenant_id = $1`,
      [scope.tenantId],
    );
    expect(unit!.owner_user_id).toBe("u-res");
    expect(new Date(unit!.mentioned_at).toISOString().slice(0, 10)).toBe("2026-10-21");

    const [op] = await db.superuser<{ payload: unknown }>(`SELECT payload FROM memory.memory_operations WHERE id = $1`, [id]);
    expect(JSON.stringify(op!.payload)).not.toContain("Biscuit");
  });

  it("admin overview counts each tenant's memory without returning any content", async () => {
    const rows = await engine.admin.overview();
    const facade = rows.find((r) => r.tenantId === "org:facade");
    expect(facade).toMatchObject({ bankId: "main", facts: 1, privateFacts: 1, observations: 0 });
    expect(JSON.stringify(rows)).not.toContain("Biscuit");
    expect(rows.map((r) => r.tenantId)).toEqual(expect.arrayContaining(["org:facade", "vendor:v1"]));
  });
});
