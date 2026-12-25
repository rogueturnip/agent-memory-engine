/**
 * Type-checked from a clean install of the packed tarball, never run: every
 * provider the README names builds an engine the host fully owns. Models are
 * provider objects made with the host's own credentials; embeddings are its own
 * function. If a provider's model type ever stops fitting `models`, this fails.
 */
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { createMemoryEngine, type MemoryEngineOptions, type SqlPool } from "@rogueturnip/agent-memory-engine";
import { localEmbedder } from "@rogueturnip/agent-memory-engine/embedders/local";
import { createGateway, embedMany, type EmbeddingModel } from "ai";

declare const pool: SqlPool;
declare const secret: (name: string) => string;
const jobs: MemoryEngineOptions["jobs"] = { enqueue: async () => undefined };
const embedWith = (model: EmbeddingModel) => async (texts: string[]) => (await embedMany({ model, values: texts })).embeddings;

const anthropic = createAnthropic({ apiKey: secret("anthropic") });
const openai = createOpenAI({ apiKey: secret("openai") });
const bedrock = createAmazonBedrock({ region: "us-east-1" });
const openrouter = createOpenRouter({ apiKey: secret("openrouter") });
const gateway = createGateway({ apiKey: secret("gateway") });
// In-process embeddings. Its optional peer, @huggingface/transformers, is not installed here: the types need nothing from it.
const local = localEmbedder({ precision: "q8", cacheDir: "/tmp/models" });

export const engines = [
  // Anthropic for the models, OpenAI for embeddings: providers mix freely.
  createMemoryEngine({ pool, jobs, models: { extractor: anthropic("claude-haiku-5-5"), reflector: anthropic("claude-sonnet-5-5") }, embed: embedWith(openai.embedding("text-embedding-3-small")) }),
  createMemoryEngine({ pool, jobs, models: { extractor: openai("gpt-6-luna") }, embed: embedWith(openai.embedding("text-embedding-3-small")) }),
  createMemoryEngine({ pool, jobs, models: { extractor: bedrock("us.anthropic.claude-haiku-5-5-v1:0") }, embed: embedWith(bedrock.embedding("amazon.titan-embed-text-v2:0")) }),
  createMemoryEngine({ pool, jobs, models: { extractor: openrouter("anthropic/claude-haiku-5.5") }, embed: embedWith(openai.embedding("text-embedding-3-small")) }),
  createMemoryEngine({ pool, jobs, models: { extractor: gateway("anthropic/claude-haiku-5.5") }, embed: embedWith(gateway.embeddingModel("openai/text-embedding-3-small")) }),
  createMemoryEngine({ pool, jobs, models: { extractor: anthropic("claude-haiku-5-5") }, embed: local.embed, embedQuery: local.embedQuery }),
  // A Mastra router id: Mastra resolves it and reads that provider's key from the host's environment.
  createMemoryEngine({ pool, jobs, models: { extractor: "anthropic/claude-haiku-5-5" }, embed: embedWith(openai.embedding("text-embedding-3-small")) }),
];
