import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../../engine";
import { SYSTEM, type MemoryScope } from "../../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../testing";
import { hashEmbedder, scriptedAgent } from "../../testing/models";

let db: TestDatabase;
let engine: MemoryEngine;
const model = scriptedAgent(() => JSON.stringify({ facts: [] }));
let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:t${++n}`, bankId: "main" });

const COMMUNITY = {
  version: "1",
  bank: { observationsMission: "Track amenities, vendors and decisions." },
  mental_models: [{ id: "amenities", name: "Amenities", source_query: "What amenities are there and what are their rules?", trigger: { refresh_after_consolidation: true } }],
  directives: [{ name: "no-names", content: "Never name individual residents." }],
};

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({ pool: db.pool, jobs: { enqueue: async () => undefined }, models: { extractor: model.model }, embed: hashEmbedder(TEST_DIMENSIONS) });
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("bank templates (§10)", () => {
  it("apply seeds config, models and directives, queues refreshes — and is idempotent", async () => {
    const scope = fresh();
    const first = await engine.templates.apply(scope, COMMUNITY);
    expect(first).toMatchObject({ configApplied: true, createdModels: ["amenities"], createdDirectives: ["no-names"], refresh: ["amenities"] });
    expect(first.operations).toHaveLength(1);
    expect((await engine.config(scope)).observationsMission).toBe("Track amenities, vendors and decisions.");
    const again = await engine.templates.apply(scope, COMMUNITY);
    expect(again).toMatchObject({ createdModels: [], updatedModels: [], createdDirectives: [], updatedDirectives: [], refresh: [] });
  });

  it("a changed model is updated and refreshed; a changed directive is updated; a dry run writes nothing", async () => {
    const scope = fresh();
    await engine.templates.apply(scope, COMMUNITY);
    const changed = { ...COMMUNITY, mental_models: [{ ...COMMUNITY.mental_models[0]!, source_query: "Which amenities exist?" }], directives: [{ name: "no-names", content: "Never name residents or units." }] };
    const dry = await engine.templates.apply(scope, changed, { dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, updatedModels: ["amenities"], updatedDirectives: ["no-names"], operations: [] });
    expect((await engine.mentalModels.get(scope, SYSTEM, "amenities"))!.sourceQuery).toBe("What amenities are there and what are their rules?");
    await engine.templates.apply(scope, changed);
    expect((await engine.mentalModels.get(scope, SYSTEM, "amenities"))!.sourceQuery).toBe("Which amenities exist?");
    expect((await engine.directives.list(scope, SYSTEM))[0]!.content).toBe("Never name residents or units.");
  });

  it("validation reports every problem at once", () => {
    const v = engine.templates.validate({
      version: "2",
      bank: { nope: true },
      mental_models: [{ id: "Bad Id", name: "", source_query: "" }, { id: "x", name: "X", source_query: "q", trigger: { refresh_cron: "never" } }],
      directives: [{ name: "a", content: "" }, { name: "a", content: "c" }],
    });
    expect("errors" in v && v.errors.length).toBeGreaterThanOrEqual(7);
  });

  it("export round-trips into a fresh bank", async () => {
    const a = fresh();
    await engine.templates.apply(a, COMMUNITY);
    const manifest = await engine.templates.export(a);
    const b = fresh();
    await engine.templates.apply(b, manifest);
    expect(await engine.templates.export(b)).toEqual(manifest);
  });
});
