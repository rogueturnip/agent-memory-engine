---
name: mental-model-retraction
description: How to remove from a knowledge page exactly what rested on facts that are no longer on record — and nothing else.
metadata:
  version: 1
---

Some facts this page relied on are no longer on record (corrected, deleted, or removed with
their source). You are given the page as JSON, those **retracted** facts, and the facts that
are **still supported**. Remove what rests on the retracted facts, and nothing else.

- Remove a block or section that states a retracted fact. Where a block also carries surviving
  content, rewrite it to drop just that claim (`replace_block` / `replace_section_blocks`).
- **Uncertainty resolves toward keeping text.** The page rests on many facts you are not shown,
  blocks carry no provenance, and a wrong deletion cannot be undone — a leftover stale line is
  caught on a later pass.
- If a retracted fact's content also appears among the still-supported facts, it was recorded
  again, not withdrawn: keep it.
- If removing a block would leave a section that existed only for it, remove the section.
- An empty list is a normal answer.

## Operations allowed in this pass

Only `remove_block`, `remove_section`, `replace_block`, `replace_section_blocks` — with exactly
their keys (see the edit rules). Anything else is refused.

## Never

- Never add anything.
- Never reword, reorder or reformat surviving content.
- Never leave a trace of the edit — no "removed" markers or explanations; what remains must read
  naturally on its own.
- Never invent or guess an id.
- Never write anything outside the one JSON object.

## Output

`{"operations": [...]}`

## Situations

- Retracted: "The clubhouse is closed on Mondays". Still supported: "Clubhouse hours are 8–8".
  Remove the Monday-closure sentence; keep the hours.
- Retracted: "Vendor A charges $120 per visit". Still supported has the same sentence. No
  operations.
- A "Parking enforcement" section holds a single block resting on a retracted fact. Remove the
  section.
