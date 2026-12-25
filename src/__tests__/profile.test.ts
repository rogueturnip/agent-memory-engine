import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { memoryInputProcessor, type MemoryAccess } from "../mastra";
import { keepLive, parseProfileReply, profileId, renderProfile, type ProfileSource } from "../profile";
import type { RecallResult } from "../recall/types";
import { profileBlock } from "../reflect/prompt";
import { SYSTEM, type MemoryScope, type Viewer, type Visibility } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent, type ScriptedCall } from "../testing/models";

/**
 * The always-on profile (issue #9): a mental model with a reserved id, written from the person's
 * own memories as a reader of exactly its visibility, every line citing them. The model's choices
 * are scripted here; what is under test is what the ENGINE shows it, keeps, drops and dates.
 */

let db: TestDatabase;
let engine: MemoryEngine;
let extracted: unknown[] = [];

/** Every memory the writer was shown, as `[alias] (date) text`. */
const shown = (call: ScriptedCall) => [...call.user.join("\n").matchAll(/^\[(m\d+)\] \(([^)]+)\) (.+)$/gm)].map((m) => ({ alias: m[1]!, date: m[2]!, text: m[3]! }));
/** By default the writer puts each memory it is shown on its own line, citing it: lasting unless it says "training". */
let writerReply: (call: ScriptedCall) => string = (call) => {
  const lines = shown(call).map((s) => ({ text: s.text, cites: [s.alias] }));
  return JSON.stringify({ lasting: lines.filter((l) => !/training/.test(l.text)), current: lines.filter((l) => /training/.test(l.text)) });
};
const writer = scriptedAgent((call) => (call.system.join("\n").includes("**profile** of one person") ? writerReply(call) : "{}"));

let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:profile${++n}`, bankId: "main" });
const ana: Viewer = { userId: "ana", audiences: [] };
const ben: Viewer = { userId: "ben", audiences: [] };
const TENANT: Visibility = { level: "tenant" };

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async () => undefined },
    models: { extractor: scriptedAgent(() => JSON.stringify({ facts: extracted })).model, reflector: writer.model },
    embed: hashEmbedder(TEST_DIMENSIONS),
  });
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  writer.calls.length = 0;
  writerReply = (call) => {
    const lines = shown(call).map((s) => ({ text: s.text, cites: [s.alias] }));
    return JSON.stringify({ lasting: lines.filter((l) => !/training/.test(l.text)), current: lines.filter((l) => /training/.test(l.text)) });
  };
});

/** A fact the person said, or (`assistant`) one only the assistant said. */
const fact = (what: string, fact_type: "world" | "assistant" = "world") => ({ what, fact_kind: "conversation", fact_type, entities: ["user"] });

async function said(scope: MemoryScope, facts: unknown[], opts: { visibility?: Visibility; on?: string } = {}): Promise<string[]> {
  extracted = facts;
  const out = await engine.retain(scope, SYSTEM, { items: [{ content: "a conversation", visibility: opts.visibility ?? TENANT, eventDate: new Date(opts.on ?? "2023-05-01T12:00:00Z") }] });
  return out.items.flatMap((i) => i.factIds);
}

async function stored(scope: MemoryScope, id = "profile") {
  return (
    await db.superuser<{ content: string; reflect_response: { profile?: { lasting: { text: string; cites: string[] }[]; current: { text: string; cites: string[] }[] } } | null }>(
      `SELECT content, reflect_response FROM memory.memory_mental_models WHERE tenant_id = $1 AND id = $2`,
      [scope.tenantId, id],
    )
  )[0]!;
}

const profileOf = async (scope: MemoryScope, viewer: Viewer) => (await engine.recall(scope, viewer, { query: "anything about the user", include: { profile: true } })).profile?.text ?? "";

describe("the code steps", () => {
  const src = (alias: string, id: string, said: string | null): ProfileSource => ({ alias, id, text: `memory ${alias}`, type: "world", said: said ? new Date(said) : null });
  const sources = [src("m1", "id-1", "2023-05-20T10:00:00Z"), src("m2", "id-2", "2023-04-02T10:00:00Z"), src("m3", "id-3", null)];

  it("keeps only lines that cite a memory it was shown, and dates each from its newest memory", () => {
    const p = parseProfileReply(
      JSON.stringify({
        lasting: [
          { text: "Vegetarian.", cites: ["m2", "m1"] },
          { text: "Speaks French.", cites: [] },
          { text: "Has a cat.", cites: ["m9"] },
          { text: "Plays guitar.", cites: ["[M3]"] },
        ],
        current: [{ text: "- Training for a marathon (last confirmed 2020-01-01) [m2]", cites: ["m2"] }],
      }),
      sources,
    );
    expect(p).toEqual({
      lasting: [
        { text: "Vegetarian.", cites: ["id-2", "id-1"], confirmed: "2023-05-20" },
        { text: "Plays guitar.", cites: ["id-3"], confirmed: null },
      ],
      current: [{ text: "Training for a marathon", cites: ["id-2"], confirmed: "2023-04-02" }],
    });
  });

  it("refuses a reply that is not the shape asked for", () => {
    expect(parseProfileReply("I think they like food.", sources)).toBeNull();
    expect(parseProfileReply(JSON.stringify({ facts: [] }), sources)).toBeNull();
  });

  it("renders the same bytes for the same profile, and drops a line none of whose memories is live", () => {
    const p = {
      lasting: [{ text: "Vegetarian.", cites: ["id-1"], confirmed: "2023-05-20" }],
      current: [{ text: "Training for a marathon.", cites: ["id-2", "id-9"], confirmed: "2023-04-02" }],
    };
    expect(renderProfile(p)).toBe("## Lasting\n\n- Vegetarian. (last confirmed 2023-05-20)\n\n## Current\n\n- Training for a marathon. (last confirmed 2023-04-02)\n");
    expect(renderProfile(keepLive(p, new Set(["id-1"])))).toBe("## Lasting\n\n- Vegetarian. (last confirmed 2023-05-20)\n");
    expect(renderProfile(keepLive(p, new Set()))).toBe("");
  });
});

describe("the profile", () => {
  it("has one reserved id per visibility, and ensuring it twice returns the same one", async () => {
    const scope = fresh();
    expect(profileId(TENANT)).toBe("profile");
    expect(profileId({ level: "private", ownerUserId: "ana" })).toMatch(/^profile-u-[0-9a-f]{20}$/);
    expect(profileId({ level: "audience", audience: "board" })).toMatch(/^profile-a-[0-9a-f]{20}$/);
    const first = await engine.ensureProfile(scope, ana, { refresh: false });
    const again = await engine.ensureProfile(scope, ana, { refresh: false });
    expect(again.id).toBe(first.id);
    expect(first.trigger.refresh_after_consolidation).toBe(true);
    await expect(engine.ensureProfile(scope, ana, { visibility: { level: "private", ownerUserId: "ben" }, refresh: false })).rejects.toThrow(/cannot see/);
  });

  it("cites a source on every line, and is written only from what the person said", async () => {
    const scope = fresh();
    await said(scope, [fact("The user is vegetarian."), fact("The assistant suggested a lentil curry.", "assistant")]);
    writerReply = (call) => {
      const [first] = shown(call);
      return JSON.stringify({ lasting: [{ text: "Vegetarian.", cites: [first!.alias] }, { text: "Loves sushi.", cites: [] }, { text: "Has a dog.", cites: ["m77"] }], current: [] });
    };
    await engine.ensureProfile(scope, ana, { refresh: false });
    const out = await engine.refreshProfile(scope, ana);
    expect(out?.outcome).toBe("content_written");
    // The writer saw the person's words only, never what the assistant alone said.
    expect(shown(writer.calls.at(-1)!).map((s) => s.text)).toEqual(["The user is vegetarian."]);
    const row = await stored(scope);
    expect(row.content).toBe("## Lasting\n\n- Vegetarian. (last confirmed 2023-05-01)\n");
    const ids = (await db.superuser<{ id: string }>(`SELECT id FROM memory.memory_units WHERE tenant_id = $1 AND fact_type = 'world'`, [scope.tenantId])).map((r) => r.id);
    for (const line of [...row.reflect_response!.profile!.lasting, ...row.reflect_response!.profile!.current]) {
      expect(line.cites.length).toBeGreaterThan(0);
      for (const id of line.cites) expect(ids).toContain(id);
    }
    expect(await profileOf(scope, ana)).toBe("## Lasting\n\n- Vegetarian. (last confirmed 2023-05-01)");
  });

  it("never carries a private memory into a profile another viewer reads", async () => {
    const scope = fresh();
    await said(scope, [fact("The user is vegetarian.")]);
    await said(scope, [fact("Ben is seeing a therapist.")], { visibility: { level: "private", ownerUserId: "ben" } });
    await engine.ensureProfile(scope, SYSTEM, { refresh: false });
    await engine.refreshProfile(scope, SYSTEM);
    expect((await stored(scope)).content).not.toContain("therapist");
    expect(shown(writer.calls.at(-1)!).map((s) => s.text)).toEqual(["The user is vegetarian."]);
    // Ben's own profile holds it; only Ben reads it.
    const bens: Visibility = { level: "private", ownerUserId: "ben" };
    await engine.ensureProfile(scope, ben, { visibility: bens, refresh: false });
    await engine.refreshProfile(scope, ben, { visibility: bens });
    expect(await profileOf(scope, ben)).toContain("therapist");
    expect(await profileOf(scope, ana)).not.toContain("therapist");
    expect(await profileOf(scope, ana)).toContain("vegetarian");
    // A profile row Ana cannot see is not found for her either.
    await expect(engine.refreshProfile(scope, ana, { visibility: bens })).rejects.toThrow(/not found|cannot see/);
  });

  it("drops a preference from current once it is superseded, before and after the next refresh", async () => {
    const scope = fresh();
    const [training] = await said(scope, [fact("The user is training for a marathon.")], { on: "2023-03-01T12:00:00Z" });
    await said(scope, [fact("The user plays guitar.")]);
    await engine.ensureProfile(scope, ana, { refresh: false });
    await engine.refreshProfile(scope, ana);
    expect(await profileOf(scope, ana)).toContain("## Current\n\n- The user is training for a marathon. (last confirmed 2023-03-01)");

    extracted = [fact("The user stopped running after a knee injury.")];
    await engine.curation.correct(scope, { actor: ana }, training!, "I stopped running after a knee injury.");
    // Read before any refresh: the line's only memory is no longer current, so the line is gone.
    const before = await profileOf(scope, ana);
    expect(before).not.toContain("marathon");
    expect(before).toContain("guitar");
    // The next refresh writes from current memories only.
    await engine.refreshProfile(scope, ana);
    const row = await stored(scope);
    expect(row.content).not.toContain("marathon");
    expect(row.content).toContain("knee injury");
  });

  it("is handed to reflect before the question when asked for", async () => {
    const scope = fresh();
    await said(scope, [fact("The user is vegetarian.")]);
    await engine.ensureProfile(scope, ana, { refresh: false });
    await engine.refreshProfile(scope, ana);
    writer.calls.length = 0;
    await engine.reflect(scope, ana, { query: "What should I cook tonight?", includeProfile: true }).catch(() => undefined);
    const first = writer.calls[0]!.user.join("\n");
    expect(first).toContain("<profile>\n## Lasting\n\n- The user is vegetarian. (last confirmed 2023-05-01)\n</profile>");
    expect(first.indexOf("<profile>")).toBeLessThan(first.indexOf("## Question"));
  });
});

describe("how the model is told to use it", () => {
  // A profile line ("5K personal best is 26:30") answered "what was my PREVIOUS best" without a search.
  it("is for fitting advice to the person, and never answers a question about a fact", () => {
    const block = profileBlock("## Lasting\n\n- 5K personal best is 26:30. (last confirmed 2023-07-30)");
    expect(block).toContain("Use it to fit suggestions and advice to the person.");
    expect(block).toContain("Never answer from it: every fact, number, date, count or earlier value in your answer comes from the memories");
    expect(block).toContain("search them even when the profile seems to hold the answer");
  });
});

describe("the Mastra processor", () => {
  it("keeps the prompt's opening byte-identical across turns while the recalled memories change", async () => {
    let turn = 0;
    const memory: MemoryAccess = {
      recall: async (): Promise<RecallResult> => ({
        results: [{ id: `f${++turn}`, text: `memory of turn ${turn}`, type: "world", inferred: false, occurredStart: null, occurredEnd: null, mentionedAt: null, tags: [], origins: [] } as never],
        profile: { text: "## Lasting\n\n- Vegetarian. (last confirmed 2023-05-01)", updatedAt: null },
      }),
      retainLater: async () => undefined,
    };
    const processor = memoryInputProcessor({ memory, scope: { tenantId: "t", bankId: "b" }, viewer: ana }, { profile: true });
    const ask = async (text: string) => {
      const out = (await processor.processInput!({ messages: [{ role: "user", content: { format: 2, parts: [{ type: "text", text }] } }], systemMessages: [] } as never)) as {
        systemMessages: { content: string }[];
      };
      return out.systemMessages.map((m) => m.content);
    };
    const one = await ask("What should I cook?");
    const two = await ask("And for dessert?");
    expect(one).toHaveLength(2);
    expect(one[0]).toBe(two[0]);
    expect(one[0]!.indexOf("### How to use these memories")).toBeLessThan(one[0]!.indexOf("<profile>"));
    expect(one[0]).toContain("- Vegetarian. (last confirmed 2023-05-01)");
    expect(one[1]).toContain("memory of turn 1");
    expect(two[1]).toContain("memory of turn 2");
    expect(one[1]).not.toContain("### How to use these memories");
  });
});
