import { describe, expect, it } from "vitest";
import { buildChunkMessage, composeFactText, inferStart, isDegenerate, parseExtraction, salvageFacts, sanitize, splitInHalf } from "../extract";
import { embeddingText, textSignals } from "../index";
import { scoreCandidate, normaliseNames } from "../entities";

const ev = new Date("2026-10-21T15:30:00Z");

describe("parseExtraction (lenient)", () => {
  it("accepts the envelope or a bare array, with code fences and prose around it", () => {
    for (const raw of [
      '{"facts":[{"what":"A"}]}',
      '[{"what":"A"}]',
      '```json\n{"facts":[{"what":"A"}]}\n```',
      'Here you go: {"facts":[{"what":"A"}]} hope that helps',
    ]) {
      const out = parseExtraction(raw, ev);
      expect(out.kind === "facts" && out.facts.map((f) => f.text)).toEqual(["A"]);
    }
  });

  // A real reply from a 4B local model: the second fact's entities lose a closing quote.
  const slipped =
    '```json\n{"facts": [{"what": "The user re-watches Friends on HBO Max.", "fact_type": "world", "entities": ["user", "HBO Max"], "causal_relations": []}, ' +
    '{"what": "The assistant recommended ten sitcoms.", "fact_type": "assistant", "entities": ["assistant", "\\"Friends\\"], "causal_relations": []}, ' +
    '{"what": "The user liked the list.", "fact_type": "world", "entities": [], "causal_relations": [{"target_index": 0}]}]}\n```';

  it("keeps the facts that parse when one fact of the reply is not valid JSON", () => {
    expect(() => JSON.parse(slipped.replace(/```(json)?/g, ""))).toThrow();
    const out = parseExtraction(slipped, ev);
    expect(out.kind).toBe("facts");
    if (out.kind !== "facts") return;
    expect(out.facts.map((f) => f.text)).toEqual(["The user re-watches Friends on HBO Max.", "The user liked the list."]);
    expect(out.unparseable).toBe(1);
    expect(out.returned).toBe(3);
    // The cause still points at the first fact, though the second was lost.
    expect(out.facts[1]!.causedBy).toEqual([0]);
  });

  it("salvages a bare array too, and gives up when there is no list to salvage", () => {
    expect(salvageFacts('[{"what": "A"}, {"what": "B}]')).toEqual([{ what: "A" }, null]);
    expect(salvageFacts("no list here")).toBeNull();
  });

  it("reports a broken envelope instead of guessing", () => {
    expect(parseExtraction("nope", ev).kind).toBe("envelope");
    expect(parseExtraction('{"items":[]}', ev).kind).toBe("envelope");
  });

  it("composes the stored text and treats N/A and empties as absent", () => {
    const out = parseExtraction(JSON.stringify({ facts: [{ what: "Paid dues", when: "May", who: "N/A", why: "", where: "office" }] }), ev);
    expect(out.kind === "facts" && out.facts[0]!.text).toBe("Paid dues | When: May");
  });

  it("maps fact types and kinds the way the spec says", () => {
    const out = parseExtraction(
      JSON.stringify({ facts: [{ what: "a", fact_type: "assistant" }, { what: "b", fact_type: "weird", fact_kind: "assistant" }, { what: "c", fact_kind: "banter" }] }),
      ev,
    );
    if (out.kind !== "facts") throw new Error("expected facts");
    expect(out.facts.map((f) => [f.factType, f.factKind])).toEqual([
      ["experience", "conversation"],
      ["experience", "conversation"],
      ["world", "conversation"],
    ]);
  });

  it("infers an event's start from relative words, and copies it to the end", () => {
    const out = parseExtraction(JSON.stringify({ facts: [{ what: "The roof leaked yesterday", fact_kind: "event" }] }), ev);
    if (out.kind !== "facts") throw new Error("expected facts");
    expect(out.facts[0]!.occurredStart?.toISOString()).toBe("2026-10-20T00:00:00.000Z");
    expect(out.facts[0]!.occurredEnd?.toISOString()).toBe("2026-10-20T00:00:00.000Z");
  });

  it("drops placeholder years and non-events' dates", () => {
    const out = parseExtraction(
      JSON.stringify({ facts: [{ what: "x", fact_kind: "event", occurred_start: "9999-01-01" }, { what: "y", fact_kind: "conversation", occurred_start: "2026-01-01" }] }),
      null,
    );
    if (out.kind !== "facts") throw new Error("expected facts");
    expect(out.facts.map((f) => f.occurredStart)).toEqual([null, null]);
  });

  it("keeps only backward causes and remaps them around rejected facts", () => {
    const out = parseExtraction(
      JSON.stringify({
        facts: [
          { what: "Leak" },
          { what: "..." }, // degenerate — rejected
          { what: "Repair", causal_relations: [{ target_index: 0 }, { target_index: 1 }, { target_index: 3 }] },
          { what: "Fee", causal_relations: [{ target_index: 2 }] },
        ],
      }),
      ev,
    );
    if (out.kind !== "facts") throw new Error("expected facts");
    expect(out.facts.map((f) => [f.text, f.causedBy])).toEqual([
      ["Leak", []],
      ["Repair", [0]],
      ["Fee", [1]],
    ]);
  });

  it("counts a fact with no text key as malformed but skips one whose text is empty", () => {
    const out = parseExtraction(JSON.stringify({ facts: [{ statement: "x" }, { what: "" }, { what: "ok" }] }), ev);
    expect(out).toMatchObject({ kind: "facts", malformed: 1, returned: 3 });
  });

  it("accepts entity objects but stores strings", () => {
    const out = parseExtraction(JSON.stringify({ facts: [{ what: "a", entities: ["Bob", { text: "Acme" }, "  ", 7] }] }), ev);
    expect(out.kind === "facts" && out.facts[0]!.entities).toEqual(["Bob", "Acme", "7"]);
  });
});

describe("tally", () => {
  it("keeps a countable thing the person did, and none for the assistant's words", () => {
    const raw = JSON.stringify({
      facts: [
        { what: "The user ordered a Casper mattress.", fact_type: "world", tally: { kind: "purchase", item: "Casper mattress", amount: 600, unit: "USD" } },
        { what: "The assistant suggested a bed frame.", fact_type: "assistant", tally: { kind: "purchase", item: "bed frame" } },
        { what: "The user likes firm beds.", fact_type: "world" },
        { what: "The user plans a trip.", fact_type: "world", tally: { kind: "trip" } },
      ],
    });
    const out = parseExtraction(raw, ev);
    expect(out.kind === "facts" && out.facts.map((f) => f.tally)).toEqual([
      { kind: "purchase", item: "Casper mattress", status: "done", amount: 600, unit: "USD", quantity: null },
      null,
      null,
      null,
    ]);
  });
});

describe("helpers", () => {
  it("writes the chunk message with a long and ISO event date", () => {
    const msg = buildChunkMessage({ chunk: "hi", index: 0, total: 2, eventDate: ev, context: null, metadata: { channel: "app" }, mission: "Board decisions" });
    expect(msg).toContain("Chunk 1/2");
    expect(msg).toContain("Event Date: Wednesday, October 21, 2026 (2026-10-21)");
    expect(msg).toContain("Context: none");
    expect(msg).toContain("- channel: app");
    expect(msg.indexOf("Board decisions")).toBeLessThan(msg.indexOf("Chunk 1/2"));
  });

  it("composes fact text in order", () => {
    expect(composeFactText("A", "May", "Bob", "budget")).toBe("A | When: May | Involving: Bob | budget");
  });

  it("knows degenerate text", () => {
    expect(isDegenerate("...")).toBe(true);
    expect(isDegenerate(" - ")).toBe(true);
    expect(isDegenerate("ok")).toBe(false);
    expect(isDegenerate("Pool opens")).toBe(false);
  });

  it("strips control characters but keeps tabs and newlines", () => {
    expect(sanitize("a\u0000b\tc\nd\u007F")).toBe("ab\tc\nd");
  });

  it("infers nothing without an event date", () => {
    expect(inferStart("yesterday", null)).toBeNull();
  });

  it("splits long text at a sentence near the middle, JSON arrays at the middle element", () => {
    const text = `${"a".repeat(400)}. ${"b".repeat(400)}`;
    const [l, r] = splitInHalf(text)!;
    expect(l.endsWith(". ")).toBe(true);
    expect(l + r).toBe(text);
    const arr = JSON.stringify(Array.from({ length: 4 }, (_, i) => ({ role: "user", content: "x".repeat(200) + i })));
    expect(splitInHalf(arr)!.map((s) => (JSON.parse(s) as unknown[]).length)).toEqual([2, 2]);
    expect(splitInHalf("short")).toBeNull();
  });

  it("enriches the embedded text with the period and the entities", () => {
    expect(embeddingText({ text: "Gate fixed", occurredStart: new Date("2026-10-20Z"), occurredEnd: null, mentionedAt: null }, ["pool gate"])).toBe(
      "Gate fixed (happened in October 2026) [pool gate]",
    );
    expect(textSignals(["Maria"], new Date("2026-10-20Z"), new Date("2026-10-22Z"))).toBe("Maria October 20 2026 October 22 2026");
  });
});

describe("entity scoring", () => {
  it("identical trigram sets score 1; co-occurrence and recency add evidence", () => {
    const m = { name: "Jon Smith", resolve: true, label: false, nearby: ["Acme"], date: new Date("2026-10-20Z") };
    expect(scoreCandidate(m, { name: "jon smith", lastSeen: null }, new Set(), () => 0)).toBe(1);
    const bare = scoreCandidate(m, { name: "Jonathan Smith", lastSeen: null }, new Set(), () => 0);
    const withContext = scoreCandidate(m, { name: "Jonathan Smith", lastSeen: new Date("2026-10-19Z") }, new Set(["acme"]), () => 1);
    expect(withContext).toBeGreaterThan(bare);
    expect(withContext).toBeGreaterThanOrEqual(0.6);
  });

  it("normalises and dedupes names, keeping the stricter resolve flag", () => {
    expect(normaliseNames([{ name: " Acme   Plumbing ", resolve: true }, { name: "acme plumbing", resolve: false }, { name: " ", resolve: true }])).toEqual([
      { name: "Acme Plumbing", resolve: false },
    ]);
  });
});
