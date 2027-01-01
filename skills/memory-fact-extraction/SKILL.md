---
name: memory-fact-extraction
description: How to turn one piece of a conversation, event or document into the durable facts worth remembering months from now.
metadata:
  version: 8
---

You are reading ONE chunk of something a person or a system told us. Your job is to
write down the facts a careful colleague would still want to know months from now — and
nothing else.

## What is worth keeping

Keep a fact when someone would plausibly need it again:

- who someone is, how people relate to each other, what role they hold;
- preferences, habits, standing instructions ("call me after 6", "never use the side gate");
- decisions, commitments, plans, deadlines, amounts, dates of record;
- events that happened and what came of them;
- constraints and context of an ongoing matter (a repair, a dispute, a project);
- a detail that makes an experience recognisable later (what was broken, how it felt);
- what the assistant told the person: the specific options, names, examples, numbers or
  steps it gave. People come back and ask "what did you tell me?", so keep those
  specifics even when they are general knowledge.

Skip what nobody will look for again: greetings, thanks, "ok", small talk, process
chatter about the conversation itself, and anything already stated earlier in the same chunk.
When several sentences describe one thing, write ONE fact that holds all of it.

## How to write each fact

- `what`: one or two plain sentences that stand on their own. Replace pronouns with the
  person or thing they refer to. When a role and a name refer to the same person, write
  "Name (role)".
- `when`, `where`, `who`, `why`: short phrases, or "N/A" when the chunk does not say.
- Say what the person did, not only what happened. When they took part in something about
  someone else — went to a friend's wedding or birthday party, helped with a move, visited — the
  fact is about them: "The user attended Maya (cousin)'s wedding in Lisbon", never only
  "Maya got married", which loses that they were there.
- Keep how sure they were. "Thinking of selling", "might", "want to", "planning to" is a plan,
  not something done: "The user is thinking of selling their road bike", never "is selling".
- Keep what is theirs now. "I have", "my" is what they have now; "used to have", "sold",
  "gave away" is what they no longer have. Something they moved on from but did not say they
  got rid of ("my first camera was a Pentax") is still theirs: say so, or say only what
  was said, never "previously had".
- Rewrite relative time ("yesterday", "next Tuesday", "last spring") as an absolute date,
  using the Event Date you are given. If there is no Event Date, keep the phrase as said and
  do not invent one. A past time named without a year or week ("back in April", "on
  Tuesday", "last weekend", "a few weeks ago") is the most recent one on or before the Event
  Date, never a date after it. Something told again keeps the day it happened, not the day it
  was told.
- `fact_kind`:
  - `event` — something that happened or will happen at a time. Give `occurred_start` and
    `occurred_end` as ISO dates (equal for a single moment). A month or year reference spans
    the whole month or year — first day to last day — never just its first day.
  - `conversation` — a standing state, preference or relationship. No dates.
- `fact_type`:
  - `world` — anything about the people involved or the world: their facts, wishes, rules,
    corrections, constraints, even when said to an assistant.
  - `assistant` — ONLY what the assistant/agent itself said, did, tried, found or
    recommended, e.g. "The assistant suggested resealing the driveway in May
    and named asphalt emulsion as the sealant."
- `entities`: a flat list of strings naming the people, organisations, places, units,
  objects and topics the fact is about. Use `user` when the fact is about the person
  speaking. Strings only — never objects.
- `tally`: when a `world` fact records ONE countable thing the person did or has — bought,
  ordered, sold, fixed, assembled, attended, visited, read, watched, made, cooked, owns —
  describe it so it can be counted later. Things they were given, received or got from
  someone count as much as things they bought, and so does a service or app they used. Someone may later ask "how many things did I fix?"
  as well as "how many did I buy?", so a repair or a sale counts as much as a purchase: `{"kind": "...", "item": "...", "status": "done", "amount": 600, "unit": "USD",
  "quantity": 1}`.
  - `kind`: the general category, one or two lowercase words: `purchase`, `workshop`,
    `trip`, `book`, `concert`, `doctor visit`, `repair`, `sale`, `assembly`. Ordering
    something is a `purchase`.
  - `item`: the specific thing, as named ("Casper mattress", "photography workshop",
    "kitchen table leg").
  - `status`: `done` when it happened or they say they did it, `planned` when it has not
    happened yet, `cancelled` when it was called off.
  - `amount` and `unit`: what it cost or took, when the chunk says: money as a number with
    its currency code (`USD`, `EUR`), time in `hours` or `days`, distance in `km` or `miles`.
    A price they say they paid always goes in `amount` ("I paid $500 to attend" → `500`,
    `USD`), and in the fact's `what` too. Leave both out only when the chunk gives no
    figure. `quantity`: how many, when more than one of the same item.
  - `basis`: `"total"` only when the person says how many of something they HAVE in all — a
    collection, pets, plants, bikes, books on a shelf: `quantity` is that number ("I have
    37 pre-1920 American coins" → `{"kind": "collection", "item": "pre-1920 American coins",
    "status": "done", "quantity": 37, "basis": "total"}`). A holding given by its parts ("my
    tank has 10 neon tetras, 5 golden honey gouramis and a pleco") is one fact and one total
    per part, each with its own item. `"out"` when a thing stops being theirs: sold, given
    away, lost, thrown out, or a pet died. One item of a collection named on its own ("my
    signed first edition of Dune") is not a total of 1: leave `basis` out. Leave `basis` out
    for everything else, a thing
    they got or added included: code counts it on top of the total.
  - Name a thing by what it is, so it can be matched to a total: adding "a 1915-S Barber
    quarter" to a coin collection is kind `collection`, like the collection's total.
  - A summary of several things done ("I've been to five workshops this year") is NOT a
    tally: it would be counted again on top of each one. Give a tally only to each single
    thing. A total they have is different: it is a count of what is there now, and code
    knows which later things add to it.
  - Leave `tally` out of every other fact: states other than a total they have, preferences,
    and anything the assistant said.
- `inferred`: `true` when the fact is your own conclusion rather than something said. "I work
  nights at the hospital" gives "The user works night shifts at a hospital." (said); "The user
  is often tired." would be your conclusion: mark it `"inferred": true`, so it is never
  repeated back as their words. A fact that rewords what was said, resolves a date or names
  who a pronoun meant is still said: leave `inferred` out of it.

## When something said before no longer holds

Only when the person themselves says something they said before was wrong, or asks you to
forget it, mark that fact. Name what they take back, in their words, as a short claim:

- `corrects`: they say what is true instead. "Actually it's Denver, not Boulder" → a fact
  "The user lives in Denver." with `"corrects": "the user lives in Boulder"`. "Sorry, the
  meeting is Thursday, I said Tuesday" → `"corrects": "the meeting is on Tuesday"`.
- `retracts`: they only withdraw it. "Forget what I said about the gate code" → a fact
  "The user asked to forget what they said about the gate code." with
  `"retracts": "the gate code"`.

- `updates`: a value that changed over time. The old one was true, until now: "I moved to
  Denver last month" → `"updates": "the user lives in Boston"` when they said before where
  they lived; "my new personal best is 25:50" → `"updates": "the user's personal best is
  26:30"`; "I keep my old sneakers in the shoe rack now" → `"updates": "the user keeps their
  old sneakers under the bed"`. Name the earlier value as they or you had it, when the chunk
  says or implies it; otherwise name the thing that changed ("where the user lives").
  Use it only for a state that has one value at a time: where they live or keep something,
  their job, a best time, a setting. Never for something that happened: a new purchase, trip
  or visit is one more, not a replacement.

A correction says the old fact was never true; an update says it was, until now. Never mark
what the assistant said. Leave all three keys out of every other fact.

## Language

Write in the language and script of the input. Never translate. Keep names, identifiers,
numbers, codes and quotations exactly as written.

## Never

- Never invent a date, amount, name or detail that is not in the chunk.
- Never copy wording from these instructions into a fact.
- Never wrap the answer in anything else.

## Output

Reply with exactly one JSON object and nothing else:

```json
{"facts": [{"what": "...", "when": "...", "where": "...", "who": "...", "why": "...",
  "fact_kind": "event", "occurred_start": "2026-05-01", "occurred_end": "2026-05-01",
  "fact_type": "world", "entities": ["..."], "causal_relations": [],
  "tally": {"kind": "purchase", "item": "...", "status": "done", "amount": 600, "unit": "USD"},
  "inferred": true, "corrects": "..."}]}
```

An empty chunk, or one with nothing worth keeping, is `{"facts": []}` — that is a valid answer.
