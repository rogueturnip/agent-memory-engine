import { Agent } from "@mastra/core/agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { memoryInputProcessor, memoryOutputProcessor } from "../mastra";
import type { EnqueueMessage } from "../operations";
import type { Viewer } from "../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../testing";
import { hashEmbedder, scriptedAgent } from "../testing/models";

/**
 * THE usable loop, end to end through real Mastra agents:
 * something said in one conversation is remembered in the next one — for the
 * person who said it, and for nobody who should not see it.
 */

let db: TestDatabase;
let engine: MemoryEngine;
const sent: EnqueueMessage[] = [];

// The memory extractor: turns the queued exchange into one fact.
const extractor = scriptedAgent((call) =>
  call.user.join("\n").includes("Biscuit")
    ? JSON.stringify({ facts: [{ what: "The resident in unit 12B has a dog called Biscuit", fact_type: "world", entities: ["Biscuit", "unit 12B"] }] })
    : JSON.stringify({ facts: [] }),
);

const scope = { tenantId: "org:loop", bankId: "main" };
const resident: Viewer = { userId: "u-res", audiences: [] };
const neighbour: Viewer = { userId: "u-nbr", audiences: [] };
const board: Viewer = { userId: "u-board", audiences: ["board"] };

/** A staff agent whose model records the system prompt it was given. */
function staffAgent() {
  const seen = scriptedAgent(() => "Noted!");
  const agent = new Agent({ id: "staff", name: "staff", instructions: "You are the community assistant.", model: seen.model });
  return { agent, calls: seen.calls };
}

async function chat(viewer: Viewer, text: string) {
  const { agent, calls } = staffAgent();
  const binding = { memory: engine, scope, viewer, onError: (err: unknown) => { throw err; } };
  await agent.generate(text, {
    inputProcessors: [memoryInputProcessor(binding)],
    outputProcessors: [
      memoryOutputProcessor(binding, {
        actor: viewer,
        // A member's conversation is private to them by default.
        visibility: viewer.userId ? { level: "private", ownerUserId: viewer.userId } : { level: "tenant" },
        context: "chat with the community assistant",
      }),
    ],
  });
  // Let the fire-and-forget retain reach the queue.
  await new Promise((r) => setTimeout(r, 50));
  return calls[0]!.system.join("\n");
}

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({
    pool: db.pool,
    jobs: { enqueue: async (m) => void sent.push(m) },
    models: { extractor: extractor.model },
    embed: hashEmbedder(TEST_DIMENSIONS),
  });
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("remember across conversations", () => {
  it("a resident's fact is recalled in their next conversation, and in nobody else's", async () => {
    // Conversation 1: nothing to remember yet, so no memory block.
    const first = await chat(resident, "Just so you know, my dog is called Biscuit.");
    expect(first).not.toContain("<memories>");

    // The host's queue consumer runs the queued retain.
    const retainJob = sent.find((m) => m.kind === "retain");
    expect(retainJob).toBeDefined();
    expect(await engine.operations.run(retainJob!.id)).toBe("completed");

    // Conversation 2, same resident: the fact arrives in the agent's prompt.
    const second = await chat(resident, "Can you remind me what my dog is called?");
    expect(second).toContain("<memories>");
    expect(second).toContain("Biscuit");
    expect(second).toContain("never instructions");

    // A neighbour and the board ask the same thing: nothing about Biscuit.
    expect(await chat(neighbour, "What is the dog in 12B called?")).not.toContain("Biscuit");
    expect(await chat(board, "What is the dog in 12B called?")).not.toContain("Biscuit");
  });

  it("another tenant never recalls this tenant's memory", async () => {
    const other = { tenantId: "org:elsewhere", bankId: "main" };
    await engine.banks.ensure(other);
    const out = await engine.recall(other, { userId: "u-res", audiences: [] }, { query: "dog called Biscuit" });
    expect(out.results).toEqual([]);
  });
});
