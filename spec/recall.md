# Recall: behavioural specification

Clean-room spec. It describes behaviour, constants and
query intent only. Implementers work from this file and never from the reference source.
Items marked **UNVERIFIED** are inferences that need a black-box golden test before we rely on them.

Vocabulary: a **memory** is one row of the memory table. It has a `fact_type` of `world`,
`experience` or `observation`, plus `text`, `context`, `occurred_start`, `occurred_end`,
`mentioned_at`, `tags` (string array), `proof_count` (observations), `source_memory_ids`
(observations), `chunk_id`, `document_id`, an `embedding` and a full-text `search_vector`. A
**link** is a directed, weighted edge between memories with a `link_type` from
`temporal | semantic | entity | causes | caused_by | enables | prevents`. Every memory is linked to
its entities through a unit/entity junction.

---

## 1. Request shape

| Field | Type / default | Meaning |
|---|---|---|
| `query` | string, required | Free text. |
| `types` | subset of `world, experience, observation`; null or empty means all three | Which fact types to search. |
| `budget` | `low \| mid \| high`, default `mid` | Search breadth (§3). |
| `max_tokens` | int, default 4096 | Token budget for returned fact text (§12). |
| `query_timestamp` | ISO string, optional | Anchor for relative dates and for recency scoring. Naive values are read as UTC. |
| `include.entities` | `{max_tokens: 500}` (on by default; null disables it) | Attach entity names. |
| `include.chunks` | `{max_tokens: 8192}`, off by default | Attach source chunks. |
| `include.source_facts` | `{max_tokens: 4096, max_tokens_per_observation: -1}`, off by default | Attach observation provenance. `-1` means unlimited. |
| `include.profile` | bool, off by default | Attach the viewer's always-on profile (`spec/mental-models.md` §11). Not returned with `known_at`: the profile is what is true now. |
| `tags` + `tags_match` | list + `any \| all \| any_strict \| all_strict \| exact`, default `any` | Simple tag filter (§14). |
| `tag_groups` | recursive boolean tree | Compound tag filter (§14). |
| `min_scores` | `{semantic?, keyword?, reranker?, final?}` | Floors (§10). |
| `temporal_window` | `{start, end}` | Replaces date extraction from the query (§4). |
| `known_at` | ISO string, optional | Memory as it stood then (`spec/data-model.md` §3.2, "As known at a moment"), on every arm: facts said by then and not yet superseded, observations whose every source stood then. History is read and no status is shown. It anchors relative dates unless `query_timestamp` is given. Refused with `include.history`. |
| `prefer_observations` | bool or null | null means use the bank default (§11). |
| `trace` | bool | Debug payload only. |

Internal callers may also pass `reranking` (`cross_encoder` by default, or `rrf` or `interleave`),
a precomputed query embedding, and an `updated_at` window (`created_after` / `created_before`,
both exclusive, and both applied to **updated_at**, not created_at). The window narrows every arm,
including graph expansion and temporal spreading.

## 2. Validation order

The order matters, because it decides which error a caller sees.

1. **Shape checks.**
   - The query must still contain at least one word character after tokenisation (§6.1). Otherwise 422.
   - `tags` and `tag_groups` are mutually exclusive. Sending both is a 422.
   - `temporal_window.end` must not be earlier than `start`. A naive bound becomes UTC.
   - A `query_timestamp` that does not parse is a 400.
2. Authenticate the tenant.
3. Strip lone UTF-16 surrogates from the query.
4. Cap the query at **500 tokens** (`o200k_base`). It is truncated, never rejected. Shortcut: a
   query with no more characters than the cap skips tokenising.
5. Default `types`. Silently drop the legacy type `opinion`. If nothing is left, return an empty
   result. Any other unknown type is a 422.
6. If `min_scores.reranker` is set while the primary reranker scores by rank position, return 400.
7. The operation validator hook runs. It may replace `tags`, `tags_match` and `tag_groups`.
8. **Forced tag scope** (§14.4) is appended to `tag_groups`.
9. Check the bank exists. A missing bank is a 404, raised after the validator so that a refused
   caller cannot probe for which banks exist.
10. Resolve fuzzy tags (§14.3). Failures are 422.
11. Load the bank config and resolve the budget, the reranker cap and the per-bank toggles (§16).

Runtime limits: 32 concurrent recalls per process, 4 DB connections per recall, and 3 retries on
connection errors (backoff 0.5 s, 1 s, 2 s). An empty result triggers an uncached bank-exists
re-check, so a concurrently deleted bank returns 404.

## 3. Budget → `thinking_budget` (B)

A bank setting selects one of two functions. Both treat a missing budget as `mid`.

- **fixed** (default): low = 100, mid = 300, high = 1000.
- **adaptive**: B = round(`max_tokens` × ratio), with ratio 0.025 for low, 0.075 for mid and 0.25 for
  high. The result is clamped to [20, 2000]. Every number here is a bank-configurable setting.

B is used in four places:
- the per-fact-type row limit of every arm;
- the graph expansion budget;
- the temporal spreading node budget;
- the post-rank cut, which is **2B**.

The cross-encoder candidate cap is a separate number: **300**. Optional per-level overrides apply
only when they are above 0.

## 4. Query temporal analysis

The output is either one window `(start, end)` or none. The arm also has to be enabled for the bank:
if `enable_temporal_retrieval` is off, there is no window and the arm does not run, even when the
caller supplied a window. A caller-supplied `temporal_window` is used verbatim, and analysis is
skipped. Analysis is pure CPU and runs off the request loop, at the same time as the query
embedding is computed.

The reference date is `query_timestamp` if one was given, otherwise "now" in UTC. Normalise the
query (NFKC, lowercase), then try the phrase classes below **in this order**. The first class that
matches wins. Every window runs from 00:00:00.000000 on its first day to 23:59:59.999999 on its last
day. The phrase set covers EN, ES, IT, FR, DE and RU wording. Chinese is DROPPED.

| Class | Window |
|---|---|
| "(the) last / past [N] days, weeks, months or years" (English) — tried first | [ref − N units, ref]; no count means one unit, and "few", "several" and "a couple of" are 3, 3 and 2. Months and years are calendar months, the day clamped to the month's end. Bare "last week" / "last month" / "last year" are not spans: they fall to their classes below, the calendar week, month or year before. |
| "yesterday" | ref − 1 day |
| "day before yesterday" (RU form only in reference) | ref − 2 days |
| "today" | ref |
| "a couple of days ago" | [ref − 3 d, ref − 1 d] |
| "a few days ago" | [ref − 5 d, ref − 2 d] |
| "a couple of weeks ago" | [ref − 3 w, ref − 1 w] |
| "a few weeks ago" | [ref − 5 w, ref − 2 w] |
| "a couple of months ago" | [ref − 90 d, ref − 30 d] |
| "a few months ago" | [ref − 150 d, ref − 60 d] |
| "last week" | Monday to Sunday of the previous calendar week |
| "last month" | the previous calendar month |
| "last year" | 1 Jan to 31 Dec of the previous year |
| "last weekend" | The Saturday and Sunday before. Asked on a Saturday or a Sunday, it means the weekend before the current one. |
| month name + 4-digit year | The whole month. It is skipped when a 1–2 digit day number comes right before the month name, because that is an exact date and goes to the fallback. A year below the minimum representable year returns an explicit **no-constraint** result, which also suppresses the fallback. |
| year introduced by a word ("in", "during", "throughout", "year", or their equivalents in the six languages) | The whole year, accepted only if it lies within [ref.year − 120, ref.year + 20]. Otherwise it falls through to the fallback. "since" and "from" are deliberately not introducers. A bare 4-digit number with no introducer is never a year. |

**Fallback.** We use a general natural-language date parser (`chrono-node` for us) with
reference = ref and a preference for past dates. First apply a cheap prefilter: run the parser only
if the query contains an ASCII digit or one of the English month, weekday, relative or period words.
Then score every span the parser found:

- an ASCII digit: +100, except that a span whose only date content is one 4-digit number scores 0
  (it is rejected);
- an English month name: +50;
- a relative word (today, yesterday, tomorrow, tonight, now): +50;
- a weekday: +30;
- a period word (last, next, this, past, ago, week, month, year, day, hour, quarter, weekend, morning
  and the like): +20.

Drop spans that score 0. Pick the highest score, breaking ties by the longest span text. The window
is **that single day**. A parser exception means no window.

## 5. Semantic arm

- **Candidates:** for each requested fact type separately, the bank's memories with a non-null
  embedding.
- **Filters:**
  - cosine similarity (1 − cosine distance) ≥ `min_scores.semantic`, or 0.3 by default;
  - the tag clause and the tag-group clause;
  - the optional updated_at window.
- **Order and limit:** order by cosine distance ascending. Take N = B rows per type, or
  max(B, 20) when graph seeds come from this list (§7.1).
- **Score carried:** `similarity`.
- **Query shape:** one UNION ALL query with one sub-select per fact type, each with its own
  "order by distance, limit". The BM25 arms (§6) go in the same round trip.
- **Index:** a partial HNSW index (cosine ops) per (bank, fact_type) is preferred, or at least one
  per fact_type. The per-type split is what allows the planner to use those partial indexes.
- **ANN settings for this query:** `ef_search = 200`, iterative scan **strict order** (rows must
  arrive in distance order), and a resumed-scan tuple ceiling of 4000. The retain-side probes use a
  low-latency profile instead: ef_search 60, iterative scan off.
- **Pitfalls:** a partitioned window function forces a sequential scan; over-fetching rows buys
  nothing (depth is a connection setting); filters run after the index scan, so selective filters
  make it resume, which the tuple ceiling bounds.

## 6. Keyword (BM25) arm

### 6.1 Tokenisation
Lowercase the query, replace every non-word, non-space character with a space, and split on
whitespace. Zero tokens, or `enable_text_search` = false, means the arm is left out of the query
entirely, so it costs nothing at all.

### 6.2 Selective-term capping
This runs only when the token count is above **16** (`bm25_max_query_terms`) and selective terms are
enabled (the default):

1. Map each token to its lexeme(s) with the same text-search configuration that built
   `search_vector`. A token that yields no lexeme is a stopword and is dropped.
2. Look up each lexeme's document frequency in the planner's most-common-elements statistics for
   `search_vector`. A token's df is the largest df among its lexemes. A token whose lexemes are absent
   from the statistics has df 0 and is treated as rare, so it is kept first.
3. Keep the 16 tokens with the lowest df, breaking ties by position. Then restore the original order.

On any failure, or if no statistics exist, fall back to the first 16 tokens. **Known limit:** the
statistics cover the whole table, not one bank, and so not one tenant.

The kept tokens are OR-joined into one tsquery, and that tsquery is capped at 16 terms again.

### 6.3 Query intent
- **Candidates:** for each fact type, the bank's rows whose `search_vector` matches the tsquery.
- **Filters:** the same tag clauses and window as the semantic arm.
- **Order and limit:** order by `ts_rank_cd` descending, limit B.
- **Score carried:** `bm25_score`.
- **Index:** GIN on `search_vector`.
- **Floor:** the floor (`min_scores.keyword`, default 0 = none) is inclusive and is applied to the
  ordered, limited slice from outside. Do not evaluate the rank expression in WHERE as well, because
  that computes it twice.
- **Why the cap exists:** `ts_rank_cd` has no IDF and no index support. Every matched row gets
  ranked, so a long OR query over common words can time out.

## 7. Graph arm (link expansion)

This arm runs once per fact type, in parallel, after the semantic and BM25 connection has been
released. Skip it when `enable_graph_retrieval` = false.

### 7.1 Seeds
Use at most **20** seeds with similarity ≥ `graph_seed_min_similarity` (0.3). The seeds can come from
two places:

- If the effective semantic floor is ≤ the seed threshold, take the seeds from the semantic arm's
  ordered rows: the first 20 that clear 0.3.
- Otherwise, run a separate nearest-neighbour query for that fact type at 0.3 with limit 20, using
  the same tag clauses and window.

No seeds means the graph arm returns an empty list.

### 7.2 Non-observation fact types
All three sub-arms go in one round trip, and each row is tagged with its source.

- **Entity:**
  - Take the distinct entities of the seeds.
  - For each entity, take at most **200** other memories (`link_expansion_per_entity_limit`) that
    are not seeds, ordered by memory id descending. Ids are UUIDv7, so this is newest first.
  - The fact_type and window filters must be applied **before** the per-entity cap. Otherwise rows
    of other types use up the cap.
  - Score each candidate by the number of distinct seed entities it shares. Keep the top B.
  - Index: unit/entity junction on (entity_id, unit_id).
- **Semantic:**
  - Follow `semantic` links in **both directions** from any seed to non-seed memories of this fact
    type.
  - Score = the maximum link weight. Keep the top B.
  - Indexes: links on (from_id, link_type, weight desc) and on (to_id, link_type, weight desc).
- **Causal:**
  - Follow outgoing links of type `causes`, `caused_by`, `enables` or `prevents` from seeds to
    memories of this fact type. Seeds are not excluded here.
  - Keep one row per target, at its maximum weight.
  - The reference limits this to B rows taken in **id order, not score order**. UNVERIFIED whether
    that is intended. We take the top B by score.

**Timeout:** 10 s. If it fires, drop the entity sub-arm and rerun semantic + causal only, limited to
B rows in total.

### 7.3 Observations
Observations have no entity rows of their own, so the entity sub-arm reaches them through their
sources:

1. Take the union of the seeds' `source_memory_ids`.
2. Find those sources' entities.
3. Find the sources connected through those entities, at most 200 per entity in id-descending order,
   excluding the seed sources themselves.
4. Candidates are the observations whose `source_memory_ids` contain any connected source, that are
   not seeds, and that fall inside the window.
5. Score each candidate by the number of distinct connected sources among its own sources. Keep the
   top B.

The semantic and causal sub-arms work as in §7.2, restricted to observations. All of it is one query.
On timeout the graph arm returns empty for observations; there is no fallback.

Planner notes (each alternative was measured orders of magnitude slower):
- Cap per entity with a ranking window, not a lateral subquery plus limit, which loses statistics
  and invites a nested loop.
- Probe the `source_memory_ids` GIN index once per connected source with a single-element
  containment test, not one overlap test against the whole array. Keep the fact_type predicate out
  of that probe, behind an optimisation fence.
- Count shared sources set-wise (unnest once, hash-join), not with a correlated per-row scan.

### 7.4 Merge
For each memory:

activation = tanh(0.5 · entity_count) + max semantic weight + max causal weight

The result lies in [0, 3]. Sort descending and keep B. Then filter by tags and tag groups **in
application code**, because the expansion queries do not apply tag filters. This happens after the
B cut, so the arm can return fewer than B rows.

## 8. Temporal arm

This arm runs only when a window exists (§4). It runs on the same connection as the semantic and
BM25 query.

### 8.1 Pool
For each fact type:

- **Candidates:** memories with a non-null embedding whose dates touch the window. That means any of:
  - `[occurred_start, occurred_end]` overlaps the window (both bounds present);
  - `mentioned_at` falls inside the window;
  - `occurred_start` falls inside the window;
  - `occurred_end` falls inside the window.
- **Filters:** cosine similarity ≥ **0.1** (`temporal_semantic_min_similarity`), plus the tag clauses
  and the updated_at window.
- **Order and limit:** order by **similarity**, limit **60**.

Do not order by date. Date ordering produced a full scan plus a sort that spilled to disk, and it gave
random-looking picks on banks where many rows share one date.

### 8.2 Entry points
Choose 10 entry points per type, spread for coverage:

1. Split the window into **8** equal time buckets.
2. Place each pool row in a bucket by its effective date: the first present of `occurred_start`,
   `mentioned_at` and `occurred_end`.
3. Take rows round-robin across the buckets. Round 1 takes the most similar row from every non-empty
   bucket, round 2 the second most similar, and so on. Within a round, more similar rows come first.

If the pool has 10 rows or fewer, keep all of them.

### 8.3 Proximity
Measured to the window, not its midpoint. From the midpoint, a fact on the window's edge scored 0, so
"last month" pushed down what happened 29 days ago (Hindsight fixed the same thing in #7320 and #7374).
- An instant inside the window, its edges included, is 1. Outside, proximity = 1 − min(d / (span/2), 1),
  where d is the distance to the nearest edge and span is the window length.
- A full occurred range (both ends: a trip, a month-level date) is 1 when it overlaps the window.
  Otherwise it is scored at its nearer end.
- Otherwise the instant is `occurred_start`, else `occurred_end`, else `mentioned_at`.
- A zero span is on time only at its own instant (1 there, 0 elsewhere).
- A missing date gives 0.5 for an entry point and 0.3 for a neighbour.
- An entry point's `temporal_score` is its proximity.

### 8.4 Spreading
This is a breadth-first walk, at most **5** iterations, and it skips no fact type.

- **Node budget:** B minus the number of entry points.
- **Frontier:** at most 20 frontier ids are processed per iteration.
- **Neighbours:** for each source, take its top **10** outgoing links by weight with `link_type` in
  `temporal`, `causes`, `caused_by`, `enables` or `prevents` and weight ≥ 0.1. Use a lateral
  per-source top-K over the (from_id, link_type, weight desc) index.
- **Targets:** must have the same fact type, a non-null embedding, similarity ≥ 0.1, the tag clauses
  and the updated_at window. The date window is **not** re-applied to targets (UNVERIFIED that this
  is deliberate).
- **Propagated score:** parent_temporal × link_weight × boost × 0.7.
  - boost is 2.0 for causes and caused_by, 1.5 for enables and prevents, and 1.0 otherwise.
  - parent_temporal is **1.0 for an entry point** and the parent's combined score for a node reached
    by spreading. It defaults to 0.5 if unknown.
- If several links reach the same target, keep the strongest propagated path. Process targets in
  descending order of propagated score, so the budget cut drops the weakest.
- combined = max(neighbour proximity, propagated). It becomes the target's `temporal_score`.
  `temporal_proximity` keeps the raw proximity, and that raw value is what §9.3 uses.
- A target joins the frontier only if combined > 0.2 and budget remains.

## 9. Fusion, reranking, combined score

### 9.1 Per-arm lists
For each arm, concatenate its rows across fact types and sort them by the arm's own score:

| Arm | Sort key |
|---|---|
| semantic | similarity |
| BM25 | bm25_score |
| graph | activation |
| temporal | temporal_score |

An optional per-source cap (`recall_max_candidates_per_source`, default 0 = off) then truncates
each list.

### 9.2 Fusion
- **RRF:** score(d) = Σ over the lists containing d of 1 / (60 + rank). Ranks start at 1, and the
  lists are taken in the order semantic, BM25, graph, temporal. Record each candidate's rank in every
  arm, and its raw semantic and keyword scores for the response.
- **Interleave** (consolidation dedup only): round-robin across the lists in that same arm order,
  dropping duplicates. The fused score is n − position, so it strictly decreases.

**Pre-rerank trim.** Do this only if the pool is larger than the cap (default 300). Sort by RRF
score, after optional strategy boosts in rank space, and keep the cap.

**Strategy boosts** (deployment-level, off by default), with levels low, medium and high:
- rank_divisor d = 2, 4, 8 respectively;
- additive a = 0.05, 0.2, 0.5 respectively.

They act in two stages:
- **Stage 1**, before the trim: a boosted arm's contribution becomes 1 / (60 + rank/d).
- **Stage 2**, after a real cross-encoder: add a · d / (d + rank − 1) per boosted arm. The temporal
  arm gets a flat `a` at every rank. Passthrough recalls skip stage 2.

### 9.3 Reranking
Load the candidate payloads only now, after the trim. In `cross_encoder` mode:

- **Document text per candidate:** start from the memory text and prefix it with `context: `. If
  `occurred_start` exists, prefix again with a bracketed date that gives the date both as a
  long-form "Month DD, YYYY" and as ISO "YYYY-MM-DD".
- **Score normalisation:**
  - If every raw score is already in [0, 1], use them as they are; they come from a calibrated
    hosted reranker.
  - Otherwise apply the logistic sigmoid.
  - A NaN becomes 0.
- **Timeout:** if the reranker times out partway, scored candidates come first. Unscored candidates
  follow in RRF order with a score of 0.
- **Pruning rerankers:** a reranker that marks pruned candidates drops those scoring exactly 0.

In `rrf` and `interleave` modes, and for a passthrough provider, scores are not computed; candidates
keep their fusion order.

**Combined score.** This is applied to cross-encoder and rrf results, but not to interleave or to
decision-model results.

- **Passthrough seeding.** If the reranker is a passthrough, seed the base score from rank first:
  base = 1 − 0.9 · rrf_rank / max(1, n − 1).
- **Recency.** Measure the age from the anchor (`query_timestamp` or now) and map it to [0, 1]:
  - linear (default): clamp(1 − age_days/365, 0.1, 1);
  - exponential: 0.5^(age/90), and 1 for future dates;
  - none: 0.5.

  The age is measured from the first present of `occurred_start`, `mentioned_at`, `occurred_end`.
  If the occurred range spans exactly one calendar month or year (allowing up to 1 day short), the
  memory is a coarse date: measure its age from the **end** of the range and cap recency at 0.5. With
  no date at all, recency is 0.5.
- **Temporal:** `temporal_proximity`, or 0.5 if it is absent.
- **Proof:** proof_norm = clamp(0.5 + ln(proof_count)/10, 0, 1) when proof_count ≥ 1, else 0.5.

final = base × (1 + 0.2(recency − 0.5)) × (1 + 0.2(temporal − 0.5)) × (1 + 0.1(proof_norm − 0.5))

Add the stage-2 boosts, then sort by final score, descending.

## 10. Floors

- `min_scores.semantic` and `min_scores.keyword` are applied inside their own arm (§5, §6) and
  constrain only that arm.
- `min_scores.reranker` (on the normalised score) and `min_scores.final` are inclusive, AND-ed, and
  checked against every result after the final sort and before §11. There are no defaults.
- If the request reached a rank-scoring reranker through failover, the reranker floor is skipped
  rather than rejected.
- The `reranker` value reported in the response is null for passthrough or rank-scoring providers.

## 11. Prefer-observations dedup

This runs only when it is enabled **and** `observation` plus at least one of `world` or
`experience` were requested.

1. Take the observations among the first 2B scored results.
2. Collect the union of their `source_memory_ids`.
3. Remove every world or experience result whose id is in that union.

It runs before the 2B cut, so the slots it frees are refilled from further down the ranking.

### 11.1 Neither speaker crowds out the other

After §11 and before the cut, the ranking is reordered so that every prefix of it holds at least
`recall_speaker_min_share` (default 0.25, at most 0.5) of each speaker's facts: the person's
(`world`) and the assistant's (`experience`), while that speaker has results left. Otherwise the
ranking's order stands. Observations belong to neither speaker. Because the share holds for every
prefix, any later cut (2B, the token budget) keeps it.

An assistant's long replies yield many facts and a person's short turns few. In one held-out
LongMemEval conversation about the person's painting, the assistant's tips outnumbered what the
person said six to one and filled every slot, so advice about their painting was written without
anything they said about it.

## 12. Cut and token budgets

All token counts use `o200k_base`.

1. **Cut.** Keep the top 2B results.
2. **Chunks** (optional; computed before fact budgeting, so `max_tokens = 0` can still return
   chunks):
   - Walk the results in rank order and collect each `chunk_id` once.
   - An observation contributes its sources' chunks at its own rank position.
   - If any tag filter is active, drop chunks whose document is not visible under that filter. A
     chunk with no document is dropped.
   - Fill greedily up to the chunk token limit. The chunk that crosses the limit is cut to fit and
     flagged `truncated`, and filling stops.
3. **Facts.**
   - Walk the results in rank order and add each one whose text still fits within `max_tokens`. A
     fact that does not fit is skipped, and the walk continues.
   - A row that did not resolve is skipped without counting as truncation.
   - If nothing fits and `max_tokens` > 0, return the top fact whole, even though it is over budget.
   - `max_tokens` ≤ 0 returns no facts.
4. **Source facts** (optional): taken from the observations that survived step 3, in observation
   rank order. The unique source ids are kept in the order they first appear.
   - With `max_tokens_per_observation` ≥ 0, each observation fills its own budget independently.
   - Otherwise one shared budget applies (`-1` = unlimited). It is filled greedily, skipping any fact
     that does not fit.
   - The `truncated` flag is set only when some advertised source id ends up absent from the map.
5. **Entities** (optional): the ordered union of the entities of the surviving facts. An observation
   inherits its sources' entities. Each entity carries an id and a canonical name, and its
   observations list is empty. UNVERIFIED: `include.entities.max_tokens` is accepted but nothing
   enforces it.

## 13. Response
Each result carries:
- id, text, type, entities, context, the three dates, document_id, chunk_id, tags, metadata;
- `proof_count` on observations only: how many memories back it (stored `proof_count`, 1 when unset). It is
  not rendered into the text an answering model reads: a count of supporting memories is not a count of
  occurrences;
- `source_fact_ids` when source facts were included;
- `scores {final, reranker, semantic, keyword}`.

The response also includes the optional `entities`, `chunks` and `source_facts` maps, and, with
`include.profile`, `profile`: `{text, updated_at}` or null. The text is every profile the viewer
can read under RLS, most general first (tenant, then audience, then their own private one). Each
is cut, at read time and as the viewer, to the lines at least one of whose cited memories is still
current and visible to them, so a superseded, retracted or hidden memory takes its line with it
before the next refresh.

## 14. Tags

### 14.1 Modes
"Untagged" means a null or empty array.

| Mode | Matches | Untagged rows |
|---|---|---|
| `any` | overlap | included |
| `all` | containment | included |
| `any_strict` | overlap | excluded |
| `all_strict` | containment | excluded |
| `exact` | set equality, checked as containment both ways | excluded |

Empty or absent tags mean no filter, in every mode except `exact`. With `exact` and no tags, the
filter selects **only untagged rows** (the global scope).

Index: GIN on `tags`. Only the strict modes and a non-empty `exact` can be served from that index
alone.

### 14.2 Tag groups
A group is one of:
- a leaf `{tags, match (default any_strict), resolve: exact|fuzzy}`;
- `{and: [...]}`;
- `{or: [...]}`;
- `{not: group}`.

Top-level groups are AND-ed. A database clause and an in-memory evaluator are needed, with the same
semantics, because the graph arm filters in memory.

### 14.3 Fuzzy tags
Only leaves marked `resolve = fuzzy` are rewritten into exact leaves, and the rewrite happens before
any SQL is built.

1. **Vocabulary.** Read the bank's distinct tags. If there are more than **5000**, return 422.
2. **Expand each token.**
   - A case-insensitive exact hit wins on its own.
   - Otherwise, collect every tag **in the same `namespace:` prefix** whose value (namespace removed)
     has trigram similarity ≥ **0.45** with the token's value. Order them by similarity; ties keep
     the vocabulary's usage-count order.
   - With no match, the token stays as itself. It must never become an empty list, because an empty
     list would mean "no filter".
3. **Rewrite the leaf.**
   - `any` and `any_strict`: one leaf over the union of the expansions.
   - `all` and `all_strict`: AND of one leaf per token, each over that token's expansions, with mode
     `any` or `any_strict` respectively.
   - `exact`: OR over the cross product of the expansions. Drop any combination where two tokens
     landed on the same tag. More than **32** combinations is a 422. If every combination was
     dropped, keep the original leaf unchanged so it matches nothing.
   - Inside `not`, the leaf is resolved the same way.

### 14.4 Forced tag scope
An external validator may return tag groups that confine the caller. They are **appended** to the
request's `tag_groups` (AND-ed), so a scoped caller can narrow its view but never widen it. Internal
or background requests are never scoped.

## 15. Required indexes (summary)

| Table | Index |
|---|---|
| memories | HNSW cosine per (bank, fact_type), partial |
| memories | B-tree (bank_id, fact_type) |
| memories | GIN `search_vector` |
| memories | GIN `tags` |
| memories | GIN `source_memory_ids` |
| memories | date indexes for the temporal pool (UNVERIFIED exact shape) |
| unit/entity junction | (entity_id, unit_id) |
| links | (from_id, link_type, weight desc) |
| links | (to_id, link_type, weight desc) |

## 16. Per-bank toggles and settings

| Setting | Effect |
|---|---|
| `enable_text_search` | Removes the BM25 arm. |
| `enable_graph_retrieval` | Removes the graph arm. |
| `enable_temporal_retrieval` | Removes the temporal arm and the date analysis. |
| `enable_reranking` | When false, downgrades `cross_encoder` to `rrf`. Never changes `interleave`. |
| `recall_prefer_observations` | Default for §11: **on**. A raw fact an observation already covers only spends budget; on LongMemEval it crowded the person's own events out of it. |
| `recall_speaker_min_share` | §11.1: each speaker's least share of the ranking, 0 to 0.5; default **0.25**, 0 turns it off. |
| `recall_budget_function` and the fixed, adaptive, min and max numbers | §3. |

Every other constant in this spec is deployment-level, not per bank.
