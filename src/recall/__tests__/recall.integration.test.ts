import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withScope, type Tx } from "../../db";
import { MemoryError } from "../../errors";
import { uuidv7 } from "../../ids";
import { SYSTEM, visibilityColumns, type MemoryScope, type Viewer, type Visibility } from "../../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../testing";
import { countTokens } from "../../tokens";
import { capQueryTerms, runGraphArm, runSemanticAndBm25, runTemporalArm, tokenizeQuery, vectorLiteral, type ArmFilters, type TemporalRow } from "../arms";
import { recall, type RecallDeps } from "../index";
import type { RecallRequest, RecallSettings, Reranker } from "../types";

/**
 * Recall against a real Postgres (PGlite + pgvector), seeded directly with
 * SQL as SYSTEM. Every read in recall runs as the VIEWER, so the visibility
 * proofs here are proofs about row-level security reaching every arm.
 *
 * Each visibility fixture is built so that the hidden row would rank FIRST
 * for anyone allowed to see it — and the test shows that first — so "absent
 * for the resident" cannot be explained by it simply ranking too low.
 */

const A = (bankId: string): MemoryScope => ({ tenantId: "org:aaaa", bankId });
const B = (bankId: string): MemoryScope => ({ tenantId: "org:bbbb", bankId });

const resident: Viewer = { userId: "u-resident", audiences: [] };
const neighbour: Viewer = { userId: "u-neighbour", audiences: [] };
const board: Viewer = { userId: "u-board", audiences: ["board"] };

const BOARD: Visibility = { level: "audience", audience: "board" };
const NEIGHBOUR_PRIVATE: Visibility = { level: "private", ownerUserId: neighbour.userId! };

/** A unit vector with cosine `sim` to the query axis (axis 0), the rest on `axis`. */
function vec(sim: number, axis = 1): number[] {
  const v: number[] = Array.from({ length: TEST_DIMENSIONS }, () => 0);
  v[0] = sim;
  v[axis] = Math.sqrt(Math.max(0, 1 - sim * sim));
  return v;
}
const Q = vec(1);

let db: TestDatabase;

interface UnitSeed {
  text: string;
  factType?: "world" | "experience" | "observation";
  emb?: number[];
  vis?: Visibility;
  occurredStart?: string;
  occurredEnd?: string;
  tags?: string[];
  proof?: number;
  sources?: string[];
  chunkId?: string;
  documentId?: string;
}

async function unit(tx: Tx, s: MemoryScope, u: UnitSeed): Promise<string> {
  const id = uuidv7();
  const v = visibilityColumns(u.vis ?? { level: "tenant" });
  await tx.query(
    `INSERT INTO memory.memory_units (tenant_id, bank_id, id, text, fact_type, embedding, occurred_start, occurred_end,
       tags, proof_count, source_memory_ids, chunk_id, document_id, visibility, audience, owner_user_id)
     VALUES ($1, $2, $3, $4, $5, $6::vector, $7, $8, $9, $10, $11::uuid[], $12, $13, $14, $15, $16)`,
    [
      s.tenantId,
      s.bankId,
      id,
      u.text,
      u.factType ?? "world",
      u.emb ? vectorLiteral(u.emb) : null,
      u.occurredStart ?? null,
      u.occurredEnd ?? null,
      u.tags ?? [],
      u.proof ?? 1,
      u.sources ?? [],
      u.chunkId ?? null,
      u.documentId ?? null,
      v.visibility,
      v.audience,
      v.owner_user_id,
    ],
  );
  return id;
}

async function entity(tx: Tx, s: MemoryScope, name: string, units: string[]): Promise<string> {
  const id = uuidv7();
  await tx.query(`INSERT INTO memory.memory_entities (tenant_id, bank_id, id, canonical_name) VALUES ($1, $2, $3, $4)`, [
    s.tenantId,
    s.bankId,
    id,
    name,
  ]);
  for (const u of units) {
    await tx.query(`INSERT INTO memory.memory_unit_entities (tenant_id, bank_id, unit_id, entity_id) VALUES ($1, $2, $3, $4)`, [
      s.tenantId,
      s.bankId,
      u,
      id,
    ]);
  }
  return id;
}

async function link(tx: Tx, s: MemoryScope, from: string, to: string, type: string, weight: number): Promise<void> {
  await tx.query(
    `INSERT INTO memory.memory_links (tenant_id, bank_id, from_unit_id, to_unit_id, link_type, weight) VALUES ($1, $2, $3, $4, $5, $6)`,
    [s.tenantId, s.bankId, from, to, type, weight],
  );
}

function seed<T>(s: MemoryScope, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withScope(db.pool, s, SYSTEM, async (tx) => {
    await tx.query(`INSERT INTO memory.memory_banks (tenant_id, bank_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [s.tenantId, s.bankId]);
    return fn(tx);
  });
}

function deps(settings: Partial<RecallSettings> = {}, reranker?: Reranker): RecallDeps {
  return {
    pool: db.pool,
    embedQuery: () => Promise.resolve(Q),
    settings,
    reranker,
    now: () => new Date("2026-10-26T12:00:00Z"),
  };
}

const ids = (r: { results: { id: string }[] }) => r.results.map((x) => x.id);
const noFilters: ArmFilters = { tags: {}, updatedAfter: null, updatedBefore: null };

// ── fixtures ───────────────────────────────────────────────────────────────

const main = { A: {} as Record<string, string>, B: {} as Record<string, string> };
const graph: Record<string, string> = {};
const temporal: Record<string, string> = {};
const rrf: Record<string, string> = {};
const obs: Record<string, string> = {};

async function seedMain(s: MemoryScope): Promise<Record<string, string>> {
  return seed(s, async (tx) => {
    const hb = await unit(tx, s, { text: "heater heater pool heater replacement heater", emb: Q, vis: BOARD });
    const hp = await unit(tx, s, { text: "heater heater pool heater replacement heater", emb: Q, vis: NEIGHBOUR_PRIVATE });
    const t1 = await unit(tx, s, { text: "The pool heater broke", emb: vec(0.9) });
    const t2 = await unit(tx, s, { text: "Board elections are in March", emb: vec(0.5, 2), tags: ["governance"] });
    return { hb, hp, t1, t2 };
  });
}

beforeAll(async () => {
  db = await createTestDatabase();

  // Same text and embeddings in both tenants.
  main.A = await seedMain(A("main"));
  main.B = await seedMain(B("main"));

  Object.assign(
    graph,
    await seed(A("graph"), async (tx) => {
      const s = A("graph");
      const seedId = await unit(tx, s, { text: "Seed fact about the clubhouse", emb: Q });
      // Orthogonal to the query: reachable ONLY by expansion.
      const gh = await unit(tx, s, { text: "Renovation budget approved", emb: vec(0, 2), vis: BOARD });
      const gp = await unit(tx, s, { text: "Renovation budget approved", emb: vec(0, 3), vis: NEIGHBOUR_PRIVATE });
      const gv = await unit(tx, s, { text: "Pool towels restocked", emb: vec(0, 4) });
      await entity(tx, s, "Clubhouse", [seedId, gh, gp, gv]);
      for (const hidden of [gh, gp]) {
        await link(tx, s, seedId, hidden, "semantic", 1);
        await link(tx, s, seedId, hidden, "causes", 1);
      }
      return { seed: seedId, gh, gp, gv };
    }),
  );

  Object.assign(
    temporal,
    await seed(A("temporal"), async (tx) => {
      const s = A("temporal");
      // Entry point at the very start of "last week" (proximity 0), so spread
      // neighbours outrank it.
      const e1 = await unit(tx, s, { text: "Gate code changed to 4471", emb: vec(0.25), occurredStart: "2026-10-19T00:00:00Z" });
      const th = await unit(tx, s, { text: "Security contract signed", emb: vec(0.2, 2), occurredStart: "2026-09-01T00:00:00Z", vis: BOARD });
      const tp = await unit(tx, s, { text: "Security contract signed", emb: vec(0.2, 3), occurredStart: "2026-09-01T00:00:00Z", vis: NEIGHBOUR_PRIVATE });
      const tv = await unit(tx, s, { text: "Keypad batteries swapped", emb: vec(0.2, 4), occurredStart: "2026-09-02T00:00:00Z" });
      const old = await unit(tx, s, { text: "Fence painted", emb: vec(0.2, 5), occurredStart: "2026-01-02T00:00:00Z" });
      await link(tx, s, e1, th, "temporal", 1);
      await link(tx, s, e1, tp, "temporal", 1);
      await link(tx, s, e1, tv, "temporal", 0.5);
      return { e1, th, tp, tv, old };
    }),
  );

  Object.assign(
    rrf,
    await seed(A("rrf"), async (tx) => {
      const s = A("rrf");
      const both = await unit(tx, s, { text: "Roof leak repaired", emb: vec(0.8) });
      const sem = await unit(tx, s, { text: "Gutter cleaning scheduled", emb: vec(0.9) });
      const kw = await unit(tx, s, { text: "roof leak roof leak", emb: vec(0, 2) });
      return { both, sem, kw };
    }),
  );

  Object.assign(
    obs,
    await seed(A("obs"), async (tx) => {
      const s = A("obs");
      await tx.query(`INSERT INTO memory.memory_documents (tenant_id, bank_id, id, tags) VALUES ($1, $2, 'd1', '{manual}')`, [s.tenantId, s.bankId]);
      await tx.query(
        `INSERT INTO memory.memory_chunks (tenant_id, bank_id, chunk_id, document_id, chunk_index, chunk_text)
         VALUES ($1, $2, 'c1', 'd1', 0, 'Spring checklist: service the mower, sharpen the blades, check the oil.')`,
        [s.tenantId, s.bankId],
      );
      const w1 = await unit(tx, s, { text: "Mower serviced in spring", emb: vec(0.95), chunkId: "c1", documentId: "d1" });
      const w2 = await unit(tx, s, { text: "Mower blades replaced", emb: vec(0, 3) });
      await entity(tx, s, "Mower", [w1, w2]);
      const o1 = await unit(tx, s, { text: "Mower maintenance happens each spring", factType: "observation", emb: vec(0.97), sources: [w1], proof: 3 });
      const o2 = await unit(tx, s, { text: "Blades get replaced yearly", factType: "observation", emb: vec(0, 4), sources: [w2] });
      const o3 = await unit(tx, s, { text: "Blades get replaced yearly", factType: "observation", emb: vec(0, 5), sources: [w2], vis: BOARD });
      return { w1, w2, o1, o2, o3 };
    }),
  );
}, 60_000);

afterAll(async () => {
  await db.close();
});

// ── arms ───────────────────────────────────────────────────────────────────

describe("each arm finds what it should", () => {
  it("semantic + BM25 in one round trip", async () => {
    const out = await withScope(db.pool, A("main"), resident, (tx) =>
      runSemanticAndBm25(tx, A("main"), {
        types: ["world"],
        embedding: vectorLiteral(Q),
        semanticFloor: 0.3,
        semanticLimit: 10,
        bm25: { tsquery: "'pool' | 'heater'", floor: 0, limit: 10, textSearchConfig: "english" },
        filters: noFilters,
      }),
    );
    expect(out.semantic.map((r) => r.id)).toEqual([main.A.t1, main.A.t2]);
    expect(out.semantic[0]!.score).toBeCloseTo(0.9, 5);
    expect(out.bm25.map((r) => r.id)).toEqual([main.A.t1]);
  });

  it("semantic respects the tag clause", async () => {
    const r = await recall(deps({ enableGraphRetrieval: false }), A("main"), resident, {
      query: "elections",
      tags: ["governance"],
      tagsMatch: "any_strict",
    });
    expect(ids(r)).toEqual([main.A.t2]);
  });

  it("graph expands through a shared entity to a row no other arm can reach", async () => {
    const r = await recall(deps(), A("graph"), resident, { query: "clubhouse seed" });
    expect(ids(r)).toContain(graph.gv);
    const gv = r.results.find((x) => x.id === graph.gv)!;
    expect(gv.scores.semantic).toBeNull();
    expect(gv.scores.keyword).toBeNull();
  });

  it("derives a temporal window from 'what happened last week' and finds rows only by date", async () => {
    const r = await recall(deps({ enableGraphRetrieval: false }), A("temporal"), resident, {
      query: "what happened last week",
      queryTimestamp: "2026-10-26T12:00:00Z",
      trace: true,
    });
    const w = r.trace?.window as { start: string; end: string };
    expect(w.start).toBe("2026-10-19T00:00:00.000Z");
    expect(w.end.startsWith("2026-10-25T23:59:59")).toBe(true);
    // The same range comes back without a trace, for the answering model (dates worked out in code).
    expect(r.timeWindow).toEqual(w);
    expect(ids(r)).toContain(temporal.e1);
    expect(ids(r)).toContain(temporal.tv); // reached by spreading
    expect(ids(r)).not.toContain(temporal.old);
  });

  it("a query that names no time returns no range", async () => {
    const r = await recall(deps(), A("temporal"), resident, { query: "mower maintenance", queryTimestamp: "2026-10-26T12:00:00Z" });
    expect(r.timeWindow).toBeUndefined();
  });

  it("observations: graph reaches an observation through its sources' shared entity", async () => {
    const r = await recall(deps(), A("obs"), resident, { query: "mower maintenance", types: ["observation"] });
    expect(ids(r)).toContain(obs.o2);
    expect(r.results.find((x) => x.id === obs.o2)!.scores.semantic).toBeNull();
  });

  it("an observation says how many memories back it; a plain fact carries no count", async () => {
    // The covered fact is kept, to compare it with its observation.
    const r = await recall(deps(), A("obs"), resident, { query: "mower maintenance", types: ["observation", "world"], preferObservations: false });
    const byId = new Map(r.results.map((x) => [x.id, x]));
    expect(byId.get(obs.o1!)!.proofCount).toBe(3);
    expect(byId.get(obs.o2!)!.proofCount).toBe(1);
    const fact = r.results.find((x) => x.type === "world");
    expect(fact, "the query found no plain fact to compare with").toBeDefined();
    expect(fact!.proofCount).toBeUndefined();
  });
});

describe("who said it", () => {
  it("a fact is the person's or the assistant's; an observation takes its sources', `both` when it merges them", async () => {
    const s = A("speaker");
    const u = await seed(s, async (tx) => {
      const said = await unit(tx, s, { text: "The train from the airport is $10, a friend said", emb: vec(0.9) });
      const quoted = await unit(tx, s, { text: "The assistant quoted a taxi from the airport at 20,000 yen", factType: "experience", emb: vec(0.9, 1) });
      const theirs = await unit(tx, s, { text: "They take the train from the airport", factType: "observation", emb: vec(0.91), sources: [said] });
      const mine = await unit(tx, s, { text: "Taxis from the airport are expensive", factType: "observation", emb: vec(0.91, 1), sources: [quoted] });
      const mixed = await unit(tx, s, { text: "Getting from the airport: a $10 train, or a taxi", factType: "observation", emb: vec(0.92), sources: [said, quoted] });
      return { said, quoted, theirs, mine, mixed };
    });
    const r = await recall(deps(), s, resident, { query: "airport", types: ["world", "experience", "observation"], preferObservations: false });
    const speaker = new Map(r.results.map((x) => [x.id, x.speaker]));
    expect(Object.fromEntries(Object.entries(u).map(([k, id]) => [k, speaker.get(id)]))).toEqual({
      said: "person",
      quoted: "assistant",
      theirs: "person",
      mine: "assistant",
      mixed: "both",
    });
  });
});

describe("neither speaker crowds out the other", () => {
  // The assistant's long replies became many facts closer to the query than the person's one.
  async function talkative() {
    const s = A("talkative");
    const said = await seed(s, async (tx) => {
      for (let i = 0; i < 8; i++) await unit(tx, s, { text: `The assistant suggested painting tip ${i}`, factType: "experience", emb: vec(0.95 - i / 100) });
      return unit(tx, s, { text: "They follow flower artists on Instagram for ideas", emb: vec(0.6, 2) });
    });
    return { s, said };
  }

  it("the person's own fact makes a small cut", async () => {
    const { s, said } = await talkative();
    const r = await recall(deps({ budgetFixed: { low: 2, mid: 2, high: 2 } }), s, resident, { query: "painting inspiration", types: ["world", "experience"] });
    expect(r.results.map((x) => x.id)).toContain(said);
  });

  it("turned off, the assistant's facts fill it", async () => {
    const { s, said } = await talkative();
    const r = await recall(deps({ budgetFixed: { low: 2, mid: 2, high: 2 }, recallSpeakerMinShare: 0 }), s, resident, { query: "painting inspiration", types: ["world", "experience"] });
    expect(r.results.map((x) => x.id)).not.toContain(said);
  });
});

describe("fusion and reranking", () => {
  it("RRF puts a row found by two arms above rows found by one", async () => {
    const r = await recall(deps({ enableGraphRetrieval: false, enableTemporalRetrieval: false }), A("rrf"), resident, {
      query: "roof leak",
    });
    expect(ids(r)[0]).toBe(rrf.both);
    expect(new Set(ids(r))).toEqual(new Set([rrf.both, rrf.sem, rrf.kw]));
    const top = r.results[0]!;
    expect(top.scores.semantic).toBeCloseTo(0.8, 5);
    expect(top.scores.keyword).toBeGreaterThan(0);
    expect(top.scores.reranker).toBeNull();
    // Passthrough seeding at rank 0 with neutral recency/temporal/proof.
    expect(top.scores.final).toBeCloseTo(1, 10);
  });

  it("a scoring reranker reorders, and its normalised score is reported and floored", async () => {
    const rr: Reranker = {
      kind: "scoring",
      rerank: (_q, docs) => Promise.resolve(docs.map((d) => (d.includes("Gutter") ? 5 : -5))),
    };
    const r = await recall(deps({ enableGraphRetrieval: false, enableTemporalRetrieval: false }, rr), A("rrf"), resident, {
      query: "roof leak",
      minScores: { reranker: 0.5 },
    });
    expect(ids(r)).toEqual([rrf.sem]);
    expect(r.results[0]!.scores.reranker).toBeCloseTo(1 / (1 + Math.exp(-5)), 10);
  });

  it("a reranker that stops partway: unscored candidates follow with score 0", async () => {
    const rr: Reranker = { kind: "scoring", rerank: () => Promise.resolve([0.4]) };
    const r = await recall(deps({ enableGraphRetrieval: false, enableTemporalRetrieval: false }, rr), A("rrf"), resident, {
      query: "roof leak",
    });
    expect(ids(r)[0]).toBe(rrf.both);
    expect(r.results.slice(1).every((x) => x.scores.reranker === 0)).toBe(true);
  });

  it("enable_reranking=false downgrades cross_encoder to rrf", async () => {
    let called = false;
    const rr: Reranker = {
      kind: "scoring",
      rerank: (_q, d) => {
        called = true;
        return Promise.resolve(d.map(() => 1));
      },
    };
    await recall(deps({ enableReranking: false }, rr), A("rrf"), resident, { query: "roof leak" });
    expect(called).toBe(false);
  });

  it("interleave mode keeps fusion order with n − position scores", async () => {
    const r = await recall(deps({ enableGraphRetrieval: false, enableTemporalRetrieval: false }), A("rrf"), resident, {
      query: "roof leak",
      reranking: "interleave",
    });
    expect(r.results.map((x) => x.scores.final)).toEqual([3, 2, 1]);
  });
});

describe("prefer observations, budgets and includes", () => {
  it("prefer_observations removes the facts an observation already covers", async () => {
    const off = await recall(deps(), A("obs"), resident, { query: "mower maintenance", preferObservations: false });
    expect(ids(off)).toContain(obs.w1);
    const on = await recall(deps(), A("obs"), resident, { query: "mower maintenance", preferObservations: true });
    expect(ids(on)).toContain(obs.o1);
    expect(ids(on)).not.toContain(obs.w1);
  });

  it("drops the facts an observation covers by default; a bank or a request can keep them", async () => {
    // Long raw facts crowded the member's own events out of the token budget
    // (LongMemEval 2ce6a0f2); the observation already says what they say.
    const byDefault = await recall(deps(), A("obs"), resident, { query: "mower maintenance" });
    expect(ids(byDefault)).toContain(obs.o1);
    expect(ids(byDefault)).not.toContain(obs.w1);
    const bankOff = await recall(deps({ recallPreferObservations: false }), A("obs"), resident, { query: "mower maintenance" });
    expect(ids(bankOff)).toContain(obs.w1);
  });

  it("source facts, entities and chunks", async () => {
    const r = await recall(deps(), A("obs"), resident, {
      query: "mower maintenance",
      types: ["observation"],
      include: { sourceFacts: {}, chunks: { maxTokens: 5 } },
    });
    const o1 = r.results.find((x) => x.id === obs.o1)!;
    expect(o1.sourceFactIds).toEqual([obs.w1]);
    expect(o1.entities).toEqual(["Mower"]);
    expect(r.sourceFacts?.[obs.w1!]?.text).toBe("Mower serviced in spring");
    expect(r.sourceFactsTruncated).toBe(false);
    expect(Object.values(r.entities ?? {}).map((e) => e.canonicalName)).toEqual(["Mower"]);
    expect(r.chunks?.c1?.truncated).toBe(true);
    expect(countTokens(r.chunks!.c1!.text)).toBe(5);
  });

  it("chunks are dropped when a tag filter hides their document", async () => {
    const ask = (f: Partial<RecallRequest>) =>
      // Covered facts kept: the chunk test needs the raw fact w1 alongside its observation.
      recall(deps(), A("obs"), resident, { query: "mower maintenance", preferObservations: false, include: { chunks: {}, entities: null }, ...f });
    // No filter: the chunk comes back.
    const none = await ask({});
    expect(Object.keys(none.chunks ?? {})).toEqual(["c1"]);
    expect(none.entities).toBeUndefined();
    // `any [x]` keeps the untagged facts, but d1 is tagged `manual` → its chunk is dropped.
    const anyX = await ask({ tags: ["x"] });
    expect(ids(anyX)).toContain(obs.w1);
    expect(anyX.chunks).toEqual({});
    // `exact []` (untagged only) likewise keeps the facts and drops the tagged document.
    expect((await ask({ tags: [], tagsMatch: "exact" })).chunks).toEqual({});
    // A filter the document satisfies keeps it.
    expect(Object.keys((await ask({ tags: ["manual"] })).chunks ?? {})).toEqual(["c1"]);
  });

  it("max_tokens: greedy fit, top fact whole when nothing fits, none at 0", async () => {
    const full = await recall(deps(), A("rrf"), resident, { query: "roof leak" });
    expect(full.results.length).toBe(3);
    const one = await recall(deps(), A("rrf"), resident, { query: "roof leak", maxTokens: 1 });
    expect(ids(one)).toEqual([ids(full)[0]]);
    const none = await recall(deps(), A("rrf"), resident, { query: "roof leak", maxTokens: 0 });
    expect(none.results).toEqual([]);
    const firstTwo = countTokens(full.results[0]!.text) + countTokens(full.results[1]!.text);
    const two = await recall(deps(), A("rrf"), resident, { query: "roof leak", maxTokens: firstTwo });
    expect(ids(two)).toEqual(ids(full).slice(0, 2));
  });
});

// ── visibility proofs ─────────────────────────────────────────────────

describe("visibility: no arm ever returns a row the viewer may not see", () => {
  const semArgs = {
    types: ["world" as const],
    embedding: vectorLiteral(Q),
    semanticFloor: 0.3,
    semanticLimit: 10,
    bm25: { tsquery: "'heater'", floor: 0, limit: 10, textSearchConfig: "english" },
    filters: noFilters,
  };

  it("semantic + BM25: the hidden rows rank first for those allowed, and are absent for a resident", async () => {
    const asBoard = await withScope(db.pool, A("main"), board, (tx) => runSemanticAndBm25(tx, A("main"), semArgs));
    expect(asBoard.semantic[0]!.id).toBe(main.A.hb);
    expect(asBoard.bm25[0]!.id).toBe(main.A.hb);
    expect([...asBoard.semantic, ...asBoard.bm25].map((r) => r.id)).not.toContain(main.A.hp);

    const asNeighbour = await withScope(db.pool, A("main"), neighbour, (tx) => runSemanticAndBm25(tx, A("main"), semArgs));
    expect(asNeighbour.semantic[0]!.id).toBe(main.A.hp);

    const asResident = await withScope(db.pool, A("main"), resident, (tx) => runSemanticAndBm25(tx, A("main"), semArgs));
    const seen = [...asResident.semantic, ...asResident.bm25].map((r) => r.id);
    expect(seen).not.toContain(main.A.hb);
    expect(seen).not.toContain(main.A.hp);
    expect(seen).toContain(main.A.t1);
  });

  it("graph expansion: the hidden rows top the expansion for those allowed, and never reach a resident", async () => {
    const arm = (v: Viewer) =>
      withScope(db.pool, A("graph"), v, (tx) =>
        runGraphArm(tx, A("graph"), { factType: "world", seeds: [graph.seed!], limit: 10, filters: noFilters, timeoutMs: 10_000 }),
      );
    const b = await arm(board);
    expect(b[0]!.id).toBe(graph.gh);
    expect(b[0]!.activation).toBeCloseTo(Math.tanh(0.5) + 2, 10);
    expect(b.map((r) => r.id)).not.toContain(graph.gp);
    expect((await arm(neighbour))[0]!.id).toBe(graph.gp);
    expect((await arm(resident)).map((r) => r.id)).toEqual([graph.gv]);
  });

  it("temporal spreading: the hidden rows outrank the visible neighbour for those allowed, and never reach a resident", async () => {
    const window = { start: new Date("2026-10-19T00:00:00Z"), end: new Date("2026-10-25T23:59:59.999Z") };
    const arm = (v: Viewer) =>
      withScope(db.pool, A("temporal"), v, (tx) =>
        runTemporalArm(tx, A("temporal"), { types: ["world"], embedding: vectorLiteral(Q), window, filters: noFilters, budget: 50 }),
      );
    // The entry point sits on the window's first instant, so it is on time (1); the
    // ranking under test is among the rows spreading reached from it.
    const spread = (rows: TemporalRow[]) => rows.filter((x) => x.id !== temporal.e1).sort((x, y) => y.temporalScore - x.temporalScore);
    const all = await arm(board);
    expect(all.find((x) => x.id === temporal.e1)!.temporalScore).toBe(1);
    const b = spread(all);
    expect(b[0]!.id).toBe(temporal.th);
    expect(b[0]!.temporalScore).toBeCloseTo(0.7, 10); // 1.0 × 1.0 × 1.0 × 0.7
    expect(b.map((r) => r.id)).not.toContain(temporal.tp);
    expect(spread(await arm(neighbour))[0]!.id).toBe(temporal.tp);
    const r = await arm(resident);
    expect(r.map((x) => x.id).sort()).toEqual([temporal.e1, temporal.tv].sort());
    expect(r.find((x) => x.id === temporal.tv)!.temporalScore).toBeCloseTo(0.35, 10); // 0.5 × 0.7
  });

  it("end to end: a resident's recall holds no board or neighbour row in any bank; a board member's does hold board rows", async () => {
    const hidden = [main.A.hb, main.A.hp, graph.gh, graph.gp, temporal.th, temporal.tp, obs.o3];
    const asks: [string, RecallRequest][] = [
      ["main", { query: "pool heater" }],
      ["graph", { query: "clubhouse seed" }],
      ["temporal", { query: "what happened last week", queryTimestamp: "2026-10-26T12:00:00Z" }],
      ["obs", { query: "mower maintenance", types: ["observation"], include: { sourceFacts: {} } }],
    ];
    for (const [bank, req] of asks) {
      const r = await recall(deps(), A(bank), resident, req);
      const everything = [...ids(r), ...Object.keys(r.sourceFacts ?? {})];
      for (const h of hidden) expect(everything).not.toContain(h);
    }
    const boardMain = await recall(deps(), A("main"), board, { query: "pool heater" });
    expect(ids(boardMain)[0]).toBe(main.A.hb);
    const boardGraph = await recall(deps(), A("graph"), board, { query: "clubhouse seed" });
    expect(ids(boardGraph)).toContain(graph.gh);
    const boardTemporal = await recall(deps(), A("temporal"), board, {
      query: "what happened last week",
      queryTimestamp: "2026-10-26T12:00:00Z",
    });
    expect(ids(boardTemporal)).toContain(temporal.th);
    const boardObs = await recall(deps(), A("obs"), board, { query: "mower maintenance", types: ["observation"] });
    expect(ids(boardObs)).toContain(obs.o3);
  });

  it("tenant B never sees tenant A's rows, with identical text and embeddings", async () => {
    const aIds = new Set(Object.values(main.A));
    const bIds = new Set(Object.values(main.B));
    for (const v of [board, resident, neighbour]) {
      const ra = await recall(deps(), A("main"), v, { query: "pool heater" });
      const rb = await recall(deps(), B("main"), v, { query: "pool heater" });
      expect(ra.results.length).toBeGreaterThan(0);
      expect(ids(ra).every((id) => aIds.has(id))).toBe(true);
      expect(ids(rb).every((id) => bIds.has(id))).toBe(true);
    }
    // Board in B: B's board row first — never A's identical one.
    const rb = await recall(deps(), B("main"), board, { query: "pool heater" });
    expect(ids(rb)[0]).toBe(main.B.hb);
  });
});

// ── validation ─────────────────────────────────────────────────────────────

describe("validation order (§2)", () => {
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return "ok";
    } catch (e) {
      return e instanceof MemoryError ? e.code : String(e);
    }
  };

  it("a missing bank is NOT_FOUND, but only after shape checks", async () => {
    expect(await code(recall(deps(), A("nope"), resident, { query: "anything" }))).toBe("NOT_FOUND");
    expect(await code(recall(deps(), A("nope"), resident, { query: "?!" }))).toBe("INVALID_INPUT");
    expect(await code(recall(deps(), A("nope"), resident, { query: "x", types: ["bogus"] }))).toBe("INVALID_INPUT");
  });

  it("shape errors", async () => {
    const bad: RecallRequest[] = [
      { query: "x", tags: ["a"], tagGroups: [{ tags: ["b"] }] },
      { query: "x", temporalWindow: { start: "2026-10-02", end: "2026-10-01" } },
      { query: "x", queryTimestamp: "not a date" },
      { query: "x", tagGroups: [{ tags: ["a"], resolve: "fuzzy" }] },
      { query: "x", minScores: { reranker: 0.5 } },
    ];
    for (const req of bad) expect(await code(recall(deps(), A("main"), resident, req))).toBe("INVALID_INPUT");
  });

  it("only the legacy `opinion` type → empty result", async () => {
    expect(await recall(deps(), A("main"), resident, { query: "pool", types: ["opinion"] })).toEqual({ results: [] });
  });

  it("a caller-supplied window is used verbatim and the bank toggle can switch the arm off", async () => {
    const on = await recall(deps({ enableGraphRetrieval: false }), A("temporal"), resident, {
      query: "gate",
      temporalWindow: { start: "2026-10-19", end: "2026-10-20" },
      trace: true,
    });
    expect((on.trace?.window as { start: string }).start).toBe("2026-10-19T00:00:00.000Z");
    expect(ids(on)).toContain(temporal.e1);
    const off = await recall(deps({ enableGraphRetrieval: false, enableTemporalRetrieval: false }), A("temporal"), resident, {
      query: "gate",
      temporalWindow: { start: "2026-10-19", end: "2026-10-20" },
      trace: true,
    });
    expect(off.trace?.window).toBeNull();
  });

  it("the updated_at window narrows every arm", async () => {
    const r = await recall(deps(), A("main"), board, { query: "pool heater", createdBefore: "2000-01-01" });
    expect(r.results).toEqual([]);
  });
});

describe("BM25 term cap (§6.2) under row-level security", () => {
  const COMMON = "pool heater roof board meeting dues gate fence lawn mower budget vendor contract repair notice garage";

  it("keeps the bank's RAREST terms and drops stopwords, from statistics the viewer can see", async () => {
    const s = A("terms");
    await seed(s, async (tx) => {
      for (let i = 0; i < 3; i++) await unit(tx, s, { text: COMMON });
      await unit(tx, s, { text: "The zamboni needs servicing" });
    });
    // 16 common words, then a stopword and the one rare word: the old cap kept the first 16 and lost "zamboni".
    const tokens = tokenizeQuery(`${COMMON} what zamboni`);
    const kept = await withScope(db.pool, s, resident, (tx) => capQueryTerms(tx, s, tokens, { max: 16, selective: true, textSearchConfig: "english" }));
    expect(kept).toHaveLength(16);
    expect(kept).toContain("zamboni");
    expect(kept).not.toContain("what");
  });
});
