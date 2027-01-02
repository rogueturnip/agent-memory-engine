# Changelog

## 0.4.0

### Minor Changes

- [#36](https://github.com/rogueturnip/agent-memory-engine/pull/36) [`d410335`](https://github.com/rogueturnip/agent-memory-engine/commit/d4103356fb658a206c96b9184e7c9d980ef7d169) Thanks [@rogueturnip](https://github.com/rogueturnip)! - Counting from memory: one figure told twice in one conversation is counted once, and a thing dated by a span that reaches into the question's range ("last month", meaning all of April) is no longer cut. A "they have N" total is never counted as things they got, made or did, and a later total cannot hold more than it says. Fact extraction keeps who took part, whether something was only planned, what is still theirs, and puts a past date without a year on or before the day it was said.

### Patch Changes

- [#37](https://github.com/rogueturnip/agent-memory-engine/pull/37) [`2d3e269`](https://github.com/rogueturnip/agent-memory-engine/commit/2d3e269706b88d0c07fd995a2be12f6427ed3fdb) Thanks [@rogueturnip](https://github.com/rogueturnip)! - README: LongMemEval-S results for 0.4.0 — 81% on 80 questions (two runs), all local with Gemma 4 26B, by question type with ranges.

- [#34](https://github.com/rogueturnip/agent-memory-engine/pull/34) [`0c79e19`](https://github.com/rogueturnip/agent-memory-engine/commit/0c79e19966981acd18344adbef6c66bf924e325e) Thanks [@rogueturnip](https://github.com/rogueturnip)! - Reflect no longer goes round in circles. A call with the same tool and input as one already answered is not run again: the model is told its result is already above. After a repeat, reflect forces the first search it skipped (observations, then recall), even after a fresh knowledge page released the forced order. With nothing left to search, a second repeat ends the search and the answer is written from what was found. A small model on a hosted gateway once read the same page for every step and never reached recall, answering "no record" to half of 50 questions.

## 0.3.0

### Minor Changes

- [#18](https://github.com/rogueturnip/agent-memory-engine/pull/18) [`823393a`](https://github.com/rogueturnip/agent-memory-engine/commit/823393aab9fd1ef5e540e9dc588b30ca2ca23dbe) Thanks [@rogueturnip](https://github.com/rogueturnip)! - Facts are append-only: a memory changes only when someone says so. `curation.correct(scope, curator, id, statement)` retains what is true instead and supersedes the old fact; `curation.retract(scope, curator, id, statement)` withdraws one in the curator's words. Either way the old fact stays as history: recall skips it unless `include: { history: true }`, and a person's export includes it, marked. Retaining a document again supersedes its old facts instead of deleting them. A database trigger refuses any change to what a fact says, and any delete outside `people.forget`, `documents.forget` and `banks.delete`, for every role.
  
  **Breaking:** `curation.edit`, `curation.invalidate` and `curation.revert` are removed. Run migration 11 (`0011_append_only_facts`), which turns the old curation archive's facts into retracted facts with their reason; a 0.2 archive imports the same way.

- [#20](https://github.com/rogueturnip/agent-memory-engine/pull/20) [`a0ce2b9`](https://github.com/rogueturnip/agent-memory-engine/commit/a0ce2b9c91d75ac1b0d353813efa4e654f9c245f) Thanks [@rogueturnip](https://github.com/rogueturnip)! - A correction said in conversation supersedes the fact it corrects. Extraction marks a fact that takes something back ("actually it's Denver, not Boulder", "forget I said that"). Retain then shows one small model call the few current facts nearest the claim that the speaker can see, and supersedes or retracts only the one it picks. If no fact is plainly meant, nothing changes. Recall returns a correction with what it replaced (`RecallFact.earlier`), so the earlier value can still be answered. `retain` takes `corrections: "off"` to skip detection, and `MEMORY_JOBS` gains `corrector`.

- [#22](https://github.com/rogueturnip/agent-memory-engine/pull/22) [`c3a2f01`](https://github.com/rogueturnip/agent-memory-engine/commit/c3a2f01a924fe7cd1d3a12cf38aa660205296f69) Thanks [@rogueturnip](https://github.com/rogueturnip)! - Imports must verify. A bank's archive (version 2) carries its hash chain, and `transfer.import` and `transfer.clone` replay it before writing anything. An archive edited after export is refused whole: a fact's words, its status, a fact added or taken out, an entry changed. An archive exported before 0.3.0, or from a bank not sealed yet, has nothing to check it by and needs `allowUnverified: true`, which the audit records. `ImportResult` gains `verified`.

- [#27](https://github.com/rogueturnip/agent-memory-engine/pull/27) [`22becaa`](https://github.com/rogueturnip/agent-memory-engine/commit/22becaa5d37a16641a5c2841afe988bae4897cc3) Thanks [@rogueturnip](https://github.com/rogueturnip)! - Every memory says whether it was said or inferred. Extraction marks a fact it concluded rather than heard (`"inferred": true`), stored once in `memory_units.inferred` (migration 15), fixed like the rest of the fact and covered by the hash chain; chains written before it still verify. Recall returns `inferred` on every result, true for observations. The answering skill grades how sure to be: what the person said is stated, an inference is said as one, what only the assistant said is "I suggested", and "did I ever tell you…" is yes only from the person's own words.

- [#21](https://github.com/rogueturnip/agent-memory-engine/pull/21) [`52cab5b`](https://github.com/rogueturnip/agent-memory-engine/commit/52cab5b505897cc82bca4c2bf9c9d0a32ae71f65) Thanks [@rogueturnip](https://github.com/rogueturnip)! - A hash chain over every fact. Each bank's chain records, in order, each fact as it was written, each supersession or retraction, and each fact forgotten (a tombstone that keeps the fact's hash and none of its words). `integrity.verify(scope)` replays the chain against the facts as they are now. It reports a fact changed, deleted or added around the engine (even by a superuser with triggers off) and a broken chain. Pass `integrity: { key }` and every entry is an HMAC under a key only the host holds, so none can be forged. Migration 12 (`0012_integrity_chain`) adds the chain: run `integrity.seal(scope)` once per existing bank after migrating, since until then `verify` reports its older facts as unsealed.

- [#24](https://github.com/rogueturnip/agent-memory-engine/pull/24) [`e17d165`](https://github.com/rogueturnip/agent-memory-engine/commit/e17d165431e65ce56e575c9fa3574bf1159b90f0) Thanks [@rogueturnip](https://github.com/rogueturnip)! - Memory as known at any moment. `knownAt` on `recall`, `tally` and `reflect` reads memory as it stood then: only facts said by then, each as it stood then. A fact corrected later is current again; one corrected by then is not. It goes by when things were said, not when they were stored, so a conversation imported today counts from when it took place. An observation counts only when every fact it was built from stood then, and reflect leaves out a knowledge page refreshed after the moment. `asOf` keeps meaning "today" for relative dates and never hides anything. Migration 13 (`0013_supersession_said_at`) records when each supersession was said.

- [#23](https://github.com/rogueturnip/agent-memory-engine/pull/23) [`68cb71b`](https://github.com/rogueturnip/agent-memory-engine/commit/68cb71b47477bbfc0d0bfe1bef914287ea17f8e1) Thanks [@rogueturnip](https://github.com/rogueturnip)! - The ledger counts what a person has. A stated total ("I have 37 coins") is stored as a balance as of its day, and a holding given by its parts as one balance per part. A thing no longer theirs (sold, given away, lost) is stored as `out`. `engine.tally`, and reflect's `count` tool, work out how many they have: the latest balance of each thing, plus what was added after it, minus what left. A total said again replaces the earlier one. For a question about a time ("how many did I have in June") the rows before it are kept, marked, so the balance carries forward. `memory-fact-extraction` is version 4. Facts stored before it have no balances: re-retain a conversation to count from its totals.

- [#31](https://github.com/rogueturnip/agent-memory-engine/pull/31) [`bcf0783`](https://github.com/rogueturnip/agent-memory-engine/commit/bcf07833e12c638e724feee7ae1e39cc5a5e62de) Thanks [@rogueturnip](https://github.com/rogueturnip)! - A built-in local embedder: `localEmbedder()` from `@rogueturnip/agent-memory-engine/embedders/local` runs EmbeddingGemma-300M in your process with transformers.js, with no key, no model server and no per-call cost, so the engine runs on serverless hosts with no hosted embedding API. At full precision (the default) its vectors are the same as Ollama's `embeddinggemma`, which every published local result used; `q8` and `q4` are smaller. `@huggingface/transformers` is an optional peer dependency.

- [#17](https://github.com/rogueturnip/agent-memory-engine/pull/17) [`f3e03b0`](https://github.com/rogueturnip/agent-memory-engine/commit/f3e03b033f6a36d69bb039e120d045f5dc7dedf7) Thanks [@rogueturnip](https://github.com/rogueturnip)! - Reflect writes its final answer as plain text, not inside a tool call's JSON arguments.
  
  - A small local model sometimes broke those arguments (a stray brace, a zero byte), so the provider refused the call and the answer cost a re-ask. Plain text has nothing to break.
  - Citations come from the ids written in the answer (`[f3]`), on every path, synthesis included.
  - Whether the answer was found comes from its last line, `ANSWER FOUND: yes` or `no`. With no such line, `answer_ready`'s flag stands.
  - A knowledge page is written as markdown, one section per heading. It is no longer asked for as JSON sections.
  - The `directive_compliance` note is gone. Nothing read it.
  - Skills `answer-as-document`, `directive-compliance` and `reflect-evidence-and-citation` are updated.

- [#25](https://github.com/rogueturnip/agent-memory-engine/pull/25) [`0dc855c`](https://github.com/rogueturnip/agent-memory-engine/commit/0dc855ca0605df1d0f2b92e771cd808e1f7940f4) Thanks [@rogueturnip](https://github.com/rogueturnip)! - A value that changed over time replaces the earlier one, which stays true until then. When someone says "I moved to Denver" or "my new personal best is 25:50", retain finds the stored earlier value they mean and supersedes it as an `updates`. Recall then shows the current value with every earlier one, oldest first, and when each ended, read from the next value's own date and never written onto the old fact. So "where did I live before Denver?" and "what was my previous best?" are answered from current memory. A thing that happened (a purchase, a trip) is never replaced. `memory-fact-extraction` is version 5 and `correction-target` version 2. Migration 14 (`0014_supersession_updates`) allows the new kind.

### Patch Changes

- [#26](https://github.com/rogueturnip/agent-memory-engine/pull/26) [`df54c62`](https://github.com/rogueturnip/agent-memory-engine/commit/df54c625113244e3e197bf9bf0b9845549989825) Thanks [@rogueturnip](https://github.com/rogueturnip)! - The words a memory came from now show its detail wherever it sits in a long turn. Before answering "not recorded", reflect quotes the turn each found memory came from. It now quotes up to 2,000 characters of that turn, and a longer turn from the stretch the question and the memory point at, instead of its first 600 characters. A name or figure deep in a long answer or a pasted article was cut off before. `sourceExcerpts` takes `query` and `sourceTurnChars`.

- [#28](https://github.com/rogueturnip/agent-memory-engine/pull/28) [`0146d2d`](https://github.com/rogueturnip/agent-memory-engine/commit/0146d2d1bb9cf2a4074e39a04890cb612aad34e4) Thanks [@rogueturnip](https://github.com/rogueturnip)! - A vague time stays vague in an observation. Consolidation wrote the window a vague time is stored as ("mid-January" as Jan 10 to Jan 24) into an observation's text as exact dates, and an answer then counted a week-long break as fifteen days. The consolidation skill (v2) now says the times shown beside a fact only place it in time: a time is written as it was said, and a placeholder is resolved only from a fact's own words.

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
