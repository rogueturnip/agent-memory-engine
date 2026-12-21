# Operations: the job queue, its state machine, and maintenance

Clean-room behavioural spec. It describes the
semantics the upstream worker queue guarantees and restates them for a **host-driven runner**:
the engine writes a row, calls `jobs.enqueue({ id, kind })`, and the host later calls
`engine.operations.run(id)`. There is no poller and no worker fleet. No upstream code, SQL or
comments are reproduced. Items marked **UNVERIFIED** were inferred, not confirmed. Table and
column names refer to `data-model.md` §5.1.

Every operation row is scoped `(tenant_id, bank_id)`. All serialization below is per tenant **and**
bank; two tenants never contend.

---

## 1. Operation kinds

| Kind | Payload | Executable? | Serialization | Notes |
|---|---|---|---|---|
| `batch_retain` | **null** | No — a parent that only aggregates children | — | Always created, even for one sub-batch. Its id is returned to the caller; a caller-supplied id makes the submit idempotent |
| `retain` | the sub-batch of items, plus document tags / strategy | Yes | **Per key** = the one document id the sub-batch targets, else none | A child of `batch_retain` (`result_metadata.parent_operation_id`) |
| `consolidation` | optional `observation_scopes`, `pending_refresh_tags`, `caller_requested` | Yes | **Per bank** | Watermark job: processes the backlog present when it starts |
| `graph_maintenance` | none beyond bank | Yes | **Per bank** | Drains the relink and prune work sets to empty |
| `refresh_mental_model` | `mental_model_id`, optional `mode: "full"`, optional `automatic: true` | Yes | **Per key** = `mental_model:<id>` | |
| `export_bank`, `import_bank`, `clone_bank`, `export_documents`, `import_documents` | archive references | Yes | none | PORT in M6 |
| `vector_index_maintenance` | | Yes | none **UNVERIFIED** | Only with the optional per-bank HNSW job |

Dropped kinds: file-conversion retain and webhook delivery. Dropped claim features:
per-kind reserved worker slots, the bank-id round-robin rotation in the shared pool, and retain
"folding" (merging several pending retains for one document into one run) — plan D3.

---

## 2. Statuses and transitions

```
               submit
                 │
                 ▼
   ┌────────► pending ──── run(id) claims ────► processing
   │            │  ▲                               │
   │   cancel   │  │ retry-at / defer              │ success
   │            ▼  └───────────────────────────────┤
   │        cancelled ◄──────── cancel ────────────┤
   │            ▲                                  │ terminal error / retries exhausted
   │            │                                  ▼
   └── retry (API) ── failed / cancelled        completed      failed
```

| Status | Meaning |
|---|---|
| `pending` | Waiting. Claimable when `payload IS NOT NULL`, `next_retry_at` is null or past, and the serialization predicates (§3) pass |
| `processing` | Claimed by exactly one run (`run_token`, `claimed_at`) |
| `completed` | Ran to the end. `error_message` cleared, `completed_at` set |
| `failed` | Gave up. `error_message` set (≤ 5000 chars), `completed_at` set |
| `cancelled` | Stopped by request. **Sticky**: no worker write may overwrite it (§6) |

"Deferred" and "retry scheduled" are not statuses: both are `pending` with a future
`next_retry_at`. They differ only in bookkeeping (§5).

---

## 3. Claiming

### 3.1 Claim semantics (row level)

A claim is one transaction that:
1. Selects the candidate row(s) with `FOR UPDATE SKIP LOCKED`, requiring `status = 'pending'`,
   `payload IS NOT NULL`, `next_retry_at IS NULL OR next_retry_at <= now()`, and the
   serialization predicates below.
2. Re-checks those same predicates on the locked row (a row read unlocked in a sub-select may
   have been claimed by someone else in between; the re-check is what makes it fall out).
3. Sets `status = 'processing'`, `claimed_at = now()`, a fresh `run_token`, `updated_at = now()`.

`SKIP LOCKED` means two concurrent runs never wait on each other and never claim the same row.

### 3.2 Per-bank serialization (`consolidation`, `graph_maintenance`)

These kinds are interchangeable per bank: a second concurrent run would re-read the same
backlog and duplicate LLM work (consolidation) or convoy on row locks (graph maintenance, whose
drain locks its work-set rows without `SKIP LOCKED`, assuming a single runner per bank).

A candidate of one of these kinds is claimable only if **no other row of the same kind in the same
bank** is:
- `processing`, **or**
- `pending`, executable, due, and **strictly older** than the candidate — ordered by
  `(created_at, id)`.

Both halves are required. The `processing` half serializes across runs. The "strictly older
pending" half orders peers and stops one claim from taking several peers at once (several pending
rows for a bank arise from recovery and retry paths). The candidate can never match itself
because the comparison is strict. Rows of any other kind fall straight through.

Effect: **one in-flight consolidation per bank, oldest pending wins.** A scoped consolidation is
not deduplicated at submit (§4), so it simply queues behind the bank's running one.

### 3.3 Per-key serialization (`retain` for one document, `refresh_mental_model`)

Same shape, keyed on `serialization_key` **and** kind: a candidate with a non-null key is
claimable only if no other row with the **same bank, same kind and same key** is `processing`, or
is executable, due, `pending` and strictly older by `(created_at, id)`.
- Why kind is part of the match: document ids are caller-supplied, so a document could be named
  `mental_model:x`.
- Why order matters for retain: appending to a document is read-modify-write over its whole text;
  claiming in submission order makes the committed order equal the submitted order, and avoids
  paying for an extraction that would lose a compare-and-swap.
- Why for refresh: two concurrent refreshes of one model both write it, and in delta mode each
  moves the other's watermark.
- Null keys (multi-document batches, everything independent) are unaffected. Distinct keys run in
  parallel.

### 3.4 Host-driven claim (our runner)

Upstream polls and claims batches. Ours claims **one id**:

`run(id)`:
1. Open a transaction with the tenant GUC set (the message carries only the id; the tenant comes
   from the row via the narrow lookup in plan D2 or from the message envelope **UNVERIFIED** —
   decide in M2; the plan says the message carries only the id).
2. Try to claim **that row** under §3.1–§3.3.
3. Outcomes:
   - **Claimed** → execute (§5), then write terminal status (§6).
   - **Not pending** (already `processing`, terminal, or gone) → return; this is a redelivery or a
     duplicate. Never execute.
   - **Pending but blocked** by serialization, by `next_retry_at`, or by another run holding the
     row lock → return "blocked" without executing. The row stays pending; it will be re-enqueued
     by the **hand-off** (below) or by the maintenance sweep (§8.4).
4. **Hand-off on terminal write**: after any terminal write for a serialized kind, the runner
   finds the oldest claimable pending peer for the same bank (per-bank kinds) or the same
   `(bank, kind, key)` and enqueues its id. This replaces the poller's next poll.
5. **Delayed messages**: when the runner writes a future `next_retry_at` (retry or defer), it calls
   `enqueue` with a delay hint if the host transport supports one (SQS: ≤ 900 s). Delays beyond the
   transport's limit are picked up by the sweep. **The `enqueue` signature in plan D3 has no delay
   field; adding an optional `notBefore`/`delaySeconds` is a proposal for M2.**

---

## 4. Submission and dedupe

`submit(scope, kind, payload, options)` runs in one transaction:
- **Bank must exist.** If not, fail with a not-found error (upstream had raw FK violations
  surfacing as 500s). Some paths create the bank lazily in the same transaction (retain, mental
  model create) — the bank create and the op insert commit together.
- When the insert is **conditional** on what is queued (any dedupe option), first lock the bank
  row `FOR NO KEY UPDATE`. That serializes concurrent submits for the bank but does not block
  ordinary inserts that only take a key-share lock on the bank through the FK.
- The row is inserted **with its full payload in the same statement** (an insert-then-update left
  payload-less rows that no claim could ever pick up).
- After commit, `enqueue({id, kind})`.

Dedupe rules (the submit returns the surviving op's id plus `deduplicated: true`):

| Kind | Rule |
|---|---|
| `consolidation`, unscoped | Skip if another **unscoped pending** consolidation exists for the bank. `processing` does **not** count: a running consolidation fixed its watermark, so later facts need a new run. When skipping, fold the caller's `pending_refresh_tags` into the survivor's payload. A job submitting its own successor excludes its own id from the check |
| `consolidation`, scoped (`observation_scopes` set) | Never deduped |
| `graph_maintenance` | Skip if one is `pending` **or** `processing` (the job drains its queue to empty, so a running one covers work queued after it started). Also skip submitting at all when both work sets are empty for the bank, unless forced |
| `refresh_mental_model` | Skip if a refresh for the same `mental_model_id` is **pending**. Also skip if one is **processing** when the submit is automatic (`skip_if_in_flight`). An explicit submit that folds into a pending automatic one **releases its park** (clears `next_retry_at` and the automatic flag). A `mode: "full"` submit that folds into a pending plain one **upgrades** it to full |
| `retain` / `batch_retain` | Parent + all children inserted atomically in one transaction (a parent with no committed children could never resolve). A caller-supplied parent id that loses a uniqueness race resolves to the winner's op |

---

## 5. Execution outcomes, retry and defer

### 5.1 Before executing

At the start of `run`, after the claim, re-read the status; if `cancelled` (or gone, e.g. bank
deleted), stop without doing work. (Upstream does this check before executing; with our
claim-by-id it is implied by step 3 but cheap to keep.)

### 5.2 Classification of an execution result

| Result | Action | `retry_count` | `error_message` |
|---|---|---|---|
| Success | `completed` | unchanged | cleared |
| **Retry requested** (`RetryAt(t)`) | `pending`, `next_retry_at = t`, run token/claim cleared; `result_metadata.last_retry_error` = message (kept because completion clears `error_message`) | **+1** | set |
| **Defer** (`Defer(t, reason)`) | `pending`, `next_retry_at = t`, run token/claim cleared; optional metadata merged into `result_metadata` | **unchanged** | **not written** |
| Non-retryable error | `failed` | unchanged | set |
| Retryable error, budget left | → Retry with the kind's backoff | +1 | set |
| Retryable error, budget exhausted | `failed` | unchanged | set |
| Cancelled mid-run (checkpoint saw `cancelled`) | stop; no terminal write needed — the row already says `cancelled` | — | — |
| Wall-clock ceiling exceeded (§7) | `failed` with an explanatory message naming the stage | unchanged | set |

Defer is **never** a failure: it does not consume retries, does not set an error, and does not
record an outcome. Use it for "not yet": provider quota windows, min-refresh-interval parking,
lost append races.

### 5.3 Retry numbers

| Kind | Policy |
|---|---|
| All kinds except consolidation | Up to `max_retries = 3`; fixed backoff **60 s** between attempts (a ~4-minute window). Both configurable |
| `consolidation` | **Unbounded** retries with capped exponential backoff: `min(5 · 2^retry_count, 1800)` seconds → 5, 10, 20, 40, 80, 160, 320, 640, 1280, 1800, 1800 … Rationale: capping would silently strand the bank's backlog during a long outage. **Exception:** if another consolidation is already pending for the bank, do not retry this one — fail it and let the pending one cover the same rows (stops a retry storm, since each retain enqueues its own consolidation) |

**Non-retryable** (fail immediately, whatever the budget): invalid request, integrity/constraint
violations **except foreign-key violations** (those are races with a concurrent delete; a retry
finds a settled database), wrong embedding dimension, provider content-policy refusals,
provider auth rejections (401/403).

### 5.4 Defer numbers

| Reason | `next_retry_at` | Counted? |
|---|---|---|
| Provider says when its quota resets | that reset time | no |
| Min refresh interval (`mental-models.md` §4.3) | `last_refreshed_at + interval` | no |
| Lost append race on a document | `2 · 2^(n−1)` s, capped at **300 s**, multiplied by a uniform jitter in **[0.5, 1.5]**, where `n` is the 1-based deferral count kept in `result_metadata.append_conflict_defers`. **No cap on the number of deferrals** (an ever-older pending op with a rising counter is visible and recoverable; a cap would drop the user's turn) | no |
| Store backpressure | 120 s | DROP (store-owned banks only) |

### 5.5 Explicit retry (admin/API)

Allowed when the op is `failed` or `cancelled`, or `pending` with a future `next_retry_at` (run a
deferred op now). Single conditional update: → `pending`, clear error, completion, next-retry,
claim, run token; reset `retry_count = 0`. Coordinates with retention pruning by being one
conditional statement (if pruning won, report not-found).

A `batch_retain` parent (payload null) is not retried itself: re-queue its `failed`/`cancelled`
children (leave `pending`/`processing` children alone — resetting a processing child would race a
live run on the same document), then revive the parent to `pending` **only if** at least one
non-completed child remains; otherwise report a conflict.

---

## 6. Cancellation and terminal-write guarding

### 6.1 Cancel

- Only `pending` or `processing` ops are cancellable; anything else is a conflict.
- Single conditional update `status → 'cancelled'` guarded on the status still being
  `pending`/`processing` (an op that reached a terminal state between read and write wins and is
  reported as a conflict).
- Then, best-effort, roll the cancellation up to the parent (§6.3). The cancel stands even if the
  rollup fails.
- A bank-wide verb: a caller restricted to a tag scope may not cancel.

### 6.2 Cooperative stop

Cancellation is never preemptive. Long-running kinds check liveness at natural checkpoints — after
each committed consolidation batch, after each document of a retain — with one primary-key read.
If the row is `cancelled` or gone, stop cleanly after the current unit. **If the liveness read
itself fails, assume alive** (a DB blip must not abort work). Adding a checkpoint is all it takes
to make a kind cancellable.

### 6.3 Guarded terminal writes

| Write | Guard |
|---|---|
| `completed` | `WHERE status = 'processing'` **and** `run_token = <this run>` (our addition) |
| `failed` | `WHERE status <> 'cancelled'` and run token matches |
| retry (`pending` + `next_retry_at`, +1) | `WHERE status <> 'cancelled'` and run token matches. This is the write that would otherwise resurrect cancelled work |
| defer (`pending` + `next_retry_at`) | `WHERE status <> 'cancelled'` and run token matches |

If a guarded write updates zero rows, log and stop (the op was cancelled, deleted with its bank,
or reclaimed). A finished run must never turn into `failed` because its `completed` write
failed; the work already ran.

**Terminal-write durability.** Upstream retries a failed terminal write with backoff starting at
1 s, doubling to a 30 s cap, for up to **300 s**, then kills the worker so restart recovery hands
the row back. In a Lambda: retry within the remaining invocation time, then **throw** so the host
redelivers the message; the redelivered `run(id)` sees `processing` with a stale lease and
applies §8.4 recovery. Never requeue finished work.

### 6.4 Parent rollup (`batch_retain`)

Children store `parent_operation_id` in `result_metadata`. Whenever a child reaches a terminal
status (completed, failed, cancelled — **in the same transaction as the child's write**):
1. Lock the parent `FOR UPDATE`, skipping it if the parent is `cancelled` (an operator cancelled
   the batch; late children must not flip it back).
2. Read all siblings' statuses. If any sibling is not terminal (`completed`/`failed`/`cancelled`),
   stop.
3. Otherwise set the parent:
   - `failed` if any sibling failed — with an error message summarising the children's reasons
     (a real failure outranks a cancellation and carries a cause);
   - else `cancelled` if any sibling was cancelled — **without** `completed_at` (stopped, not
     finished);
   - else `completed` with `completed_at`.
4. Rollup errors are logged, never re-raised: the child's own status is the critical write.

**Orphan reconcile** (upstream runs at worker start; ours runs in the maintenance tick): find
`batch_retain` parents that are `pending` with null payload and **no non-terminal children**
(this includes parents with zero children), lock each, re-check it is still `pending`, and:
zero children → `failed` with an explicit message telling the operator the sub-batches were never
persisted and the source must be resubmitted; otherwise re-apply step 3. (Upstream's reconcile
counts only `completed`/`failed` as terminal here, so a cancelled child keeps a parent out of
reconcile; we treat `cancelled` as terminal, consistent with step 2.) Discovery must use a
plain equality on the parent-id key, not jsonb containment (the containment form forced one index
probe per parent and took minutes at tens of thousands of parents).

---

## 7. Stage deadlines

Upstream wraps each run in a wall-clock ceiling so a wedged task (a lock wait, a permit never
released) fails and becomes retryable instead of holding a slot forever:

| Kind | Upstream ceiling | Semantics |
|---|---|---|
| `retain` / `batch_retain` | 3600 s | **Absolute** total runtime |
| `consolidation` | 7200 s | **Idle**: every stage change (each committed batch) pushes the deadline a full ceiling into the future, so only a stall fires it |
| `refresh_mental_model` | 300 s (shares reflect's wall timeout) | Absolute |
| others | none | |

When a ceiling fires, the run is cancelled; the op is failed with a message saying which stage it
was in and which setting raises the limit; and the engine is told separately so the failure event
that the cancelled code path could not emit is still emitted (e.g. a consolidation-failed event).

**Our adaptation for a 15-minute Lambda:**
- The runner receives `deadlineMs` (from the host's remaining-time API) and passes it down as a
  stage budget.
- `consolidation` already works in **rounds**: at most `consolidation_max_memories_per_round = 100`
  facts per run (0 = unlimited); when the round limit is hit and work remains, it submits a
  successor consolidation (with its accumulated `pending_refresh_tags`, excluding its own id from
  dedupe) and completes. An automatic chain stops re-queuing when auto-consolidation is off; a
  caller-requested chain keeps draining. **Add a time condition**: end the round early when the
  remaining budget falls below a safety margin (e.g. 90 s **UNVERIFIED** number), then re-queue.
- `retain` sub-batches are sized (10k-token sub-batching in `retain.md`) so one child fits the
  budget; a child that cannot finish fails and retries normally.
- `refresh_mental_model` keeps the 300 s reflect ceiling (fits).
- Stage breadcrumbs (a current stage label per run) are kept for diagnostics and to drive the
  idle ceiling.

---

## 8. Maintenance (`engine.maintenance.tick({ budgetMs })`)

Upstream runs a leaderless loop in every process: a 60 s tick, each job on its own interval, the
first tick jittered by up to 60 s. Ours is a host-scheduled `tick` (for example an hourly scheduler pass
plus a retain-triggered consolidation enqueue). It discovers, enqueues, and returns; it never runs
the work itself. Discovery must stop when `budgetMs` is nearly spent and resume next tick.

**Idempotency is mandatory**: ticks may overlap (multiple scheduler invocations), so every enqueue
it performs goes through the submit-time dedupe of §4 inside the inserting transaction. A
discovery read that says "nothing in flight" is never trusted on its own.

**Discovery is cross-tenant** and runs through one narrow `SECURITY DEFINER` function per question
that returns only `(tenant_id, bank_id[, mental_model_id, …])` rows. Every follow-up
read/write sets the tenant GUC for that tenant.

### 8.1 Consolidation reconcile (upstream every 300 s; 0 disables)

Purpose: re-schedule banks whose facts were stranded (e.g. a consolidation failed terminally,
leaving facts neither consolidated nor failed and nothing to re-trigger them).

Discovery predicate, **per bank** (start from the banks table, never from a scan of facts):
1. The bank's own config does not explicitly set `enable_auto_consolidation` to false (cheap
   prune; the full hierarchy is resolved afterwards).
2. No `consolidation` op for the bank is `pending` or `processing`.
3. The bank has at least one fact with `consolidated_at IS NULL` and `fact_type` in
   (`experience`, `world`) — one probe of the unconsolidated partial index.
4. And that backlog is not made only of failed facts: first look at the **newest 100**
   unconsolidated facts (reading the index backwards); if any is not failed, the bank qualifies.
   Otherwise compare counts — unconsolidated facts vs failed facts, both from partial indexes —
   and qualify if the first is larger. (Relies on a failed fact never also having
   `consolidated_at`.)

Then for each returned bank: resolve the **full** config (global → tenant → bank) and enqueue only
if both `enable_observations` and `enable_auto_consolidation` are true.

### 8.2 Scheduled mental-model refresh (upstream check every 300 s; 0 disables)

Discovery: models whose trigger has a non-empty `refresh_cron` **or** `full_refresh_cron`, with
no `refresh_mental_model` op `pending`/`processing` for that model id (both partial indexes from
`data-model.md` §4.2 serve this). Due-ness is computed in the engine (`cron-parser`), UTC:
- `fired_since(cron, last)` ≡ the most recent cron boundary at or before now is later than
  `last`, or `last` is null. Invalid cron → skip that model with a warning.
- **Full due** ≡ `fired_since(full_refresh_cron, last_full_refreshed_at)` **and** (`last_full` is
  null or `last_refreshed_at` is null or `last_refreshed_at > last_full_refreshed_at`) — i.e. some
  refresh has run since the last full one (nothing to correct otherwise).
- **Plain due** ≡ `fired_since(refresh_cron, last_refreshed_at)`.
- If full is due, submit `mode: "full"` (it covers a plain one). Else if plain is due, first run
  the staleness check (`mental-models.md` §3) and skip when fresh. Full refreshes skip the
  staleness gate.
- Submit with `automatic = true` and `skip_if_in_flight = true`. A model whose last refresh failed
  is **paused** (submit returns `paused`, nothing queued).

### 8.3 Retention

| Target | Rule |
|---|---|
| `memory_audit` | Delete rows with `started_at` older than `audit_log_retention_days` (default −1 = keep forever) |
| Terminal operations | Upstream: `operation_retention_days` default **0 = never prune**; sweep every **900 s**; batch **1000** per bank per pass. Delete `completed`/`failed`/`cancelled` rows with `updated_at` older than the cutoff, oldest first, locking candidates `FOR UPDATE SKIP LOCKED`. **Keep a completed/failed child while its parent still exists** (the parent's rollup needs it). A **cancelled** child may be pruned, but first, in the same transaction, cancel a still-`pending` parent (so the cancellation signal is not lost) |
| Memory units / observations | **Our addition**: delete rows whose `expires_at` has passed, through the normal delete path so cascades (observation sources, links, mental-model retraction refreshes) run. Upstream has no memory TTL |

Deletes run in bounded chunks: chunk size **2000**, at most **1000** chunks per table per run, a
**0.25 s** pause between chunks, candidates claimed oldest-first with `FOR UPDATE SKIP LOCKED` so
concurrent sweepers take disjoint chunks; one cutoff computed per run (not per chunk); a short
chunk ends the run. Each chunk commits on its own. Upstream sweep interval: **3600 s**.

### 8.4 Queue sweep (our addition — replaces the poller)

Because nothing polls, the tick must also catch work the transport lost or could not delay long
enough:
1. **Due pending ops**: `pending`, executable, `next_retry_at` null or past, claimable under §3,
   and not touched for longer than a grace period (e.g. 2× the transport's visibility timeout
   **UNVERIFIED**) → re-`enqueue` their ids. Duplicate deliveries are harmless (§3.4 step 3).
2. **Stale leases**: `processing` with `claimed_at` older than the kind's ceiling (§7) plus a
   grace → treat as a dead run. Upstream's equivalent (a restarting worker reclaiming its own rows)
   resets to `pending` with `retry_count + 1` while `retry_count < max_retries`, else marks
   `failed` with a "too many recovery attempts" message — so a task that reliably kills its
   runner cannot loop forever — and rolls failures up to the parent. Clear `run_token` so the dead
   run's late writes are rejected.
3. **Orphan `batch_retain` parents** (§6.4).

### 8.5 Retain-triggered enqueue

After a retain commits, enqueue a consolidation (subject to the two bank flags) and a graph
maintenance job when deletes queued relink/prune work. Both are deduped (§4), so this is cheap.

---

## 9. Operation listing and details (read side)

- List per bank, newest first, paginated; optional filter excluding batch parents (marked in
  `result_metadata` as a parent).
- Each op reports a typed `details` object keyed by kind. Only `refresh_mental_model` has one
  today: `{ outcome, failure_reason }` (values in `mental-models.md` §4.4), written before the
  terminal status so it survives later refreshes.
- Progress for long ops (stage, processed, total) is merged into `result_metadata` with a jsonb
  merge so sibling keys survive.

---

## 10. Constants summary

| Constant | Value |
|---|---|
| `max_retries` (non-consolidation) | 3 |
| retry backoff (non-consolidation) | 60 s fixed |
| consolidation backoff | `min(5·2^n, 1800)` s, unbounded attempts |
| append-conflict defer | `min(2·2^(n−1), 300)` s × U[0.5, 1.5], unbounded count |
| error message cap | 5000 chars |
| terminal-write retry | 1 s doubling to 30 s, 300 s total (upstream) |
| retain ceiling | 3600 s absolute (upstream) |
| consolidation ceiling | 7200 s idle (upstream) |
| refresh ceiling | 300 s |
| consolidation round | 100 facts (0 = unlimited) |
| reconcile interval | 300 s |
| mental-model cron check | 300 s |
| op cleanup interval / batch | 900 s / 1000 |
| op retention | 0 days = off |
| retention sweep interval | 3600 s |
| retention chunk / max chunks / pause | 2000 / 1000 / 0.25 s |
| audit retention | −1 = forever |
| discovery "newest unconsolidated" probe | 100 |
| maintenance tick / first-tick jitter (upstream loop) | 60 s / up to 60 s |
