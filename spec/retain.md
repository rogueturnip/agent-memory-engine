# RETAIN — behavioural specification

Clean-room spec. It describes behaviour, constants and intent only. Implementers work from this
document, public documentation and published algorithms, never from the reference source.
Anything marked **UNVERIFIED** was inferred and should be confirmed with black-box golden runs.

---

## 1. Purpose and vocabulary

RETAIN turns caller content into durable memory for one tenant ("bank"): it chunks the text,
asks an LLM for structured facts, embeds each fact, resolves the entities each fact names
against the bank's entity registry, and links facts to each other (temporal, semantic, causal).

- **Item** — one submitted piece of content.
- **Document** — the unit of replacement. Every stored fact belongs to exactly one document.
- **Chunk** — a contiguous slice of a document body, the unit of extraction and of delta diffing.
- **Fact / memory unit** — one extracted statement, with embedding, dates, entities, tags.
- **Entity** — a bank-scoped named thing with a canonical name, a mention count and a last-seen time.

## 2. Request shape

A retain call carries a bank id and a list of items. Per item:

| Field | Meaning |
|---|---|
| `content` (required) | Text. May be plain prose, a JSON array of conversation turns (objects), or JSONL. |
| `context` | Free text describing the source; passed to extraction and stored on each fact. |
| `event_date` | When the content happened. Optional; absent means "no timestamp", not "now". |
| `metadata` | String map. Keys with null values are dropped on intake. |
| `document_id` | Optional. Items sharing one id form one document. |
| `entities` | Caller-supplied `{text, type}` list, merged with extracted entities. |
| `resolve_entities` | Default true. False means the caller's names are taken literally (§11.1). |
| `tags` | Visibility-scope tags, copied onto every fact from the item. |
| `observation_scopes` | `per_tag` \| `combined` \| `all_combinations` \| `shared` \| explicit list of tag lists. When absent, the bank default is stamped onto the fact at write time, so later default changes never re-scope old facts. |
| `update_mode` | `replace` (default) or `append`. |
| `force_reextract` | Internal only (re-process flow). Disables both "nothing changed" shortcuts (§7, §8). |

The call returns, per submitted item and in submission order, the list of created fact ids,
plus aggregated LLM token usage and a "processed content tokens" figure: `0` means
"known to be nothing re-extracted", `null` means "unknown, bill the full content". When two
partial results merge, `null` is contagious.

## 3. Intake order

1. **Writable check** on the bank.
2. **Multi-document split.** With no batch-level document id, if items name more than one
   document id — or some items name one and others none — group by id (an item with no id
   becomes its own freshly generated document; it is never folded into a neighbour). Run each
   group as an independent retain, at most **8 groups concurrently**, and stitch ids back into
   submission order.
3. **Secret/PII screening** per item (§14). Redact rewrites the item in place (and the raw
   body that will be stored). Block removes the item; if every item is blocked, fail the call
   (HTTP 422). Blocked items still occupy their slot in the result, with an empty id list.
4. **Document id resolution.** Batch id, else the single id all items share, else (on a retry of
   an async operation) the id recorded on that operation, else a new UUID. Record the id on the
   operation so a retry reuses a generated id.
5. Append handling (§4.2), stale guard (§4.3), then delta (§7) or the streaming path (§8).

## 4. Document semantics

### 4.1 Replace (default)
The first write of a new version, inside the same transaction as the first chunk write:
lock the document row; collect the outgoing version's fact ids; delete observations derived from
any of them and clear the "consolidated" marker on their surviving co-sources; enqueue
graph-maintenance work (re-link victims in other documents, prune candidates for entities that
may now be orphaned); delete the outgoing facts, chunks and links; upsert the document row,
**preserving its original `created_at`**. A re-ingest that extracts zero facts still performs
this deletion.

### 4.2 Append
Read the stored body and its content hash (or "absent"). Prepend the stored body as an extra item
carrying all of the first caller item's fields. If every part is a JSON array of objects, merge
them into **one** JSON array so the stored body stays valid JSON; otherwise join parts with a
newline. Then reprocess the whole body — delta (§7) makes unchanged chunks free.

**Monotonicity guard:** an append's resulting body must extend the stored one — either the stored
text is a strict prefix, or (for JSON arrays) the new array is longer and its leading elements
equal the stored ones under canonical, key-sorted serialisation. Duplicate keys in any object make
the comparison fail. Violations abort the append rather than truncate the document.

**Append CAS:** every write is conditioned on the stored hash still equalling the base hash read
above. A mismatch raises a "concurrent append" conflict; the caller retries on top of the newer
document. Under replace semantics the equivalent situation silently drops the loser.

### 4.3 Stale guard (best-effort)
Before extraction, if the document's `updated_at` is later than this request's start time:
replace → skip entirely, return empty id lists and processed tokens `0`; append → raise the
concurrent-append conflict. The correctness backstop is the per-batch row lock plus hash check
(§8).

## 5. Sub-batching (async ingress)

Large submissions are cut into sub-batches before RETAIN, by token count (default tokenizer
`o200k_base`, **UNVERIFIED** as the right choice for us), budget **10,000 tokens** per sub-batch.

- Items are packed greedily in order; an item that would overflow the open sub-batch starts a new one.
- An item over budget on its own is cut along its **native chunk boundaries** (§6) into runs that
  fit, each run becoming a single-item sub-batch with the item's fields copied. A run's text is the
  original span of the source when it can be located and re-chunks to exactly the same chunks;
  otherwise the chunks are re-joined, and if even that would re-split differently, each chunk is
  emitted alone.
- Every slice of an oversized item carries the **complete** document body (for an append: stored
  base + new tail) and its hash, so the document row is never written with a fragment.
- Slices pass a running `chunk_index_offset` so chunk ids do not collide across slices.
- Sub-batches of one document run sequentially (concurrency 1).

## 6. Chunking

Default max chunk length **3,000**; all lengths are counted in **Unicode code points**, never
UTF-16 units. A separate "structured" limit (defaults to the chunk length) bounds a single
conversation turn or JSONL line kept whole. Chunking must be **idempotent**: re-chunking any output
chunk returns it unchanged (chunk ids and delta hashes depend on it).

Dispatch:
1. Text at or under the limit → one chunk, verbatim.
2. Parses as a JSON array whose every element is an object → **conversation mode**.
3. Parses as a single JSON object → one chunk if within the structured limit, else plain-text split.
4. Two or more non-blank lines, every one a JSON object (a trailing CR is stripped) → **JSONL mode**.
5. Otherwise → recursive plain-text split.

**Recursive plain-text split.** Separator preference list, most to least preferred: blank line
(`"\n\n"`), newline, `". "`, `"! "`, `"? "`, `"; "`, `", "`, space, and finally the empty separator
(per code point). Choose the first separator that occurs in the text. Cut so that each separator
stays attached to the **start of the following piece** (the first piece has none). Drop empty
pieces. Pack pieces greedily: a piece shorter than the limit joins the open buffer unless that
would push the buffer over the limit, in which case the buffer is emitted first. A piece at or over
the limit closes the buffer and is split recursively with the remaining separators, or emitted
whole if none remain. Each emitted buffer is whitespace-trimmed at both ends and dropped if empty.
**No overlap.**

**Conversation mode.** Serialise each turn as compact JSON (non-ASCII preserved). Size of a group is
2 for the brackets plus each turn's length plus 1 for its comma. Start a new group when adding a
turn would exceed the limit and the group is non-empty. A turn whose own serialisation exceeds the
structured limit closes the group and is plain-text split with budget `min(structured, max)`.
Output groups as JSON arrays; if nothing was emitted, emit the whole array.

**JSONL mode.** Same packing with each line costing its length + 1 and groups re-joined with `\n`.

Before chunking, decoded JSON is scrubbed of lone surrogates. Inline image placeholders take a
separate path that packs prose and images together with a cap of **8 attachments per chunk**; the
details are out of scope here (**UNVERIFIED**).

## 7. Delta retain

Runs only on the first sub-batch of a replace or append, never with `force_reextract`.

1. Load the stored chunks and the document hash. Bail to the streaming path when there are no
   stored chunks or any lacks a hash.
2. For an append, if the stored hash no longer equals the append's base hash, raise the conflict.
3. Re-chunk the new body (the complete body for an oversized slice; the prepended contents for an
   append). Hash each chunk with SHA-256 of its UTF-8 bytes. Classify each index as
   **unchanged** (same hash at the same index), **changed**, **new**, or **removed**.
4. No unchanged chunks → fall back to a full retain (exception: an oversized replace slice whose
   body strictly extends the stored one updates metadata only).
5. If the stored hash already equals this body's hash but some chunks differ, an earlier sliced
   retain was interrupted: fall back to streaming, which resumes slice by slice.
6. Nothing changed or removed → metadata-only update (tags, retain params, metadata on surviving
   facts), conditioned on the hash.
7. Freshness recheck before the LLM call: if the hash moved, re-diff against the current chunks;
   identical → metadata only; still different → fall back to streaming.
8. Extract and embed only changed+new chunks. In one transaction: lock the document row and abort
   to streaming if its hash moved; update document metadata/body; supersede the facts of changed
   and removed chunks (kind `revised`; facts are append-only, data-model §3.2), retiring the
   observations derived from them, and delete those chunks; sync tags
   and metadata on surviving facts; write the new chunks, facts and links.
   A removal-only change must still run this write, not the metadata-only path.

## 8. Streaming pipeline (the default path)

Every non-delta retain uses one producer/consumer pipeline, however small.

- **Producer:** extract and embed one chunk at a time (chunks within an item run in parallel),
  queueing results bounded by both item count (2 × batch size) and an estimated byte budget
  (**128 MB** per retain). Stop at the first failed chunk; nothing further commits.
- **Consumer:** drain in batches of up to **100 chunks**. Per batch: entity resolution on its own
  connection (read-heavy, outside the write transaction), then one write transaction that locks the
  document row, checks the hash (later batches abort if another request took the document over —
  replace drops the rest, append raises), performs §4.1 on the first batch, stores chunks with
  global indices, inserts facts, entity postings, temporal and causal links. Semantic links are
  **not** written per batch.
- **Recovery:** if the stored document already carries this body's hash and has committed chunks,
  skip extraction for chunks whose hash is already stored and keep their facts. An operation
  checkpoint ("facts committed for document X") lets a retry skip straight to the final pass; only
  the call starting at chunk offset 0 may take that whole-document skip.
- After all batches: flush deferred entity stats and co-occurrences (§11.6), then one
  **final semantic pass** over all new units (§13.2).
- Zero facts overall still creates/updates the document row.
- Chunk id = escape(bank) + `_` + escape(document) + `_` + index, where `~` → `~7E` and `_` → `~5F`
  inside each component, making the mapping injective.

## 9. Fact extraction

### 9.1 Modes
`concise` (default), `verbose`, `custom` (caller-supplied guidelines replace the selectivity
section; falls back to concise when empty), `verbatim` (LLM supplies only metadata; the fact text is
the chunk), `chunks` (no LLM: one `world` fact per chunk, no extracted entities — only
caller-supplied ones). Causal extraction is on by default (off in verbatim). Temperature **0.1**;
max completion tokens **64,000**; content-validation retries default **3** (so 4 attempts).

### 9.2 Per-chunk request
System part is bank-agnostic and cacheable. The per-request user part holds, in order: the bank's
optional retain mission (as a priority focus block), chunk position "i/N", the event date written
both as a long human date (weekday, month day, year) and ISO, or "Unknown"; the context or "none";
metadata key/values; and the chunk. The bank's display name is never injected as a narrator.

### 9.3 Prompt requirements — fact extraction
Must:
- Extract only facts worth recalling months later: identity and relationships, preferences and
  habits, significant events and decisions, plans/deadlines, expertise, project context and
  constraints, and sensory/emotional detail that characterises an experience. Merge related
  statements into one fact.
- Skip greetings, filler acknowledgements, process chatter and repeats.
- Resolve coreference (a role mentioned alongside a name becomes "Name (role)").
- Rewrite relative time expressions as absolute dates using the event date.
- Mark each fact as an `event` (datable; set start and end, equal for a point event) or
  `conversation` (ongoing state; no dates). A year-only or month-only reference spans the whole
  period (first to last day); never collapse to its first day or to the event date.
- Classify `fact_type`: `world` for anything about the user or others — including preferences,
  rules, corrections and constraints voiced to an assistant — and `assistant` only for what the
  agent itself did, tried, found or recommended.
- Return entities as a flat array of strings (people, organisations, places, key objects,
  abstract themes), including `user` when the fact is about the user.
- Write in the input's language and script; never translate; keep names, identifiers, code and
  quotations verbatim (unless an output language is configured).
- With causal extraction: each fact may reference at most **2** earlier facts in the same response,
  only by index lower than its own, with relation `caused_by`.
- With labels configured: fill the `labels` object per §9.5.
Must not: invent dates or values, emit few-shot example content, wrap the answer in another object.

**Output schema (our words):** object with `facts`: array of objects with `what` (1–2 sentences),
`when`, `where`, `who`, `why` (each a string, `"N/A"` when absent — or nullable when the
"optional dimensions" switch is on), `fact_kind` (`event`|`conversation`), `occurred_start`,
`occurred_end` (ISO strings or null), `fact_type` (`world`|`assistant`), `entities` (string array),
`causal_relations` (array of `{target_index, relation_type}`), `from_attachments` (1-based
attachment numbers), and `labels` when configured. Verbose mode asks for the same keys with
exhaustive detail; verbatim omits `what` and `why` and requires exactly one entry per chunk.

**Said or inferred (NEW in 0.3.0, issue #10).** Each fact may carry `"inferred": true` when it
is the extracting model's own conclusion rather than something said ("is often tired", from "I
work nights"); skill `memory-fact-extraction` v7. Only a literal `true` marks it. Rewording,
resolving a date or naming whom a pronoun meant is still said. The mark is stored in
`memory_units.inferred`, once, and never changes (data-model §3.1).

**Failure modes to guard against:** entities as objects instead of strings; prose inside
timestamp fields (optionally constrain them with an ISO date[-time] pattern); invented "N/A"
substitutes under strict schemas; drifting to another language on English input; forward or
self-referencing causal indices; a top-level bare array or wrapper object.

### 9.4 Lenient parse and repair
- Accept `{facts:[…]}` or a bare array of objects. Anything else → retry with a corrective user
  turn restating the required envelope (empty facts is legal); on the last attempt, **fail loudly**
  — never commit a document with zero facts because of a broken envelope.
- Per fact, treat empty, `[]`, `{}` and case-insensitive `"N/A"` as absent. Fact text comes from
  `what`, else legacy `factual_core`, else `text`. A fact whose text key is missing entirely is
  malformed; one whose text key is present but empty is silently skipped.
- `fact_type`: `assistant` → stored `experience`; `world` → `world`; anything else → consult
  `fact_kind` (`assistant` → `experience`), otherwise `world`. `fact_kind` outside
  {conversation, event, other} becomes `conversation`.
- Stored fact text = `what`, then `When: <when>`, `Involving: <who>`, `<why>` for those present,
  joined with `" | "`. (`where` is requested but not composed or stored — **UNVERIFIED**.)
- Events missing `occurred_start`: infer from the fact text relative to the event date (midnight
  of the result): last night/yesterday −1 day; today/this morning/afternoon/evening/tonight 0;
  tomorrow +1; last week −7; this week 0; next week +7; last month −30; this month 0; next month
  +30. Missing end = start. Non-events carry no occurred dates.
- Timestamps that fail ISO parsing, or whose year is 1 or 9999, become null.
- `mentioned_at` = the item's event date (null when absent).
- If malformed facts exist and fewer than **80 %** of returned facts survived, retry with a
  corrective turn listing the keys the model used and the valid keys. If every fact is still
  unusable after the last attempt, fail with a diagnostic naming the keys seen.
- Strip ASCII control characters (except tab, LF, CR) and lone surrogates from fact text, entity
  names, context and chunk text; drop entity names that become blank.
- A provider "max tokens unsupported" error fails with configuration guidance; rate-limit,
  content-policy and auth failures are surfaced as their own error classes.

### 9.5 Labels / taxonomy
A bank may define label groups: `key`, `description`, `type` ∈ {`value`, `multi-values`, `text`,
`multi-text`, `map`}, enumerated values (with descriptions) for value types, `optional`
(default true), `tag` (default false), and nested typed `fields` for `map`. A switch
`entities_allow_free_form` (default true) decides whether ordinary entities are still extracted.
Each label becomes an entity string `key:value` (maps recurse as `key:field:value`); enumerated
values not in the allowed set are discarded; `none`/`null`/`n/a` are ignored; duplicates are
case-insensitive. Labels-only mode keeps only label entities. Groups with `tag: true` also copy
their `key:value` strings into the fact's tags. Label entities are matched exactly, never fuzzily.

### 9.6 Output-too-long splitting
On an output-length overflow, split the chunk and extract both halves in parallel, recursively.
Stop (drop that piece) when its trimmed length is ≤ **500**. A JSON array of ≥ 2 elements splits at
the middle element; a one-turn array splits that turn's `content` in half; other JSON gives up.
Plain text splits near the midpoint, searching ±20 % of the length for the last `". "`, `"! "`,
`"? "` or `"\n\n"` (in that order of preference) and cutting after it.

### 9.7 Post-processing
- Map per-chunk causal indices to batch-global ones; drop out-of-range targets.
- Verbatim: keep one fact per chunk; its text is the chunk; merge entities from extras.
- **Ordering offsets:** add `i × 10 ms` (i = fact position across the whole call) to each fact's
  start, end and `mentioned_at`, so ties never occur.
- Reject degenerate facts (empty, only punctuation/whitespace, or ≤ 2 non-alphanumeric
  characters) and remap causal relations around the gaps; a relation to a rejected fact is dropped.
- An item-level `fact_type` override, when given, replaces every fact's type.

### 9.8 Corrections and changed values said in conversation (NEW in 0.3.0, issues #7 and #8)

Extraction marks a fact that replaces something the person said before (skill
`memory-fact-extraction` v5), with the claim in their words:

- `corrects`: they say what is true instead. The old fact was never true.
- `retracts`: they only withdraw it.
- `updates`: a value that changed over time ("I moved to Denver", "my new personal best is
  25:50"). The old fact was true, until the new one took effect. Only for a state with one value
  at a time, never for something that happened.

The assistant's own words never replace anything.

After every document of the request is written (`src/retain/corrections.ts`), for each mark:

1. Candidates: the 5 current facts nearest the claim, semantic (floor 0.3) and BM25 fused by
   reciprocal rank, read **as the speaker**, so only facts they can see are shown. Facts written
   by the same request are never candidates.
2. One call (job `corrector`, skill `correction-target`, temperature 0) picks the candidates the
   claim states, by the ids it was shown (`m1`…), or none. An unparsable reply, an id it was not
   shown, or a failed call picks none.
3. What is picked is superseded (`corrects` or `updates`, the marked fact in its place) or
   retracted, with the speaker as `said_by`, the claim as `statement` and the turn's own date as
   `said_at`; observations citing it are retired.

For an `updates`, a fact with a tally that is not a stated total is never a candidate: a thing that
happened (a purchase, a trip) stays, whatever the model would pick.

Picking none stores the new fact and changes nothing else. `corrections: "off"` on the request
skips this (`curation.correct` uses it: it already says which fact is meant).

Recall returns a current fact with everything it replaced (`RecallFact.earlier`), oldest first,
following each link back (Austin ← Denver ← Boston, at most 10), read as the viewer. An update
carries `until`: when the fact after it took effect, its event date, else when it was said. That
end is derived, never written onto the old fact. It renders beside the current value ("(before
this: "The user lives in Boston." until Thu, Jun 1, 2023)"), so "where did I live before
Denver?" and "what was my previous best?" are answered without reading history.

## 10. Embedding text

The embedded string differs from the stored text: `fact_text`, then — if a date exists
(start, else `mentioned_at`) — ` (happened in <D>)`, or ` (happened from <D1> to <D2>)` when the end
differs, where a date renders as month name + year; then ` [e1, e2, …]` listing the fact's entity
names. A separate `text_signals` string (entity names plus start/end rendered "Month D YYYY"
without leading zeros) is stored for lexical search.

## 11. Entity resolution

### 11.1 Intake
Per fact: extracted names (always resolvable) plus the item's caller-supplied names (carrying the
item's `resolve_entities`). On a case-insensitive clash the caller's flag wins (resolvable only if
both are). Collapse whitespace runs to one space, trim, drop blanks and names longer than
**512** code points, dedupe case-insensitively per fact (keeping the stricter flag). Each mention
carries its fact's other names as "nearby" context and the fact date (start, else `mentioned_at`).

### 11.2 Candidate selection
Default: trigram probe. For each distinct non-label name, fetch existing non-label entities whose
lowercased canonical name is trigram-similar to it at a probe threshold of
`max(0.3, merge floor)`, ranked by similarity, at most **200** per name, names queried in batches
of **100**. Label names are matched by exact lowercase equality. Fallback (no trigram index):
load every entity and keep those equal to, containing, or contained in the name; truncate to 200
by exact match first, then closest length, then highest mention count. Also fetch co-occurrence
rows touching the candidates.

### 11.3 Compatibility gates (both must pass before scoring)
1. Trigram similarity (§12.1) of the two names ≥ **merge floor 0.3**.
2. Word compatibility. Extract numbers from each name (digit runs with optional dotted parts;
   strip leading zeros; drop an all-zero fractional part so `4.0` ≡ `4` but `3.10` ≠ `3.1`). If each
   name has a number the other lacks, they are different things. Otherwise, if both names have
   fewer than two words they are compatible; else every word of the shorter name must match some
   word of the longer, where words match when equal, one is a prefix of the other, or their
   Ratcliff/Obershelp ratio is ≥ **0.6**.

### 11.4 Score
If the trigram sets are identical, score = **1.0**. Otherwise

score = 0.5 · R(mention, candidate) + 0.3 · C + 0.2 · T

- R: Ratcliff/Obershelp ratio of the lowercased names.
- C (only when the mention has nearby names): Σ over nearby names that co-occur with the candidate
  of w(name) / |nearby|, with w(name) = 1 / √max(degree(name), 1) and degree = number of distinct
  entities that name co-occurs with. The denominator is unweighted on purpose.
- T: when both a last-seen time and a mention date exist and they are less than 7 days apart,
  1 − days/7; else 0.

Pick the best-scoring candidate; reuse it if round(score, 6) ≥ **0.6**. Otherwise create.
Literal (non-resolving) mentions skip scoring: reuse an entity only on case-insensitive equality.

### 11.5 In-batch clustering of new names
Among names about to be created (excluding labels and literal mentions), if there are 2–**250**
distinct lowercased names, find all pairs with trigram similarity ≥ **0.5** that also pass the word
compatibility gate, union them, and give each cluster one canonical name: most mentions, then
shortest, then lexicographically smallest. (A prefix-filtered set-similarity join may be used; it
must return exactly the brute-force pairs.) Above 250 names, skip clustering and log. A cluster's
first-seen date is its earliest member date. Inserts are conflict-tolerant; on conflict, re-read by
lowercase name using the database's own lowercasing.

### 11.6 Deferred statistics
After the write commits: for each entity, `mention_count += mentions in this batch` and
`last_seen = max(last_seen, latest mention date)`; for every unordered pair of entities on the same
fact (stored ordered by id), `cooccurrence_count += occurrences` and
`last_cooccurred = max(existing, latest fact date, or now)`. Apply updates sorted by key.

## 12. Similarity measures

### 12.1 Trigrams (match PostgreSQL `pg_trgm`)
Lowercase; split into words = maximal runs of Unicode letters/digits (underscore and everything
else separate); pad each word with two leading spaces and one trailing space; collect every
3-code-point window into a set. Similarity = |A∩B| / |A∪B|, or 0 when both are empty. Pin values
against real Postgres on fixtures including emoji, accents, CJK, hyphens and apostrophes.

### 12.2 Ratcliff/Obershelp gestalt matching
Ratio = 2·M / (|a| + |b|), where M is found by taking the longest common contiguous substring,
then recursing on the unmatched left parts and right parts. Implement from the 1988 published
description, without junk heuristics. Because the 0.6 cutoffs above were calibrated on another
implementation, recalibrate them on our fixtures.

## 13. Links

All links are rows `(from, to, type, weight, entity)`, de-duplicated by a unique key, inserted
sorted by (min id, max id, type, entity) for deadlock-free lock ordering.

**When.** Causal links are written with their document. Temporal and semantic links are found
once per request, after every document of it has committed (documents are written up to four at
a time). The "batch" below is therefore every fact the request wrote, across its documents.
Temporal neighbours are one query per slice of 100 units. Semantic neighbours are one query per
unit, with the `fact_type` written in, because each type has its own partial HNSW index and
Postgres orders by an index only against a constant (searched with
`hnsw.iterative_scan = strict_order`).

### 13.1 Temporal
Unit date = `occurred_start`, else `mentioned_at`; units without one get none. Window **24 h**.
Weight = max(0.3, 1 − Δhours/24). For each new unit, take up to **20** nearest same-`fact_type`
units before and **20** after (by date), keep the 20 nearest, link new → existing (no window cut
here — **UNVERIFIED** whether intended). Within the new batch, for each unit link bidirectionally
to up to 20 following same-type units still inside the window. Finally cap each `from` unit at its
**20** heaviest temporal links.

### 13.2 Semantic
Cosine similarity, threshold **0.7**, clamped to [0, 1], restricted to the same `fact_type`.
Streaming path: after all batches, for each new unit, approximate nearest neighbours in the bank,
**top 20**, seeds processed 1,000 at a time with parallelism 4; links point new → neighbour.
Delta path: ANN top **50** against the bank before the write, plus an in-memory all-pairs pass
within the batch (top 50, both directions, no self-links, zero/non-finite vectors excluded).

### 13.3 Causal
For each fact's `caused_by` relation to an in-batch target: link fact → target, weight **1.0**,
skipping self-links and invalid indices. Retain writes only `caused_by`.

## 14. Secret/PII screening

Policy per bank: `enabled` (default off) and rules `{on, action}`, action ∈ {`allow`, `redact`,
`block`}; an unknown action or empty `on` is a validation error. The built-in detector is
`sensitive_data`. Screening runs before extraction; a malformed policy fails the retain (fail
closed). Oversized-item bodies are redacted once, before slicing, and their hash taken after.

Detection categories (build patterns from each vendor's published token format; anchor on ASCII
token boundaries so secrets adjacent to CJK text are still found; specific prefixes before
generic ones):
- **AI providers:** Anthropic, OpenAI (project, admin and legacy keys), Google API keys and OAuth
  tokens, xAI, Groq, Hugging Face, Replicate, Perplexity, Databricks, and our own API key format.
- **Cloud:** AWS access key ids, session tokens and secret keys; DigitalOcean.
- **Source control / registries:** GitHub (fine-grained PAT, classic, app, user, refresh, OAuth),
  GitLab PAT, npm, PyPI.
- **Payments / commerce:** Stripe secret and restricted keys, Square, Braintree, Shopify.
- **Messaging / email:** Slack tokens and webhooks, Twilio key and account SID, SendGrid, Mailgun,
  Discord bot, Telegram bot.
- **Credentials:** Postgres, MySQL and MongoDB URLs with inline passwords; PEM private keys; JWTs.
- **PII:** US SSN; payment cards of 13–16 digits (spaces/dashes allowed) that pass Luhn, are not
  a single repeated digit, are not part of a longer digit run or decimal, and do not overlap a UUID.

Each match is replaced with `[REDACTED:<category>]`. The decision records matched categories and
per-hit fingerprints: < 6 characters → fixed mask; 6–15 → first 2 + `...` + last 2; > 15 → first 4
+ `...` + last 4. The raw value never leaves the screen. Non-allow decisions emit an audit entry
and a webhook.

## 15. Tables written

`documents` (body, content hash, retain params, tags, timestamps), `chunks` (id, index, text,
hash), `memory_units` (text, embedding, event/occurred/mentioned dates, context, fact type,
metadata, chunk and document ids, tags, observation scopes, text signals, attachment ids),
`entities`, unit↔entity postings, `entity_cooccurrences`, `memory_links`; deletes and requeues in
observations on replace; operation metadata (document ids, commit checkpoints); a transactional
outbox row for the completion webhook, written exactly once.

## 16. Follow-on work (non-fatal)

After any successful insert: enqueue consolidation when observations and auto-consolidation are
enabled (both default on); enqueue graph maintenance (no-op when nothing was queued); reconcile
per-bank vector-index coverage. Also emit the retain-completed event.

## 17. UNVERIFIED items

1. Whether ANN seeds can link to themselves in the final semantic pass.
2. Causal indices after an output-too-long split: second-half indices appear not to be offset.
3. Temporal links to existing units have no 24 h cut (weight floors at 0.3).
4. `where` is requested but not stored or composed into the fact text.
5. Default tokenizer for sub-batching (`o200k_base`).
6. Image/attachment chunking and attachment attribution details.
7. Exact shape of a screening hit (assumed `{type, preview}`).
8. Batch-API extraction route (not specified here).
