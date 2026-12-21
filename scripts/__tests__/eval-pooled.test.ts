import { describe, expect, it } from "vitest";
import { parseSet, pool } from "../eval-pooled";

describe("pooled scoring across question sets", () => {
  it("turns a set spec into the sampler args that rebuild that exact set", () => {
    expect(parseSet("A=/x/s50pg@1")).toEqual({ name: "A", db: "/x/s50pg", args: ["--seed", "1"] });
    expect(parseSet("C=/x/s50f@1:2:3")).toEqual({ name: "C", db: "/x/s50f", args: ["--seed", "3", "--held-out-from", "1,2"] });
    expect(() => parseSet("C=/x/s50f")).toThrow(/NAME=<manifest>@/);
  });

  it("averages the sets, and refuses to pool when one failed rather than flatter the rest", () => {
    expect(pool([89.3, 92.7, 80])).toBe(87.3);
    expect(pool([89.3, null, 80])).toBeNull();
    expect(pool([])).toBeNull();
  });
});
