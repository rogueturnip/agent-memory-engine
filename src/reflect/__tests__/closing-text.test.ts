import { describe, expect, it } from "vitest";
import { markdownToDocument, readFound } from "..";

describe("readFound: the closing's last line", () => {
  it("reads yes and no, and cuts the line from the answer", () => {
    expect(readFound("Tuesdays.\nANSWER FOUND: yes")).toEqual({ text: "Tuesdays.", found: true });
    expect(readFound("Nothing about that is recorded.\nANSWER FOUND: no")).toEqual({ text: "Nothing about that is recorded.", found: false });
  });

  it("takes the ways a model dresses it up", () => {
    expect(readFound("Tuesdays.\n\n**ANSWER FOUND:** no").found).toBe(false);
    expect(readFound("Tuesdays.\nAnswer found: Yes.").found).toBe(true);
    expect(readFound("Tuesdays.\n`ANSWER_FOUND: false`").found).toBe(false);
  });

  it("gives null when there is no such line, and leaves the text alone", () => {
    expect(readFound("Tuesdays, and the answer found in May still stands.")).toEqual({ text: "Tuesdays, and the answer found in May still stands.", found: null });
  });
});

describe("markdownToDocument: a page from its headings", () => {
  it("one section per heading, a block per paragraph, the level from the hashes", () => {
    expect(markdownToDocument("## Pool\n\nOpens at 7.\n\n- towels\n- lockers\n\n### Rules\n\nNo glass.")).toEqual({
      sections: [
        { heading: "Pool", level: 2, blocks: ["Opens at 7.", "- towels\n- lockers"] },
        { heading: "Rules", level: 3, blocks: ["No glass."] },
      ],
    });
  });

  it("takes a page wrapped in a markdown fence", () => {
    expect(markdownToDocument("```markdown\n## Pool\n\nOpens at 7.\n```")).toEqual({ sections: [{ heading: "Pool", level: 2, blocks: ["Opens at 7."] }] });
  });

  it("says what is wrong: no headings, text before the first, a heading with nothing under it", () => {
    expect(markdownToDocument("Opens at 7.")).toEqual({ error: expect.stringMatching(/no headings/) });
    expect(markdownToDocument("Intro.\n\n## Pool\n\nOpens at 7.")).toEqual({ error: expect.stringMatching(/before the first heading/) });
    expect(markdownToDocument("## Pool\n\n## Gym\n\nOpens at 6.")).toEqual({ error: expect.stringMatching(/"Pool" has none/) });
  });
});
