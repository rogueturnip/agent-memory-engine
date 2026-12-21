/**
 * Runs from a clean install of the packed tarball: every public entry point
 * loads, the migrations apply, and a tenant's memory round-trips.
 *
 * - With no key: scripted models and a hashing embedder, offline (CI).
 * - With SMOKE_GATEWAY_KEY: real models through a provider object the script
 *   builds itself. The engine is handed the object, never the key.
 */
import { createMemoryEngine, SYSTEM, type MemoryEngineOptions } from "@rogueturnip/agent-memory-engine";
import { MIGRATIONS } from "@rogueturnip/agent-memory-engine/migrations";
import { memoryInputProcessor } from "@rogueturnip/agent-memory-engine/mastra";
import { createTestDatabase, TEST_DIMENSIONS } from "@rogueturnip/agent-memory-engine/testing";
import { hashEmbedder, scriptedAgent } from "@rogueturnip/agent-memory-engine/testing/models";
import { createGateway, embedMany } from "ai";

const key = process.env.SMOKE_GATEWAY_KEY;
const fail = (msg: string): never => {
  console.error(`consumer smoke FAILED: ${msg}`);
  process.exit(1);
};
if (!MIGRATIONS.length) fail("no migrations exported");
if (typeof memoryInputProcessor !== "function") fail("mastra entry point did not load");

const db = await createTestDatabase({ dimensions: key ? 1536 : TEST_DIMENSIONS });
const queued: string[] = [];
const jobs: MemoryEngineOptions["jobs"] = { enqueue: async (m) => void queued.push(m.id) };

let models: MemoryEngineOptions["models"];
let embed: MemoryEngineOptions["embed"];
if (key) {
  const gateway = createGateway({ apiKey: key });
  models = { extractor: gateway("anthropic/claude-haiku-5.5") };
  const embedding = gateway.embeddingModel("openai/text-embedding-3-small");
  embed = async (texts) => (await embedMany({ model: embedding, values: texts })).embeddings;
} else {
  const extractor = scriptedAgent(() => JSON.stringify({ facts: [{ what: "The user's dog is called Biscuit", fact_type: "world", entities: ["Biscuit"] }] }));
  models = { extractor: extractor.model };
  embed = hashEmbedder(TEST_DIMENSIONS);
}

const memory = createMemoryEngine({ pool: db.pool, jobs, models, embed });
const scope = { tenantId: "user:smoke", bankId: "main" };
// Recall and reflect answer a person; only background work runs as SYSTEM.
const me = { userId: "smoke", audiences: [] };
await memory.banks.ensure(scope, { name: "Smoke" });
await memory.retain(scope, SYSTEM, { items: [{ content: "user: My dog is called Biscuit and she loves the beach." }] });
for (let i = 0; i < 20 && queued.length; i++) await memory.operations.run(queued.shift()!);

const recalled = await memory.recall(scope, me, { query: "What is my dog called?" });
if (!recalled.results.some((f) => /Biscuit/.test(f.text))) fail(`recall did not find the dog: ${JSON.stringify(recalled.results.map((f) => f.text))}`);
const other = await memory.recall({ tenantId: "user:other", bankId: "main" }, me, { query: "What is my dog called?" }).catch(() => ({ results: [] }));
if (other.results.length) fail("another tenant saw this tenant's memory");

if (key) {
  const answer = await memory.reflect(scope, me, { query: "What is my dog called?" });
  if (!/Biscuit/.test(answer.text)) fail(`reflect answered: ${answer.text}`);
  console.log(`reflect: ${answer.text.slice(0, 120)}`);
}
console.log(`consumer smoke ok (${key ? "real models" : "offline"}): ${recalled.results.length} recalled, other tenant saw none`);
await db.close();
