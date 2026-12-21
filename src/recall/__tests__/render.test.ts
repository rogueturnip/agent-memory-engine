import { describe, expect, it } from "vitest";
import { chronological, memoryDate, memoryLine } from "../render";

const f = (occurredStart: string | null, mentionedAt: string | null, occurredEnd: string | null = null, text = "x") => ({ text, occurredStart, occurredEnd, mentionedAt });

describe("memoryDate", () => {
  it("shows one weekday date when it happened the day it was said", () => {
    expect(memoryDate(f("2023-05-30T09:00:00Z", "2023-05-30T21:00:00Z"))).toBe("[Tue, May 30, 2023]");
  });

  it("shows when it happened AND when it was said once they differ", () => {
    expect(memoryDate(f("2023-05-20T00:00:00Z", "2023-05-23T18:03:00Z"))).toBe("[Sat, May 20, 2023; mentioned Tue, May 23, 2023]");
  });

  it("says a fact with no date of its own was only mentioned then", () => {
    expect(memoryDate(f(null, "2023-02-14T20:47:00Z"))).toBe("[mentioned Tue, Feb 14, 2023]");
  });

  it("keeps a coarse date at the precision it was recorded", () => {
    expect(memoryDate(f("2023-04-01T00:00:00Z", "2023-05-30T00:00:00Z", "2023-04-30T23:59:59Z"))).toBe("[April 2023; mentioned Tue, May 30, 2023]");
    expect(memoryDate(f("2022-01-01T00:00:00Z", null, "2022-12-31T23:59:59Z"))).toBe("[2022]");
  });

  it("is empty for an undated fact, and the line is then just the text", () => {
    expect(memoryDate(f(null, null))).toBe("");
    expect(memoryLine(f(null, null, null, "Pool opens at 9"))).toBe("Pool opens at 9");
  });
});

describe("chronological", () => {
  it("orders oldest first by when it happened (else when said), undated last", () => {
    const facts = [f(null, null, null, "undated"), f("2023-05-20T00:00:00Z", null, null, "may"), f(null, "2023-02-14T00:00:00Z", null, "feb"), f("2023-03-01T00:00:00Z", "2023-05-01T00:00:00Z", null, "mar")];
    expect(chronological(facts).map((x) => x.text)).toEqual(["feb", "mar", "may", "undated"]);
  });
});
