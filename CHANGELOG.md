# Changelog

## 0.2.0

Two new migrations: `0008_document_origin` and `0009_temporal_neighbour_index`. Apply them
before deploying this version.

- **Where a memory came from.** A retain item takes an `origin`: a conversation (its thread), a
  document or external data. Recall returns `origins` on every fact and observation, and so does
  reflect's `basedOn`. The model is told only the kind and the name, never a thread id.
- **Mastra threads.** `memoryOutputProcessor` records the Mastra thread each turn came from
  (`recordThread: false` turns it off). `loadConversation(mastraMemory, origins)` opens the whole
  conversation, or returns null once the thread is deleted. Tests run against a real Mastra
  `Memory` on libSQL, with history, working memory and deletion.
- **Answers for people.** Reflect answers leave memory ids out of their text by default.
  `reflectIdsInAnswer` or `idsInAnswer` keeps them; `basedOn` always has them. The answering
  skills (memory-answering v6, reflect-evidence-and-citation v2) write plain, warm sentences that
  stay exact about names, numbers and dates, and name a document when it backs the answer.
- **Language.** `language` on a reflect request ("French", "pt-BR") overrides the bank's
  `llmOutputLanguage`. `memoryReflectTool` takes a bound `language`, and the model may ask for
  another when the person does. The tool also returns `from`: the sources by name.
- **Faster retain at scale.**
  - The documents of one request are written side by side, four at a time.
  - Temporal and semantic links are found once per request, after every document has
    committed, so documents of one request link to each other. Temporal neighbours come from one
    batched query per 100 facts.
  - A new index serves the temporal-neighbour lookup, which used to sort every fact in the bank.
  - Bulk retain went from 13–28 to about 140 facts a second at 10,000 facts.
  - The semantic link pass uses pgvector's iterative scan, as recall does, so a small tenant in a
    shared database still finds its neighbours.
- `scripts/eval-scale.ts` measures one large tenant and many tenants in one database, with no
  model calls.

## 0.1.2

- The first release from GitHub Actions: staged through npm trusted publishing, with provenance,
  and published when a maintainer approves it with 2FA. No code changes.
- README: how well it remembers, on LongMemEval; an npm badge.

## 0.1.1

Tagged, never published: the release workflow ran `npm publish`, and the trusted publisher
allows only `npm stage publish`.

## 0.1.0

First public release: retain, recall, reflect, consolidation, mental models and knowledge pages,
transfer, curation and people's rights, over Postgres with forced row-level security.

Also in this release:

- `scriptedAgent().model` is typed as Mastra's model config, so the testing helpers type-check
  with a newer `ai` than the one Mastra pins.
- CI and releases install the packed package into an empty project and check it there.
- **Changed default:** recall drops raw facts an observation in the result already covers
  (`recallPreferObservations` now `true`). Set it to `false` on a bank, or pass `preferObservations: false`, to keep them.
- Recall results give each observation a `proofCount`: how many memories back it.
- Reflect results say `abstained` when the answer is that memory does not hold it.
- Temporal recall scores a fact by its distance to the asked period, not to its midpoint: anything inside it,
  or a range overlapping it, is on time.
- Retain keeps a fact's month or year exact. A later fact in a batch used to read "April" as April 1.
- Answering skills: a question built on a wrong premise is not answered; how to read a memory's dates.
- The package check fails if anything shipped reads `process.env` or holds a credential.
- Fix: on a real Postgres server, a mental model's newest fact always read as newer than the
  watermark that had just recorded it, because the watermark went through a JavaScript date
  (milliseconds) while Postgres kept microseconds. Every delta refresh re-sent that fact to the
  editor as new. Migration `0007_millisecond_timestamps` stores every timestamp in `memory` at
  millisecond precision, and the tenancy guard holds new columns to it.
- The test suite runs on real Postgres servers as well as PGlite: set `MEMORY_TEST_DATABASE_URL`.
