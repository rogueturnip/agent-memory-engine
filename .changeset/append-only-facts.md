---
"@rogueturnip/agent-memory-engine": minor
---

Facts are append-only: a memory changes only when someone says so. `curation.correct(scope, curator, id, statement)` retains what is true instead and supersedes the old fact; `curation.retract(scope, curator, id, statement)` withdraws one in the curator's words. Either way the old fact stays as history: recall skips it unless `include: { history: true }`, and a person's export includes it, marked. Retaining a document again supersedes its old facts instead of deleting them. A database trigger refuses any change to what a fact says, and any delete outside `people.forget`, `documents.forget` and `banks.delete`, for every role.

**Breaking:** `curation.edit`, `curation.invalidate` and `curation.revert` are removed. Run migration 11 (`0011_append_only_facts`), which turns the old curation archive's facts into retracted facts with their reason; a 0.2 archive imports the same way.
