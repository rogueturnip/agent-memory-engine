---
"@rogueturnip/agent-memory-engine": minor
---

An always-on profile. `ensureProfile(scope, actor, { visibility })` keeps a short picture of the person: lasting traits and preferences, and what is going on for them now. Consolidation keeps it fresh. Recall returns it with `include: { profile: true }`, reflect puts it before the question with `includeProfile: true`, and `memoryInputProcessor(binding, { profile: true })` sends it in a stable system message ahead of each turn's memories, so the prompt prefix stays cacheable. Every line cites the memories it rests on and is dated from them in code. A line leaves as soon as everything it cites is superseded, retracted or out of the reader's sight. The profile is a mental model with a reserved id per visibility, written only from what its readers may see. `refreshProfile` rewrites it now, and `MEMORY_JOBS` gains `profiler` (skill `profile-writing`).
