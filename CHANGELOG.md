# Changelog

## 0.2.0

### Minor Changes

- [#14](https://github.com/rogueturnip/agent-memory-engine/pull/14) [`e1a4f00`](https://github.com/rogueturnip/agent-memory-engine/commit/e1a4f00ae859361a8e9a64dcdcbeaf0cd5eb9f73) Thanks [@rogueturnip](https://github.com/rogueturnip)! - One new migration: `0010_tally`. Apply it before deploying this version.
  
  - **Reflect, rebuilt for small models.** Reflect gathers everything its searches found and writes
    the answer once, from that evidence. Each memory appears once, oldest first, dated and headed by
    who said it. Reflect follows the same answering rules as a one-pass answer: advice is always
    given, and a figure the person never gave is not known. The time kept for the answer is
    measured from the model's own steps, never under 20% of the limit. Before answering that something
    is not recorded, reflect reads the words the closest memories came from and answers again: a
    small extracting model keeps a statement's gist and drops its detail, and the detail is in the
    turn beside the memory. That second look runs only when it fits in the time left; if it cannot
    finish, the first answer stands.
  - **Neither speaker crowds out the other in recall.** An assistant's long replies yield many facts and
    a person's short turns few, so the assistant's could fill every result. Every prefix of recall's
    ranking now holds at least a quarter of each speaker's facts while that speaker has any left
    (bank setting `recall_speaker_min_share`, default 0.25; 0 turns it off).
  - **`between`: time gaps counted in code.** Reflect has a new tool for "how many days, weeks or
    months": the model names two found memories (or a date one of them gives, or today) and code
    counts the gap, as the ledger counts things. A date no memory gives is refused, as is the edge
    of a month-only date: "in March" says when, not how long. Small models get calendar arithmetic
    wrong when they do it.
  - **The result.** On two sets of 50 LongMemEval questions no tuning used, with a local Gemma 4 26B,
    reflect for every question scores 84–86% and 78–82%, graded by Qwen3-32B; before this release it
    scored 55–65%.
  - **A counting ledger.** A fact can carry a tally: the one countable thing it records (kind, item,
    done/planned/cancelled, amount and unit, quantity). It is written at retain and never changed.
    `engine.tally()` reads the rows as the viewer and merges repeats, such as one bookshelf bought
    and then assembled. It applies the question's dates in code. The model only picks which rows
    count: code counts and sums them, and shows its working. Reflect is offered it as a `count`
    tool when the viewer can see something countable.
  - **Who said it.** Recall labels each memory by speaker: the person, the assistant, or both for a
    summary. Answers are written from memories grouped by speaker, and consolidation never merges the
    person's words with the assistant's.
  - **Dates in code.** Recall returns the time range a question names. "The last four months" is a
    span back from today, not one day. A memory's date can say how many days before today it was.
  - **The words behind a memory.** `sourceExcerpts` quotes the turns each memory came from, by
    speaker and date, following a summary to the facts it was built from. It is off by default.
  - **`embedQuery`**: an optional query embedder, for models that mark queries apart.
  - **Migrating two databases on one server at once** no longer fails: both could find the
    `memory_rls` role missing and the second create failed. Losing that race now just means the role
    is there.
  - **Sturdier with small models.**
    - Extraction salvages facts from a partly broken reply.
    - Reflect re-asks when its final call's JSON is broken, and writes again when synthesis comes
      back empty.
  - **Evals run fully on local models**, with a re-grading script, `MEMORY_EVAL_STEP_LOG` timing
    for every model call, and options for layout, dates, source turns, the ledger and the reranker.

- [#13](https://github.com/rogueturnip/agent-memory-engine/pull/13) [`15c35a5`](https://github.com/rogueturnip/agent-memory-engine/commit/15c35a539a19408d62163094913d949020c4a850) Thanks [@rogueturnip](https://github.com/rogueturnip)! - Two new migrations: `0008_document_origin` and `0009_temporal_neighbour_index`. Apply them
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
