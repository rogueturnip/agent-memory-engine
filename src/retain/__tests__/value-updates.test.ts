import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../../engine";
import { memoryLine } from "../../recall/render";
import type { MemoryScope, Viewer } from "../../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../testing";
import { hashEmbedder, scriptedAgent } from "../../testing/models";

/**
 * A value that changed over time (issue #8): "I moved to Denver" replaces "I live in Boston",
 * which was true until then. Current reads show Denver, carrying Boston and when it ended; the
 * end is read from Denver's own date, never written onto Boston. The two held-out LongMemEval
 * misses this answers: "my previous personal best" and "where do I currently keep my sneakers".
 */

let db: TestDatabase;
let engine: MemoryEngine;
let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:upd${++n}`, bankId: "main" });
const ana: Viewer = { userId: "u-ana", audiences: [] };

type Fact = { what: string; updates?: string; tally?: unknown };
let said = new Map<string, Fact[]>();
let pick: (memories: Map<string, string>) => string[] = () => [];
let shown: { heading: string; memories: Map<string, string> }[] = [];

const model = scriptedAgent((call) => {
  const user = call.user.join("\n");
  if (user.includes("## Memories")) {
    const heading = /^## (What [^\n]*)/m.exec(user)![1]!;
    const memories = new Map([...user.matchAll(/^(m\d+): (.*)$/gm)].map((m) => [m[1]!, m[2]!]));
    shown.push({ heading, memories });
    return JSON.stringify({ refers_to: pick(memories) });
  }
  const content = /Content:\n([\s\S]*)$/.exec(user)![1]!.trim();
  return JSON.stringify({ facts: (said.get(content) ?? []).map((f) => ({ fact_type: "world", entities: ["user"], ...f })) });
});

const exactly = (text: string) => (memories: Map<string, string>) => [...memories].filter(([, t]) => t === text).map(([id]) => id);
const day = (d: string) => new Date(`${d}T12:00:00Z`);

async function tell(scope: MemoryScope, on: string, content: string, facts: Fact[]) {
  said.set(content, facts);
  return (await engine.retain(scope, ana, { items: [{ content, eventDate: day(on) }] })).items[0]!.factIds;
}
const kinds = (scope: MemoryScope) =>
  db.superuser<{ kind: string; old: string; new: string }>(
    `SELECT s.kind, o.text AS old, n.text AS new FROM memory.memory_supersessions s
       JOIN memory.memory_units o ON o.tenant_id = s.tenant_id AND o.bank_id = s.bank_id AND o.id = s.old_id
       JOIN memory.memory_units n ON n.tenant_id = s.tenant_id AND n.bank_id = s.bank_id AND n.id = s.new_id
      WHERE s.tenant_id = $1 ORDER BY s.created_at`,
    [scope.tenantId],
  );
const where = async (scope: MemoryScope, extra: Record<string, unknown> = {}) =>
  (await engine.recall(scope, ana, { query: "where does the user live Boston Denver Austin", types: ["world"], ...extra })).results;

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
  shown = [];
});

describe("a value that changed over time", () => {
  it("replaces the earlier value, which recall shows with when it ended", async () => {
    const scope = fresh();
    await tell(scope, "2023-01-10", "I live in Boston.", [{ what: "The user lives in Boston." }]);
    pick = exactly("The user lives in Boston.");
    await tell(scope, "2023-06-01", "I moved to Denver.", [{ what: "The user moved to Denver.", updates: "the user lives in Boston" }]);

    expect(shown.map((s) => s.heading)).toEqual(["What changed: the earlier value, true until now"]);
    expect(await kinds(scope)).toEqual([{ kind: "updates", old: "The user lives in Boston.", new: "The user moved to Denver." }]);
    const [now, ...rest] = await where(scope);
    expect(rest).toEqual([]);
    expect(now!.text).toBe("The user moved to Denver.");
    expect(now!.earlier).toEqual([{ text: "The user lives in Boston.", statement: "the user lives in Boston", kind: "updates", until: day("2023-06-01").toISOString() }]);
    expect(memoryLine(now!)).toContain('(before this: "The user lives in Boston." until Thu, Jun 1, 2023)');
  });

  it("carries every earlier value, oldest first: where they lived before Denver, and before that", async () => {
    const scope = fresh();
    await tell(scope, "2023-01-10", "I live in Boston.", [{ what: "The user lives in Boston." }]);
    pick = exactly("The user lives in Boston.");
    await tell(scope, "2023-06-01", "I moved to Denver.", [{ what: "The user lives in Denver.", updates: "the user lives in Boston" }]);
    pick = exactly("The user lives in Denver.");
    await tell(scope, "2023-11-15", "We moved again, to Austin.", [{ what: "The user lives in Austin.", updates: "the user lives in Denver" }]);

    const [now] = await where(scope);
    expect(now!.text).toBe("The user lives in Austin.");
    expect(now!.earlier!.map((e) => [e.text, e.until?.slice(0, 10)])).toEqual([
      ["The user lives in Boston.", "2023-06-01"],
      ["The user lives in Denver.", "2023-11-15"],
    ]);
    // As known in August, Denver was current, and Boston before it.
    const [then] = await where(scope, { knownAt: day("2023-08-01") });
    expect(then!.text).toBe("The user lives in Denver.");
  });

  it("never retires a thing that happened: a new purchase updates no earlier one", async () => {
    const scope = fresh();
    await tell(scope, "2023-02-01", "I bought a road bike.", [{ what: "The user bought a road bike.", tally: { kind: "purchase", item: "road bike" } }]);
    await tell(scope, "2023-03-01", "I have two bikes.", [{ what: "The user has two bikes." }]);
    // A model that would pick anything it is shown.
    pick = (memories) => [...memories.keys()];
    await tell(scope, "2023-05-01", "I bought a gravel bike, so now I have three.", [
      { what: "The user has three bikes.", updates: "the user has two bikes; the user bought a road bike" },
    ]);
    // The purchase was never a candidate; the state was, and is replaced.
    expect([...shown[0]!.memories.values()]).not.toContain("The user bought a road bike.");
    expect(await kinds(scope)).toEqual([{ kind: "updates", old: "The user has two bikes.", new: "The user has three bikes." }]);
    const left = await db.superuser<{ text: string }>(`SELECT text FROM memory.memory_units WHERE tenant_id = $1 AND status = 'active' AND fact_type = 'world' ORDER BY id`, [scope.tenantId]);
    expect(left.map((r) => r.text)).toEqual(["The user bought a road bike.", "The user has three bikes."]);
  });

  it("supersedes nothing when no stored value is plainly the earlier one", async () => {
    const scope = fresh();
    await tell(scope, "2023-01-10", "My sister lives in Boston.", [{ what: "The user's sister lives in Boston." }]);
    pick = () => [];
    await tell(scope, "2023-06-01", "I moved to Denver.", [{ what: "The user moved to Denver.", updates: "the user lives in Boston" }]);
    expect(await kinds(scope)).toEqual([]);
    expect((await where(scope)).map((r) => r.text).sort()).toEqual(["The user moved to Denver.", "The user's sister lives in Boston."]);
  });
});
