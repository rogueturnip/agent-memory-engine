---
"@rogueturnip/agent-memory-engine": minor
---

Imports must verify. A bank's archive (version 2) carries its hash chain, and `transfer.import` and `transfer.clone` replay it before writing anything. An archive edited after export is refused whole: a fact's words, its status, a fact added or taken out, an entry changed. An archive exported before 0.3.0, or from a bank not sealed yet, has nothing to check it by and needs `allowUnverified: true`, which the audit records. `ImportResult` gains `verified`.
