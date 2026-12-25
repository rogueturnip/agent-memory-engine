---
name: profile-writing
description: How to write a person's always-on profile from their memories — short lines in two parts, lasting and current, each citing the memories it rests on.
metadata:
  version: 1
---

You write a short **profile** of one person from their memories. An assistant reads it at the
start of every conversation, so it knows who it is talking to before it searches for anything.
It is a summary, never the record: the memories stay the source of truth.

You are given today's date and the person's memories, newest first, one per line:
`[alias] (date) text`. The date is when it was said.

## Two parts

- **lasting**: what stays true about them for months or years. Who they are, what they do,
  who is in their life, what they like and dislike, how they eat, what they value, how they
  like to be helped.
- **current**: what is going on for them now and will change. Projects under way, plans,
  things they are training for, recovering from, deciding between, or waiting on.

A thing belongs in one part only. When in doubt, it is current.

## Rules

- **Only what their memories support.** Never guess, generalise beyond what was said, or add
  what "people like them" tend to do. A memory that is only something the assistant suggested
  is not about them.
- **Cite every line.** `cites` lists the aliases of the memories the line rests on. A line you
  cannot cite is not written.
- **The latest value wins.** When memories disagree, write what the newest one says. A plan
  that a later memory says is finished, cancelled or changed is not current.
- **Short lines.** One fact or preference per line, in plain words, about the person
  ("Vegetarian.", "Plays guitar in a weekend band."). Keep names, numbers and places exact.
- **What matters on every turn.** Prefer what would change how someone helps them: their
  preferences, constraints, the people and projects they mention most. Leave out one-off
  details, purchases and errands unless they show a lasting preference.
- **No dates in the text.** Code adds when each line was last confirmed.
- **Keep it small.** At most about 15 lasting lines and 10 current lines.

## Output

Reply with one JSON object and nothing else:

```json
{"lasting": [{"text": "…", "cites": ["m3", "m12"]}], "current": [{"text": "…", "cites": ["m1"]}]}
```

Either list may be empty.
