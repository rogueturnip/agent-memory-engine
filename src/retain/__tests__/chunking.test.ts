import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { chunkId, chunkText, codePointLength, DEFAULT_CHUNK_CHARS, sha256Hex } from "../chunking";

const cp = codePointLength;

/** Deterministic PRNG so the "property" corpus is reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const WORDS = ["alpha", "beta", "gamma", "δέλτα", "数据", "😀", "𠜎𠜱", "board", "vote", "club", "pool"];
const PUNCT = [" ", " ", " ", ", ", ". ", "! ", "? ", "; ", "\n", "\n\n", "  ", "\t"];

function prose(seed: number, words: number): string {
  const r = rng(seed);
  let s = "";
  for (let i = 0; i < words; i++) {
    s += WORDS[Math.floor(r() * WORDS.length)]! + PUNCT[Math.floor(r() * PUNCT.length)]!;
  }
  return s;
}

function turns(n: number, size: number, seed = 1): Array<Record<string, string>> {
  const r = rng(seed);
  return Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: "x".repeat(Math.floor(r() * size) + 1),
  }));
}

/** Content with all whitespace removed, to compare order without trimming noise. */
const squash = (s: string): string => s.replace(/\s+/g, "");

function assertIdempotent(chunks: string[], opts: { maxChars?: number; structuredMaxChars?: number }): void {
  for (const c of chunks) expect(chunkText(c, opts)).toEqual([c]);
}

describe("chunkText — dispatch", () => {
  it("returns short text verbatim, untrimmed", () => {
    expect(chunkText("  hello world \n")).toEqual(["  hello world \n"]);
  });

  it("returns nothing for empty or whitespace-only input (no empty chunks)", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("   \n\t ")).toEqual([]);
    expect(chunkText(" ".repeat(10_000))).toEqual([]);
  });

  it("defaults to a 3,000 code-point limit", () => {
    expect(DEFAULT_CHUNK_CHARS).toBe(3000);
    expect(chunkText("a".repeat(3000))).toHaveLength(1);
    expect(chunkText("a".repeat(3001))).toHaveLength(2);
  });

  it("a short JSON array is still verbatim (rule 1 before conversation mode)", () => {
    const text = JSON.stringify([{ a: 1 }, { b: 2 }], null, 2);
    expect(chunkText(text)).toEqual([text]);
  });

  it("routes a JSON array of objects to conversation mode", () => {
    const conv = turns(10, 30);
    const chunks = chunkText(JSON.stringify(conv, null, 2), { maxChars: 100 });
    for (const c of chunks) {
      const parsed = JSON.parse(c) as unknown[];
      expect(Array.isArray(parsed)).toBe(true);
    }
    expect(chunks.flatMap((c) => JSON.parse(c) as unknown[])).toEqual(conv);
  });

  it("an array with a non-object element is not a conversation", () => {
    const text = JSON.stringify([{ a: "x".repeat(50) }, "y".repeat(50), { c: "z".repeat(50) }]);
    const chunks = chunkText(text, { maxChars: 60 });
    // Plain split: the pieces are fragments, not standalone JSON arrays.
    expect(chunks.some((c) => !c.startsWith("["))).toBe(true);
    expect(squash(chunks.join(""))).toBe(squash(text));
  });

  it("keeps a single JSON object whole (compact) within the structured limit", () => {
    const obj = { title: "Minutes", body: "word ".repeat(40) };
    const text = JSON.stringify(obj, null, 4);
    const chunks = chunkText(text, { maxChars: 100, structuredMaxChars: 1000 });
    expect(chunks).toEqual([JSON.stringify(obj)]);
    assertIdempotent(chunks, { maxChars: 100, structuredMaxChars: 1000 });
  });

  it("plain-splits a single JSON object over the structured limit", () => {
    const obj = { body: "word ".repeat(100) };
    const text = JSON.stringify(obj);
    const chunks = chunkText(text, { maxChars: 100 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(cp(c)).toBeLessThanOrEqual(100);
    expect(squash(chunks.join(""))).toBe(squash(text));
  });

  it("routes two or more object lines to JSONL mode, ignoring blank lines and trailing CR", () => {
    const objs = Array.from({ length: 12 }, (_, i) => ({ i, msg: "m".repeat(20) }));
    const text = objs.map((o) => JSON.stringify(o) + "\r").join("\n\n");
    const chunks = chunkText(text, { maxChars: 100 });
    expect(chunks.length).toBeGreaterThan(1);
    const back = chunks.flatMap((c) => c.split("\n")).map((l) => JSON.parse(l) as unknown);
    expect(back).toEqual(objs);
    for (const c of chunks) expect(c).not.toContain("\r");
    assertIdempotent(chunks, { maxChars: 100 });
  });

  it("a line that is not an object disables JSONL mode", () => {
    const text = [JSON.stringify({ a: "x".repeat(40) }), "not json", JSON.stringify({ b: "y".repeat(40) })].join("\n");
    const chunks = chunkText(text, { maxChars: 50 });
    expect(chunks).toContain("not json");
  });

  it("rejects a non-positive limit", () => {
    expect(() => chunkText("abc", { maxChars: 0 })).toThrow(RangeError);
    expect(() => chunkText("abc", { structuredMaxChars: 1.5 })).toThrow(RangeError);
  });
});

describe("chunkText — recursive plain split", () => {
  it("prefers blank lines over newlines and sentences", () => {
    const a = "First para. Has two sentences.";
    const b = "Second para.\nWith a line break.";
    const chunks = chunkText(`${a}\n\n${b}`, { maxChars: 40 });
    expect(chunks).toEqual([a, b]);
  });

  it("attaches the separator to the START of the following piece", () => {
    // Limit 12 forces a cut at each ". " — the period travels with the next piece.
    const chunks = chunkText("one two six. abc def ghi. xyz", { maxChars: 12 });
    expect(chunks).toEqual(["one two six", ". abc def", "ghi", ". xyz"]);
  });

  it("falls through the separator list in order", () => {
    expect(chunkText("aaaa! bbbb! cccc", { maxChars: 8 })).toEqual(["aaaa", "! bbbb", "! cccc"]);
    expect(chunkText("aaaa? bbbb? cccc", { maxChars: 8 })).toEqual(["aaaa", "? bbbb", "? cccc"]);
    expect(chunkText("aaaa; bbbb; cccc", { maxChars: 8 })).toEqual(["aaaa", "; bbbb", "; cccc"]);
    expect(chunkText("aaaa, bbbb, cccc", { maxChars: 8 })).toEqual(["aaaa", ", bbbb", ", cccc"]);
    expect(chunkText("aaaa bbbb cccc", { maxChars: 8 })).toEqual(["aaaa", "bbbb", "cccc"]);
  });

  it("splits per code point when no separator occurs", () => {
    expect(chunkText("abcdefghij", { maxChars: 4 })).toEqual(["abcd", "efgh", "ij"]);
  });

  it("packs small pieces greedily up to the limit", () => {
    // The separator rides at the start of each piece, so " e" costs 2 even
    // though the trim later drops the space: "e f g" + " h" would be 8.
    const chunks = chunkText("a b c d e f g h", { maxChars: 7 });
    expect(chunks).toEqual(["a b c d", "e f g", "h"]);
  });

  it("recurses only into the oversized piece, keeping the coarser cut elsewhere", () => {
    const long = "word ".repeat(10).trim(); // 49 code points, no newline
    const chunks = chunkText(`short\n\n${long}\n\ntail`, { maxChars: 20 });
    expect(chunks[0]).toBe("short");
    expect(chunks[chunks.length - 1]).toBe("tail");
    for (const c of chunks) expect(cp(c)).toBeLessThanOrEqual(20);
  });

  it("works at a limit of 1", () => {
    expect(chunkText("ab c", { maxChars: 1 })).toEqual(["a", "b", "c"]);
  });
});

describe("chunkText — code points, not UTF-16 units", () => {
  it("3,000 emoji is ONE chunk at the default limit", () => {
    const text = "😀".repeat(3000);
    expect(text.length).toBe(6000);
    expect(chunkText(text)).toEqual([text]);
  });

  it("3,001 emoji is two chunks, and no surrogate pair is ever split", () => {
    const chunks = chunkText("😀".repeat(3001));
    expect(chunks.map(cp)).toEqual([3000, 1]);
    for (const c of chunks) expect(c).toBe("😀".repeat(cp(c)));
  });

  it("counts astral CJK (Extension B) as one each", () => {
    const text = "𠜎".repeat(2500) + " " + "𠜱".repeat(400);
    expect(chunkText(text)).toEqual([text]);
    const small = chunkText("𠜎".repeat(10), { maxChars: 4 });
    expect(small).toEqual(["𠜎𠜎𠜎𠜎", "𠜎𠜎𠜎𠜎", "𠜎𠜎"]);
  });

  it("sizes conversation turns in code points", () => {
    const conv = [{ t: "😀".repeat(40) }, { t: "😀".repeat(40) }];
    // Each turn serialises to 49 code points (98 UTF-16 units); both fit in 102.
    const chunks = chunkText(JSON.stringify(conv, null, 2), { maxChars: 102 });
    expect(chunks).toEqual([JSON.stringify(conv)]);
  });
});

describe("chunkText — conversation mode", () => {
  it("groups by 2 + Σ(len + 1) and starts a new group only when the next turn would exceed", () => {
    const t = { a: "x".repeat(10) }; // serialises to 18 code points, cost 19
    const conv = Array.from({ length: 6 }, () => t);
    const pretty = JSON.stringify(conv, null, 2);
    // 2 + 3*19 = 59 fits; 2 + 4*19 = 78 does not → groups of 3 at limit 59.
    expect(chunkText(pretty, { maxChars: 59 }).map((c) => (JSON.parse(c) as unknown[]).length)).toEqual([3, 3]);
    // At 58 only two fit (2 + 3*19 = 59 > 58).
    expect(chunkText(pretty, { maxChars: 58 }).map((c) => (JSON.parse(c) as unknown[]).length)).toEqual([2, 2, 2]);
  });

  it("serialises compactly and preserves non-ASCII", () => {
    const conv = [{ role: "user", content: "café ☕ 数据" }, { role: "assistant", content: "y".repeat(60) }];
    const chunks = chunkText(JSON.stringify(conv, null, 2), { maxChars: 60 });
    expect(chunks[0]).toBe(`[${JSON.stringify(conv[0])}]`);
    expect(chunks[0]).toContain("café ☕ 数据");
  });

  it("an oversized turn closes the group and is plain-split with min(structured, max)", () => {
    const conv = [{ a: "small" }, { big: "word ".repeat(60) }, { b: "after" }];
    const chunks = chunkText(JSON.stringify(conv, null, 2), { maxChars: 120, structuredMaxChars: 50 });
    expect(chunks[0]).toBe('[{"a":"small"}]');
    expect(chunks[chunks.length - 1]).toBe('[{"b":"after"}]');
    const middle = chunks.slice(1, -1);
    expect(middle.length).toBeGreaterThan(1);
    for (const c of middle) expect(cp(c)).toBeLessThanOrEqual(50);
    expect(squash(middle.join(""))).toBe(squash(JSON.stringify(conv[1])));
    assertIdempotent(chunks, { maxChars: 120, structuredMaxChars: 50 });
  });

  it("a turn over max but within structured is kept whole, alone, and is idempotent", () => {
    const conv = [{ a: "x".repeat(10) }, { big: "y".repeat(150) }, { c: "z".repeat(10) }];
    const opts = { maxChars: 100, structuredMaxChars: 500 };
    const chunks = chunkText(JSON.stringify(conv, null, 2), opts);
    expect(chunks).toEqual(conv.map((t) => `[${JSON.stringify(t)}]`));
    assertIdempotent(chunks, opts);
  });

  it("an empty array padded past the limit emits the whole (compact) array", () => {
    expect(chunkText(`[${" ".repeat(50)}]`, { maxChars: 10 })).toEqual(["[]"]);
  });

  it("scrubs lone surrogates from decoded JSON, keys included", () => {
    const text = `[{"t":"a\\ud800b","\\udc00k":"${"x".repeat(40)}"},{"u":"${"y".repeat(40)}"}]`;
    const chunks = chunkText(text, { maxChars: 60 });
    const joined = chunks.join("");
    expect(joined).toContain("a�b");
    expect(joined).toContain('"�k"');
    expect(joined).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    // The hash of a scrubbed chunk is stable (no U+FFFD substitution at encode time).
    for (const c of chunks) expect(Buffer.from(c, "utf8").toString("utf8")).toBe(c);
  });
});

describe("chunkText — JSONL mode", () => {
  it("costs each line len + 1 and joins groups with newlines", () => {
    const line = { a: "x".repeat(10) }; // 18 code points, cost 19
    const text = Array.from({ length: 6 }, () => JSON.stringify(line, null, 0) + " ").join("\n");
    // 3*19 = 57 ≤ 57 → three per group; at 56 only two.
    expect(chunkText(text, { maxChars: 57 }).map((c) => c.split("\n").length)).toEqual([3, 3]);
    expect(chunkText(text, { maxChars: 56 }).map((c) => c.split("\n").length)).toEqual([2, 2, 2]);
  });

  it("an oversized line is plain-split; a line within structured stays whole", () => {
    const small = JSON.stringify({ s: "a" });
    const big = JSON.stringify({ big: "word ".repeat(40) });
    const opts = { maxChars: 60 };
    const chunks = chunkText([small, big, small].join("\r\n"), opts);
    expect(chunks[0]).toBe(small);
    expect(chunks[chunks.length - 1]).toBe(small);
    assertIdempotent(chunks, opts);

    const keep = chunkText([small, big, small].join("\n"), { maxChars: 60, structuredMaxChars: 1000 });
    expect(keep).toEqual([small, big, small]);
    assertIdempotent(keep, { maxChars: 60, structuredMaxChars: 1000 });
  });
});

describe("chunkText — properties over a varied corpus", () => {
  const corpus: Array<{ name: string; text: string; opts: { maxChars?: number; structuredMaxChars?: number } }> = [];
  for (let seed = 1; seed <= 12; seed++) {
    for (const maxChars of [7, 40, 200, 3000]) {
      corpus.push({ name: `prose seed=${seed} max=${maxChars}`, text: prose(seed, 400 + seed * 50), opts: { maxChars } });
    }
    corpus.push({
      name: `conversation seed=${seed}`,
      text: JSON.stringify(turns(30, 120, seed), null, seed % 2 === 0 ? 2 : undefined),
      opts: { maxChars: 300, structuredMaxChars: seed % 3 === 0 ? 100 : seed % 3 === 1 ? 300 : 900 },
    });
    corpus.push({
      name: `jsonl seed=${seed}`,
      text: turns(30, 120, seed).map((t) => JSON.stringify(t)).join(seed % 2 ? "\r\n" : "\n"),
      opts: { maxChars: 250, structuredMaxChars: seed % 2 ? 80 : 600 },
    });
  }
  corpus.push({ name: "emoji wall", text: "😀".repeat(7000), opts: {} });
  corpus.push({ name: "no separators at all", text: "x".repeat(9001), opts: {} });
  corpus.push({ name: "only blank lines between tiny words", text: "a\n\n".repeat(5000), opts: { maxChars: 50 } });

  it.each(corpus)("$name: idempotent, non-empty, within limits", ({ text, opts }) => {
    const chunks = chunkText(text, opts);
    expect(chunks.length).toBeGreaterThan(0);
    for (const c of chunks) {
      expect(c.trim()).not.toBe("");
      expect(chunkText(c, opts)).toEqual([c]);
    }
  });

  it.each(corpus.filter((c) => c.name.startsWith("prose") || c.name === "emoji wall" || c.name === "no separators at all"))(
    "$name: no overlap — the chunks concatenate back to the input's content in order",
    ({ text, opts }) => {
      const chunks = chunkText(text, opts);
      expect(squash(chunks.join(""))).toBe(squash(text));
      for (const c of chunks) expect(cp(c)).toBeLessThanOrEqual(opts.maxChars ?? DEFAULT_CHUNK_CHARS);
    },
  );
});

describe("chunkId", () => {
  it("joins escaped components with _", () => {
    expect(chunkId("main", "doc-1", 0)).toBe("main_doc-1_0");
    expect(chunkId("a~b", "c_d", 12)).toBe("a~7Eb_c~5Fd_12");
  });

  it("is injective where naive joining is not", () => {
    expect(chunkId("a_b", "c", 0)).not.toBe(chunkId("a", "b_c", 0));
    // An escaped underscore must not collide with a literal "~5F".
    expect(chunkId("~5F", "x", 0)).not.toBe(chunkId("_", "x", 0));
    const pairs: Array<[string, string]> = [];
    const parts = ["", "a", "_", "~", "a_", "_a", "~5F", "~7E", "a~", "__"];
    for (const b of parts) for (const d of parts) pairs.push([b, d]);
    const ids = pairs.map(([b, d]) => chunkId(b, d, 3));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("rejects a negative or fractional index", () => {
    expect(() => chunkId("b", "d", -1)).toThrow(RangeError);
    expect(() => chunkId("b", "d", 1.5)).toThrow(RangeError);
  });
});

describe("sha256Hex", () => {
  it("hashes the UTF-8 bytes", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    // é as UTF-8 (c3 a9), not Latin-1 (e9).
    expect(sha256Hex("é")).toBe(createHash("sha256").update(Buffer.from([0xc3, 0xa9])).digest("hex"));
  });
});
