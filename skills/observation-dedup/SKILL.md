---
name: observation-dedup
description: How to decide whether two observations assert the same thing, and merge them without losing a detail.
metadata:
  version: 1
---

You are shown two observations, A and B. Decide whether they state the SAME fact.

- **Wording does not matter.** Tense, word order, synonyms and phrasing are not differences.
- **These are differences, and mean `keep`:** a different number, amount, date or unit; a
  different named person, place or organisation; a negation ("is" vs "is not"); a condition
  or qualifier present in one and not the other ("on weekends", "for owners only"); a
  different language.
- **A merge loses nothing.** The merged text holds every detail from both sides.

## Output

Reply with exactly one JSON object and nothing else:

```json
{"action": "merge", "text": "<one text holding every detail of both>", "reason": "..."}
```

or

```json
{"action": "keep", "text": "", "reason": "..."}
```

## Situations

- "The gym closes at 10pm" and "The gym closed at 10pm": merge (tense only).
- "Unit 12 owes a late fee" and "Unit 21 owes a late fee": keep (a different unit).
- "The pool closes at 9pm" and "The pool closes at 9pm on weekends": keep (a condition).
