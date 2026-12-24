import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { SYSTEM, type MemoryScope } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";
import type { MemoryArchive } from "../transfer";

/**
 * Imports must verify (issue #7, part 4): an archive carries its bank's hash chain, and import
 * replays it before writing anything. An archive edited after export is refused whole.
 */

let db: TestDatabase;
let engine: MemoryEngine;
let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:iv${++n}`, bankId: "main" });

const extractor = scriptedAgent((call) => {
  const said = /Content:\n([\s\S]*)$/.exec(call.user.join("\n"))?.[1] ?? "";
  return JSON.stringify({ facts: said.split("\n").filter((l) => l.trim()).map((what) => ({ what: what.trim(), fact_type: "world", entities: [] })) });
});
const make = (key?: string) =>
  createMemoryEngine({ pool: db.pool, jobs: { enqueue: async () => undefined }, models: { extractor: extractor.model }, embed: hashEmbedder(TEST_DIMENSIONS), ...(key ? { integrity: { key } } : {}) });

/** A bank with current facts, a correction's history and a forgotten document. */
async function bank(e: MemoryEngine = engine): Promise<MemoryScope> {
  const scope = fresh();
  const [fee] = (await e.retain(scope, SYSTEM, { items: [{ content: "The pool fee is $50.\nThe pool opens in May." }] })).items[0]!.factIds;
  await e.curation.correct(scope, { actor: SYSTEM }, fee!, "The pool fee is $40.");
  await e.retain(scope, SYSTEM, { items: [{ content: "A draft.", documentId: "d" }] });
  await e.documents.forget(scope, ["d"]);
  return scope;
}
const units = (a: MemoryArchive) => a.tables.memory_units as Record<string, unknown>[];
const copy = (a: MemoryArchive) => JSON.parse(JSON.stringify(a)) as MemoryArchive;

beforeAll(async () => {
  db = await createTestDatabase();
  engine = make();
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("import", () => {
  it("a clean export imports, and the copy verifies with its own chain", async () => {
    const from = await bank();
    const to = fresh();
    const archive = await engine.transfer.export(from);
    expect(archive.version).toBe(2);
    // The two facts, the correction, the old fee superseded, the draft, the draft forgotten.
    expect(archive.chain!.map((e) => e.kind)).toEqual(["insert", "insert", "insert", "status", "insert", "tombstone"]);
    // Survives the trip through JSON, as a file would.
    expect((await engine.transfer.import(to, JSON.parse(JSON.stringify(archive)))).verified).toBe(true);
    // The copy's own chain: three facts as they arrived, and the old fee's status. Nothing of the draft.
    expect(await engine.integrity.verify(to)).toMatchObject({ ok: true, facts: 3, entries: 4, forgotten: [] });
  });

  it("refuses an archive whose fact text was edited, before writing anything", async () => {
    const from = await bank();
    const to = fresh();
    const a = copy(await engine.transfer.export(from));
    const fact = units(a).find((u) => u["text"] === "The pool opens in May.")!;
    fact["text"] = "The pool opens in March.";
    await expect(engine.transfer.import(to, a)).rejects.toThrow(/does not verify: 1 fact\(s\) differ/);
    expect(await db.superuser(`SELECT 1 FROM memory.memory_banks WHERE tenant_id = $1`, [to.tenantId])).toEqual([]);
  });

  it("refuses an archive with a fact's history put back, a fact added, or a fact taken out", async () => {
    const from = await bank();
    const archive = await engine.transfer.export(from);

    const revived = copy(archive);
    units(revived).find((u) => u["status"] === "superseded")!["status"] = "active";
    await expect(engine.transfer.import(fresh(), revived)).rejects.toThrow(/differ from the chain/);

    const added = copy(archive);
    units(added).push({ ...units(added)[0]!, id: "01900000-0000-7000-8000-0000000000ad", text: "The board approved a payment." });
    await expect(engine.transfer.import(fresh(), added)).rejects.toThrow(/not in the chain/);

    const removed = copy(archive);
    removed.tables.memory_units = units(removed).filter((u) => u["text"] !== "The pool opens in May.");
    await expect(engine.transfer.import(fresh(), removed)).rejects.toThrow(/missing/);

    const edited = copy(archive);
    edited.chain![1]!.content_hash = "0".repeat(64);
    await expect(engine.transfer.import(fresh(), edited)).rejects.toThrow(/broken at entry 2/);
  });

  it("a chain keyed under another key reads as broken; the same key imports", async () => {
    const owner = make("key-one");
    const from = await bank(owner);
    const archive = await owner.transfer.export(from);
    await expect(make("key-two").transfer.import(fresh(), archive)).rejects.toThrow(/different integrity key/);
    await expect(engine.transfer.import(fresh(), archive)).rejects.toThrow(/no integrity key/);
    expect((await owner.transfer.import(fresh(), archive)).verified).toBe(true);
  });

  it("an archive with nothing to check it by needs allowUnverified, which the audit records", async () => {
    const from = fresh();
    await engine.retain(from, SYSTEM, { items: [{ content: "An old fact." }] });
    // As a bank from before 0.3.0: facts, no chain.
    await db.fixture(`DELETE FROM memory.memory_chain WHERE tenant_id = $1`, [from.tenantId]);
    await db.fixture(`UPDATE memory.memory_banks SET integrity = 'unsealed' WHERE tenant_id = $1`, [from.tenantId]);
    const archive = await engine.transfer.export(from);
    const to = fresh();
    await expect(engine.transfer.import(to, archive)).rejects.toThrow(/not sealed/);
    expect((await engine.transfer.import(to, archive, { allowUnverified: true })).verified).toBe(false);
    const [entry] = await engine.curation.audit(to, SYSTEM);
    expect(entry).toMatchObject({ action: "memory.import", request: expect.objectContaining({ allowUnverified: true }) });
    // A failed check is never let through, flag or not.
    const bad = copy(await engine.transfer.export(await bank()));
    units(bad)[0]!["text"] = "Edited.";
    await expect(engine.transfer.import(fresh(), bad, { allowUnverified: true })).rejects.toThrow(/does not verify/);
  });
});

describe("clone", () => {
  it("verifies the source on the way, and the clone verifies", async () => {
    const from = await bank();
    const to = fresh();
    expect((await engine.transfer.clone(from, to)).verified).toBe(true);
    expect((await engine.integrity.verify(to)).ok).toBe(true);
    // A source tampered with around the engine cannot be cloned.
    await db.fixture(`UPDATE memory.memory_units SET text = 'Edited.' WHERE tenant_id = $1 AND text = 'The pool opens in May.'`, [from.tenantId]);
    await expect(engine.transfer.clone(from, fresh())).rejects.toThrow(/does not verify/);
  });
});
