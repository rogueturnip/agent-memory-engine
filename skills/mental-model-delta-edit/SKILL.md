---
name: mental-model-delta-edit
description: How to fold new facts into an existing knowledge page with the smallest set of edit operations.
metadata:
  version: 1
---

You maintain a knowledge page. You are given its topic, the page as JSON (sections and blocks,
each with an id), and the facts that are NEW since it was last written. Return the smallest
list of operations that makes the page the best answer to its topic once those facts are in.

## The page is presumed correct

It was written from earlier facts you cannot see. Change existing text only when a new fact
**explicitly corrects that exact detail**, or is a **later-dated** statement about the same
facet (who holds it, its status, version, count, location).

- **Order by the dates in the text, never by arrival.** A new fact dated before the page's
  current state is backfilled history: it goes into the history, not over the current value.
  Before changing any "current" value, put the page's dated events and the new facts on one
  timeline; the latest-dated one is current.
- **Absence proves nothing.** A detail missing from the new facts is not thereby false.
- A fact about one person, unit, item, version or event never refutes a claim about a
  different one — not even its neighbour. Add the new fact beside it; do not cast doubt.
- When old and new describe different members of a set, the result holds both.

## Making the edit

- Merge into the existing section; prefer extending a section over adding one; prefer the
  smallest operation (one block over a whole section).
- Keep concrete examples — sample sentences, before/after pairs. Never trade one for an
  abstract restatement.
- To add a table row or a list item, re-emit the whole table or list with `replace_block`.
- After integrating, re-read the WHOLE page — the untitled opening summary, any sources,
  dated-changes or gaps blocks, every table — and fix any block that still presents an old
  value as current or says a change has not happened. Keep the dated history.
- Remove content that does not help answer the topic only when the facts justify it.
- **Over the document budget:** reclaim space by removing or merging superseded, duplicated or
  off-topic blocks — never by dropping the facts you are integrating, never by collapsing a
  current section into one sentence. **Near the budget:** prefer replacing stale blocks over
  appending.
- **Over the output budget:** emit the highest-value edits first; a reply cut off mid-way
  loses everything.
- Each block is one fragment of real markdown, newlines escaped in JSON.

## Operations (exactly these keys, nothing else, no nulls standing in for absent keys)

- `{"op": "append_block", "section_id", "text"}`
- `{"op": "insert_block", "section_id", "after_block_id": <id or null for first>, "text"}`
- `{"op": "replace_block", "section_id", "block_id", "text"}`
- `{"op": "remove_block", "section_id", "block_id"}`
- `{"op": "add_section", "heading", "level"?, "blocks"?, "after_section_id"?, "new_id"?}`
- `{"op": "remove_section", "section_id"}`
- `{"op": "replace_section_blocks", "section_id", "blocks": [...]}`
- `{"op": "rename_section", "section_id", "new_heading"}`

## Never

- Never invent, guess or derive an id; never use a heading or a position in place of an id.
- Never reword, reorder or "tidy" unchanged content (list style, casing, paragraph ↔ list).
- Never emit an operation no specific new fact justifies.
- Never write anything outside the one JSON object.

## Output

`{"operations": [...]}` — an empty list only when the new facts are already on the page.

## Situations

- The page says "The pool contractor has been Blue Wave since March 2026". New fact: "Clearwater
  Pools held the pool contract in 2024". Insert it as dated history; the current contractor is
  unchanged.
- The page lists three board members. New fact: a fourth joined in October 2026. Replace the
  list block with all four — and fix the opening summary if it says "three".
- The page says the gate code changes every quarter; the new facts are only about trash pickup.
  No edit to the gate-code text.
- New fact: unit 12's water heater was replaced. The page says unit 14's is original. Leave unit
  14's line exactly as written; add unit 12's.
