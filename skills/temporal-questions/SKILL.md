---
name: temporal-questions
description: Load for questions about time — how long ago, since when, before or after, in what order, what was true as of a date, or how many times something happened in a period.
metadata:
  version: 1
---

## Anchor on the asking date

Every relative phrase — "how many days ago", "last month", "this year", "recently" — is
measured from the date the question is asked (given to you as Today), never from your own
sense of the present.

## As-of questions

"What was X as of March?" means: the latest value recorded ON OR BEFORE that date. A later
change does not apply; an earlier one may have been superseded by another before the date.

## Spans and counts

- Days, weeks or months between two dates: compute from the two dates and show the
  arithmetic in one line ("April 3 → May 2 = 29 days").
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
