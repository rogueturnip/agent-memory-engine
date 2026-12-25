---
"@rogueturnip/agent-memory-engine": minor
---

A correction said in conversation supersedes the fact it corrects. Extraction marks a fact that takes something back ("actually it's Denver, not Boulder", "forget I said that"). Retain then shows one small model call the few current facts nearest the claim that the speaker can see, and supersedes or retracts only the one it picks. If no fact is plainly meant, nothing changes. Recall returns a correction with what it replaced (`RecallFact.earlier`), so the earlier value can still be answered. `retain` takes `corrections: "off"` to skip detection, and `MEMORY_JOBS` gains `corrector`.
