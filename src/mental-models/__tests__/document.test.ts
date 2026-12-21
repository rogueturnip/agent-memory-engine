import { describe, expect, it } from "vitest";
import { applyOperations, fromEmitted, loadDocument, parseOperations, render, RETRACTION_OPS, slug, split, type MentalModelDocument } from "../document";

const MD = `Opening summary of the pool.

## Hours

The pool opens at 7am.  
Weekends at 8am.

- lap swim
  - nested item

## Pool rules

| Rule | Note |
| --- | --- |
| No glass | ever |

\`\`\`
# not a heading inside a fence

still code
\`\`\`

## Pool rules
Second section with the same heading.
`;

describe("split / render (§5.2–5.3)", () => {
  it("is lossless and byte-stable: render(split(render(d))) == render(d)", () => {
    const once = render(split(MD));
    expect(render(split(once))).toBe(once);
    // Every non-blank line comes back verbatim and in order — trailing double space (a hard break) included.
    const lines = (s: string) => s.split("\n").filter((l) => l.trim() !== "");
    expect(lines(once)).toEqual(lines(MD).map((l) => l.replace(/^(#{1,6})\s+(.*)$/, "$1 $2")));
    expect(once).toContain("7am.  \nWeekends");
  });

  it("puts text before the first heading in `preamble`, ignores headings inside fences, and de-duplicates ids", () => {
    const d = split(MD);
    expect(d.sections.map((s) => s.id)).toEqual(["preamble", "hours", "pool-rules", "pool-rules-2"]);
    const fence = d.sections[2]!.blocks.find((b) => b.text.startsWith("```"))!;
    expect(fence.text).toContain("# not a heading inside a fence\n\nstill code");
  });

  it("block ids are content-derived (same markdown, same ids) and unique", () => {
    const a = split("## A\n\nsame\n\nsame\n");
    expect(a.sections[0]!.blocks.map((b) => b.id)).toEqual([a.sections[0]!.blocks[0]!.id, `${a.sections[0]!.blocks[0]!.id}-2`]);
    expect(split("## A\n\nsame\n").sections[0]!.blocks[0]!.id).toMatch(/^b[0-9a-f]{8}$/);
    expect(slug("  Pool Rules & Hours!! ")).toBe("pool-rules-hours");
    expect(slug("!!!")).toBe("section");
  });

  it("loads a stored v2 structure, or falls back to splitting the markdown", () => {
    const d = split("## X\n\ntext\n");
    expect(loadDocument(d, "ignored")).toEqual(d);
    expect(loadDocument({ version: 1, sections: [] }, "## Y\n\nother\n")!.sections[0]!.heading).toBe("Y");
  });
});

describe("fromEmitted (§5.5)", () => {
  it("normalises headings, levels and multi-fragment blocks; drops empty sections; wraps a bare section", () => {
    const out = fromEmitted({ sections: [{ heading: "## Hours", level: 9, blocks: ["one\n\ntwo"] }, { heading: "", blocks: [] }] }) as MentalModelDocument;
    expect(out.sections).toHaveLength(1);
    expect(out.sections[0]).toMatchObject({ id: "hours", heading: "Hours", level: 6 });
    expect(out.sections[0]!.blocks.map((b) => b.text)).toEqual(["one", "two"]);
    expect((fromEmitted({ heading: "Solo", blocks: ["x"] }) as MentalModelDocument).sections[0]!.heading).toBe("Solo");
  });

  it("refuses type violations, listing every one", () => {
    expect(fromEmitted({ sections: [{ heading: "A", blocks: [{ text: "obj" }] }, "not an object"] })).toEqual({
      errors: ["sections[0].blocks[0] must be a string", "sections[1] must be an object"],
    });
  });
});

describe("parseOperations — layer 1 (§5.6)", () => {
  it("accepts an object, a bare array, or JSON with trailing junk", () => {
    const op = { op: "rename_section", section_id: "hours", new_heading: "Opening hours" };
    expect(parseOperations({ operations: [op] })).toEqual({ ops: [op] });
    expect(parseOperations([op])).toEqual({ ops: [op] });
    expect(parseOperations(`${JSON.stringify({ operations: [op] })} and some prose`)).toEqual({ ops: [op] });
  });

  it("refuses the WHOLE reply when any op is wrong: unknown key, borrowed key, null placeholder, unknown op", () => {
    const good = { op: "remove_section", section_id: "hours" };
    for (const bad of [
      { op: "append_block", section_id: "a", text: "x", block_id: "b1" },
      { op: "remove_block", section_id: "a", block_id: null },
      { op: "explode", section_id: "a" },
      { op: "append_block", section_id: "a" },
    ]) {
      const r = parseOperations({ operations: [good, bad] });
      expect("errors" in r && r.errors[0]!.index).toBe(1);
    }
  });

  it("absorbs {id, text} block entries as their text; the retraction pass refuses additive ops", () => {
    expect(parseOperations([{ op: "replace_section_blocks", section_id: "a", blocks: [{ id: "bX", text: "t" }] }])).toEqual({
      ops: [{ op: "replace_section_blocks", section_id: "a", blocks: ["t"] }],
    });
    expect("errors" in parseOperations([{ op: "append_block", section_id: "a", text: "x" }], RETRACTION_OPS)).toBe(true);
  });
});

describe("applyOperations — layer 2 (§5.6)", () => {
  const base = () => split("Summary.\n\n## Hours\n\nOpens at 7.\n\nCloses at 9.\n\n## Fees\n\n| Item | Fee |\n| --- | --- |\n| Guest | $5 |\n");

  it("replace keeps the block's id and position; untouched blocks are copied byte for byte", () => {
    const d = base();
    const [open, close] = d.sections[1]!.blocks;
    const { document, log } = applyOperations(d, [{ op: "replace_block", section_id: "hours", block_id: open!.id, text: "Opens at 6." }]);
    expect(document.sections[1]!.blocks.map((b) => [b.id, b.text])).toEqual([[open!.id, "Opens at 6."], [close!.id, "Closes at 9."]]);
    expect(log).toEqual([{ index: 0, op: "replace_block", applied: true, blockId: open!.id }]);
    expect(d.sections[1]!.blocks[0]!.text).toBe("Opens at 7."); // the input is never mutated
  });

  it("never edits a block through the wrong section, and says where it really is", () => {
    const d = base();
    const fee = d.sections[2]!.blocks[0]!.id;
    const { document, log } = applyOperations(d, [{ op: "remove_block", section_id: "hours", block_id: fee }]);
    expect(render(document)).toBe(render(d));
    expect(log[0]!.reason).toBe(`block_id ${fee} belongs to section fees, not hours`);
  });

  it("folds orphan table rows into the table before them", () => {
    const d = base();
    const table = d.sections[2]!.blocks[0]!;
    const { document, log } = applyOperations(d, [{ op: "append_block", section_id: "fees", text: "| Pool party | $50 |" }]);
    expect(document.sections[2]!.blocks).toHaveLength(1);
    expect(document.sections[2]!.blocks[0]!.text.endsWith("| Guest | $5 |\n| Pool party | $50 |")).toBe(true);
    expect(log[0]!.blockId).toBe(table.id);
  });

  it("add_section resolves its anchor (id, a section added earlier in the batch, slug, heading); new ids stay unique", () => {
    const { document, log } = applyOperations(base(), [
      { op: "add_section", heading: "Rules", blocks: ["No glass."] },
      { op: "add_section", heading: "Hours", after_section_id: "Rules", blocks: ["dup heading"] },
      { op: "insert_block", section_id: "rules", after_block_id: null, text: "First rule." },
      { op: "remove_section", section_id: "nope" },
    ]);
    expect(document.sections.map((s) => s.id)).toEqual(["preamble", "hours", "fees", "rules", "hours-2"]);
    expect(document.sections[3]!.blocks.map((b) => b.text)).toEqual(["First rule.", "No glass."]);
    expect(log.map((l) => l.applied)).toEqual([true, true, true, false]);
    expect(log[3]!.reason).toBe("unknown section_id: nope");
  });

  it("zero ops is the identical document; empty text is skipped with a reason", () => {
    const d = base();
    expect(applyOperations(d, []).document).toEqual(d);
    expect(applyOperations(d, [{ op: "append_block", section_id: "hours", text: "  \n" }]).log[0]!.reason).toBe("block text is empty");
  });
});
