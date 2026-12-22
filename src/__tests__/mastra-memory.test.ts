import { Agent } from "@mastra/core/agent";
import { LibSQLStore } from "@mastra/libsql";
import { Memory } from "@mastra/memory";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { loadConversation, memoryInputProcessor, memoryOutputProcessor } from "../mastra";
import type { EnqueueMessage } from "../operations";
import type { Viewer } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";

/**
 * The engine next to Mastra's own memory, as a host runs them: an agent with a
 * Mastra `Memory` (threads and message history in libSQL) and the engine's
 * processors for long-term memory across threads.
 *
 * Mastra keeps each conversation; the engine keeps what is worth knowing from
 * all of them, and points each memory back at the thread it came from, so the
 * host can open the whole conversation while Mastra still has it.
 */

let db: TestDatabase;
let engine: MemoryEngine;
let mastraMemory: Memory;
const sent: EnqueueMessage[] = [];

const extractor = scriptedAgent((call) => {
  const said = call.user.join("\n");
  if (said.includes("Honda")) return JSON.stringify({ facts: [{ what: "The user drives a blue Honda Civic", fact_type: "world", entities: ["Honda Civic"] }] });
  if (said.includes("Lisbon")) return JSON.stringify({ facts: [{ what: "The user is moving to Lisbon in March", fact_type: "world", entities: ["Lisbon"] }] });
  return JSON.stringify({ facts: [] });
});

const scope = { tenantId: "app:mastra", bankId: "main" };
const ana: Viewer = { userId: "ana", audiences: [] };
const ben: Viewer = { userId: "ben", audiences: [] };

/** One turn: a fresh agent with Mastra memory and the engine's processors, as a host builds it per request. */
async function turn(viewer: Viewer, thread: string, text: string, memory: Memory = mastraMemory) {
  const model = scriptedAgent(() => "Got it.");
  const binding = { memory: engine, scope, viewer, onError: (err: unknown) => { throw err; } };
  const agent = new Agent({
    id: "assistant",
    name: "assistant",
    instructions: "You are a helpful assistant.",
    model: model.model,
    memory,
    inputProcessors: [memoryInputProcessor(binding)],
    outputProcessors: [memoryOutputProcessor(binding, { actor: viewer, visibility: { level: "private", ownerUserId: viewer.userId! } })],
  });
  const before = sent.length;
  await agent.generate(text, { memory: { thread, resource: viewer.userId! } });
  // Let the fire-and-forget retain reach the queue, then run it as the host's worker would.
  await new Promise((r) => setTimeout(r, 50));
  for (const m of sent.slice(before)) if (m.kind === "retain") expect(await engine.operations.run(m.id)).toBe("completed");
  const seen = model.calls.at(-1)!;
  return { system: seen.system.join("\n"), user: seen.user.join("\n") };
}

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async (m) => void sent.push(m) },
    models: { extractor: extractor.model },
    embed: hashEmbedder(TEST_DIMENSIONS),
  });
  await engine.banks.ensure(scope);
  mastraMemory = new Memory({ storage: new LibSQLStore({ id: "mastra-test", url: ":memory:" }), options: { lastMessages: 10 } });
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("with Mastra memory", () => {
  it("both run: Mastra keeps the thread's history, the engine carries the fact into a new thread", async () => {
    await turn(ana, "ana-cars", "Remember that I drive a blue Honda Civic.");
    // Same thread: Mastra replays the history.
    const sameThread = await turn(ana, "ana-cars", "Thanks!");
    expect(sameThread.user).toContain("blue Honda Civic");

    // A new thread: Mastra's history is empty there, the engine still remembers.
    const newThread = await turn(ana, "ana-weekend", "Which car do I drive?");
    expect(newThread.user).not.toContain("Remember that I drive");
    expect(newThread.system).toContain("<memories>");
    expect(newThread.system).toContain("Honda Civic");
    // The model is told what it remembers, never which thread it came from.
    expect(newThread.system).not.toContain("ana-cars");
  });

  it("a memory points at its Mastra thread; the host opens the whole conversation until the thread is deleted", async () => {
    await turn(ana, "ana-move", "Big news: I'm moving to Lisbon in March.");
    await turn(ana, "ana-move", "Any tips for packing?");

    const out = await engine.recall(scope, ana, { query: "Where is Ana moving?" });
    const fact = out.results.find((f) => f.text.includes("Lisbon"))!;
    expect(fact.origins).toEqual([{ kind: "conversation", threadId: "ana-move", resourceId: "ana" }]);

    const conversation = await loadConversation(mastraMemory, fact.origins);
    expect(conversation?.threadId).toBe("ana-move");
    const said = JSON.stringify(conversation?.messages);
    expect(said).toContain("moving to Lisbon");
    expect(said).toContain("Any tips for packing?");

    await mastraMemory.deleteThread("ana-move");
    expect(await loadConversation(mastraMemory, fact.origins)).toBeNull();
    // The memory itself outlives the conversation; it just has nothing to open.
    expect((await engine.recall(scope, ana, { query: "Where is Ana moving?" })).results.some((f) => f.text.includes("Lisbon"))).toBe(true);
  });

  it("another person sees neither Mastra's thread nor the engine's memory", async () => {
    const bens = await turn(ben, "ben-1", "Which car does Ana drive?");
    expect(bens.system).not.toContain("Honda");
    expect(bens.user).not.toContain("Honda");
    // A thread id from someone else's memory opens nothing for another resource.
    expect(await loadConversation(mastraMemory, [{ kind: "conversation", threadId: "ana-cars", resourceId: "ben" }])).toBeNull();
  });

  it("works beside Mastra's working memory too: both reach the model, each in its own block", async () => {
    const withWorking = new Memory({
      storage: new LibSQLStore({ id: "mastra-working", url: ":memory:" }),
      options: { lastMessages: 10, workingMemory: { enabled: true, template: "# About the user\n- Name:\n- Car:" } },
    });
    const seen = await turn(ana, "ana-working", "What car do I have?", withWorking);
    expect(seen.system).toContain("# About the user");
    expect(seen.system).toContain("<memories>");
    expect(seen.system).toContain("Honda Civic");
  });
});
