import { describe, expect, it } from "vitest";
import { newPace } from "..";

/** Steps of a fixed length against a 300 s limit, until the pace says stop: how many ran. */
function stepsRun(stepMs: number, limitMs = 300_000): number {
  let t = 0;
  const pace = newPace(limitMs, () => t);
  for (let n = 1; n < 100; n++) {
    pace.stepStarts();
    t += stepMs;
    if (!pace.stepEnds()) return n;
  }
  return 100;
}

describe("the time kept for the answer", () => {
  it("a fast model searches until only the smallest reserve is left", () => {
    // 2 s steps: the reserve is 20% of 300 s (60 s), so about 118 steps would fit; the loop's own step cap ends it first.
    expect(stepsRun(2_000)).toBeGreaterThan(50);
  });

  it("a slow model stops while two of its own steps still fit, for the answer", () => {
    // 60 s steps: after 2 steps (120 s), one more (180 s) plus an answer of two steps (300 s) is exactly the limit; after 3 it is over.
    expect(stepsRun(60_000)).toBe(3);
    // Its answer then has the 120 s it needs.
    expect(300_000 - 3 * 60_000).toBeGreaterThanOrEqual(2 * 60_000);
  });

  it("a model slower than the limit allows stops after its first step", () => {
    expect(stepsRun(150_000)).toBe(1);
  });
});
