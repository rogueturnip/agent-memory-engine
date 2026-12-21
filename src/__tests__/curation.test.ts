import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ARCHIVE_COLUMNS } from "../curation";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import type { EnqueueMessage } from "../operations";
import { SYSTEM, type MemoryScope, type Viewer, type Visibility } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent, type ScriptedCall } from "../testing/models";

/** Curation: fix what memory holds without SQL — audited, and flowing into what was derived. */

let db: TestDatabase;
let engine: MemoryEngine;
const sent: EnqueueMessage[] = [];
const createEach = (call: ScriptedCall) => {
  const ids = [...call.user.join("\n").matchAll(/^- \[([0-9a-f-]{36})\] (.*?)(?: \(|$)/gm)].map((m) => ({ id: m[1]!, text: m[2]! }));
  return JSON.stringify({ creates: ids.map((f) => ({ text: `Observed: ${f.text}`, source_fact_ids: [f.id] })), updates: [], deletes: [] });
};
const consolidator = scriptedAgent((call) => createEach(call));
const extractor = scriptedAgent(() =>
  JSON.stringify({ facts: [{ what: "Ana Ruiz is the treasurer", fact_type: "world", entities: ["Ana Ruiz"] }, { what: "So the treasurer signs cheques", fact_type: "world", entities: ["Ana Ruiz"], causal_relations: [{ target_index: 0 }] }] }),
);
let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:c${++n}`, bankId: "main" });
const board: Viewer = { userId: "u-board", audiences: ["board"] };
const ana: Viewer = { userId: "u-ana", audiences: [] };

async function drain() {
  for (let i = 0; i < 30 && sent.length; i++) await engine.operations.run(sent.shift()!.id);
}
async function remember(scope: MemoryScope, texts: string[], visibility: Visibility = { level: "tenant" }) {
  const out = await engine.retain(scope, SYSTEM, { mode: "chunks", items: texts.map((content) => ({ content, visibility })) });
  return out.items.flatMap((i) => i.factIds);
}

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async (m) => void sent.push(m) },
    models: { extractor: extractor.model, consolidator: consolidator.model },
    embed: hashEmbedder(TEST_DIMENSIONS),
  });
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  sent.length = 0;
});

describe("the archive's shape", () => {
  it("is memory_units minus its vectors, column for column (the move is a column-list copy)", async () => {
    const cols = async (t: string) =>
      (await db.superuser<{ c: string }>(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'memory' AND table_name = $1`, [t])).map((r) => r.c).sort();
    expect(await cols("memory_units")).toEqual([...ARCHIVE_COLUMNS, "embedding", "search_vector"].sort());
    expect(await cols("memory_units_invalidated")).toEqual([...ARCHIVE_COLUMNS, "invalidation_reason", "invalidated_at", "entity_ids", "causal_links"].sort());
  });
});

describe("edit", () => {
  it("corrects the fact, retires the observations built on it, re-queues their other sources, and audits it", async () => {
    const scope = fresh();
    const [wrong, other] = await remember(scope, ["The pool fee is $50.", "The pool opens in May."]);
    await drain();
    // One observation citing both facts, built by hand so the cascade has a co-source to re-queue.
    await db.superuser(
      `INSERT INTO memory.memory_units (tenant_id, bank_id, id, text, fact_type, source_memory_ids) VALUES ($1, 'main', gen_random_uuid(), 'Pool: $50, opens May', 'observation', $2::uuid[])`,
      [scope.tenantId, [wrong, other]],
    );
    await db.superuser(`UPDATE memory.memory_units SET consolidated_at = now() WHERE tenant_id = $1 AND fact_type <> 'observation'`, [scope.tenantId]);
    const out = await engine.curation.edit(scope, { actor: board }, wrong!, { text: "The pool fee is $40." });
    expect(out.fact).toMatchObject({ text: "The pool fee is $40." });
    expect(out.fact.editedAt).not.toBeNull();
    expect(out.retiredObservations).toBe(2); // its own consolidated observation and the shared one
    const facts = await db.superuser<{ id: string; consolidated_at: Date | null }>(`SELECT id, consolidated_at FROM memory.memory_units WHERE tenant_id = $1 AND fact_type <> 'observation'`, [scope.tenantId]);
    expect(facts.every((f) => f.consolidated_at === null)).toBe(true); // both rebuild
    expect(sent.some((s) => s.kind === "consolidation")).toBe(true);
    const [entry] = await engine.curation.audit(scope, board);
    expect(entry).toMatchObject({ action: "memory.edit", actorUserId: "u-board", redacted: false });
    expect(entry!.response).toMatchObject({ before: "The pool fee is $50.", after: "The pool fee is $40." });
  });

  it("a fact the curator cannot see is not found — never forbidden (that would confirm it exists)", async () => {
    const scope = fresh();
    const [secret] = await remember(scope, ["Ana's private note."], { level: "private", ownerUserId: "u-ana" });
    await expect(engine.curation.edit(scope, { actor: board }, secret!, { text: "x" })).rejects.toThrow(/not found/);
    await expect(engine.curation.invalidate(scope, { actor: board }, secret!)).rejects.toThrow(/not found/);
    // The owner can; so can a platform admin acting as the system, named for the audit.
    await engine.curation.edit(scope, { actor: ana }, secret!, { text: "Ana's corrected note." });
    await engine.curation.edit(scope, { actor: SYSTEM, by: "admin:u-ops" }, secret!, { text: "Fixed by support." });
    const log = await engine.curation.audit(scope, board);
    expect(log.map((l) => [l.actorUserId, l.redacted, l.response])).toEqual([
      ["admin:u-ops", true, null],
      ["u-ana", true, null],
    ]);
    expect((await engine.curation.audit(scope, ana))[0]!.redacted).toBe(false);
  });
});

describe("invalidate and revert", () => {
  it("moves the fact to the archive with its entity and causal links, and revert restores all of it", async () => {
    const scope = fresh();
    await engine.retain(scope, SYSTEM, { items: [{ content: "Ana Ruiz is the treasurer and signs cheques." }] });
    const facts = await db.superuser<{ id: string; text: string }>(`SELECT id, text FROM memory.memory_units WHERE tenant_id = $1 AND fact_type <> 'observation' ORDER BY created_at`, [scope.tenantId]);
    const effect = facts.find((f) => f.text.startsWith("So the treasurer"))!;
    const links = () => db.superuser(`SELECT 1 FROM memory.memory_links WHERE tenant_id = $1 AND link_type = 'caused_by'`, [scope.tenantId]);
    const entities = () => db.superuser(`SELECT 1 FROM memory.memory_unit_entities WHERE tenant_id = $1 AND unit_id = $2`, [scope.tenantId, effect.id]);
    expect(await links()).toHaveLength(1);
    expect(await entities()).toHaveLength(1);

    const out = await engine.curation.invalidate(scope, { actor: board }, effect.id, "cheques are signed by the president");
    expect(out.archived).toBe(true);
    expect(await links()).toHaveLength(0);
    const [archived] = await engine.curation.archive(scope, board);
    expect(archived).toMatchObject({ id: effect.id, reason: "cheques are signed by the president" });
    expect((await engine.curation.list(scope, board)).items.map((f) => f.id)).not.toContain(effect.id);

    const back = await engine.curation.revert(scope, { actor: board }, effect.id);
    expect(back.id).toBe(effect.id);
    expect(await links()).toHaveLength(1);
    expect(await entities()).toHaveLength(1);
    expect(await engine.curation.archive(scope, board)).toEqual([]);
    const [row] = await db.superuser<{ has_vec: boolean; consolidated_at: Date | null }>(`SELECT embedding IS NOT NULL AS has_vec, consolidated_at FROM memory.memory_units WHERE id = $1`, [effect.id]);
    expect(row).toEqual({ has_vec: true, consolidated_at: null });
    expect((await engine.curation.audit(scope, board)).map((a) => a.action)).toEqual(["memory.revert", "memory.invalidate"]);
  });

  it("invalidating an observation retires it (derived knowledge, rebuilt by the next consolidation)", async () => {
    const scope = fresh();
    await remember(scope, ["The gate code is 1234."]);
    await drain();
    const [obs] = await db.superuser<{ id: string }>(`SELECT id FROM memory.memory_units WHERE tenant_id = $1 AND fact_type = 'observation'`, [scope.tenantId]);
    expect((await engine.curation.invalidate(scope, { actor: board }, obs!.id)).archived).toBe(false);
    expect(await db.superuser(`SELECT 1 FROM memory.memory_units WHERE id = $1`, [obs!.id])).toHaveLength(0);
  });
});

describe("listing", () => {
  it("pages server-side, newest first, with a text filter", async () => {
    const scope = fresh();
    await remember(scope, ["Alpha one.", "Beta two.", "Gamma three.", "Alpha four."]);
    const first = await engine.curation.list(scope, board, { limit: 2, types: ["world"] });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await engine.curation.list(scope, board, { limit: 2, types: ["world"], cursor: first.nextCursor });
    expect([...first.items, ...second.items].map((f) => f.text).sort()).toEqual(["Alpha four.", "Alpha one.", "Beta two.", "Gamma three."]);
    expect(second.nextCursor).toBeNull();
    expect((await engine.curation.list(scope, board, { query: "alpha", types: ["world"] })).items).toHaveLength(2);
  });
});
