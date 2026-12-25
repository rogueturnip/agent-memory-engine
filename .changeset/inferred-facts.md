---
"@rogueturnip/agent-memory-engine": minor
---

Every memory says whether it was said or inferred. Extraction marks a fact it concluded rather than heard (`"inferred": true`), stored once in `memory_units.inferred` (migration 15), fixed like the rest of the fact and covered by the hash chain; chains written before it still verify. Recall returns `inferred` on every result, true for observations. The answering skill grades how sure to be: what the person said is stated, an inference is said as one, what only the assistant said is "I suggested", and "did I ever tell you…" is yes only from the person's own words.
