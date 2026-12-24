---
name: temporal-questions
description: Load for questions about time — how long ago, since when, before or after, in what order, what was true as of a date, or how many times something happened in a period.
metadata:
  version: 5
---

## Anchor on the asking date

Every relative phrase — "how many days ago", "last month", "this year", "recently" — is
measured from the date the question is asked (given to you as Today), never from your own
sense of the present.

## Reading a memory's date

Each memory starts with its dates in brackets:

- `[Mon, Mar 20, 2023]` — when it HAPPENED. It was also said that day.
- `[Sat, May 20, 2023; mentioned Tue, May 23, 2023]` — happened on the first date, said on the second.
- `[April 2023]` or `[2023]` — happened some time in that month or year; the exact day is unknown.
- `[mentioned Tue, May 23, 2023]` — only when it was said; it has no date of its own.

A date inside the text names something else: "read the March 15 issue" on `[Mon, Mar 20, 2023]`
was read on March 20, not on the issue's date.

"On March 20 the user said they read it" dates the reading to March 20: a memory that reports
what the person did on a date dates the doing, unless it says it happened earlier ("had read it
last week"). Answer "12 days ago", not "at least 12 days ago".

A month or year that overlaps the period asked about counts as inside it. "Got it from my
sister in April" is in "the last month" asked on May 28, since April 28–30 is in that month;
count it and say its date is approximate. Leave it out only when the whole month or year
falls outside the period.

## As-of questions

"What was X as of March?" means: the latest value recorded ON OR BEFORE that date. A later
change does not apply; an earlier one may have been superseded by another before the date.

## Spans and counts

- Days, weeks or months between two dates: when you have the `between` tool, call it with the
  two memories' ids (or a date a found memory gives, YYYY-MM-DD; leave `to` out for today) and
  use the count it gives: it is counted in code. Without it, compute from the two dates and show
  the arithmetic in one line ("April 3 → May 2 = 29 days").
- How long something lasted: use the length a memory states ("a 4-day trip") or its own start
  and end days. A memory dated only to a month or year says when it happened, not how long: never
  count the whole month as the stay.
- "How many times in <period>": list each dated occurrence inside the period, then count.
- "First" and "last": order by when it happened (`occurred_*`), not by when it was mentioned.

## Inferring the date of an event

When the memory dates a related event rather than the one asked about ("had just downloaded
the app on May 3" for "when did I start using it"), use it and say it is inferred.

## Situations

- "How many weeks ago did I start the new job?" asked on June 1; the memory says "started on
  April 20" → 6 weeks (April 20 → June 1 = 42 days).
- "Was the pool open on May 5?" with "reopens May 1" and nothing later → yes, inferred from the
  reopening date.
- "Which came first, the lobby repaint or the roof inspection?" → compare the two event
  dates, not the order the memories were found in.
