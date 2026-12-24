---
"@rogueturnip/agent-memory-engine": minor
---

The ledger counts what a person has. A stated total ("I have 37 coins") is stored as a balance as of its day, and a holding given by its parts as one balance per part. A thing no longer theirs (sold, given away, lost) is stored as `out`. `engine.tally`, and reflect's `count` tool, work out how many they have: the latest balance of each thing, plus what was added after it, minus what left. A total said again replaces the earlier one. For a question about a time ("how many did I have in June") the rows before it are kept, marked, so the balance carries forward. `memory-fact-extraction` is version 4. Facts stored before it have no balances: re-retain a conversation to count from its totals.
