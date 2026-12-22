# Changelog

## Unreleased

- Reflect answers leave memory ids out of their text by default: an answer is for a person.
  `reflectIdsInAnswer` (bank, tenant or global) or `idsInAnswer` on a request keeps them. The ids
  are always in `basedOn`.

## 0.1.2

- The first release from GitHub Actions: staged through npm trusted publishing, with provenance,
  and published when a maintainer approves it with 2FA. No code changes.
- README: how well it remembers, on LongMemEval; an npm badge.

## 0.1.1

Tagged, never published: the release workflow ran `npm publish`, and the trusted publisher
allows only `npm stage publish`.

## 0.1.0

First public release: retain, recall, reflect, consolidation, mental models and knowledge pages,
transfer, curation and people's rights, over Postgres with forced row-level security.

Also in this release:

- `scriptedAgent().model` is typed as Mastra's model config, so the testing helpers type-check
  with a newer `ai` than the one Mastra pins.
- CI and releases install the packed package into an empty project and check it there.
- **Changed default:** recall drops raw facts an observation in the result already covers
  (`recallPreferObservations` now `true`). Set it to `false` on a bank, or pass `preferObservations: false`, to keep them.
- Recall results give each observation a `proofCount`: how many memories back it.
- Reflect results say `abstained` when the answer is that memory does not hold it.
- Temporal recall scores a fact by its distance to the asked period, not to its midpoint: anything inside it,
  or a range overlapping it, is on time.
- Retain keeps a fact's month or year exact. A later fact in a batch used to read "April" as April 1.
- Answering skills: a question built on a wrong premise is not answered; how to read a memory's dates.
- The package check fails if anything shipped reads `process.env` or holds a credential.
- Fix: on a real Postgres server, a mental model's newest fact always read as newer than the
  watermark that had just recorded it, because the watermark went through a JavaScript date
  (milliseconds) while Postgres kept microseconds. Every delta refresh re-sent that fact to the
  editor as new. Migration `0007_millisecond_timestamps` stores every timestamp in `memory` at
  millisecond precision, and the tenancy guard holds new columns to it.
- The test suite runs on real Postgres servers as well as PGlite: set `MEMORY_TEST_DATABASE_URL`.
