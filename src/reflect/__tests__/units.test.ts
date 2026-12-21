import { describe, expect, it } from "vitest";
import { applicableDirectives, type Directive } from "../directives";
import { documentToMarkdown, packEvidence, parseDocument } from "../index";
import { Presenter, UNVERIFIED_ID } from "../presenter";
import { normaliseDisposition, openingMessage } from "../prompt";

const A = "01a00000-0000-7000-8000-00000000000a";
const B = "01a00000-0000-7000-8000-00000000000b";

describe("Presenter (§8)", () => {
  it("aliases per kind, maps whole aliases back in arguments (never in query or reason), and scrubs unseen UUIDs", () => {
    const p = new Presenter();
    expect(p.alias("fact", A)).toBe("f1");
    expect(p.alias("observation", B)).toBe("o1");
    expect(p.alias("fact", A)).toBe("f1");
    expect(p.resolveArgs({ memory_ids: ["f1", "f1x"], query: "f1", reason: "o1" })).toEqual({ memory_ids: [A, "f1x"], query: "f1", reason: "o1" });
    const stranger = "01a00000-0000-7000-8000-0000000000ff";
    expect(p.resolveProse(`See f1 and o1 and ${stranger}.`)).toBe(`See ${A} and ${B} and ${UNVERIFIED_ID}.`);
  });

  it("knows what it already showed", () => {
    const p = new Presenter();
    expect(p.firstShowing("memories", A, true)).toBe(true);
    expect(p.firstShowing("memories", A, true)).toBe(false);
    expect(p.firstShowing("memories", A, false)).toBe(true);
  });
});

describe("parseDocument (§6)", () => {
  it("accepts the right shape, wraps a bare array, decodes a double-encoded one, strips # from headings", () => {
    const want = { sections: [{ heading: "A", level: 2, blocks: ["x"] }] };
    expect(parseDocument(want)).toEqual(want);
    expect(parseDocument([{ heading: "## A", blocks: ["x"] }])).toEqual(want);
    expect(parseDocument(JSON.stringify(want))).toEqual(want);
    expect(documentToMarkdown(want)).toBe("## A\n\nx");
  });

  it("refuses markdown, a bare section, empty blocks and headings inside blocks — with the reason", () => {
    expect(parseDocument("# A\ntext")).toMatchObject({ error: expect.stringMatching(/not markdown/) });
    expect(parseDocument({ heading: "A", blocks: ["x"] })).toMatchObject({ error: expect.stringMatching(/bare section/) });
    expect(parseDocument({ sections: [{ heading: "A", blocks: [] }] })).toMatchObject({ error: expect.stringMatching(/blocks/) });
    expect(parseDocument({ sections: [{ heading: "A", blocks: ["## B"] }] })).toMatchObject({ error: expect.stringMatching(/headings/) });
  });
});

describe("packEvidence (§6.3)", () => {
  it("keeps order, packs greedily, and splits an oversized result on its list", () => {
    const small = { tool: "recall", args: { query: "q" }, presented: { memories: [{ id: "f1", text: "short" }] } };
    expect(packEvidence([small, small], 10_000)).toHaveLength(1);
    const big = { tool: "recall", args: { query: "q" }, presented: { memories: Array.from({ length: 20 }, (_, i) => ({ id: `f${i}`, text: "x".repeat(200) })) } };
    const chunks = packEvidence([big], 300);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("\n").indexOf('"f0"')).toBeLessThan(chunks.join("\n").indexOf('"f19"'));
  });
});

describe("directive scoping (§13)", () => {
  const d = (name: string, tags: string[], isActive = true): Directive => ({
    id: name, name, content: name, priority: 0, isActive, tags, visibility: { level: "tenant" }, createdAt: new Date(), updatedAt: new Date(),
  });
  const all = [d("untagged", []), d("pool", ["pool"]), d("gym", ["gym"]), d("off", [], false)];

  it("an untagged reflect gets only untagged directives; a tagged one adds its matches; apply-all takes every active one", () => {
    expect(applicableDirectives(all, {}, false).map((x) => x.name)).toEqual(["untagged"]);
    expect(applicableDirectives(all, { tags: ["pool"] }, false).map((x) => x.name)).toEqual(["untagged", "pool"]);
    expect(applicableDirectives(all, {}, true).map((x) => x.name)).toEqual(["untagged", "pool", "gym"]);
  });
});

describe("the opening message (§11–14)", () => {
  const base = {
    query: "Q?", today: new Date("2026-05-01T00:00:00Z"), documentMode: false, mission: "You serve the Oak Ridge residents' association.",
    disposition: normaliseDisposition(null), directives: [], outputLanguage: null,
  };
  it("restates the mission after the question and puts an output language LAST", () => {
    const m = openingMessage({ ...base, outputLanguage: "Spanish" });
    expect(m.indexOf("Oak Ridge")).toBeGreaterThan(m.indexOf("Q?"));
    expect(m.trim().endsWith("Write the answer only in Spanish.")).toBe(true);
    expect(m).not.toContain("language of the question");
  });

  it("unset or out-of-range traits read as 3", () => {
    expect(normaliseDisposition({ skepticism: 9, empathy: 5 })).toEqual({ skepticism: 3, literalism: 3, empathy: 5 });
  });
});
