import { describe, expect, it } from "vitest";
import { cronDue, firedSince, mergeTrigger, validCron } from "../trigger";

describe("mergeTrigger (§1.2)", () => {
  it("a patch merges over the stored trigger — changing one setting never resets another", () => {
    const stored = mergeTrigger({}, { mode: "delta", exclude_mental_models: true });
    const next = mergeTrigger(stored, { budget: "high" });
    expect(next).toMatchObject({ mode: "delta", exclude_mental_models: true, budget: "high" });
  });

  it("refresh_cron and refresh_after_consolidation exclude each other; setting one drops the other", () => {
    expect(() => mergeTrigger({}, { refresh_cron: "0 6 * * *", refresh_after_consolidation: true })).toThrow(/cannot both/);
    const a = mergeTrigger({}, { refresh_after_consolidation: true });
    expect(mergeTrigger(a, { refresh_cron: "0 6 * * *" })).toMatchObject({ refresh_cron: "0 6 * * *", refresh_after_consolidation: false });
    const b = mergeTrigger({}, { refresh_cron: "0 6 * * *" });
    expect(mergeTrigger(b, { refresh_after_consolidation: true })).toMatchObject({ refresh_cron: null, refresh_after_consolidation: true });
  });

  it("rejects an invalid cron, an empty fact_types list and unknown keys; a blank cron is null", () => {
    expect(() => mergeTrigger({}, { refresh_cron: "every day" })).toThrow(/cron/);
    expect(() => mergeTrigger({}, { fact_types: [] })).toThrow();
    expect(() => mergeTrigger({}, { nope: 1 } as never)).toThrow();
    expect(mergeTrigger({}, { refresh_cron: "  " }).refresh_cron).toBeNull();
    expect(validCron("0 6 * * *")).toBe(true);
    expect(validCron("0 6 * * * *")).toBe(false);
  });
});

describe("cron due-ness (operations.md §8.2)", () => {
  const now = new Date("2026-10-26T12:00:00Z");
  it("fired since: the last boundary at or before now is later than `last` (or there is no last)", () => {
    expect(firedSince("0 6 * * *", null, now)).toBe(true);
    expect(firedSince("0 6 * * *", new Date("2026-10-26T05:00:00Z"), now)).toBe(true);
    expect(firedSince("0 6 * * *", new Date("2026-10-26T07:00:00Z"), now)).toBe(false);
    expect(firedSince("bad", null, now)).toBeNull();
  });

  it("a full refresh is due only when some refresh ran since the last full one; full outranks plain", () => {
    const t = mergeTrigger({}, { refresh_cron: "0 * * * *", full_refresh_cron: "0 0 * * 0" });
    const lastFull = new Date("2026-10-18T00:00:00Z");
    expect(cronDue(t, { lastRefreshedAt: new Date("2026-10-20T00:00:00Z"), lastFullRefreshedAt: lastFull }, now)).toBe("full");
    // Nothing ran since the last full one: no drift to clear, so only the plain cron can fire.
    expect(cronDue(t, { lastRefreshedAt: lastFull, lastFullRefreshedAt: lastFull }, now)).toBe("plain");
    expect(cronDue(mergeTrigger({}, {}), { lastRefreshedAt: null, lastFullRefreshedAt: null }, now)).toBeNull();
  });
});
