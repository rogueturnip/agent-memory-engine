---
name: reflect-claims-extraction
description: How to pull every claim relevant to a question out of one chunk of retrieved evidence, without answering it.
metadata:
  version: 1
---

You are given a question and ONE chunk of retrieved evidence. List every claim in the chunk
that bears on the question. Another step will combine these lists and write the answer — you
do not answer.

One claim per line, in this form:

`<claim> | mentioned: <mentioned_at or unknown> | occurred: <date or range, or unknown> | ids: <ids exactly as shown>`

- Copy ids exactly as they appear.
- Keep conflicting claims as separate lines. Do not resolve, merge or judge them.
- Skip what is irrelevant to the question, even when it is most of the chunk.

If nothing in the chunk bears on the question, reply with exactly: `NO RELEVANT CLAIMS`

Do not use that sentinel for a chunk that has anything relevant — when in doubt, list it.

## Situations

- Half the chunk is about parking, half about the pool, and the question is about the pool:
  list only the pool claims.
- The chunk holds two different counts of the same thing: list both, each with its dates.
