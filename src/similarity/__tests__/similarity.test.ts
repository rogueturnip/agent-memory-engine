import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../testing";
import { gestaltRatio } from "../gestalt";
import { MAX_CLUSTER_NAMES, clusterNames, nameNumbers, wordsCompatible } from "../names";
import { trigramSimilarity, trigrams } from "../trigram";

/** Pairs pinned against real pg_trgm `similarity()` (PGlite, Postgres 18, ctype C.UTF-8). */
const PARITY: [string, string][] = [
  ["John Smith", "Jon Smith"],
  ["John Smith", "john smith"],
  ["Jonathan Smith", "Jon Smith"],
  ["Acme Corp", "Acme Corporation"],
  ["Acme Corp", "ACME CORP."],
  ["Unit 4", "Unit 5"],
  ["Unit 4", "Unit 4.0"],
  ["Version 3.10", "Version 3.1"],
  ["Route 66", "Route66"],
  ["Café", "Cafe"],
  ["Café", "CAFÉ"],
  ["Café", "Café"],
  ["Crème brûlée", "creme brulee"],
  ["Zoë Saldaña", "Zoe Saldana"],
  ["Ångström", "angstrom"],
  ["ÉCOLE", "école"],
  ["Straße", "STRASSE"],
  ["ΟΔΟΣ", "οδος"],
  ["İstanbul", "istanbul"],
  ["Москва", "МОСКВА"],
  ["東京タワー", "東京"],
  ["北京大学", "北京"],
  ["서울특별시", "서울"],
  ["rock 🎸 band", "rock band"],
  ["🎸", "🎸🎸"],
  ["😀", ""],
  ["👩‍👩‍👧 family", "family"],
  ["O'Brien", "OBrien"],
  ["O'Brien", "O Brien"],
  ["Smith-Jones", "Smith Jones"],
  ["Smith-Jones", "SmithJones"],
  ["snake_case_name", "snake case name"],
  ["foo_bar", "foobar"],
  ["  spaced   out  ", "spaced out"],
  ["tab\tseparated\nlines", "tab separated lines"],
  ["", ""],
  ["", "abc"],
  ["a", "a"],
  ["a", "b"],
  ["ab", "abc"],
  ["x", "xx"],
  ["123", "0123"],
  ["R2-D2", "R2D2"],
  ["Apt 007", "Apt 7"],
  ["１２３", "123"],
  ["Ⅻ", "XII"],
  ["٣٤٥", "345"],
  // Vowel signs are Alphabetic (word chars); viramas and U+0301/U+0308 are not.
  ["नमस्ते", "नमस्ते दुनिया"],
  ["हिन्दी", "हिंदी"],
  ["สวัสดี", "สวัสดีครับ"],
  ["שָׁלוֹם", "שלום"],
  ["مُحَمَّد", "محمد"],
  ["Noe\u0308l", "Noël"],
  // "No" numbers (², ½, ⁰) separate words; "Nd" digits in any script do not.
  ["x²", "x2"],
  ["½ cup", "cup"],
  ["E=mc²", "E mc"],
  ["The Quick Brown Fox", "quick brown foxes"],
  ["aaaaaa", "aaa"],
  ["abcabcabc", "abc"],
  ["!!!", "???"],
];

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("trigramSimilarity — parity with pg_trgm similarity()", () => {
  it("has a broad fixture set", () => {
    expect(PARITY.length).toBeGreaterThanOrEqual(40);
  });

  // pg_trgm returns float4, so a value like 1/3 comes back rounded to ~7
  // significant digits; we compute in double and compare to within 1e-6.
  it.each(PARITY)("similarity(%j, %j)", async (a, b) => {
    const [row] = await db.superuser<{ s: number }>("SELECT similarity($1, $2) AS s", [a, b]);
    expect(Math.abs(trigramSimilarity(a, b) - Number(row!.s))).toBeLessThan(1e-6);
  });

  it("is 0 when both strings have no words", () => {
    expect(trigramSimilarity("", "")).toBe(0);
    expect(trigramSimilarity("!!!", "🎸")).toBe(0);
  });

  it("pads each word with two leading spaces and one trailing space", () => {
    expect([...trigrams("Ab_c")].sort()).toEqual(["  a", "  c", " ab", " c ", "ab "].sort());
  });
});

describe("gestaltRatio", () => {
  it.each([
    ["", "", 1],
    ["abc", "", 0],
    ["abc", "abc", 1],
    ["abc", "xyz", 0],
    // WIKIM (5) + IA (2) → 2·7/18
    ["WIKIMEDIA", "WIKIMANIA", 14 / 18],
    // "ob" (2), nothing on either side → 4/9
    ["bob", "robert", 4 / 9],
    // jo + n → 2·3/7
    ["jon", "john", 6 / 7],
    // sm + th → 2·4/10
    ["smyth", "smith", 8 / 10],
    // one shared emoji counts as one code point, not two UTF-16 units → 2/4
    ["😀a", "😀b", 0.5],
  ])("gestaltRatio(%j, %j) = %d", (a, b, expected) => {
    expect(gestaltRatio(a, b)).toBeCloseTo(expected, 12);
  });

  it("is not symmetric when the longest match ties (earliest in `a` wins)", () => {
    // tide/diet share no 2-gram; "t" is first in "tide" and leaves nothing on
    // either side, while "d" is first in "diet" and leaves "iet"/"e" to match.
    expect(gestaltRatio("tide", "diet")).toBe(0.25);
    expect(gestaltRatio("diet", "tide")).toBe(0.5);
  });

  it("handles 512-code-point names quickly", () => {
    const a = "ab".repeat(256);
    const b = "ba".repeat(256);
    const t0 = performance.now();
    const r = gestaltRatio(a, b);
    expect(r).toBeCloseTo(1022 / 1024, 12);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe("nameNumbers", () => {
  it.each([
    ["no digits", []],
    ["Unit 4", ["4"]],
    ["Unit 4.0", ["4"]],
    ["4.00", ["4"]],
    ["4.0.0", ["4"]],
    ["3.10", ["3.10"]],
    ["3.1", ["3.1"]],
    ["v2.05", ["2.05"]],
    ["0.5", ["0.5"]],
    ["1.2.0", ["1.2.0"]],
    ["Apt 007", ["7"]],
    ["0", ["0"]],
    ["00.0", ["0"]],
    ["Route 66 and I-95", ["66", "95"]],
    ["Apt 4 and 4.0", ["4"]],
    ["4.", ["4"]],
  ])("nameNumbers(%j) = %j", (name, expected) => {
    expect(nameNumbers(name)).toEqual(expected);
  });
});

describe("wordsCompatible", () => {
  it.each([
    ["Unit 4", "Unit 5", false],
    ["Unit 4.0", "Unit 4", true],
    ["Unit 4", "Unit", true],
    ["Version 3.10", "Version 3.1", false],
    ["Apt 007", "Apt 7", true],
    ["Jon Smith", "Jonathan Smith", true],
    ["Jon Smyth", "John Smith", true],
    ["Bob", "Robert", true],
    ["Bob Smith", "Robert Smith", false],
    ["John Smith", "Jane Doe", false],
    ["Smith", "Jonathan Smith Jr", true],
    ["Acme Corp", "Acme Corporation Holdings", true],
    ["Acme Corp", "Beta Corp", false],
  ])("wordsCompatible(%j, %j) = %s", (a, b, expected) => {
    expect(wordsCompatible(a, b)).toBe(expected);
    expect(wordsCompatible(b, a)).toBe(expected);
  });

  it("honours the ratio cutoff", () => {
    // bob/robert = 4/9 ≈ 0.444
    expect(wordsCompatible("Bob Smith", "Robert Smith", 0.44)).toBe(true);
    expect(wordsCompatible("Bob Smith", "Robert Smith", 0.45)).toBe(false);
  });
});

describe("clusterNames", () => {
  it("unions similar, compatible names and puts the canonical name first", () => {
    const clusters = clusterNames([
      { name: "Acme Corporation", mentions: 3 },
      { name: "Acme Corp", mentions: 3 },
      { name: "ACME CORP", mentions: 1 },
      { name: "Unit 4", mentions: 1 },
      { name: "Unit 5", mentions: 1 },
      { name: "Zeta", mentions: 2 },
    ]);
    // "acme corp" folds to 4 mentions under its most-used spelling; Unit 4/5
    // are trigram-similar (5/9) but fail the number gate.
    expect(clusters).toEqual([["Acme Corp", "Acme Corporation"], ["Unit 4"], ["Unit 5"], ["Zeta"]]);
  });

  it("breaks mention ties by shortest, then lexicographically smallest", () => {
    expect(clusterNames([{ name: "Acme Corporation", mentions: 2 }, { name: "Acme Corp", mentions: 2 }])).toEqual([
      ["Acme Corp", "Acme Corporation"],
    ]);
    expect(clusterNames([{ name: "Jon Smyth", mentions: 1 }, { name: "Jon Smith", mentions: 1 }])).toEqual([
      ["Jon Smith", "Jon Smyth"],
    ]);
  });

  it("leaves fewer than two names alone", () => {
    expect(clusterNames([])).toEqual([]);
    expect(clusterNames([{ name: "Solo", mentions: 1 }])).toEqual([["Solo"]]);
  });

  it(`clusters up to ${MAX_CLUSTER_NAMES} distinct names and skips above that`, () => {
    const batch = (n: number) => [
      { name: "Acme Corporation", mentions: 10 },
      ...Array.from({ length: n - 1 }, (_, i) => ({ name: `Acme Corporation ${i + 1}`, mentions: 1 })),
    ];
    const at = clusterNames(batch(MAX_CLUSTER_NAMES));
    expect(at).toHaveLength(1);
    expect(at[0]).toHaveLength(MAX_CLUSTER_NAMES);
    expect(at[0]![0]).toBe("Acme Corporation");

    const over = clusterNames(batch(MAX_CLUSTER_NAMES + 1));
    expect(over).toHaveLength(MAX_CLUSTER_NAMES + 1);
    expect(over.every((c) => c.length === 1)).toBe(true);
  });
});
