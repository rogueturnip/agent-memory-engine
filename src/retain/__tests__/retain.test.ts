import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChain } from "../../integrity";
import { SKILL_RULES } from "../../engine";
import { memoryDate } from "../../recall/render";
import { SYSTEM, type MemoryScope, type Viewer } from "../../scope";
import { SKILL_CATALOG } from "../../skills/catalog.generated";
import { SkillRegistry } from "../../skills/registry";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../testing";
import { hashEmbedder, scriptedAgent } from "../../testing/models";
import { parseDefensePolicy } from "../defense";
import { retain, type RetainDeps } from "../index";

let db: TestDatabase;
const skills = new SkillRegistry(SKILL_CATALOG, SKILL_RULES);
const embed = hashEmbedder(TEST_DIMENSIONS);
let bankSeq = 0;
const freshScope = (tenantId = "org:r1"): MemoryScope => ({ tenantId, bankId: `main${++bankSeq}` });
const resident: Viewer = { userId: "u-res", audiences: [] };

const facts = (...list: object[]) => JSON.stringify({ facts: list });

function deps(reply: Parameters<typeof scriptedAgent>[0], extra: Partial<RetainDeps> = {}) {
  const { agent, calls } = scriptedAgent(reply);
  return { deps: { pool: db.pool, extractor: agent, embed, skills, chunkSize: 3000, chain: createChain(), ...extra } satisfies RetainDeps, calls };
}

async function rows<R>(sql: string, params: unknown[] = []) {
  return db.superuser<R>(sql, params);
}

beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("retain", () => {
  it("writes the documents of one request side by side, and links them to each other", async () => {
    const scope = freshScope();
    const { deps: d } = deps(() => facts());
    const day = (n: number) => new Date(Date.UTC(2026, 9, n));
    const out = await retain(d, scope, SYSTEM, {
      mode: "chunks",
      items: Array.from({ length: 10 }, (_, k) => ({ content: `The pool gate was checked on day ${k + 1}.`, eventDate: day(k + 1) })),
    });
    const ids = out.items.map((i) => i.factIds[0]!);
    expect(new Set(ids).size).toBe(10);
    const docs = await rows<{ n: number }>(`SELECT count(*)::int AS n FROM memory.memory_documents WHERE tenant_id = $1 AND bank_id = $2`, [scope.tenantId, scope.bankId]);
    expect(docs[0]!.n).toBe(10);
    // Day 1 and day 2 came in different documents of the same request: they are linked in time, and by meaning.
    const between = await rows<{ link_type: string }>(
      `SELECT DISTINCT link_type FROM memory.memory_links WHERE tenant_id = $1 AND bank_id = $2 AND from_unit_id = ANY ($3::uuid[]) AND to_unit_id = ANY ($3::uuid[]) ORDER BY 1`,
      [scope.tenantId, scope.bankId, [ids[0], ids[1]]],
    );
    expect(between.map((r) => r.link_type)).toEqual(["semantic", "temporal"]);
  });

  it("stores facts with entities, dates, visibility and the skill versions that made them", async () => {
    const scope = freshScope();
    const { deps: d, calls } = deps(() =>
      facts(
        { what: "The pool gate latch is broken", fact_kind: "event", occurred_start: "2026-10-20", occurred_end: "2026-10-20", fact_type: "world", entities: ["pool gate", "user"] },
        { what: "Maria (community manager) scheduled a repair for Friday", fact_kind: "event", occurred_start: "2026-10-20T15:00:00Z", fact_type: "world", entities: ["Maria", "pool gate"], causal_relations: [{ target_index: 0, relation_type: "caused_by" }] },
      ),
    );
    const out = await retain(d, scope, resident, {
      items: [{ content: "The pool gate latch broke yesterday. Maria will fix it Friday.", eventDate: new Date("2026-10-21T10:00:00Z"), visibility: { level: "private", ownerUserId: "u-res" } }],
    });
    expect(out.items[0]!.factIds).toHaveLength(2);

    // The model was given the extraction and causal skills, and the event date.
    expect(calls[0]!.system.join("\n")).toContain("What is worth keeping");
    expect(calls[0]!.system.join("\n")).toContain("caused_by");
    expect(calls[0]!.user.join("\n")).toContain("Event Date: Wednesday, October 21, 2026 (2026-10-21)");

    const units = await rows<{ text: string; visibility: string; owner_user_id: string; produced_by: Record<string, string>; occurred_start: Date }>(
      `SELECT text, visibility, owner_user_id, produced_by, occurred_start FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 ORDER BY occurred_start`,
      [scope.tenantId, scope.bankId],
    );
    expect(units.map((u) => u.text)).toEqual(["The pool gate latch is broken", "Maria (community manager) scheduled a repair for Friday"]);
    expect(units.every((u) => u.visibility === "private" && u.owner_user_id === "u-res")).toBe(true);
    expect(units[0]!.produced_by).toEqual({ "memory-fact-extraction": "3", "causal-links": "1" });

    const ents = await rows<{ canonical_name: string; mention_count: number }>(
      `SELECT canonical_name, mention_count FROM memory.memory_entities WHERE tenant_id = $1 AND bank_id = $2 ORDER BY canonical_name`,
      [scope.tenantId, scope.bankId],
    );
    expect(ents).toEqual([
      { canonical_name: "Maria", mention_count: 1 },
      { canonical_name: "pool gate", mention_count: 2 },
      { canonical_name: "user", mention_count: 1 },
    ]);

    const links = await rows<{ link_type: string }>(`SELECT link_type FROM memory.memory_links WHERE tenant_id = $1 AND bank_id = $2`, [scope.tenantId, scope.bankId]);
    expect(links.map((l) => l.link_type)).toContain("caused_by");
    expect(links.map((l) => l.link_type)).toContain("temporal");
  });

  it("keeps a month or a year exactly as extracted, whatever the fact's place in the batch", async () => {
    // Facts used to get `i * 10` ms added to every date, so a later fact's
    // "April" started 10 ms after midnight: recall no longer saw a month and
    // showed the answerer "Sat, Apr 1" — a precise day outside "the last month".
    const scope = freshScope();
    const { deps: d } = deps(() =>
      facts(
        { what: "Moved the herb pots to the balcony", fact_kind: "event", occurred_start: "2023-05-20", occurred_end: "2023-05-20", fact_type: "world", entities: ["user"] },
        { what: "Got a snake plant from their sister", fact_kind: "event", occurred_start: "2023-04-01", occurred_end: "2023-04-30", fact_type: "world", entities: ["user", "sister"] },
        { what: "Started keeping houseplants", fact_kind: "event", occurred_start: "2022-01-01", occurred_end: "2022-12-31", fact_type: "world", entities: ["user"] },
      ),
    );
    await retain(d, scope, resident, { items: [{ content: "My sister gave me a snake plant in April.", eventDate: new Date("2023-05-23T12:58:00Z"), visibility: { level: "private", ownerUserId: "u-res" } }] });
    const units = await rows<{ text: string; occurred_start: Date; occurred_end: Date; mentioned_at: Date }>(
      `SELECT text, occurred_start, occurred_end, mentioned_at FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 ORDER BY mentioned_at`,
      [scope.tenantId, scope.bankId],
    );
    const byText = new Map(units.map((u) => [u.text, u]));
    const plant = byText.get("Got a snake plant from their sister")!;
    expect(memoryDate({ occurredStart: plant.occurred_start.toISOString(), occurredEnd: plant.occurred_end.toISOString(), mentionedAt: plant.mentioned_at.toISOString() })).toBe(
      "[April 2023; mentioned Tue, May 23, 2023]",
    );
    const year = byText.get("Started keeping houseplants")!;
    expect(memoryDate({ occurredStart: year.occurred_start.toISOString(), occurredEnd: year.occurred_end.toISOString(), mentionedAt: null })).toBe("[2022]");
    // The order the facts were extracted in still holds, by when they were said.
    expect(units.map((u) => u.text)).toEqual(["Moved the herb pots to the balcony", "Got a snake plant from their sister", "Started keeping houseplants"]);
  });

  it("reuses an existing entity for a near-identical name that keeps the same company", async () => {
    const scope = freshScope();
    const first = deps(() => facts({ what: "Acme Plumbing fixed the boiler", fact_type: "world", entities: ["Acme Plumbing", "boiler"] }));
    await retain(first.deps, scope, SYSTEM, { items: [{ content: "a", eventDate: new Date("2026-10-01T00:00:00Z") }] });
    const second = deps(() => facts({ what: "ACME plumbing quoted a new boiler", fact_type: "world", entities: ["ACME plumbing", "boiler"] }));
    await retain(second.deps, scope, SYSTEM, { items: [{ content: "b", eventDate: new Date("2026-10-02T00:00:00Z") }] });
    const ents = await rows<{ canonical_name: string }>(`SELECT canonical_name FROM memory.memory_entities WHERE tenant_id = $1 AND bank_id = $2`, [scope.tenantId, scope.bankId]);
    expect(ents.map((e) => e.canonical_name).sort()).toEqual(["Acme Plumbing", "boiler"]);
  });

  it("re-retaining a document supersedes its facts: the new version is current, the old kept as history", async () => {
    const scope = freshScope();
    const v1 = deps(() => facts({ what: "Dues are $200 a month", fact_type: "world", entities: [] }));
    await retain(v1.deps, scope, SYSTEM, { items: [{ content: "v1", documentId: "budget" }] });
    const v2 = deps(() => facts({ what: "Dues are $220 a month", fact_type: "world", entities: [] }));
    await retain(v2.deps, scope, SYSTEM, { items: [{ content: "v2", documentId: "budget" }] });
    const units = await rows<{ text: string; status: string }>(`SELECT text, status FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 ORDER BY created_at`, [scope.tenantId, scope.bankId]);
    expect(units).toEqual([
      { text: "Dues are $200 a month", status: "superseded" },
      { text: "Dues are $220 a month", status: "active" },
    ]);
  });

  it("re-retaining an UNCHANGED document is free: no model call, the same facts (spec §7 step 6)", async () => {
    const scope = freshScope();
    const v = deps(() => facts({ what: "The pool opens May 1", fact_type: "world", entities: [] }));
    const first = await retain(v.deps, scope, SYSTEM, { items: [{ content: "pool notice", documentId: "notice" }] });
    const again = await retain(v.deps, scope, SYSTEM, { items: [{ content: "pool notice", documentId: "notice" }] });
    expect(v.calls).toHaveLength(1);
    expect(again.items[0]!.factIds).toEqual(first.items[0]!.factIds);
    expect(again.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("a document that yielded NO facts can be retained again (its chunks are replaced too)", async () => {
    const scope = freshScope();
    const v = deps(() => facts());
    await retain(v.deps, scope, SYSTEM, { items: [{ content: "small talk", documentId: "chat" }] });
    await retain(v.deps, scope, SYSTEM, { items: [{ content: "small talk, edited", documentId: "chat" }] });
    expect(v.calls).toHaveLength(2);
  });

  it("an unchanged document that yielded no facts is skipped too", async () => {
    const scope = freshScope();
    const v = deps(() => facts());
    await retain(v.deps, scope, SYSTEM, { items: [{ content: "small talk", documentId: "chat" }] });
    const again = await retain(v.deps, scope, SYSTEM, { items: [{ content: "small talk", documentId: "chat" }] });
    expect(v.calls).toHaveLength(1);
    expect(again.items[0]!.factIds).toEqual([]);
  });

  it("…but a changed body, visibility or tags is a full replace", async () => {
    const scope = freshScope();
    const v = deps(() => facts({ what: "Something", fact_type: "world", entities: [] }));
    await retain(v.deps, scope, SYSTEM, { items: [{ content: "body", documentId: "d" }] });
    await retain(v.deps, scope, SYSTEM, { items: [{ content: "body changed", documentId: "d" }] });
    await retain(v.deps, scope, SYSTEM, { items: [{ content: "body changed", documentId: "d", visibility: { level: "private", ownerUserId: "u-1" } }] });
    await retain(v.deps, scope, SYSTEM, { items: [{ content: "body changed", documentId: "d", visibility: { level: "private", ownerUserId: "u-1" }, tags: ["pool"] }] });
    expect(v.calls).toHaveLength(4);
  });

  it("ifExists 'keep' leaves an existing document alone, even when the new copy differs (backfill)", async () => {
    // A live turn and its later hydration carry different event times; the backfill must not re-extract it.
    const scope = freshScope();
    const v = deps(() => facts({ what: "The gym closes at 10pm", fact_type: "world", entities: [] }));
    const first = await retain(v.deps, scope, SYSTEM, { items: [{ content: "gym", documentId: "turn:1", eventDate: new Date("2026-10-01T10:00:00Z") }] });
    const kept = await retain(v.deps, scope, SYSTEM, {
      ifExists: "keep",
      items: [{ content: "gym", documentId: "turn:1", eventDate: new Date("2026-10-01T10:00:07Z") }],
    });
    expect(v.calls).toHaveLength(1);
    expect(kept.items[0]!.factIds).toEqual(first.items[0]!.factIds);
    expect(kept.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    // …and a document that does not exist yet is retained as usual.
    await retain(v.deps, scope, SYSTEM, { ifExists: "keep", items: [{ content: "pool", documentId: "turn:2" }] });
    expect(v.calls).toHaveLength(2);
  });

  it("a resident cannot file a memory as board-only or as someone else's", async () => {
    const scope = freshScope();
    const { deps: d, calls } = deps(() => facts());
    await expect(retain(d, scope, resident, { items: [{ content: "x", visibility: { level: "audience", audience: "board" } }] })).rejects.toThrow(/cannot see/);
    await expect(retain(d, scope, resident, { items: [{ content: "x", visibility: { level: "private", ownerUserId: "u-other" } }] })).rejects.toThrow(/cannot see/);
    expect(calls).toHaveLength(0); // refused before any model call
  });

  it("chunks mode stores structured events without calling a model", async () => {
    const scope = freshScope();
    const { deps: d, calls } = deps(() => {
      throw new Error("no model call expected");
    });
    const out = await retain(d, scope, SYSTEM, {
      mode: "chunks",
      items: [{ content: "Work order #41 (pool gate latch) was closed by Acme Plumbing.", eventDate: new Date("2026-10-24T09:00:00Z"), entities: [{ text: "Acme Plumbing" }], source: "event" }],
    });
    expect(calls).toHaveLength(0);
    expect(out.items[0]!.factIds).toHaveLength(1);
    const ents = await rows<{ canonical_name: string }>(`SELECT canonical_name FROM memory.memory_entities WHERE tenant_id = $1 AND bank_id = $2`, [scope.tenantId, scope.bankId]);
    expect(ents.map((e) => e.canonical_name)).toEqual(["Acme Plumbing"]);
  });

  it("a document keeps only its critical points — the full text is not stored twice", async () => {
    const scope = freshScope();
    const { deps: d, calls } = deps(() => facts({ what: "The landscaping contract renews on 2027-01-01", fact_kind: "event", occurred_start: "2027-01-01", fact_type: "world", entities: ["landscaping contract"] }));
    await retain(d, scope, SYSTEM, { items: [{ content: "LONG CONTRACT TEXT ...", documentId: "doc-7", source: "document" }] });
    expect(calls[0]!.system.join("\n")).toContain("Extract a fact for each of these");
    const [doc] = await rows<{ original_text: string | null }>(`SELECT original_text FROM memory.memory_documents WHERE tenant_id = $1 AND bank_id = $2`, [scope.tenantId, scope.bankId]);
    expect(doc!.original_text).toBeNull();
  });

  it("redacts secrets before the model sees them, and refuses a batch that is all blocked", async () => {
    const scope = freshScope();
    const key = ["sk", "live", "1234567890abcdefghijklmnop"].join("_");
    const { deps: d, calls } = deps(() => facts({ what: "Card on file noted", fact_type: "world", entities: [] }), {
      defense: parseDefensePolicy({ enabled: true, rules: [{ on: "sensitive_data", action: "redact" }] }),
    });
    await retain(d, scope, SYSTEM, { items: [{ content: `Use this key: ${key}` }] });
    expect(calls[0]!.user.join("\n")).not.toContain(key);
    expect(calls[0]!.user.join("\n")).toContain("[REDACTED:");

    const blocking = deps(() => facts(), { defense: parseDefensePolicy({ enabled: true, rules: [{ on: "sensitive_data", action: "block" }] }) });
    await expect(retain(blocking.deps, scope, SYSTEM, { items: [{ content: `key ${key}` }] })).rejects.toThrow(/blocked/);
  });

  it("asks the model to repair a broken envelope, and fails loudly if it never does", async () => {
    const scope = freshScope();
    const repaired = deps((_c, n) => (n === 1 ? "Sure! Here are the facts." : facts({ what: "Gym opens at 6am", fact_type: "world", entities: [] })));
    const out = await retain(repaired.deps, scope, SYSTEM, { items: [{ content: "gym" }] });
    expect(out.items[0]!.factIds).toHaveLength(1);
    expect(repaired.calls).toHaveLength(2);

    const broken = deps(() => "no json here");
    await expect(retain(broken.deps, freshScope(), SYSTEM, { items: [{ content: "x" }] })).rejects.toThrow(/facts/);
    expect(broken.calls).toHaveLength(4);
  });

  it("asks again, warmer, when most facts of a reply are not valid JSON", async () => {
    // At the first try's temperature this model repeats its slip; on a warmer repair turn it doesn't.
    const slip = '{"facts": [{"what": "Gym opens at 6am", "fact_type": "world", "entities": ["\\"Gym\\"]}]}';
    const model = deps((call) => ((call.temperature ?? 0) < 0.5 ? slip : facts({ what: "Gym opens at 6am", fact_type: "world", entities: [] })));
    const out = await retain(model.deps, freshScope(), SYSTEM, { items: [{ content: "gym" }] });
    expect(out.items[0]!.factIds).toHaveLength(1);
    expect(model.calls).toHaveLength(2);
    expect(model.calls[1]!.temperature).toBe(0.5);
    expect(model.calls[1]!.user.at(-1)).toMatch(/not valid JSON/);
  });
});
