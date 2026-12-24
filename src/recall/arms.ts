import type { Tx } from "../db";
import { visibilityColumns, type MemoryScope, type Visibility } from "../scope";
import { buildTagSql, matchesTagFilter } from "./tags";
import { FACT_TYPES, RECALL_CONSTANTS as K, type FactType, type TagFilter } from "./types";

/**
 * The four retrieval arms (spec/recall.md §5–§8).
 *
 * Every query here runs inside a `withScope` transaction opened AS THE VIEWER,
 * so row-level security already hides other tenants and rows this viewer may
 * not see. Each query still names `tenant_id` and `bank_id` explicitly — for
 * the indexes, and as a second guard. Anything reached through a table that
 * carries no visibility of its own (links, the entity junction) is always
 * joined back to `memory_units` before it can surface, so expansion can never
 * return a row the viewer could not have read directly.
 */

// ── SQL plumbing ───────────────────────────────────────────────────────────

/** Positional parameters, numbered in the order they are added. */
class Params {
  readonly values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
  /** Append a fragment built elsewhere with `startIndex = next()`. */
  next(): number {
    return this.values.length + 1;
  }
}

/** Filters shared by every arm: tags (§14) and the `updated_at` window (§1). */
export interface ArmFilters {
  tags: TagFilter;
  updatedAfter: Date | null;
  updatedBefore: Date | null;
  /** Exact visibility, when the caller narrowed to one level. */
  visibility?: Visibility | null;
  /**
   * Facts as they stood at this moment (recall's `knownAt`): said by then, and not yet
   * superseded or retracted then. Needs history readable, since a fact superseded since is
   * history now.
   */
  knownAt?: Date | null;
}

interface Bound {
  t: string;
  b: string;
}

function bind(p: Params, scope: MemoryScope): Bound {
  return { t: p.add(scope.tenantId), b: p.add(scope.bankId) };
}

/** The per-row filters every arm applies, the graph arm included: the window and the exact visibility. */
function windowSql(alias: string, p: Params, f: ArmFilters): string {
  const parts: string[] = [];
  if (f.visibility) {
    const v = visibilityColumns(f.visibility);
    parts.push(
      `${alias}.visibility = ${p.add(v.visibility)} AND ${alias}.audience IS NOT DISTINCT FROM ${p.add(v.audience)}::text` +
        ` AND ${alias}.owner_user_id IS NOT DISTINCT FROM ${p.add(v.owner_user_id)}::text`,
    );
  }
  if (f.updatedAfter) parts.push(`${alias}.updated_at > ${p.add(f.updatedAfter.toISOString())}::timestamptz`);
  if (f.updatedBefore) parts.push(`${alias}.updated_at < ${p.add(f.updatedBefore.toISOString())}::timestamptz`);
  if (f.knownAt) {
    const at = p.add(f.knownAt.toISOString());
    // An observation is rewritten in place as evidence arrives, so its past text is not kept:
    // it stands as of a moment only when every fact it was built from stood then, which is
    // when it says nothing that was not known yet.
    parts.push(
      `CASE WHEN ${alias}.fact_type <> 'observation' THEN ${factAsOf(alias, at)}` +
        ` ELSE cardinality(${alias}.source_memory_ids) > 0 AND NOT EXISTS (SELECT 1 FROM unnest(${alias}.source_memory_ids) AS src(id)` +
        ` WHERE NOT EXISTS (SELECT 1 FROM memory.memory_units f WHERE f.tenant_id = ${alias}.tenant_id AND f.bank_id = ${alias}.bank_id` +
        ` AND f.id = src.id AND ${factAsOf("f", at)})) END`,
    );
  }
  return parts.length === 0 ? "TRUE" : parts.join(" AND ");
}

/**
 * A fact as it stood at `at`: said by then, by when it was said, not when the row was stored (a
 * conversation retained later, an import, was still said back then), and not superseded or
 * retracted by anything said by then.
 */
export function factAsOf(alias: string, at: string): string {
  return (
    `(coalesce(${alias}.mentioned_at, ${alias}.created_at) <= ${at}::timestamptz` +
    ` AND NOT EXISTS (SELECT 1 FROM memory.memory_supersessions s WHERE s.tenant_id = ${alias}.tenant_id AND s.bank_id = ${alias}.bank_id` +
    ` AND s.old_id = ${alias}.id AND coalesce(s.said_at, s.created_at) <= ${at}::timestamptz))`
  );
}

function tagsSql(alias: string, p: Params, f: ArmFilters): string {
  const frag = buildTagSql(`${alias}.tags`, f.tags, p.next());
  p.values.push(...frag.params);
  return frag.sql;
}

function filterSql(alias: string, p: Params, f: ArmFilters): string {
  return `${tagsSql(alias, p, f)} AND ${windowSql(alias, p, f)}`;
}

export function vectorLiteral(embedding: readonly number[]): string {
  return `[${embedding.map((x) => String(x)).join(",")}]`;
}

function toDate(v: unknown): Date | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

const PG_QUERY_CANCELED = "57014";

function pgCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const c = (err as { code: unknown }).code;
    return typeof c === "string" ? c : undefined;
  }
  return undefined;
}

// ── §6.1 tokenisation + §6.2 selective terms ───────────────────────────────

/** Lowercase, non-word/non-space → space, split. Unicode-aware `\w`. */
export function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_\s]/gu, " ")
    .split(/\s+/u)
    .filter((t) => t.length > 0);
}

/**
 * Keep the `max` rarest tokens (§6.2), ties by position, original order
 * restored. A token with no lexeme is a stopword and is dropped; a lexeme
 * absent from the statistics has df 0 (rare, kept first).
 */
export function selectTerms(
  tokens: readonly string[],
  lexemes: readonly (readonly string[])[],
  df: ReadonlyMap<string, number>,
  max: number,
): string[] {
  const scored: { tok: string; pos: number; df: number }[] = [];
  tokens.forEach((tok, pos) => {
    const lx = lexemes[pos] ?? [];
    if (lx.length === 0) return;
    scored.push({ tok, pos, df: Math.max(...lx.map((l) => df.get(l) ?? 0)) });
  });
  return scored
    .sort((a, b) => a.df - b.df || a.pos - b.pos)
    .slice(0, max)
    .sort((a, b) => a.pos - b.pos)
    .map((s) => s.tok);
}

/**
 * §6.2 against the live database. Document frequency comes from this bank's
 * rows as the viewer sees them, not from `pg_stats`: Postgres hides those from
 * the RLS role, and table-wide statistics would be a cross-tenant side channel
 * anyway. Runs inside a savepoint: any failure falls back to the first `max`
 * tokens without poisoning the surrounding transaction.
 */
export async function capQueryTerms(
  tx: Tx,
  scope: MemoryScope,
  tokens: readonly string[],
  opts: { max: number; selective: boolean; textSearchConfig: string },
): Promise<string[]> {
  if (tokens.length <= opts.max) return [...tokens];
  const fallback = tokens.slice(0, opts.max);
  if (!opts.selective) return fallback;
  await tx.query("SAVEPOINT recall_terms");
  try {
    const { rows: lx } = await tx.query<{ ord: number | string; lexemes: string[] | null }>(
      `SELECT t.ord, tsvector_to_array(to_tsvector($2::regconfig, t.tok)) AS lexemes
         FROM unnest($1::text[]) WITH ORDINALITY AS t(tok, ord) ORDER BY t.ord`,
      [tokens, opts.textSearchConfig],
    );
    const lexemes = tokens.map((_, i) => lx.find((r) => Number(r.ord) === i + 1)?.lexemes ?? []);
    const { rows: counts } = await tx.query<{ lexeme: string; n: number | string }>(
      `SELECT l.lexeme, (SELECT count(*) FROM memory.memory_units u
                          WHERE u.tenant_id = $1 AND u.bank_id = $2 AND u.search_vector @@ quote_literal(l.lexeme)::tsquery) AS n
         FROM unnest($3::text[]) AS l(lexeme)`,
      [scope.tenantId, scope.bankId, [...new Set(lexemes.flat())]],
    );
    await tx.query("RELEASE SAVEPOINT recall_terms");
    return selectTerms(tokens, lexemes, new Map(counts.map((c) => [c.lexeme, Number(c.n)])), opts.max);
  } catch {
    await tx.query("ROLLBACK TO SAVEPOINT recall_terms");
    return fallback;
  }
}

/** OR-joined tsquery source text. Tokens are word characters only, so quoting is safe. */
export function tsqueryText(tokens: readonly string[], max: number): string {
  return tokens
    .slice(0, max)
    .map((t) => `'${t}'`)
    .join(" | ");
}

// ── §5 semantic + §6 BM25, one round trip ──────────────────────────────────

export interface ScoredRow {
  id: string;
  factType: FactType;
  score: number;
}

export interface SemanticBm25Options {
  types: readonly FactType[];
  embedding: string;
  semanticFloor: number;
  semanticLimit: number;
  /** null = arm left out of the query entirely. */
  bm25: { tsquery: string; floor: number; limit: number; textSearchConfig: string } | null;
  filters: ArmFilters;
}

/**
 * A fact type written into the SQL, checked against the fixed list: the HNSW indexes are partial,
 * one per type (migrations/baseline.ts), and a type passed as a value cannot select one. With the
 * constant, the planner can choose between the index and an exact scan; at 25,000 facts of the
 * scale test it still chose the exact scan, and forcing the index there was slower.
 */
function factTypeLiteral(ft: string): FactType {
  if (!(FACT_TYPES as readonly string[]).includes(ft)) throw new Error(`unknown fact type: ${ft}`);
  return ft as FactType;
}

export async function runSemanticAndBm25(
  tx: Tx,
  scope: MemoryScope,
  o: SemanticBm25Options,
): Promise<{ semantic: ScoredRow[]; bm25: ScoredRow[] }> {
  if (o.types.length === 0) return { semantic: [], bm25: [] };
  // ANN profile for recall (§5): deep, strict distance order, bounded resume.
  await tx.query(
    `SELECT set_config('hnsw.ef_search', '200', true),
            set_config('hnsw.iterative_scan', 'strict_order', true),
            set_config('hnsw.max_scan_tuples', '4000', true)`,
  );
  const p = new Params();
  const { t, b } = bind(p, scope);
  const q = `${p.add(o.embedding)}::vector`;
  const floor = p.add(o.semanticFloor);
  const semLimit = p.add(o.semanticLimit);
  const parts: string[] = [];
  for (const ft of o.types) {
    parts.push(`(SELECT u.id::text AS id, u.fact_type, 'semantic' AS arm, (1 - (u.embedding <=> ${q}))::float8 AS score
       FROM memory.memory_units u
      WHERE u.tenant_id = ${t} AND u.bank_id = ${b} AND u.fact_type = '${factTypeLiteral(ft)}'
        AND u.embedding IS NOT NULL
        AND 1 - (u.embedding <=> ${q}) >= ${floor}
        AND ${filterSql("u", p, o.filters)}
      ORDER BY u.embedding <=> ${q}
      LIMIT ${semLimit})`);
  }
  if (o.bm25) {
    const tq = `to_tsquery(${p.add(o.bm25.textSearchConfig)}::regconfig, ${p.add(o.bm25.tsquery)})`;
    const lim = p.add(o.bm25.limit);
    const kwFloor = o.bm25.floor > 0 ? p.add(o.bm25.floor) : null;
    for (const ft of o.types) {
      // The floor is applied to the ordered, limited slice from outside, so
      // the rank expression is computed once (§6.3).
      const inner = `SELECT u.id::text AS id, u.fact_type, 'bm25' AS arm, ts_rank_cd(u.search_vector, q.q)::float8 AS score
         FROM memory.memory_units u, ${tq} AS q(q)
        WHERE u.tenant_id = ${t} AND u.bank_id = ${b} AND u.fact_type = ${p.add(ft)}
          AND u.search_vector @@ q.q
          AND ${filterSql("u", p, o.filters)}
        ORDER BY score DESC, u.id DESC
        LIMIT ${lim}`;
      parts.push(kwFloor ? `(SELECT * FROM (${inner}) s WHERE s.score >= ${kwFloor})` : `(${inner})`);
    }
  }
  const { rows } = await tx.query<{ id: string; fact_type: FactType; arm: string; score: number | string }>(
    parts.join("\nUNION ALL\n"),
    p.values,
  );
  const semantic: ScoredRow[] = [];
  const bm25: ScoredRow[] = [];
  for (const r of rows) {
    const row = { id: r.id, factType: r.fact_type, score: Number(r.score) };
    (r.arm === "semantic" ? semantic : bm25).push(row);
  }
  return { semantic, bm25 };
}

/** §7.1 standalone seed query, used when the semantic floor is above the seed threshold. */
export async function nearestSeeds(
  tx: Tx,
  scope: MemoryScope,
  o: { factType: FactType; embedding: string; filters: ArmFilters },
): Promise<string[]> {
  const p = new Params();
  const { t, b } = bind(p, scope);
  const q = `${p.add(o.embedding)}::vector`;
  const { rows } = await tx.query<{ id: string }>(
    `SELECT u.id::text AS id FROM memory.memory_units u
      WHERE u.tenant_id = ${t} AND u.bank_id = ${b} AND u.fact_type = ${p.add(o.factType)}
        AND u.embedding IS NOT NULL
        AND 1 - (u.embedding <=> ${q}) >= ${p.add(K.graphSeedMinSimilarity)}
        AND ${filterSql("u", p, o.filters)}
      ORDER BY u.embedding <=> ${q}
      LIMIT ${p.add(K.graphMaxSeeds)}`,
    p.values,
  );
  return rows.map((r) => r.id);
}

// ── §7 graph ───────────────────────────────────────────────────────────────

type GraphSource = "entity" | "semantic" | "causal";

export interface GraphHit {
  src: GraphSource;
  id: string;
  score: number;
  tags: string[];
}

export interface GraphRow {
  id: string;
  factType: FactType;
  activation: number;
}

const CAUSAL = `('causes', 'caused_by', 'enables', 'prevents')`;

function graphSql(
  p: Params,
  scope: MemoryScope,
  o: { factType: FactType; seeds: readonly string[]; limit: number; filters: ArmFilters },
  withEntity: boolean,
): string {
  const { t, b } = bind(p, scope);
  const seeds = `${p.add(o.seeds)}::uuid[]`;
  const ft = p.add(o.factType);
  const lim = p.add(o.limit);
  // Only bound when used: an unreferenced parameter has no inferable type.
  const perEntity = withEntity ? p.add(K.linkExpansionPerEntityLimit) : "";
  const unitJoin = (alias: string, idExpr: string) =>
    `JOIN memory.memory_units ${alias} ON ${alias}.tenant_id = ${t} AND ${alias}.bank_id = ${b} AND ${alias}.id = ${idExpr}`;

  const ctes: string[] = [];
  if (withEntity && o.factType !== "observation") {
    ctes.push(
      `seed_ents AS (
        SELECT DISTINCT ue.entity_id FROM memory.memory_unit_entities ue
         WHERE ue.tenant_id = ${t} AND ue.bank_id = ${b} AND ue.unit_id = ANY (${seeds}))`,
      // fact_type and window BEFORE the per-entity cap; a ranking window, not a lateral limit.
      `ent_ranked AS (
        SELECT ue.entity_id, ue.unit_id,
               row_number() OVER (PARTITION BY ue.entity_id ORDER BY ue.unit_id DESC) AS rn
          FROM memory.memory_unit_entities ue
          ${unitJoin("u", "ue.unit_id")}
         WHERE ue.tenant_id = ${t} AND ue.bank_id = ${b}
           AND ue.entity_id IN (SELECT entity_id FROM seed_ents)
           AND u.fact_type = ${ft} AND NOT (u.id = ANY (${seeds}))
           AND ${windowSql("u", p, o.filters)})`,
      `entity_hits AS (
        SELECT unit_id AS id, count(DISTINCT entity_id)::float8 AS score
          FROM ent_ranked WHERE rn <= ${perEntity}
         GROUP BY unit_id ORDER BY score DESC, unit_id DESC LIMIT ${lim})`,
    );
  } else if (withEntity) {
    // §7.3: observations reach each other through their sources' entities.
    ctes.push(
      `seed_sources AS MATERIALIZED (
        SELECT DISTINCT s.id FROM memory.memory_units o CROSS JOIN LATERAL unnest(o.source_memory_ids) AS s(id)
         WHERE o.tenant_id = ${t} AND o.bank_id = ${b} AND o.id = ANY (${seeds}))`,
      `src_ents AS (
        SELECT DISTINCT ue.entity_id FROM memory.memory_unit_entities ue
         WHERE ue.tenant_id = ${t} AND ue.bank_id = ${b} AND ue.unit_id IN (SELECT id FROM seed_sources))`,
      `conn_ranked AS (
        SELECT ue.entity_id, ue.unit_id,
               row_number() OVER (PARTITION BY ue.entity_id ORDER BY ue.unit_id DESC) AS rn
          FROM memory.memory_unit_entities ue
          ${unitJoin("cu", "ue.unit_id")}
         WHERE ue.tenant_id = ${t} AND ue.bank_id = ${b}
           AND ue.entity_id IN (SELECT entity_id FROM src_ents)
           AND ue.unit_id NOT IN (SELECT id FROM seed_sources))`,
      `connected AS MATERIALIZED (SELECT DISTINCT unit_id AS id FROM conn_ranked WHERE rn <= ${perEntity})`,
      // One single-element containment probe per connected source, fact_type
      // kept out of the probe behind the MATERIALIZED fence (planner note). It carries
      // every column `windowSql` reads, `knownAt` included.
      `probe AS MATERIALIZED (
        SELECT DISTINCT o.id, o.tenant_id, o.bank_id, o.fact_type, o.source_memory_ids, o.updated_at, o.created_at, o.mentioned_at, o.visibility, o.audience, o.owner_user_id
          FROM connected c
          CROSS JOIN LATERAL (
            SELECT x.id, x.tenant_id, x.bank_id, x.fact_type, x.source_memory_ids, x.updated_at, x.created_at, x.mentioned_at, x.visibility, x.audience, x.owner_user_id FROM memory.memory_units x
             WHERE x.tenant_id = ${t} AND x.bank_id = ${b} AND x.source_memory_ids @> ARRAY[c.id]) o)`,
      `obs_cands AS (
        SELECT pr.id, pr.source_memory_ids FROM probe pr
         WHERE pr.fact_type = 'observation' AND NOT (pr.id = ANY (${seeds}))
           AND ${windowSql("pr", p, o.filters)})`,
      `entity_hits AS (
        SELECT oc.id, count(DISTINCT s.id)::float8 AS score
          FROM obs_cands oc CROSS JOIN LATERAL unnest(oc.source_memory_ids) AS s(id)
          JOIN connected c ON c.id = s.id
         GROUP BY oc.id ORDER BY score DESC, oc.id DESC LIMIT ${lim})`,
    );
  }
  ctes.push(
    `sem_raw AS (
      SELECT l.to_unit_id AS id, l.weight FROM memory.memory_links l
       WHERE l.tenant_id = ${t} AND l.bank_id = ${b} AND l.link_type = 'semantic' AND l.from_unit_id = ANY (${seeds})
      UNION ALL
      SELECT l.from_unit_id AS id, l.weight FROM memory.memory_links l
       WHERE l.tenant_id = ${t} AND l.bank_id = ${b} AND l.link_type = 'semantic' AND l.to_unit_id = ANY (${seeds}))`,
    `sem_hits AS (
      SELECT r.id, max(r.weight)::float8 AS score FROM sem_raw r
      ${unitJoin("u", "r.id")}
       WHERE u.fact_type = ${ft} AND NOT (r.id = ANY (${seeds})) AND ${windowSql("u", p, o.filters)}
       GROUP BY r.id ORDER BY score DESC, r.id DESC LIMIT ${lim})`,
    `causal_hits AS (
      SELECT l.to_unit_id AS id, max(l.weight)::float8 AS score FROM memory.memory_links l
      ${unitJoin("u", "l.to_unit_id")}
       WHERE l.tenant_id = ${t} AND l.bank_id = ${b} AND l.link_type IN ${CAUSAL}
         AND l.from_unit_id = ANY (${seeds}) AND u.fact_type = ${ft} AND ${windowSql("u", p, o.filters)}
       GROUP BY l.to_unit_id ORDER BY score DESC, l.to_unit_id DESC LIMIT ${lim})`,
  );
  const unions = [
    ...(withEntity ? [`SELECT 'entity' AS src, id, score FROM entity_hits`] : []),
    `SELECT 'semantic' AS src, id, score FROM sem_hits`,
    `SELECT 'causal' AS src, id, score FROM causal_hits`,
  ];
  // Joined back to memory_units once more: tags for §7.4, and RLS on the output.
  return `WITH ${ctes.join(",\n")},
    hits AS (${unions.join(" UNION ALL ")})
    SELECT h.src, h.id::text AS id, h.score, u.tags FROM hits h ${unitJoin("u", "h.id")}
    ${withEntity ? "" : `ORDER BY h.score DESC, h.id DESC LIMIT ${lim}`}`;
}

/** §7.4: activation = tanh(0.5·entities) + max semantic + max causal; top B; then tags in memory. */
export function mergeGraph(hits: readonly GraphHit[], factType: FactType, limit: number, tags: TagFilter): GraphRow[] {
  const by = new Map<string, { ent: number; sem: number; causal: number; tags: string[] }>();
  for (const h of hits) {
    const m = by.get(h.id) ?? { ent: 0, sem: 0, causal: 0, tags: h.tags };
    if (h.src === "entity") m.ent = Math.max(m.ent, h.score);
    else if (h.src === "semantic") m.sem = Math.max(m.sem, h.score);
    else m.causal = Math.max(m.causal, h.score);
    by.set(h.id, m);
  }
  return [...by.entries()]
    .map(([id, m]) => ({ id, factType, activation: Math.tanh(0.5 * m.ent) + m.sem + m.causal, tags: m.tags }))
    .sort((a, b) => b.activation - a.activation || (a.id < b.id ? 1 : -1))
    .slice(0, limit)
    .filter((r) => matchesTagFilter(r.tags, tags))
    .map(({ id, factType: f, activation }) => ({ id, factType: f, activation }));
}

/**
 * §7 for one fact type. The caller supplies seeds (already ≥ 0.3, ≤ 20).
 * On a statement timeout the entity sub-arm is dropped and semantic + causal
 * rerun alone, limited to B in total; observations just return empty.
 */
export async function runGraphArm(
  tx: Tx,
  scope: MemoryScope,
  o: { factType: FactType; seeds: readonly string[]; limit: number; filters: ArmFilters; timeoutMs: number },
): Promise<GraphRow[]> {
  if (o.seeds.length === 0 || o.limit <= 0) return [];
  const run = async (withEntity: boolean) => {
    const p = new Params();
    const sql = graphSql(p, scope, o, withEntity);
    const { rows } = await tx.query<{ src: GraphSource; id: string; score: number | string; tags: string[] | null }>(sql, p.values);
    return rows.map((r) => ({ src: r.src, id: r.id, score: Number(r.score), tags: r.tags ?? [] }));
  };
  const { rows: cur } = await tx.query<{ v: string }>(`SELECT current_setting('statement_timeout') AS v`);
  const previous = cur[0]?.v ?? "0";
  await tx.query("SAVEPOINT recall_graph");
  let hits: GraphHit[];
  try {
    await tx.query(`SELECT set_config('statement_timeout', $1, true)`, [String(Math.max(1, Math.floor(o.timeoutMs)))]);
    hits = await run(true);
    await tx.query(`SELECT set_config('statement_timeout', $1, true)`, [previous]);
    await tx.query("RELEASE SAVEPOINT recall_graph");
  } catch (err) {
    await tx.query("ROLLBACK TO SAVEPOINT recall_graph");
    if (pgCode(err) !== PG_QUERY_CANCELED) throw err;
    if (o.factType === "observation") return [];
    hits = await run(false);
  }
  return mergeGraph(hits, o.factType, o.limit, o.filters.tags);
}

// ── §8 temporal ────────────────────────────────────────────────────────────

export interface TimeWindow {
  start: Date;
  end: Date;
}

export interface DatedRow {
  id: string;
  factType: FactType;
  similarity: number;
  occurredStart: Date | null;
  occurredEnd: Date | null;
  mentionedAt: Date | null;
}

export interface TemporalRow {
  id: string;
  factType: FactType;
  temporalScore: number;
  /** Raw proximity, null when the row has no date. §9.3 uses this. */
  temporalProximity: number | null;
}

/** Effective date for bucketing (§8.2): occurred_start, mentioned_at, occurred_end. */
function bucketDate(r: DatedRow): Date | null {
  return r.occurredStart ?? r.mentionedAt ?? r.occurredEnd;
}

/** How on time one instant is for the window: 1 inside, falling to 0 at half the window past the nearest edge. */
function instantProximity(t: number, w: TimeWindow): number {
  const start = w.start.getTime();
  const end = w.end.getTime();
  if (t >= start && t <= end) return 1;
  const half = (end - start) / 2;
  // A zero-length window has no scale to decay over: only its own instant is on time.
  if (half <= 0) return 0;
  return 1 - Math.min(Math.abs(t - (t < start ? start : end)) / half, 1);
}

/**
 * §8.3. Null when the row has no usable date (callers pick 0.5 or 0.3).
 *
 * Measured to the window, not its midpoint: from the midpoint, a fact on the
 * window's edge scored 0, so "last month" pushed down what happened 29 days
 * ago. A full occurred range (a trip, a month-level date) is on time when it
 * overlaps the window, and otherwise counts from its nearer end.
 */
export function proximity(r: DatedRow, w: TimeWindow): number | null {
  if (r.occurredStart && r.occurredEnd) {
    const s = r.occurredStart.getTime();
    const e = r.occurredEnd.getTime();
    if (s <= w.end.getTime() && e >= w.start.getTime()) return 1;
    return instantProximity(e < w.start.getTime() ? e : s, w);
  }
  const d = r.occurredStart ?? r.occurredEnd ?? r.mentionedAt;
  return d ? instantProximity(d.getTime(), w) : null;
}

/** §8.2: 8 time buckets, round-robin by similarity rank, 10 picks. Pool is similarity-ordered. */
export function pickEntryPoints(pool: readonly DatedRow[], w: TimeWindow, count: number = K.temporalEntryPoints): DatedRow[] {
  if (pool.length <= count) return [...pool];
  const n = K.temporalBuckets;
  const span = w.end.getTime() - w.start.getTime();
  const buckets: DatedRow[][] = Array.from({ length: n }, () => []);
  const sorted = [...pool].sort((a, b) => b.similarity - a.similarity);
  for (const r of sorted) {
    const d = bucketDate(r);
    let i = 0;
    if (d && span > 0) i = Math.floor(((d.getTime() - w.start.getTime()) / span) * n);
    buckets[Math.min(n - 1, Math.max(0, i))]!.push(r);
  }
  const out: DatedRow[] = [];
  for (let round = 0; out.length < count; round++) {
    const picks = buckets.map((bk) => bk[round]).filter((r): r is DatedRow => r !== undefined);
    if (picks.length === 0) break;
    picks.sort((a, b) => b.similarity - a.similarity);
    for (const r of picks) {
      if (out.length >= count) break;
      out.push(r);
    }
  }
  return out;
}

const BOOST: Record<string, number> = { causes: 2.0, caused_by: 2.0, enables: 1.5, prevents: 1.5 };

interface DatedDbRow {
  id: string;
  fact_type: FactType;
  sim: number | string;
  occurred_start: unknown;
  occurred_end: unknown;
  mentioned_at: unknown;
}

function toDated(r: DatedDbRow): DatedRow {
  return {
    id: r.id,
    factType: r.fact_type,
    similarity: Number(r.sim),
    occurredStart: toDate(r.occurred_start),
    occurredEnd: toDate(r.occurred_end),
    mentionedAt: toDate(r.mentioned_at),
  };
}

export async function runTemporalArm(
  tx: Tx,
  scope: MemoryScope,
  o: { types: readonly FactType[]; embedding: string; window: TimeWindow; filters: ArmFilters; budget: number },
): Promise<TemporalRow[]> {
  if (o.types.length === 0) return [];
  // §8.1 pool, ordered by similarity (never by date).
  const p = new Params();
  const { t, b } = bind(p, scope);
  const q = `${p.add(o.embedding)}::vector`;
  const ws = `${p.add(o.window.start.toISOString())}::timestamptz`;
  const we = `${p.add(o.window.end.toISOString())}::timestamptz`;
  const minSim = p.add(K.temporalSemanticMinSimilarity);
  const lim = p.add(K.temporalPoolSize);
  const parts = o.types.map(
    (ft) => `(SELECT u.id::text AS id, u.fact_type, (1 - (u.embedding <=> ${q}))::float8 AS sim,
             u.occurred_start, u.occurred_end, u.mentioned_at
        FROM memory.memory_units u
       WHERE u.tenant_id = ${t} AND u.bank_id = ${b} AND u.fact_type = ${p.add(ft)}
         AND u.embedding IS NOT NULL
         AND ((u.occurred_start IS NOT NULL AND u.occurred_end IS NOT NULL
               AND u.occurred_start <= ${we} AND u.occurred_end >= ${ws})
           OR u.mentioned_at BETWEEN ${ws} AND ${we}
           OR u.occurred_start BETWEEN ${ws} AND ${we}
           OR u.occurred_end BETWEEN ${ws} AND ${we})
         AND 1 - (u.embedding <=> ${q}) >= ${minSim}
         AND ${filterSql("u", p, o.filters)}
       ORDER BY u.embedding <=> ${q}
       LIMIT ${lim})`,
  );
  const { rows } = await tx.query<DatedDbRow>(parts.join("\nUNION ALL\n"), p.values);
  const pool = rows.map(toDated);

  const out = new Map<string, TemporalRow>();
  const frontier: { id: string; factType: FactType; parent: number }[] = [];
  for (const ft of o.types) {
    for (const r of pickEntryPoints(
      pool.filter((x) => x.factType === ft),
      o.window,
    )) {
      const prox = proximity(r, o.window);
      out.set(r.id, { id: r.id, factType: ft, temporalScore: prox ?? 0.5, temporalProximity: prox });
      frontier.push({ id: r.id, factType: ft, parent: 1.0 });
    }
  }

  // §8.4 spreading.
  let budget = o.budget - out.size;
  for (let iter = 0; iter < K.spreadingIterations && budget > 0 && frontier.length > 0; iter++) {
    const batch = frontier.splice(0, K.spreadingFrontier);
    const parentOf = new Map(batch.map((f) => [f.id, f.parent]));
    const sp = new Params();
    const sb = bind(sp, scope);
    const sq = `${sp.add(o.embedding)}::vector`;
    const { rows: nb } = await tx.query<DatedDbRow & { source_id: string; link_type: string; weight: number | string }>(
      `SELECT src.id::text AS source_id, l.link_type, l.weight, u.id::text AS id, u.fact_type,
              (1 - (u.embedding <=> ${sq}))::float8 AS sim, u.occurred_start, u.occurred_end, u.mentioned_at
         FROM unnest(${sp.add(batch.map((f) => f.id))}::uuid[], ${sp.add(batch.map((f) => f.factType))}::text[]) AS src(id, ft)
         CROSS JOIN LATERAL (
           SELECT l.to_unit_id, l.link_type, l.weight FROM memory.memory_links l
            WHERE l.tenant_id = ${sb.t} AND l.bank_id = ${sb.b} AND l.from_unit_id = src.id
              AND l.link_type IN ('temporal', 'causes', 'caused_by', 'enables', 'prevents')
              AND l.weight >= ${sp.add(K.spreadingMinWeight)}
            ORDER BY l.weight DESC LIMIT ${sp.add(K.spreadingNeighbours)}) l
         JOIN memory.memory_units u ON u.tenant_id = ${sb.t} AND u.bank_id = ${sb.b} AND u.id = l.to_unit_id
        WHERE u.fact_type = src.ft AND u.embedding IS NOT NULL
          AND 1 - (u.embedding <=> ${sq}) >= ${sp.add(K.temporalSemanticMinSimilarity)}
          AND ${filterSql("u", sp, o.filters)}`,
      sp.values,
    );
    const best = new Map<string, { row: DatedRow; propagated: number }>();
    for (const r of nb) {
      if (out.has(r.id)) continue;
      const parent = parentOf.get(r.source_id) ?? 0.5;
      const propagated = parent * Number(r.weight) * (BOOST[r.link_type] ?? 1.0) * K.spreadingDecay;
      const cur = best.get(r.id);
      if (!cur || propagated > cur.propagated) best.set(r.id, { row: toDated(r), propagated });
    }
    const ordered = [...best.values()].sort((a, b) => b.propagated - a.propagated);
    for (const { row, propagated } of ordered) {
      if (budget <= 0) break;
      const prox = proximity(row, o.window);
      const combined = Math.max(prox ?? 0.3, propagated);
      out.set(row.id, { id: row.id, factType: row.factType, temporalScore: combined, temporalProximity: prox });
      budget--;
      if (combined > K.spreadingJoinThreshold && budget > 0) {
        frontier.push({ id: row.id, factType: row.factType, parent: combined });
      }
    }
  }
  return [...out.values()];
}
