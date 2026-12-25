import { describe, expect, it } from "vitest";
import { countTokens } from "../../tokens";
import { mergeGraph, pickEntryPoints, proximity, selectTerms, tokenizeQuery, tsqueryText, type DatedRow } from "../arms";
import {
  applyFloors,
  balanceSpeakers,
  budgetChunks,
  budgetFacts,
  budgetSourceFacts,
  combinedScore,
  interleave,
  isCoarseRange,
  normaliseScores,
  passthroughBase,
  preferObservations,
  prepareLists,
  proofNorm,
  recencyScore,
  rerankText,
  rrfFuse,
  trimPool,
  type ArmLists,
  type Scored,
  type UnitPayload,
} from "../fusion";
import { parseInstant, stripLoneSurrogates, thinkingBudget } from "../index";
import { DEFAULT_RECALL_SETTINGS, type FactType } from "../types";

const e = (id: string, score: number, factType: FactType = "world") => ({ id, factType, score });
const lists = (p: Partial<ArmLists>): ArmLists => ({ semantic: [], bm25: [], graph: [], temporal: [], ...p });

describe("§3 thinking budget", () => {
  const s = DEFAULT_RECALL_SETTINGS;
  it("fixed: 100 / 300 / 1000, missing = mid", () => {
    expect(thinkingBudget("low", 4096, s)).toBe(100);
    expect(thinkingBudget(undefined, 4096, s)).toBe(300);
    expect(thinkingBudget("high", 4096, s)).toBe(1000);
  });
  it("adaptive: round(max_tokens × ratio) clamped to [20, 2000]", () => {
    const a = { ...s, recallBudgetFunction: "adaptive" as const };
    expect(thinkingBudget("mid", 4096, a)).toBe(307); // 307.2
    expect(thinkingBudget("low", 4096, a)).toBe(102); // 102.4
    expect(thinkingBudget("low", 100, a)).toBe(20); // 2.5 → floor
    expect(thinkingBudget("high", 10_000, a)).toBe(2000); // 2500 → ceiling
  });
  it("a per-level override applies only when > 0", () => {
    expect(thinkingBudget("low", 4096, { ...s, budgetOverrides: { low: 7, mid: 0, high: 0 } })).toBe(7);
    expect(thinkingBudget("mid", 4096, { ...s, budgetOverrides: { low: 7, mid: 0, high: 0 } })).toBe(300);
  });
});

describe("§9.2 fusion", () => {
  it("RRF sums 1/(60+rank) across arms, ranks from 1", () => {
    const out = rrfFuse(lists({ semantic: [e("a", 0.9), e("b", 0.8)], bm25: [e("b", 3), e("c", 1)], temporal: [e("a", 1)] }));
    expect(out.map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(out[0]!.fused).toBeCloseTo(2 / 61, 12);
    expect(out[1]!.fused).toBeCloseTo(1 / 62 + 1 / 61, 12);
    expect(out[2]!.fused).toBeCloseTo(1 / 62, 12);
    expect(out[1]!.ranks).toEqual({ semantic: 2, bm25: 1 });
    expect(out[1]!.semantic).toBe(0.8);
    expect(out[1]!.keyword).toBe(3);
  });

  it("each arm is sorted by its own score first, and the per-source cap truncates", () => {
    const p = prepareLists(lists({ graph: [e("x", 0.1), e("y", 2.5), e("z", 1)] }), 2);
    expect(p.graph.map((r) => r.id)).toEqual(["y", "z"]);
  });

  it("interleave round-robins in arm order, drops duplicates, fused = n − position", () => {
    const out = interleave(lists({ semantic: [e("a", 1), e("b", 1)], bm25: [e("c", 1), e("a", 1)] }));
    expect(out.map((c) => [c.id, c.fused])).toEqual([
      ["a", 3],
      ["c", 2],
      ["b", 1],
    ]);
  });

  it("trims only above the cap", () => {
    const c = rrfFuse(lists({ semantic: [e("a", 1), e("b", 1), e("c", 1)] }));
    expect(trimPool(c, 3)).toHaveLength(3);
    expect(trimPool(c, 2).map((x) => x.id)).toEqual(["a", "b"]);
  });

  it("refuses strategy boosts rather than ignoring them", () => {
    expect(() => rrfFuse(lists({}), { graph: "high" })).toThrow(/strategy boosts/);
  });
});

describe("§9.3 reranking and the combined score", () => {
  it("document text: bracketed long + ISO date, then context: text", () => {
    expect(rerankText({ text: "pool opens", context: "amenities", occurredStart: new Date("2026-05-03T10:00:00Z") })).toBe(
      "[May 03, 2026 (2026-05-03)] amenities: pool opens",
    );
    expect(rerankText({ text: "t", context: null, occurredStart: null })).toBe("t");
  });

  it("scores already in [0,1] are kept; otherwise sigmoid; NaN → 0", () => {
    expect(normaliseScores([0.2, 0.9])).toEqual([0.2, 0.9]);
    const n = normaliseScores([2, -1, Number.NaN]);
    expect(n[0]).toBeCloseTo(0.880797, 5);
    expect(n[1]).toBeCloseTo(0.268941, 5);
    expect(n[2]).toBe(0);
  });

  const anchor = new Date("2026-10-26T00:00:00Z");
  const at = (iso: string) => ({ occurredStart: new Date(iso), occurredEnd: null, mentionedAt: null });

  it("linear recency: clamp(1 − age/365, 0.1, 1)", () => {
    expect(recencyScore(at("2026-08-14T00:00:00Z"), anchor, "linear")).toBeCloseTo(0.8, 10); // 73 days
    expect(recencyScore(at("2025-01-01T00:00:00Z"), anchor, "linear")).toBe(0.1);
    expect(recencyScore(at("2027-01-01T00:00:00Z"), anchor, "linear")).toBe(1);
    expect(recencyScore({ occurredStart: null, occurredEnd: null, mentionedAt: null }, anchor, "linear")).toBe(0.5);
    expect(recencyScore(at("2026-08-14T00:00:00Z"), anchor, "none")).toBe(0.5);
  });

  it("exponential recency: 0.5^(age/90), 1 for the future", () => {
    expect(recencyScore(at("2026-07-28T00:00:00Z"), anchor, "exponential")).toBeCloseTo(0.5, 10); // 90 days
    expect(recencyScore(at("2026-04-29T00:00:00Z"), anchor, "exponential")).toBeCloseTo(0.25, 10); // 180 days
    expect(recencyScore(at("2026-12-01T00:00:00Z"), anchor, "exponential")).toBe(1);
  });

  it("a coarse month/year range ages from its end and caps at 0.5", () => {
    const month = { occurredStart: new Date("2026-10-01T00:00:00Z"), occurredEnd: new Date("2026-10-31T23:59:59.999Z") };
    expect(isCoarseRange(month.occurredStart, month.occurredEnd)).toBe(true);
    expect(isCoarseRange(month.occurredStart, new Date("2026-10-30T23:59:59.999Z"))).toBe(true); // 1 day short
    expect(isCoarseRange(month.occurredStart, new Date("2026-10-29T00:00:00Z"))).toBe(false);
    expect(isCoarseRange(new Date("2025-01-01T00:00:00Z"), new Date("2025-12-31T23:59:59.999Z"))).toBe(true);
    expect(recencyScore({ ...month, mentionedAt: null }, anchor, "linear")).toBe(0.5);
  });

  it("proof norm: clamp(0.5 + ln(n)/10, 0, 1), 0.5 below 1", () => {
    expect(proofNorm(1)).toBe(0.5);
    expect(proofNorm(10)).toBeCloseTo(0.5 + Math.log(10) / 10, 12);
    expect(proofNorm(1e6)).toBe(1);
    expect(proofNorm(0)).toBe(0.5);
    expect(proofNorm(null)).toBe(0.5);
  });

  it("combined = base × (1+0.2(r−.5)) × (1+0.2(t−.5)) × (1+0.1(p−.5))", () => {
    expect(combinedScore(0.8, 1, 0.5, 0.5)).toBeCloseTo(0.88, 12);
    expect(combinedScore(1, 0.1, 1, 1)).toBeCloseTo(0.92 * 1.1 * 1.05, 12);
  });

  it("passthrough seeding: 1 − 0.9 · rank / max(1, n − 1)", () => {
    expect(passthroughBase(0, 5)).toBe(1);
    expect(passthroughBase(4, 5)).toBeCloseTo(0.1, 12);
    expect(passthroughBase(0, 1)).toBe(1);
  });
});

function payload(id: string, factType: FactType, extra: Partial<UnitPayload> = {}): UnitPayload {
  return {
    id,
    factType,
    text: id,
    context: null,
    occurredStart: null,
    occurredEnd: null,
    mentionedAt: null,
    documentId: null,
    chunkId: null,
    tags: [],
    metadata: {},
    proofCount: null,
    sourceMemoryIds: [],
    inferred: false,
    ...extra,
  };
}

function scored(p: UnitPayload, final: number, reranker: number | null = null): Scored {
  return {
    cand: { id: p.id, factType: p.factType, fused: 0, ranks: {}, semantic: null, keyword: null, temporalProximity: null },
    payload: p,
    reranker,
    final,
  };
}

describe("§11.1 neither speaker crowds out the other", () => {
  const ids = (rows: ReturnType<typeof balanceSpeakers>) => rows.map((r) => r.payload.id).join(" ");
  // Six assistant facts ranked above the person's two, and an observation.
  const rows = [
    ...["a1", "a2", "a3", "a4", "a5", "a6"].map((id, i) => scored(payload(id, "experience"), 1 - i / 100)),
    scored(payload("o1", "observation"), 0.5),
    scored(payload("p1", "world"), 0.4),
    scored(payload("p2", "world"), 0.3),
  ];

  it("every prefix holds a quarter of each speaker while it has facts left", () => {
    expect(ids(balanceSpeakers(rows, 0.25))).toBe("a1 a2 a3 p1 a4 a5 a6 p2 o1");
  });

  it("keeps the ranking's order inside each speaker, and loses nothing", () => {
    const out = balanceSpeakers(rows, 0.5);
    expect(ids(out)).toBe("a1 p1 a2 p2 a3 a4 a5 a6 o1");
    expect(out).toHaveLength(rows.length);
  });

  it("changes nothing when one speaker has no facts, or when it is off", () => {
    const one = rows.filter((r) => r.payload.factType !== "world");
    expect(ids(balanceSpeakers(one, 0.25))).toBe(ids(one));
    expect(ids(balanceSpeakers(rows, 0))).toBe(ids(rows));
  });
});

describe("§10 floors and §11 prefer-observations", () => {
  it("floors are inclusive and AND-ed", () => {
    const rows = [scored(payload("a", "world"), 0.5, 0.9), scored(payload("b", "world"), 0.4, 0.9), scored(payload("c", "world"), 0.9, 0.2)];
    expect(applyFloors(rows, { final: 0.5 }).map((r) => r.payload.id)).toEqual(["a", "c"]);
    expect(applyFloors(rows, { final: 0.5, reranker: 0.9 }).map((r) => r.payload.id)).toEqual(["a"]);
  });

  it("drops world/experience rows covered by an observation inside the window", () => {
    const rows = [
      scored(payload("o1", "observation", { sourceMemoryIds: ["x"] }), 1),
      scored(payload("x", "world"), 0.9),
      scored(payload("y", "experience"), 0.8),
      scored(payload("o2", "observation", { sourceMemoryIds: ["y"] }), 0.7),
    ];
    expect(preferObservations(rows, 2).map((r) => r.payload.id)).toEqual(["o1", "y", "o2"]);
    expect(preferObservations(rows, 4).map((r) => r.payload.id)).toEqual(["o1", "o2"]);
  });
});

describe("§12 budgets", () => {
  const words = (n: number) => Array.from({ length: n }, () => " hello").join("");
  it("token counting assumption", () => {
    expect(countTokens(words(3))).toBe(3);
  });

  it("facts: greedy, skip what doesn't fit, keep walking", () => {
    const rows = [{ text: words(3) }, { text: words(4) }, { text: words(2) }];
    expect(budgetFacts(rows, 5)).toEqual([rows[0], rows[2]]);
  });

  it("facts: nothing fits → the top fact whole; max_tokens ≤ 0 → none", () => {
    const rows = [{ text: words(10) }, { text: words(12) }];
    expect(budgetFacts(rows, 5)).toEqual([rows[0]]);
    expect(budgetFacts(rows, 0)).toEqual([]);
  });

  it("chunks: the crossing chunk is cut to fit, flagged, and filling stops", () => {
    const out = budgetChunks(
      [
        { id: "c1", documentId: "d", chunkIndex: 0, text: words(3) },
        { id: "c2", documentId: "d", chunkIndex: 1, text: words(5) },
        { id: "c3", documentId: "d", chunkIndex: 2, text: words(1) },
      ],
      5,
    );
    expect(out.map((c) => [c.id, c.truncated])).toEqual([
      ["c1", false],
      ["c2", true],
    ]);
    expect(countTokens(out[1]!.text)).toBe(2);
  });

  it("source facts: per-observation budgets vs one shared budget", () => {
    const texts = new Map([
      ["s1", words(3)],
      ["s2", words(3)],
      ["s3", words(3)],
    ]);
    const obs = [{ sourceIds: ["s1", "s2"] }, { sourceIds: ["s3", "s1"] }];
    // each observation: 4 tokens → one source each
    expect(budgetSourceFacts(obs, texts, { shared: 0, perObservation: 4 })).toEqual(["s1", "s3"]);
    // shared 7 tokens over s1, s2, s3 in first-appearance order → s1, s2
    expect(budgetSourceFacts(obs, texts, { shared: 7, perObservation: -1 })).toEqual(["s1", "s2"]);
    expect(budgetSourceFacts(obs, texts, { shared: -1, perObservation: -1 })).toEqual(["s1", "s2", "s3"]);
  });
});

describe("arms: pure parts", () => {
  it("tokenises on non-word characters, unicode-aware", () => {
    expect(tokenizeQuery("What's the club's pool-policy? Café 2026!")).toEqual(["what", "s", "the", "club", "s", "pool", "policy", "café", "2026"]);
    expect(tokenizeQuery("?!  ...")).toEqual([]);
    expect(tsqueryText(["a", "b"], 16)).toBe("'a' | 'b'");
  });

  it("selective terms: drop stopwords, keep the rarest, ties by position, original order", () => {
    const tokens = ["the", "pool", "board", "roof", "dues"];
    const lex = [[], ["pool"], ["board"], ["roof"], ["due"]];
    const df = new Map([
      ["pool", 0.5],
      ["board", 0.9],
      ["due", 0.1],
    ]);
    // roof is absent from stats → df 0 → kept first; then due, pool
    expect(selectTerms(tokens, lex, df, 3)).toEqual(["pool", "roof", "dues"]);
  });

  it("graph merge: tanh(0.5·entities) + max semantic + max causal, then top B, then tags", () => {
    const out = mergeGraph(
      [
        { src: "entity", id: "a", score: 2, tags: [] },
        { src: "semantic", id: "a", score: 0.5, tags: [] },
        { src: "causal", id: "b", score: 0.9, tags: ["x"] },
        { src: "semantic", id: "c", score: 0.4, tags: [] },
      ],
      "world",
      2,
      { tags: ["x"], tagsMatch: "any_strict" },
    );
    // a = tanh(1) + 0.5 = 1.2616, b = 0.9, c cut by B=2; then any_strict [x] keeps only b.
    expect(out).toEqual([{ id: "b", factType: "world", activation: 0.9 }]);
    const all = mergeGraph([{ src: "entity", id: "a", score: 2, tags: [] }, { src: "semantic", id: "a", score: 0.5, tags: [] }], "world", 5, {});
    expect(all[0]!.activation).toBeCloseTo(Math.tanh(1) + 0.5, 12);
  });

  const w = { start: new Date("2026-10-01T00:00:00Z"), end: new Date("2026-10-09T00:00:00Z") };
  const row = (id: string, sim: number, day: number | null): DatedRow => ({
    id,
    factType: "world",
    similarity: sim,
    occurredStart: day === null ? null : new Date(Date.UTC(2026, 9, day, 12)),
    occurredEnd: null,
    mentionedAt: null,
  });

  const at = (iso: string) => ({ ...row("m", 1, null), occurredStart: new Date(iso) });
  const span = (from: string, to: string) => ({ ...row("m", 1, null), occurredStart: new Date(from), occurredEnd: new Date(to) });

  // Measured from the window's midpoint, a fact on its edge scored 0: asked about "last
  // month", something from 29 days ago was treated as off-topic. Anything inside the
  // window is on time; outside, it decays over half the window from the nearest edge.
  it("proximity: 1 anywhere inside the window, its edges included", () => {
    expect(proximity(at("2026-10-05T00:00:00Z"), w)).toBe(1);
    expect(proximity(at("2026-10-01T00:00:00Z"), w)).toBe(1);
    expect(proximity(at("2026-10-09T00:00:00Z"), w)).toBe(1);
    expect(proximity({ ...row("m", 1, null), mentionedAt: new Date("2026-10-03T00:00:00Z") }, w)).toBe(1);
  });

  it("proximity: outside, decays from the nearest edge to 0 at half the window away", () => {
    // The window is 8 days, so the scale is 4.
    expect(proximity(at("2026-10-11T00:00:00Z"), w)).toBeCloseTo(0.5, 12);
    expect(proximity(at("2026-09-29T00:00:00Z"), w)).toBeCloseTo(0.5, 12);
    expect(proximity(at("2026-10-13T00:00:00Z"), w)).toBe(0);
    expect(proximity(at("2026-12-01T00:00:00Z"), w)).toBe(0);
  });

  it("proximity: a range that overlaps the window is on time; one outside counts from its nearer end", () => {
    // "In Lisbon all of September" ran into the window: its midpoint is far, its end is not.
    expect(proximity(span("2026-09-01T00:00:00Z", "2026-10-02T00:00:00Z"), w)).toBe(1);
    // A month-level date that contains the whole window.
    expect(proximity(span("2026-10-01T00:00:00Z", "2026-10-31T23:59:59.999Z"), w)).toBe(1);
    // Ends 2 days before the window: half the scale away.
    expect(proximity(span("2026-09-01T00:00:00Z", "2026-09-29T00:00:00Z"), w)).toBeCloseTo(0.5, 12);
  });

  it("proximity: null without a date; a zero-length window is on time only at its own instant", () => {
    expect(proximity(row("m", 1, null), w)).toBeNull();
    const instant = { start: new Date("2026-10-05T00:00:00Z"), end: new Date("2026-10-05T00:00:00Z") };
    expect(proximity(at("2026-10-05T00:00:00Z"), instant)).toBe(1);
    expect(proximity(at("2026-10-05T00:00:01Z"), instant)).toBe(0);
  });

  it("entry points spread round-robin across 8 buckets", () => {
    // Day 1 bucket holds the 6 most similar rows; days 2..7 one row each.
    const pool = [
      ...[0.99, 0.98, 0.97, 0.96, 0.95, 0.94].map((s, i) => row(`d1-${i}`, s, 1)),
      ...[2, 3, 4, 5, 6, 7].map((d) => row(`d${d}`, 0.5 - d / 100, d)),
    ];
    const picks = pickEntryPoints(pool, w).map((r) => r.id);
    expect(picks).toHaveLength(10);
    // Round 1: best of each of the 7 non-empty buckets, most similar first.
    expect(picks.slice(0, 7)).toEqual(["d1-0", "d2", "d3", "d4", "d5", "d6", "d7"]);
    // Round 2+: only day 1 has more.
    expect(picks.slice(7)).toEqual(["d1-1", "d1-2", "d1-3"]);
    expect(pickEntryPoints(pool.slice(0, 4), w)).toHaveLength(4);
  });
});

describe("request parsing", () => {
  it("naive timestamps are UTC", () => {
    expect(parseInstant("2026-10-26", "x").toISOString()).toBe("2026-10-26T00:00:00.000Z");
    expect(parseInstant("2026-10-26T08:30:00", "x").toISOString()).toBe("2026-10-26T08:30:00.000Z");
    expect(parseInstant("2026-10-26T08:30:00+02:00", "x").toISOString()).toBe("2026-10-26T06:30:00.000Z");
    expect(() => parseInstant("yesterday-ish", "x")).toThrow(/valid date/);
  });

  it("strips lone surrogates, keeps pairs", () => {
    expect(stripLoneSurrogates("a\uD800b\uDC00c😀")).toBe("abc😀");
  });
});
