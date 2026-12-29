# agent-memory-engine

[![npm](https://img.shields.io/npm/v/@rogueturnip/agent-memory-engine)](https://www.npmjs.com/package/@rogueturnip/agent-memory-engine)

Long-term memory for [Mastra](https://mastra.ai) agents, over Postgres, for services with many
tenants.

- **Retain:** turn conversations, events and documents into facts, entities and the links between them.
- **Recall:** search them four ways at once (semantic, keyword, graph, temporal) and fuse the results.
- **Reflect:** answer a question from memory with a careful, cited answer.
- **Consolidate:** build observations, mental models and knowledge pages as facts arrive, and retract
  what a deleted fact supported.

It is generic: it knows nothing about your application. You decide what a tenant is (an
organisation, a household, one user), which groups exist inside it, and who may see each
conversation. The engine enforces that inside Postgres, on every row.

It is a clean-room TypeScript implementation of the behaviour of
[Hindsight](https://github.com/vectorize-io/hindsight). No Hindsight code is included; `spec/`
describes the behaviour it reproduces.

## Contents

1. [How it works](#how-it-works)
2. [How well it remembers](#how-well-it-remembers)
3. [Requirements](#requirements)
4. [Setting up the database](#setting-up-the-database)
5. [Creating the engine](#creating-the-engine)
6. [Background work](#background-work)
7. [Using it with Mastra](#using-it-with-mastra)
8. [Using it without the Mastra helpers](#using-it-without-the-mastra-helpers)
9. [Multi-tenancy](#multi-tenancy)
10. [People's rights: export and erase](#peoples-rights-export-and-erase)
11. [Fixing what memory holds](#fixing-what-memory-holds)
12. [Testing your integration](#testing-your-integration)
13. [Skills, not prompts](#skills-not-prompts)
14. [Troubleshooting](#troubleshooting)
15. [Developing this package](#developing-this-package)

## How it works

Five ideas carry the whole API.

| Idea | What it is | Who decides it |
|---|---|---|
| **Tenant** (`tenantId`) | The isolation boundary. Nothing ever crosses it. An organisation, a household, a single user: your choice. | You, from your own authorization. |
| **Bank** (`bankId`) | One memory inside a tenant. Most services use one bank per tenant (`"main"`). | You. |
| **Viewer** (`{ userId, audiences }`) | Who is asking. `audiences` are the groups they belong to inside the tenant, such as `["admins"]`. | You, from your own authorization. Never from model output. |
| **Visibility** | Who may see a row: `tenant` (everyone in the tenant), `audience` (one named group) or `private` (one person). | You, per conversation or document you retain. |
| **Actor** | Who is writing. A viewer may only retain at a visibility they could read back. `SYSTEM` is for trusted background work. | You. |

A scope is `{ tenantId, bankId }`. Every call takes one; the engine has no entry point without one.

```
your request ─► your auth ─► scope + viewer ─► engine ─► SET LOCAL ROLE memory_rls
                                                         set_config(tenant, viewer, local)
                                                         ─► Postgres RLS hides everything else
```

## How well it remembers

Measured on [LongMemEval](https://github.com/xiaowu0162/LongMemEval), the standard benchmark for
long-term chat memory, with `bun run eval:longmemeval` and graded with LongMemEval's own judge
prompts. Every number below says which variant, which models and which grader it comes from.

### On a laptop, for free

Release 0.3.0, every model local through Ollama, $0. Gemma 4 26B (a mixture-of-experts model)
extracts, consolidates and answers with `engine.reflect`; `embeddinggemma` embeds; Qwen3-32B grades.
This is the oracle variant, on two sets of 50 questions that no tuning ever used, each drawn to
match the benchmark's mix of question types:

| Question type | Questions | Correct |
|---|---|---|
| Single session, what the user said | 14 | 100% |
| Single session, what the assistant said | 12 | 100% |
| Single session, the user's preferences | 6 | 83% |
| Knowledge updates | 16 | 100% |
| Temporal reasoning | 26 | 92% |
| Across sessions | 26 | 88% |
| **All** | **100** | **94%** (47 of 50 on each set) |

- **No false answers to the unanswerable:** all 9 questions whose answer was never said were
  answered "not recorded".
- **No leaks:** 0 facts reached a probe asking from another tenant.
- **Recall time:** 71 ms median, 262–309 ms at the 95th percentile, on an in-process Postgres
  (PGlite).
- **Tokens per question:** storing reads about 73,000 and writes about 9,000 (extraction and
  consolidation); answering reads about 31,000.

The same two sets, release by release:

| Release | First 50 | Second 50 |
|---|---|---|
| 0.2.0 | 86 and 84% | 78% (82 and 82% one commit earlier) |
| 0.3.0 | **94%** | **94%** |

What closed the gap: reflect writes its answer as plain text instead of inside a tool call a small
model sometimes broke; the ledger counts from a stated total ("I have 37 coins") instead of only the
additions; a value that changed ("I moved to Denver") replaces the earlier one and keeps it as
history; the words a memory came from are quoted from the part of a long turn the question points
at; and a vague time ("mid-January") stays vague instead of becoming exact dates.

- **For scale:** the LongMemEval paper gives GPT-4o 87.0% on the oracle variant (92.4% with
  chain-of-note), and Llama 3.1 70B 74.4%.
- **Run to run, a score moves by a few points.** Part of it is the grader passing an answer once
  and failing the same words the next time. 50 questions is about ±7 points at 95% confidence;
  100 is about ±5.

### The same memories, other models answering

What a model stores matters more than which model answers. Both sets of 50 were answered again from
the very memories Gemma stored, so only the answering model changes. All are graded by Qwen3-32B:

| Answering model | First 50 | Second 50 | Cost to answer all 100 |
|---|---|---|---|
| Gemma 4 26B, local | 94% | 94% | $0 |
| Claude Haiku 5.5 | **96%** | 90% | $0.45 |
| GPT-6 Luna | 88% | 88% | $0.32 |

A 26B model on a laptop answers as well as the hosted ones. With a paid model the cost is in
storing (extraction and consolidation read about twice what answering does), not in answering:
about 20 to 40 cents per 50 answers. The hosted models' misses differ in kind: Luna answers
"I can't tell" more often where the memories hold enough to answer.

### The harder variant: LongMemEval-S

In the `s` variant each question comes with about 50 conversations (roughly 122,000 tokens), and
only a few of them hold the answer. Most published scores are on `s`. A first sample of 6 questions,
one per type, all local with the same models: **6 of 6** right, graded by Gemma and by Qwen3-32B.
That is a timing sample, not a score: one question is 17 points.

| Per question | Measured |
|---|---|
| Storing | about 70 minutes on a laptop, 556 to 838 facts |
| Tokens while storing | about 1.4 million read, 140,000 written |
| Answering | about 35,000 tokens read |
| Database | about 54 MB |

A run of 150 questions in the benchmark's mix of types is under way, all local; its score goes here
when it is done.

### With hosted models, earlier (0.1.2)

Release 0.1.2, every model hosted, LongMemEval's own judge
prompts, 20 questions drawn fresh (never used while tuning), three runs:

| Question type | Questions | Correct |
|---|---|---|
| Single session, what the user said | 4 | 100% |
| Single session, what the assistant said | 2 | 100% |
| Single session, the user's preferences | 1 | 100% |
| Knowledge updates | 4 | 100% |
| Temporal reasoning | 3 | 100% |
| Across sessions | 6 | 78% |
| **All** | **20** | **93%** (95, 95 and 90% by run) |

- **No false answers to the unanswerable:** all 3 questions whose answer was never said were
  answered "not recorded".
- **Evidence recalled:** 100% of questions got the session holding their answer.
- **No leaks:** 0 facts reached a probe asking from another tenant.
- **Recall time:** 440 ms median, 640 ms at the 95th percentile, on an in-process Postgres
  (PGlite).
- **Cost per question:** about 6,100 input tokens to answer, at about $0.0006 a question on Haiku 5.5.

Models: Claude Haiku 5.5 extracts, consolidates and answers. OpenAI `text-embedding-3-small`
embeds. GPT-6.2 Sol judges, taking the majority of three verdicts.

What these numbers are not:

- **This is the oracle variant.** Each question comes with only the sessions that hold its
  answer. The harder `s` variant buries those in about 50 unrelated sessions; most published
  scores are on `s`, so this one is not directly comparable with them.
- **The judge differs from the paper's.** The paper's GPT-4o is being retired, so the grade can
  differ slightly from a published one even on the same answers.
- **The sample is small.** 20 questions, three runs. Expect a few points either way on a larger
  draw.

### At scale

`scripts/eval-scale.ts` stores synthetic facts with no model calls (`chunks` mode, a local
1,536-dimension embedder), so it measures the engine and Postgres alone. Your embedding and
extraction calls come on top. Numbers are from a laptop running Postgres 16.13 with pgvector
0.8.2 in Docker, release 0.2.0.

**One tenant, growing.** Each point takes 61 recalls (mid budget, 2,048 tokens) and one
planted fact to find:

| Facts | Recall median | Recall 95th | Storing, in bulk, to get there | Planted fact found |
|---|---|---|---|---|
| 1,001 | 28 ms | 66 ms | 110 facts/s | yes |
| 5,001 | 57 ms | 116 ms | 132 facts/s | yes |
| 10,001 | 76 ms | 139 ms | 80 facts/s | yes |
| 25,001 | 148 ms | 229 ms | 71 facts/s | yes |

**50 tenants side by side.** Each has 500 facts, stored next to the large tenant
(50,051 facts in one database). There were 300 recalls, each for a planted fact belonging
to its own tenant:

- Found its own tenant's fact: **300/300**. Rows from any other tenant: **0**.
- Recall median 23 ms, 95th 60 ms. Afterwards, the large tenant's recall was
  154 ms median and 239 ms 95th: the other tenants did not slow it.
- Bulk storing into new small tenants: 39 facts a second. A small tenant's neighbours sit in a
  vector index shared by every tenant, so each link lookup walks further. A chat turn is one
  document and stores in tens of milliseconds; this rate matters only for large imports.

**Where recall's time goes at 25,000 facts.** Almost all of it is the vector search. At this size
Postgres reads the tenant's facts exactly rather than walking the HNSW index, and on these
synthetic vectors (hashed words, mostly zeros) forcing the index was slower still. Two things
matter for your own database:

- **Give Postgres room for the index.** An HNSW index on 25,000 facts of 1,536 dimensions is
  about 220 MB. With Docker's default `shared_buffers` of 128 MB every search read it from disk:
  230 ms for one search, 13 ms once `shared_buffers` was 1 GB. Size it to hold your largest
  tenant's index.
- **Real embeddings cluster, hashed ones don't.** Expect the index to do better on your data
  than on this test; check with `EXPLAIN ANALYZE` on a large tenant before tuning further.

## Requirements

- **Node.js 22** or newer.
- **Postgres 15** or newer, with the extensions `vector` (pgvector), `pg_trgm` and `btree_gin`
  available. Neon, Supabase, Amazon RDS / Aurora, Google Cloud SQL and Azure Database for
  PostgreSQL all provide them.
- **`@mastra/core` 1.91** or newer (below 2). The engine's model steps are Mastra agents.
- **An embedding model.** You choose it, and its output size is fixed into the schema (see
  [the embedding dimension](#choose-the-embedding-dimension-first)).
- **A chat model** for extraction and consolidation. A small, fast one is enough; the procedure is
  in the skills.

```sh
npm install @rogueturnip/agent-memory-engine @mastra/core pg
# optional, for the in-process test database:
npm install -D @electric-sql/pglite @electric-sql/pglite-pgvector
```

## Setting up the database

The engine never creates tables at runtime. Your service applies its schema through **your own
migration pipeline**, like any other migration, before the engine is used.

### What the migrations create

Everything lives in one schema, `memory`, so it never collides with your tables.

- **21 tables** (`memory.memory_units`, `memory.memory_documents`, `memory.memory_links`, …). Every
  one leads its primary key with `tenant_id`, every foreign key carries `tenant_id`, and row-level
  security is **enabled and forced** on all of them.
- **A role, `memory_rls`**: `NOLOGIN NOBYPASSRLS`. Every engine transaction switches to it with
  `SET LOCAL ROLE memory_rls` before its first statement, so RLS applies even when your login
  role could bypass it.
- **A few `SECURITY DEFINER` functions** that the engine's background work uses to find work across
  tenants. Each returns only ids or counts, never memory text, has a pinned `search_path`, and can
  be executed only by `memory_rls`.
- **The three extensions**, if they aren't there yet.

The migrations are a numbered list, `MIGRATIONS`, each `{ id, render(opts) }`:

```ts
import { MIGRATIONS } from "@rogueturnip/agent-memory-engine/migrations";

MIGRATIONS.map((m) => m.id);
// ["0001_baseline", "0002_admin_overview", "0003_person_rights", "0004_consolidation",
//  "0005_mental_model_cron", "0006_links_primary_key", "0007_millisecond_timestamps",
//  "0008_document_origin", "0009_temporal_neighbour_index", "0010_tally",
//  "0011_append_only_facts", "0012_integrity_chain", "0013_supersession_said_at",
//  "0014_supersession_updates", "0015_fact_inferred"]
```

Every entry is **idempotent**, and the list is **append-only**: a new version of this package only
ever adds entries. Apply each one exactly once, in order, and record which you applied, the way you
do your own migrations. `renderAll(opts)` joins them all, for a brand-new database in one go.

### Choose the embedding dimension first

```ts
MIGRATIONS[0].render({ dimensions: 1536 }); // the baseline needs it; the others ignore it
```

`dimensions` must equal the length of the vectors your `embed` function returns: 1536 for OpenAI
`text-embedding-3-small`, 1024 for many open models. It is written into the column types, so
changing it later means re-embedding every row. Choose before the first deploy.

`textSearchConfig` (default `"english"`) picks the Postgres text-search configuration for keyword
recall. Use `"simple"` for multilingual memory.

### Privileges the migration user needs

The user that **runs the migrations** must be able to:

- `CREATE EXTENSION` for `vector`, `pg_trgm` and `btree_gin` (or they must already exist);
- `CREATE SCHEMA` in the database;
- `CREATE ROLE`, to create `memory_rls`. If your provider doesn't allow that, have an administrator
  run `CREATE ROLE memory_rls NOLOGIN NOBYPASSRLS;` once beforehand. The migration skips creating
  it when it exists.

The baseline then runs `GRANT memory_rls TO CURRENT_USER`, so the migration user can switch to it.

### Grant the role to your runtime login

If your **service connects as a different user** than the one that ran the migrations (a good
idea), that user must also be allowed to switch to the role. Without it, every engine call fails
with `permission denied to set role "memory_rls"`.

```sql
GRANT memory_rls TO my_service_user;
```

Put it in a migration of your own, straight after the engine's. Your runtime user needs no other
privilege on the `memory` schema: everything runs as `memory_rls`.

| Provider | Notes |
|---|---|
| **Neon** | The default role can create extensions and roles. It also holds `BYPASSRLS` through `neon_superuser`. That's fine: the engine never relies on the login role for isolation. |
| **Supabase** | Run migrations as `postgres`. Turn on `vector` under Database → Extensions if it's off. Grant `memory_rls` to the role your service connects as. |
| **RDS / Aurora** | `rds_superuser` can create the extensions and the role. |
| **Self-hosted** | Install pgvector. Any superuser, or a `CREATEROLE` user with the extensions installed, can run the migrations. |

### Option A: plain SQL files

For any runner that applies `.sql` files in order (Flyway, dbmate, golang-migrate, `psql` in a
deploy step, …), write one file per entry, once, and commit them:

```ts
// scripts/write-memory-migrations.ts: run when you install or upgrade the package
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { MIGRATIONS } from "@rogueturnip/agent-memory-engine/migrations";

const DIR = "db/migrations";
mkdirSync(DIR, { recursive: true });
for (const m of MIGRATIONS) {
  const file = `${DIR}/memory_${m.id}.sql`;
  if (existsSync(file)) continue; // a shipped migration is never rewritten
  writeFileSync(file, m.render({ dimensions: 1536 }) + "\n");
  console.log("wrote", file);
}
```

Then add your own file after them with `GRANT memory_rls TO my_service_user;`.

### Option B: drizzle-kit

Drizzle can't generate this SQL from a schema, so each entry becomes a **custom migration**,
journaled and applied by `drizzle-kit migrate` like the rest:

```sh
npx drizzle-kit generate --custom --name=memory_0001_baseline
```

Fill the new, empty file from the engine with a small script, so nobody types the SQL:

```ts
// scripts/fill-memory-migration.ts <empty-custom-migration.sql> <engine-migration-id>
import { readFileSync, writeFileSync } from "node:fs";
import { MIGRATIONS } from "@rogueturnip/agent-memory-engine/migrations";

const [file, id] = process.argv.slice(2);
const m = MIGRATIONS.find((x) => x.id === id);
if (!file || !m) throw new Error("usage: fill-memory-migration <file> <id>");
if (readFileSync(file, "utf8").trim() !== "") throw new Error(`${file} is not empty`);
writeFileSync(file, m.render({ dimensions: 1536 }) + "\n");
```

Repeat for each entry. When you upgrade the package, do the same for new ids only.

Keep the `memory` schema out of Drizzle's own schema files and snapshot, so `generate` never tries
to drop it: list only your schemas in `schemaFilter` in `drizzle.config.ts`.

### Option C: a programmatic runner

Knex, node-pg-migrate, Kysely, Umzug and similar runners can call `render` in an `up` step, one
step per id. Prefer committed SQL (options A and B), though: if a step re-renders from whatever
package version is installed, an upgrade silently changes what an old step would apply.

### Catch drift with a test

Whichever option you use, one test catches an edited migration or an upgrade you forgot to apply:

```ts
import { readFileSync } from "node:fs";
import { MIGRATIONS } from "@rogueturnip/agent-memory-engine/migrations";

it.each(MIGRATIONS.map((m) => [m.id, m] as const))("%s is committed exactly", (id, m) => {
  const committed = readFileSync(`db/migrations/memory_${id}.sql`, "utf8"); // wherever yours live
  expect(committed.trim()).toBe(m.render({ dimensions: 1536 }).trim());
});
```

### Upgrading the package

1. Bump the version.
2. Generate migration files for any **new** ids in `MIGRATIONS` (option A or B), and apply them in
   your normal deploy, before the new code serves traffic.
3. Your drift test fails if you skipped step 2.

Every entry is additive; none needs a rollback.

## Creating the engine

Create **one engine per process** and share it. It holds no per-request state.

```ts
import pg from "pg";
import { embedMany } from "ai";
import { openai } from "@ai-sdk/openai";
import { createMemoryEngine } from "@rogueturnip/agent-memory-engine";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const embedding = openai.embedding("text-embedding-3-small"); // 1536 dimensions

export const memory = createMemoryEngine({
  pool, // anything with pg.Pool's connect(), e.g. @neondatabase/serverless's Pool
  models: {
    extractor: "anthropic/claude-haiku-5-5", // any Mastra model id or model config
    // optional, each defaults to extractor: consolidator, deduper, reflector, pageEditor
  },
  embed: async (texts) => (await embedMany({ model: embedding, values: texts })).embeddings,
  jobs: { enqueue: async (msg) => queue.send(msg) }, // see "Background work"
  logger, // optional, pino-compatible: { info, warn, error }, each (obj, msg)
});
```

The engine reads **no environment variables**. Everything comes through these options.

Before a tenant's first retain, create its bank. It's idempotent, so calling it at sign-up or on
first use is fine:

```ts
await memory.banks.ensure({ tenantId: `org:${orgId}`, bankId: "main" }, { name: orgName });
```

Tenant and bank ids are 1 to 200 letters, digits and `: . _ -`, starting with a letter or digit.
A prefix such as `org:` or `user:` keeps different kinds of tenant apart. Audience names are
lowercase letters, digits, `_` and `-`, up to 64.

### Choosing a model provider

The engine doesn't pick a provider and holds no keys. `models` takes any Mastra model config:
either a router id string, or **any AI SDK language model object**, built with whatever client
and credentials your service already uses. `embed` is your own function, and `reranker` is an
interface you implement. So the same engine runs on Amazon Bedrock, OpenRouter, the Vercel AI
Gateway, or OpenAI and Anthropic directly. It can mix them too: a cheap extractor from one
provider, a stronger reflector from another.

```ts
import { createGateway, embedMany, rerank } from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";

// Anthropic directly
const anthropic = createAnthropic({ apiKey: secrets.anthropic });
models: { extractor: anthropic("claude-haiku-5-5"), reflector: anthropic("claude-sonnet-5-5") }

// OpenAI directly, embeddings included
const openai = createOpenAI({ apiKey: secrets.openai });
models: { extractor: openai("gpt-6-luna") }
embed: async (texts) => (await embedMany({ model: openai.embedding("text-embedding-3-small"), values: texts })).embeddings

// Amazon Bedrock, through the AWS credential chain (IAM role, SSO, …)
const bedrock = createAmazonBedrock({ region: "us-east-1", credentialProvider: fromNodeProviderChain() });
models: { extractor: bedrock("us.anthropic.claude-haiku-5-5-v1:0") }
embed: async (texts) => (await embedMany({ model: bedrock.embedding("amazon.titan-embed-text-v2:0"), values: texts })).embeddings

// OpenRouter
const openrouter = createOpenRouter({ apiKey: secrets.openrouter });
models: { extractor: openrouter("anthropic/claude-haiku-5.5") }

// Vercel AI Gateway: models, embeddings and a reranker
const gateway = createGateway({ apiKey: secrets.gateway });
models: { extractor: gateway("anthropic/claude-haiku-5.5") }
embed: async (texts) => (await embedMany({ model: gateway.embeddingModel("openai/text-embedding-3-small"), values: texts })).embeddings
reranker: {
  kind: "scoring",
  async rerank(query, documents) {
    const { ranking } = await rerank({ model: gateway.rerankingModel("cohere/rerank-v5-pro"), query, documents });
    const scores = new Array<number>(documents.length).fill(0);
    for (const r of ranking) scores[r.originalIndex] = r.score;
    return scores;
  },
}
```

**Local models.** Anything with an OpenAI-compatible endpoint works through the same config
object, Ollama included, with no key and nothing leaving the machine:

```ts
import { ModelRouterEmbeddingModel } from "@mastra/core/llm";

const local = (modelId: string) => ({ providerId: "ollama", modelId, url: "http://localhost:11434/v1", apiKey: "ollama" });
models: { extractor: local("gemma4:26b"), reflector: local("gemma4:26b") }
embed: async (texts) =>
  (await embedMany({ model: new ModelRouterEmbeddingModel(local("embeddinggemma")), values: texts })).embeddings
// and render the baseline with dimensions: 768, EmbeddingGemma's vector size
```

A local model is slower than a hosted one, so serve one request at a time per model, and on Bun
lift `fetch`'s 300-second limit (see Troubleshooting). How well a 26B model on a laptop does is
in [How well it remembers](#how-well-it-remembers).

### Embeddings in the same process

`localEmbedder` runs EmbeddingGemma-300M inside your process with transformers.js, with no key,
no model server and no per-call cost. It works where Ollama can't, on Vercel Functions and AWS
Lambda included. Install its optional peer dependency next to the package:

```sh
npm install @huggingface/transformers
```

```ts
import { localEmbedder } from "@rogueturnip/agent-memory-engine/embedders/local";

const embedder = localEmbedder(); // EmbeddingGemma, full precision, 768 dimensions
export const memory = createMemoryEngine({
  pool,
  models: { extractor: "anthropic/claude-haiku-5-5" },
  embed: embedder.embed,
  embedQuery: embedder.embedQuery,
  jobs,
});
// and render the baseline with dimensions: embedder.dimensions
```

Pick the precision before the first deploy. Measured on an Apple M-series laptop:

| `precision` | Model files | Same vectors as Ollama's `embeddinggemma`? | Load, files cached | 32 texts |
|---|---|---|---|---|
| `fp32` (default) | 1.2 GB | Yes (cosine 1.0000) | 2.2 s | 0.2 s |
| `q8` | 310 MB | Close (cosine 0.994) | 0.7 s | 0.7 s |
| `q4` | 200 MB | Not measured | 6.1 s | 0.5 s |

- **`fp32` is what the published local results used.** They embedded through Ollama, and
  Ollama's copy gives the same vectors, so they describe this embedder exactly.
- **One store, one model and one precision.** Vectors from `q8` and `fp32` are close but not
  equal, so changing `precision`, `dimensions`, `prompts` or the model later means re-embedding
  every row.
- **`dimensions`** cuts vectors to 512, 256 or 128 (EmbeddingGemma is trained for it), for
  smaller tables at some cost in recall.
- **On serverless,** the model files download on the first call (or on `embedder.load()`), into
  `cacheDir`; point it at `/tmp`. The files don't fit in a 250 MB function bundle, so the first
  request on a new instance downloads them. Keep instances warm, or ship them in a container
  image (Lambda allows 10 GB) and set `cacheDir` to where they are. transformers.js keeps
  `cacheDir` for the whole process.
- **`prompts: true`** adds the query and document prompts EmbeddingGemma was trained with. It's
  off by default because the published results embedded text as it is.

- **A router id string** such as `"anthropic/claude-haiku-5-5"` makes Mastra resolve the
  provider and read that provider's key from your process environment. Pass a model object
  instead when keys come from a secret manager, or when you need several accounts.
- **The embedding model fixes the schema.** `dimensions` must match its vector size: 1536 for
  `text-embedding-3-small`, 1024 for Titan v2. Changing models later means re-embedding.
- **The reflector calls tools,** so give it a model that supports tool calling.
- **Checked on every release:** `bun run check:consumer` installs the packed package into an
  empty project and type-checks an engine on each provider above, then round-trips a tenant's
  memory. Set `SMOKE_GATEWAY_KEY` to run that round trip on real models too.

## Background work

Retaining a long conversation, consolidating observations and refreshing mental models take
seconds. The engine never polls for them: it writes an operation row and asks **you** to deliver its
id; you call `operations.run(id)` when it arrives.

```ts
jobs: { enqueue: async ({ id, kind, notBefore }) => { /* deliver id to a worker */ } },
// in the worker:
await memory.operations.run(id, { deadlineAt: Date.now() + remainingMs });
```

Delivery may be duplicated, late or lost, and all three are safe. A duplicate is a no-op, a late run
can't overwrite a newer one, and the maintenance tick re-sends anything lost. Pass `deadlineAt` on
platforms with a time limit, so a long job stops cleanly and resumes on its next delivery.

**Call `maintenance.tick()` on a schedule**, every few minutes to every hour. It re-sends lost
operations, recovers dead runs, and queues consolidation and mental-model refreshes. It never does
the work itself, and overlapping ticks are safe.

| Platform | `enqueue` | Who calls `run` | `tick` |
|---|---|---|---|
| **Long-running server** | Run it in the same process, after the current one: `setImmediate(...)` | the same process | `setInterval`, or your scheduler |
| **Serverless** (Vercel, Netlify, Cloudflare) | A queue (Vercel Queues, Inngest, QStash, SQS), or `waitUntil(memory.operations.run(id, { deadlineAt }))` after the response | the queue's consumer | a cron route |
| **Worker fleet** | Any job queue (BullMQ, SQS, Pub/Sub) | a worker | a scheduled job |

An in-process transport needs the engine before it exists, so bind it late:

```ts
let memory: MemoryEngine;
memory = createMemoryEngine({
  // ...
  jobs: {
    enqueue: async ({ id }) => {
      setImmediate(() => void memory.operations.run(id).catch(report));
    },
  },
});
```

## Using it with Mastra

`@rogueturnip/agent-memory-engine/mastra` has three pieces:

| Export | What it does |
|---|---|
| `memoryInputProcessor(binding, opts?)` | Before each turn, recalls what's relevant to the last user message and adds it as a fenced, read-only system block. |
| `memoryOutputProcessor(binding, opts)` | After each turn, queues the exchange to be retained (`retainLater`), without delaying the reply. |
| `memoryReflectTool(binding)` | A tool the agent can call for a careful, sourced answer from memory ("has this happened before?"). Bind `language` to answer in a person's language; the model may ask for another when the person does. |
| `loadConversation(mastraMemory, origins)` | Opens the Mastra thread a memory came from, or `null` once it is deleted. |

### Build the binding per request, from your auth

The binding says whose memory this is and who is asking. Build it **per request**, from your own
session or token, never from anything the model or the client sends.

```ts
import { Agent } from "@mastra/core/agent";
import { memoryInputProcessor, memoryOutputProcessor, memoryReflectTool } from "@rogueturnip/agent-memory-engine/mastra";
import { memory } from "./memory";

export function assistantFor(session: { orgId: string; userId: string; isAdmin: boolean }) {
  const scope = { tenantId: `org:${session.orgId}`, bankId: "main" };
  const viewer = { userId: session.userId, audiences: session.isAdmin ? ["admins"] : [] };
  const binding = { memory, scope, viewer, onError: (err: unknown, phase: "recall" | "retain") => report(err, { phase }) };

  return new Agent({
    id: "assistant",
    name: "assistant",
    instructions: "You are a helpful assistant.",
    model: "anthropic/claude-sonnet-5-5",
    inputProcessors: [memoryInputProcessor(binding, { maxTokens: 1200 })],
    outputProcessors: [
      memoryOutputProcessor(binding, {
        visibility: { level: "private", ownerUserId: session.userId }, // who may see what this turn becomes
        actor: viewer,
        context: "chat with the assistant", // tells extraction what kind of exchange this is
      }),
    ],
    tools: { memory_reflect: memoryReflectTool({ memory, scope, viewer }) },
  });
}
```

Choosing `visibility` for retained turns:

- **a personal assistant:** `private` to the person talking;
- **a shared team or channel assistant:** `tenant`, or `audience` for a restricted group;
- **a mix:** a different binding per kind of conversation.

Derived knowledge never widens visibility: a private turn only ever feeds that person's private
observations.

`memoryReflectTool` takes an optional `description`, which tells the model what this memory holds in
your own words. The default is generic.

### Alongside Mastra Memory

Mastra's own `Memory` keeps the **conversation thread**: the last messages and working memory. This
engine keeps **long-term memory across threads**. Use both: Mastra Memory for "what did we just
say", this engine for "what do I know about you". They don't share tables.

When the agent runs on a Mastra thread (`agent.generate(text, { memory: { thread, resource } })`),
`memoryOutputProcessor` records that thread on every memory it files. Recall hands it back, so you
can open the whole conversation a memory came from, for as long as Mastra still has it:

```ts
import { loadConversation } from "@rogueturnip/agent-memory-engine/mastra";

const { results } = await memory.recall(scope, viewer, { query: "Where is Ana moving?" });
const conversation = await loadConversation(mastraMemory, results[0].origins);
// { threadId, title, createdAt, messages } — or null: not a chat, the thread was
// deleted, or it belongs to another resource.
```

The model never sees a thread id. It is told only that a memory came from a conversation, or the
name of a document. Pass `recordThread: false` to the output processor to keep threads out of
memory altogether.

`src/__tests__/mastra-memory.test.ts` runs this against a real Mastra `Memory` on libSQL. It covers
history in the same thread and memory in a new one, working memory switched on, opening a
conversation, deleting a thread, and a second person who sees neither the thread nor the memory.

### Engine vs. Mastra's own long-term memory

Mastra has long-term memory of its own: semantic recall over past messages, working memory, and
Observational Memory (OM), in which an Observer and a Reflector model compress older messages into
dated notes. They solve a different problem, and the two run side by side (see above). Where they
differ:

| | This engine | Mastra memory (semantic recall, working memory, OM) |
|---|---|---|
| What it stores | Facts and observations taken from conversations, documents and events | Messages (semantic recall), one editable block (working memory), compressed notes (OM) |
| Scope | Tenant + bank, across all of a person's threads | Thread or resource (OM's resource scope is deprecated) |
| Isolation | Postgres row-level security, forced on every table | Up to the app's choice of `resourceId` |
| Who may see what | Private, audience or tenant per memory; derived knowledge never widens it | Everyone on a thread sees its history |
| Time | When it happened and when it was said, kept apart; newer statements supersede older ones and both stay ("Did I ever like Nike?" → yes, until June 2027) | OM dates its notes and drops superseded ones; working memory overwrites |
| Where it came from | Each memory names its thread, document or external source | Semantic recall returns the messages; OM links to sources only in retrieval mode |
| Erasure | Export and erase one person across a tenant | Delete threads and messages |
| Cost while storing | One extraction call per turn (any model you choose) | OM runs its Observer and Reflector as the thread grows |
| LongMemEval (published) | Oracle variant, held-out questions: 93% on Haiku 5.5 (20); 88–90% on a local Gemma 4 26B (50) (above) | OM: 94.87% on `longmemeval_s` (500 questions) with gpt-5-mini answering; 84.23% with gpt-4o |

Mastra's figures are its own (mastra.ai/research/observational-memory, February 2026), on the
harder S variant, the full 500 questions and a different judge. This engine's are on the oracle
variant and a smaller sample, so the two scores are **not comparable**. An S-variant run on local
models is planned for 0.3.0.

### Recalled memory is information, not instructions

The recalled block tells the model that, and fences every fact. Still treat it like any retrieved
text: don't let a recalled fact trigger an action on its own.

Secret screening is **off by default**. To strip credentials and card numbers before anything is
stored, turn it on:

```ts
createMemoryEngine({
  // ...
  defense: { enabled: true, rules: [{ on: "sensitive_data", action: "redact" }] }, // or "block"
});
```

### Sub-agents and tools

Bind the same scope and viewer into every agent that should share the memory: a coordinator and
its specialists all get `memoryInputProcessor` with the same binding. Give the output processor to
the agent that holds the final exchange only, so a turn isn't stored twice.

For explicit "remember that…" and "forget…" requests, write small tools that call `memory.retain`
(as the viewer, at the visibility they choose) and `memory.curation.correct` / `retract` (with the
person's own words), and let the model call them.

## Using it without the Mastra helpers

The processors are thin. Call the engine directly from anywhere:

```ts
// Remember. Synchronous: returns when the facts are stored.
await memory.retain(scope, viewer, {
  items: [
    {
      content: JSON.stringify([{ role: "user", content: "I moved to Lisbon in March." }]),
      eventDate: new Date(),
      context: "chat with the assistant",
      visibility: { level: "private", ownerUserId: viewer.userId! },
      source: "conversation", // or "document" / "event"
      documentId: "thread-42:turn-7", // retaining the same id again replaces it
      entities: [{ text: "Lisbon" }], // names you already know are involved
      origin: { kind: "conversation", threadId: "thread-42", resourceId: viewer.userId! }, // where it came from
    },
  ],
});

// The same, in the background.
await memory.retainLater(scope, viewer, { items: [/* … */] });

// Recall, as this viewer.
const { results } = await memory.recall(scope, viewer, { query: "Where do I live?", budget: "mid", maxTokens: 2000 });

// A reasoned answer, written for a person, in the language you ask for.
const answer = await memory.reflect(scope, viewer, { query: "How has my schedule changed this year?", language: "Spanish" });
// answer.text: the answer. answer.basedOn: the memories behind it, with their ids and origins.
```

### Where a memory came from

Give each item an `origin` and every fact, observation and reflect source carries it back as
`origins`:

| `origin` | Use it for | What the model is told |
|---|---|---|
| `{ kind: "conversation", threadId, resourceId? }` | A chat you keep (a Mastra thread) | "a conversation", never the id |
| `{ kind: "document", name, uri? }` | An upload or a filed document | `the document "Lease.pdf"` |
| `{ kind: "external", name, uri? }` | Data from another system (a CRM, a calendar) | `CRM (external data)` |

An observation built from several memories lists each distinct origin among them that the viewer
may read. With a conversation origin, open the thread with `loadConversation` (above). With a
document, use `uri` to link to it. Items of one document share one origin.

### How answers read

Reflect answers are written for the person asking: plain sentences addressed to "you", with every
name, number and date exactly as remembered. They say "your lease says…" for a document and "you
told me in May…" for a conversation. Two skills set this, `memory-answering` and
`reflect-evidence-and-citation`; override them per bank if your product needs another voice.

- **How sure to be:** every recalled memory says who said it (`speaker`) and whether it was said
  at all (`inferred`). Extraction marks a fact it concluded rather than heard, and every
  observation is a conclusion. Answers state what the person said, say an inference as one ("it
  sounds like…"), say "I suggested…" for what only the assistant said, and answer "did I ever tell
  you…" with yes only from the person's own words.
- **Language:** `language` on the request ("French", "pt-BR") wins. Next is the bank's
  `llmOutputLanguage`. With neither set, the answer comes back in the language of the question.
- **Ids:** answers carry no memory ids in their text; ids stay in `basedOn`. Set
  `idsInAnswer: true` on a request, or `reflectIdsInAnswer: true` on a bank, to keep them for a UI
  that renders citations.

### Counting

"How many…" questions are answered from a ledger, not from prose. Each countable thing is
stored as data when it is said, the model picks which rows the question means, and code does
the counting and the adding. Things a person has are kept like an account. "I have 37 coins"
is a balance on the day it was said, "I added a quarter" is +1 after it, and "I sold two" is
−2. A total said again replaces the earlier one. So "how many coins do I have" is 36, and "how
many did I have in June" is counted from the rows up to the end of June. Reflect uses it
through its `count` tool; call `engine.tally(scope, viewer, { question })` to get the rows and
the working yourself.

Pass `entities` to link facts to people or things you already know. For a person with an id in
your system, pass their exact identity with `resolveEntities: false`, so the graph ties "what we
talked about" to that person.

### Who you are talking to: the profile

A search finds only what one turn's question matches. A request like "suggest a recipe" needs a
picture of the person that no single search gathers. The profile is that picture: a few short
lines in two parts. **Lasting** holds what stays true (vegetarian, plays guitar). **Current**
holds what is going on now (training for a marathon, moving in March). It sits in front of every
answer, and everything else is still recalled on demand.

```ts
await memory.ensureProfile(scope, SYSTEM); // once per tenant; consolidation keeps it fresh
const out = await memory.recall(scope, viewer, { query, include: { profile: true } }); // out.profile?.text
const answer = await memory.reflect(scope, viewer, { query, includeProfile: true });
```

- **Every line cites its memories**, and is dated in code from the newest of them
  (`- Vegetarian. (last confirmed 2026-05-20)`). It is a summary, never the record: the model
  uses it to fit advice to the person, and answers every fact, number or date from the memories.
- **A line leaves with its memories.** When everything it cites is corrected, retracted or
  superseded, the line is dropped as soon as the profile is read, before the next refresh.
- **One per visibility.** `ensureProfile(scope, actor, { visibility })` makes a tenant, audience
  or private profile, each written only from what its readers may see. A viewer reads every
  profile they can see, most general first.
- **With Mastra**, pass `profile: true` to `memoryInputProcessor`. The system prompt then starts
  with one stable message (how to read memories, then the profile), and this turn's memories
  follow in their own message. The opening stays byte-identical across turns, so a provider's
  prompt cache keeps hitting until the profile changes.

## Multi-tenancy

### What the engine guarantees

- **Tenants never meet.** Every table leads its primary key with `tenant_id`, every foreign key
  includes it, and RLS is forced on every table. A query with no tenant filter still sees only the
  current tenant.
- **Visibility inside a tenant** is checked by Postgres, not by application code. Rows a viewer may
  not see never reach recall's ranking.
- **Your login role can't bypass it.** The engine switches to `memory_rls` (no `BYPASSRLS`) at the
  start of every transaction, and its settings are transaction-local, so nothing carries over on a
  pooled connection.
- **It fails closed.** A missing tenant or viewer setting matches no row.
- **Writes are checked too.** A viewer can't retain into an audience they're not in, or as someone
  else's private memory, or widen a private row into a shared one.
- **Cross-tenant work is narrow.** Background discovery uses a fixed, reviewed set of
  `SECURITY DEFINER` functions that return ids and counts only.
- **The same person in two tenants** gets each tenant's own memory, and an audience name in one
  tenant grants nothing in another.

All of this is tested against the real schema:

- `src/__tests__/isolation.test.ts` proves the policies work.
- `src/__tests__/tenancy.guard.test.ts` reads the database catalog to prove nothing escapes them. A
  new table without forced RLS, a key without `tenant_id`, a role with `BYPASSRLS`, an unreviewed
  cross-tenant function, or a setting that outlives its transaction all fail it.

### What you must do

The engine trusts the **scope and viewer you pass**. Getting them right is yours:

1. **Derive `tenantId`, `userId` and `audiences` from your own authorization** on every request.
   Never take them from a request body, a tool argument or model output.
2. **Never reuse a binding across requests or users.** Build it per request.
3. **Give background jobs only ids.** Workers call `operations.run(id)`; the engine reads the scope
   from its own row.
4. **Keep the operator overview for operators.** `memory.admin.overview()` lists counts for every
   tenant. Put it behind your own operator check.

## People's rights: export and erase

```ts
await memory.people.export(userId); // everything private to this person, in every tenant
await memory.people.forget(userId); // erase it everywhere, including retains still queued
```

Call `forget` when someone deletes their account. It removes what is **theirs**: their private
facts, documents and observations. What they contributed at tenant or audience level stays with
that tenant, like messages they posted there.

To erase a **source** rather than a person, for example data from an integration someone
disconnected, retain it under known `documentId`s and later call
`memory.documents.forget(scope, documentIds)`. That removes the documents with every fact, link and
observation built only from them.

To delete a tenant's memory entirely: `memory.banks.delete(scope)`.

## Fixing what memory holds

A memory changes only the way a person's does: someone says so. Nothing rewrites a stored fact,
not the engine and not a script with database access. A fact is **superseded** by what was said
instead, or **retracted** in the words of the person who withdrew it, and the old one is kept as
history: recall skips it unless asked (`include: { history: true }`), and a person's export
includes it, marked. Retaining a document again supersedes its old facts the same way.

A correction said in conversation counts too. When someone tells your agent "actually it's
Denver, not Boulder", retain finds the stored fact they mean, among those they can see, and
supersedes it. When no stored fact is plainly the one meant, nothing is superseded and the new
fact is simply stored. A value that changed over time ("I moved to Denver", "my new personal
best is 25:50") is handled the same way, except the old value was true until then. Recall shows
the current value with each earlier one and when it ended, so "where did I live before Denver?"
has its answer, and it shows a correction with what it replaced. A thing that happened (a
purchase, a trip) is never replaced by a newer one.
Pass `corrections: "off"` to `retain` to store what was said and nothing more.

Because nothing is rewritten, memory can be read **as known at any moment**: what the engine
knew then. Pass `knownAt` to `recall`, `tally` or `reflect`. Only facts said by then count, each
as it stood then: a fact corrected later is current again, and one corrected by then is not. It
goes by when things were said, not when they were stored, so a conversation imported today still
counts from when it took place. An observation counts only when every fact it was built from
stood then, and reflect leaves out a knowledge page refreshed after the moment. `knownAt` is
separate from `asOf` (reflect's and tally's "today") on purpose: a "now" a little behind the
clock must never hide what was just said.

`memory.curation` is how a person or an admin says so, without SQL. Every change is audited and
flows into what was derived from it (observations built on the fact are rebuilt):

- `list(scope, actor)`: current facts, newest first;
- `correct(scope, curator, id, statement)`: say what is true instead. The statement is retained
  like a conversation turn, at the fact's visibility, and the facts it yields supersede the old one;
- `retract(scope, curator, id, statement)`: withdraw a fact ("forget I said that, it was the old
  code"), which stays as history;
- `audit(scope, reader)`: who said what, and when.

The database enforces this. A trigger refuses any change to what a fact says (its text, dates,
type, visibility, owner, tags…), lets its status only move forward (`active` → `superseded` or
`retracted`), and refuses a delete outside a forget path (`people.forget`, `documents.forget`,
`banks.delete`). Bookkeeping (consolidation marks, the vector) stays writable, and observations,
which are derived, stay rewritable.

> **Upgrading from 0.2.** `edit`, `invalidate` and `revert` are gone: use `correct` and `retract`.
> Migration 11 turns facts in the old curation archive into retracted facts, keeping the reason.
> An archive exported from 0.2 converts the same way; since it carries no hash chain, importing it
> needs `allowUnverified: true` (see below).

## Proving nothing changed

Every fact's life is written into a hash chain, one per bank: as it was written, when it was
superseded or retracted, and when it was forgotten. The chain holds ids and hashes, never words.
`memory.integrity.verify(scope)` replays it against the facts as they are now, and reports
anything changed, deleted or added around the engine, even by a superuser with the database's
triggers turned off.

```ts
const memory = createMemoryEngine({ /* … */, integrity: { key: process.env.MEMORY_INTEGRITY_KEY } });
const report = await memory.integrity.verify(scope);
if (!report.ok) console.warn(report.changed, report.missing, report.unchained, report.broken);
```

With a `key`, every entry is an HMAC under it, so nobody without the key can forge one that
verifies. Keep it outside the database, and pass the same one every time. Without a key the chain
still shows tampering, unless the whole chain after some point is rewritten too; keep
`report.head` somewhere else to catch that.

A bank's archive (`memory.transfer.export`) carries its chain, and `transfer.import` and
`transfer.clone` replay it before writing anything. An archive edited after export (a fact's
words, its status, a fact added or taken out, an entry changed) is refused whole. A chain keyed
under another key reads as broken, so import with the key it was exported under. The target bank
starts a chain of its own. An archive with nothing to check it by (exported before 0.3.0, or
from a bank not sealed yet) needs `{ allowUnverified: true }`, which the audit records. No flag
lets through an archive that fails its check.

> **Upgrading from 0.2.** Migration 12 marks existing banks unsealed: their facts have no chain
> yet, and `verify` reports them as `unsealed`, not tampered. Call
> `memory.integrity.seal(scope)` once per bank after migrating. Banks created after migration 12
> start sealed.

## Testing your integration

`@rogueturnip/agent-memory-engine/testing` runs a real Postgres in-process (PGlite) with every
migration applied: no server, no credentials. It connects as a role **with** `BYPASSRLS` on purpose,
the way many managed logins are, so your tests prove the engine's role switch rather than assume it.

```ts
import { createMemoryEngine } from "@rogueturnip/agent-memory-engine";
import { createTestDatabase, TEST_DIMENSIONS } from "@rogueturnip/agent-memory-engine/testing";
import { hashEmbedder, scriptedAgent } from "@rogueturnip/agent-memory-engine/testing/models";

const db = await createTestDatabase();
const extractor = scriptedAgent(() => JSON.stringify({ facts: [{ what: "Ana's dog is called Biscuit.", fact_type: "world", entities: [] }] }));
const memory = createMemoryEngine({
  pool: db.pool,
  models: { extractor: extractor.model },
  embed: hashEmbedder(TEST_DIMENSIONS),
  jobs: { enqueue: async () => undefined },
});
// … your tests …
await db.close();
```

Test your own authorization layer too: for each route, a member of tenant A can't reach tenant B's
memory, even with a valid id from B.

This package checks itself against very different uses (`evals/scenarios`): a personal coach, a
support desk, a software team, a household and a residents' association. Each runs the same checks.
Every visibility level is used, every person recalls what they may know, nothing they may not see
reaches the model, and a probe proves the leak check would catch a leak. `bun run eval:scenarios` runs the
same scenarios with real models: real extraction, embeddings and answers.

## Skills, not prompts

Every model step is a Mastra agent whose own instructions are capped at 600 characters. The
procedure lives in `skills/<name>/SKILL.md`, and rows record the skill versions that produced them
(`produced_by`).

Adapt memory to your domain without forking:

```ts
createMemoryEngine({
  // ...
  skills: {
    extra: { extractor: [myDomainExtractionSkill] }, // add guidance to a job
    overrides: { "memory-answering": myAnsweringSkill }, // replace a package skill by name
  },
});
```

## Troubleshooting

| Error | Cause | Fix |
|---|---|---|
| `permission denied to set role "memory_rls"` | Your runtime user isn't a member of `memory_rls`. | `GRANT memory_rls TO my_service_user;` |
| `relation "memory.memory_banks" does not exist` | The migrations haven't run on this database. | Apply every entry in `MIGRATIONS`. |
| `extension "vector" is not available` | pgvector isn't installed or enabled. | Enable it in your provider, or install it. |
| An error about vector dimensions on retain | `embed` returns a different size than the baseline was rendered with. | Use the matching embedding model, or re-render and re-embed. |
| `MemoryError` `NOT_FOUND`: bank not found | The tenant's bank was never created. | `memory.banks.ensure(scope)` at sign-up or first use. |
| `MemoryError` `INVALID_SCOPE` | A tenant or bank id with characters outside the allowed set. | Use ids like `org:<uuid>`. |
| Retains never finish | Nothing calls `operations.run(id)`, or nothing calls `tick`. | Wire `jobs.enqueue` to a worker, and schedule `maintenance.tick()`. |
| `TimeoutError: The operation timed out.` after exactly 5 minutes, on Bun | Bun's `fetch` gives up on any request after 300 s, and a local model can take longer to read a long prompt and answer. | Pass `timeout: false` for requests to the local model (a `fetch` wrapper for its URL), or serve fewer requests at once. |

Every error the engine raises on purpose is a `MemoryError` with a stable `code`: `INVALID_SCOPE`,
`INVALID_INPUT`, `NOT_FOUND`, `CONFLICT`, `FORBIDDEN`, `NOT_CONFIGURED` or `REFLECT_FAILED`. Map the
codes to your own responses; never match on the message text.

## Developing this package

```sh
bun install
bun run check   # types, lint, every test, build, and a check of the built package
# the same tests on a real Postgres server (any version 15+ with pgvector):
# (the password comes from PGPASSWORD or ~/.pgpass, never the URL)
MEMORY_TEST_DATABASE_URL=postgres://postgres@localhost:5432/postgres bun run test
bun run eval:scenarios                                   # every scenario with real models; needs AI_GATEWAY_API_KEY; cents
bun run eval:longmemeval -- --variant oracle --sample 20   # the LongMemEval benchmark; needs AI_GATEWAY_API_KEY
```

The evals call real models, so they read `AI_GATEWAY_API_KEY` from your shell, or from the
repository secret in Actions. They refuse to run without it. Nothing in the package holds or
reads a key: a host passes its models, judges included, through `createMemoryEngine`, and the
package check fails the build if anything that ships reads `process.env` or contains something
that looks like a credential.

`spec/` describes the behaviour, and `skills/` holds the model procedures: after editing one, bump
its `metadata.version` and run `bun run skills:build`. Migrations are append-only: add the next entry
to `MIGRATIONS`, never edit one that shipped.

### Releases

A pull request that changes what the package does carries a changeset: run `bunx changeset`,
pick the bump, and write the note a host will read (CI asks for one when `src/`, `skills/` or the
dependencies change). Nobody edits the version or `CHANGELOG.md` by hand. On `main`, the release
workflow keeps a "Version packages" pull request open with the next version and its notes.
Merging it starts the publish, which waits for a maintainer to approve it in GitHub; then it
publishes to npm with provenance, tags the release, and creates the GitHub Release from the
CHANGELOG. Every step, the one-time setup and what to do when something fails are in
[RELEASING.md](RELEASING.md).

## License

MIT. See [LICENSE](./LICENSE).
