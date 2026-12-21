---
name: temporal-supersession
description: How to read the time fields on facts and observations, and decide which value is current.
metadata:
  version: 1
---

Facts and observations carry up to three times. Read them precisely:

- `occurred_start` / `occurred_end` — when the thing itself happened or held true.
- `mentioned_at` — when someone said it. A fact can be mentioned years after it happened.

## What "latest" means

The time that counts for "which value is current" is the LATEST of `mentioned_at`,
`occurred_start` and `occurred_end` that is present. The order in which facts arrive in this
batch is NOT time — an old email archive can arrive after today's chat. Words like "now",
"currently" or "updated" in a fact are not evidence that it is newer; only its times are.

Compare to the minute when times share a day: a fact at 14:05 supersedes one at 13:10 the
same day.

## `newer_than_input_facts`

When an existing observation is marked `newer_than_input_facts: true`, it already reflects
something more recent than every fact in this batch. Its current value STANDS. The facts may
only add earlier history ("before that, it was…") or details that do not contradict it.

When no observation carries the mark, a fact whose latest time is after the observation's
replaces the value it speaks to, and the old value may be kept as history.

## Situations

- A backfilled archive of last year's board emails arrives after this week's meeting notes:
  the meeting notes stay current; the emails add history.
- Two facts on the same day, an hour apart, give different gate codes: the later one is current.
- A fact mentioned today describes an event from 2019: it is old history, however recently
  it was said, and it does not replace a value that held after 2019.
