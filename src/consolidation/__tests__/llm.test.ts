import { describe, expect, it } from "vitest";
import { Defer } from "../../operations";
import { widen } from "../apply";
import {
  buildConsolidationMessage,
  callWithRetry,
  classify,
  DEFAULT_MISSION,
  FailFast,
  parseConsolidation,
  parseDedup,
  repairResponse,
  type PoolObservation,
} from "../llm";
import { scriptedAgent } from "../../testing/models";

const F1 = "01a00000-0000-7000-8000-000000000001";
const F2 = "01a00000-0000-7000-8000-000000000002";
const O1 = "01b00000-0000-7000-8000-00000000000a";
const O2 = "01c00000-0000-7000-8000-00000000000b";
const obs = (id: string, text: string, extra: Partial<PoolObservation> = {}): PoolObservation => ({
  id,
  text,
  proofCount: 1,
  occurredStart: null,
  occurredEnd: null,
  mentionedAt: null,
  sources: [],
  ...extra,
});
const ctx = { factIds: [F1, F2], pool: [obs(O1, "Pool opens at 6"), obs(O2, "Gym opens at 5")], remaining: null };
const empty = { creates: [], updates: [], deletes: [] };

describe("the prompt (§8)", () => {
  it("uses the default mission, lists facts with their times, and marks observations newer than the batch", () => {
    const msg = buildConsolidationMessage({
      mission: "",
      remaining: null,
      facts: [{ id: F1, text: "Pool opened at 7", occurredStart: new Date("2026-01-01T09:00Z"), occurredEnd: null, mentionedAt: null }],
      pool: [obs(O1, "Pool opens at 6", { mentionedAt: new Date("2026-03-01T00:00Z") }), obs(O2, "Gym", { mentionedAt: new Date("2025-01-01T00:00Z") })],
      sourceFactsMaxTokens: 4096,
      sourceFactsMaxTokensPerObservation: 256,
    });
    expect(msg).toContain(DEFAULT_MISSION);
    expect(msg).toContain(`- [${F1}] Pool opened at 7 (occurred_start=2026-01-01T09:00Z)`);
    const listed = JSON.parse(msg.split("## Existing observations\n")[1]!) as { id: string; newer_than_input_facts?: boolean }[];
    expect(listed.find((o) => o.id === O1)!.newer_than_input_facts).toBe(true);
    expect(listed.find((o) => o.id === O2)!.newer_than_input_facts).toBeUndefined();
  });

  it("tells the model when the scope is full or nearly full", () => {
    const base = { mission: "m", facts: [{ id: F1, text: "x", occurredStart: null, occurredEnd: null, mentionedAt: null }], pool: [], sourceFactsMaxTokens: 1, sourceFactsMaxTokensPerObservation: 1 };
    expect(buildConsolidationMessage({ ...base, remaining: 0 })).toContain("only update or delete");
    expect(buildConsolidationMessage({ ...base, remaining: 1 })).toContain("Only 1 new observation");
    expect(buildConsolidationMessage({ ...base, remaining: null })).not.toContain("## Capacity");
  });

  it("tells the model when the facts are the assistant's own words, and only then", () => {
    const base = { mission: "m", remaining: null, facts: [{ id: F1, text: "The assistant quoted a taxi at 20,000 yen", occurredStart: null, occurredEnd: null, mentionedAt: null }], pool: [], sourceFactsMaxTokens: 1, sourceFactsMaxTokensPerObservation: 1 };
    expect(buildConsolidationMessage({ ...base, speaker: "assistant" })).toContain("what the assistant itself said");
    expect(buildConsolidationMessage({ ...base, speaker: "person" })).not.toContain("## Whose words");
    expect(buildConsolidationMessage(base)).not.toContain("## Whose words");
  });
});

describe("parseConsolidation", () => {
  it("reads the three lists, tolerating fences and prose, and accepts `id` for a delete", () => {
    const r = parseConsolidation('Sure!\n```json\n{"creates":[{"text":"A","source_fact_ids":["x","x"]}],"deletes":[{"id":"o"}]}\n```');
    expect(r.creates).toEqual([{ text: "A", sourceFactIds: ["x"], reason: "" }]);
    expect(r.deletes).toEqual([{ observationId: "o", mergedInto: null, reason: "" }]);
  });

  it("drops a malformed delete instead of sinking the whole response", () => {
    expect(parseConsolidation('{"creates":[{"text":"A","source_fact_ids":["x"]}],"deletes":[{"reason":"no id"}]}').creates).toHaveLength(1);
  });

  it("fails fast on something that is not one JSON object", () => {
    expect(() => parseConsolidation("no")).toThrow(FailFast);
    expect(() => parseConsolidation('{"creates": "nope"}')).toThrow(FailFast);
  });
});

describe("repairResponse — §8 code-side repair", () => {
  it("1: an update addressed to a fact id becomes a create", () => {
    const r = repairResponse({ ...empty, updates: [{ observationId: F1, text: "T", sourceFactIds: [F1], reason: "" }] }, ctx);
    expect(r.creates.map((c) => c.text)).toEqual(["T"]);
    expect(r.updates).toEqual([]);
  });

  it("2: creates beyond the remaining capacity are truncated", () => {
    const creates = [1, 2, 3].map((i) => ({ text: `T${i}`, sourceFactIds: [F1], reason: "" }));
    expect(repairResponse({ ...empty, creates }, { ...ctx, remaining: 2 }).creates).toHaveLength(2);
  });

  it("3: two updates of one observation collapse — last text, union of sources", () => {
    const r = repairResponse(
      { ...empty, updates: [{ observationId: O1, text: "first", sourceFactIds: [F1], reason: "" }, { observationId: O1, text: "second", sourceFactIds: [F2], reason: "" }] },
      ctx,
    );
    expect(r.updates).toEqual([{ observationId: O1, text: "second", sourceFactIds: [F1, F2], reason: "" }]);
  });

  it("4: a miscopied id is repaired when exactly one known id shares its first two UUID groups", () => {
    const miscopied = `${O1.slice(0, 13)}ffff-ffff-ffffffffffff`;
    const r = repairResponse({ ...empty, updates: [{ observationId: miscopied, text: "T", sourceFactIds: [F1], reason: "" }] }, ctx);
    expect(r.updates[0]!.observationId).toBe(O1);
    // Two candidates share the prefix: ambiguous, so it is NOT guessed (and is then rejected as unknown).
    const twins = { ...ctx, pool: [obs(O1, "a"), obs(`${O1.slice(0, 13)}0000-0000-000000000099`, "b")] };
    expect(repairResponse({ ...empty, updates: [{ observationId: miscopied, text: "T", sourceFactIds: [F1], reason: "" }] }, twins).updates).toEqual([]);
  });

  it("5–6: an update beats a delete of the same observation; unknown ids and self-merges are rejected", () => {
    const r = repairResponse(
      {
        creates: [],
        updates: [{ observationId: O1, text: "T", sourceFactIds: [F1], reason: "" }, { observationId: "nope", text: "T", sourceFactIds: [F1], reason: "" }],
        deletes: [
          { observationId: O1, mergedInto: null, reason: "" },
          { observationId: O2, mergedInto: O2, reason: "" },
          { observationId: "ghost", mergedInto: null, reason: "" },
        ],
      },
      ctx,
    );
    expect(r.updates.map((u) => u.observationId)).toEqual([O1]);
    expect(r.deletes).toEqual([{ observationId: O2, mergedInto: null, reason: "" }]);
  });

  it("7: actions citing no fact of this batch are dropped and counted", () => {
    const r = repairResponse({ ...empty, creates: [{ text: "T", sourceFactIds: ["not-in-batch"], reason: "" }] }, ctx);
    expect(r.creates).toEqual([]);
    expect(r.unresolvedActions).toBe(1);
  });

  it("8: a create restating a shown observation, or this response's own update, is dropped", () => {
    const r = repairResponse(
      {
        creates: [
          { text: "Pool  opens at 6", sourceFactIds: [F1], reason: "" },
          { text: "New text", sourceFactIds: [F1], reason: "" },
          { text: "Brand new", sourceFactIds: [F2], reason: "" },
        ],
        updates: [{ observationId: O2, text: "New text", sourceFactIds: [F1], reason: "" }],
        deletes: [],
      },
      ctx,
    );
    expect(r.creates.map((c) => c.text)).toEqual(["Brand new"]);
  });
});

describe("failure classes and retries", () => {
  it("auth errors and rate limits propagate (never mark facts failed); not-retryable fails fast", () => {
    expect(classify({ statusCode: 401 }).kind).toBe("propagate");
    const limited = classify({ statusCode: 429, responseHeaders: { "retry-after": "30" } });
    expect(limited.kind).toBe("propagate");
    expect(limited.kind === "propagate" && limited.error).toBeInstanceOf(Defer);
    expect(classify({ cause: { statusCode: 403 } }).kind).toBe("propagate");
    expect(classify({ isRetryable: false }).kind).toBe("fail-fast");
    expect(classify(new FailFast("x")).kind).toBe("fail-fast");
    expect(classify(new Error("socket hang up")).kind).toBe("retry");
  });

  it("an unparsable reply is not re-sent; a transient error is retried with backoff", async () => {
    const waits: number[] = [];
    const usage = { inputTokens: 0, outputTokens: 0 };
    const garbage = scriptedAgent(() => "not json");
    expect(await callWithRetry({ agent: garbage.agent, skills: [], temperature: 0, maxAttempts: 3, sleep: async (ms) => void waits.push(ms) }, "u", parseConsolidation, usage)).toBeNull();
    expect(garbage.calls).toHaveLength(1);

    let n = 0;
    const flaky = scriptedAgent(() => {
      if (++n < 3) throw new Error("socket hang up");
      return JSON.stringify(empty);
    });
    expect(await callWithRetry({ agent: flaky.agent, skills: [], temperature: 0, maxAttempts: 3, sleep: async (ms) => void waits.push(ms) }, "u", parseConsolidation, usage)).toEqual(empty);
    expect(waits).toEqual([1000, 2000]);
  });

  it("a reply cut off at the output limit fails fast", async () => {
    const cut = scriptedAgent(() => ({ text: '{"creates": [', finishReason: "length" }));
    expect(await callWithRetry({ agent: cut.agent, skills: [], temperature: 0, maxAttempts: 3 }, "u", parseConsolidation, { inputTokens: 0, outputTokens: 0 })).toBeNull();
    expect(cut.calls).toHaveLength(1);
  });
});

describe("dedup verdicts and time bounds", () => {
  it("anything but a clear merge is keep; an empty merge text falls back to the twin", () => {
    expect(parseDedup("garbage", "twin")).toEqual({ action: "keep" });
    expect(parseDedup('{"action":"maybe"}', "twin")).toEqual({ action: "keep" });
    expect(parseDedup('{"action":"merge","text":""}', "twin")).toEqual({ action: "merge", text: "twin" });
  });

  it("widen takes the earliest start and the latest end, ignoring missing values", () => {
    const d = (s: string) => new Date(s);
    expect(
      widen([
        { event_date: d("2026-02-01"), occurred_start: d("2026-02-01"), occurred_end: null, mentioned_at: d("2026-03-01") },
        { event_date: d("2026-01-01"), occurred_start: null, occurred_end: d("2026-04-01"), mentioned_at: null },
      ]),
    ).toEqual({ event_date: d("2026-01-01"), occurred_start: d("2026-02-01"), occurred_end: d("2026-04-01"), mentioned_at: d("2026-03-01") });
  });
});
