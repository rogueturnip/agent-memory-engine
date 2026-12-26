# Reflect: the answering agent

Clean-room behavioural spec. It describes what the
`memory-reflector` Mastra agent must do. It contains no upstream code, prompt text or examples.
Items marked **UNVERIFIED** were inferred, not confirmed.

Every tool runs inside the caller's tenant, bank and tag scope. Nothing the model passes as an
argument can widen that scope.

---

## 1. Inputs and outputs

**Request:** `query`, optional `context`, `budget` (`low` | `mid` | `high`), `max_tokens` (target
*visible* answer length, never a provider cap), optional `response_schema` (JSON Schema),
tag filter (`tags` + `tags_match`, or `tag_groups`), optional fact-type filter, optional
created-after/before window, `exclude_mental_model_ids`, `answer_as_document` (used by a
mental-model refresh), `apply_all_directives`, and the bank's `llm_output_language`.

**Result:** `text` (markdown), `document` (structured sections when in document mode),
`based_on` (§10), `structured_output` and `structured_output_error`, `directives_applied`,
token `usage`, `tool_trace` (raw outputs, never aliased), `llm_trace`, `iterations`, and
`abstained`: true when the model's final word was that memory does not hold the answer (the
closing's last line `ANSWER FOUND: no`, or `answer_ready`'s flag when the closing gave no such
line or synthesis wrote the text). The text is then a
"not recorded" reply, which a host can show differently or decline to cache.

**A run that produces no answer is an error, never a placeholder string.** A placeholder reads
as a real answer downstream and has overwritten good mental-model pages.

## 2. Tool set

Every retrieval tool takes a `reason` string (for tracing only) and a `query` where it searches.
A tool is offered only when it is usable. The prompt must never mention a tool the agent was
not given.

| Tool | Offered when | Arguments | Returns (our shape) |
|---|---|---|---|
| `search_mental_models` | The bank has ≥1 mental model and they are not excluded | `query`, `max_results` (default 5) | `mental_models[]`, ranked by embedding similarity. The **top hit comes back in full** if it is ≤4000 tokens; every other hit is a 280-character snippet plus its size in characters. Each hit has `id`, `name`, `tags`, `relevance` (4 dp), `updated_at`, `is_stale` (scoped: new in-scope memories since its last refresh) and `staleness_reason` |
| `read_mental_models` | Same | `mental_model_ids[]`, `max_tokens` (default 6000) | Full pages in the order asked. Reading stops at the first page that would cross the budget; the remaining ids come back under `not_read`. A page outside the scope or excluded reads as missing |
| `search_observations` | Observations are enabled for the request | `query`, `max_tokens` (default 5000) | `observations[]` (nulls and empty fields pruned; scores, chunk id and document id dropped; entity names and metadata kept), optional `source_facts` (off by default), `is_stale` (pending consolidation > 0), and `freshness`: `up_to_date` (0 pending), `slightly_stale` (<10), `stale` (≥10) |
| `recall` | Recall is enabled | `query`, `max_tokens` (default 2048), `max_chunk_tokens` (default 1000, min 1000) | `memories[]` (`world` and `experience` only, pruned as above, entity names included) and a `chunks` map of source text |
| `expand` | The bank stores document text | `memory_ids[]` (a bare string is accepted as one id), `depth`: `chunk` or `document` | Per id: the memory, its chunk and, at `document` depth, the document text and metadata, or a per-id error. A memory outside the tag scope reads as not found. A visible memory whose *document* is outside the scope says the source is withheld, and no text is fetched |
| `count` | The host gave reflect the ledger (`engine.reflect` does) and the viewer can see at least one fact with a tally | `question` | The ledger's working for the question (`engine.tally`: rows merged and counted in code, the total per unit), or a line saying nothing recorded counts. The answer step reads it above the memories |
| `between` | Always | `from`, optional `to`: a found memory's id (its occurred date, else when it was said) or a date `YYYY-MM-DD` that a found memory gives (an exact occurred day, or the day it was said); no `to` is the asking date | The gap counted in code: days, whole weeks and calendar months with what is left over, and the count including both days ("Sun, Feb 26, 2023 → Sun, Mar 19, 2023: 21 days (3 weeks); 22 counting both days"). A month- or year-only date is flagged approximate. An id no search returned, a non-date, or a date no found memory gives is an error back to the model; the edge of a month- or year-only range is refused by name ("2023-03-01 is only the edge of \"March 2023\""), since it says when, not how long: a model counted "in March" as a 31-day stay beside "a 4-day trip". The answer step reads it above the memories. Small models get calendar arithmetic wrong; the model picks, code counts, as with `count` |
| `answer_ready` | The closing step writes the answer (§6) | `answer_found: boolean` | A stop signal only |

**Argument handling:**
- Every token argument is clamped to `[1000, ceiling]`. The ceiling is `min(16000,
  remainingContext / callsInThisBatch)`, floored at 1000.
- A missing argument takes the bank-configured default, never a hard-coded one.
- A bad argument returns `{error}` to the model.
- Tool names are normalised (strip `functions.` and `call=` prefixes and trailing special-token
  junk).
- A call to a tool that was not offered returns an error result.

**Errors:**
- A tool that *returns* `{error}` is the model's mistake and is fed back to it.
- A tool that *raises* is an infrastructure failure and **fails the run**, so an incomplete
  evidence set is never answered from.
- A cancellation passes through untouched.

**The ledger behind `count`** (`engine.tally`, `src/tally`). Every countable thing was stored
as data when it was said: a fact's `tally` (kind, item, status, amount, quantity), written at
retain by `memory-fact-extraction`. The model only picks which rows the question means; code
merges repeats, applies the question's dates and does the arithmetic.

Things a person *has* are kept like an account. A tally with `basis: "total"` ("I have 37
pre-1920 coins") is a balance as of the day it was said; a holding given by its parts is one
balance per part. A tally with `basis: "out"` is a thing no longer theirs (sold, given away,
lost). When the picked rows hold a balance, the count is:

- the latest balance of each thing (a total said again replaces the earlier one, never adds to it);
- plus every other picked row not already in a balance: `+quantity`, or `−quantity` when it is
  `out`. A row is in a balance when it names the same thing or is of the same kind and the
  balance was said on or after its day;
- a row naming no balance's thing counts on its own.

With no balance picked, every row counts once (or its `quantity`), and an `out` row counts as
a thing done ("how many did I sell"). When the question names a time and any row is a balance
or an `out`, rows before that time are kept, marked "before the time asked about", so "how
many did I have in June" counts the May balance and everything up to the end of June. Nothing
is written onto an old row: which balance is latest is read from the dates.

## 3. Loop limits

| Item | Value |
|---|---|
| Base iterations | `reflect_max_iterations` = 10 |
| Budget multiplier | low ×0.5, mid ×1.0, high ×2.0 (minimum 1) |
| Default budget | `low` for an ad-hoc reflect; `mid` for a mental-model refresh |
| Context budget | `reflect_max_context_tokens` = 100,000 (estimated over message contents and tool-call arguments) |
| Wall clock | `reflect_wall_timeout` = 300 s. Overrunning raises a timeout error |
| Time kept for the answer | Measured from the model's own speed: after each step, another starts only if it (as slow as the slowest step so far) and an answer of two such steps both fit in what is left; never less than 20% of the wall clock, and a search still running when only that 20% is left is cut short. The answer is then written from what was found |
| Temperature | `llm_temperature_reflect` = 0.9 for reasoning and writing; 0.0 for the mechanical passes (map extraction, structured output), unless the bank sets no temperature at all (reasoning models), in which case none is sent |
| Synthesis output cap | `reflect_max_completion_tokens`, unset by default |

## 4. Forced opening sequence

The forced sequence is the offered subset of `search_mental_models` → `search_observations` →
`recall`. Each forced step is requested with a **named tool choice**. The step index advances
only when a turn actually produced a tool call. An empty reply to a forced step is retried
**once**; after that, that layer is skipped.

**Release:** at `low` or `mid` budget (never `high`), if `search_mental_models` returns at least
one page and **every** returned page has `is_stale === false` and non-empty content, stop forcing
the remaining layers. The tool result handed to the model then gets one guidance line: these
pages are fresh, answer from them if they state the answer, and search further only for a
specific missing detail.

After the forced steps, free turns use tool choice **required** (not auto), so the model never
stops with an unusable prose answer.

**Repeated calls:** a call with the same tool and input as one that already returned a result
(`reason` ignored; words compared without case or outer spaces) is not run again. Its tool
result is an error saying the earlier result is above and will not change. On the next step,
the first layer of the forced sequence that has not returned a result is forced, even after a
release. With no such layer left, a second repeated call ends the loop, and the answer is
written from what was found. (A fresh page released the sequence, and a small model then
read that page for every remaining step and never reached recall.)

## 5. Search-first and negative-answer gates

- **Search first:** `answer_ready` before any retrieval tool has returned a non-error
  result is refused with an error tool result, and the loop continues. A search that ran and
  found nothing counts as searched.
- **Negative answers need recall:** if `answer_found` is explicitly false (the string `"false"`
  counts too; a missing field reads as true), recall is offered, recall has not run, and this is
  not the last iteration, then refuse once, tell the model to recall with the question's key
  terms verbatim, and force `recall` on the next turn.
- `answer_ready` alongside other calls: run the others and continue.

## 6. Closing paths

When the model signals it is ready (`answer_ready`), the answer is written by a **closing
call**, not taken from the free turn. The answer is never written inside a tool call: it once
was (a `done` tool), and a small local model sometimes broke the JSON arguments (a stray brace,
a zero byte), so the provider refused the call and the answer cost a re-ask. Searching stays tool
calls: they are short and rarely break.

**What the answer is written from.** Not the log of tool calls: every fact and observation any
search returned is gathered once, and the closing and synthesis calls read them as a one-pass
answer reads its memories (`memorySections`): oldest first, dated with how long before today,
headed by who said them (the person's own words, summaries of both, the assistant's own
suggestions), each with its alias in brackets to cite. Before them, any other tool's result (the
ledger's working); after them, the knowledge pages read and the source text asked for with
`expand`. Recall's own passages are left out: they repeat the facts at several times the length.
In the log a thing two searches found appears twice, and a thing told in parts is scattered
across calls; a small model then misses or double-counts. Each step that writes the answer
reads the `memory-answering` and `temporal-questions` skills, the same rules as a one-pass answer.

**Before answering that it is not recorded.** When the answer call says the answer was not found
(`answer_found: false`) but the searches found something, reflect reads the words the closest
memories came from (the first `VERIFY_MEMORIES`, 8, in the order found; an observation through
up to three facts it was built from): the turn each was taken from and one either side, by
speaker, read as the viewer. The turn a memory came from is quoted up to 2,000 characters; a
longer one is quoted from the stretch holding the most words of the question and the memory, so
a detail deep in a long answer or a pasted article is in the quote. The turns either side keep
their first 600 characters. It adds them after the evidence and asks for the answer once more,
and that answer stands, found or not. A small extracting model keeps a statement's gist and drops
its detail (how long to leave a mixture on, which chords, a person's title); the detail is in the
turn beside the memory. It costs one more call, only when the answer would otherwise be "not
recorded", and never runs when nothing was found. It is extra work, so it runs only when one more
answer call, as long as the first took, still fits before the time kept for the answer (the last
`MIN_RESERVE`, 20%, of the limit). If it has not finished by then it is cancelled and the first
answer stands: a second look never costs the run the answer it already had.

1. **Closing, as plain text:** one call with no tools, asking for the final answer now,
   restating the question, the length target and the answer instructions, after the opening
   prompt. Everything else comes from the text or from code:
   - **citations**: the aliases written in it (`[f3]`), per kind (§8);
   - **answer found**: its last line, `ANSWER FOUND: yes` or `no`, which is cut from the answer.
     With no such line, `answer_ready`'s flag stands, and a missing flag reads as found;
   - **document mode**: one section per markdown heading (its level from the `#`s), one block
     per paragraph. No headings, text before the first heading, or a heading with nothing under
     it is fed back once; a second failure fails the run. It never falls back to prose in
     document mode.

   An empty reply is asked once more, then synthesis writes the answer.
2. **Forced synthesis** (no tools) runs when the closing comes back empty twice; after
   compaction; when the context budget is exceeded; when the provider reports a context
   overflow; or on the last iteration after compaction. The last iteration without compaction
   takes path 1.
3. **Map-reduce:** when the gathered evidence fits `max(1024, 0.8 × max_context_tokens)` tokens it
   is one synthesis call. Past that, forced synthesis packs the full, unaliased-but-presented tool history
   into chunks of `max(1024, 0.8 × max_context_tokens)` tokens. Packing is greedy and keeps
   order. An oversized result is split on its `observations`, `memories` or `results` list. A
   sibling larger than half the chunk budget (for example recall's `chunks`) is packed
   separately. Only an indivisible entry is truncated. One chunk means a single synthesis call.
   Several chunks mean a parallel map call per chunk (skill `reflect-claims-extraction`, temp 0),
   then one reduce call (skill `long-context-synthesis`). An empty final answer is an error.

**Other loop errors:**
- A provider error on a turn is retried while there have been fewer than 2 consecutive errors,
  then raised.
- If no turn has ever produced a tool call, fail with a "tool-calling model required" error
  naming the requested tool choice and the finish reason.
- A text-only turn after earlier tool calls is a stop and goes to the closing path.

**Compaction:** if a forced step is still pending and the messages are over budget, replace the
oldest tool-result contents with a fixed placeholder until the call fits. The full results stay
in the history used for synthesis. Once compacted, the answer must come from forced synthesis.

## 7. Length rewrite

When `max_tokens` is set and the answer exceeds it (by token count), run one rewrite call
(skill `answer-length-rewrite`). In document mode the rewrite must come back as sections JSON:
one re-ask with the errors, then keep the original document. Over budget is reported, not
fatal. An empty plain rewrite keeps the original. This applies on **every** completion path.

## 8. Ids, aliases and citations

The **presenter** is per-run state:
- Ids shown to the model become short aliases: `f<n>` for facts, `o<n>` for observations,
  `p<n>` for pages, `c<n>` for chunks.
- Aliases in tool arguments are mapped back to real ids, as exact whole values only; `query` and
  `reason` are never touched.
- Aliases inside the answer and document prose are swapped for real ids, or removed when the
  answer is for a person to read (the default).
- Timestamps are shortened to minute precision in UTC.
- `occurred_end` is dropped when it equals the start, and a list's constant type field is
  dropped.
- An item already shown (same list, same id, same full-or-snippet state) is listed under
  `already_shown` instead of being repeated.
- It records every UUID the model has seen: in the prompt, the question, directives and raw tool
  outputs.
- After the rewrite, any UUID in the answer the model never saw is replaced with
  `[unverified id]`.

**Citations:** the aliases written in the answer, on any path (closing or synthesis), resolved
and intersected with the ids actually retrieved, per kind (an answer that names none cites
everything retrieved):
- facts from `recall` and `expand`;
- observations from `search_observations`;
- pages from search or read.

Non-list values read as empty. Aliases must never reach the caller or a stored page.

**Ids in the answer text.** Unless `idsInAnswer` (request) or `reflectIdsInAnswer` (config) is
true, the answer is for a person: every alias the presenter issued and every UUID is removed
from the text, with the words that only named it and any bracket left empty. The ids stay in
`basedOn`. With it true, aliases resolve to real ids and unseen UUIDs are scrubbed, as above.

## 9. Structured-output pass

When `response_schema` is given and the answer is non-empty, run one extraction call (skill
`reflect-structured-extraction`, temp 0, one retry, typed model built from the schema with
nested objects as real objects). Failure sets `structured_output_error` and never fails the run.
A schema with no properties is an error result.

## 10. `based_on`

Keys: `world`, `experience`, `opinion`, `observation`, `mental-models`, `directives`.
- Facts and observations come from the tool trace. If the agent cited ids of that kind, include
  only the cited ones; **if it cited none, include everything retrieved of that kind**. Each is
  re-read from the store, so callers get stored provenance rather than the pruned tool copy.
- `mental-models` entries are text `"<name>: <content>"`, preferring the content from
  `read_mental_models`, then the full search hit, then the snippet.
- `directives` lists every applied directive as `{id, name, content}`.

## 11. Disposition

Three traits, integers 1–5, neutral 3: `skepticism`, `literalism`, `empathy`. Unset traits read
as 3. When all are neutral, the prompt gets only the bare values. Otherwise the `disposition`
skill loads, with one reference file per trait level:

| Trait | Low (1–2) | High (4–5) |
|---|---|---|
| skepticism | Accepts retrieved claims as stated; flags only glaring contradictions | Weighs source reliability, hedges claims backed by one source or interested parties, and names doubts explicitly |
| literalism | Reads intent and implication; fills reasonable gaps from context | Holds to exact wording and explicit commitments, and declines to treat implications as facts |
| empathy | Reports facts and figures; leaves feelings and circumstances out | Gives weight to people's situation and emotional context when framing the answer |

Level 3 balances both. Levels 1 and 5 are the strong forms of 2 and 4. Disposition changes tone
and hedging, never the grounding rules.

## 12. Mission

The bank's reflect `mission` is the agent's role (a generic role is used when it is empty). It is
**restated at the end of the opening user message**, under a heading saying it governs what to
search and how to answer, because a role line at the top of the prompt lost to the retrieval
procedure. Forced synthesis uses the mission as its role too. The mission is tenant data passed
as delimited content and never becomes a skill.

## 13. Directives

**Data:** `{id, name, content, priority (int, default 0), is_active (default true), tags[]}`.
CRUD per bank. Listing is ordered by priority desc, then created_at desc, then id desc.

**Scoping:**
- Untagged directives always apply.
- Tagged ones apply only when the reflect's tag filter matches them, using the reflect's own
  `tags_match`.
- An untagged reflect gets **only** untagged directives (isolation).
- `apply_all_directives` applies every active directive.
- A tag-scoped caller sees untagged directives plus its in-scope ones, and cannot create an
  untagged directive (that would steer everyone).

**Injection:**
- A mandatory-rules block near the top of the reasoning prompt, and a numbered reminder at its
  end.
- Both again in the forced-synthesis system prompt.
- The closing reads both, since it follows the opening prompt.
- The answer itself must never discuss directives.

There is no compliance note. One was once required in `done`, but nothing read it, and it was
JSON a small model could break.

## 14. Output language

If `llm_output_language` is set, the default "answer in the question's language" rule is
**removed** and a directive to write only in that language goes **last in the user message**
(the closing's too). It must not go in the system prompt, where later content
outranks it.

## 15. LATER: decision-orchestrated variant

Upstream has a mode in which a decision model is configured:
- the request is distilled into one search query (or `NONE` returns an empty answer);
- every layer runs in one parallel round;
- the decision model prunes the evidence and judges whether it is sufficient;
- fresh pages that alone suffice hide the lower layers;
- follow-up queries run as further rounds.

Not ported. Also dropped: Gemini rolling context caches.

---

## 16. Skill requirements

### 16.1 `reflect-retrieval-order` (pre-activated)

**Must achieve:** gather enough evidence to answer, at the lowest sufficient layer, without
false negatives.

**Decision rules:**
- Work pages → observations → raw facts, among the layers offered.
- A page or observation only answers if it **states** the answer. Sharing the topic is not
  enough.
- A stale result (`is_stale`, or freshness not `up_to_date`) is verified one layer down.
- Read the full page before answering from a snippet.
- Decompose questions into entity and concept searches, and vary the wording rather than
  repeating a query.
- Use `expand` when a fact needs its surrounding text.
- Never report absence until `recall` has run with the key terms verbatim (names, ids, codes).
- Depth by budget: `low` keeps the answer short but still descends when the answer is not
  stated; `high` searches every layer with variations and expands important facts.
- Signal readiness with `answer_ready`, and never write the answer as prose while searching.

**Must never:** call tools that were not offered; answer before searching; treat an
unsearched layer as evidence of absence.

**Failure modes:** stopping on a fresh but off-target page; echoing the question as the only
query; descending to raw facts after a fresh page answered, then padding the answer with
unrelated detail.

**Situations:**
1. A fresh page describes the pool's booking process, but the question asks for this week's
   closure dates. Descend.
2. "Has unit 4B ever filed a noise complaint?" Observations are empty. Recall on "4B" and
   "noise" before saying no.
3. A high-budget question about vendor performance over a year: several queries, plus expanding
   the key invoices.

### 16.2 `reflect-evidence-and-citation` (pre-activated)

**Must achieve:** an answer grounded only in retrieved results, with correct supersession and
honest uncertainty.

**Decision rules:**
- Infer freely about what the data covers.
- Never produce a value (number, date, name, status) for a period, entity or person the data
  does not cover. Extrapolation, interpolation and borrowing from a similar entity are all
  invention.
- If the value is not recorded, say so (that is a complete answer) and give what is recorded,
  labelled.
- Label derived values as estimates.
- For the same facet, the latest `mentioned_at` wins. Result order is relevance, not time.
- Timelines order by `occurred_*`.
- A recorded **decision with its rationale** stands against a later change that gives no
  overriding rationale. Report the later change as a departure. Only a later decision with its
  own reason replaces it.
- When applying events to an authoritative state, drop events dated at or before it (they are
  already counted). Show the derivation when resolving a conflict or doing arithmetic.
- An unresolvable inconsistency is stated, with the conflicting facts named and a range or
  conditional given. This counts as success.
- Ids go in brackets where they are used (`[f3]`); they are taken out before a person reads the
  answer, and kept as its sources.
- The answer is complete and non-conversational: no follow-up offers or questions.

**Must never:** invent entities or ids; average conflicting values; call a derived value
confirmed.

**Situations:**
1. Dues were raised to $410 in a March board vote with reasons, and an April spreadsheet cleanup
   shows $395 with no vote. Report $410 as standing and the cleanup as a departure.
2. Headcount is asked for a year with no record. Say it is not recorded and give the nearest
   recorded years, labelled.
3. Two same-day messages give different gate codes. State the conflict.

### 16.3 `directive-compliance` (when directives apply)

**Must achieve:** obey every delimited directive silently, and fill `directive_compliance` with
one line per directive. Directives outrank the default language rule.

**Never:** mention directives in the answer, or drop a directive because the evidence seems to
argue against it.

**Situations:** a directive to never name residents while the evidence is full of names; a
directive fixing a response language.

### 16.4 `disposition` (when traits are non-default)

As in §11, with one reference file per trait and level, written fresh.

**Never:** let a trait relax the grounding rules.

**Situations:** high skepticism with a single anonymous complaint; high literalism with "the
vendor said they'd try to come Tuesday".

### 16.5 `answer-as-document` (mental-model refresh)

**Must achieve:** write the page as markdown, each section starting with a heading (`##`, `###`
for a subsection), one paragraph, list, table or code fence per block. Keep full detail, and
prefer more blocks to summarising.

**Never:** write text before the first heading, leave a heading empty, or wrap the page in JSON.

**Failure modes:** a page with no headings; terse output.

### 16.6 On-demand skills (loaded through `skill_search`)

- `temporal-questions`: as/of reasoning and event application.
- `conflicting-memories`: conflict versus ambiguity.
- `thin-evidence-answers`: the not-recorded answer shape.
- `long-context-synthesis`: the reduce rules. Treat all evidence passes as one pool, supersede
  across passes by `mentioned_at`, and state ties.

Each needs 2–3 fresh situations and its own eval fixtures.

### 16.7 `reflect-claims-extraction` (map call; single-shot, pre-activated)

**Must achieve:** from one chunk of evidence, list every claim relevant to the question, one per
line, each followed by its `mentioned_at`, its occurrence date or range (or "unknown"), and the
exact memory ids.

**Never:** answer, conclude or resolve conflicts (conflicting claims stay separate).

**Empty output:** a fixed sentinel.

**Failure mode:** returning the sentinel for a relevant chunk (run at temperature 0).

**Situations:** a chunk that is half irrelevant; a chunk holding two contradictory counts.

### 16.8 `reflect-structured-extraction` and `answer-length-rewrite` (single-shot)

**Extraction:**
- Must achieve: fill the caller's schema from the answer text only.
- Arrays are real arrays.
- Required fields are filled whenever the answer holds the information.
- JSON only.
- Never invent a value the answer does not contain.

**Rewrite:**
- Must achieve: shorten the text to the target token budget, keeping key facts and structure.
- Output only the rewritten text, or sections JSON in document mode.
- Never add facts or ids.
- Failure mode: garbling an id (the presenter scrubs any that result).
