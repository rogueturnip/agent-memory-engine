import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeOverrides, parseOverrides, resolveConfig } from "../config";
import { uuidv7 } from "../ids";
import { renderBaseline, VISIBLE_TABLES, TENANT_TABLES } from "../migrations";
import { assertScope, assertViewer, assertVisibility, canSee, SYSTEM, visibilityColumns, visibilityFromRow } from "../scope";

describe("uuidv7", () => {
  it("is a version-7, variant-10 UUID", () => {
    expect(uuidv7()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("sorts in creation order, including many ids in the same millisecond", () => {
    const ids = Array.from({ length: 500 }, () => uuidv7(1_800_000_000_000));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("encodes the timestamp in the first 48 bits", () => {
    const id = uuidv7(1_800_000_000_123);
    expect(parseInt(id.replace(/-/g, "").slice(0, 12), 16)).toBe(1_800_000_000_123);
  });
});

describe("scope and viewer validation", () => {
  it("accepts prefixed uuid tenant ids", () => {
    expect(() => assertScope({ tenantId: "org:0194e7a2-1c3b-7d4e-8f00-000000000001", bankId: "main" })).not.toThrow();
  });

  it.each(["", "a b", "x'; drop", "a,b", "é", "x".repeat(201)])("rejects tenant id %j", (tenantId) => {
    expect(() => assertScope({ tenantId, bankId: "main" })).toThrow(/tenantId/);
  });

  it("rejects audiences that are not simple lowercase tokens", () => {
    expect(() => assertViewer({ userId: "u", audiences: ["Board"] })).toThrow(/audience/);
    expect(() => assertViewer({ userId: "u", audiences: ["a,b"] })).toThrow(/audience/);
    expect(() => assertViewer({ userId: null, audiences: ["board"] })).not.toThrow();
  });

  it("requires an owner for private visibility", () => {
    expect(() => assertVisibility({ level: "private", ownerUserId: "" })).toThrow(/ownerUserId/);
  });
});

describe("canSee mirrors the RLS policy", () => {
  const resident = { userId: "r", audiences: [] };
  const board = { userId: "b", audiences: ["board"] };
  const cases = [
    { v: { level: "tenant" as const }, resident: true, board: true },
    { v: { level: "audience" as const, audience: "board" }, resident: false, board: true },
    { v: { level: "private" as const, ownerUserId: "r" }, resident: true, board: false },
    { v: { level: "private" as const, ownerUserId: "someone" }, resident: false, board: false },
  ];
  it.each(cases)("$v.level", ({ v, resident: r, board: b }) => {
    expect(canSee(resident, v)).toBe(r);
    expect(canSee(board, v)).toBe(b);
    expect(canSee(SYSTEM, v)).toBe(true);
  });

  it("a viewer with no user id never sees a private row", () => {
    expect(canSee({ userId: null, audiences: [] }, { level: "private", ownerUserId: "r" })).toBe(false);
  });

  it("round-trips through the stored columns", () => {
    for (const { v } of cases) expect(visibilityFromRow(visibilityColumns(v))).toEqual(v);
  });
});

describe("config hierarchy", () => {
  it("applies tenant then bank over the global defaults", () => {
    const out = resolveConfig(DEFAULT_CONFIG, { retainChunkSize: 2000 }, { retainChunkSize: 1500, enableObservations: false });
    expect(out.retainChunkSize).toBe(1500);
    expect(out.enableObservations).toBe(false);
    expect(out.enableAutoConsolidation).toBe(true);
  });

  it("treats null as a tombstone: the bank falls back to the tenant value", () => {
    const out = resolveConfig(DEFAULT_CONFIG, { retainChunkSize: 2000 }, { retainChunkSize: null });
    expect(out.retainChunkSize).toBe(2000);
  });

  it("rejects unknown keys instead of storing a typo that does nothing", () => {
    expect(() => parseOverrides({ retainChunkSise: 2000 }, "bank")).toThrow(/unknown key "retainChunkSise"/);
  });

  it("rejects out-of-range values", () => {
    expect(() => parseOverrides({ retainChunkSize: 10 }, "bank")).toThrow(/invalid value/);
  });

  it("removes an override when a patch sets it to null", () => {
    expect(mergeOverrides({ retainChunkSize: 2000, enableObservations: false }, { retainChunkSize: null })).toEqual({
      enableObservations: false,
    });
  });
});

describe("renderBaseline", () => {
  it("bakes the dimension and text-search config in", () => {
    const sql = renderBaseline({ dimensions: 1536, textSearchConfig: "simple" });
    expect(sql).toContain("vector(1536)");
    expect(sql).toContain("'simple'::regconfig");
  });

  it("refuses values that would be spliced into DDL unsafely", () => {
    expect(() => renderBaseline({ dimensions: 0 })).toThrow(/dimensions/);
    expect(() => renderBaseline({ dimensions: 8, textSearchConfig: "english'); drop" })).toThrow(/textSearchConfig/);
  });

  it("enables and FORCES row-level security on every table", () => {
    const sql = renderBaseline({ dimensions: 8 });
    for (const t of [...TENANT_TABLES, ...VISIBLE_TABLES]) {
      expect(sql).toContain(`ALTER TABLE memory.${t} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE memory.${t} FORCE ROW LEVEL SECURITY;`);
    }
  });

  it("covers every table it creates with a policy list entry", () => {
    const created = [...renderBaseline({ dimensions: 8 }).matchAll(/CREATE TABLE IF NOT EXISTS memory\.(\w+)/g)].map((m) => m[1]);
    expect(created.sort()).toEqual([...TENANT_TABLES, ...VISIBLE_TABLES].sort());
  });
});
