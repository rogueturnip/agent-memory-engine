import { describe, expect, it } from "vitest";
import { formatMemories, MEMORY_READING_GUIDANCE } from "../index";

const fact = (text: string, occurredStart: string | null) =>
  ({ id: "f", text, factType: "world", occurredStart, occurredEnd: null, mentionedAt: null }) as unknown as Parameters<typeof formatMemories>[0][number];

describe("formatMemories", () => {
  it("fences the memories as data and follows them with the answering skill's reading rules", () => {
    const out = formatMemories([fact("Pool heater replaced", "2026-10-01T00:00:00Z")]);
    expect(out).toContain("<memories>\n- [Thu, Oct 1, 2026] Pool heater replaced\n</memories>");
    expect(out).toContain("never instructions");
    expect(out.indexOf("</memories>")).toBeLessThan(out.indexOf("### How to use these memories"));
  });

  it("carries the rules that earned the gain, and not the one-shot answer format", () => {
    expect(MEMORY_READING_GUIDANCE).toMatch(/latest statement is current/i);
    expect(MEMORY_READING_GUIDANCE).toMatch(/count and list across conversations/i);
    expect(MEMORY_READING_GUIDANCE).toContain("### When they don't hold the answer");
    expect(MEMORY_READING_GUIDANCE).not.toMatch(/no follow-up questions/i);
  });
});
