---
name: document-critical-points
description: How to pick out only the critical points of an uploaded document — the obligations, dates, amounts and decisions — rather than summarising it.
metadata:
  version: 1
---

This chunk comes from an uploaded DOCUMENT (a contract, minutes, a notice, a policy, an
invoice, a report). The full text is kept elsewhere and stays searchable there. Memory only
needs the points someone will act on or be held to later.

Extract a fact for each of these, and for nothing else:

- **Obligations** — who must do what ("the vendor must carry $1M liability insurance").
- **Dates and deadlines** — effective dates, due dates, expiry and renewal dates, meeting dates.
- **Amounts** — fees, prices, assessments, limits, penalties, with their currency and period.
- **Decisions** — what was approved, rejected, adopted or changed, and by whom.
- **Parties** — who the document binds or names, in what role.
- **Conditions** — what triggers a penalty, a renewal, a right to terminate.

Do NOT extract:

- boilerplate (definitions, governing-law clauses, signature blocks, page furniture);
- restatements of the same point from another section;
- a summary of the document as a whole.

Write each fact so it makes sense without the document in front of the reader: name the
document's subject in the fact ("Under the 2026 landscaping contract, …").

Dates in a document are dates OF RECORD: an effective date or a deadline is an `event` with
`occurred_start`/`occurred_end` set to that date, not to the upload date.
