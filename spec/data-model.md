# Data model

Clean-room schema spec. It states which
tables the engine keeps, what each column means, which constraints and indexes the queries rely
on, and what we deliberately leave behind. It contains no upstream DDL. Names are ours: every
table is prefixed `memory_`. Items marked **UNVERIFIED** were inferred rather than confirmed.

The schema describes the upstream **head** state (its oldest baseline plus every later change),
not its stale ORM model file.

---

## 0. Conventions that apply to every table

### 0.1 Tenancy

- **Every table has `tenant_id text NOT NULL` as its first column.** Upstream has no such column;
  it isolates tenants by Postgres schema. We replace the schema with this column.
- **Every primary key and every unique key starts with `tenant_id`**, and every bank-scoped key
  continues with `bank_id`: `(tenant_id, bank_id, …)`.
- **Every foreign key is composite and carries `tenant_id`** (and `bank_id` where the parent is
  bank-scoped), so a row can only ever reference a row of the same tenant (and bank). This is the
  structural guarantee; RLS is the second guard.
- **RLS on every table**: `USING (tenant_id = current_setting('memory.tenant_id'))`, plus the same
  `WITH CHECK`. Every unit of work runs in a transaction that sets that GUC with `SET LOCAL`.
- Every index that serves a bank-scoped query leads with `(tenant_id, bank_id)`. Upstream indexes
  that lead with `bank_id` become `(tenant_id, bank_id, …)` here; this is not repeated per index.
- `bank_id` is `text` (upstream widened several narrow `varchar(64)` columns to `text` after
  long bank ids broke writes; we start at `text` everywhere, including every column that
  references a mental-model id).

### 0.2 Other conventions

- Timestamps are `timestamptz`. `created_at` / `updated_at` default to `now()` and are NOT NULL
  unless noted.
- Engine-generated ids for memory rows are UUIDs. Upstream uses random v4; **we use UUIDv7**
  (time-ordered, better B-tree locality). Mental-model and knowledge-node ids are text (§5, §6).
- Tag arrays are `text[] NOT NULL DEFAULT '{}'`. Upstream uses `varchar[]`; the change is cosmetic.
- JSON bags are `jsonb`.
- `produced_by jsonb` (plan D7, our addition): a map of skill name → skill version for the skills
  that produced the row. Present on memory units, observations and mental-model history rows.
- The embedding dimension `N` is fixed at migration time (1536 for `text-embedding-3-small`). Upstream defaults to 384.

### 0.3 Fields that exist only for multi-schema / fleet operation (dropped)

These upstream fields or values have no meaning once tenants are rows and the host drives jobs.
They are **not** ported:

| Upstream field / value | Why it existed | What replaces it |
|---|---|---|
| The `_schema` key injected into a task payload | Tells a fleet worker which tenant schema to run in | `memory_operations.tenant_id` |
| `_tenant_id` key in task payloads | Re-creating request context in the worker | `memory_operations.tenant_id` column |
| `schema_name` column returned by every discovery routine | Cross-schema maintenance discovery | `(tenant_id, bank_id)` pairs from one `SECURITY DEFINER` function |
| `worker_id` on operations, and its index | Fleet decommission and "recover my own rows" on restart | `run_token` + `claimed_at` lease (see `operations.md` §4). Kept nullable for diagnostics only if wanted |
| Search-path schema prefixes on every query | Schema-per-tenant | `tenant_id` predicate |
| Per-schema lock-timeout and "skip vanished/locked schema" handling in discovery | Tenants dropped or mid-migration while a sweep ran | Not needed: one schema, no runtime DDL |
| `banks.internal_id` used to name per-bank vector indexes | Per-bank partial HNSW, built at bank creation | Kept only if the optional per-bank index job ships; see §1.1 |

---

## 1. Banks and configuration

### 1.1 `memory_banks`  (PORT)

One row per memory bank. A bank is the unit of recall; every memory row belongs to exactly one.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id` | text | no | | |
| `bank_id` | text | no | | Caller-chosen id |
| `name` | text | yes | | Display name |
| `mission` | text | yes | | Free text; merged by the mission-merger agent when a new mission is appended |
| `disposition` | jsonb | no | `{"skepticism":3,"literalism":3,"empathy":3}` | Three integer traits, each 1–5 |
| `config` | jsonb | no | `{}` | Per-bank config overrides (see `mental-models.md` §9). JSON `null` for a key is a tombstone meaning "use the inherited value" |
| `internal_id` | uuid | no | random | Stable short identity used to name optional per-bank vector indexes. Unique per tenant. LATER together with that job |
| `created_at`, `updated_at` | timestamptz | no | now() | |

- **PK** `(tenant_id, bank_id)`. **Unique** `(tenant_id, internal_id)`.
- Upstream keeps a GIN index over `config`. **UNVERIFIED** whether any query needs it; the
  maintenance discovery reads one key (`enable_auto_consolidation`) per bank. Not created by
  default.
- **Deleting a bank cascades to every table below.** Upstream lacks FKs from some memory tables
  (units, entities) to the bank row and deletes those explicitly; we give every bank-scoped table
  a composite FK to `memory_banks` with `ON DELETE CASCADE` so a person bank is deletable as one
  statement.
- Dropped upstream columns: an older free-form `personality` bag and `background` text (both
  superseded by `disposition` and `mission`).

### 1.2 `memory_tenant_config`  (PORT, new table)

Upstream gets tenant-level overrides from an extension call. Here it is a row.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id` | text | no | | PK |
| `config` | jsonb | no | `{}` | Same key space and tombstone rule as `memory_banks.config` |
| `updated_at` | timestamptz | no | now() | |

### 1.3 Bank aliases  (LATER)

Upstream: `alias text` (PK), `bank_id`, `is_primary bool default false`, `created_at`; at most
one primary alias per bank (partial unique index); an alias may not collide with a real bank id
(checked in code both ways). Not ported now. If ported: PK `(tenant_id, alias)`, FK to the bank
with cascade, partial unique `(tenant_id, bank_id) WHERE is_primary`.

### 1.4 Bank stats cache  (LATER, optional)

Upstream: `bank_id` PK, `payload jsonb`, `computed_at`. A cross-process TTL cache for an
expensive stats aggregate. We port the stats read queries; the cache only if they prove slow.

---

## 2. Documents and chunks

### 2.1 `memory_documents`  (PORT)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id` | text | no | | |
| `bank_id` | text | no | | |
| `id` | text | no | | Caller-supplied document id |
| `original_text` | text | yes | | Full canonical text; null when the bank opts out of storing source text |
| `content_hash` | text | yes | | Hash of `original_text`; compare-and-swap guard for append mode |
| `retain_params` | jsonb | yes | | The retain options this document was last processed with (so reprocess repeats them) |
| `tags` | text[] | no | `{}` | Document-level tags |
| `origin` | jsonb | yes | | Where it came from (`src/origin.ts`): `{kind:"conversation", threadId, resourceId?}`, `{kind:"document", name, uri?}` or `{kind:"external", name, uri?}`. Migration 8 |
| `created_at`, `updated_at` | timestamptz | no | now() | |

- **PK** `(tenant_id, bank_id, id)`.
- FK `(tenant_id, bank_id)` → `memory_banks`, cascade.
- Dropped: a document `metadata` bag (removed upstream), and three file-upload columns
  (`file_storage_key`, original name, content type) that serve the dropped file-retain path.
- Upstream removed its indexes on `content_hash` and on `retain_params` as unused; we do not
  create them.

### 2.2 `memory_chunks`  (PORT)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id` | text | no | | |
| `bank_id` | text | no | | |
| `chunk_id` | text | no | | Deterministic id derived from document id + index (see `retain.md`) |
| `document_id` | text | no | | |
| `chunk_index` | integer | no | | Order within the document |
| `chunk_text` | text | no | | Empty string allowed when source text is not stored **UNVERIFIED** |
| `content_hash` | text | yes | | Per-chunk hash; drives delta re-retain |
| `created_at` | timestamptz | no | now() | |

- **PK** `(tenant_id, bank_id, chunk_id)` (upstream keys on `chunk_id` alone; chunk ids embed the
  document id, so this is equivalent within a bank).
- FK `(tenant_id, bank_id, document_id)` → `memory_documents`, **cascade**.
- Index `(tenant_id, bank_id, document_id)`.

---

## 3. Memory units and the graph

### 3.1 `memory_units`  (PORT)

Holds raw facts (`world`, `experience`) and consolidated `observation`s in one table.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id` | text | no | | |
| `bank_id` | text | no | | |
| `id` | uuid | no | | UUIDv7 |
| `document_id` | text | yes | | Null for facts retained without a document, and for observations |
| `chunk_id` | text | yes | | Source chunk |
| `text` | text | no | | The fact / observation prose |
| `embedding` | vector(N) | yes | | Null only transiently or when embedding failed **UNVERIFIED** |
| `context` | text | yes | | Caller-supplied context of the retained item |
| `event_date` | timestamptz | yes | | Nullable upstream since timestamp-free content was allowed. Never store ±infinity or year-1/year-9999 placeholders: write null instead (upstream had to clean these out because SQL date arithmetic on infinite values fails) |
| `occurred_start` | timestamptz | yes | | When the described event began |
| `occurred_end` | timestamptz | yes | | When it ended |
| `mentioned_at` | timestamptz | yes | | When it was said |
| `fact_type` | text | no | `'world'` | CHECK in (`world`, `experience`, `observation`) |
| `tags` | text[] | no | `{}` | Visibility / scope tags |
| `metadata` | jsonb | no | `{}` | String-to-string caller metadata |
| `observation_scopes` | jsonb | yes | | Which observation scopes this fact consolidates into (a mode string or a list of tag lists) |
| `consolidated_at` | timestamptz | yes | | Set when consolidation processed this fact |
| `consolidation_failed_at` | timestamptz | yes | | Set when consolidation gave up on it. Never set together with `consolidated_at` (a retry clears both) |
| `proof_count` | integer | yes | 1 | Observations: number of distinct sources |
| `source_memory_ids` | uuid[] | yes | `{}` | Observations: supporting fact ids |
| `text_signals` | text | yes | | Space-separated extra search terms (entity names) folded into BM25 only |
| `search_vector` | tsvector | yes | | See "generated column" below |
| `attachment_ids` | text[] | no | `{}` | LATER (attachments) — create the column now so the archive stays in lockstep |
| `edited_at` | timestamptz | yes | | Set only by a human curation edit; null = never hand-edited. Distinct from `updated_at`, which background work also bumps |
| `produced_by` | jsonb | yes | | Our addition |
| `expires_at` | timestamptz | yes | | Our addition. Upstream has no memory TTL |
| `inferred` | boolean | no | false | NEW in 0.3.0, migration 15. True when extraction concluded the fact rather than heard it (issue #10). Fixed at insert like the columns of §3.2: trigger `memory_units_inferred_fixed` refuses a change on a fact, superuser included. False on observations, which are inferred by nature: recall marks them |
| `created_at` | timestamptz | no | now() | |
| `updated_at` | timestamptz | no | now() | Bumped by any write, including a consolidation "touch". Recall's time windows and mental-model staleness key off this column |

**Constraints**
- **PK** `(tenant_id, bank_id, id)`.
- FK `(tenant_id, bank_id)` → `memory_banks`, cascade (our addition, see §1.1).
- FK `(tenant_id, bank_id, document_id)` → `memory_documents`, **cascade** (deleting a document
  deletes its facts).
- FK `(tenant_id, bank_id, chunk_id)` → `memory_chunks`, **set null**. Note: with a composite FK,
  `ON DELETE SET NULL` must null only `chunk_id` (Postgres 15+ column-list form), never `tenant_id`
  or `bank_id`.
- Dropped upstream columns: `confidence_score` (belonged to the removed `opinion` fact type),
  `access_count` (never written or read), and the old inline `history` jsonb (moved to its own
  table, §4.1).

**Generated column.** Upstream first had `search_vector` as a stored generated column over
`text || context || text_signals` with a fixed English configuration, then changed it to a plain
column written by the application so the text-search language could be configured. Observations
were (for a while, by mistake) written with a null vector and later back-filled from `text` only.
**We make it `GENERATED ALWAYS AS (to_tsvector(<regconfig fixed at migration>, coalesce(text,'')
|| ' ' || coalesce(context,'') || ' ' || coalesce(text_signals,''))) STORED`.** This removes the
"writer forgot the vector" bug class. Cost: changing the language is a migration. For
observations, `context` and `text_signals` are normally null, so the vector is effectively over
`text`, matching upstream behaviour.

**Indexes** (each leads with `tenant_id, bank_id`)
| Columns / kind | Partial predicate | Serves |
|---|---|---|
| `(…, document_id)` | | Document cascade, per-document listing |
| `(…, chunk_id)` | | Chunk expansion |
| `(…, event_date DESC)` | | Recency listing |
| `(…, fact_type, event_date DESC)` | | Per-type listing, temporal arm |
| `(…, fact_type, occurred_start)` | `occurred_start IS NOT NULL` | Temporal range probes |
| `(…, fact_type, occurred_end)` | `occurred_end IS NOT NULL` | Temporal range probes |
| `(…, fact_type, mentioned_at)` | `mentioned_at IS NOT NULL` | Temporal range probes |
| `(…, updated_at DESC)` | | Mental-model staleness ("anything written in scope since T?") and the bank write watermark (newest write) as a single index jump |
| `(…, created_at)` | `consolidated_at IS NULL AND fact_type IN ('experience','world')` | Consolidation backlog, oldest first; discovery probe |
| `(…, consolidation_failed_at)` | `consolidation_failed_at IS NOT NULL AND fact_type IN ('experience','world')` | Discovery: "backlog is only failed facts" count |
| `(…, fact_type)` | `fact_type = 'observation'` | Observation listing |
| GIN `(tags)` | | Tag filters |
| GIN `(search_vector)` | | BM25 arm |
| GIN `(source_memory_ids)` with `fastupdate = off` | `source_memory_ids IS NOT NULL` | "Which observations cite fact X" (source delete cascade, observation expansion). `fastupdate=off` because pending-list flushes take an exclusive lock that stalls concurrent consolidation inserts |
| HNSW `(embedding vector_cosine_ops)`, one per fact type | `fact_type = '<type>'` | Semantic arm. Plan D2 default. Queries filter `(tenant_id, bank_id)` and rely on pgvector ≥ 0.8 iterative scan |

- Upstream ended with **no global vector index** (only per-bank partial ones, created when a bank
  is created). We invert that: the per-fact-type indexes are the default; per-bank
  partial HNSW indexes named from `internal_id`, predicate `fact_type = X AND tenant_id = T AND
  bank_id = B`, are an optional admin-enabled job built `CONCURRENTLY`.
- Upstream also has standalone `(bank_id)`, `(fact_type)`, `(bank_id, fact_type)` btrees; they are
  subsumed by the composite indexes above and are not created.

### 3.2 Facts are append-only: `status` and `memory_supersessions`  (NEW in 0.3.0, migration 11)

A fact is never rewritten. It changes only by being superseded or retracted, and the old row
stays as history. (This replaces the curation archive, `memory_units_invalidated`, which moved a
fact out of the live table; migration 11 turns its rows into retracted facts and leaves the table
empty and closed to `memory_rls`.)

`memory_units.status` — `text NOT NULL DEFAULT 'active'`, CHECK `IN ('active','superseded','retracted')`.
Index `(tenant_id, bank_id, status)` where `status <> 'active'`.

**Reads see only what is current.** The `memory_units` policy adds `AND (status = 'active' OR
memory.include_history())` to USING; `memory.include_history()` reads GUC `memory.history = 'on'`,
which `withScope(..., { history: true })` sets (recall's `include.history`, a person's export, bank
transfer). WITH CHECK is unchanged.

**The trigger** `memory_units_append_only` (BEFORE UPDATE OR DELETE, `memory.facts_append_only()`),
on every row that is not an observation:

- refuses a change to the fixed columns: id, tenant, bank, text, context, event_date, occurred_*,
  mentioned_at, fact_type, document_id, tags, metadata, produced_by, tally, attachment_ids,
  expires_at, visibility, audience, owner, created_at;
- lets `chunk_id` change only to NULL (the chunks of a revised document go);
- lets `status` move only forward, `active` → `superseded` | `retracted`;
- refuses a DELETE unless GUC `memory.forget_reason` is set (`withScope(..., { forget })`, used by
  `people.forget`, `documents.forget` and `banks.delete`).

Errors raise `integrity_constraint_violation`. The trigger holds for a superuser too: only
`session_replication_role = replica` (a data restore) skips it. There are no column-level grants:
observations share the table and stay rewritable, so the trigger is the enforcement.

`memory_supersessions` — why a fact stopped being current. Visibility columns as `memory_units`
(copied from the old fact), forced RLS, policy `tenant_visibility`; `memory_rls` may SELECT,
INSERT, DELETE.

| Column | Type | Null | Notes |
|---|---|---|---|
| `id` | uuid | no | PK with tenant, bank |
| `old_id` | uuid | no | The fact superseded; FK to `memory_units`, cascade |
| `new_id` | uuid | yes | The fact now current in its place; null for a retraction. FK, set null |
| `kind` | text | no | `corrects` (someone said what is true instead), `retracts` (withdrawn), `revised` (its document was retained again), `updates` (a value that changed over time: true until the new fact took effect; migration 14) |
| `said_by` | text | yes | Who said so |
| `statement` | text | yes | Their words |
| `document_id` | text | yes | The correction's own document, or the revised document |
| `said_at` | timestamptz(3) | yes | When the change was said: the turn's own date for a conversation retained later, else when it was stored. Migration 13; null on rows written before it, which read as `created_at` |
| `created_at` | timestamptz(3) | no | When the row was stored |

**As known at a moment** (`knownAt` on recall, tally and reflect). A fact stood at moment *t* when it
was said by then (`coalesce(mentioned_at, created_at) <= t`) and no supersession of it was said
by then (`coalesce(said_at, created_at) <= t`). Both clocks are when things were *said*, so a
conversation imported later reads from when it took place. An observation stands at *t* when
every fact in its `source_memory_ids` did: observations are rewritten in place, so one that took
in a later fact has no earlier text to show.

### 3.2a `memory_chain`: the hash chain  (NEW in 0.3.0, migration 12)

The append-only trigger holds for every role, but a superuser can turn it off. The chain makes
any change made that way show in `integrity.verify` (`src/integrity.ts`).

One chain per bank. Tenant isolation only: an entry holds an id and hashes, never words.

| Column | Type | Notes |
|---|---|---|
| `tenant_id`, `bank_id` | text | FK to `memory_banks`, cascade |
| `seq` | bigint | 1, 2, 3… per bank; PK with tenant and bank |
| `unit_id` | uuid | The fact |
| `kind` | text | `insert` (the fact as written), `status` (superseded or retracted), `tombstone` (forgotten) |
| `content_hash` | text | `insert`: H(canonical fixed columns). `status`: H(id ‖ status). `tombstone`: the fact's insert hash, or `unsealed` |
| `keyed` | boolean | H was HMAC-SHA-256 under the host's key, not SHA-256 |
| `hash` | text | H(previous hash ‖ seq ‖ kind ‖ unit_id ‖ content_hash ‖ keyed ‖ at) |
| `at` | timestamptz(3) | |

- The canonical text is the fixed columns of §3.2 in a fixed order, object keys sorted, times
  as UTC text to the millisecond (read by Postgres, so no driver parsing touches a hash). A fact
  marked `inferred` (migration 15) has `["inferred", true]` appended; an unmarked one reads as
  every fact did before the column existed, so chains written before it still verify.
- Written in the same transaction as the change, by the engine (which alone holds the key),
  after `pg_advisory_xact_lock` on the bank, so two writers cannot fork the chain. Every write
  path takes the chain as a required argument: retain, `supersede`, the forget paths, import.
- `memory_rls` may SELECT, INSERT, DELETE; trigger `memory_chain_append_only` refuses any
  UPDATE, and any DELETE unless `memory.forget_reason = 'bank'` (the bank's own deletion).
- `memory_banks.integrity`: `unsealed` for banks that existed before migration 12, `sealed` for
  banks created after. Only moves forward (trigger `memory_banks_integrity_forward`).
  `integrity.seal(scope)` chains an unsealed bank's facts once, and does nothing in a sealed bank
  (an unchained fact there was written around the engine; sealing it would bless it).

`verify` replays the chain and reports: `broken` (the first entry whose hash does not follow,
or a keyed chain that drops back to plain hashes), `changed` (content, status, or a forgotten
fact back again), `missing` (recorded, gone, no tombstone), `unchained` (no entry, sealed bank),
`unsealed`, `forgotten` (with dates), `needsKey`, and `head`. `ok` is true only for a sealed
bank with none of these.

**Archives (version 2)** carry the chain and the source bank's `integrity`. Import and clone
replay it over the archive's own fact rows (the source scope put back, timestamps normalised to
UTC text) with the same function `verify` uses, before the embedder runs or any row is written.
Any mismatch refuses the archive. A version 1 archive, or one from an unsealed bank, needs
`allowUnverified`, recorded in the audit; nothing overrides a mismatch. Facts are still embedded
after insert (`UPDATE embedding`): the vector is bookkeeping, outside the hash and writable.

Limit: without a key, someone who rewrites the whole chain from some
entry on makes it consistent again; keep `head` outside the database, or use a key.

### 3.3 `memory_entities`  (PORT)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id`, `bank_id` | text | no | | |
| `id` | uuid | no | | |
| `canonical_name` | text | no | | |
| `entity_kind` | text | no | `'regular'` | CHECK in (`regular`, `label`). A `label` entity is a `key:value` value from the bank's label taxonomy; it resolves by exact match only and is excluded from fuzzy probes |
| `metadata` | jsonb | no | `{}` | |
| `first_seen`, `last_seen` | timestamptz | no | now() | |
| `mention_count` | integer | no | 1 | |

- **PK** `(tenant_id, bank_id, id)`.
- **Unique** `(tenant_id, bank_id, lower(canonical_name))` — expression index.
- **Trigram index** `GIN (tenant_id, bank_id, lower(canonical_name) gin_trgm_ops) WHERE
  entity_kind <> 'label'`. Upstream found that a trigram index without the bank inside it scanned
  every bank on each probe (one probe matched tens of thousands of rows across banks to keep a
  handful); putting the bank columns inside the GIN needs the `btree_gin` extension. **We need
  `btree_gin` as well as `pg_trgm`**. If `btree_gin` is
  unavailable, fall back to a non-composite partial trigram index (correct but slower).
- Upstream removed plain btree indexes on `canonical_name` and `(bank_id, canonical_name)` as
  superseded; not created.

### 3.4 `memory_unit_entities`  (PORT)

| Column | Type | Null |
|---|---|---|
| `tenant_id`, `bank_id` | text | no |
| `unit_id` | uuid | no |
| `entity_id` | uuid | no |

- **PK** `(tenant_id, bank_id, unit_id, entity_id)`.
- FK → `memory_units`, cascade. FK → `memory_entities`, cascade.
- Index `(tenant_id, bank_id, entity_id, unit_id)` (covering, for entity → units expansion).
  Upstream dropped a single-column `entity_id` index in favour of this.

### 3.5 `memory_entity_cooccurrences`  (PORT)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id`, `bank_id` | text | no | | Upstream has no bank column here (entity ids are global); we add both for D2 |
| `entity_id_1` | uuid | no | | Lower of the pair |
| `entity_id_2` | uuid | no | | Higher of the pair |
| `cooccurrence_count` | integer | no | 1 | |
| `last_cooccurred` | timestamptz | no | now() | The **event time** of the newest source unit (mentioned_at, else occurred_start, else created_at) — not the wall-clock time of the write. Upstream had to back-fill this after writing wall-clock time |

- **PK** `(tenant_id, bank_id, entity_id_1, entity_id_2)`; the pair is stored ordered (smaller id
  first) **UNVERIFIED** that every writer orders it; the back-fill used least/greatest.
- FKs to both entities, cascade.
- Indexes `(…, entity_id_2)` and `(…, cooccurrence_count DESC)` (the PK covers `entity_id_1`).

### 3.6 `memory_links`  (PORT)

Directed unit-to-unit edges.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id`, `bank_id` | text | no | | Upstream's `bank_id` here is nullable (added late, for stats); ours is NOT NULL |
| `from_unit_id` | uuid | no | | |
| `to_unit_id` | uuid | no | | |
| `link_type` | text | no | | CHECK in (`temporal`, `semantic`, `causes`, `caused_by`, `enables`, `prevents`). Only `temporal`, `semantic`, `caused_by` are written today; the other three are historical and kept in the CHECK for imported data **UNVERIFIED** whether to drop them |
| `entity_id` | uuid | yes | | Legacy; entity edges are no longer stored as links (see below) |
| `weight` | double precision | no | 1.0 | CHECK 0.0 ≤ weight ≤ 1.0 |
| `source_memory_ids` | uuid[] | yes | | Present in upstream's newest baseline; **UNVERIFIED** which writer uses it |
| `created_at` | timestamptz | no | now() | |

- **Unique** `(tenant_id, bank_id, from_unit_id, to_unit_id, link_type, coalesce(entity_id, nil-uuid))`.
- FKs from/to → `memory_units`, cascade, **`DEFERRABLE INITIALLY DEFERRED`**. Reason: an immediate
  FK check on link insert takes a key-share lock on the unit row, and a concurrent cascading
  delete of chunks → units → links takes the same rows in the opposite order, producing
  deadlocks under sustained write load. Deferring moves the check to commit; the inserting
  query also filters out references to units that no longer exist, so the deferred check is only
  a backstop.
- **No self-links** (`from_unit_id <> to_unit_id`) — add as a CHECK.
- Indexes: `(…, from_unit_id, link_type, weight DESC)`, `(…, to_unit_id, link_type, weight DESC)`
  (graph expansion in both directions), `(…, link_type)` (per-type counts as an index-only scan).
- **Entity edges are not materialised.** Upstream used to write `link_type = 'entity'` rows and
  deleted them all: they were about half the link table and recall never read them; entity
  expansion joins `memory_unit_entities` to itself instead. Do not write entity links. Drop
  `entity` from the CHECK.

### 3.7 `memory_graph_maintenance`  (PORT — relink work set)

Units whose temporal/semantic neighbours were deleted and whose outgoing links need topping up.

| Column | Type | Null | Default |
|---|---|---|---|
| `tenant_id`, `bank_id` | text | no | |
| `unit_id` | uuid | no | |
| `enqueued_at` | timestamptz | no | now() |

- **PK** `(tenant_id, bank_id, unit_id)` — `ON CONFLICT DO NOTHING` dedupes overlapping enqueues.
- **No FK** to units on purpose: if the unit is gone by drain time, the work is moot.
- Index `(tenant_id, bank_id, enqueued_at)`.

### 3.8 `memory_entity_maintenance`  (PORT — prune work set)

Entities whose unit references may have disappeared; drives the orphan-entity and
stale-cooccurrence prunes so they cost per delete, not per bank size.

| Column | Type | Null | Default |
|---|---|---|---|
| `tenant_id`, `bank_id` | text | no | |
| `entity_id` | uuid | no | |
| `enqueued_at` | timestamptz | no | now() |

- **PK** `(tenant_id, bank_id, entity_id)`. No FK. Index `(tenant_id, bank_id, enqueued_at)`.
- Starts empty; only real deletes fill it.

---

## 4. Thinking layer

### 4.1 `memory_observation_history`  (PORT)

One row per change to an observation (replaces an unbounded inline jsonb array that eventually
hit Postgres's 256 MB jsonb limit).

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | bigint | no | **generated by default as identity** | Tie-breaker for ordering |
| `tenant_id`, `bank_id` | text | no | | |
| `observation_id` | uuid | no | | |
| `content` | jsonb | no | | Snapshot of the state **before** the change: previous text, previous tags, previous occurred_start / occurred_end / mentioned_at, and the source ids newly added by this change |
| `produced_by` | jsonb | yes | | Our addition |
| `changed_at` | timestamptz | no | now() | |

- **PK** `(tenant_id, id)` **UNVERIFIED** (an identity column is globally unique; tenant first per D2).
- **No FK to the observation.** Upstream dropped it so history can be written when another store
  owns the memories; cleanup is explicit in the paths that delete observations and on bank
  delete. We have only Postgres, so we **may** restore an FK with cascade; decision left to M3.
  Readers always filter by `(tenant_id, bank_id, observation_id)`, so orphans are invisible.
- Index `(tenant_id, bank_id, observation_id, changed_at DESC, id DESC)`.
- Retention: at most `observation_history_max_entries` (default 50) rows per observation,
  enforced at write time by deleting the oldest rows beyond the cap.

### 4.2 `memory_mental_models`  (PORT)

Full semantics in `mental-models.md`. Columns:

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id`, `bank_id` | text | no | | |
| `id` | text | no | | Caller-chosen (lowercase alphanumerics and hyphens) or engine-generated `mm-<32 hex>` |
| `name` | text | no | | |
| `source_query` | text | yes | | The question the document answers. Upstream column is nullable; every create path requires it |
| `content` | text | yes | | Rendered markdown — always the render of `structured_content` |
| `structured_content` | jsonb | yes | | The structured document (schema version 2). Authoritative when valid |
| `embedding` | vector(N) | yes | | Embedding of `name + " " + content` |
| `search_vector` | tsvector | yes | | **Generated** in our schema over `name || ' ' || content` (upstream: app-written) |
| `tags` | text[] | no | `{}` | Scope tags (also filter what the model reads; see `mental-models.md` §2) |
| `max_tokens` | integer | no | 2048 | Target document size; API bounds 256–8192 |
| `trigger` | jsonb | no | `{"refresh_after_consolidation": false}` | Refresh policy (see `mental-models.md` §1.2) |
| `reflect_response` | jsonb | yes | | Last refresh's payload: `based_on` evidence, outcome, delta-op log, optional trace, optional structured output |
| `last_refreshed_source_query` | text | yes | | Query used by the last successful write; a change forces full mode |
| `last_refreshed_at` | timestamptz | no | now() | Wall-clock time the last refresh **finished** (including "no new facts") or content was edited directly |
| `last_memory_seen_at` | timestamptz | yes | | The staleness watermark (newest in-scope memory the last refresh saw) |
| `last_refresh_failed_at` | timestamptz | yes | | Set when a refresh fails non-transiently; pauses automatic triggers while later than `last_refreshed_at` |
| `last_full_refreshed_at` | timestamptz | yes | | When a refresh last ran in full mode; the clock for `full_refresh_cron` |
| `created_at` | timestamptz | no | now() | |

- **PK** `(tenant_id, bank_id, id)` (upstream fixed an early bug where the PK was `id` alone and
  ids collided across banks).
- FK `(tenant_id, bank_id)` → `memory_banks`, cascade.
- Indexes: GIN `(tags)`; GIN `(search_vector)`; HNSW `(embedding vector_cosine_ops)` **UNVERIFIED**
  that upstream's mental-model vector index survived the table renames — create one anyway;
  partial `(tenant_id, bank_id) WHERE coalesce(trigger->>'refresh_cron','') <> ''` and a second
  partial with `full_refresh_cron`, so the cron sweep costs an empty index scan for tenants with no
  scheduled models.
- **Dropped legacy columns** (left over from an earlier "mental models v4" design that was
  replaced by renaming the reflections table; the current engine writes constants into them and
  never reads them): `subtype` (check structural/emergent/pinned/learned, always written as
  `pinned`), `description` (always a blank), `entity_id`, `observations` jsonb, `links` array,
  `last_updated`, and the inline `history` jsonb (moved to §4.3).

### 4.3 `memory_mental_model_history`  (PORT)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | bigint | no | **generated by default as identity** | |
| `tenant_id`, `bank_id` | text | no | | |
| `mental_model_id` | text | no | | |
| `content` | jsonb | no | | Either a **version snapshot** `{previous_content, previous_reflect_response}` (the latter slimmed to `based_on` and `trace` only) or a **failure record** `{kind: "refresh_failed", outcome, failure_reason, error_message}` |
| `produced_by` | jsonb | yes | | Our addition, on version rows |
| `changed_at` | timestamptz | no | now() | |

- **PK** `(tenant_id, id)` **UNVERIFIED** (as §4.1).
- FK `(tenant_id, bank_id, mental_model_id)` → `memory_mental_models`, **cascade**.
- Index `(tenant_id, bank_id, mental_model_id, changed_at DESC, id DESC)`.
- Retention per kind: version snapshots and failure records are each capped at
  `mental_model_history_max_entries` (default 50) independently, so a run of failures cannot
  evict real versions.

### 4.4 `memory_knowledge_nodes`  (PORT)

The knowledge-base tree. Content lives in mental models; this table is structure only.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id`, `bank_id` | text | no | | |
| `id` | text | no | | Engine-generated `kp-<32 hex>` (upstream `varchar(64)`) |
| `parent_id` | text | yes | | Null = root. Must reference a `folder` in the same bank |
| `kind` | text | no | | CHECK in (`folder`, `page`) |
| `name` | text | no | | |
| `mental_model_id` | text | yes | | Set for pages; null for folders **UNVERIFIED** whether a CHECK enforces it — add `(kind = 'page') = (mental_model_id IS NOT NULL)` |
| `sort_order` | integer | no | 0 | |
| `managed` | boolean | no | false | Client flag: system-owned vs hand-authored. No engine behaviour |
| `created_at`, `updated_at` | timestamptz | no | now() | |

- **PK** `(tenant_id, bank_id, id)` (upstream: `id` alone).
- FK `(tenant_id, bank_id)` → banks, cascade.
- FK `(tenant_id, bank_id, parent_id)` → this table, **cascade** (deleting a folder removes its
  subtree). With a composite self-FK, the nullable `parent_id` must be the only nullable column.
- FK `(tenant_id, bank_id, mental_model_id)` → `memory_mental_models`, **cascade** (deleting a
  page's model removes the page node).
- Index `(tenant_id, bank_id, parent_id, sort_order)`.
- **Unique** `(tenant_id, bank_id, coalesce(parent_id, ''), lower(name)) WHERE kind = 'page'` —
  page names are unique per folder, case-insensitive; root pages compare under the empty parent.
  Folder names are not unique.

### 4.5 `memory_directives`  (PORT)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id`, `bank_id` | text | no | | |
| `id` | uuid | no | | |
| `name` | text | no | | Match key for bank templates |
| `content` | text | no | | The instruction text (tenant data, never a skill) |
| `priority` | integer | no | 0 | Higher first |
| `is_active` | boolean | no | true | |
| `tags` | text[] | no | `{}` | Scope; untagged = applies everywhere |
| `created_at`, `updated_at` | timestamptz | no | now() | |

- **PK** `(tenant_id, bank_id, id)`. FK to banks, cascade.
- Indexes `(tenant_id, bank_id, is_active)`, GIN `(tags)`.
- **UNVERIFIED** whether `name` is unique per bank upstream (templates assume it is a match key;
  no constraint found). Recommend a unique `(tenant_id, bank_id, name)`.

---

## 5. Operations, audit

### 5.1 `memory_operations`  (PORT — the queue; semantics in `operations.md`)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id`, `bank_id` | text | no | | |
| `id` | uuid | no | | Upstream `operation_id` |
| `kind` | text | no | | Upstream `operation_type`. See `operations.md` §1 |
| `status` | text | no | `'pending'` | CHECK in (`pending`, `processing`, `completed`, `failed`, `cancelled`) |
| `payload` | jsonb | yes | | Upstream `task_payload`. **Null means "not executable"**: used for batch parents, which only aggregate their children |
| `result_metadata` | jsonb | no | `{}` | Progress, parent link (`parent_operation_id`), defer counters, last retry error, typed outcome details |
| `serialization_key` | text | yes | | The single document id (per-document retain) or `mental_model:<id>` (refresh); null when runs are independent |
| `retry_count` | integer | no | 0 | |
| `next_retry_at` | timestamptz | yes | | Not claimable before this. Used by retry **and** defer |
| `error_message` | text | yes | | Truncated to 5000 characters |
| `claimed_at` | timestamptz | yes | | When the current run claimed it (lease start) |
| `run_token` | uuid | yes | | Our addition, replaces `worker_id`: identifies the run that owns a `processing` row so a late/duplicate run cannot write its terminal status |
| `created_at`, `updated_at` | timestamptz | no | now() | |
| `completed_at` | timestamptz | yes | | |

- **PK** `(tenant_id, bank_id, id)`. FK to banks, **cascade** (deleting a bank removes its queue).
- Indexes:
  - claim: `(tenant_id, bank_id, kind, created_at, id) WHERE status = 'pending' AND payload IS NOT NULL`
    **UNVERIFIED** exact column order — the claim is by id in our runner, so this mainly serves
    the serialization predicates and the tick's sweep;
  - serialization: `(tenant_id, bank_id, kind, serialization_key) WHERE serialization_key IS NOT
    NULL AND status IN ('pending','processing')`;
  - due retries: `(status, next_retry_at)`;
  - listing: `(tenant_id, bank_id, created_at DESC)`;
  - retention: `(updated_at, id) WHERE status IN ('completed','failed','cancelled')`;
  - GIN `(result_metadata)` for the parent → children containment lookup (or, better, a plain
    btree on `(tenant_id, bank_id, (result_metadata->>'parent_operation_id'))`; upstream found
    the containment form forced nested-loop probes during discovery).

### 5.2 `memory_audit`  (PORT)

Curation and config writes.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `tenant_id` | text | no | | |
| `id` | uuid | no | | |
| `action` | text | no | | Engine verb name |
| `transport` | text | no | | Upstream: http / mcp / system. Ours: `library` / `job` / `admin` **UNVERIFIED** vocabulary |
| `bank_id` | text | yes | | |
| `started_at` | timestamptz | no | now() | |
| `ended_at` | timestamptz | yes | | |
| `request` | jsonb | yes | | |
| `response` | jsonb | yes | | |
| `metadata` | jsonb | no | `{}` | |

- **PK** `(tenant_id, id)`. Indexes `(tenant_id, action, started_at DESC)`,
  `(tenant_id, bank_id, started_at DESC)`, `(started_at)` (retention sweep).
- No FK to banks (audit outlives a deleted bank) **UNVERIFIED** — upstream has none.
- Retention: `audit_log_retention_days`, default −1 = keep forever.

---

## 6. Tables we do not port

| Upstream table | Verdict | Reason |
|---|---|---|
| Webhooks + webhook deliveries | DROP | `onEvent` hook replaces them |
| LLM request trace table | DROP | Mastra tracing covers it |
| File storage (blob table) | DROP | Host `blobStore` port |
| Observation-source junction | DROP | Oracle-only; Postgres uses `source_memory_ids` arrays |
| BM25 materialized view | DROP | Never read upstream; removed there too |
| Attachments (per-document, content-addressed by sha256, `short_id` prefix unique per document) | LATER | |
| Bank aliases, bank stats cache | LATER | §1.3, §1.4 |
| Discovery PL/pgSQL routines over every schema | DROP | Replaced by one `SECURITY DEFINER` function returning `(tenant_id, bank_id)` |

---

## 7. Extensions

`vector` (≥ 0.8 for iterative scan), `pg_trgm`, `btree_gin` (§3.3). All created by migration, never
at runtime.
