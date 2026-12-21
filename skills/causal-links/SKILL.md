---
name: causal-links
description: How to record that one extracted fact happened because of another fact from the same chunk.
metadata:
  version: 1
---

While extracting facts, notice when one fact is the direct consequence of another one in
the same answer — a leak caused the ceiling repair, a missed payment caused the late fee,
a vote caused the policy change.

Record it on the LATER fact, pointing back at the cause:

```json
"causal_relations": [{"target_index": 0, "relation_type": "caused_by"}]
```

Rules:

- `target_index` is the position (counting from 0) of the cause in your own `facts` array,
  and it must be LOWER than the position of the fact you are writing. Never point forward
  and never at the fact itself.
- At most two causes per fact. Pick the most direct ones.
- Only `caused_by`. Do not use any other relation name.
- Only when the text says or clearly implies the cause. Two things that merely happened
  close together are not cause and effect.
- No cause → leave `causal_relations` as `[]`.
