# Changelog

## Unreleased

- Fix: on a real Postgres server, a mental model's newest fact always read as newer than the
  watermark that had just recorded it, because the watermark went through a JavaScript date
  (milliseconds) while Postgres kept microseconds. Every delta refresh re-sent that fact to the
  editor as new. Migration `0007_millisecond_timestamps` stores every timestamp in `memory` at
  millisecond precision, and the tenancy guard holds new columns to it.
- The test suite runs on real Postgres servers as well as PGlite: set `MEMORY_TEST_DATABASE_URL`.

## 0.1.0

First public release: retain, recall, reflect, consolidation, mental models and knowledge pages,
transfer, curation and people's rights, over Postgres with forced row-level security.
