import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import type { MemoryScope, Viewer } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent, type ScriptedCall, type ScriptedReply } from "../testing/models";

/**
 * Memory as known at a moment (`knownAt`, issue #8): what the engine knew then. Facts count from when they were
 * SAID, not when the rows were stored: every conversation here is retained today, dated in 2023,
 * as an import would be. A fact superseded later is current as of an earlier moment; one
 * superseded by then is not.
 */

let db: TestDatabase;
let engine: MemoryEngine;
let extracted: unknown[] = [];
let reply: (call: ScriptedCall) => ScriptedReply = () => "NONE";
const reflector = scriptedAgent((call) => reply(call));

const viewer: Viewer = { userId: "u1", audiences: [] };
let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:asof${++n}`, bankId: "main" });
const day = (d: string) => new Date(`${d}T12:00:00Z`);

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async () => undefined },
    models: { extractor: scriptedAgent(() => JSON.stringify({ facts: extracted })).model, reflector: reflector.model },
    embed: hashEmbedder(TEST_DIMENSIONS),
  });
}, 60_000);
afterAll(async () => {
  await db.close();
});

const fact = (what: string, tally?: unknown) => ({ what, fact_kind: "conversation", fact_type: "world", entities: ["user"], ...(tally ? { tally } : {}) });

/** One conversation, said on `on`, retained now; `documentId` sends a version of one again. */
async function said(scope: MemoryScope, on: string, facts: unknown[], documentId?: string): Promise<string[]> {
  extracted = facts;
  const out = await engine.retain(scope, viewer, {
    items: [{ content: "a conversation", eventDate: day(on), ...(documentId ? { documentId } : {}) }],
  });
  return out.items.flatMap((i) => i.factIds);
}

const texts = async (scope: MemoryScope, request: Parameters<MemoryEngine["recall"]>[2]) =>
  (await engine.recall(scope, viewer, request)).results.map((r) => [r.text, r.status ?? "active"]).sort();

describe("recall as known at a moment", () => {
  it("leaves out what was said after it, by when it was said, not when it was stored", async () => {
    const scope = fresh();
    await said(scope, "2023-01-10", [fact("The user lives in Boston.")]);
    await said(scope, "2023-06-01", [fact("The user moved to Denver.")]);
    const q = { query: "where does the user live Boston Denver", types: ["world"] };
    expect(await texts(scope, q)).toEqual([
      ["The user lives in Boston.", "active"],
      ["The user moved to Denver.", "active"],
    ]);
    expect(await texts(scope, { ...q, knownAt: day("2023-03-01") })).toEqual([["The user lives in Boston.", "active"]]);
  });

  it("a fact superseded later is current then, unmarked; superseded by then, it is gone", async () => {
    const scope = fresh();
    await said(scope, "2023-01-10", [fact("The user works at Acme.")], "job");
    await said(scope, "2023-05-01", [fact("The user works at Globex.")], "job");
    const q = { query: "where does the user work Acme Globex", types: ["world"] };
    expect(await texts(scope, q)).toEqual([["The user works at Globex.", "active"]]);
    expect(await texts(scope, { ...q, include: { history: true } })).toEqual([
      ["The user works at Acme.", "superseded"],
      ["The user works at Globex.", "active"],
    ]);
    // Both versions were stored today; the second was said on May 1, 2023.
    expect(await texts(scope, { ...q, knownAt: day("2023-03-01") })).toEqual([["The user works at Acme.", "active"]]);
    expect(await texts(scope, { ...q, knownAt: day("2023-06-01") })).toEqual([["The user works at Globex.", "active"]]);
  });

  it("an observation stands at a moment only when every fact it was built from did", async () => {
    const scope = fresh();
    const [acme] = await said(scope, "2023-01-10", [fact("The user works at Acme.")]);
    const [paris] = await said(scope, "2023-05-01", [fact("The user visited Paris.")]);
    // Two observations, as consolidation would write them: one from Acme, one from both.
    for (const [text, sources] of [
      ["The user is employed at Acme.", [acme]],
      ["The user works at Acme and travels.", [acme, paris]],
    ] as const) {
      await db.fixture(
        `INSERT INTO memory.memory_units (tenant_id, bank_id, id, text, fact_type, embedding, source_memory_ids, mentioned_at, visibility, audience, owner_user_id)
         SELECT tenant_id, bank_id, gen_random_uuid(), $3, 'observation', embedding, $4::uuid[], now(), visibility, audience, owner_user_id
           FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = $5`,
        [scope.tenantId, scope.bankId, text, [...sources], acme],
      );
    }
    const q = { query: "user employed works Acme travels", types: ["observation"] };
    expect((await texts(scope, q)).map(([t]) => t)).toEqual(["The user is employed at Acme.", "The user works at Acme and travels."]);
    expect((await texts(scope, { ...q, knownAt: day("2023-03-01") })).map(([t]) => t)).toEqual(["The user is employed at Acme."]);
  });

  it("is not `queryTimestamp`: asking from a moment a little behind the clock hides nothing", async () => {
    const scope = fresh();
    await said(scope, "2023-03-26", [fact("The user lives in Boston.")]);
    // Said on the 26th at noon; asked "at" 9am that day, as a host whose clock is behind might.
    expect(await texts(scope, { query: "Boston", types: ["world"], queryTimestamp: "2023-03-26T09:00:00Z" })).toEqual([["The user lives in Boston.", "active"]]);
  });

  it("cannot be combined with history, which shows what is not current", async () => {
    const scope = fresh();
    await said(scope, "2023-01-10", [fact("The user lives in Boston.")]);
    await expect(engine.recall(scope, viewer, { query: "Boston", knownAt: day("2023-03-01"), include: { history: true } })).rejects.toThrow(/include\.history/);
  });
});

describe("the ledger as known at a moment", () => {
  it("counts only what had been said by then", async () => {
    const scope = fresh();
    await said(scope, "2023-02-01", [fact("The user bought a road bike.", { kind: "purchase", item: "road bike" })]);
    await said(scope, "2023-04-01", [fact("The user bought a gravel bike.", { kind: "purchase", item: "gravel bike" })]);
    reply = (call) => [...call.user.join("\n").matchAll(/^(\d+)\. /gm)].map((m) => m[1]).join(", ") || "NONE";
    const r = await engine.tally(scope, viewer, { question: "How many bikes did I buy?", knownAt: day("2023-03-01") });
    expect(r.rows.map((x) => x.tally.item)).toEqual(["road bike"]);
    expect(r.count).toBe(1);
  });
});

describe("reflect as known at a moment", () => {
  it("known at a date, its searches read memory as it stood then", async () => {
    const scope = fresh();
    await engine.banks.ensure(scope);
    await engine.banks.update(scope, { config: { enableAutoConsolidation: false } });
    await said(scope, "2023-01-10", [fact("The user lives in Boston.")]);
    await said(scope, "2023-06-01", [fact("The user moved to Denver.")]);
    let closing = "";
    reply = (call) => {
      const user = call.user.join("\n");
      if (call.tools.length === 0 && user.includes("## Now write the final answer")) {
        closing = user;
        return "You live in Boston.\nANSWER FOUND: yes";
      }
      if (call.toolChoice === "required") return { toolCalls: [{ name: "answer_ready", args: { answer_found: true } }] };
      return { toolCalls: [{ name: call.toolChoice, args: { query: "where does the user live Boston Denver" } }] };
    };
    await engine.reflect(scope, viewer, { query: "Where do I live?", knownAt: day("2023-03-01") });
    expect(closing).toContain("The user lives in Boston.");
    expect(closing).not.toContain("Denver");
    // Asked from that day without knownAt, it still knows everything: asOf is only "today".
    await engine.reflect(scope, viewer, { query: "Where do I live?", asOf: day("2023-03-01") });
    expect(closing).toContain("Denver");
  });
});
