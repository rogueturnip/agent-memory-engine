---
"@rogueturnip/agent-memory-engine": minor
---

A value that changed over time replaces the earlier one, which stays true until then. When someone says "I moved to Denver" or "my new personal best is 25:50", retain finds the stored earlier value they mean and supersedes it as an `updates`. Recall then shows the current value with every earlier one, oldest first, and when each ended, read from the next value's own date and never written onto the old fact. So "where did I live before Denver?" and "what was my previous best?" are answered from current memory. A thing that happened (a purchase, a trip) is never replaced. `memory-fact-extraction` is version 5 and `correction-target` version 2. Migration 14 (`0014_supersession_updates`) allows the new kind.
