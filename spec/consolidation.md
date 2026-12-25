# Consolidation: facts → observations

Clean-room behavioural spec. It describes what the
engine must do, its constants and its LLM-call requirements. It contains no upstream code,
prompt text or examples. Items marked **UNVERIFIED** were inferred, not confirmed.

Every bank-level identifier below sits under a tenant. In this port, every "bank" key is
`(tenantId, bankId)`; two tenants never share a batch, a lock, a recall or an LLM call.

---

## 1. What consolidation produces

An **observation** is a memory row of type `observation` that states one durable facet in
prose and points at the raw facts that support it. It carries:

| Field | Meaning |
|---|---|
| `text` | One facet, clean prose, no ids or fact metadata |
| `source_memory_ids` | Distinct supporting fact ids, de-duplicated, order kept |
| `proof_count` | Number of distinct sources (never a constant 1) |
| `tags` | The scope it was written under (decided by code, never by the model) |
| `event_date`, `occurred_start` | Earliest of its sources' values |
| `occurred_end`, `mentioned_at` | Latest of its sources' values |
| `produced_by` | Skill versions (our addition, per D7) |

A missing temporal value on a source is ignored when aggregating. At insert, a missing
`event_date` and `mentioned_at` default to "now"; `occurred_*` stay null.

Only facts of type `world` and `experience` are consolidated. Observations are never inputs.

## 2. Triggers

| Trigger | Behaviour |
|---|---|
| After a retain commits | Enqueue a consolidation job when the bank has `enable_observations` and `enable_auto_consolidation` (both default true) |
| After a fact delete, document delete, document re-ingest, tag/scope edit | Enqueue the same way, once the cascade in §11 has run |
| Explicit API call | `caller_requested = true`. Runs over the whole bank, so a caller confined to a tag scope is refused. Drains the backlog even when auto-consolidation is off |
| Scoped call | Optional `observation_scopes: string[][]`: only facts whose tags contain every tag of at least one listed scope |
| Maintenance reconcile (every 300 s, 0 disables) | Finds banks with facts that are neither consolidated nor failed and no job in flight, and enqueues one, subject to the same two bank flags |
| Retry failed | Explicit operation clearing `consolidation_failed_at` and `consolidated_at` on failed facts; deletes nothing |

**Job de-duplication:** an unscoped job is de-duplicated per bank (a pending job absorbs the
new request). A scoped job is never merged into a pending whole-bank job.

**Idle timeout:** 7200 s without progress (every committed batch resets the clock). Not a cap
on total runtime.

The host runs the reconcile on a schedule.

## 3. Work selection

A fact is **pending** when `consolidated_at` and `consolidation_failed_at` are both null.

| Constant | Default | Meaning |
|---|---|---|
| `consolidation_batch_size` | 50 | Facts fetched per loop |
| `consolidation_max_memories_per_round` | 100 | Facts per job before it re-queues itself (0 = unlimited) |
| `consolidation_llm_batch_size` | 8 | Facts per LLM call (1 disables batching) |
| `consolidation_llm_parallelism` | 4 | Groups consolidated at once |
| `consolidation_max_attempts` | 3 | Outer retries of one LLM batch |

**Order:** oldest `created_at` first, nulls last.

**Fair fetch** (when parallelism > 1): read 5× the fetch limit, then take facts oldest-first but
at most `ceil(limit / parallelism)` per batch key (§4), so one large group cannot starve the
others. Facts within a group are still consumed oldest-first.

A bounded count of pending facts (≤100,000) gates the job and drives per-batch progress
(processed/total plus created, updated, merged, deleted and failed counts).

**Rounds:** after each fetch the round budget drops by the number fetched. At zero the job stops
and re-queues itself if `caller_requested` or auto-consolidation is on. Otherwise it stops and
leaves the backlog for later.

## 4. Scope-homogeneous grouping

**Invariant (security):** facts that would write to different observation scopes never share
an LLM call.

Each fact has an `observation_scopes` setting (falling back to the bank's
`default_observation_scopes`, then to `combined`). It resolves against the fact's own tags:

| Mode | Scopes written |
|---|---|
| `combined` (default) | One scope: exactly the fact's tag set |
| `per_tag` | One scope per tag (untagged → combined) |
| `all_combinations` | One scope per non-empty subset of the tags (untagged → combined) |
| `shared` | One scope: the empty, untagged scope. Use this to de-duplicate across volatile per-session tags |
| explicit `string[][]` | The listed scopes, after glob expansion |

**Glob expansion** (explicit lists only): only `*` is a wildcard (case-sensitive glob match).
A scope entry containing `*` is replaced by every fact tag it matches, unioned with the
scope's literal entries. A scope whose globs matched nothing and has no literals is dropped,
because it must not silently become the bank-wide scope. An intentionally empty scope `[]` is
kept. If every scope drops, the fact falls back to `combined`.

**Batch key:** a prefixed key over the resolved scopes, so modes cannot collide:
- `combined` (and an empty explicit list) keys on `combined` plus the sorted tags;
- a single resolved scope keys on `scope` plus that scope's sorted tags;
- several scopes key on `fanout` plus every scope (sorted, each joined with a separator).

Facts are grouped by key, and each group is split into LLM batches of
`consolidation_llm_batch_size`. **Defence in depth:** before a multi-fact batch runs, recompute
each fact's exact scope signature. If the batch mixes signatures, split it by signature, log
it as a grouping bug, and continue.

**Multi-scope facts:** a fact resolving to N scopes gets N passes, one LLM call per scope,
with that scope as the tag override. The `consolidated_at` stamp is written only on the final
pass. A failing pass stops the remaining passes.

**Concurrency:** batches inside a group run serially. Groups run in parallel up to the
parallelism limit. Each group takes an in-process lock per write scope it touches, always
acquired in sorted order, so groups with disjoint scopes overlap and groups sharing a scope
serialise. If one group fails, cancel the siblings and await them before the error propagates.
In Lambda, a per-scope lock must be a Postgres advisory lock keyed on
`(tenant, bank, scope)` (**UNVERIFIED** that this is needed upstream; required here because
there are several Lambdas).

## 5. Per-scope configuration (strategies)

`consolidation_strategies` is an ordered list. Each entry has `scopes`: patterns of
`{tags: glob[], tags_match: "all" | "exact"}`. `all` (the default) means every glob matches some
scope tag and extra tags are allowed. `exact` means exact cover: every tag is matched and every
glob matches. An entry may override `observations_mission`, `max_observations_per_scope`,
`consolidation_source_facts_max_tokens` and
`consolidation_source_facts_max_tokens_per_observation`.

- **The first strategy that claims a scope wins outright.** Settings it leaves unset come from
  the bank, never from a later strategy.
- Entries that are malformed or override nothing are dropped at parse time, never raised.
- The untagged scope is never claimed.
- The deprecated `observation_scope_limits` (`{scope: glob[], limit}`, exact cover, first match)
  is consulted for the cap only, after strategies and before the bank default.

The resolved per-scope config feeds the related-observation recall, the cap and the mission
for that pass only.

## 6. Per-fact related-observation lookup

All facts in the batch are embedded in **one** embedder call (query input type). Then one recall
runs per fact, in parallel:

| Setting | Value |
|---|---|
| Fact types | `observation` only |
| Budget | `consolidation_recall_budget` = `low` |
| Token cap on observations | `consolidation_max_tokens` = 512 |
| Fusion | Round-robin **interleave** of the retrieval arms. No cross-encoder, no RRF: the semantic top hit must always appear |
| Tag match | `all_strict` on the scope tags when the scope is non-empty, else `any` |
| Source facts | Included, capped at 4096 tokens in total and 256 tokens per observation |
| Connections | One per recall |

**A failed recall fails the batch.** It must not degrade to "no related observations", because
that turns an update into a duplicate create.

The observation pool is the union of all recalls, de-duplicated by id, plus the union of their
source facts.

## 7. Capacity rules

The cap for the pass's scope tags is `max_observations_per_scope` (default −1 = unlimited, 0 =
no new observations, >0 = hard cap). The untagged scope is never capped. The current count is
the number of observations whose tags contain all of the scope tags (not counted when the cap
is 0). Then:

- `remaining = max(cap − count, 0)`.
- If `remaining == 0`, the call is told the limit is reached: update or delete only.
- If `remaining <= batch size`, the call is told how many slots are left and to prefer updates.
- The response schema caps `creates` at `remaining` (maxItems) where the provider accepts that
  keyword (`llm_supports_max_items`). Creates beyond `remaining` are always truncated in code.

## 8. The LLM call and its contract

**Input** (two messages, so the first can be cached across banks):
1. A bank-agnostic system part: the skills (§13).
2. A per-batch user part, in this order: the mission (the scope's `observations_mission`, or a
   generic default of our own wording that asks for any durable, notable information), any capacity note, the new facts, then the
   existing observations.

**New facts:** one line each, carrying the id, the text and whichever of `occurred_start`,
`occurred_end` and `mentioned_at` are known, in one fixed time format.

**Existing observations:** a compact JSON array, one object per line, each with `id`, `text`,
`proof_count`, known temporal fields and `source_memories` (text, truncated `context`,
temporals). Code computes **`newer_than_input_facts: true`** when the observation's latest
time is after the newest time in the batch. The model is given the comparison and never asked
to make it.

**Output schema** (`{creates, updates, deletes}`, all default empty):

| Action | Fields (generation order matters) |
|---|---|
| create | `text`, `source_fact_ids` (≥1), `reason` |
| update | `observation_id`, `reason` (first), `current_text` (verbatim copy of the old text, before the new one), `text`, `source_fact_ids` (≥1) |
| delete | `observation_id` (also accept `id`), optional `merged_into`, `reason` |

`reason` and `current_text` are advertised as required in the schema but default to empty in
validation. `source_fact_ids` items are pinned to an enum of the batch's fact ids. Ids are
de-duplicated as they are parsed. Text fields are sanitised.

**Call settings:** `llm_temperature_consolidation` (default 0.0). Optional output-token cap. A
strict-schema flag per operation.

**Failure classes:**

| Class | Errors | Handling |
|---|---|---|
| propagate | Provider "rate limit resets at T"; HTTP 401/403 | Re-raise so the job defers or fails. Never mark facts failed for these |
| fail fast | JSON decode, schema validation, output too long, provider says not retryable | No identical re-send; report the batch failed so it is bisected |
| retry | Everything else | Up to `consolidation_max_attempts`, backoff 1 s doubling to 8 s |

Every failed attempt is counted in a metric, even when bisection later rescues the facts.

**Code-side repair of the response** (in this order):
1. An update whose `observation_id` equals a fact id in the batch becomes a create.
2. Truncate creates to the remaining capacity.
3. Collapse several updates to one observation: keep the last text and union the sources.
4. Repair miscopied ids: if an id is not in the pool but exactly one pool id shares its first 13
   characters (two UUID groups), use that one.
5. A delete of an observation that the same response also updates is dropped (the update wins).
6. Deletes, updates and `merged_into` targets must name ids in the recall pool, else they are
   rejected. A `merged_into` equal to the deleted id is ignored.
7. Creates and updates whose sources match no fact in the batch are discarded and counted as
   `unresolved_actions`.
8. A create whose whitespace-normalised text equals (case-sensitive) a shown observation or an
   update's new text in the same response is dropped.
9. Preflight: an action whose sources have all been deleted is skipped before embedding.

## 9. Applying a response atomically

Prepare first, with no DB connection held: embed every surviving create and update text in
**one** embedder call, then run semantic dedup (§10) with bounded concurrency (8). Then one
transaction:

1. Lock the write set (the batch's facts plus every observation touched) in the same order
   retain locks (documents, then memories), to avoid deadlocks.
2. If any source fact's `updated_at` changed since it was read, **drop the whole response,
   stamps included**. The facts stay pending and are re-read next fetch.
3. Deletes first (frees capacity). Merge-deletes are read before deletion so their evidence can
   move.
4. Updates. Re-check source liveness under share locks. Merge tags as the observation's current
   tags (re-read under lock, not the stale snapshot) unioned with the scope tags. Append the
   history snapshot. Union the sources. Widen the bounds. Write the new text and embedding.
   Skip if the row is gone, and write no history for a missing row.
5. Creates (or a dedup fold in their place).
6. Evidence folding for merge-deletes (§12).
7. Stamp `consolidated_at` on the batch's facts, only when this is the final pass and the LLM
   call did not fail.

A failed LLM call writes nothing and stamps nothing.

## 10. Semantic dedup

On when `consolidation_dedup_threshold` < 1.0 (default **0.97** cosine).

- **Probe:** embed the observation's own text (not the fact's) and search observations in the
  same scope (dense plus keyword arms, no graph, no temporal), top **5**, excluding the anchor
  itself. Take the highest-similarity candidate at or above the threshold.
- **Adjudicate:** a focused one-pair LLM call (skill `observation-dedup`) returns `merge` with a
  union text, or `keep`. An invalid or unparsable reply means `keep`. An empty merge text falls
  back to the twin's text.
- **On a create:** if `merge`, fold the create's live sources and bounds into the twin and write
  the merged text, guarded on the twin's text being unchanged since the probe. If the twin was
  rewritten or has gone, insert the create normally.
- **On an update:** the re-embedded text may now sit next to a *different* observation. If
  `merge`, fold the updated observation into the twin and delete the updated row. If the fold
  fails, keep both.

Probes read pre-batch state, so two near-twin creates in one response can both land; the next
round folds them.

## 11. Source-deletion cascade

Whenever facts are removed (fact delete, document delete, a full-replace re-ingest), **in the
same transaction and before the facts go**:
- delete every observation that cites any of them (and its history rows);
- reset `consolidated_at` on every surviving co-source of those observations, so they are
  re-consolidated;
- then enqueue consolidation if it is enabled.

A tag or scope edit runs the same cascade **only for facts whose resolved write scopes
actually change** (compare the scope sets before and after). Under `shared` or an explicit list,
a tag change alone moves nothing.

## 12. Evidence folding and history

**Merge-delete** (`merged_into` set and valid): move the deleted observation's live sources and
temporal bounds onto the target, keeping the target's text. With no usable target (for example
it merged into an observation created in the same response) or a vanished target, reset those
sources' `consolidated_at` so a later pass attaches them. **A plain delete retires a belief:**
its evidence is *not* re-queued, so a correction stays corrected.

**History** (`enable_observation_history`, default on): each update appends one row with
`previous_text`, `previous_tags`, the previous `occurred_start`, `occurred_end` and
`mentioned_at`, and `new_source_memory_ids`. Keep the newest
`observation_history_max_entries` = **50** per observation (≤0 means no trim). Deleting the
observation deletes its history.

## 13. Bisect-on-failure and re-ask

Per LLM batch, a work queue starts with the whole batch:
- **Failure, size > 1:** split into halves and push both to the front.
- **Failure, size 1:** stamp `consolidation_failed_at`. Only the explicit retry clears it.
- **Success:** in a batch of more than one fact, a fact the response never touched (result
  `no_durable_knowledge`) is re-asked, at most twice. First-time misses are re-asked together
  as one smaller batch; second-time misses go alone. A fact skipped while alone is the model's
  real answer and is never re-asked.

Results per fact are `created`, `updated`, `multiple`, `skipped` (with a reason) or `failed`. A
job summary must say loudly when LLM attempts failed, even if bisection rescued every fact,
because discarded responses also dropped their deletes.

## 14. Mental-model refresh triggering

The tags of every successfully consolidated fact are unioned into the operation's durable
`pending_refresh_tags` inside each batch's transaction (crash-safe) and carried forward when the
job re-queues. **Refresh fires once, on the round that drains the backlog**, never on an
intermediate round. Candidates are models whose trigger has `refresh_after_consolidation = true`
and whose scope can contain what changed:
- with tags: models whose tags overlap the union, or models with no tags, or models scoped by
  `tag_groups`;
- with no tags: only untagged or `tag_groups` models.

Each candidate must also pass the scoped staleness check (new in-scope memories since its last
refresh). The refresh is submitted with skip-if-in-flight. A paused model is skipped. A per-model
or bank `min_refresh_interval_seconds` (default 0) defers automatic refreshes.

## 15. LATER: decision-model triage

Upstream can settle the easy cases (a restatement, a brand-new facet, chatter) with a typed
decision model before the consolidation LLM call, and send only facts that change an existing
observation to the LLM. Its verdicts are written as synthetic creates and updates merged into
the LLM result. Not ported until the evals ask for it.

---

## 16. Skill requirements

### 16.1 `observation-consolidation` (consolidator, pre-activated)

**Must achieve:** turn a batch of new facts into the smallest correct set of creates, updates
and deletes over the observation pool, so that each observation holds one facet, carries all its
evidence, and states the facet's current value.

**Decision rules:**
- The bank mission decides *what* is worth recording and how coarse observations are. Where the
  mission and these rules conflict, the mission wins.
- Same facet as an existing observation (same entity, same event, decision, claim or count)
  means update it and attach the fact. A fact with no matching facet means create. An empty pool
  means creates are expected; never refuse to record durable knowledge.
- Match on the specific entity or facet, not the topic. Near-identical names (one letter apart)
  are different entities.
- One facet per observation. A new attribute of a known entity is a create, not an overwrite of
  another facet.
- An update rewrites the whole text. It must keep everything the observation said except what
  the fact changes. Copy the current text first, then edit it.
- State changes update the affected observation concisely, with dates when known. They cascade
  to every observation that depended on the old state (group lists, derived habits), changing
  only the affected part.
- Resolve vague placeholders when a fact's own words supply the concrete value, never from the
  times shown beside a fact. Those place it in time; a vague time ("mid-January") is stored as a
  window, and its dates are a guess. A time is written as it was said (skill v2, 0.3.0).
- Never compute: no arithmetic on counts, no inferred totals. A count changes only when one is
  stated.
- Recency is by time, not arrival order. Use the latest of `mentioned_at` and `occurred_*`. When
  an observation is marked `newer_than_input_facts`, its current value stands and the fact may
  only add earlier history. A fact's wording ("now", "updated") is not evidence of recency.
- Facts within a batch can resolve each other; read them together.
- Ignore ephemeral chatter (greetings, momentary screen state) unless the mission asks for it.
- Delete rarely: only exact restatements or meaningless rows. When content now lives in another
  observation, delete with `merged_into`. Never delete records of significant events.
- Write each observation in its sources' language (majority wins when mixed). When rewriting an
  observation in another language, recompose it rather than patching it. Keep proper nouns,
  identifiers and units verbatim. A configured output language overrides all of this.

**Must never:** invent or truncate ids; cite a fact not in the batch; emit two updates to one
observation; emit a delete without an id; include tags; copy fact metadata, ids or labels into
observation text; let an older fact overwrite a newer value.

**Output contract:** the §8 schema, with a one-sentence `reason` on every action. A create's
reason names what it considered and why nothing matched. An update's reason opens with the time
comparison. Return three empty arrays when nothing is durable.

**Known failure modes:** duplicate sibling creates beside a twin already in context; an update
that drops the rest of the observation; older-arriving facts overwriting newer state; miscopied
UUID tails; an observation id used as a fact id; forgetting one fact in a batch of eight; a
malformed delete invalidating the whole response.

**Example situations:**
1. A pool holds "the gym opens at 6" (newer than the batch). The batch has a fact from last
   month saying it opened at 7. The update keeps 6 and adds the earlier hours as history.
2. Two pool observations both describe a resident's parking permit. A fact revokes the permit:
   update one to the new state and merge-delete the other into it.
3. A batch of a greeting, a hallway remark and one new vendor contract. Only the contract is
   recorded.

### 16.2 `temporal-supersession` (consolidator, pre-activated)

**Must achieve:** a precise reading of the time fields: what each one means, how "last true" is
computed, and what the `newer_than_input_facts` mark obliges. Failure modes: misordered
same-day times; treating the processing order as recency. Situations: a backfilled email
archive arriving after live chat; two facts on the same day an hour apart; an event dated years
before it was mentioned.

### 16.3 `observation-capacity` (consolidator, when a scope is near its cap)

**Must achieve:** when slots are scarce or exhausted, fold new knowledge into existing
observations rather than create, and keep facet separation where possible. **Never** exceed the
stated slots. Situations: zero slots with a genuinely new facet (fold it into the closest
entity observation); two slots with five new facets (create the two most mission-relevant ones,
fold the rest).

### 16.4 `observation-dedup` (deduper, pre-activated)

**Must achieve:** decide whether two observations assert the same fact, and if so produce one
text holding every detail of both.

**Rules:** wording differences do not matter. Any difference in a number, a named entity, a
language, a negation or a condition means `keep`. A merged text loses nothing from either side.

**Output:** `{action: "merge" | "keep", text, reason}`; `text` is empty on `keep`. JSON only.

**Failure modes:** merging "pool closes at 9" with "pool closes at 9 on weekends" (a condition
lost); an empty merged text.

**Situations:** a pair differing only in tense (merge); a pair differing in the unit number
(keep); a pair in two languages stating the same fact (**UNVERIFIED** expected verdict; we
choose `keep` and let the language rule handle it).
