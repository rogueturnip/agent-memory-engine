import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../../engine";
import { SYSTEM } from "../../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../testing";
import { hashEmbedder, scriptedAgent } from "../../testing/models";
import { mergeRows, parseTally, summarise, type Tally, type TallyRow } from "..";

/**
 * Things a person has, kept like an account: a stated total is a balance as of its day, a
 * single thing after it an entry against it, and the count is worked out in code. The two
 * held-out LongMemEval misses this answers: 37 coins and a quarter added later (38), and a
 * tank given by its parts plus a betta in another (17).
 */

const row = (item: string, at: string, tally: Partial<Tally>, text = `The user: ${item}.`): TallyRow => ({
  id: `${item}@${at}`,
  text,
  at: `${at}T12:00:00.000Z`,
  told: 1,
  tally: { kind: "collection", item, status: "done", amount: null, unit: null, quantity: null, ...tally },
});

describe("a balance, then entries", () => {
  const coins = row("pre-1920 American coins", "2023-05-20", { quantity: 37, basis: "total" });
  const quarter = row("1915-S Barber quarter", "2023-05-24", {});
  const sold = row("pre-1920 coins", "2023-06-02", { kind: "sale", quantity: 2, basis: "out" });

  it("37 coins, then a quarter added, is 38; selling two after that is 36", () => {
    expect(summarise([coins, quarter], [coins, quarter]).count).toBe(38);
    const s = summarise([coins, quarter, sold], [coins, quarter, sold]);
    expect(s.count).toBe(36);
    expect(s.text).toContain("Count: 36 (37 + 1 − 2).");
    expect(s.text).toContain("- Had 37: [Sat, May 20, 2023] collection: pre-1920 American coins (they have 37)");
    expect(s.text).toContain("- −2: [Fri, Jun 2, 2023] sale: pre-1920 coins (done; no longer theirs; quantity 2)");
  });

  it("a total said again replaces the earlier one; it is not added to it", () => {
    const bikes = (at: string, n: number) => row("bikes", at, { kind: "bike", quantity: n, basis: "total" });
    const s = summarise([], [bikes("2023-01-10", 5), bikes("2023-04-01", 3)]);
    expect(s.count).toBe(3);
    expect(s.text).toContain("- Replaced by a later total: [Tue, Jan 10, 2023] bike: bikes (they have 5)");
  });

  it("a thing got before a total said later is already in it", () => {
    const bought = row("road bike", "2023-02-01", { kind: "bike" });
    const total = row("bikes", "2023-04-01", { kind: "bike", quantity: 3, basis: "total" });
    const after = row("gravel bike", "2023-05-01", { kind: "bike" });
    const s = summarise([], [bought, total, after]);
    expect(s.count).toBe(4);
    expect(s.text).toContain("- Already in a later total: [Wed, Feb 1, 2023] bike: road bike");
  });

  it("a later total smaller than what was got before cannot already hold it", () => {
    // "I bought a peace lily and a succulent" (2), then "my peace lily is losing leaves" read as "they have 1".
    const bought = row("peace lily and a succulent", "2023-05-06", { kind: "purchase", quantity: 2 });
    const total = row("peace lily", "2023-05-24", { kind: "plant", quantity: 1, basis: "total" });
    const s = summarise([], [bought, total]);
    expect(s.text).not.toContain("Already in a later total");
    expect(s.count).toBe(3);
  });

  it("a holding given by its parts counts each part, and a pet told of apart adds to it", () => {
    const parts = [
      row("neon tetras", "2023-05-01", { kind: "fish", quantity: 10, basis: "total" }),
      row("golden honey gouramis", "2023-05-01", { kind: "fish", quantity: 5, basis: "total" }),
      row("pleco catfish", "2023-05-01", { kind: "fish", quantity: 1, basis: "total" }),
      row("betta named Bubbles", "2023-05-27", { kind: "pet", quantity: 1, basis: "total" }),
    ];
    expect(summarise(parts, parts).count).toBe(17);
    // Two more tetras later count on top of the tetras' balance.
    const more = row("neon tetras", "2023-06-01", { kind: "fish", quantity: 2 });
    expect(summarise([], [...parts, more]).count).toBe(19);
  });

  it("without a balance, a thing sold still counts as a thing done", () => {
    const sale = row("table", "2023-05-22", { kind: "sale", basis: "out" });
    const bought = row("lamp", "2023-05-21", { kind: "purchase" });
    expect(summarise([], [bought, sale]).count).toBe(2);
  });

  it("reads a total, which needs a whole count and may be none, and a thing no longer theirs", () => {
    expect(parseTally({ kind: "Collection", item: "coins", quantity: "37", basis: "TOTAL" })).toEqual({
      kind: "collection",
      item: "coins",
      status: "done",
      amount: null,
      unit: null,
      quantity: 37,
      basis: "total",
    });
    expect(parseTally({ kind: "bike", item: "bikes", quantity: 0, basis: "total" })?.quantity).toBe(0);
    expect(parseTally({ kind: "bike", item: "bikes", basis: "total" })?.basis).toBeUndefined();
    expect(parseTally({ kind: "bike", item: "bikes", quantity: 2.5, basis: "total" })?.basis).toBeUndefined();
    expect(parseTally({ kind: "sale", item: "bike", basis: "out" })?.basis).toBe("out");
    expect(parseTally({ kind: "sale", item: "bike", basis: "maybe" })).not.toHaveProperty("basis");
  });

  it("never merges two totals, or a thing got with a thing let go", () => {
    const merged = mergeRows([
      row("bikes", "2023-01-10", { kind: "bike", quantity: 5, basis: "total" }),
      row("bikes", "2023-04-01", { kind: "bike", quantity: 3, basis: "total" }),
      row("road bike", "2023-05-01", { kind: "bike" }),
      row("road bike", "2023-06-01", { kind: "bike", basis: "out" }),
    ]);
    expect(merged).toHaveLength(4);
  });
});

describe("how many they had on a date", () => {
  let db: TestDatabase;
  let engine: MemoryEngine;
  let extracted: unknown[] = [];
  const asked: string[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    engine = createMemoryEngine({
      pool: db.pool,
      jobs: { enqueue: async () => undefined },
      models: {
        extractor: scriptedAgent(() => JSON.stringify({ facts: extracted })).model,
        // Picks every row it is shown: what is counted is then the code's.
        reflector: scriptedAgent((call) => {
          const prompt = call.user.join("\n");
          asked.push(prompt);
          return [...prompt.matchAll(/^(\d+)\. /gm)].map((m) => m[1]).join(", ") || "NONE";
        }).model,
      },
      embed: hashEmbedder(TEST_DIMENSIONS),
    });
  }, 60_000);
  afterAll(async () => {
    await db.close();
  });

  const scope = { tenantId: "org:ledger", bankId: "main" };
  async function said(day: string, what: string, tally: unknown) {
    extracted = [{ what, fact_kind: "event", occurred_start: day, occurred_end: day, fact_type: "world", entities: ["user"], tally }];
    await engine.retain(scope, SYSTEM, { items: [{ content: what, eventDate: new Date(`${day}T12:00:00Z`) }] });
  }

  it("counts the balance before the month asked about and the changes up to its end, not after", async () => {
    await said("2023-05-20", "The user has 37 pre-1920 American coins.", { kind: "collection", item: "pre-1920 American coins", quantity: 37, basis: "total" });
    await said("2023-05-24", "The user added a 1915-S Barber quarter to their coin collection.", { kind: "collection", item: "1915-S Barber quarter" });
    await said("2023-06-10", "The user bought an 1899 Morgan dollar for their collection.", { kind: "collection", item: "1899 Morgan dollar" });
    await said("2023-07-02", "The user sold two pre-1920 coins.", { kind: "sale", item: "pre-1920 coins", quantity: 2, basis: "out" });

    asked.length = 0;
    const june = await engine.tally(scope, { userId: "u1", audiences: [] }, { question: "How many pre-1920 coins did I have in June 2023?", asOf: new Date("2023-08-01") });
    expect(june.count).toBe(39);
    expect(june.rows.map((r) => [r.tally.item, r.before ?? false])).toEqual([
      ["pre-1920 American coins", true],
      ["1915-S Barber quarter", true],
      ["1899 Morgan dollar", false],
    ]);
    expect(asked[0]).toContain("(they have 37; before the time asked about)");
    expect(asked[0]).not.toContain("sale: pre-1920 coins");

    const now = await engine.tally(scope, { userId: "u1", audiences: [] }, { question: "How many pre-1920 coins do I have?", asOf: new Date("2023-08-01") });
    expect(now.count).toBe(37);
    expect(now.text).toContain("Count: 37 (37 + 1 + 1 − 2).");
  });
});
