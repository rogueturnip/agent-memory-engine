import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import type { EnqueueMessage } from "../operations";
import { SYSTEM, type MemoryScope, type Viewer, type Visibility } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent, type ScriptedCall } from "../testing/models";

/** Curation: correct what memory holds without SQL, only by saying so — audited, and flowing into what was derived. */

let db: TestDatabase;
let engine: MemoryEngine;
const sent: EnqueueMessage[] = [];
const createEach = (call: ScriptedCall) => {
  const ids = [...call.user.join("\n").matchAll(/^- \[([0-9a-f-]{36})\] (.*?)(?: \(|$)/gm)].map((m) => ({ id: m[1]!, text: m[2]! }));
  return JSON.stringify({ creates: ids.map((f) => ({ text: `Observed: ${f.text}`, source_fact_ids: [f.id] })), updates: [], deletes: [] });
};
const consolidator = scriptedAgent((call) => createEach(call));
/** Stores what was said as one fact; "Hmm." says nothing worth keeping. */
const extractor = scriptedAgent((call) => {
  const said = /Content:\n([\s\S]*)$/.exec(call.user.join("\n"))?.[1]?.trim() ?? "";
  return JSON.stringify({ facts: said && said !== "Hmm." ? [{ what: said, fact_type: "world", entities: [] }] : [] });
});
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

const history = (scope: MemoryScope) =>
  db.superuser<{ id: string; text: string; status: string }>(`SELECT id, text, status FROM memory.memory_units WHERE tenant_id = $1 AND fact_type <> 'observation' ORDER BY created_at`, [scope.tenantId]);
const why = (scope: MemoryScope) =>
  db.superuser<{ old_id: string; new_id: string | null; kind: string; said_by: string | null; statement: string | null; visibility: string }>(
    `SELECT old_id, new_id, kind, said_by, statement, visibility FROM memory.memory_supersessions WHERE tenant_id = $1 ORDER BY created_at`,
    [scope.tenantId],
  );

describe("correct", () => {
  it("stores what was said, supersedes the old fact with it, retires what was built on it, and audits the words", async () => {
    const scope = fresh();
    const [wrong, other] = await remember(scope, ["The pool fee is $50.", "The pool opens in May."]);
    await drain();
    // One observation citing both facts, built by hand so the cascade has a co-source to re-queue.
    await db.superuser(
      `INSERT INTO memory.memory_units (tenant_id, bank_id, id, text, fact_type, source_memory_ids) VALUES ($1, 'main', gen_random_uuid(), 'Pool: $50, opens May', 'observation', $2::uuid[])`,
      [scope.tenantId, [wrong, other]],
    );
    await db.superuser(`UPDATE memory.memory_units SET consolidated_at = now() WHERE tenant_id = $1 AND fact_type <> 'observation'`, [scope.tenantId]);
    const out = await engine.curation.correct(scope, { actor: board }, wrong!, "The pool fee is $40.");
    expect(out).toMatchObject({ superseded: wrong, retiredObservations: 2 }); // its own observation and the shared one
    expect(out.factIds).toHaveLength(1);

    // The old fact is history, never rewritten; the new one is current.
    expect(await history(scope)).toEqual([
      { id: wrong, text: "The pool fee is $50.", status: "superseded" },
      { id: other, text: "The pool opens in May.", status: "active" },
      { id: out.factIds[0], text: "The pool fee is $40.", status: "active" },
    ]);
    expect((await engine.curation.list(scope, board, { types: ["world"] })).items.map((f) => f.text).sort()).toEqual(["The pool fee is $40.", "The pool opens in May."]);
    expect(await why(scope)).toEqual([{ old_id: wrong, new_id: out.factIds[0], kind: "corrects", said_by: "u-board", statement: "The pool fee is $40.", visibility: "tenant" }]);

    const [still] = await db.superuser<{ consolidated_at: Date | null }>(`SELECT consolidated_at FROM memory.memory_units WHERE id = $1`, [other]);
    expect(still!.consolidated_at).toBeNull(); // the co-source rebuilds
    expect(sent.some((s) => s.kind === "consolidation")).toBe(true);
    const [entry] = await engine.curation.audit(scope, board);
    expect(entry).toMatchObject({ action: "memory.correct", actorUserId: "u-board", redacted: false });
    expect(entry!.response).toMatchObject({ before: "The pool fee is $50.", factIds: out.factIds });
  });

  it("a statement that says nothing to remember supersedes nothing", async () => {
    const scope = fresh();
    const [fee] = await remember(scope, ["The pool fee is $50."]);
    await expect(engine.curation.correct(scope, { actor: board }, fee!, "Hmm.")).rejects.toThrow(/nothing to remember/);
    expect((await history(scope)).map((f) => f.status)).toEqual(["active"]);
    await expect(engine.curation.correct(scope, { actor: board }, fee!, "  ")).rejects.toThrow(/statement must be/);
  });

  it("a fact the curator cannot see is not found — never forbidden (that would confirm it exists)", async () => {
    const scope = fresh();
    const [secret] = await remember(scope, ["Ana's private note."], { level: "private", ownerUserId: "u-ana" });
    await expect(engine.curation.correct(scope, { actor: board }, secret!, "x")).rejects.toThrow(/not found/);
    await expect(engine.curation.retract(scope, { actor: board }, secret!, "x")).rejects.toThrow(/not found/);
    // The owner can, and what they say stays as private as what it corrects.
    const own = await engine.curation.correct(scope, { actor: ana }, secret!, "Ana's corrected note.");
    const [row] = await db.superuser<{ visibility: string; owner_user_id: string }>(`SELECT visibility, owner_user_id FROM memory.memory_units WHERE id = $1`, [own.factIds[0]]);
    expect(row).toEqual({ visibility: "private", owner_user_id: "u-ana" });
    expect((await why(scope))[0]!.visibility).toBe("private");
    // So can a platform admin acting as the system, named for the audit.
    await engine.curation.retract(scope, { actor: SYSTEM, by: "admin:u-ops" }, own.factIds[0]!, "Removed at Ana's request.");
    const log = await engine.curation.audit(scope, board);
    expect(log.map((l) => [l.action, l.actorUserId, l.redacted, l.response])).toEqual([
      ["memory.retract", "admin:u-ops", true, null],
      ["memory.correct", "u-ana", true, null],
    ]);
    expect((await engine.curation.audit(scope, ana))[0]!.redacted).toBe(false);
  });

  it("a fact already superseded is not found: only what is current can be corrected", async () => {
    const scope = fresh();
    const [fee] = await remember(scope, ["The pool fee is $50."]);
    await engine.curation.correct(scope, { actor: board }, fee!, "The pool fee is $40.");
    await expect(engine.curation.correct(scope, { actor: board }, fee!, "The pool fee is $30.")).rejects.toThrow(/not found/);
  });
});

describe("retract", () => {
  it("withdraws the fact with the words said: hidden from recall, kept as history, readable when asked for", async () => {
    const scope = fresh();
    const [code] = await remember(scope, ["The gate code is 1234."]);
    const out = await engine.curation.retract(scope, { actor: board }, code!, "Forget I said that, it was the old code.");
    expect(out).toEqual({ retracted: code, retiredObservations: 0 });
    expect(await history(scope)).toEqual([{ id: code, text: "The gate code is 1234.", status: "retracted" }]);
    expect(await why(scope)).toEqual([{ old_id: code, new_id: null, kind: "retracts", said_by: "u-board", statement: "Forget I said that, it was the old code.", visibility: "tenant" }]);

    expect((await engine.recall(scope, board, { query: "gate code" })).results).toEqual([]);
    const past = await engine.recall(scope, board, { query: "gate code", include: { history: true } });
    expect(past.results.map((f) => [f.text, f.status])).toEqual([["The gate code is 1234.", "retracted"]]);
  });

  it("an observation is built from facts, so its facts are what to correct", async () => {
    const scope = fresh();
    await remember(scope, ["The gate code is 1234."]);
    await drain();
    const [obs] = await db.superuser<{ id: string }>(`SELECT id FROM memory.memory_units WHERE tenant_id = $1 AND fact_type = 'observation'`, [scope.tenantId]);
    await expect(engine.curation.retract(scope, { actor: board }, obs!.id, "wrong")).rejects.toThrow(/facts it comes from/);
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
