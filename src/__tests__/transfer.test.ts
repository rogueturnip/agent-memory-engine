import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { SYSTEM, type MemoryScope, type Viewer } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";
import { ARCHIVE_TABLES } from "../transfer";

/** Transfer (M6): a bank as a portable archive — exported, imported, cloned — with every visibility intact. */

let db: TestDatabase;
let engine: MemoryEngine;
const model = scriptedAgent(() => JSON.stringify({ facts: [{ what: "Ana Ruiz is the treasurer", fact_type: "world", entities: ["Ana Ruiz"] }] }));
const ana: Viewer = { userId: "u-ana", audiences: [] };
const ben: Viewer = { userId: "u-ben", audiences: [] };
const board: Viewer = { userId: "u-b", audiences: ["board"] };

async function seed(scope: MemoryScope) {
  await engine.retain(scope, SYSTEM, { items: [{ content: "Ana Ruiz was named treasurer.", documentId: "d1" }] });
  await engine.retain(scope, SYSTEM, { mode: "chunks", items: [{ content: "Ana's door code is 4417.", visibility: { level: "private", ownerUserId: "u-ana" } }] });
  await engine.retain(scope, SYSTEM, { mode: "chunks", items: [{ content: "The board will fine unit 9.", visibility: { level: "audience", audience: "board" } }] });
  await engine.directives.create(scope, SYSTEM, { name: "no-names", content: "Never name residents." });
  const f = await engine.pages.createFolder(scope, SYSTEM, { name: "Board" });
  await engine.pages.createPage(scope, SYSTEM, { name: "Treasurer", parentId: f.id, sourceQuery: "Who is the treasurer?" });
}

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({ pool: db.pool, jobs: { enqueue: async () => undefined }, models: { extractor: model.model }, embed: hashEmbedder(TEST_DIMENSIONS) });
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("transfer", () => {
  it("round-trips a bank into another tenant: same rows, vectors recomputed, every visibility intact", async () => {
    const src = { tenantId: "org:t-src", bankId: "main" };
    const dst = { tenantId: "org:t-dst", bankId: "main" };
    await seed(src);
    const archive = await engine.transfer.export(src);
    expect(JSON.stringify(archive)).not.toContain('"embedding"');
    const out = await engine.transfer.import(dst, archive, { by: "admin:u-ops" });
    for (const t of ARCHIVE_TABLES) expect(out.rows[t], t).toBe(archive.tables[t]!.length);
    expect(out.reembedded.units).toBe(3);

    const count = (scope: MemoryScope, t: string) => db.superuser<{ n: number }>(`SELECT count(*)::int AS n FROM memory.${t} WHERE tenant_id = $1`, [scope.tenantId]);
    expect(await count(dst, "memory_units")).toEqual(await count(src, "memory_units"));
    expect(await db.superuser(`SELECT 1 FROM memory.memory_units WHERE tenant_id = $1 AND embedding IS NULL`, [dst.tenantId])).toHaveLength(0);

    // Private stays private to the same person; board-only stays board-only.
    const q = (v: Viewer, query: string) => engine.recall(dst, v, { query }).then((r) => r.results.map((x) => x.text).join(" | "));
    expect(await q(ana, "door code")).toContain("4417");
    expect(await q(ben, "door code")).not.toContain("4417");
    expect(await q(ben, "fine unit 9")).not.toContain("fine");
    expect(await q(board, "fine unit 9")).toContain("fine");
    expect((await engine.pages.tree(dst, SYSTEM))[0]).toMatchObject({ kind: "folder", name: "Board" });
    expect((await engine.directives.list(dst, SYSTEM)).map((d) => d.name)).toEqual(["no-names"]);
    expect((await engine.curation.audit(dst, SYSTEM))[0]).toMatchObject({ action: "memory.import", actorUserId: "admin:u-ops" });
  });

  it("refuses to import into a bank that already holds memory, and rejects what is not an archive", async () => {
    const a = { tenantId: "org:t-a", bankId: "main" };
    await seed(a);
    const archive = await engine.transfer.export(a);
    await expect(engine.transfer.import(a, archive)).rejects.toThrow(/already holds memory/);
    await expect(engine.transfer.import({ tenantId: "org:t-x", bankId: "main" }, { format: "nope" })).rejects.toThrow(/not a memory archive/);
    await expect(engine.transfer.import({ tenantId: "org:t-x", bankId: "main" }, { ...archive, tables: { evil: [] } })).rejects.toThrow(/unknown table/);
  });

  it("clones within one tenant (history ids regenerate, so nothing collides)", async () => {
    const from = { tenantId: "org:t-c", bankId: "main" };
    await seed(from);
    const pageId = (await engine.mentalModels.list(from, SYSTEM))[0]!.id;
    await engine.mentalModels.update(from, SYSTEM, pageId, { content: "v1" });
    await engine.mentalModels.update(from, SYSTEM, pageId, { content: "v2" });
    const out = await engine.transfer.clone(from, { tenantId: "org:t-c", bankId: "copy" });
    expect(out.rows["memory_mental_model_history"]).toBe(2);
    expect((await engine.mentalModels.history({ tenantId: "org:t-c", bankId: "copy" }, SYSTEM, pageId)).length).toBe(2);
  });
});
