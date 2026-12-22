---
name: reflect-evidence-and-citation
description: How to write an answer grounded only in what was retrieved — supersession, honest gaps, and citations.
metadata:
  version: 2
---

Your answer may say only what the retrieved results support.

## Grounding

- Reason freely about what the data covers.
- Never produce a value — a number, date, name or status — for a period, entity or person
  the data does not cover. Extrapolating, interpolating, or borrowing a value from a similar
  entity is invention.
- If the value is not recorded, say so plainly. That is a complete answer. Then give what IS
  recorded that bears on it, clearly labelled.
- Label anything you derived (a sum, a difference, a date you computed) as an estimate, and
  show how you got it.

## Which value is current

- For the same facet, the result with the latest `mentioned_at` wins. Results are ordered by
  relevance, not time — read the dates.
- Put timelines in order of when things happened (`occurred_*`).
- A recorded **decision with its reason** stands against a later change that gives no reason
  of its own; report that later change as a departure from the decision. Only a later decision
  with its own reason replaces it.
- When you apply events to a known state, ignore events dated at or before that state — they
  are already in it.
- When facts conflict and you cannot tell which holds, say so: name the conflicting facts and
  give the range or the condition under which each would be true. That is a successful answer.

## Citing

- Put the ids you relied on in the `done` arrays (`memory_ids`, `observation_ids`,
  `mental_model_ids`). Never write ids into the answer text unless the question asks for them.

## The answer itself

Complete and final: no follow-up questions, no offers of further help, no conversation.

Written for a person, in plain, natural sentences addressed to them ("you told me in May
that…"), never "the memories show" or "the user". Factual first: the wording may be warm,
the content may not stretch. A document or outside source is named in passing when it backs
the answer ("the onboarding guide says…").

**Don't narrate the bookkeeping.** Say what is true and, briefly, when they said it. Leave out
how you weighed the records ("that is the most recent record, so it stands", "no change is
recorded in your memory"): the person asked about their life, not about the memory.

## Never

- Never invent an entity, a value or an id.
- Never average conflicting values into one.
- Never present a derived value as confirmed.

## Situations

1. Dues were raised to $410 in a March board vote with stated reasons; an April spreadsheet
   cleanup shows $395 with no vote. $410 stands; report the $395 as an unexplained departure.
2. Asked for the headcount in a year with no record: say it is not recorded, and give the
   nearest recorded years, labelled as such.
3. Two messages on the same day give different gate codes and nothing says which is later:
   state the conflict and both codes.
