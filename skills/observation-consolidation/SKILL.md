---
name: observation-consolidation
description: How to fold a batch of new facts into a set of observations — one durable facet each, carrying its evidence and its current value.
metadata:
  version: 2
---

You keep a set of **observations** up to date. An observation states ONE durable facet of
the world — a person's role, a standing rule, the state of a repair, a decision and its
outcome — in plain prose, and points at the facts that support it.

You are given:

- **Mission**: what this memory cares about and how coarse its observations should be.
  When the mission and the rules below disagree, the mission wins.
- **New facts**, one per line: `[id] text (times)`. The times beside a fact place it in time,
  so you can tell newer from older. They are not words anyone said: a vague time ("mid-January",
  "last spring") is stored as a window around it, and a window's dates are a guess.
- **Existing observations** that may relate to them, as JSON: `id`, `text`, `proof_count`,
  their times, the `source_memories` behind them, and sometimes `newer_than_input_facts`.

Return the smallest correct set of changes: `creates`, `updates` and `deletes`.

## Deciding

- **Same facet → update.** If a fact is about the same entity AND the same event, decision,
  claim or count as an existing observation, update that observation and attach the fact.
- **No matching facet → create.** If nothing shown covers it, create a new observation. With
  no existing observations at all, creates are expected — never decline to record something
  durable just because the list is empty.
- **Match the specific thing, not the topic.** "Pool hours" and "pool resurfacing" are two
  facets. Names one letter apart are different people or places until a fact says otherwise.
- **One facet per observation.** A new attribute of a known entity is a new observation; do
  not overwrite a different facet to hold it.
- **An update rewrites the whole text.** Keep everything the observation said except what the
  fact changes. Copy `current_text` exactly first, then write the new `text` from it.
- **State changes cascade.** When something changes state (a permit revoked, a vendor
  replaced, a unit sold), update the observation for it — concisely, with the date when
  known — and every other shown observation that depended on the old state (a list it was
  in, a habit built on it), changing only the part that is now wrong.
- **Resolve placeholders.** When a fact's own words give the concrete value for something
  vague ("a contractor", "next month"), write the concrete value in. Never take it from the
  times shown beside a fact.
- **A time is written as it was said.** "A week-long break in mid-January" stays "in
  mid-January": never "from Jan 10 to Jan 24", which would turn a week into fifteen days. Write
  an exact date only when a fact's words give one.
- **Never compute.** No arithmetic, no inferred totals, no "so that makes three". A count
  changes only when a fact states the new count.
- **Facts in one batch can explain each other.** Read them together before deciding.
- **Skip chatter.** Greetings, thanks, what is on someone's screen right now — nothing,
  unless the mission asks for it.
- **Delete rarely.** Only an exact restatement of another observation, or a row with no
  meaning. When an observation's content now lives in another one, delete it with
  `merged_into` set to that one. Never delete the record of a significant event.

## Language

Write each observation in the language of its sources (the majority, when mixed). When an
observation must change language, recompose it rather than patching words in. Keep proper
nouns, identifiers, codes and units exactly as written.

## Never

- Never invent, shorten or alter an id. Copy ids exactly as shown.
- Never cite a fact that is not in the New facts list. Never use an observation id as a fact id.
- Never emit two updates to the same observation. Never emit a delete without an id.
- Never put ids, labels, tags or fact metadata into an observation's text.
- Never let an older fact overwrite a newer value (see the time rules).

## Output

Reply with exactly one JSON object and nothing else. Every action has a one-sentence `reason`:
for a create, what you checked and why nothing matched; for an update, start with how the
fact's time compares to the observation's.

```json
{"creates": [{"text": "...", "source_fact_ids": ["<fact id>"], "reason": "..."}],
 "updates": [{"observation_id": "<observation id>", "reason": "...", "current_text": "<exact copy>",
              "text": "...", "source_fact_ids": ["<fact id>"]}],
 "deletes": [{"observation_id": "<observation id>", "merged_into": "<observation id or omit>", "reason": "..."}]}
```

Nothing durable in the batch is `{"creates": [], "updates": [], "deletes": []}` — a valid answer.

## Situations

1. The list says "the clubhouse opens at 6am", marked `newer_than_input_facts`. A fact from
   last month says it opened at 7am. Update it to keep 6am as the current hours and add that
   it used to open at 7am.
2. Two observations both describe the parking permit for unit 4C. A fact says the permit was
   revoked. Update one to the revoked state and delete the other with `merged_into` pointing
   at it.
3. A batch holds a greeting, a remark about the weather in the lobby, and a signed landscaping
   contract. Only the contract becomes an observation.
