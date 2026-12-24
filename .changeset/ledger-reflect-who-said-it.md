---
"@rogueturnip/agent-memory-engine": minor
---

One new migration: `0010_tally`. Apply it before deploying this version.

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
