import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryError } from "../../errors";
import { createTestDatabase, type TestDatabase } from "../../testing";
import { buildTagSql, isTagFilterActive, matchesTagFilter, validateTagFilter } from "../tags";
import type { TagFilter } from "../types";

/**
 * §14 parity: the SQL clause and the in-memory evaluator must agree on every
 * case, because the graph arm and chunk filtering use the in-memory one while
 * every other arm uses SQL. Each case is run through BOTH against a real
 * Postgres and compared to a hand-written expectation.
 */

const ROWS: Record<string, string[] | null> = {
  untagged: [],
  nulltags: null,
  a: ["a"],
  ab: ["a", "b"],
  abc: ["a", "b", "c"],
  c: ["c"],
};

type Case = { name: string; filter: TagFilter; expect: string[] };

const CASES: Case[] = [
  { name: "no filter", filter: {}, expect: ["untagged", "nulltags", "a", "ab", "abc", "c"] },
  { name: "empty tags, any", filter: { tags: [] }, expect: ["untagged", "nulltags", "a", "ab", "abc", "c"] },
  { name: "any [a]", filter: { tags: ["a"] }, expect: ["untagged", "nulltags", "a", "ab", "abc"] },
  { name: "any_strict [a]", filter: { tags: ["a"], tagsMatch: "any_strict" }, expect: ["a", "ab", "abc"] },
  { name: "all [a,b]", filter: { tags: ["a", "b"], tagsMatch: "all" }, expect: ["untagged", "nulltags", "ab", "abc"] },
  { name: "all_strict [a,b]", filter: { tags: ["a", "b"], tagsMatch: "all_strict" }, expect: ["ab", "abc"] },
  { name: "exact [a,b]", filter: { tags: ["b", "a"], tagsMatch: "exact" }, expect: ["ab"] },
  { name: "exact [] = untagged only", filter: { tags: [], tagsMatch: "exact" }, expect: ["untagged", "nulltags"] },
  { name: "all_strict [] = no filter", filter: { tags: [], tagsMatch: "all_strict" }, expect: ["untagged", "nulltags", "a", "ab", "abc", "c"] },
  { name: "group leaf defaults to any_strict", filter: { tagGroups: [{ tags: ["c"] }] }, expect: ["abc", "c"] },
  {
    name: "top-level groups AND-ed",
    filter: { tagGroups: [{ tags: ["a"] }, { tags: ["c"] }] },
    expect: ["abc"],
  },
  {
    name: "or",
    filter: { tagGroups: [{ or: [{ tags: ["c"], match: "exact" }, { tags: ["a"], match: "exact" }] }] },
    expect: ["a", "c"],
  },
  { name: "not", filter: { tagGroups: [{ not: { tags: ["a"] } }] }, expect: ["untagged", "nulltags", "c"] },
  {
    name: "and + not",
    filter: { tagGroups: [{ and: [{ tags: ["a"] }, { not: { tags: ["c"] } }] }] },
    expect: ["a", "ab"],
  },
  { name: "and [] is true", filter: { tagGroups: [{ and: [] }] }, expect: ["untagged", "nulltags", "a", "ab", "abc", "c"] },
  { name: "or [] is false", filter: { tagGroups: [{ or: [] }] }, expect: [] },
  {
    name: "not exact [] = tagged only",
    filter: { tagGroups: [{ not: { tags: [], match: "exact" } }] },
    expect: ["a", "ab", "abc", "c"],
  },
  { name: "group any keeps untagged", filter: { tagGroups: [{ tags: ["zzz"], match: "any" }] }, expect: ["untagged", "nulltags"] },
];

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await db.close();
});

async function sqlMatches(filter: TagFilter): Promise<string[]> {
  const out: string[] = [];
  for (const [name, tags] of Object.entries(ROWS)) {
    const frag = buildTagSql("r.tags", filter, 2);
    const rows = await db.superuser<{ ok: boolean }>(`SELECT (${frag.sql}) AS ok FROM (SELECT $1::text[] AS tags) r`, [
      tags,
      ...frag.params,
    ]);
    if (rows[0]?.ok) out.push(name);
  }
  return out;
}

describe("tag filter parity (SQL vs in-memory)", () => {
  for (const c of CASES) {
    it(c.name, async () => {
      const mem = Object.entries(ROWS)
        .filter(([, tags]) => matchesTagFilter(tags, c.filter))
        .map(([n]) => n);
      expect(mem).toEqual(c.expect);
      expect(await sqlMatches(c.filter)).toEqual(c.expect);
    });
  }

  it("numbers parameters from the given start index", () => {
    const frag = buildTagSql("u.tags", { tags: ["x"], tagGroups: undefined }, 7);
    expect(frag.sql).toContain("$7::text[]");
    expect(frag.params).toEqual([["x"]]);
    expect(buildTagSql("u.tags", {}, 1)).toEqual({ sql: "TRUE", params: [] });
  });
});

describe("validation", () => {
  it("tags and tag_groups are mutually exclusive", () => {
    expect(() => validateTagFilter({ tags: ["a"], tagGroups: [{ tags: ["b"] }] })).toThrow(MemoryError);
  });

  it("rejects fuzzy leaves, even nested under not", () => {
    expect(() => validateTagFilter({ tagGroups: [{ not: { tags: ["a"], resolve: "fuzzy" } }] })).toThrow(/fuzzy/);
  });

  it("rejects malformed groups and unknown modes", () => {
    expect(() => validateTagFilter({ tagGroups: [{ and: [], or: [] } as never] })).toThrow(MemoryError);
    expect(() => validateTagFilter({ tags: ["a"], tagsMatch: "some" as never })).toThrow(MemoryError);
  });

  it("knows when a filter is active", () => {
    expect(isTagFilterActive({})).toBe(false);
    expect(isTagFilterActive({ tags: [] })).toBe(false);
    expect(isTagFilterActive({ tags: [], tagsMatch: "exact" })).toBe(true);
    expect(isTagFilterActive({ tagGroups: [{ tags: ["a"] }] })).toBe(true);
  });
});
