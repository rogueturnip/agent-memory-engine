import { describe, expect, it } from "vitest";
import { configSchema, DEFAULT_CONFIG, resolveConfig } from "../../config";
import { batchKey, remainingCapacity, resolveScopes, ScopeResolutionError, settingsForScope, MAX_COMBINATION_TAGS } from "../scopes";

const TENANT = { level: "tenant" } as const;

describe("resolveScopes (§4)", () => {
  it("combined: one scope, exactly the fact's tags (sorted, de-duplicated)", () => {
    expect(resolveScopes(["b", "a", "a"], "combined")).toEqual({ scopes: [["a", "b"]], shape: "combined" });
  });

  it("shared: the one untagged scope, whatever the tags", () => {
    expect(resolveScopes(["a", "b"], "shared")).toEqual({ scopes: [[]], shape: "scope" });
  });

  it("per_tag: one scope per tag; untagged falls back to combined", () => {
    expect(resolveScopes(["b", "a"], "per_tag")).toEqual({ scopes: [["a"], ["b"]], shape: "fanout" });
    expect(resolveScopes(["a"], "per_tag")).toEqual({ scopes: [["a"]], shape: "scope" });
    expect(resolveScopes([], "per_tag")).toEqual({ scopes: [[]], shape: "combined" });
  });

  it("all_combinations: every non-empty subset, and refuses a tag count that would explode", () => {
    expect(resolveScopes(["a", "b"], "all_combinations").scopes).toEqual([["a"], ["b"], ["a", "b"]]);
    const many = Array.from({ length: MAX_COMBINATION_TAGS + 1 }, (_, i) => `t${i}`);
    expect(() => resolveScopes(many, "all_combinations")).toThrow(ScopeResolutionError);
  });

  it("explicit lists expand * globs against the fact's own tags (case-sensitive), keeping literals", () => {
    expect(resolveScopes(["unit:4C", "unit:9", "Unit:X"], [["unit:*"]]).scopes).toEqual([["unit:4C", "unit:9"]]);
    expect(resolveScopes(["unit:4C"], [["unit:*", "board"]]).scopes).toEqual([["board", "unit:4C"]]);
  });

  it("a glob scope that matched nothing is dropped — it must never become the bank-wide scope", () => {
    expect(resolveScopes(["a"], [["zzz*"], ["a"]]).scopes).toEqual([["a"]]);
    // Every scope dropped: fall back to combined, NOT to the empty scope.
    expect(resolveScopes(["a"], [["zzz*"]])).toEqual({ scopes: [["a"]], shape: "combined" });
    // An intentionally empty scope is kept.
    expect(resolveScopes(["a"], [[]]).scopes).toEqual([[]]);
  });
});

describe("batchKey", () => {
  it("separates visibility levels, owners, speakers and scope shapes", () => {
    const one = resolveScopes(["a"], "combined");
    const keys = new Set([
      batchKey(TENANT, "person", one),
      batchKey(TENANT, "assistant", one),
      batchKey({ level: "audience", audience: "board" }, "person", one),
      batchKey({ level: "private", ownerUserId: "u1" }, "person", one),
      batchKey({ level: "private", ownerUserId: "u2" }, "person", one),
      batchKey(TENANT, "person", resolveScopes(["a"], "per_tag")),
    ]);
    expect(keys.size).toBe(6);
  });

  it("cannot be forged by a tag that looks like a separator", () => {
    expect(batchKey(TENANT, "person", { scopes: [["a|b"]], shape: "combined" })).not.toBe(batchKey(TENANT, "person", { scopes: [["a", "b"]], shape: "combined" }));
  });
});

describe("strategies (§5)", () => {
  const cfg = resolveConfig(DEFAULT_CONFIG, {
    maxObservationsPerScope: 10,
    observationsMission: "bank mission",
    consolidationStrategies: [
      { scopes: [{ tags: ["unit:*"], tagsMatch: "all" }], maxObservationsPerScope: 3 },
      { scopes: [{ tags: ["unit:*"], tagsMatch: "all" }], observationsMission: "never reached" },
      { scopes: [{ tags: ["board"], tagsMatch: "exact" }], observationsMission: "board only" },
    ],
  });

  it("the first strategy that claims a scope wins outright; what it leaves unset comes from the bank", () => {
    expect(settingsForScope(cfg, ["unit:4C"])).toMatchObject({ maxObservations: 3, mission: "bank mission" });
  });

  it("exact match needs every tag covered", () => {
    expect(settingsForScope(cfg, ["board"]).mission).toBe("board only");
    expect(settingsForScope(cfg, ["board", "extra"]).mission).toBe("bank mission");
  });

  it("the untagged scope is never claimed", () => {
    expect(settingsForScope(cfg, []).maxObservations).toBe(10);
  });

  it("malformed or empty strategies are dropped at parse time, not raised", () => {
    const parsed = configSchema.shape.consolidationStrategies.parse([
      { scopes: [{ tags: ["x"] }] }, // overrides nothing
      { scopes: "nope", maxObservationsPerScope: 1 }, // malformed
      { scopes: [{ tags: ["y"] }], maxObservationsPerScope: 2 },
    ]);
    expect(parsed).toEqual([{ scopes: [{ tags: ["y"], tagsMatch: "all" }], maxObservationsPerScope: 2 }]);
  });
});

describe("remainingCapacity (§7)", () => {
  it("−1 is unlimited, 0 allows no creates, the untagged scope is never capped", () => {
    expect(remainingCapacity(-1, ["a"], 99)).toBeNull();
    expect(remainingCapacity(0, ["a"], 0)).toBe(0);
    expect(remainingCapacity(5, ["a"], 3)).toBe(2);
    expect(remainingCapacity(5, ["a"], 9)).toBe(0);
    expect(remainingCapacity(5, [], 9)).toBeNull();
  });
});
