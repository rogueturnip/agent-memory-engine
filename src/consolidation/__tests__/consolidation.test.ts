import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../../engine";
import type { EnqueueMessage } from "../../operations";
import type { MemoryScope, Viewer, Visibility } from "../../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../testing";
import { hashEmbedder, scriptedAgent, type ScriptedCall } from "../../testing/models";

/**
 * Consolidation against a real Postgres (PGlite), with scripted models
 * (spec/consolidation.md). The model's answers are scripted; what is
 * under test is everything the ENGINE does around them — which facts it puts
 * in one call, which observations it shows, what it writes, and above all
 * that one visibility level's facts never meet another level's observations.
 */

let db: TestDatabase;
let engine: MemoryEngine;
const sent: EnqueueMessage[] = [];
let consolidatorReply: (call: ScriptedCall) => string = () => JSON.stringify({ creates: [], updates: [], deletes: [] });
let dedupReply: (call: ScriptedCall) => string = () => JSON.stringify({ action: "keep", text: "" });
const consolidator = scriptedAgent((call) => consolidatorReply(call));
const deduper = scriptedAgent((call) => dedupReply(call));
const extractor = scriptedAgent(() => JSON.stringify({ facts: [] }));

let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:c${++n}`, bankId: "main" });

const TENANT: Visibility = { level: "tenant" };
const BOARD: Visibility = { level: "audience", audience: "board" };
const priv = (userId: string): Visibility => ({ level: "private", ownerUserId: userId });

/** Facts without a model: `chunks` mode stores each item as one fact. */
async function remember(scope: MemoryScope, texts: string[], visibility: Visibility = TENANT, extra: { documentId?: string; tags?: string[]; eventDate?: Date } = {}) {
  const out = await engine.retain(scope, { userId: visibility.level === "private" ? visibility.ownerUserId : "u-board", audiences: ["board"] }, {
    mode: "chunks",
    items: texts.map((content, i) => ({
      content,
      visibility,
      tags: extra.tags,
      eventDate: extra.eventDate ?? new Date(Date.UTC(2026, 0, 1 + i)),
      ...(extra.documentId ? { documentId: extra.documentId } : {}),
    })),
  });
  return out.items.flatMap((i) => i.factIds);
}

/**
 * Deliver every queued message until the queue is quiet — the in-process
 * stand-in for SQS. A run that FAILS fails the test: a swallowed job error
 * reads exactly like "the model chose not to change anything".
 */
async function drain(max = 50) {
  for (let i = 0; i < max && sent.length > 0; i++) {
    const msg = sent.shift()!;
    const result = await engine.operations.run(msg.id);
    if (result === "failed" || result === "retry") {
      const [op] = await db.superuser<{ error_message: string }>(`SELECT error_message FROM memory.memory_operations WHERE id = $1`, [msg.id]);
      throw new Error(`operation ${msg.kind} ${result}: ${op?.error_message}`);
    }
  }
}

interface Prompt {
  facts: { id: string; text: string }[];
  observations: { id: string; text: string; newer_than_input_facts?: boolean }[];
}
function read(call: ScriptedCall): Prompt {
  const u = call.user.join("\n");
  const facts = [...u.matchAll(/^- \[([0-9a-f-]{36})\] (.*?)(?: \((?:occurred|mentioned)[^)]*\))?$/gm)].map((m) => ({ id: m[1]!, text: m[2]! }));
  const section = u.split("## Existing observations\n")[1] ?? "[]";
  const observations = section.startsWith("[]") ? [] : (JSON.parse(section) as Prompt["observations"]);
  return { facts, observations };
}

/** One observation per fact, its text the fact's. */
const createEach = (call: ScriptedCall) =>
  JSON.stringify({ creates: read(call).facts.map((f) => ({ text: `Observed: ${f.text}`, source_fact_ids: [f.id], reason: "new" })), updates: [], deletes: [] });

async function units(scope: MemoryScope, type = "observation") {
  return db.superuser<{
    id: string;
    text: string;
    visibility: string;
    audience: string | null;
    owner_user_id: string | null;
    source_memory_ids: string[];
    proof_count: number;
    tags: string[];
    occurred_start: Date | null;
    occurred_end: Date | null;
    consolidated_at: Date | null;
    consolidation_failed_at: Date | null;
  }>(`SELECT * FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND fact_type ${type === "observation" ? "= 'observation'" : "<> 'observation'"} ORDER BY created_at, id`, [
    scope.tenantId,
    scope.bankId,
  ]);
}

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async (m) => void sent.push(m) },
    models: { extractor: extractor.model, consolidator: consolidator.model, deduper: deduper.model },
    embed: hashEmbedder(TEST_DIMENSIONS),
  });
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  sent.length = 0;
  consolidator.calls.length = 0;
  deduper.calls.length = 0;
  consolidatorReply = createEach;
  dedupReply = () => JSON.stringify({ action: "keep", text: "" });
});

describe("the basic loop", () => {
  it("a retain queues consolidation; the run turns facts into observations that cite them", async () => {
    const scope = fresh();
    const ids = await remember(scope, ["The pool reopens on May 1.", "Ana Ruiz is the treasurer."]);
    expect(sent.map((m) => m.kind)).toContain("consolidation");
    await drain();

    const obs = await units(scope);
    expect(obs.map((o) => o.text).sort()).toEqual(["Observed: Ana Ruiz is the treasurer.", "Observed: The pool reopens on May 1."]);
    for (const o of obs) {
      expect(o.proof_count).toBe(1);
      expect(ids).toContain(o.source_memory_ids[0]);
      expect(o.visibility).toBe("tenant");
    }
    // Each observation carries its source's time.
    expect(obs.find((o) => o.text.includes("pool"))!.occurred_start).toEqual(new Date(Date.UTC(2026, 0, 1)));
    const facts = await units(scope, "fact");
    expect(facts.every((f) => f.consolidated_at !== null)).toBe(true);
  });

  it("an update rewrites the observation, unions its evidence and keeps the old text in history", async () => {
    const scope = fresh();
    const [first] = await remember(scope, ["The gate code is 1234."]);
    await drain();
    const [before] = await units(scope);

    consolidatorReply = (call) => {
      const p = read(call);
      expect(p.observations.map((o) => o.id)).toContain(before!.id);
      return JSON.stringify({
        creates: [],
        updates: [{ observation_id: before!.id, reason: "newer", current_text: before!.text, text: "The gate code is 9876 (it was 1234).", source_fact_ids: [p.facts[0]!.id] }],
        deletes: [],
      });
    };
    const [second] = await remember(scope, ["The gate code changed to 9876."]);
    await drain();

    const [after] = await units(scope);
    expect(after!.id).toBe(before!.id);
    expect(after!.text).toBe("The gate code is 9876 (it was 1234).");
    expect(after!.source_memory_ids.sort()).toEqual([first, second].sort());
    expect(after!.proof_count).toBe(2);
    const history = await db.superuser<{ content: { previous_text: string } }>(
      `SELECT content FROM memory.memory_observation_history WHERE tenant_id = $1 AND observation_id = $2`,
      [scope.tenantId, before!.id],
    );
    expect(history.map((h) => h.content.previous_text)).toEqual(["Observed: The gate code is 1234."]);
  });

  it("a merge-delete moves its evidence onto the observation it merged into", async () => {
    const scope = fresh();
    const [a, b] = await remember(scope, ["Unit 4C has a parking permit.", "The resident of 4C may park in bay 7."]);
    await drain();
    const [keep, drop] = await units(scope);
    consolidatorReply = (call) => {
      const p = read(call);
      return JSON.stringify({
        creates: [],
        updates: [{ observation_id: keep!.id, reason: "revoked", current_text: keep!.text, text: "Unit 4C's parking permit was revoked.", source_fact_ids: [p.facts[0]!.id] }],
        deletes: [{ observation_id: drop!.id, merged_into: keep!.id, reason: "same permit" }],
      });
    };
    const [c] = await remember(scope, ["The permit for unit 4C was revoked; bay 7 is reassigned."]);
    await drain();
    const obs = await units(scope);
    expect(obs).toHaveLength(1);
    expect(obs[0]!.source_memory_ids.sort()).toEqual([a, b, c].sort());
  });

  it("explicit run drains the backlog even with auto-consolidation off; the reconcile finds stranded backlogs", async () => {
    const scope = fresh();
    await engine.banks.ensure(scope);
    await engine.banks.update(scope, { config: { enableAutoConsolidation: false } });
    await remember(scope, ["The roof was inspected."]);
    expect(sent.filter((m) => m.kind === "consolidation")).toHaveLength(0); // auto is off: nothing queued
    // The reconcile respects the bank's flag too.
    expect((await engine.maintenance.tick()).consolidationQueued).toBe(0);

    await engine.consolidation.run(scope);
    await drain();
    expect(await units(scope)).toHaveLength(1);

    // Auto back on, and a backlog with no run in flight: the tick queues one.
    await engine.banks.update(scope, { config: { enableAutoConsolidation: null } });
    await remember(scope, ["The roof needs new flashing."]);
    sent.length = 0; // the enqueue was "lost"
    await db.superuser(`UPDATE memory.memory_operations SET status = 'cancelled' WHERE tenant_id = $1 AND status = 'pending'`, [scope.tenantId]);
    expect((await engine.maintenance.tick()).consolidationQueued).toBeGreaterThanOrEqual(1);
    await drain();
    expect(await units(scope)).toHaveLength(2);
  });
});

describe("who said it — the person's words and the assistant's are never merged", () => {
  /** Retain facts, then mark them the assistant's own words (what extraction files as `experience`). */
  async function assistantSaid(scope: MemoryScope, texts: string[]) {
    const ids = await remember(scope, texts);
    await db.superuser(`UPDATE memory.memory_units SET fact_type = 'experience' WHERE id = ANY ($1::uuid[])`, [ids]);
    return ids;
  }

  it("puts them in separate calls, and tells the model when the facts are the assistant's", async () => {
    const scope = fresh();
    const theirs = await remember(scope, ["Airport to hotel by train costs $10."]);
    const mine = await assistantSaid(scope, ["Airport to hotel by taxi costs 20,000 yen."]);
    await drain();

    expect(consolidator.calls.length).toBe(2);
    const callOf = (id: string) => consolidator.calls.find((c) => read(c).facts.some((f) => f.id === id))!;
    expect(read(callOf(theirs[0]!)).facts.map((f) => f.id)).toEqual(theirs);
    expect(read(callOf(mine[0]!)).facts.map((f) => f.id)).toEqual(mine);
    expect(callOf(mine[0]!).user.join("\n")).toContain("## Whose words");
    expect(callOf(theirs[0]!).user.join("\n")).not.toContain("## Whose words");
  });

  it("shows a fact only observations of the same speaker, so neither can be folded into the other", async () => {
    const scope = fresh();
    await remember(scope, ["Airport to hotel by train costs $10."]);
    await assistantSaid(scope, ["Airport to hotel by train costs 2,520 yen."]);
    await drain();
    const obs = await units(scope);
    const theirObs = obs.find((o) => o.text.includes("$10"))!;
    const myObs = obs.find((o) => o.text.includes("yen"))!;

    consolidator.calls.length = 0;
    const later = await remember(scope, ["Airport to hotel by train costs $10, my friend said."]);
    const laterMine = await assistantSaid(scope, ["Airport to hotel by train costs 2,520 yen, the assistant said."]);
    await drain();
    const shown = (id: string) => read(consolidator.calls.find((c) => read(c).facts.some((f) => f.id === id))!).observations.map((o) => o.id);
    expect(shown(later[0]!)).toContain(theirObs.id);
    expect(shown(later[0]!)).not.toContain(myObs.id);
    expect(shown(laterMine[0]!)).toContain(myObs.id);
    expect(shown(laterMine[0]!)).not.toContain(theirObs.id);
  });
});

describe("visibility — derived knowledge never widens who can see it", () => {
  it("each model call holds ONE visibility level; each observation is written at its facts' level", async () => {
    const scope = fresh();
    const tenantFacts = await remember(scope, ["The clubhouse opens at 6am."], TENANT);
    const boardFacts = await remember(scope, ["The board will fine unit 9 for the fence."], BOARD);
    const anaFacts = await remember(scope, ["Ana's dog is called Pepper."], priv("u-ana"));
    const benFacts = await remember(scope, ["Ben's dog is called Pepper too."], priv("u-ben"));
    await drain();

    const groups = [tenantFacts, boardFacts, anaFacts, benFacts];
    expect(consolidator.calls.length).toBe(4);
    for (const call of consolidator.calls) {
      const ids = read(call).facts.map((f) => f.id);
      // Every fact in a call comes from exactly one group.
      expect(groups.filter((g) => ids.some((id) => g.includes(id)))).toHaveLength(1);
    }
    const obs = await units(scope);
    const levelOf = (factId: string) => obs.find((o) => o.source_memory_ids.includes(factId))!;
    expect(levelOf(tenantFacts[0]!)).toMatchObject({ visibility: "tenant", audience: null, owner_user_id: null });
    expect(levelOf(boardFacts[0]!)).toMatchObject({ visibility: "audience", audience: "board" });
    expect(levelOf(anaFacts[0]!)).toMatchObject({ visibility: "private", owner_user_id: "u-ana" });
    expect(levelOf(benFacts[0]!)).toMatchObject({ visibility: "private", owner_user_id: "u-ben" });
  });

  it("a private fact is never shown another level's observation — not even a near-identical one", async () => {
    const scope = fresh();
    // Observations at three OTHER levels, all about the same thing.
    await remember(scope, ["The gym key is under the mat."], TENANT);
    await remember(scope, ["The gym key is under the mat."], BOARD);
    await remember(scope, ["The gym key is under the mat."], priv("u-ben"));
    await drain();
    expect(await units(scope)).toHaveLength(3);

    consolidator.calls.length = 0;
    await remember(scope, ["The gym key is under the mat."], priv("u-ana"));
    await drain();
    const [call] = consolidator.calls;
    expect(read(call!).observations).toEqual([]); // none of the three others' observations reached the model
    const ana = (await units(scope)).filter((o) => o.owner_user_id === "u-ana");
    expect(ana).toHaveLength(1);
  });

  it("the dedup probe never folds a private observation into another level's twin", async () => {
    const scope = fresh();
    await remember(scope, ["The water shutoff is in the garage."], TENANT);
    await drain();
    dedupReply = () => JSON.stringify({ action: "merge", text: "merged" });
    await remember(scope, ["The water shutoff is in the garage."], priv("u-ana"));
    await drain();
    expect(deduper.calls).toHaveLength(0); // no twin at Ana's level, so nothing to adjudicate
    const obs = await units(scope);
    expect(obs.map((o) => o.visibility).sort()).toEqual(["private", "tenant"]);
  });

  it("the observations shown to the model are re-checked against the level — a leaking recall is caught", async () => {
    const scope = fresh();
    await remember(scope, ["The board approved a fine for unit 9."], BOARD);
    await drain();
    const [boardObs] = await units(scope);
    const cfg = await engine.config(scope);
    // A recall that ignores the level and returns the board's observation for a resident's fact.
    const leakyRecall = async () => ({ results: [{ id: boardObs!.id } as never] });
    const ana = await remember(scope, ["Unit 9 is Ana's unit."], priv("u-ana"));
    sent.length = 0;
    const { runConsolidation } = await import("../index");
    consolidator.calls.length = 0;
    await runConsolidation(
      { scope, pool: db.pool, embed: hashEmbedder(TEST_DIMENSIONS), consolidator: consolidator.agent, deduper: deduper.agent, skills: engine.skills, recall: leakyRecall, cfg, log: { warn: () => undefined, error: () => undefined } },
      { scope, deadlineAt: Date.now() + 600_000, isAlive: async () => true, progress: async () => undefined },
      { callerRequested: true },
    );
    const calls = consolidator.calls.filter((c) => read(c).facts.some((f) => ana.includes(f.id)));
    expect(calls).toHaveLength(1);
    expect(read(calls[0]!).observations).toEqual([]);
  });

  it("recall narrowed to a visibility returns that level only, on every arm", async () => {
    const scope = fresh();
    await remember(scope, ["The elevator is out of service."], TENANT);
    await remember(scope, ["The elevator is out of service."], BOARD);
    await drain();
    const board: Viewer = { userId: "u-b", audiences: ["board"] };
    const all = await engine.recall(scope, board, { query: "elevator out of service", types: ["observation"] });
    expect(all.results).toHaveLength(2);
    const narrowed = await engine.recall(scope, board, { query: "elevator out of service", types: ["observation"], visibility: TENANT });
    expect(narrowed.results).toHaveLength(1);
    // Narrowing can never WIDEN: a resident asking for the board level sees nothing.
    const resident: Viewer = { userId: "u-r", audiences: [] };
    expect((await engine.recall(scope, resident, { query: "elevator out of service", types: ["observation"], visibility: BOARD })).results).toHaveLength(0);
  });
});

describe("dedup (§10)", () => {
  it("a create that restates an existing observation is folded into it when the deduper says merge", async () => {
    const scope = fresh();
    const [a] = await remember(scope, ["Trash pickup is on Tuesdays."]);
    await drain();
    // The model "forgets" the shown observation and creates a near-twin. (An EXACT restatement is
    // dropped by the repair step before dedup; this one differs in case and punctuation, so the probe decides.)
    dedupReply = () => JSON.stringify({ action: "merge", text: "Trash pickup is on Tuesdays (confirmed twice)." });
    consolidatorReply = (call) =>
      JSON.stringify({ creates: [{ text: "Observed: trash pickup is on Tuesdays", source_fact_ids: [read(call).facts[0]!.id], reason: "x" }], updates: [], deletes: [] });
    const [b] = await remember(scope, ["Trash still goes out Tuesdays."]);
    await drain();
    const obs = await units(scope);
    expect(obs).toHaveLength(1);
    expect(obs[0]!.text).toBe("Trash pickup is on Tuesdays (confirmed twice).");
    expect(obs[0]!.source_memory_ids.sort()).toEqual([a, b].sort());
    expect(deduper.calls).toHaveLength(1);
  });
});

describe("failures (§13)", () => {
  it("a batch whose reply is unusable is split until the bad fact fails alone; the rest consolidate", async () => {
    const scope = fresh();
    await engine.banks.ensure(scope);
    await engine.banks.update(scope, { config: { consolidationMaxAttempts: 1 } });
    const ids = await remember(scope, ["Fact one.", "Fact two POISON.", "Fact three.", "Fact four."]);
    consolidatorReply = (call) => (read(call).facts.some((f) => f.text.includes("POISON")) ? "not json at all" : createEach(call));
    await drain();

    const facts = await units(scope, "fact");
    const poison = facts.find((f) => f.text.includes("POISON"))!;
    expect(poison.consolidation_failed_at).not.toBeNull();
    expect(facts.filter((f) => f.id !== poison.id).every((f) => f.consolidated_at !== null)).toBe(true);
    expect(await units(scope)).toHaveLength(3);
    expect(ids).toHaveLength(4);

    // An explicit retry clears the mark and queues a run.
    consolidatorReply = createEach;
    const retried = await engine.consolidation.retryFailed(scope);
    expect(retried.reset).toBe(1);
    await drain();
    expect(await units(scope)).toHaveLength(4);
  });

  it("a fact a multi-fact reply ignored is asked again — alone, at the end — and stamped when it is still skipped", async () => {
    const scope = fresh();
    await remember(scope, ["Keep me.", "Chatter: hi there."]);
    consolidatorReply = (call) =>
      JSON.stringify({ creates: read(call).facts.filter((f) => f.text.startsWith("Keep")).map((f) => ({ text: f.text, source_fact_ids: [f.id], reason: "x" })), updates: [], deletes: [] });
    await drain();
    // First call had both; the chatter was then asked on its own (and skipped again: the model's real answer).
    expect(consolidator.calls.map((c) => read(c).facts.length)).toEqual([2, 1]);
    const facts = await units(scope, "fact");
    expect(facts.every((f) => f.consolidated_at !== null)).toBe(true);
    expect(await units(scope)).toHaveLength(1);
  });

  it("a response is dropped whole if a source fact changed under it; the fact stays pending", async () => {
    const scope = fresh();
    const [id] = await remember(scope, ["The lobby was repainted."]);
    let first = true;
    consolidatorReply = (call) => {
      if (first) {
        first = false;
        // Simulate a concurrent writer touching the fact while the model is thinking.
        void db.superuser(`UPDATE memory.memory_units SET updated_at = now() + interval '1 second' WHERE id = $1`, [id]);
      }
      return createEach(call);
    };
    const op = sent.find((m) => m.kind === "consolidation")!;
    sent.length = 0;
    await new Promise((r) => setTimeout(r, 0));
    const result = await engine.operations.run(op.id);
    // No progress this round → the run defers itself instead of spinning.
    expect(result).toBe("deferred");
    expect(await units(scope)).toHaveLength(0);
    expect((await units(scope, "fact"))[0]!.consolidated_at).toBeNull();
  });
});

describe("cascades (§11)", () => {
  it("re-ingesting a document removes the observations built from it AND their history", async () => {
    const scope = fresh();
    await remember(scope, ["The budget is $40k."], TENANT, { documentId: "doc-budget" });
    await drain();
    const [obs] = await units(scope);
    consolidatorReply = (call) =>
      JSON.stringify({ creates: [], updates: [{ observation_id: obs!.id, reason: "x", current_text: obs!.text, text: "The budget is $40k (reaffirmed).", source_fact_ids: [read(call).facts[0]!.id] }], deletes: [] });
    await remember(scope, ["The budget was reaffirmed at $40k."]);
    await drain();
    const historyBefore = await db.superuser(`SELECT 1 FROM memory.memory_observation_history WHERE tenant_id = $1`, [scope.tenantId]);
    expect(historyBefore).toHaveLength(1);

    consolidatorReply = () => JSON.stringify({ creates: [], updates: [], deletes: [] });
    await remember(scope, ["The budget is $55k."], TENANT, { documentId: "doc-budget" });
    expect(await units(scope)).toHaveLength(0);
    const historyAfter = await db.superuser(`SELECT 1 FROM memory.memory_observation_history WHERE tenant_id = $1`, [scope.tenantId]);
    expect(historyAfter).toHaveLength(0);
    // The surviving co-source is queued for re-consolidation.
    const survivor = (await units(scope, "fact")).find((f) => f.text.includes("reaffirmed"))!;
    expect(survivor.consolidated_at).toBeNull();
  });
});

describe("rounds", () => {
  it("a run that spends its round budget hands off to a successor instead of overrunning", async () => {
    const scope = fresh();
    await engine.banks.ensure(scope);
    await engine.banks.update(scope, { config: { consolidationMaxMemoriesPerRound: 2, consolidationBatchSize: 2 } });
    await remember(scope, ["A.", "B.", "C.", "D.", "E."]);
    const op = sent.find((m) => m.kind === "consolidation")!;
    sent.length = 0;
    expect(await engine.operations.run(op.id)).toBe("deferred");
    expect(await units(scope)).toHaveLength(2);
    await drain();
    expect(await units(scope)).toHaveLength(5);
  });
});
