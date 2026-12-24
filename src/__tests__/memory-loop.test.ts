import { Agent } from "@mastra/core/agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../engine";
import { RequestContext } from "@mastra/core/request-context";
import { loadConversation, memoryInputProcessor, memoryOutputProcessor, memoryReflectTool, type ConversationStore } from "../mastra";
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

async function chat(viewer: Viewer, text: string, thread?: { id: string; resourceId: string }) {
  const { agent, calls } = staffAgent();
  const binding = { memory: engine, scope, viewer, onError: (err: unknown) => { throw err; } };
  // What Mastra memory puts on the request context for a run on a thread.
  const requestContext = new RequestContext();
  if (thread) requestContext.set("MastraMemory", { thread: { id: thread.id }, resourceId: thread.resourceId });
  await agent.generate(text, {
    requestContext,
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

    // The host's queue consumer runs the queued retain. It is queued fire-and-forget, so wait for
    // it: a fixed pause was too short on a busy CI server.
    const retainJob = await vi.waitFor(() => sent.find((m) => m.kind === "retain") ?? Promise.reject(new Error("no retain queued yet")), { timeout: 5_000, interval: 10 });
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

  it("a memory from a chat points back to its thread, and the host can load the whole conversation while it exists", async () => {
    const before = sent.length;
    await chat(resident, "My car is a blue Honda Civic.", { id: "thread-car", resourceId: "u-res" });
    const job = sent.slice(before).find((m) => m.kind === "retain")!;
    expect(await engine.operations.run(job.id)).toBe("completed");
    const rows = await db.superuser<{ origin: unknown }>(`SELECT origin FROM memory.memory_documents WHERE tenant_id = $1 AND original_text LIKE '%Honda%'`, [scope.tenantId]);
    expect(rows[0]!.origin).toEqual({ kind: "conversation", threadId: "thread-car", resourceId: "u-res" });

    // The host's Mastra memory: the thread exists, then is deleted.
    const threads = new Map([["thread-car", { id: "thread-car", resourceId: "u-res", title: "Car", createdAt: new Date("2026-12-01") }]]);
    const store: ConversationStore = {
      getThreadById: async ({ threadId }) => threads.get(threadId) ?? null,
      recall: async ({ threadId }) => ({ messages: threadId === "thread-car" ? [{ role: "user", content: "My car is a blue Honda Civic." }] : [] }),
    };
    const origins = [{ kind: "conversation" as const, threadId: "thread-car", resourceId: "u-res" }];
    expect(await loadConversation(store, origins)).toMatchObject({ threadId: "thread-car", title: "Car", messages: [{ content: "My car is a blue Honda Civic." }] });
    // Another resource's thread under the same id is not this memory's conversation.
    expect(await loadConversation(store, [{ kind: "conversation", threadId: "thread-car", resourceId: "u-other" }])).toBeNull();
    // A document has no conversation to load.
    expect(await loadConversation(store, [{ kind: "document", name: "Lease.pdf" }])).toBeNull();
    threads.delete("thread-car");
    expect(await loadConversation(store, origins)).toBeNull();
  });

  it("the reflect tool passes the language on, and names sources without thread ids", async () => {
    const asked: unknown[] = [];
    const memory = {
      reflect: async (_s: unknown, _v: unknown, req: unknown) => {
        asked.push(req);
        const unit = { id: "x", text: "t", type: "world", occurredStart: null, occurredEnd: null, mentionedAt: null, documentId: null };
        return {
          text: "Tu perro se llama Biscuit.",
          document: null,
          basedOn: {
            world: [
              { ...unit, origins: [{ kind: "conversation" as const, threadId: "thread-secret" }] },
              { ...unit, origins: [{ kind: "document" as const, name: "Pet licence.pdf" }] },
            ],
            experience: [],
            opinion: [],
            observation: [],
            "mental-models": [],
            directives: [],
          },
        } as never;
      },
    };
    const tool = memoryReflectTool({ memory, scope, viewer: resident, language: "Spanish" });
    const run = (input: Record<string, unknown>) => (tool.execute as unknown as (i: unknown) => Promise<Record<string, unknown>>)(input);
    const out = await run({ question: "What is my dog called?" });
    expect(asked[0]).toMatchObject({ query: "What is my dog called?", language: "Spanish" });
    expect(out["from"]).toEqual(["a conversation", 'the document "Pet licence.pdf"']);
    expect(JSON.stringify(out)).not.toContain("thread-secret");
    await run({ question: "What is my dog called?", language: "French" });
    expect(asked[1]).toMatchObject({ language: "French" });
  });
});
