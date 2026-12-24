---
"@rogueturnip/agent-memory-engine": minor
---

A hash chain over every fact. Each bank's chain records, in order, each fact as it was written, each supersession or retraction, and each fact forgotten (a tombstone that keeps the fact's hash and none of its words). `integrity.verify(scope)` replays the chain against the facts as they are now. It reports a fact changed, deleted or added around the engine (even by a superuser with triggers off) and a broken chain. Pass `integrity: { key }` and every entry is an HMAC under a key only the host holds, so none can be forged. Migration 12 (`0012_integrity_chain`) adds the chain: run `integrity.seal(scope)` once per existing bank after migrating, since until then `verify` reports its older facts as unsealed.
