---
"@rogueturnip/agent-memory-engine": minor
---

Memory as known at any moment. `knownAt` on `recall`, `tally` and `reflect` reads memory as it stood then: only facts said by then, each as it stood then. A fact corrected later is current again; one corrected by then is not. It goes by when things were said, not when they were stored, so a conversation imported today counts from when it took place. An observation counts only when every fact it was built from stood then, and reflect leaves out a knowledge page refreshed after the moment. `asOf` keeps meaning "today" for relative dates and never hides anything. Migration 13 (`0013_supersession_said_at`) records when each supersession was said.
