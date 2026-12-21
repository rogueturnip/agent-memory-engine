import { describe, expect, it } from "vitest";
import { mean } from "../eval-ablations";

const run = (accuracy: number, multi: number, leaks = 0) => ({
  accuracy,
  byType: { "multi-session": { n: 12, accuracy: multi } },
  abstention: { n: 3, accuracy: 33.3 },
  evidenceRecall: 100,
  leakedFacts: leaks,
  errors: 0,
  tokens: { answer: { inputTokens: 1, outputTokens: 1 } },
});

describe("mean of repeated runs", () => {
  it("averages accuracy per type and sums leaks, so one leaking run is never averaged away", () => {
    const m = mean([run(80, 60), run(88, 75, 1), run(84, 66)]);
    expect(m.accuracy).toBe(84);
    expect(m.byType["multi-session"]).toEqual({ n: 12, accuracy: 67 });
    expect(m.leakedFacts).toBe(1);
  });
});
