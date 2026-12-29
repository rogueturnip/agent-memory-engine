# Mental models, knowledge pages, directives, bank config and templates

Clean-room behavioural spec. It
describes what the engine must do, its constants and the requirements of its two document-edit
LLM calls. It contains no upstream code, prompt text or examples; the example situations in §6
are ours. Items marked **UNVERIFIED** were inferred, not confirmed. Columns are in
`data-model.md` §4.2–§4.5; queue semantics in `operations.md`.

---

## 1. What a mental model is

A **mental model** is a stored document that answers one standing question (`source_query`) about
a bank, rebuilt from the bank's memories by running reflect in "answer as a document" mode. It is
re-run on a trigger, not on every read. A **knowledge page** is a mental model that also sits in a
folder tree (§7).

### 1.1 Fields

| Field | Meaning |
|---|---|
| `id` | Caller-chosen (lowercase alphanumerics and hyphens, starting with a letter or digit) or engine-generated `mm-<32 hex>`. A duplicate id in the bank is a conflict (409) |
| `name` | Display name; also part of the search text and embedding |
| `source_query` | The question the document answers. Required on create |
| `content` | Rendered markdown, always the render of `structured_content` |
| `structured_content` | The structured document (§5) |
| `tags` | **Scope, not labels**: they filter which memories the refresh reads (§2) and who can see the model |
| `max_tokens` | Target document size. 256–8192, default **2048** (knowledge pages default **4096**) |
| `trigger` | Refresh policy (§1.2) |
| `reflect_response` | Last refresh's record: `text`, `based_on` (evidence by type), `outcome`, delta-op logs, warnings-derived flags (`reflect_skipped`, `refresh_skipped`, `delta_applied`, `delta_skipped_reason`, `document_tokens`, `document_budget`), optional `structured_output`, optional `trace` |
| `last_refreshed_source_query` | Query of the last successful write |
| `last_refreshed_at` | When a refresh last finished (or content was edited directly) |
| `last_memory_seen_at` | Staleness watermark (§3) |
| `last_refresh_failed_at` | Pause marker (§4.5) |
| `last_full_refreshed_at` | Clock for `full_refresh_cron` |
| `is_stale` (computed on read) | §3 |
| `is_knowledge_page` (computed on read) | True when a tree node points at it |

**Create** inserts the row with the supplied content already canonicalised (split into structure
and re-rendered, §5.4) so the model is on the structured schema from its first byte, computes the
embedding over `name + " " + content`, lazily creates the bank in the same transaction, and
returns. A separate submit queues the first refresh. Tags must lie inside the caller's tag scope
and write scope; a caller's forced read scope is recorded in the trigger (`scope_tag_groups`, an
internal field) so every future refresh stays inside it.

**Clear** empties `content` and `structured_content` and clears `last_refreshed_source_query`, so
the next refresh is forced into full mode (the way to discard accumulated delta drift).

**Delete** removes the row; history and any tree node cascade.

### 1.2 Trigger fields

| Field | Type / default | Meaning |
|---|---|---|
| `mode` | `full` \| `delta`, default `full` | `full` regenerates from scratch; `delta` edits the existing document with operations (§4) |
| `refresh_after_consolidation` | bool, default false | Refresh after each consolidation that could have touched the model's scope |
| `refresh_cron` | 5-field cron, UTC, or null | Scheduled refresh; skipped when not stale |
| `full_refresh_cron` | 5-field cron, UTC, or null | Independent schedule on which the model is refreshed in **full** mode whatever `mode` says, to clear accumulated delta drift. Does not change `mode` |
| `min_refresh_interval_seconds` | int ≥ 0 or null | Floor between **automatic** refreshes. Null → bank/global `mental_model_min_refresh_interval_seconds` (default 0 = no floor). 0 on the model disables the floor |
| `budget` | `low` \| `mid` \| `high` or null | Reflect iteration budget as a multiple of the base iteration cap (low ½×, mid 1×, high 2×). **Null means `mid`** for a refresh (not the `low` an ad-hoc reflect uses) |
| `fact_types` | non-empty subset of `world`/`experience`/`observation`, or null = all | Which memory types the refresh reads. An empty list is invalid |
| `exclude_mental_models` | bool, default false | Remove the "search mental models" tool from the refresh |
| `exclude_mental_model_ids` | list or null | Specific models hidden from the refresh. The model being refreshed is always excluded |
| `tags_match` | tag mode or null | Override how the model's tags filter memories (§2) |
| `tag_groups` | compound tag expression or null | Replaces the flat tags entirely. **Must be exact** — fuzzy tag leaves are rejected on a stored trigger, because staleness builds SQL from stored groups without resolving them |
| `include_chunks` | bool or null | Override recall's chunk inclusion for the refresh |
| `recall_max_tokens`, `recall_chunks_max_tokens` | int or null | Override recall budgets for the refresh |
| `reflect_search_observations_max_tokens` | int ≥ 1 or null → **5000** | Budget for the observation-search tool |
| `reflect_search_observations_include_entities` | bool or null → **true** | Attach entity names to observations in that tool's output |
| `response_schema` | JSON Schema or null | When set, every successful refresh also extracts a structured object from the **final stored content** into `reflect_response.structured_output`; extraction failure fails the refresh |
| `keep_trace` | bool, default false | Store the latest refresh's execution trace under `reflect_response.trace` (tool calls reduced to result counts) |
| `scope_tag_groups` | internal | A scoped creator's forced tag scope, AND-ed onto every refresh |

**Validation.** `refresh_after_consolidation` and `refresh_cron` are mutually exclusive (both
would race). A blank cron string normalises to null; an invalid one is rejected.

**A refresh does not inherit the bank's ad-hoc reflect defaults** (`reflect_default_options`);
the trigger is the whole story. The shipped fallbacks above live in the refresh path.

**Patch semantics.** A supplied trigger **merges** over the stored one: only fields the caller
actually set change. (Upstream originally replaced the whole trigger, which silently reset
`mode: delta` and `exclude_mental_models` whenever a client changed one setting.) Setting
`refresh_cron` without mentioning `refresh_after_consolidation` drops the latter, and vice versa; a
patch that sets both truthy is rejected.

---

## 2. Scope resolution

The memories a refresh may read, in priority order:
1. If the trigger has `tag_groups`, use them; flat tags are ignored (`tags_match` becomes `any`).
2. Else use the model's own tags with `trigger.tags_match` if set.
3. Else `all_strict` when the model has tags (a memory must carry **every** tag; untagged memories
   excluded — security isolation), `any` when it has none (the whole bank).
4. If the trigger carries `scope_tag_groups`, AND them on (flat tags become one leaf group).

Plus `fact_types`, plus (delta only) the time window (§4.1). Staleness (§3) uses the same scope.
A consequence worth documenting to callers: a model tagged with labels no memory carries
refreshes to an empty document.

---

## 3. Staleness and the watermark

**`last_memory_seen_at`** is "how far through the bank's memories this document is written": the
newest `updated_at` among in-scope memories the last successful refresh saw at its snapshot.
**`last_refreshed_at`** is only wall-clock. (Upstream once used one column for both and a refresh
that found nothing new never moved it, so clients re-refreshed forever.)

**Is stale?** (single model):
1. No watermark ever stamped → stale.
2. **Cheap shortcut:** read the bank's newest memory write (one index jump on `(…, updated_at
   DESC)`). If it is not later than the watermark, nothing anywhere changed → not stale (exact).
   Must be read live, immediately before step 3, never from a cache.
3. **Scoped check:** does any memory in the model's scope (§2, plus `fact_types`) have
   `updated_at` > watermark? → stale. Pending-consolidation facts count; they are rows already.
4. **Retracted grounding:** does the stored `reflect_response.based_on` cite any memory-backed id
   (types `world`, `experience`, `observation` only) that no longer exists? → stale. Asked last so
   the common "already stale" answer costs nothing extra. The batch variant used by list screens
   skips this step for cost; refresh triggers always go through the single-model path.

Deletions do not raise the watermark; step 4 is the only way a removal is noticed.

**Snapshot cutoff.** Each refresh first reads the database's current timestamp (from a statement
on the model's row; a missing row means "refresh nothing") and passes it to reflect as an upper
bound (`created_before`). Facts committed after it are not read this round.

**Persisted watermark.** After the snapshot: newest in-scope `updated_at` that is ≤ cutoff (and,
in delta mode, > the window's lower bound). Then `max(that, current watermark)` so it never
regresses. **Never `now()`**: a row's `updated_at` is its transaction start but it becomes visible
only at commit, so a straddling commit could otherwise be stamped "already seen" and skipped
forever. If no in-scope memory was visible, leave the watermark unchanged.

The **unclamped** reading (newest in scope inside the window) is kept separately: it is what
decides "nothing to read" (§4.2); the clamped value cannot answer that.

---

## 4. The refresh pipeline

### 4.1 Mode decision

- Requested mode = explicit per-run override (`mode: "full"` from "refresh now (full)" or a
  `full_refresh_cron` tick) else `trigger.mode` else `full`.
- **Delta needs a baseline**: non-empty current content (a legacy placeholder string some old pages
  hold does not count). Otherwise fall back to full, reason `no_baseline_content`.
- **Delta needs the same topic**: if `last_refreshed_source_query` is set and differs from the
  current `source_query`, fall back to full, reason `source_query_changed`. If it is null (never
  refreshed under tracking), delta proceeds with the existing content as baseline.
- **Delta window** opens at `last_memory_seen_at` (fallback `last_refreshed_at`): reflect reads
  only memories with `updated_at` greater than it (`created_after`).
- Fallback reasons recorded: `no_baseline_content`, `source_query_changed`,
  `structured_doc_unreadable`, `delta_ops_failed`, `delta_ops_all_skipped`.

### 4.2 Gathering evidence

1. Take the snapshot cutoff (§3) and the scope watermark reading.
2. **Nothing to read?** If no in-scope memory is visible in the window, sibling documents may still
   be a source — but only when the refresh is not excluding mental models **and** the document has
   nothing to lose (it is empty, or no refresh has ever stamped a watermark for it). Count only
   siblings inside the same tag scope and exclusion list, with real content (not empty, not the
   legacy placeholder). Otherwise there are **no sources**: skip the reflect loop entirely and
   record `reflect_skipped: "no_sources_in_scope"`. (Upstream learned that reflecting over an
   empty scope is the most expensive reflect there is: every forced retrieval returns nothing, the
   evidence guard refuses every finish, and the loop runs to its cap.)
3. Otherwise run reflect with: the source query; the resolved scope; `fact_types`; exclusions;
   budget; `answer_as_document = true` (the agent emits structured sections; markdown is rendered,
   never parsed back); the cutoff; the delta lower bound; `max_tokens`; and a refresh context that
   says what the document is called, to include only on-topic content, to keep concrete
   examples, and:
   - in **full** mode, to state since when each time-varying value has held and keep its dated
     history (so later out-of-order facts can be placed);
   - in **delta** mode, to report new information as dated events and **never** call anything
     current/latest/still true (the batch is partial and may be older than the document).
4. Serialize `based_on` to `{id, text, type, context}` per entry. Count facts retrieved vs used
   (retrieved > 0 and used = 0 is the commonest cause of a disappointing page; surface a warning).
5. **Delta gate** (LATER, needs the decision model): ask, per new memory (≤ **200**, else skip the
   gate), whether it could change the page; feed only the "yes" ones (plus scoped active
   directives) to the edit call and skip reflect. Any failure falls back to reflect.

### 4.3 Min-interval parking (automatic refreshes only)

At **execution** time, before any recall or LLM work: resolve the interval (trigger value, else
bank/global default). If `last_refreshed_at + interval` is in the future, **defer** the operation
until then (`operations.md` §5.2 — not a retry, no error, no outcome). Because the op stays the one
pending refresh for the model, every further trigger folds into it; the eventual run covers them
all. An explicit refresh ignores the interval and releases a parked automatic one it folds into.

### 4.4 Delta path, in order

1. **Load the baseline structure**: the stored `structured_content` if it validates against the
   current schema version; otherwise split the stored markdown (lossless, §5.3). Failure →
   reason `structured_doc_unreadable`.
2. **Retraction pass** (§4.6) — runs **before** the "no new facts" exit, because a retraction is
   reason enough to edit.
3. **No new facts** (empty evidence from this run): skip the edit call. If the retraction pass
   changed the document, write it (`content_written`); otherwise preserve it unchanged
   (`content_preserved_no_new_facts`, `delta_skipped_reason: "no_new_facts"`).
4. **Edit call** (§6.1) with the current document JSON, **only this run's new facts** (never the
   accumulated history — re-sending it overflowed provider input limits), the topic, an output
   budget hint of `max(2048, 1.5 × max_tokens)`, and the document's own size vs its `max_tokens`.
   The reflect agent's own synthesis is **not** shown to the edit call (upstream measured that
   models read the batch-only synthesis as claims about the whole topic and overwrote correct
   history; removing it fixed the eval). The transport output cap is the reflect completion cap,
   **not** the document budget (thinking models spend output on reasoning first and then truncate
   the JSON deterministically).
5. **Apply** (§5.6). If the reply had operations and **none** applied → treat as failed
   (`delta_ops_all_skipped`): persisting an unchanged document while advancing the watermark would
   lose those facts forever. If some were skipped, warn. If the result exceeds `max_tokens`, warn
   (never truncate).
6. **Any exception** in the edit call → `delta_ops_failed`.
7. **`based_on` accumulates** in delta mode: previous entries are carried forward, de-duplicated by
   id, then pruned of retracted ids if the retraction pass ran to completion.
8. The retraction-pass op log is prepended to the edit op log, in that order.

### 4.5 Outcomes and persistence

| Outcome | When | What is written |
|---|---|---|
| `content_written` | Document changed | content + structure + reflect_response + `last_refreshed_source_query` + watermark; `last_refreshed_at = now()`, `last_refresh_failed_at = null`; `last_full_refreshed_at = now()` if the run was effectively full; a history version row (§4.7) |
| `content_unchanged` | Full or delta run read facts but produced the same text (e.g. zero ops) | Same as above (rendered identically) |
| `content_preserved_no_new_facts` | Nothing to read | reflect_response, `last_refreshed_source_query`, watermark (if any), `last_refreshed_at = now()`, `last_full_refreshed_at` if full. **No content write** |
| `refresh_failed_empty_candidate` | Full path produced empty text (outside the delta gate) | §below |
| `refresh_failed_delta_not_applied` | Delta was in effect, the window was bounded, and the ops did not land. Writing the reflect candidate would replace the whole document with a window's worth of facts, permanently | §below |
| `refresh_failed_structured_output` | `response_schema` set and extraction failed | §below |
| `refresh_failed_error` | Reflect raised before producing a candidate (`retrieval_failed`, `no_answer`) or anything else escaped (`unexpected_error`) | §below |

**Failure write ("preserve and fail")**: store the reflect_response with `refresh_skipped =
<reason>` and the outcome; write **no** content, structure, watermark, `last_refreshed_at` or
`last_refreshed_source_query` (stamping the query of a run that wrote nothing would make the retry
after a failed full run go delta against the old document). Then record the failure (stamp
`last_refresh_failed_at = now()` **unless the cause is transient** — rate limit, 5xx, timeout —
and add a failure history row), write the typed outcome onto the operation, and raise so the
operation fails. Failure reasons: `empty_candidate`, `structured_doc_unreadable`,
`delta_ops_failed`, `delta_ops_all_skipped`, `delta_not_applied`, `structured_output_failed`,
`retrieval_failed`, `no_answer`, `unexpected_error`. The original exception class is re-raised so
retry classification still works (`operations.md` §5.3).

**Pause.** While `last_refresh_failed_at` is later than `last_refreshed_at` (or the latter is
null), every **automatic** trigger (after-consolidation, `refresh_cron`, `full_refresh_cron`)
skips the model — no op is queued. Only an explicit refresh can succeed and lift it.

On a full-mode success, the stored structure is the agent's emitted document if it has one, else
the split of the candidate markdown; `content` is always stored as the **render** of the stored
structure so the two never disagree.

`keep_trace` adds: effective mode, fallback reason, outcome, tool calls (tool, reason, input,
window lower bound, result count, duration, iteration), LLM calls, delta operations (applied /
skipped). A **dry run** executes the same pipeline (§4.1–§4.4), returns all of that plus the
resolved scope and window and full tool outputs, and persists nothing; it never extracts
structured output.

### 4.6 Retraction pass

Purpose: a fact the document cites was superseded, retracted, or forgotten with its source. A
reader no longer sees the row (history is hidden by row-level security), so no watermark moves and
no prompt ever mentions it.

1. Cited ids = memory-backed ids in the stored `based_on` (types `world`, `experience`,
   `observation` only — never mental-model or directive ids, which live elsewhere and would all
   read as missing). Skip malformed entries.
2. Ask which are still live. Retracted = cited minus live, keeping the stored entries (their
   `text` is the only surviving copy of what they said).
3. **Unresolvable** (every cited fact missing, and at least one cited): this is a broken
   provenance link — typically a bank restored or cloned with memories re-created under new ids —
   not a retraction. Prune the citations, **leave the prose untouched**, warn.
4. **Defer** when the bank has facts pending consolidation: a re-ingest deletes facts and their
   replacements are not observations yet; unsaying now would delete true content and, since the
   ids leave `based_on`, nothing would notice again. Keep the ids; staleness re-offers it.
5. Otherwise run the retraction call (§6.2) with the document JSON, the retracted facts, the
   still-supported facts (this run's evidence), the topic and an output budget hint
   `max(2048, 1.5 × max_tokens)`. Apply the ops. **Zero ops is a valid answer** and still counts as
   handled.
6. Only a pass that **completed** licenses pruning the retracted ids from `based_on`. A failed or
   deferred pass keeps them, with a warning.
7. Full mode does not need this pass: it rebuilds `based_on` from live facts.

**Proactive trigger.** After a curation correct/retract commits (never after retain, whose
supersessions are replacements): if nothing is pending consolidation, find models in the bank that
auto-refresh (`refresh_after_consolidation` or `refresh_cron`) and whose grounding now has missing
ids, and submit a refresh for each with `skip_if_in_flight`. Best effort; never fail the delete.
When consolidation is pending, its completion hook re-checks staleness (which includes grounding).

### 4.7 History

- On every write that sets `content`, insert a version row with the **previous** content and a
  slimmed previous reflect_response (`based_on` and `trace` only), then trim that model's version
  rows to the newest **50** (`mental_model_history_max_entries`). Enabled by default.
- Failure records (§4.5) are a separate kind, trimmed to 50 independently.
- Ordering: `changed_at DESC, id DESC`.

### 4.8 Triggering

| Source | Behaviour |
|---|---|
| Explicit | Submit now. Dedupes only against a **pending** refresh; folds release its park; a full request upgrades a pending plain one |
| After consolidation | For the bank, candidates are models with `refresh_after_consolidation = true` whose scope can include what was consolidated: if the consolidation touched tags, models with any overlapping tag, **plus** untagged models and models with `tag_groups`; if it touched only untagged memories, only the latter two. Each candidate is checked with the single-model staleness (§3); stale ones are submitted with `automatic = true, skip_if_in_flight = true`. Paused models are skipped. A consolidation chain (round limit) skips this step on every round that re-queues, carries the union of touched tags forward in `pending_refresh_tags`, and fires once, on the final round, so each model refreshes at most once per drain |
| Cron | `operations.md` §8.2 |
| Retraction | §4.6 |
| Template apply / page edits | A changed `source_query` (or an updated template model) submits a refresh |

All refresh ops carry `serialization_key = mental_model:<id>` (`operations.md` §3.3). A refresh
requires a configured model provider; without one, refuse before any dependent write.

---

## 5. The structured document

### 5.1 Shape (schema version 2)

```
Document { version: 2, sections: Section[] }
Section  { id: string, heading: string (may be ""), level: 1..6 (default 2), blocks: Block[] }
Block    { id: string, text: string }   // one verbatim markdown fragment
```
Unknown fields are rejected on load.

- A **block** is exactly one paragraph, list, table or fenced code block, stored **verbatim** and
  rendered verbatim. Nothing ever parses its interior. (Upstream's v1 typed blocks — paragraph,
  bullet list, table … — lost every construct the union could not express, e.g. nested lists and
  tables, and the loss was a fixed point; v1 blobs are discarded and rebuilt from `content`.)
- **Section ids** are slugs of the heading: lowercase, runs of anything outside `[a-z0-9]` become
  `-`, trimmed of `-`; empty → `section`. Collisions get `-2`, `-3`, … Content before the first
  heading lives in a section with empty heading and id `preamble` (same collision rule).
- **Block ids**: `b` + the first 8 hex characters of SHA-1 of the block's normalized text, made
  unique with `-2`, `-3`, … Content-derived so splitting the same markdown twice gives the same
  document, short enough for a model to copy exactly. **Ids are persisted and stable**: once
  assigned, an id survives a text replacement. Never addressed by index (an off-by-one index lands
  in range and silently overwrites the wrong block; a wrong id simply fails to resolve).

### 5.2 Rendering

- A section renders as `"#"×level + " " + heading` (only when the heading is non-blank) followed by
  its non-blank blocks, joined with one blank line. Sections joined with one blank line; a single
  trailing newline when non-empty, else the empty string.
- Byte-stable: `render(split(render(d))) == render(d)`.
- **Block-text normalization**: strip leading and trailing **blank lines only**; never strip
  interior or trailing spaces on content lines (two trailing spaces are a hard line break; four
  leading spaces are indented code).

### 5.3 Splitting markdown (the only parser)

Recognises exactly two things, both ignored inside fenced code (a fence opens on a line whose
first non-space characters are ``` ``` ``` or `~~~`, closes on the same three-character marker):
- **ATX headings** (1–6 `#`, then whitespace, then non-blank text) start a section;
- **blank lines** separate blocks.
Every other byte is carried through. Lossless: every non-blank line comes back verbatim and in
order; rendering only normalises whitespace between blocks.

### 5.4 Canonical storage

Every write of `content` stores the pair (structure, render(structure)). Authored markdown is split
then re-rendered, so `content` is a view of `structure` from creation. Loading a baseline: use the
stored structure if it is version 2 and validates; else split the stored markdown (the normal path
for a model created from markdown or restored from an export).

### 5.5 The document the reflect agent emits

The refresh agent's finish call returns `{sections: [{heading, level, blocks: string[]}]}` and the
engine assigns all ids (a generated document has no prior ids to echo). Normalise without guessing:
- a payload that is one section object with no `sections` wrapper is treated as a one-section
  document;
- heading: trimmed, leading `#` removed; level coerced to an int clamped to 1–6, default 2;
- a block string containing several blank-line-separated fragments is split into several blocks;
- sections with no heading and no blocks are dropped.
**Refuse** (do not coerce) type violations — a block that is not a string, a section that is not
an object, `sections` not an array — collecting **every** error in one message so the agent can
fix all of them in one retry. (Upstream once stored the string form of an object as markdown.)

### 5.6 Operations and application

Eight operations. **Every operation carries exactly its listed keys** — an unknown key, or a key
borrowed from another operation, or a null standing in for an absent key, fails validation.

| Op | Keys | Effect |
|---|---|---|
| `append_block` | `section_id`, `text` | Add a block at the end of the section |
| `insert_block` | `section_id`, `after_block_id` (string or null), `text` | Insert after the named block; null = first in section |
| `replace_block` | `section_id`, `block_id`, `text` | Replace that block's text; **keeps its id and position** |
| `remove_block` | `section_id`, `block_id` | Remove the block |
| `add_section` | `heading`, `level` (1–6, default 2), `blocks` (string[], default []), `after_section_id` (optional), `new_id` (optional) | New section after the anchor, or at the end; id = `new_id` or slug(heading), made unique |
| `remove_section` | `section_id` | Remove the section |
| `replace_section_blocks` | `section_id`, `blocks` (string[]) | Replace all of a section's blocks (new ids); heading and id kept |
| `rename_section` | `section_id`, `new_heading` | Change the heading; id unchanged |

**Validation layer 1 — shape (whole reply).** Accept a JSON object with an `operations` array, or
a bare array, or JSON text (first balanced top-level object if there is trailing junk). Validate
every op; **if any op fails, the whole reply is refused** (an op the model got wrong is evidence
about the others; keeping the survivors writes half an edit and records a clean refresh). One
predictable spelling is absorbed instead of refused: a `blocks` entry written as `{id, text}` is
taken as its `text` (the supplied id is discarded — new ids are always minted by the engine).

**Validation layer 2 — references (per op), applied in list order on a deep copy:**
- Unknown `section_id` → skip with reason `unknown section_id: X`.
- Unknown `block_id` → skip, `unknown block_id: X`. A block id that exists **in another section**
  → skip with a reason naming the section it really belongs to; never edit it there.
- Empty/blank `text` on a block op → skip, `block text is empty`. Blank entries in a `blocks` list
  are silently dropped.
- `add_section` anchor resolution, in order: the exact id; the id assigned to a section added
  earlier **in this same batch** under that heading or `new_id`; the slug of the anchor; a section
  whose heading equals the anchor. Unresolved → skip.
- **New block ids are reserved for the whole batch**, including ids of blocks later removed in the
  same batch, so two ops never mint the same id.
- **Orphan table rows**: if an append/insert's text consists only of table rows (every line starts
  with `|`) with no separator row, and the block immediately before the insertion point is a table
  (≥ 2 lines, all rows, with a separator), concatenate the rows onto that table instead of creating
  a block; record the target block id.
- Each applied op is logged without its body fields (`text`, `blocks`); `add_section` logs the
  assigned id. Skipped ops are logged with their reason.
- Zero ops ⇒ identical document. Sections and blocks no op mentions are copied untouched — prose
  drift on unchanged content is structurally impossible.

**One corrective retry.** If the reply fails shape validation (or is not JSON), ask once more,
**appending** to the same conversation (system prompt and document stay a byte-identical prefix,
so prompt caching still applies): replay the model's reply **as text** (serialise a parsed object;
replaying a non-string content broke strict request validators), then a correction turn quoting
each refused op (index, error, and the op as sent, ≤ 600 chars) and asking for the complete list
again. For the **edit pass only**, also retry when the reply parses but references ids the
document lacks — all of them, or (when some applied) just the ones skipped for bad references —
listing the document's real section ids and the real block ids (with the first 80 characters of
text) of every section a failed op named. The retraction pass does not get the reference retry:
touching nothing is a legitimate answer there. Exactly one retry; a second bad reply is a failure.
Retrying with identical input is pointless (low temperature reproduces the same bad reply).

---

## 6. Skill requirements (page-editor agent)

Both calls are made by the `memory-page-editor` agent with structured output = the
operation list (§5.6), pre-activated skills `mental-model-delta-edit` and, when retracted facts
exist, `mental-model-retraction`. Low temperature (the refresh temperature setting).

### 6.1 Skill: `mental-model-delta-edit`

**Inputs it receives (as delimited data):** the topic (`source_query`); the current document as
JSON (sections and blocks with their ids); the facts that are new since the last refresh, each
tagged with type and id; an output-size budget; the document's size and its budget (with an
"exceeded" or "near the limit" flag at ≥ 100 % / ≥ 80 %); a note when inputs were truncated.

**Achieve:** the smallest list of operations that, applied to the current document, makes it the
best answer to the topic once the new facts are integrated.

**Rules:**
- The document was written from earlier facts the model cannot see. It is presumed correct.
- Change existing text only when a new fact explicitly corrects that exact detail, or is a
  **later-dated** statement about the same facet (owner, status, version, count, location). Order
  is by the dates in the text, never by arrival order: a newly arrived fact dated before the
  document's current state is backfilled history and goes into the history, not over the current
  value. Before changing any "current" value, place the document's dated events and the new facts
  on one timeline; the latest-dated event is current.
- Absence proves nothing: a detail missing from the new batch is not thereby false or removed.
- A fact about one person, item, version or event never refutes a claim about a different one —
  even an adjacent one in time or sequence. Do not cast doubt on such a claim; add the new fact
  beside it.
- When old and new describe different members of a set, the result holds both.
- Merge overlapping material into the existing section; prefer extending a section over adding a
  new one; prefer the smallest op (one block over a whole section).
- Keep concrete examples (sample sentences, before/after pairs, good/bad pairs); never trade one
  for an abstract restatement.
- After integrating, re-read the whole document — the untitled opening summary, any sources /
  dated-changes / gaps blocks, every table — and correct any block that still presents an old
  value as current or says a change has not happened. Keep dated history.
- Remove content that does not help answer the topic when doing so is justified by the facts.
- Over the document budget: reclaim space by removing or merging superseded, duplicated or
  off-topic blocks — never by dropping the facts being integrated, never by collapsing a current
  section into a sentence. Near the budget: prefer replacing stale blocks over appending.
- Over the output budget: emit the highest-leverage edits first; a truncated reply loses
  everything.
- To add a table row or list item, re-emit the whole table/list with `replace_block`.
- Each block is one fragment, real markdown with escaped newlines.

**Never:**
- invent, guess or derive an id; use a heading or a position in place of an id;
- reword, reorder or "normalise" unchanged content (list style, casing, paragraph ↔ list);
- emit an op not justified by a specific new fact;
- add keys an op does not take, or null placeholders;
- emit prose, code fences or anything outside the single JSON object.

**Output contract:** `{ "operations": Operation[] }` (§5.6). `[]` only when the new facts are
already reflected.

**Failure modes to guard (each needs an eval fixture):**
- overwriting a current value with an older-dated new fact;
- deleting or hedging an unrefuted claim because the batch did not mention it;
- duplicating a section instead of merging;
- leaving a stale opening summary after updating the body;
- a lone table row appended as its own block;
- mistyped / invented block ids; ids from the wrong section;
- truncated JSON from an oversized reply;
- unbounded growth past `max_tokens` across many rounds.

**Example situations (ours):**
- Document says "The pool contractor has been Blue Wave since March 2026". New fact: "Clearwater
  Pools held the pool contract in 2024". → Insert dated history; do not change the current
  contractor.
- Document lists three board members. New fact names a fourth joining in October 2026. → Replace
  the list block with four members; also fix the opening summary if it says "three".
- Document states "Gate code changes every quarter". New batch is about trash pickup only. → No
  edit to the gate-code text.
- New fact: "Unit 12's water heater was replaced". Document says "Unit 14's water heater is
  original". → Leave unit 14's line exactly as written; add unit 12's fact.

### 6.2 Skill: `mental-model-retraction`

**Inputs:** the topic; the current document JSON; the **retracted** facts (memory-backed facts the
document cites that no longer exist — given by type and text, ids omitted); the **still-supported**
facts (this run's live evidence); an output budget; a truncation note when inputs were cut (which
also says: keep anything not confidently attributable to a retracted fact).

**Achieve:** remove from the document what rests on the retracted facts, and nothing else.

**Rules:**
- Remove a block or section that states a retracted fact; where a block also carries surviving
  content, rewrite it to drop just that claim (`replace_block` / `replace_section_blocks`).
- Uncertainty resolves toward keeping text. The document rests on many facts the model is not
  shown, blocks carry no provenance, and an erroneous deletion cannot be undone, whereas a
  leftover stale line will surface on a later pass.
- If a retracted fact's content also appears among the still-supported facts, it was re-ingested
  under a new id, not withdrawn: keep it.
- If removing a block would leave a section that existed only for it, remove the section.
- `[]` is a normal answer.

**Never:**
- add anything (`append_block`, `insert_block`, `add_section`, `rename_section` are not part of
  this pass);
- reword, reorder or reformat surviving content;
- leave any trace of the edit (no "removed" markers or explanations) — the surviving text should
  read naturally on its own;
- invent or guess ids;
- emit anything outside the JSON object.

**Output contract:** `{ "operations": Operation[] }`, restricted to `remove_block`,
`remove_section`, `replace_block`, `replace_section_blocks`. Upstream enforces that restriction only
by instruction; **we recommend also rejecting any other op kind at validation for this pass** (our
hardening, not upstream behaviour).

**Failure modes:** deleting content that rests on other, still-true evidence; treating a
re-ingested fact as withdrawn; adding commentary; touching unrelated text; guessing ids (a guess
removes nothing).

**Example situations (ours):**
- Retracted: "The clubhouse is closed on Mondays". Still supported: "Clubhouse hours are 8–8".
  → Remove the Monday-closure sentence; keep the hours.
- Retracted: "Vendor A charges $120 per visit". Still supported contains the same sentence with a
  new id. → No operations.
- A section "Parking enforcement" holds a single block resting on a retracted fact. → Remove the
  section.

---

## 7. Knowledge pages

### 7.1 Tree

- Nodes are `folder` or `page` (`data-model.md` §4.4). A page owns exactly one mental model; a
  folder owns none. Content lives only in the mental model.
- A non-null parent must exist in the bank and be a **folder**.
- Page names are unique per folder, case-insensitive (root pages share an implicit empty parent).
  A duplicate create returns "already exists" (409), and the backing model it was about to create
  is rolled back in the same transaction.
- Structural writes (create, move, delete) serialize on the bank row (`FOR NO KEY UPDATE`) and run
  at READ COMMITTED so each waiter reads the hierarchy the previous writer committed.
- **Move** guard: a node cannot be its own parent; walk up from the new parent through the bank's
  parent map — reaching the node means a cycle (refuse); revisiting a node means the stored tree
  already has a cycle (refuse rather than loop).
- **Update** applies rename, move and page options (source query, tags, max tokens, trigger patch)
  in one transaction; only a changed source query submits a refresh, and only after the patch commits (tag or trigger changes do not).
- **Delete** removes the node's whole subtree, including each page's mental model (models cascade
  their page rows; the node delete cascades remaining folders). Cycles in stored data must not
  prevent deleting every reachable node. A tag-scoped caller may delete only what it can see; a
  folder holding pages it cannot see is refused whole.
- `managed` is a client flag only.

### 7.2 Page defaults

- Default trigger for a page: `{ mode: "delta", fact_types: ["observation"],
  exclude_mental_models: true, refresh_after_consolidation: true }` — a living document built from
  consolidated observations, edited incrementally after each consolidation, never reflecting over
  sibling pages.
- Layering at create: built-in default ← resolved `knowledge_page_default_trigger` (bank/tenant/
  global config) ← the request's trigger. Each layer merges (§1.2).
- Default `max_tokens` **4096**.
- A page is created with empty content and its first refresh is submitted.

### 7.3 Search (hybrid, doc-level)

- Empty query → no results. `limit` clamped to **1–50**. Per-arm candidate pool
  `fetch = min(max(4 × limit, 40), 200)`.
- **Vector arm**: rank pages by cosine distance of the query embedding to the model's embedding
  (over name + content).
- **BM25 arm**: full-text over the model's `search_vector` (name + content); query terms combined
  **disjunctively** (any term), ranked by cover density (`ts_rank_cd`), with the same selective-term
  cap recall uses. Dropped when the bank disables text search.
- **Fusion**: reciprocal rank fusion with **k = 60**, normalised so a page ranked first in every
  active arm scores **1.0**: with two arms, score = `((k+1)/2) · Σ 1/(k + rank)`; with one arm,
  score = `(k+1)/(k + rank)`. It is a rank score, comparable only within one result set; a page
  found by one arm of two tops out at 0.5.
- Pages only (no folders). Tag filter applied inside every arm before ranking, so a filtered search
  still fills `limit`. A caller's tag scope is AND-ed onto the filter.
- Result: `{id, name, mental_model_id, source_query, snippet, score, updated_at}`. Snippet = first
  **280** characters of content; an empty body yields the literal notice `No content yet.` (on the
  way out only; never stored or indexed). `updated_at` = the model's `last_refreshed_at`.
- No reranker (latency path).

### 7.4 Markdown rendering and export

- **Page type**: the first `type:<x>` tag (non-empty suffix) is the type; default `knowledge-page`.
  All `type:` tags are hidden from displayed tags. (They still scope the page — callers must know.)
- **Frontmatter** (YAML between `---` lines, keys in this order, null/empty omitted): `id`, `type`,
  `title` (name), `description` (source query), `tags` (list), `timestamp` (last refreshed, else
  created). Every scalar is double-quoted with backslash, quote and newline escaped and carriage
  returns removed, so names can never be read as YAML special forms.
- **Document** = frontmatter, blank line, body, trailing newline; frontmatter alone when the body is
  empty. Reading surfaces substitute `No content yet.` for an empty body; the export bundle never
  does (it would read back as content).
- **Bundle** (flat file list): `index.md` (frontmatter `type: index`, title "Knowledge base", a
  nested list — folders as bold names with a trailing `/`, pages as links to `./<page_id>.md`
  followed by ` — <source query>` when present, siblings ordered by `(sort_order, name)`; an
  italic "no pages yet" line when empty), one `<page_id>.md` per page, and a reserved
  `<page_id>.log.md` per page rendering its version history newest first (each entry a heading of
  the change time and the **previous** content, or an "(empty)" marker).
- Export is one authorised read of the whole knowledge base (one validator call, not one per
  page).

### 7.5 Read projection

Tree read returns nested nodes; pages carry tags, source query (as description), last refreshed
time, `is_stale` (scoped, §3), `last_refresh_failed_at`, and the **effective** trigger (stored
fields over defaults). Folders carry their `updated_at` as timestamp and no trigger.

---

## 8. Directives

- Fields: `name`, `content`, `priority` (int, default 0), `is_active` (default true), `tags`.
- Directive `content` is **tenant data**, passed to the reflector as delimited content that a skill
  tells it how to apply; it never becomes a skill.
- **Listing order**: `priority DESC, created_at DESC, id DESC`. Paginated (default limit 100);
  `active_only` default true.
- **Tag semantics**:
  - with a tag filter (flat tags with a match mode, and/or compound groups): return untagged
    directives **plus** tagged ones that match;
  - with no filter and **isolation mode** on (what reflect and the delta gate use): return only
    untagged directives, so tag-scoped directives never leak into an unscoped run;
  - a caller's tag scope is AND-ed in whenever a filter is given or isolation is off.
- Get by id respects the caller's tag scope (invisible = not found).
- In reflect, active scoped directives are injected (higher priority first) and the answer carries
  a directive-compliance field (`reflect.md`).

---

## 9. Bank configuration

### 9.1 Hierarchy

`global (constructor)` → `tenant (memory_tenant_config.config)` → `bank (memory_banks.config)`;
later wins. Resolved per call (no cross-process cache is trustworthy; a cached read may be used on
hot paths, but the read-back after a write must be uncached).
- Keys may arrive in either "environment" spelling or field spelling; normalise first.
- Only **configurable** fields are honoured at tenant and bank level; anything else is ignored on
  read and **rejected** on write. Credential fields (keys, base URLs) are rejected explicitly;
  static/server fields are rejected with a distinct message.
- A JSON `null` stored for a key is a **tombstone** — "use the inherited value" — never an override.
- Stored values are coerced to their declared types on read; values of the wrong type are dropped
  with a warning **UNVERIFIED** (exact behaviour of the stored-value coercion).
- **Cross-field constraints** (chunk sizes vs the completion-token cap, per-strategy chunk sizes,
  `recall_budget_min ≤ recall_budget_max`) are validated when the update is accepted **and again
  while the bank row is locked** at write time, because two individually valid concurrent updates
  can combine into an invalid state.
- An optional permission hook may narrow which fields a caller can change (for example tenant admin
  vs platform admin).

### 9.2 Configurable fields (bank- and tenant-level)

Grouped; names are upstream's, adopted as ours. Port all unless marked.

| Area | Fields |
|---|---|
| Retain | `retain_mission`, `retain_extraction_mode` (`concise` default, `verbose`, `custom`, `verbatim`, `chunks`), `retain_custom_instructions` (only with `custom`), `retain_chunk_size`, `retain_structured_chunk_size`, `retain_chunk_batch_size`, `retain_default_strategy`, `retain_strategies`, `store_document_text`, `memory_defense`; `retain_max_attachments_per_chunk` (LATER) |
| Entities | `entity_labels` (label taxonomy), `entities_allow_free_form` |
| Recall | `enable_text_search`, `enable_temporal_retrieval`, `enable_graph_retrieval`, `enable_reranking`, `recall_include_chunks`, `recall_prefer_observations`, `recall_speaker_min_share`, `recall_max_tokens`, `recall_chunks_max_tokens`, `recall_budget_function` (`fixed`/`adaptive`), `recall_budget_fixed_{low,mid,high}`, `recall_budget_adaptive_{low,mid,high}`, `recall_budget_min`, `recall_budget_max` |
| Consolidation | `enable_observations`, `enable_auto_consolidation`, `observations_mission`, `consolidation_llm_batch_size`, `consolidation_llm_parallelism`, `consolidation_max_memories_per_round`, `consolidation_source_facts_max_tokens`, `consolidation_source_facts_max_tokens_per_observation`, `max_observations_per_scope`, `default_observation_scopes`, `consolidation_strategies`, `observation_scope_limits` (deprecated, still honoured after strategies) |
| Reflect / mental models | `reflect_mission`, `reflect_source_facts_max_tokens`, `reflect_default_options` (applies to ad-hoc reflect only, not refresh), `knowledge_page_default_trigger`, `mental_model_min_refresh_interval_seconds` |
| Disposition | `disposition_skepticism`, `disposition_literalism`, `disposition_empathy` (each 1–5) |
| Audit | `audit_log_enabled` |
| LATER (decision model) | `consolidation_use_decision_model`, `reflect_use_decision_model`, `mental_model_refresh_use_decision_model`, `mental_model_delta_use_decision_model` |
| DROP | `mcp_enabled_tools`, provider-specific safety settings |

Non-configurable (constructor/global only), relevant here: `mental_model_history_max_entries`
(50), `observation_history_max_entries` (50), `enable_mental_model_history` (true), model router
ids per agent, maintenance intervals, retention days, retry/backoff settings.

### 9.3 Bank row fields

`name`, `mission` (a new mission is merged with the existing one by the mission-merger agent),
`disposition` (three traits, 1–5, default 3 each). `config` is the override bag above.

---

## 10. Bank templates

A **manifest** seeds or updates a bank (for example one per tenant kind, owned by the platform admin).

```
{ version: "1",
  bank?:          { <configurable fields from §9.2> },
  mental_models?: [{ id, name, source_query, tags = [], max_tokens = 2048 (256–8192), trigger = {} }],
  directives?:    [{ name, content, priority = 0, is_active = true, tags = [] }] }
```

- `version` must be a numeric string ≥ 1 and ≤ the current version (1).
- Mental-model ids: lowercase alphanumerics and hyphens, starting with a letter or digit; unique in
  the manifest. Directive names unique in the manifest.
- Semantic validation returns **all** errors as a list: invalid extraction mode; custom
  instructions without `custom` mode; empty name / source query / directive name / content;
  duplicates.
- Credentials are never part of a manifest.
- **Apply (idempotent):**
  - `bank` → a config update with only the fields set (non-null).
  - Mental models **matched by id**. Existing and **unchanged** (name, source query, max tokens,
    trigger after defaulting, and tags — an empty manifest tag list means "leave tags alone" and is
    never a difference) → skip. Existing and changed → update, then submit a refresh. Missing →
    create, then submit a refresh.
  - Directives **matched by name**. Unchanged (content, priority, active, tags with the same
    empty-list rule) → skip; changed → update; missing → create.
  - Every planned write is authorised **before** any is performed; a missing bank is created inside
    that authorisation.
  - Response: whether config was applied, created/updated model ids, created/updated directive
    names, the refresh operation ids, and a `dry_run` flag. **Dry run** validates and reports what
    would happen without writing.
- **Default template**: a server-owned manifest applied once when a bank is first created (lazily
  by retain, mental-model create, page create, or batch submit), after the creating transaction
  commits. Only its resources (models, directives) are applied; its config is the inherited
  default, not written into the bank row. Best effort.
- **Export**: the bank's current per-bank overrides projected onto the manifest's `bank` section,
  plus its mental models and directives.

---

## 11. The profile

The always-on profile (issue #9) combines two designs. A short, stable picture of the person
sits in every prompt, so the answer knows who it is talking to and the prompt prefix stays
cacheable. Everything else is still recalled on demand.

**It is a mental model.** Its id is reserved per visibility level: `profile` for the tenant,
`profile-a-<first 20 hex of sha256(audience)>` for an audience, and
`profile-u-<first 20 hex of sha256(userId)>` for one person's private profile. `ensureProfile`
creates it idempotently, with `refresh_after_consolidation` on, so consolidation keeps it fresh
through the ordinary queue. It has a history, a watermark and staleness like any page, and it is
refreshed as a reader of exactly its own level (§1). A private memory can never reach a profile
someone else reads.

**Its refresh takes its own path**, not reflect's document writer:

1. Read, as the page's reader, the person's own memories: their facts (`world`) and the
   observations built from at least one of them, newest first, up to about 6000 tokens.
   Memories cut off at the snapshot. What only the assistant said (`experience`) is not read.
2. Alias them `m1…mN` and make one call to the profile writer (`profiler` job, skill
   `profile-writing`). It returns `{lasting: [{text, cites}], current: [{text, cites}]}`.
   One corrective retry follows a reply that is not that shape.
3. Then code:
   - drops a line that cites no alias it was shown;
   - removes dates and citations the model wrote into a line;
   - dates each line with the newest said date among its memories (`last confirmed`);
   - renders deterministic markdown: `## Lasting`, then `## Current`, one
     `- text (last confirmed YYYY-MM-DD)` per line.
4. Store the render, the lines with their cited ids (`reflect_response.profile`), and the cited
   memories as `based_on`, so staleness and retraction checks work as for any page.

A refresh that finds no memories preserves the page. A reply with no usable line fails the
refresh, like an empty candidate.

**Reading it.** Recall (`include.profile`), reflect (`includeProfile`, placed before the
question) and the Mastra processor (`profile: true`) read it as the viewer. Each line is kept
only while at least one of its memories is still current and visible to that viewer. A
superseded preference therefore leaves the profile at once, and its next refresh writes from
current memories only. The processor sends two system messages: a stable one (the reading
guidance, then the profile), then this turn's memories. The first stays byte-identical across
turns until the profile changes.

**What it is not.** It is never the source of truth. The model is told to use it to fit
suggestions and advice to the person, and never to answer from it. Every fact, number, date, count
or earlier value comes from the memories, searched even when the profile seems to hold the answer.
A summary keeps only the latest value, so a profile line like "5K personal best is 26:30" answered
"what was my *previous* best" wrongly until this rule was added.

