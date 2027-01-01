import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../../engine";
import { SYSTEM } from "../../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../testing";
import { hashEmbedder, scriptedAgent } from "../../testing/models";
import { analyzeQueryTime } from "../../recall/temporal-query";
import { inWindow, mergeRows, parsePicks, upTo, pickPrompt, parseTally, summarise, type TallyRow } from "..";

/**
 * The ledger end to end: extraction writes each countable thing as a tally with its fact,
 * the model picks rows, code counts. The extractor here replies with a fixed list of facts;
 * the picker with fixed row numbers, so every count below is the code's.
 */

const fact = (what: string, tally: unknown, factType: "world" | "assistant" = "world") => ({
  what,
  fact_kind: "event",
  occurred_start: "2023-03-01",
  occurred_end: "2023-03-01",
  fact_type: factType,
  entities: ["user"],
  tally,
});

let db: TestDatabase;
let engine: MemoryEngine;
let picks = "NONE";
const asked: string[] = [];
let extracted: unknown[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async () => undefined },
    models: {
      extractor: scriptedAgent(() => JSON.stringify({ facts: extracted })).model,
      reflector: scriptedAgent((call) => (asked.push(call.user.join("\n")), picks)).model,
    },
    embed: hashEmbedder(TEST_DIMENSIONS),
  });
}, 60_000);
afterAll(async () => {
  await db.close();
});

const VIEWER = { userId: "u1", audiences: [] };

async function told(scope: { tenantId: string; bankId: string }, facts: unknown[], eventDate: string, owner?: string) {
  extracted = facts;
  await engine.retain(scope, SYSTEM, {
    items: [
      {
        content: "a conversation",
        eventDate: new Date(eventDate),
        ...(owner ? { visibility: { level: "private" as const, ownerUserId: owner } } : {}),
      },
    ],
  });
}

describe("tally", () => {
  it("stores the person's countable things, not the assistant's", async () => {
    const scope = { tenantId: "org:t1", bankId: "main" };
    await told(
      scope,
      [
        fact("The user bought a sofa for $800.", { kind: "Purchase", item: "sofa", amount: "$800", unit: "USD" }),
        fact("The assistant suggested a $300 armchair.", { kind: "purchase", item: "armchair", amount: 300, unit: "USD" }, "assistant"),
        fact("The user likes blue.", { kind: "preference" }),
      ],
      "2023-03-01",
    );
    const rows = await db.superuser<{ text: string; tally: unknown }>(`SELECT text, tally FROM memory.memory_units WHERE tenant_id = $1 ORDER BY text`, [scope.tenantId]);
    expect(rows).toEqual([
      { text: "The assistant suggested a $300 armchair.", tally: null },
      { text: "The user bought a sofa for $800.", tally: { kind: "purchase", item: "sofa", status: "done", amount: 800, unit: "USD", quantity: null } },
      { text: "The user likes blue.", tally: null },
    ]);
  });

  it("counts and sums only the rows the model picks, oldest first, with the working shown", async () => {
    const scope = { tenantId: "org:t2", bankId: "main" };
    const mattress = fact("The user ordered a Casper mattress for $600.", { kind: "purchase", item: "Casper mattress", amount: 600, unit: "USD" });
    await told(scope, [{ ...mattress, occurred_start: "2023-04-02", occurred_end: "2023-04-02" }], "2023-04-02");
    await told(
      scope,
      [
        fact("The user bought two bookshelves for $150.", { kind: "purchase", item: "bookshelf", amount: 150, unit: "USD", quantity: 2 }),
        fact("The user bought a lamp.", { kind: "purchase", item: "lamp" }),
      ],
      "2023-03-01",
    );
    picks = "Rows 1 and 3.";
    asked.length = 0;
    const r = await engine.tally(scope, VIEWER, { question: "How many pieces of furniture did I buy?", asOf: new Date("2023-05-01") });
    expect(r.rows.map((x) => x.tally.item)).toEqual(["bookshelf", "lamp", "Casper mattress"]);
    expect(r.counted.map((x) => x.tally.item)).toEqual(["bookshelf", "Casper mattress"]);
    expect(r.count).toBe(3); // two bookshelves and a mattress
    expect(r.totals).toEqual([{ unit: "USD", amount: 750 }]);
    expect(r.text).toContain("Count: 3. Total: 750 USD.");
    expect(asked[0]).toContain("1. [Wed, Mar 1, 2023] purchase: bookshelf (done; 150 USD; quantity 2)");
    expect(asked[0]).toContain("Today: Mon, May 1, 2023");
  });

  it("narrows the rows to the terms given, matching kind, item or text", async () => {
    const scope = { tenantId: "org:t3", bankId: "main" };
    await told(
      scope,
      [
        fact("The user went to a photography workshop for $200.", { kind: "workshop", item: "photography workshop", amount: 200, unit: "USD" }),
        fact("The user bought a camera bag.", { kind: "purchase", item: "camera bag" }),
        fact("The user read Dune.", { kind: "book", item: "Dune" }),
      ],
      "2023-03-01",
    );
    picks = "NONE";
    const r = await engine.tally(scope, VIEWER, { question: "How much did I spend on workshops?", terms: ["workshop", "50%_off"] });
    expect(r.rows.map((x) => x.tally.item)).toEqual(["photography workshop"]);
    expect(r.counted).toEqual([]);
    expect(r.text).toBe("");
  });

  it("never shows a row the viewer may not see", async () => {
    const scope = { tenantId: "org:t4", bankId: "main" };
    await told(scope, [fact("u2 bought a desk.", { kind: "purchase", item: "desk" })], "2023-03-01", "u2");
    await told(scope, [fact("u1 bought a chair.", { kind: "purchase", item: "chair" })], "2023-03-02", "u1");
    picks = "1, 2";
    const r = await engine.tally(scope, VIEWER, { question: "How many pieces of furniture did I buy?" });
    expect(r.rows.map((x) => x.tally.item)).toEqual(["chair"]);
    expect(r.count).toBe(1);
  });

  it("dates a thing told as done no later than the day it was told; a plan keeps its date", async () => {
    const scope = { tenantId: "org:t6", bankId: "main" };
    const done = fact("The user attended a digital marketing workshop on March 15-16 and paid $500.", { kind: "workshop", item: "digital marketing workshop", amount: 500, unit: "USD" });
    const plan = fact("The user plans a pottery workshop on March 20.", { kind: "workshop", item: "pottery workshop", status: "planned" });
    await told(
      scope,
      [
        { ...done, occurred_start: "2023-03-15", occurred_end: "2023-03-16" },
        { ...plan, occurred_start: "2023-03-20", occurred_end: "2023-03-20" },
      ],
      "2023-02-26T12:00:00Z",
    );
    picks = "NONE";
    const r = await engine.tally(scope, VIEWER, { question: "How much did I spend on workshops?" });
    expect(r.rows.map((x) => [x.tally.item, x.at?.slice(0, 10)])).toEqual([
      ["digital marketing workshop", "2023-02-26"],
      ["pottery workshop", "2023-03-20"],
    ]);
  });

  it("a retracted fact is not counted, and keeps its tally as history", async () => {
    const scope = { tenantId: "org:t7", bankId: "main" };
    await told(scope, [fact("The user bought a rug for $90.", { kind: "purchase", item: "rug", amount: 90, unit: "USD" })], "2023-03-01");
    const id = (await db.superuser<{ id: string }>(`SELECT id FROM memory.memory_units WHERE tenant_id = $1`, [scope.tenantId]))[0]!.id;
    picks = "1";
    expect((await engine.tally(scope, VIEWER, { question: "How many rugs?" })).totals).toEqual([{ unit: "USD", amount: 90 }]);
    await engine.curation.retract(scope, { actor: SYSTEM }, id, "I returned that rug, it never happened.");
    expect((await engine.tally(scope, VIEWER, { question: "How many rugs?" })).rows).toEqual([]);
    const [row] = await db.superuser<{ status: string; tally: { item: string } }>(`SELECT status, tally FROM memory.memory_units WHERE id = $1`, [id]);
    expect(row).toMatchObject({ status: "retracted", tally: { item: "rug" } });
  });

  it("is part of a person's data export", async () => {
    const out = await engine.people.export("u1");
    const chair = out.flatMap((s) => s.facts).find((f) => f.text === "u1 bought a chair.");
    expect(chair?.tally).toEqual({ kind: "purchase", item: "chair", status: "done", amount: null, unit: null, quantity: null });
  });

  it("an empty bank costs no model call", async () => {
    asked.length = 0;
    const r = await engine.tally({ tenantId: "org:t5", bankId: "main" }, VIEWER, { question: "How many trips?" });
    expect(r).toMatchObject({ rows: [], counted: [], count: 0, text: "" });
    expect(asked).toEqual([]);
  });

  it("refuses a request with no question or a bad row limit", async () => {
    const scope = { tenantId: "org:t5", bankId: "main" };
    await expect(engine.tally(scope, VIEWER, { question: " " })).rejects.toThrow("question is required");
    await expect(engine.tally(scope, VIEWER, { question: "x", maxRows: 0 })).rejects.toThrow("maxRows");
  });
});

describe("tally parts", () => {
  it("reads a model's tally, or nothing without both a kind and an item", () => {
    expect(parseTally({ kind: " Doctor Visit ", item: "dermatologist", status: "PLANNED", amount: "1,250.50", unit: "USD", quantity: "0" })).toEqual({
      kind: "doctor visit",
      item: "dermatologist",
      status: "planned",
      amount: 1250.5,
      unit: "USD",
      quantity: null,
    });
    expect(parseTally({ kind: "trip", item: "Paris", status: "maybe", unit: "days" })).toEqual({ kind: "trip", item: "Paris", status: "done", amount: null, unit: null, quantity: null });
    expect(parseTally({ kind: "trip" })).toBeNull();
    expect(parseTally({ kind: "N/A", item: "x" })).toBeNull();
    expect(parseTally("purchase")).toBeNull();
    expect(parseTally([])).toBeNull();
  });

  it("reads row numbers once each, in range, and NONE as none", () => {
    expect(parsePicks("3, 1, 3 and 9", 4)).toEqual([1, 3]);
    expect(parsePicks("NONE", 4)).toEqual([]);
    expect(parsePicks("none of them", 4)).toEqual([]);
    expect(parsePicks("no rows", 4)).toEqual([]);
  });

  it("sums amounts per unit and leaves rows without one out of the total", () => {
    const row = (item: string, amount: number | null, unit: string | null): TallyRow => ({
      id: item,
      text: item,
      at: null,
      tally: { kind: "trip", item, status: "done", amount, unit, quantity: null },
      told: 1,
    });
    const rows = [row("a", 3, "days"), row("b", 2.5, "days"), row("c", 100, "USD"), row("d", null, null)];
    const s = summarise(rows, rows);
    expect(s.count).toBe(4);
    expect(s.totals).toEqual([
      { unit: "days", amount: 5.5 },
      { unit: "USD", amount: 100 },
    ]);
  });
});

describe("one row per thing", () => {
  const row = (item: string, at: string | null, amount: number | null = null, kind = "workshop"): TallyRow => ({
    id: `${item}@${at}`,
    text: `The user went to the ${item}.`,
    at,
    tally: { kind, item, status: "done", amount, unit: amount === null ? null : "USD", quantity: null },
    told: 1,
  });

  it("merges a thing told several times, keeping its figure and the fullest name", () => {
    const merged = mergeRows([
      row("writing workshop", "2022-11-01T00:00:00Z", 200),
      row("Writing workshop at a literary festival", "2022-11-01T00:00:00Z"),
      row("digital marketing workshop", "2023-02-26T00:00:00Z"),
      row("digital marketing workshop", "2023-02-26T01:00:00Z", 500),
      row("marketing", "2023-02-26T00:00:00Z", null, "book"),
      row("photography workshop", "2023-02-22T00:00:00Z"),
    ]);
    expect(merged.map((r) => [r.tally.item, r.tally.amount, r.told, r.at?.slice(0, 13)])).toEqual([
      ["Writing workshop at a literary festival", 200, 2, "2022-11-01T00"],
      ["digital marketing workshop", 500, 2, "2023-02-26T01"],
      ["marketing", null, 1, "2023-02-26T00"],
      ["photography workshop", null, 1, "2023-02-22T00"],
    ]);
  });

  it("one piece of furniture bought and assembled, or one repair told two ways, is one thing", async () => {
    // The rows the ledger returned for "how many pieces of furniture did I buy, assemble, sell or fix" (answer: 4).
    const said = (item: string, kind: string, text: string, at: string): TallyRow => ({
      id: item,
      text,
      at,
      tally: { kind, item, status: "done", amount: null, unit: null, quantity: null },
      told: 1,
    });
    const merged = mergeRows([
      said("IKEA bookshelf", "assembly", "The user assembled an IKEA bookshelf for their home office.", "2023-03-01T00:00:00Z"),
      said("Casper mattress", "purchase", "The user ordered a Casper mattress.", "2023-05-15T00:00:00Z"),
      said("wooden coffee table with metal legs", "purchase", "The user purchased a wooden coffee table with metal legs from West Elm.", "2023-05-18T00:00:00Z"),
      said("kitchen table leg", "repair", "The user fixed a wobbly leg on their kitchen table by tightening a screw with a screwdriver.", "2023-05-20T00:00:00Z"),
      said("bookshelf", "purchase", "The user has a new bookshelf in their home office.", "2023-05-26T00:00:00Z"),
      said("wobbly leg", "repair", "The user fixed a wobbly leg.", "2023-05-30T00:00:00Z"),
      // Not the same things: a screwdriver named in the repair's words, and a table that is not the coffee table.
      said("screwdriver", "purchase", "The user bought a screwdriver.", "2023-05-21T00:00:00Z"),
      said("table", "sale", "The user sold a table.", "2023-05-22T00:00:00Z"),
    ]);
    expect(merged.map((r) => [r.tally.item, r.told])).toEqual([
      ["IKEA bookshelf", 2],
      ["Casper mattress", 1],
      ["wooden coffee table with metal legs", 1],
      ["kitchen table leg", 2],
      ["screwdriver", 1],
      ["table", 1],
    ]);
  });

  it("one figure told twice in one conversation is one thing, even filed under two kinds", () => {
    // One conversation about a fundraiser gave these two rows; counted apart, $2,000 became $4,000.
    const said = (item: string, kind: string, amount: number, source: string | null): TallyRow => ({
      id: `${item}/${source}`,
      text: `The user raised $${amount} for a ${item}.`,
      at: "2023-01-20T00:00:00Z",
      tally: { kind, item, status: "done", amount, unit: "USD", quantity: null },
      told: 1,
      source,
    });
    const merged = mergeRows([
      said("local animal shelter", "fundraising", 2000, "talk-1"),
      said("funds raised for local animal shelter", "purchase", 2000, "talk-1"),
      // Not the same: another conversation, another figure, or nothing named alike.
      said("animal shelter gala", "purchase", 2000, "talk-2"),
      said("shelter bake sale", "purchase", 250, "talk-1"),
      said("concert tickets", "purchase", 2000, "talk-1"),
    ]);
    expect(merged.map((r) => [r.tally.item, r.told])).toEqual([
      ["funds raised for local animal shelter", 2],
      ["animal shelter gala", 1],
      ["shelter bake sale", 1],
      ["concert tickets", 1],
    ]);
  });

  it("does not merge names that only share part of a word, or things of different status", () => {
    const planned = { ...row("art class", null), tally: { ...row("art class", null).tally, status: "planned" as const } };
    expect(mergeRows([row("art class", null), row("smart classroom", null), planned])).toHaveLength(3);
  });

  it("keeps the rows inside the range the question names, and undated ones", () => {
    const rows = [row("a", "2022-10-20T00:00:00Z"), row("b", "2022-11-01T00:00:00Z"), row("c", "2023-02-26T00:00:00Z"), row("d", null)];
    const asOf = new Date("2023-02-26T12:00:00Z");
    const w = analyzeQueryTime("How much did I spend on workshops in the last four months?", asOf);
    expect(inWindow(rows, w && w !== "none" ? w : null).map((r) => r.tally.item)).toEqual(["b", "c", "d"]);
    expect(inWindow(rows, null)).toHaveLength(4);
  });

  it("keeps a thing dated by a span that reaches into the range: it may have happened inside it", () => {
    // "I got it last month", said on May 25, is all of April; "in the last month", asked on May 30, starts April 30.
    const asOf = new Date("2023-05-30T21:00:00Z");
    const w = analyzeQueryTime("How many plants did I acquire in the last month?", asOf);
    const april = { ...row("snake plant", "2023-04-01T00:00:00Z"), until: "2023-04-30T00:00:00Z" };
    const march = { ...row("fern", "2023-03-01T00:00:00Z"), until: "2023-03-31T00:00:00Z" };
    const range = w && w !== "none" ? w : null;
    expect(inWindow([april, march, row("peace lily", "2023-05-06T00:00:00Z")], range).map((r) => r.tally.item)).toEqual(["snake plant", "peace lily"]);
    expect(upTo([april], range)[0]?.before).toBeUndefined();
  });
});

describe("pickPrompt", () => {
  const rows: TallyRow[] = [{ id: "a", text: "x", at: null, told: 1, tally: { kind: "trip", item: "Paris", status: "done", amount: null, unit: null, quantity: null } }];
  it("tells the model a total they have is not a thing they got or did", () => {
    const held: TallyRow[] = [{ ...rows[0]!, tally: { ...rows[0]!.tally, kind: "plant", item: "peace lily", quantity: 1, basis: "total" } }];
    expect(pickPrompt("How many plants did I acquire in the last month?", held, new Date(), true)).toContain("never a \"they have N\" row");
  });

  it("tells the model the dates are settled when code applied the question's range", () => {
    expect(pickPrompt("How many trips in the last year?", rows, new Date(), true)).toContain("do not leave one out for its date");
    expect(pickPrompt("How many trips?", rows, new Date())).toContain("Only rows inside any time the question names.");
  });
});

describe("tallyLine", () => {
  it("leaves out the fact's own date words, which the row's date stands for", async () => {
    const { tallyLine } = await import("..");
    const r: TallyRow = {
      id: "a",
      text: "The user attended a digital marketing workshop and paid $500. | When: March 15-16 | Involving: user",
      at: "2023-02-26T00:00:00Z",
      told: 1,
      tally: { kind: "workshop", item: "digital marketing workshop", status: "done", amount: 500, unit: "USD", quantity: null },
    };
    expect(tallyLine(r)).toBe('[Sun, Feb 26, 2023] workshop: digital marketing workshop (done; 500 USD) — "The user attended a digital marketing workshop and paid $500. | Involving: user"');
  });
});
