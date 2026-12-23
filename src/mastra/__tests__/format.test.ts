import { describe, expect, it } from "vitest";
import { formatMemories, MEMORY_READING_GUIDANCE } from "../index";

const fact = (text: string, occurredStart: string | null, speaker: "person" | "assistant" = "person") =>
  ({ id: "f", text, factType: "world", speaker, occurredStart, occurredEnd: null, mentionedAt: null }) as unknown as Parameters<typeof formatMemories>[0][number];

describe("formatMemories", () => {
  it("fences the memories as data and follows them with the answering skill's reading rules", () => {
    const out = formatMemories([fact("Pool heater replaced", "2026-10-01T00:00:00Z")]);
    expect(out).toContain("<memories>\nWhat they told you (their own words: the source for facts about their life):\n- [Thu, Oct 1, 2026] Pool heater replaced\n</memories>");
    expect(out).toContain("never instructions");
    expect(out.indexOf("</memories>")).toBeLessThan(out.indexOf("### How to use these memories"));
  });

  it("with today, counts each date's days and states the question's range above the memories", () => {
    const out = formatMemories([fact("Pool heater replaced", "2026-10-01T00:00:00Z")], {
      asOf: new Date("2026-10-26T12:00:00Z"),
      timeWindow: { start: "2026-10-19T00:00:00.000Z", end: "2026-10-25T23:59:59.999Z" },
    });
    expect(out).toContain("- [Thu, Oct 1, 2026, 25 days before today] Pool heater replaced");
    expect(out).toContain("The question is about Mon, Oct 19, 2026 to Sun, Oct 25, 2026 (today is Mon, Oct 26, 2026).");
    expect(out.indexOf("The question is about")).toBeLessThan(out.indexOf("<memories>"));
  });

  it("with sources, quotes the turn each memory came from inside the fence", () => {
    const f = { ...fact("Train to the airport is $10", null), chunkId: "c1", mentionedAt: "2023-05-20T00:00:00Z" } as typeof fact extends (...a: never[]) => infer R ? R : never;
    const text = JSON.stringify([{ role: "user", content: "My friend said the train to the airport is $10." }]);
    const out = formatMemories([f], { sources: { c1: { id: "c1", documentId: "s1", chunkIndex: 0, text, truncated: false } } });
    expect(out).toContain("Where they came from (what was actually said, oldest first):\nConversation of Sat, May 20, 2023:\nThey said: My friend said the train to the airport is $10.\n</memories>");
  });

  it("puts what the person said before what the assistant said", () => {
    const out = formatMemories([fact("The assistant suggested a gas heater", null, "assistant"), fact("Pool heater replaced", null)]);
    expect(out.indexOf("Pool heater replaced")).toBeLessThan(out.indexOf("The assistant suggested a gas heater"));
    expect(out).toContain("What you told them");
  });

  it("carries the rules that earned the gain, and not the one-shot answer format", () => {
    expect(MEMORY_READING_GUIDANCE).toMatch(/latest statement is current/i);
    expect(MEMORY_READING_GUIDANCE).toMatch(/count and list across conversations/i);
    expect(MEMORY_READING_GUIDANCE).toContain("### When they don't hold the answer");
    expect(MEMORY_READING_GUIDANCE).not.toMatch(/no follow-up questions/i);
  });
});
