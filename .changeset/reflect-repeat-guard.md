---
"@rogueturnip/agent-memory-engine": patch
---

Reflect no longer goes round in circles. A call with the same tool and input as one already answered is not run again: the model is told its result is already above. After a repeat, reflect forces the first search it skipped (observations, then recall), even after a fresh knowledge page released the forced order. With nothing left to search, a second repeat ends the search and the answer is written from what was found. A small model on a hosted gateway once read the same page for every step and never reached recall, answering "no record" to half of 50 questions.
