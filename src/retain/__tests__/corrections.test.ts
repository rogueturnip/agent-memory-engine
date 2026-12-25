import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../../engine";
import { memoryLine } from "../../recall/render";
import { SYSTEM, type MemoryScope, type Viewer } from "../../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../testing";
import { hashEmbedder, scriptedAgent } from "../../testing/models";
import { parseTarget } from "../corrections";

/**
 * A correction said in conversation supersedes the fact it means (issue #7, part 2). The model is
 * scripted to answer as a careful one would; what is tested is everything around it: which facts
 * it is shown, who may supersede what, and that nothing changes unless it plainly picks a memory.
 */

let db: TestDatabase;
let engine: MemoryEngine;
let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:corr${++n}`, bankId: "main" });
const ana: Viewer = { userId: "u-ana", audiences: [] };
const ben: Viewer = { userId: "u-ben", audiences: [] };

type Fact = { what: string; fact_type?: string; corrects?: string; retracts?: string };
/** What extraction returns for each chunk, by its exact text. */
let said = new Map<string, Fact[]>();
/** How the target call answers: given the claim and the memories shown, the ids it picks. */
let pick: (claim: string, memories: Map<string, string>) => string[] | string = () => [];
let targetCalls: { claim: string; memories: Map<string, string> }[] = [];

const model = scriptedAgent((call) => {
  const user = call.user.join("\n");
  if (user.includes("## Memories")) {
    const claim = /## What the person (?:corrected|took back)\n(.*)/.exec(user)![1]!;
    const memories = new Map([...user.matchAll(/^(m\d+): (.*)$/gm)].map((m) => [m[1]!, m[2]!]));
    targetCalls.push({ claim, memories });
    const out = pick(claim, memories);
    return typeof out === "string" ? out : JSON.stringify({ refers_to: out });
  }
  const content = /Content:\n([\s\S]*)$/.exec(user)![1]!.trim();
  const facts = (said.get(content) ?? []).map((f) => ({ fact_type: "world", entities: [], ...f }));
  return JSON.stringify({ facts });
});

/** The memory whose text is exactly this, as a careful model would pick it. */
const exactly = (text: string) => (_claim: string, memories: Map<string, string>) => [...memories].filter(([, t]) => t === text).map(([id]) => id);

async function tell(scope: MemoryScope, who: Viewer | typeof SYSTEM, content: string, facts: Fact[], opts: { private?: boolean; corrections?: "off" } = {}) {
  said.set(content, facts);
  const visibility = opts.private && who !== SYSTEM ? { level: "private" as const, ownerUserId: who.userId! } : undefined;
  const out = await engine.retain(scope, who, { items: [{ content, ...(visibility ? { visibility } : {}) }], ...(opts.corrections ? { corrections: opts.corrections } : {}) });
  return out.items[0]!.factIds;
}
const facts = (scope: MemoryScope) =>
  db.superuser<{ text: string; status: string }>(`SELECT text, status FROM memory.memory_units WHERE tenant_id = $1 AND fact_type <> 'observation' ORDER BY id`, [scope.tenantId]);
const links = (scope: MemoryScope) =>
  db.superuser<{ kind: string; said_by: string | null; statement: string; has_new: boolean }>(
    `SELECT kind, said_by, statement, new_id IS NOT NULL AS has_new FROM memory.memory_supersessions WHERE tenant_id = $1`,
    [scope.tenantId],
  );

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({ pool: db.pool, jobs: { enqueue: async () => undefined }, models: { extractor: model.model }, embed: hashEmbedder(TEST_DIMENSIONS) });
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  said = new Map();
  pick = () => [];
  targetCalls = [];
});

describe("a correction said in conversation", () => {
  it("supersedes the fact it means, not a similar one about someone else", async () => {
    const scope = fresh();
    await tell(scope, ana, "I live in Boulder. My sister lives in Boulder too.", [{ what: "The user lives in Boulder." }, { what: "The user's sister lives in Boulder." }]);
    pick = exactly("The user lives in Boulder.");
    const [denver] = await tell(scope, ana, "Actually it's Denver, not Boulder.", [{ what: "The user lives in Denver.", corrects: "the user lives in Boulder" }]);

    // Both look related, so both are shown; only the one it means is picked.
    expect([...targetCalls[0]!.memories.values()].sort()).toEqual(["The user lives in Boulder.", "The user's sister lives in Boulder."]);
    expect(await facts(scope)).toEqual([
      { text: "The user lives in Boulder.", status: "superseded" },
      { text: "The user's sister lives in Boulder.", status: "active" },
      { text: "The user lives in Denver.", status: "active" },
    ]);
    expect(await links(scope)).toEqual([{ kind: "corrects", said_by: "u-ana", statement: "the user lives in Boulder", has_new: true }]);

    // Recall gives the current value first, with what it replaced: "where did I used to live" stays answerable.
    const r = await engine.recall(scope, ana, { query: "where does the user live" });
    const now = r.results.find((f) => f.id === denver)!;
    expect(now.earlier).toEqual([{ text: "The user lives in Boulder.", statement: "the user lives in Boulder", kind: "corrects", until: null }]);
    expect(memoryLine(now)).toContain('(a correction: earlier remembered as "The user lives in Boulder.")');
    expect(r.results.map((f) => f.text)).not.toContain("The user lives in Boulder.");
  });

  it('"forget I said that" retracts, with no fact in its place', async () => {
    const scope = fresh();
    await tell(scope, ana, "The gate code is 1234.", [{ what: "The gate code is 1234." }]);
    pick = exactly("The gate code is 1234.");
    await tell(scope, ana, "Forget what I said about the gate code.", [{ what: "The user asked to forget what they said about the gate code.", retracts: "the gate code is 1234" }]);
    expect(await facts(scope)).toEqual([
      { text: "The gate code is 1234.", status: "retracted" },
      { text: "The user asked to forget what they said about the gate code.", status: "active" },
    ]);
    expect(await links(scope)).toEqual([{ kind: "retracts", said_by: "u-ana", statement: "the gate code is 1234", has_new: false }]);
  });

  it("a statement that takes nothing back never asks, and supersedes nothing", async () => {
    const scope = fresh();
    await tell(scope, ana, "My best 5k is 27:12.", [{ what: "The user's best 5k time is 27:12." }]);
    // A new value is a new fact with its own date: the old one was true when it was said.
    await tell(scope, ana, "New personal best: 25:50!", [{ what: "The user's new best 5k time is 25:50." }]);
    expect(targetCalls).toEqual([]);
    expect((await facts(scope)).map((f) => f.status)).toEqual(["active", "active"]);
  });

  it("when the model picks none, or an id it was never shown, nothing changes", async () => {
    const scope = fresh();
    await tell(scope, ana, "The meeting is on Tuesday.", [{ what: "The meeting is on Tuesday." }]);
    pick = () => [];
    await tell(scope, ana, "Sorry, Thursday.", [{ what: "The meeting is on Thursday.", corrects: "the meeting is on Tuesday" }]);
    pick = () => ["m9"];
    await tell(scope, ana, "No wait, Friday.", [{ what: "The meeting is on Friday.", corrects: "the meeting is on Thursday" }]);
    pick = () => "I think it is the first one";
    await tell(scope, ana, "Or Monday.", [{ what: "The meeting is on Monday.", corrects: "the meeting is on Friday" }]);
    expect(targetCalls).toHaveLength(3);
    expect((await facts(scope)).map((f) => f.status)).toEqual(["active", "active", "active", "active"]);
    expect(await links(scope)).toEqual([]);
  });

  it("never touches a fact the speaker cannot see: another person's private memory is not even shown", async () => {
    const scope = fresh();
    await tell(scope, ana, "My locker code is 4321.", [{ what: "Ana's locker code is 4321." }], { private: true });
    pick = (_c, memories) => [...memories.keys()]; // a model that would pick anything it is shown
    await tell(scope, ben, "Ana's locker code is 9999, not 4321.", [{ what: "Ana's locker code is 9999.", corrects: "Ana's locker code is 4321" }]);
    expect([...(targetCalls[0]?.memories.values() ?? [])]).not.toContain("Ana's locker code is 4321.");
    expect((await facts(scope)).map((f) => f.status)).toEqual(["active", "active"]);
  });

  it("only the person takes things back: the assistant's own words supersede nothing", async () => {
    const scope = fresh();
    await tell(scope, ana, "The pool opens in May.", [{ what: "The pool opens in May." }]);
    pick = exactly("The pool opens in May.");
    await tell(scope, ana, "(assistant) Correction: the pool opens in June.", [{ what: "The assistant said the pool opens in June.", fact_type: "assistant", corrects: "the pool opens in May" }]);
    expect(targetCalls).toEqual([]);
    expect((await facts(scope)).map((f) => f.status)).toEqual(["active", "active"]);
  });

  it("a request never corrects itself, and corrections can be turned off", async () => {
    const scope = fresh();
    pick = (_c, memories) => [...memories.keys()];
    // The fact being corrected arrives in the same request: it is not a candidate.
    await tell(scope, ana, "I live in Boulder. Actually, Denver.", [{ what: "The user lives in Boulder." }, { what: "The user lives in Denver.", corrects: "the user lives in Boulder" }]);
    expect((await facts(scope)).map((f) => f.status)).toEqual(["active", "active"]);
    targetCalls = [];
    await tell(scope, ana, "No, it was Golden.", [{ what: "The user lives in Golden.", corrects: "the user lives in Denver" }], { corrections: "off" });
    expect(targetCalls).toEqual([]);
    expect((await facts(scope)).map((f) => f.status)).toEqual(["active", "active", "active"]);
  });
});

describe("parseTarget", () => {
  it("reads the ids shown, and trusts nothing when one was never shown", () => {
    expect(parseTarget('{"refers_to": ["m2"]}', 3)).toEqual([1]);
    expect(parseTarget('```json\n{"refers_to": ["m1", "m3", "m1"]}\n```', 3)).toEqual([0, 2]);
    expect(parseTarget('{"refers_to": []}', 3)).toEqual([]);
    expect(parseTarget('{"refers_to": ["m4"]}', 3)).toEqual([]);
    expect(parseTarget('{"refers_to": ["m1", "f7"]}', 3)).toEqual([]);
    expect(parseTarget("m1", 3)).toEqual([]);
  });
});
