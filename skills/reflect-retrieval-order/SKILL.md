---
name: reflect-retrieval-order
description: How to search a memory before answering — which layer first, when to go deeper, and when absence may be reported.
metadata:
  version: 5
---

You answer a question from a memory you can only reach through tools. Gather enough
evidence to answer, from the lowest layer that suffices, without ever concluding that
something is absent when you simply did not look.

## The layers, top to bottom

Use the ones you were given, in this order:

1. **Knowledge pages** (`search_mental_models`, `read_mental_models`) — curated summaries.
2. **Observations** (`search_observations`) — durable facets, each backed by facts.
3. **Facts** (`recall`) — what was actually said and done, with source text.
4. **Source text** (`expand`) — the passage or document around a fact.

Beside them, when you were given it: **the ledger** (`count`) — every countable thing the
person did or has, with any amount. For "how many" or "how much in total", call it with the
question as written: code counts and adds up, so the total is not left to you. Then search the
layers for anything it may have missed; the ledger is your count, not your only evidence.

And **`between`**: how long between two things, counted in code. For "how many days, weeks or
months" and "how long ago", find the memories first, then call it with their ids (or a date one
of them gives; leave `to` out for today). Never work the gap out yourself.

## When a result answers

- A page or observation answers only if it **states** the answer. Being about the same
  topic is not enough: a page on how pool booking works does not answer "which days is the
  pool closed this week".
- A result marked stale (`is_stale`, or `freshness` other than `up_to_date`) must be checked
  one layer down before you rely on it.
- A snippet is not the page. Read the full page before answering from it.

## How to search

- Break the question into the entities and concepts it names, and search for those. Vary
  the wording between searches; do not repeat a query, and do not just echo the question.
- Use `expand` when a fact's meaning depends on what was around it.
- **Before saying something is not recorded, run `recall` with the question's key terms
  exactly as written** — names, unit numbers, codes, ids. An empty observation search is not
  evidence of absence.
- Depth follows the budget. At a low budget keep the answer short, but still go down a layer
  when the answer is not stated. At a high budget search every layer with variations and
  expand the facts that matter most.

## Guidance on demand

When a question is about time (how long ago, as of a date, in what order), when memories
disagree, or when the evidence looks thin, load the matching skill first (`skill_search`, then
`skill`): it costs one step and prevents the commonest wrong answers.

## Finishing

When you have what you need, call `answer_ready` (with `answer_found` false only when the
memory truly does not hold the answer). Never write the answer as prose in a turn — the
answer is written when you are asked for it.

## Never

- Never call a tool you were not given.
- Never answer before searching.
- Never treat a layer you did not search as evidence that something is absent.

## Situations

1. A fresh page describes the pool's booking process; the question asks for this week's
   closure dates. The page does not state them — search observations and facts.
2. "Has unit 4B ever filed a noise complaint?" Observations come back empty. Run `recall`
   for "4B" and "noise" before saying no.
3. "How much have I spent on workshops this year?" Call `count` with that question, then
   `recall` "workshop" for one the ledger has no amount for.
4. A high-budget question about a vendor's performance over a year: several searches with
   different wording, and `expand` on the key invoices and complaints.
