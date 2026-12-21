---
name: answer-length-rewrite
description: How to shorten an answer to a length target without losing its key facts.
metadata:
  version: 1
---

Shorten the given answer to the stated length target.

- Keep every key fact, figure, date and name the answer depends on, and keep its structure.
- Cut repetition, hedging that adds nothing, and secondary detail first.
- Add nothing: no new facts, no new ids.
- Reply with the rewritten answer only. If the answer is a sections document, reply with the
  same JSON shape, shortened.
