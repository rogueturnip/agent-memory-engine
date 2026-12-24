import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../../engine";
import type { EnqueueMessage } from "../../operations";
import { SYSTEM, type MemoryScope, type Viewer, type Visibility } from "../../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../testing";
import { hashEmbedder, scriptedAgent, type ScriptedCall, type ScriptedReply } from "../../testing/models";

/**
 * Mental-model refresh against a real Postgres (spec/mental-models.md §2–4),
 * with a scripted reflect model and a scripted page editor. The models'
 * choices are scripted; what is under test is what the ENGINE reads, writes,
 * preserves and refuses around them.
 */

let db: TestDatabase;
let engine: MemoryEngine;
const sent: EnqueueMessage[] = [];
let editorReply: (call: ScriptedCall) => string = () => JSON.stringify({ operations: [] });
let consolidatorReply: (call: ScriptedCall) => string = () => JSON.stringify({ creates: [], updates: [], deletes: [] });
const editor = scriptedAgent((call) => editorReply(call));
const consolidator = scriptedAgent((call) => consolidatorReply(call));
const noop = scriptedAgent(() => JSON.stringify({ facts: [] }));

/** Texts of every fact/observation a run's tools returned, read from the closing prompt's memory lines ("- [date] [f1] text"). */
const evidenceTexts = (call: ScriptedCall) => [...call.user.join("\n").matchAll(/\[[fo]\d+\] ([^\n]+)/g)].map((m) => m[1]!);

/** A reflect model that searches as told and writes a one-section page listing what it found. */
const reflector = scriptedAgent((call): ScriptedReply => {
  // The closing: the page as markdown, one heading, one block per fact found.
  if (call.tools.length === 0 && call.user.join("\n").includes("## Now write the final answer")) {
    const facts = [...new Set(evidenceTexts(call))];
    return `## Facts\n\n${(facts.length ? facts : ["Nothing yet."]).join("\n\n")}\nANSWER FOUND: yes`;
  }
  if (call.toolChoice === "required") return { toolCalls: [{ name: "answer_ready", args: { answer_found: true } }] };
  if (call.tools.length === 0) return "{}";
  const q = /## Question\n(.*)/.exec(call.user.join("\n"))?.[1] ?? "pool";
  return { toolCalls: [{ name: call.toolChoice, args: { query: q } }] };
});

let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:m${++n}`, bankId: "main" });
const board: Viewer = { userId: "u-board", audiences: ["board"] };
const TENANT: Visibility = { level: "tenant" };

async function setup(scope: MemoryScope, config: Record<string, unknown> = {}) {
  await engine.banks.ensure(scope);
  await engine.banks.update(scope, { config: { enableAutoConsolidation: false, ...config } });
}

async function remember(scope: MemoryScope, texts: string[], visibility: Visibility = TENANT, tags?: string[]) {
  // As the system: the engine rightly refuses a board member filing a resident's PRIVATE fact.
  const out = await engine.retain(scope, SYSTEM, { mode: "chunks", items: texts.map((content) => ({ content, visibility, tags, eventDate: new Date(Date.UTC(2026, 0, 3)) })) });
  return out.items.flatMap((i) => i.factIds);
}

async function drain(max = 30) {
  const results: string[] = [];
  for (let i = 0; i < max && sent.length > 0; i++) results.push(await engine.operations.run(sent.shift()!.id));
  return results;
}

const row = async (scope: MemoryScope, id: string) =>
  (
    await db.superuser<{ content: string; last_memory_seen_at: Date | null; last_refresh_failed_at: Date | null; last_refreshed_source_query: string | null; reflect_response: Record<string, unknown> | null }>(
      `SELECT content, last_memory_seen_at, last_refresh_failed_at, last_refreshed_source_query, reflect_response FROM memory.memory_mental_models WHERE tenant_id = $1 AND id = $2`,
      [scope.tenantId, id],
    )
  )[0]!;

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async (m) => void sent.push(m) },
    models: { extractor: noop.model, consolidator: consolidator.model, reflector: reflector.model, pageEditor: editor.model },
    embed: hashEmbedder(TEST_DIMENSIONS),
  });
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  sent.length = 0;
  editor.calls.length = 0;
  reflector.calls.length = 0;
  editorReply = () => JSON.stringify({ operations: [] });
});

describe("full refresh", () => {
  it("create queues the first refresh; it writes the page from memory and stamps the watermark", async () => {
    const scope = fresh();
    await setup(scope);
    await remember(scope, ["The pool opens at 7am.", "The pool closes at 9pm."]);
    const m = await engine.mentalModels.create(scope, board, { id: "pool", name: "Pool", sourceQuery: "What are the pool hours?" });
    expect(m.content).toBe("");
    expect(sent.map((s) => s.kind)).toEqual(["mental_model_refresh"]);
    await drain();
    const r = await row(scope, "pool");
    expect(r.content).toContain("## Facts");
    expect(r.content).toContain("The pool opens at 7am.");
    // The watermark is the newest memory the snapshot saw — never "now", or a fact committing mid-refresh would be skipped forever.
    const [newest] = await db.superuser<{ n: Date }>(`SELECT max(updated_at) AS n FROM memory.memory_units WHERE tenant_id = $1`, [scope.tenantId]);
    expect(r.last_memory_seen_at).toEqual(newest!.n);
    expect(r.last_refreshed_source_query).toBe("What are the pool hours?");
    expect(r.reflect_response!["outcome"]).toBe("content_written");
    expect((await engine.mentalModels.get(scope, board, "pool"))!.isStale).toBe(false);
  });

  it("goes stale when an in-scope memory arrives, and when a cited fact is deleted", async () => {
    const scope = fresh();
    await setup(scope);
    const [cited] = await remember(scope, ["The gym opens at 5am."]);
    await engine.mentalModels.create(scope, board, { id: "gym", name: "Gym", sourceQuery: "Gym hours?" });
    await drain();
    expect((await engine.mentalModels.get(scope, board, "gym"))!.isStale).toBe(false);
    await remember(scope, ["The gym closes at 11pm."]);
    expect((await engine.mentalModels.get(scope, board, "gym"))!.isStale).toBe(true);

    await engine.mentalModels.refresh(scope, board, "gym");
    await drain();
    expect((await engine.mentalModels.get(scope, board, "gym"))!.isStale).toBe(false);
    await db.superuser(`DELETE FROM memory.memory_units WHERE id = $1`, [cited]);
    expect((await engine.mentalModels.get(scope, board, "gym"))!.isStale).toBe(true);
  });

  it("a delta refresh with nothing new edits nothing when the database keeps microseconds (a real server does)", async () => {
    // Regression: the watermark went through a JS Date (milliseconds), so on a real
    // Postgres the newest fact always read as newer than it. Every delta refresh then
    // re-sent it to the editor as "new", and a page sharing its bank with newer
    // out-of-scope facts never stopped being stale.
    const scope = fresh();
    await setup(scope);
    await remember(scope, ["The gym opens at 6am."]);
    await drain();
    // The newest fact, written a moment ago at a microsecond a JS Date cannot hold.
    await db.superuser(
      `UPDATE memory.memory_units SET updated_at = date_trunc('milliseconds', clock_timestamp()) - interval '1 second' + interval '456 microseconds' WHERE tenant_id = $1`,
      [scope.tenantId],
    );
    await engine.mentalModels.create(scope, board, { id: "gym", name: "Gym", sourceQuery: "When is the gym open?", trigger: { mode: "delta" } });
    await drain();
    editor.calls.length = 0;
    await engine.mentalModels.refresh(scope, board, "gym");
    await drain();
    expect(editor.calls).toHaveLength(0);
  });

  it("a page tagged with a label no memory carries skips reflect entirely (no sources) and preserves itself", async () => {
    const scope = fresh();
    await setup(scope);
    await remember(scope, ["Unrelated fact."]);
    await engine.mentalModels.create(scope, board, { id: "empty", name: "Empty", sourceQuery: "Anything?", tags: ["nobody-has-this"] });
    await drain();
    expect(reflector.calls).toHaveLength(0);
    expect((await row(scope, "empty")).reflect_response!["reflect_skipped"]).toBe("no_sources_in_scope");
  });

  it("is written as a reader of its own visibility: a tenant page never sees board or private facts", async () => {
    const scope = fresh();
    await setup(scope);
    await remember(scope, ["Shared: the lobby code is 1100."]);
    await remember(scope, ["Board only: unit 9 will be fined."], { level: "audience", audience: "board" });
    await remember(scope, ["Private: Ana's door code is 4417."], { level: "private", ownerUserId: "u-ana" });
    await engine.mentalModels.create(scope, board, { id: "codes", name: "Codes", sourceQuery: "What codes are there?" });
    await drain();
    const content = (await row(scope, "codes")).content;
    expect(content).toContain("1100");
    expect(content).not.toContain("fined");
    expect(content).not.toContain("4417");
    for (const c of reflector.calls) expect(JSON.stringify(c)).not.toContain("4417");
  });
});

describe("delta refresh (§4.4)", () => {
  it("edits only what the operations name; untouched blocks stay byte for byte", async () => {
    const scope = fresh();
    await setup(scope);
    await remember(scope, ["Old fact."]);
    await engine.mentalModels.create(
      scope,
      board,
      { id: "page", name: "Page", sourceQuery: "When does the pool open?", content: "## Hours\n\nOpens at 7.  \nWeekends at 8.\n\n## Notes\n\nKeep me exactly.\n", trigger: { mode: "delta" } },
      { refresh: false },
    );
    // Stamp a watermark so the window opens after the old fact.
    await db.superuser(`UPDATE memory.memory_mental_models SET last_memory_seen_at = now() WHERE tenant_id = $1 AND id = 'page'`, [scope.tenantId]);
    await new Promise((r) => setTimeout(r, 5));
    await remember(scope, ["The pool now opens at 6am."]);
    editorReply = (call) => {
      const doc = JSON.parse(/## Current document\n(.*)/.exec(call.user.join("\n"))![1]!) as { sections: { id: string; blocks: { id: string }[] }[] };
      expect(call.user.join("\n")).toContain("The pool now opens at 6am.");
      expect(call.user.join("\n")).not.toContain("Old fact.");
      const hours = doc.sections.find((s) => s.id === "hours")!;
      return JSON.stringify({ operations: [{ op: "replace_block", section_id: "hours", block_id: hours.blocks[0]!.id, text: "Opens at 6 (since January 2026).  \nWeekends at 8." }] });
    };
    await engine.mentalModels.refresh(scope, board, "page");
    await drain();
    const content = (await row(scope, "page")).content;
    expect(content).toBe("## Hours\n\nOpens at 6 (since January 2026).  \nWeekends at 8.\n\n## Notes\n\nKeep me exactly.\n");
    const history = await engine.mentalModels.history(scope, board, "page");
    expect(history[0]!.entry["previous_content"]).toContain("Opens at 7.");
  });

  it("an edit that will not land fails the refresh: the page is preserved, the watermark stays, and automatic refreshes pause", async () => {
    const scope = fresh();
    await setup(scope);
    await engine.mentalModels.create(scope, board, { id: "p", name: "P", sourceQuery: "What is the new fact?", content: "## A\n\nOriginal.\n", trigger: { mode: "delta" } }, { refresh: false });
    await db.superuser(`UPDATE memory.memory_mental_models SET last_memory_seen_at = now() - interval '1 day' WHERE tenant_id = $1 AND id = 'p'`, [scope.tenantId]);
    const before = await row(scope, "p");
    await remember(scope, ["A new fact for P."]);
    editorReply = () => "this is not json";
    await engine.mentalModels.refresh(scope, board, "p");
    expect(await drain()).toEqual(["failed"]);
    expect(editor.calls).toHaveLength(2); // exactly one corrective retry
    const after = await row(scope, "p");
    expect(after.content).toBe("## A\n\nOriginal.\n");
    expect(after.last_memory_seen_at).toEqual(before.last_memory_seen_at);
    expect(after.last_refresh_failed_at).not.toBeNull();
    // Paused: the after-consolidation trigger skips it; an explicit refresh still queues.
    const { refreshAfterConsolidation } = await import("../index");
    expect(await refreshAfterConsolidation((engine as never as { queue: never }).queue, db.pool, scope, { tags: [], untagged: true })).toEqual([]);
    expect((await engine.mentalModels.refresh(scope, board, "p")).status).toBe("queued");
  });
});

describe("dry run", () => {
  it("runs the pipeline and persists nothing", async () => {
    const scope = fresh();
    await setup(scope);
    await remember(scope, ["The roof was replaced in 2024."]);
    await engine.mentalModels.create(scope, board, { id: "roof", name: "Roof", sourceQuery: "Roof history?" }, { refresh: false });
    const out = await engine.mentalModels.dryRun(scope, board, "roof");
    expect(out!.outcome).toBe("content_written");
    expect((await row(scope, "roof")).content).toBe("");
  });
});

describe("triggers (§4.3, §4.8)", () => {
  it("after a consolidation drains, an auto-refreshing page that is stale is queued — once", async () => {
    const scope = fresh();
    await setup(scope, { enableAutoConsolidation: true });
    consolidatorReply = (call) => {
      const ids = [...call.user.join("\n").matchAll(/\[([0-9a-f-]{36})\]/g)].map((m) => m[1]!);
      return JSON.stringify({ creates: ids.map((id) => ({ text: "The pool opens at 7am (observed).", source_fact_ids: [id] })), updates: [], deletes: [] });
    };
    await engine.mentalModels.create(scope, board, { id: "auto", name: "Pool", sourceQuery: "When does the pool open?", trigger: { refresh_after_consolidation: true } }, { refresh: false });
    await remember(scope, ["The pool opens at 7am."]);
    const kinds = () => sent.map((s) => s.kind);
    expect(kinds()).toEqual(["consolidation"]);
    await engine.operations.run(sent.shift()!.id);
    expect(kinds()).toEqual(["mental_model_refresh"]);
    await drain();
    expect((await row(scope, "auto")).content).toContain("The pool opens at 7am");
  });

  it("an automatic refresh inside the minimum interval parks; an explicit one releases it", async () => {
    const scope = fresh();
    await setup(scope, { mentalModelMinRefreshIntervalSeconds: 3600 });
    await remember(scope, ["The tennis court is resurfaced."]);
    await engine.mentalModels.create(scope, board, { id: "park", name: "Tennis", sourceQuery: "Is the tennis court resurfaced?", trigger: { refresh_cron: "* * * * *" } }, { refresh: false });
    // Refreshed two minutes ago: the per-minute cron has fired since, but the hour-long floor has not passed.
    await db.superuser(`UPDATE memory.memory_mental_models SET last_refreshed_at = now() - interval '2 minutes' WHERE tenant_id = $1 AND id = 'park'`, [scope.tenantId]);
    const { refreshesQueued } = await engine.maintenance.tick();
    expect(refreshesQueued).toBe(1);
    // Parked: the run defers itself, and its re-delivery is blocked until the floor passes.
    expect((await drain())[0]).toBe("deferred");
    expect((await row(scope, "park")).content).toBe("");
    expect((await engine.mentalModels.refresh(scope, board, "park")).status).toBe("deduplicated");
    await drain();
    expect((await row(scope, "park")).content).toContain("tennis court");
  });
});

describe("retraction (§4.6)", () => {
  it("a cited fact that is gone is unsaid by the retraction pass, before any new edit", async () => {
    const scope = fresh();
    await setup(scope);
    const [closed, hours] = await remember(scope, ["The clubhouse is closed on Mondays.", "The clubhouse hours are 8 to 8."]);
    await engine.mentalModels.create(scope, board, { id: "club", name: "Clubhouse", sourceQuery: "What are the clubhouse hours?", trigger: { mode: "delta" } });
    await drain(); // first refresh falls back to full (no baseline) and cites both facts
    expect((await row(scope, "club")).content).toContain("closed on Mondays");
    await db.superuser(`DELETE FROM memory.memory_units WHERE id = $1`, [closed]);
    // Nothing pending consolidation (otherwise the pass rightly defers — a re-ingest may be mid-way).
    await db.superuser(`UPDATE memory.memory_units SET consolidated_at = now() WHERE tenant_id = $1`, [scope.tenantId]);
    editorReply = (call) => {
      // The retraction skill's own words reached the editor (an activation carries the body, not the name).
      expect(call.system.join("\n")).toContain("Some facts this page relied on are no longer on record");
      expect(call.user.join("\n")).toContain("The clubhouse is closed on Mondays.");
      const doc = JSON.parse(/## Current document\n(.*)/.exec(call.user.join("\n"))![1]!) as { sections: { id: string; blocks: { id: string; text: string }[] }[] };
      const s = doc.sections[0]!;
      return JSON.stringify({ operations: [{ op: "remove_block", section_id: s.id, block_id: s.blocks.find((b) => b.text.includes("Mondays"))!.id }] });
    };
    await engine.mentalModels.refresh(scope, board, "club");
    await drain();
    const r = await row(scope, "club");
    expect(r.content).not.toContain("Mondays");
    expect(r.content).toContain("8 to 8");
    const cited = (r.reflect_response!["based_on"] as { id: string }[]).map((b) => b.id);
    expect(cited).toContain(hours);
    expect(cited).not.toContain(closed);
  });
});

describe("retraction waits for consolidation", () => {
  it("defers while facts are pending consolidation; runs when observations are off (nothing is ever pending)", async () => {
    for (const observations of [true, false]) {
      const scope = fresh();
      await setup(scope, { enableObservations: observations });
      const [gone] = await remember(scope, ["The sauna is open late on Fridays.", "The sauna opens at noon."]);
      await engine.mentalModels.create(scope, board, { id: "sauna", name: "Sauna", sourceQuery: "When is the sauna open?", trigger: { mode: "delta" } });
      await drain();
      await db.superuser(`DELETE FROM memory.memory_units WHERE id = $1`, [gone]);
      editor.calls.length = 0;
      await engine.mentalModels.refresh(scope, board, "sauna");
      await drain();
      expect(editor.calls.length > 0, `observations=${observations}`).toBe(!observations);
    }
  });
});

