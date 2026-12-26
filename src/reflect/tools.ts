import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { SqlPool, Tx } from "../db";
import { withScope } from "../db";
import { vectorLiteral } from "../recall/arms";
import { matchesTagFilter } from "../recall/tags";
import { isCoarseRange } from "../recall/fusion";
import { formatDay, sourceExcerpts, span } from "../recall/render";
import type { RecallChunk, RecallFact, RecallRequest, RecallResult, TagFilter } from "../recall/types";
import { describeOrigin } from "../origin";
import type { MemoryScope, Viewer } from "../scope";
import { prune, shortTime, type IdKind, type Presenter } from "./presenter";

/**
 * The reflect agent's tools (spec/reflect.md §2), bound to ONE scope and ONE
 * viewer in a closure. Nothing the model passes can widen either: every read
 * goes through recall or a query run as the viewer, under RLS.
 *
 * Tool errors come in two kinds, and the difference matters:
 *  - a tool that RETURNS `{error}` is the model's mistake (a bad argument, an
 *    unknown id) and is fed back so it can correct itself;
 *  - a tool that THROWS is an infrastructure failure, and the run fails — an
 *    answer is never written from an evidence set we know is incomplete.
 */

const RETRIEVAL_TOOLS = ["search_mental_models", "read_mental_models", "search_observations", "recall", "expand", "count"] as const;

export interface ToolDefaults {
  searchObservationsMaxTokens: number;
  recallMaxTokens: number;
  recallMaxChunkTokens: number;
  readMentalModelsMaxTokens: number;
  searchMentalModelsMaxResults: number;
}

export const TOOL_DEFAULTS: ToolDefaults = {
  searchObservationsMaxTokens: 5000,
  recallMaxTokens: 2048,
  recallMaxChunkTokens: 1000,
  readMentalModelsMaxTokens: 6000,
  searchMentalModelsMaxResults: 5,
};

export interface ToolTraceEntry {
  tool: string;
  args: Record<string, unknown>;
  /** The raw (unaliased) output, for the caller's trace and `based_on`. */
  output: unknown;
  /** Exactly what the model was shown (aliased, pruned) — what a closing or synthesis call re-reads. */
  presented: unknown;
  error?: string;
}

/** What the loop tracks across tool calls. */
export interface ReflectState {
  trace: ToolTraceEntry[];
  /** A retrieval tool returned a non-error result (finding nothing counts). */
  searched: boolean;
  recallRan: boolean;
  /** Ids retrieved, per kind — citations are intersected with these (§8). */
  retrieved: { fact: Set<string>; observation: Set<string>; page: Set<string> };
  /** Every fact and observation any search returned, once each, in the order first found. */
  evidence: Map<string, { fact: RecallFact; alias: string }>;
  /** The content of pages read, for `based_on` (§10). */
  pages: Map<string, { name: string; content: string; full: boolean }>;
  /** An infrastructure failure: the run fails. */
  fatal: unknown;
  /** Each call that returned a result, by tool and input (`callKey`): the same call again would return the same. */
  calls: Set<string>;
  /** Tools that returned a result at least once. */
  ran: Set<string>;
  /** Calls refused because they repeated one already made: a model going round in circles. */
  repeats: number;
}

export function newState(): ReflectState {
  return {
    trace: [],
    searched: false,
    recallRan: false,
    retrieved: { fact: new Set(), observation: new Set(), page: new Set() },
    evidence: new Map(),
    pages: new Map(),
    fatal: null,
    calls: new Set(),
    ran: new Set(),
    repeats: 0,
  };
}

export interface ToolContext {
  pool: SqlPool;
  scope: MemoryScope;
  viewer: Viewer;
  presenter: Presenter;
  state: ReflectState;
  recall(request: RecallRequest): Promise<RecallResult>;
  embed(texts: string[]): Promise<number[][]>;
  /** The request's own filters, applied to every search. */
  filters: TagFilter & {
    types?: readonly string[] | null;
    createdAfter?: string | Date;
    createdBefore?: string | Date;
    /** Every search reads memory as it stood at this moment (recall's `knownAt`). */
    knownAt?: Date;
  };
  defaults: ToolDefaults;
  /** Clamp a token argument to [1000, ceiling]. */
  tokenCeiling(): number;
  excludedMentalModels: ReadonlySet<string>;
  /** The asking date: "today" for `between`. */
  asOf: Date;
  /** The ledger (engine.tally) as this viewer: the counted rows and the arithmetic, or "" when none count. */
  count?(question: string): Promise<string>;
  /** Called with a page search's hits; a returned line is added to the result as guidance (§4 release). */
  onPages?(pages: readonly { is_stale: boolean; content: string | null }[]): string | null;
}

const CHARS_PER_TOKEN = 4;
const tokensOf = (s: string) => Math.ceil(s.length / CHARS_PER_TOKEN);
const FULL_PAGE_MAX_TOKENS = 4000;
const SNIPPET_CHARS = 280;

function clampTokens(ctx: ToolContext, v: unknown, fallback: number, min = 1000): number | { error: string } {
  if (v === undefined || v === null) return Math.min(Math.max(fallback, min), Math.max(ctx.tokenCeiling(), min));
  if (typeof v !== "number" || !Number.isFinite(v)) return { error: "token arguments must be numbers" };
  return Math.min(Math.max(Math.round(v), min), Math.max(ctx.tokenCeiling(), min));
}

const run = <T,>(ctx: ToolContext, fn: (tx: Tx) => Promise<T>) => withScope(ctx.pool, ctx.scope, ctx.viewer, fn);

/** A fact or observation as the model sees it: aliased, pruned, minute-precision times. */
const SAID_BY = { person: "the person", assistant: "you (the assistant)", both: "both of you" } as const;

function presentFact(ctx: ToolContext, f: RecallFact, kind: IdKind, list: string): Record<string, unknown> | null {
  const alias = ctx.presenter.alias(kind, f.id);
  // Gathered once, whichever search found it: the answer is written from this set.
  if (!ctx.state.evidence.has(f.id)) ctx.state.evidence.set(f.id, { fact: f, alias });
  if (!ctx.presenter.firstShowing(list, f.id, true)) return null;
  const start = shortTime(f.occurredStart);
  const end = shortTime(f.occurredEnd);
  return prune({
    id: alias,
    text: f.text,
    // A correction someone said, with what it replaced: "the previous value" stays answerable.
    corrects: f.earlier?.some((e) => e.kind !== "updates") ? f.earlier.filter((e) => e.kind !== "updates").map((e) => e.text) : null,
    // An earlier value it replaced, true until then: "before Denver" stays answerable.
    before_this: f.earlier?.some((e) => e.kind === "updates")
      ? f.earlier.filter((e) => e.kind === "updates").map((e) => (e.until ? `${e.text} (until ${shortTime(e.until)})` : e.text))
      : null,
    // The person's own words are facts about their life; the assistant's are its suggestions.
    said_by: f.speaker ? SAID_BY[f.speaker] : null,
    // Concluded by extraction, not said: answered as "it sounds like…", never "you told me".
    inferred: f.inferred && f.type !== "observation" ? true : null,
    context: f.context,
    occurred_start: start,
    occurred_end: end !== start ? end : null,
    mentioned_at: shortTime(f.mentionedAt),
    entities: f.entities,
    metadata: f.metadata,
    // Where it came from, by kind and name only: a thread id never reaches the model.
    from: (f.origins ?? []).map(describeOrigin),
    chunk: f.chunkId ? ctx.presenter.alias("chunk", f.chunkId) : null,
  });
}

/** Run a tool body: record the trace, mark searches, turn throws into a fatal run. */
/**
 * A call's identity: the tool and its input, with `reason` left out (it is for the trace only)
 * and words compared without case or outer spaces. Two calls with one key return the same.
 */
export function callKey(tool: string, args: Record<string, unknown>): string {
  const norm = (v: unknown): unknown => {
    if (typeof v === "string") return v.trim().toLowerCase();
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.keys(v)
          .filter((k) => k !== "reason")
          .sort()
          .map((k) => [k, norm((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return `${tool} ${JSON.stringify(norm(args))}`;
}

async function traced(ctx: ToolContext, tool: string, args: Record<string, unknown>, body: () => Promise<{ shown: unknown; raw: unknown } | { error: string }>): Promise<unknown> {
  // A call made before returns what it returned then, which the model already has. A small model
  // that loses its place can repeat one call until it runs out of steps, never reaching the
  // searches that would answer: refuse the repeat and say so (the loop then moves it on).
  const key = callKey(tool, args);
  if (ctx.state.calls.has(key)) {
    ctx.state.repeats++;
    const error = `You already called ${tool} with this input; its result is above and will not change. Search a different way (another tool or other words), or call answer_ready.`;
    ctx.state.trace.push({ tool, args, output: null, presented: { error }, error });
    return { error };
  }
  try {
    const out = await body();
    if ("error" in out) {
      ctx.state.trace.push({ tool, args, output: null, presented: { error: out.error }, error: out.error });
      return { error: out.error };
    }
    ctx.state.calls.add(key);
    ctx.state.ran.add(tool);
    ctx.state.trace.push({ tool, args, output: out.raw, presented: out.shown });
    if ((RETRIEVAL_TOOLS as readonly string[]).includes(tool)) ctx.state.searched = true;
    if (tool === "recall") ctx.state.recallRan = true;
    ctx.presenter.see(JSON.stringify(out.raw));
    return out.shown;
  } catch (err) {
    ctx.state.fatal ??= err;
    throw err;
  }
}

const reason = z.string().optional().describe("Why you are calling this (for the trace only).");
// Loose schemas on purpose: a bad argument must come back to the model as {error}, which we decide, not a validation exception.
const loose = <T extends z.ZodRawShape>(shape: T) => z.object(shape).passthrough();

/** How many of the closest memories are read in the words they came from before an answer of "not recorded". */
export const VERIFY_MEMORIES = 8;

/**
 * The words the closest found memories came from: for each of the first `VERIFY_MEMORIES`
 * memories found (an observation through the facts it was built from), the turn it was taken
 * from and one either side, by speaker, one block per conversation. Read as the viewer, so a
 * turn they may not see never appears. Empty when none has stored text.
 *
 * A small extracting model keeps the gist of a statement and drops its detail (how long to leave
 * a mixture on, which chords, a person's title), so "nothing recorded" is often wrong: the detail
 * is in the conversation, beside a memory that was found.
 */
export async function wordsAroundFound(ctx: Pick<ToolContext, "pool" | "scope" | "viewer" | "state">, query?: string): Promise<string> {
  const closest = [...ctx.state.evidence.values()].slice(0, VERIFY_MEMORIES).map((e) => e.fact);
  const lookup = closest.filter((f) => !f.chunkId).flatMap((f) => (f.sourceFactIds ?? []).slice(0, 3));
  const rows = await run(ctx as ToolContext, async (tx) => {
    const sources = lookup.length
      ? (await tx.query<{ id: string; text: string; chunk_id: string | null; mentioned_at: Date | null }>(
          `SELECT id, text, chunk_id, mentioned_at FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[])`,
          [ctx.scope.tenantId, ctx.scope.bankId, lookup],
        )).rows
      : [];
    const chunkIds = [...new Set([...closest.map((f) => f.chunkId), ...sources.map((s) => s.chunk_id)].filter((c): c is string => !!c))];
    const chunks = chunkIds.length
      ? (await tx.query<{ chunk_id: string; document_id: string; chunk_index: number; chunk_text: string }>(
          `SELECT chunk_id, document_id, chunk_index, chunk_text FROM memory.memory_chunks WHERE tenant_id = $1 AND bank_id = $2 AND chunk_id = ANY ($3::text[])`,
          [ctx.scope.tenantId, ctx.scope.bankId, chunkIds],
        )).rows
      : [];
    return { sources, chunks };
  });
  const chunks: Record<string, RecallChunk> = Object.fromEntries(rows.chunks.map((c) => [c.chunk_id, { id: c.chunk_id, documentId: c.document_id, chunkIndex: c.chunk_index, text: c.chunk_text, truncated: false }]));
  const sourceFacts = Object.fromEntries(
    rows.sources.map((s) => [s.id, { id: s.id, text: s.text, chunkId: s.chunk_id, mentionedAt: s.mentioned_at ? new Date(s.mentioned_at).toISOString() : null, occurredStart: null } as unknown as RecallFact]),
  );
  return sourceExcerpts(closest, chunks, { sourceFacts, ...(query ? { query } : {}) });
}

export function buildTools(ctx: ToolContext, offered: ReadonlySet<string>) {
  const tools: Record<string, ReturnType<typeof createTool>> = {};
  const types = (want: readonly string[]) => {
    const asked = ctx.filters.types && ctx.filters.types.length > 0 ? ctx.filters.types : null;
    return asked ? want.filter((t) => asked.includes(t)) : [...want];
  };
  const searchBase = (): Partial<RecallRequest> => ({
    tags: ctx.filters.tags,
    tagsMatch: ctx.filters.tagsMatch,
    tagGroups: ctx.filters.tagGroups,
    createdAfter: ctx.filters.createdAfter,
    createdBefore: ctx.filters.createdBefore,
    ...(ctx.filters.knownAt ? { knownAt: ctx.filters.knownAt } : {}),
  });

  if (offered.has("search_observations")) {
    tools["search_observations"] = createTool({
      id: "search_observations",
      description: "Search consolidated observations: durable facets of what is known, each backed by facts.",
      inputSchema: loose({ query: z.string().optional(), max_tokens: z.unknown().optional(), reason }),
      execute: (async (input: { query?: unknown; max_tokens?: unknown }) =>
        traced(ctx, "search_observations", input as Record<string, unknown>, async () => {
          if (typeof input.query !== "string" || !input.query.trim()) return { error: "query is required" };
          const maxTokens = clampTokens(ctx, input.max_tokens, ctx.defaults.searchObservationsMaxTokens);
          if (typeof maxTokens !== "number") return maxTokens;
          const out = await ctx.recall({ ...searchBase(), query: input.query, types: types(["observation"]), maxTokens, include: { entities: {} } });
          for (const f of out.results) ctx.state.retrieved.observation.add(f.id);
          const pending = await run(ctx, (tx) =>
            tx.query<{ n: string | number }>(
              `SELECT count(*) AS n FROM (SELECT 1 FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2
                 AND consolidated_at IS NULL AND consolidation_failed_at IS NULL AND fact_type IN ('world', 'experience') LIMIT 100) x`,
              [ctx.scope.tenantId, ctx.scope.bankId],
            ),
          );
          const n = Number(pending.rows[0]?.n ?? 0);
          const shown = out.results.map((f) => presentFact(ctx, f, "observation", "observations"));
          return {
            raw: { observations: out.results, pending: n },
            shown: prune({
              observations: shown.filter(Boolean),
              already_shown: out.results.filter((_, i) => shown[i] === null).map((f) => ctx.presenter.alias("observation", f.id)),
              is_stale: n > 0,
              freshness: n === 0 ? "up_to_date" : n < 10 ? "slightly_stale" : "stale",
            }),
          };
        })) as never,
    });
  }

  if (offered.has("recall")) {
    tools["recall"] = createTool({
      id: "recall",
      description: "Search the raw facts (what was said and done), with their source text.",
      inputSchema: loose({ query: z.string().optional(), max_tokens: z.unknown().optional(), max_chunk_tokens: z.unknown().optional(), reason }),
      execute: (async (input: { query?: unknown; max_tokens?: unknown; max_chunk_tokens?: unknown }) =>
        traced(ctx, "recall", input as Record<string, unknown>, async () => {
          if (typeof input.query !== "string" || !input.query.trim()) return { error: "query is required" };
          const maxTokens = clampTokens(ctx, input.max_tokens, ctx.defaults.recallMaxTokens);
          if (typeof maxTokens !== "number") return maxTokens;
          const chunkTokens = clampTokens(ctx, input.max_chunk_tokens, ctx.defaults.recallMaxChunkTokens);
          if (typeof chunkTokens !== "number") return chunkTokens;
          const out = await ctx.recall({ ...searchBase(), query: input.query, types: types(["world", "experience"]), maxTokens, include: { entities: {}, chunks: { maxTokens: chunkTokens } } });
          for (const f of out.results) ctx.state.retrieved.fact.add(f.id);
          const shown = out.results.map((f) => presentFact(ctx, f, "fact", "memories"));
          const chunks = Object.fromEntries(Object.entries(out.chunks ?? {}).map(([id, c]) => [ctx.presenter.alias("chunk", id), c.text]));
          return {
            raw: { memories: out.results, chunks: out.chunks ?? {} },
            shown: prune({ memories: shown.filter(Boolean), already_shown: out.results.filter((_, i) => shown[i] === null).map((f) => ctx.presenter.alias("fact", f.id)), chunks }),
          };
        })) as never,
    });
  }

  if (offered.has("expand")) {
    tools["expand"] = createTool({
      id: "expand",
      description: "Read the source text around facts: their chunk, or the whole document.",
      inputSchema: loose({ memory_ids: z.unknown().optional(), depth: z.unknown().optional(), reason }),
      execute: (async (input: { memory_ids?: unknown; depth?: unknown }) =>
        traced(ctx, "expand", input as Record<string, unknown>, async () => {
          const ids = typeof input.memory_ids === "string" ? [input.memory_ids] : Array.isArray(input.memory_ids) ? input.memory_ids.filter((x): x is string => typeof x === "string") : [];
          if (ids.length === 0) return { error: "memory_ids is required" };
          const depth = input.depth === "document" ? "document" : input.depth === undefined || input.depth === "chunk" ? "chunk" : null;
          if (!depth) return { error: 'depth must be "chunk" or "document"' };
          const real = ids.map((x) => ctx.presenter.resolve(x));
          const rows = await run(ctx, async (tx) => {
            const units = await tx.query<{ id: string; text: string; chunk_id: string | null; document_id: string | null; tags: string[] }>(
              `SELECT id, text, chunk_id, document_id, tags FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[]) AND fact_type <> 'observation'`,
              [ctx.scope.tenantId, ctx.scope.bankId, real.filter((x) => /^[0-9a-f-]{36}$/i.test(x))],
            );
            const chunkIds = units.rows.map((u) => u.chunk_id).filter((c): c is string => !!c);
            const docIds = [...new Set(units.rows.map((u) => u.document_id).filter((d): d is string => !!d))];
            const chunks = chunkIds.length
              ? (await tx.query<{ chunk_id: string; chunk_text: string }>(`SELECT chunk_id, chunk_text FROM memory.memory_chunks WHERE tenant_id = $1 AND bank_id = $2 AND chunk_id = ANY ($3::text[])`, [ctx.scope.tenantId, ctx.scope.bankId, chunkIds])).rows
              : [];
            const docs =
              depth === "document" && docIds.length
                ? (await tx.query<{ id: string; original_text: string | null; metadata: Record<string, unknown> }>(`SELECT id, original_text, metadata FROM memory.memory_documents WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::text[])`, [ctx.scope.tenantId, ctx.scope.bankId, docIds])).rows
                : [];
            return { units: units.rows, chunks, docs };
          });
          const results = ids.map((alias, i) => {
            const u = rows.units.find((x) => x.id === real[i]);
            // Outside the viewer's visibility or the tag scope: indistinguishable from a missing id.
            if (!u || !matchesTagFilter(u.tags, ctx.filters)) return { id: alias, error: "not found" };
            ctx.state.retrieved.fact.add(u.id);
            const chunk = rows.chunks.find((c) => c.chunk_id === u.chunk_id);
            const out: Record<string, unknown> = { id: ctx.presenter.alias("fact", u.id), text: u.text, chunk: chunk?.chunk_text || null };
            if (depth === "document") {
              const doc = rows.docs.find((d) => d.id === u.document_id);
              out["document"] = doc ? (doc.original_text ?? "(this source keeps only its key points)") : "(the source document is withheld)";
              if (doc?.metadata && Object.keys(doc.metadata).length) out["metadata"] = doc.metadata;
            }
            return prune(out);
          });
          return { raw: { results: rows }, shown: { results } };
        })) as never,
    });
  }

  if (offered.has("count") && ctx.count) {
    const count = ctx.count;
    tools["count"] = createTool({
      id: "count",
      description:
        "Count or add up things the person did or has (bought, attended, fixed, sold, visited…): \"how many\", \"how much in total\". Code merges a thing told twice and does the arithmetic. Ask with the question as written.",
      inputSchema: loose({ question: z.string().optional(), reason }),
      execute: (async (input: { question?: unknown }) =>
        traced(ctx, "count", input as Record<string, unknown>, async () => {
          if (typeof input.question !== "string" || !input.question.trim()) return { error: "question is required" };
          const text = await count(input.question);
          return { raw: { text }, shown: text || "Nothing recorded counts for this question." };
        })) as never,
    });
  }

  if (offered.has("between")) {
    tools["between"] = createTool({
      id: "between",
      description:
        "How long between two things: days, weeks and months, counted in code. Give each as a found memory's id (its date is used) or a date a found memory gives (YYYY-MM-DD); leave `to` out to count to today. Use it for every \"how many days/weeks/months\" and \"how long ago\" instead of working it out.",
      inputSchema: loose({ from: z.string().optional(), to: z.string().optional(), reason }),
      execute: (async (input: { from?: unknown; to?: unknown }) =>
        traced(ctx, "between", input as Record<string, unknown>, async () => {
          const when = (v: unknown): { date: Date; label: string; rough: boolean } | { error: string } => {
            if (v === undefined || v === null || v === "") return { date: ctx.asOf, label: "today", rough: false };
            if (typeof v !== "string") return { error: "from and to are memory ids or dates (YYYY-MM-DD)" };
            if (/^\d{4}-\d{2}-\d{2}$/.test(v.trim())) {
              const day = v.trim();
              const d = new Date(`${day}T00:00:00Z`);
              if (Number.isNaN(d.getTime())) return { error: `${v} is not a date` };
              // A date must be one the memories give: code counts what was recorded, not the
              // model's reading of it. The edge of "in March" is not the day anything happened: a
              // model once counted March 1 → 31 as a 31-day stay beside "a 4-day trip".
              const days = recordedDays(ctx);
              if (days.exact.has(day) || day === isoDay(ctx.asOf)) return { date: d, label: day, rough: false };
              const vague = days.vague.get(day);
              if (vague)
                return {
                  error: `${day} is only the edge of "${vague}" in a found memory: it says when, not on which day or for how long. Give the memory's id for an approximate count, or use a length the memories state.`,
                };
              return { error: `${day} is not a date any found memory gives: give a found memory's id, or a date one of them states` };
            }
            const id = ctx.presenter.resolve(v.trim());
            const hit = ctx.state.evidence.get(id);
            if (!hit) return { error: `${v} is not a memory you found: give a found memory's id or a date` };
            const start = hit.fact.occurredStart ? new Date(hit.fact.occurredStart) : null;
            const said = hit.fact.mentionedAt ? new Date(hit.fact.mentionedAt) : null;
            const date = start ?? said;
            if (!date) return { error: `${v} has no date` };
            const rough = start ? isCoarseRange(start, hit.fact.occurredEnd ? new Date(hit.fact.occurredEnd) : null) : false;
            return { date, label: `${hit.alias}${start ? "" : " (when it was said)"}`, rough };
          };
          const a = when(input.from === undefined ? undefined : input.from);
          if ("error" in a) return a;
          if (input.from === undefined || input.from === "") return { error: "from is required" };
          const b = when(input.to);
          if ("error" in b) return b;
          const rough = a.rough || b.rough ? " Only the month or year of one is known, so the day count is approximate." : "";
          const text = `From ${a.label} to ${b.label}: ${span(a.date, b.date)}.${rough}`;
          return { raw: { text, from: formatDay(a.date), to: formatDay(b.date) }, shown: text };
        })) as never,
    });
  }

  if (offered.has("search_mental_models")) {
    tools["search_mental_models"] = createTool({
      id: "search_mental_models",
      description: "Search the curated knowledge pages for this memory.",
      inputSchema: loose({ query: z.string().optional(), max_results: z.unknown().optional(), reason }),
      execute: (async (input: { query?: unknown; max_results?: unknown }) =>
        traced(ctx, "search_mental_models", input as Record<string, unknown>, async () => {
          if (typeof input.query !== "string" || !input.query.trim()) return { error: "query is required" };
          const max = input.max_results === undefined ? ctx.defaults.searchMentalModelsMaxResults : input.max_results;
          if (typeof max !== "number" || max < 1) return { error: "max_results must be a positive number" };
          const [vec] = await ctx.embed([input.query]);
          const pages = await searchPages(ctx, vectorLiteral(vec!), Math.min(Math.round(max), 20));
          const hits = pages.map((p, i) => {
            ctx.state.retrieved.page.add(p.id);
            const content = p.content ?? "";
            const full = i === 0 && tokensOf(content) <= FULL_PAGE_MAX_TOKENS;
            ctx.state.pages.set(p.id, { name: p.name, content: full ? content : content.slice(0, SNIPPET_CHARS), full });
            return prune({
              id: ctx.presenter.alias("page", p.id),
              name: p.name,
              tags: p.tags,
              relevance: Math.round(p.similarity * 10_000) / 10_000,
              updated_at: shortTime(p.last_refreshed_at),
              is_stale: p.is_stale,
              staleness_reason: p.is_stale ? "new memories since its last refresh" : null,
              ...(full ? { content } : { snippet: content.slice(0, SNIPPET_CHARS), size_chars: content.length }),
            });
          });
          const guidance = ctx.onPages?.(pages) ?? null;
          return { raw: { mental_models: pages }, shown: prune({ mental_models: hits, guidance }) };
        })) as never,
    });
    tools["read_mental_models"] = createTool({
      id: "read_mental_models",
      description: "Read whole knowledge pages by id.",
      inputSchema: loose({ mental_model_ids: z.unknown().optional(), max_tokens: z.unknown().optional(), reason }),
      execute: (async (input: { mental_model_ids?: unknown; max_tokens?: unknown }) =>
        traced(ctx, "read_mental_models", input as Record<string, unknown>, async () => {
          const ids = Array.isArray(input.mental_model_ids) ? input.mental_model_ids.filter((x): x is string => typeof x === "string") : [];
          if (ids.length === 0) return { error: "mental_model_ids is required" };
          const budget = clampTokens(ctx, input.max_tokens, ctx.defaults.readMentalModelsMaxTokens);
          if (typeof budget !== "number") return budget;
          const real = ids.map((x) => ctx.presenter.resolve(x));
          const rows = await run(ctx, (tx) =>
            tx.query<{ id: string; name: string; content: string | null; tags: string[] }>(
              `SELECT id, name, content, tags FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::text[])`,
              [ctx.scope.tenantId, ctx.scope.bankId, real],
            ),
          );
          let used = 0;
          const pages: Record<string, unknown>[] = [];
          const notRead: string[] = [];
          for (const [i, id] of real.entries()) {
            const p = rows.rows.find((r) => r.id === id);
            if (!p || ctx.excludedMentalModels.has(id) || !matchesTagFilter(p.tags, ctx.filters)) {
              pages.push({ id: ids[i], error: "not found" });
              continue;
            }
            const cost = tokensOf(p.content ?? "");
            if (notRead.length > 0 || used + cost > budget) {
              notRead.push(ids[i]!);
              continue;
            }
            used += cost;
            ctx.state.retrieved.page.add(p.id);
            ctx.state.pages.set(p.id, { name: p.name, content: p.content ?? "", full: true });
            pages.push({ id: ctx.presenter.alias("page", p.id), name: p.name, content: p.content ?? "" });
          }
          return { raw: { pages: rows.rows }, shown: prune({ mental_models: pages, not_read: notRead }) };
        })) as never,
    });
  }
  return tools;
}

interface PageHit {
  id: string;
  name: string;
  content: string | null;
  tags: string[];
  similarity: number;
  last_refreshed_at: Date | string;
  is_stale: boolean;
}

async function searchPages(ctx: ToolContext, vec: string, limit: number): Promise<PageHit[]> {
  return run(ctx, async (tx) => {
    const { rows } = await tx.query<PageHit>(
      `SELECT m.id, m.name, m.content, m.tags, 1 - (m.embedding <=> $3::vector) AS similarity, m.last_refreshed_at,
              EXISTS (SELECT 1 FROM memory.memory_units u WHERE u.tenant_id = m.tenant_id AND u.bank_id = m.bank_id
                        AND u.created_at > m.last_refreshed_at AND (cardinality(m.tags) = 0 OR u.tags && m.tags)) AS is_stale
         FROM memory.memory_mental_models m
        WHERE m.tenant_id = $1 AND m.bank_id = $2 AND m.embedding IS NOT NULL AND NOT (m.id = ANY ($4::text[]))
        ORDER BY m.embedding <=> $3::vector LIMIT $5`,
      [ctx.scope.tenantId, ctx.scope.bankId, vec, [...ctx.excludedMentalModels], limit * 3],
    );
    return rows.filter((r) => matchesTagFilter(r.tags, ctx.filters)).slice(0, limit).map((r) => ({ ...r, similarity: Number(r.similarity) }));
  });
}

/** Which tools this request may use (§2: a tool is offered only when it is usable). */
/** The knowledge pages this viewer can see that were refreshed after `at`. */
export async function pagesRefreshedAfter(pool: SqlPool, scope: MemoryScope, viewer: Viewer, at: Date): Promise<string[]> {
  return withScope(pool, scope, viewer, async (tx) =>
    (
      await tx.query<{ id: string }>(`SELECT id FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2 AND last_refreshed_at > $3`, [
        scope.tenantId,
        scope.bankId,
        at.toISOString(),
      ])
    ).rows.map((r) => r.id),
  );
}

export async function offeredTools(ctx: Pick<ToolContext, "pool" | "scope" | "viewer" | "excludedMentalModels">, opts: { observations: boolean; ledger?: boolean }): Promise<Set<string>> {
  const out = new Set<string>(["recall", "between"]);
  if (opts.observations) out.add("search_observations");
  const { pages, docs, tallies } = await withScope(ctx.pool, ctx.scope, ctx.viewer, async (tx) => ({
    // Offered only when something countable is recorded: a tool that can only say "nothing" is a distraction.
    tallies: opts.ledger ? (await tx.query(`SELECT 1 FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND tally IS NOT NULL LIMIT 1`, [ctx.scope.tenantId, ctx.scope.bankId])).rows.length : 0,
    pages: (
      await tx.query<{ id: string }>(`SELECT id FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2 AND NOT (id = ANY ($3::text[])) LIMIT 1`, [
        ctx.scope.tenantId,
        ctx.scope.bankId,
        [...ctx.excludedMentalModels],
      ])
    ).rows.length,
    docs: (await tx.query(`SELECT 1 FROM memory.memory_documents WHERE tenant_id = $1 AND bank_id = $2 AND original_text IS NOT NULL LIMIT 1`, [ctx.scope.tenantId, ctx.scope.bankId])).rows.length,
  }));
  if (pages > 0) {
    out.add("search_mental_models");
    out.add("read_mental_models");
  }
  if (docs > 0) out.add("expand");
  if (tallies > 0) out.add("count");
  return out;
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** The days found memories give: exact dates, and the edges of ranges that only name a month or year. */
function recordedDays(ctx: ToolContext): { exact: Set<string>; vague: Map<string, string> } {
  const exact = new Set<string>();
  const vague = new Map<string, string>();
  for (const hit of ctx.state.evidence.values()) {
    const start = hit.fact.occurredStart ? new Date(hit.fact.occurredStart) : null;
    const end = hit.fact.occurredEnd ? new Date(hit.fact.occurredEnd) : null;
    if (hit.fact.mentionedAt) exact.add(isoDay(new Date(hit.fact.mentionedAt)));
    if (!start) continue;
    if (isCoarseRange(start, end)) {
      const name = end && end.getUTCMonth() !== start.getUTCMonth() ? String(start.getUTCFullYear()) : start.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
      vague.set(isoDay(start), name);
      if (end) vague.set(isoDay(end), name);
      continue;
    }
    exact.add(isoDay(start));
    if (end) exact.add(isoDay(end));
  }
  return { exact, vague };
}
