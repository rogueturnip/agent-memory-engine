import { withScope, type SqlPool, type Tx } from "../db";
import { readProfile } from "../profile";
import { earlierVersions } from "../supersession";
import { invalidInput, notFound } from "../errors";
import { assertViewer, assertVisibility, type MemoryScope, type Viewer } from "../scope";
import { truncateToTokens } from "../tokens";
import {
  capQueryTerms,
  nearestSeeds,
  runGraphArm,
  runSemanticAndBm25,
  runTemporalArm,
  tokenizeQuery,
  tsqueryText,
  vectorLiteral,
  type ArmFilters,
  type ScoredRow,
  type TemporalRow,
  type TimeWindow,
} from "./arms";
import {
  applyFloors,
  assertNoBoosts,
  budgetChunks,
  budgetFacts,
  budgetSourceFacts,
  combinedScore,
  interleave,
  normaliseScores,
  passthroughBase,
  balanceSpeakers,
  preferObservations,
  prepareLists,
  proofNorm,
  recencyScore,
  rerankText,
  rrfFuse,
  trimPool,
  type ArmLists,
  type Candidate,
  type ChunkRow,
  type FactStatus,
  type Scored,
  type UnitPayload,
} from "./fusion";
import { isTagFilterActive, matchesTagFilter, validateTagFilter } from "./tags";
import { analyzeQueryTime } from "./temporal-query";
import { sameOrigin, type MemoryOrigin } from "../origin";
import {
  DEFAULT_RECALL_SETTINGS,
  FACT_TYPES,
  RECALL_CONSTANTS as K,
  type Budget,
  type FactType,
  type RecallChunk,
  type RecallEntity,
  type RecallFact,
  type RecallRequest,
  type RecallResult,
  type RecallSettings,
  type Reranker,
  type RerankingMode,
  type TagFilter,
  type Speaker,
} from "./types";

export * from "./types";

export interface RecallDeps {
  pool: SqlPool;
  embedQuery(text: string): Promise<number[]>;
  reranker?: Reranker;
  settings?: Partial<RecallSettings>;
  now?: () => Date;
}

const PASSTHROUGH: Reranker = { kind: "passthrough", rerank: () => Promise.resolve([]) };

// ── helpers ────────────────────────────────────────────────────────────────

const NAIVE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/;

/** ISO parse; a value with no zone is UTC (§1). */
export function parseInstant(v: string | Date, what: string): Date {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw invalidInput(`${what} is not a valid date`);
    return v;
  }
  if (typeof v !== "string") throw invalidInput(`${what} must be an ISO date string`);
  const s = v.trim();
  const iso = NAIVE.test(s) ? (s.length === 10 ? `${s}T00:00:00Z` : `${s.replace(" ", "T")}Z`) : s;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw invalidInput(`${what} is not a valid date`);
  return d;
}

/** Remove lone UTF-16 surrogates (§2.3). */
export function stripLoneSurrogates(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

/** §3: the thinking budget B. */
export function thinkingBudget(budget: Budget | undefined, maxTokens: number, s: RecallSettings): number {
  const level = budget ?? "mid";
  const override = s.budgetOverrides[level];
  if (override > 0) return override;
  if (s.recallBudgetFunction === "fixed") return s.budgetFixed[level];
  const b = Math.round(maxTokens * s.budgetAdaptiveRatio[level]);
  return Math.min(s.budgetMax, Math.max(s.budgetMin, b));
}

function toDate(v: unknown): Date | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

interface PayloadRow {
  id: string;
  fact_type: FactType;
  text: string;
  context: string | null;
  occurred_start: unknown;
  occurred_end: unknown;
  mentioned_at: unknown;
  document_id: string | null;
  chunk_id: string | null;
  tags: string[] | null;
  metadata: Record<string, unknown> | null;
  proof_count: number | null;
  source_memory_ids: string[] | null;
  status: FactStatus;
  inferred: boolean;
}

async function loadPayloads(tx: Tx, scope: MemoryScope, ids: readonly string[]): Promise<Map<string, UnitPayload>> {
  const out = new Map<string, UnitPayload>();
  if (ids.length === 0) return out;
  const { rows } = await tx.query<PayloadRow>(
    `SELECT u.id::text AS id, u.fact_type, u.text, u.context, u.occurred_start, u.occurred_end, u.mentioned_at,
            u.document_id, u.chunk_id, u.tags, u.metadata, u.proof_count, u.status, u.inferred,
            ARRAY(SELECT x::text FROM unnest(u.source_memory_ids) AS x) AS source_memory_ids
       FROM memory.memory_units u
      WHERE u.tenant_id = $1 AND u.bank_id = $2 AND u.id = ANY ($3::uuid[])`,
    [scope.tenantId, scope.bankId, ids],
  );
  const earlier = await earlierVersions(tx, scope, rows.map((r) => r.id));
  for (const r of rows) {
    out.set(r.id, {
      ...(earlier.has(r.id) ? { earlier: earlier.get(r.id)! } : {}),
      id: r.id,
      factType: r.fact_type,
      text: r.text,
      context: r.context,
      occurredStart: toDate(r.occurred_start),
      occurredEnd: toDate(r.occurred_end),
      mentionedAt: toDate(r.mentioned_at),
      documentId: r.document_id,
      chunkId: r.chunk_id,
      tags: r.tags ?? [],
      metadata: r.metadata ?? {},
      proofCount: r.proof_count === null ? null : Number(r.proof_count),
      sourceMemoryIds: r.source_memory_ids ?? [],
      inferred: r.inferred === true,
      status: r.status,
    });
  }
  return out;
}

async function bankExists(pool: SqlPool, scope: MemoryScope, viewer: Viewer): Promise<boolean> {
  return withScope(pool, scope, viewer, async (tx) => {
    const { rows } = await tx.query(`SELECT 1 FROM memory.memory_banks WHERE tenant_id = $1 AND bank_id = $2`, [
      scope.tenantId,
      scope.bankId,
    ]);
    return rows.length > 0;
  });
}

/** A fact's speaker: the assistant's own words are `experience`; everything else came from the person. */
const speakerOfFact = (t: "world" | "experience"): Speaker => (t === "experience" ? "assistant" : "person");

function toFact(p: UnitPayload, scores: RecallFact["scores"]): RecallFact {
  return {
    id: p.id,
    text: p.text,
    type: p.factType,
    // An observation's comes from its sources, which recall fills in once it has loaded them.
    speaker: p.factType === "observation" ? null : speakerOfFact(p.factType),
    // An observation is a conclusion drawn from facts, by nature; a fact is one when extraction said so.
    inferred: p.factType === "observation" || p.inferred,
    entities: [],
    context: p.context,
    occurredStart: iso(p.occurredStart),
    occurredEnd: iso(p.occurredEnd),
    mentionedAt: iso(p.mentionedAt),
    documentId: p.documentId,
    chunkId: p.chunkId,
    tags: p.tags,
    metadata: p.metadata,
    origins: [],
    ...(p.factType === "observation" ? { proofCount: p.proofCount ?? 1 } : {}),
    ...(p.status && p.status !== "active" ? { status: p.status } : {}),
    ...(p.earlier?.length ? { earlier: p.earlier } : {}),
    scores,
  };
}

function nonNegInt(v: number | undefined, fallback: number, what: string, allowMinusOne = false): number {
  if (v === undefined) return fallback;
  if (!Number.isInteger(v) || (v < 0 && !(allowMinusOne && v === -1))) throw invalidInput(`${what} must be an integer`);
  return v;
}

// ── recall ─────────────────────────────────────────────────────────────────

/**
 * Recall (spec/recall.md). Every database read runs as `viewer` — never the
 * system actor — so row-level security decides what this person can see in
 * every arm, including graph expansion and temporal spreading.
 */
/**
 * Recall, plus the viewer's always-on profile when `include.profile` asks for it (issue #9). The
 * profile is what is true now, so a recall "as known at" a moment does not get one.
 */
export async function recall(deps: RecallDeps, scope: MemoryScope, viewer: Viewer, request: RecallRequest): Promise<RecallResult> {
  const result = await recallFacts(deps, scope, viewer, request);
  if (request.include?.profile === true && request.knownAt === undefined) result.profile = await readProfile(deps.pool, scope, viewer);
  return result;
}

async function recallFacts(deps: RecallDeps, scope: MemoryScope, viewer: Viewer, request: RecallRequest): Promise<RecallResult> {
  assertViewer(viewer);
  const settings: RecallSettings = { ...DEFAULT_RECALL_SETTINGS, ...deps.settings };
  const now = (deps.now ?? (() => new Date()))();
  const reranker = deps.reranker ?? PASSTHROUGH;

  // §2.1 shape checks.
  if (typeof request.query !== "string") throw invalidInput("query is required");
  if (tokenizeQuery(request.query).length === 0) throw invalidInput("query must contain at least one word");
  const tagFilter: TagFilter = { tags: request.tags, tagsMatch: request.tagsMatch, tagGroups: request.tagGroups };
  validateTagFilter(tagFilter);
  let callerWindow: TimeWindow | null = null;
  if (request.temporalWindow) {
    const start = parseInstant(request.temporalWindow.start, "temporal_window.start");
    const end = parseInstant(request.temporalWindow.end, "temporal_window.end");
    if (end < start) throw invalidInput("temporal_window.end is earlier than start");
    callerWindow = { start, end };
  }
  const knownAt = request.knownAt !== undefined ? parseInstant(request.knownAt, "known_at") : null;
  if (knownAt && request.include?.history) throw invalidInput("known_at shows what was current then: it cannot be combined with include.history");
  const anchor = request.queryTimestamp !== undefined ? parseInstant(request.queryTimestamp, "query_timestamp") : (knownAt ?? now);
  const maxTokens = request.maxTokens ?? K.defaultMaxTokens;
  if (!Number.isInteger(maxTokens)) throw invalidInput("max_tokens must be an integer");
  const updatedAfter = request.createdAfter !== undefined ? parseInstant(request.createdAfter, "created_after") : null;
  const updatedBefore = request.createdBefore !== undefined ? parseInstant(request.createdBefore, "created_before") : null;
  if (request.budget !== undefined && !["low", "mid", "high"].includes(request.budget)) throw invalidInput("unknown budget");
  let mode: RerankingMode = request.reranking ?? "cross_encoder";
  if (!["cross_encoder", "rrf", "interleave"].includes(mode)) throw invalidInput("unknown reranking mode");
  assertNoBoosts(settings.strategyBoosts);

  // §2.3–2.4: clean and cap the query (truncated, never rejected).
  let query = stripLoneSurrogates(request.query);
  if (query.length > settings.queryMaxTokens) query = truncateToTokens(query, settings.queryMaxTokens);

  // §2.5 types.
  const requested = (request.types ?? []).filter((t) => t !== "opinion");
  for (const t of requested) if (!FACT_TYPES.includes(t as FactType)) throw invalidInput(`unknown fact type "${t}"`);
  const types: FactType[] =
    request.types && request.types.length > 0 ? FACT_TYPES.filter((t) => requested.includes(t)) : [...FACT_TYPES];

  // §2.6: a floor on a score nobody computes.
  const minScores = request.minScores ?? {};
  if (minScores.reranker !== undefined && reranker.kind === "passthrough") {
    throw invalidInput("min_scores.reranker needs a scoring reranker");
  }

  // §2.9: after validation, so a refused caller cannot probe for banks.
  if (!(await bankExists(deps.pool, scope, viewer))) throw notFound(`bank ${scope.bankId} not found`);
  if (types.length === 0) return { results: [] };

  // §3 / §16.
  const B = thinkingBudget(request.budget, maxTokens, settings);
  if (mode === "cross_encoder" && !settings.enableReranking) mode = "rrf";

  // §4: date analysis and the embedding, together.
  let window: TimeWindow | null = null;
  if (settings.enableTemporalRetrieval) {
    if (callerWindow) window = callerWindow;
    else {
      const a = analyzeQueryTime(query, anchor);
      if (a && a !== "none") window = a;
    }
  }
  const embedding = request.queryEmbedding ? [...request.queryEmbedding] : await deps.embedQuery(query);
  if (embedding.length === 0 || embedding.some((x) => typeof x !== "number" || !Number.isFinite(x))) {
    throw invalidInput("query embedding must be a non-empty array of finite numbers");
  }
  const vec = vectorLiteral(embedding);
  const filters: ArmFilters = {
    tags: tagFilter,
    updatedAfter,
    updatedBefore,
    visibility: request.visibility ? assertVisibility(request.visibility) : null,
    knownAt,
  };

  const semanticFloor = minScores.semantic ?? K.semanticMinSimilarity;
  const seedsFromSemantic = semanticFloor <= K.graphSeedMinSimilarity;
  const graphOn = settings.enableGraphRetrieval;
  const tokens = settings.enableTextSearch ? tokenizeQuery(query) : [];

  // Semantic + BM25 (one round trip) and temporal, on one transaction.
  // As known at a moment, a fact superseded since is history now: read it, and let `knownAt` decide.
  const history = { history: request.include?.history === true || knownAt !== null };
  const first = await withScope(deps.pool, scope, viewer, async (tx) => {
    let bm25: { tsquery: string; floor: number; limit: number; textSearchConfig: string } | null = null;
    if (tokens.length > 0) {
      const kept = await capQueryTerms(tx, scope, tokens, {
        max: settings.bm25MaxQueryTerms,
        selective: settings.bm25SelectiveTerms,
        textSearchConfig: settings.textSearchConfig,
      });
      if (kept.length > 0) {
        bm25 = {
          tsquery: tsqueryText(kept, settings.bm25MaxQueryTerms),
          floor: minScores.keyword ?? 0,
          limit: B,
          textSearchConfig: settings.textSearchConfig,
        };
      }
    }
    const sb = await runSemanticAndBm25(tx, scope, {
      types,
      embedding: vec,
      semanticFloor,
      semanticLimit: graphOn && seedsFromSemantic ? Math.max(B, K.graphMaxSeeds) : B,
      bm25,
      filters,
    });
    const temporal: TemporalRow[] = window
      ? await runTemporalArm(tx, scope, { types, embedding: vec, window, filters, budget: B })
      : [];
    return { ...sb, temporal };
  }, history);

  // §7 graph, per fact type, after the first connection is released.
  let graph: ScoredRow[] = [];
  if (graphOn) {
    const perType = await Promise.all(
      types.map((ft) =>
        withScope(deps.pool, scope, viewer, async (tx) => {
          const seeds = seedsFromSemantic
            ? first.semantic
                .filter((r) => r.factType === ft && r.score >= K.graphSeedMinSimilarity)
                .slice(0, K.graphMaxSeeds)
                .map((r) => r.id)
            : await nearestSeeds(tx, scope, { factType: ft, embedding: vec, filters });
          return runGraphArm(tx, scope, { factType: ft, seeds, limit: B, filters, timeoutMs: settings.graphTimeoutMs });
        }, history),
      ),
    );
    graph = perType.flat().map((g) => ({ id: g.id, factType: g.factType, score: g.activation }));
  }

  // §9.1–9.2 fusion.
  const lists: ArmLists = prepareLists(
    {
      semantic: first.semantic,
      bm25: first.bm25,
      graph,
      temporal: first.temporal.map((t) => ({
        id: t.id,
        factType: t.factType,
        score: t.temporalScore,
        temporalProximity: t.temporalProximity,
      })),
    },
    settings.recallMaxCandidatesPerSource,
  );
  const fused: Candidate[] = mode === "interleave" ? interleave(lists) : trimPool(rrfFuse(lists), settings.rerankerMaxCandidates);

  // Payloads only now, after the trim.
  const payloads = await withScope(
    deps.pool,
    scope,
    viewer,
    (tx) =>
      loadPayloads(
        tx,
        scope,
        fused.map((c) => c.id),
      ),
    history,
  );
  const resolved = fused.filter((c) => payloads.has(c.id));

  // §9.3 rerank + combined score.
  let scored: Scored[];
  if (mode === "interleave") {
    scored = resolved.map((c) => ({ cand: c, payload: payloads.get(c.id)!, reranker: null, final: c.fused }));
  } else {
    let base: { cand: Candidate; base: number; reranker: number | null }[];
    if (mode === "cross_encoder" && reranker.kind === "scoring" && resolved.length > 0) {
      const raw = await reranker.rerank(
        query,
        resolved.map((c) => rerankText(payloads.get(c.id)!)),
      );
      const got = normaliseScores(raw.slice(0, resolved.length));
      const scoredPart = resolved
        .slice(0, got.length)
        .map((c, i) => ({ cand: c, base: got[i]!, reranker: got[i]! as number | null }))
        .sort((a, b) => b.base - a.base);
      const rest = resolved.slice(got.length).map((c) => ({ cand: c, base: 0, reranker: 0 as number | null }));
      base = [...scoredPart, ...rest];
    } else {
      base = resolved.map((c, i) => ({ cand: c, base: passthroughBase(i, resolved.length), reranker: null }));
    }
    scored = base
      .map(({ cand, base: b0, reranker: rr }) => {
        const p = payloads.get(cand.id)!;
        const final = combinedScore(
          b0,
          recencyScore(p, anchor, settings.recency),
          cand.temporalProximity ?? 0.5,
          proofNorm(p.factType === "observation" ? p.proofCount : null),
        );
        return { cand, payload: p, reranker: rr, final };
      })
      .sort((a, b) => b.final - a.final);
  }

  // §10 floors, §11 prefer-observations, §12.1 cut.
  scored = applyFloors(scored, { reranker: minScores.reranker, final: minScores.final });
  const prefer = request.preferObservations ?? settings.recallPreferObservations;
  if (prefer && types.includes("observation") && (types.includes("world") || types.includes("experience"))) {
    scored = preferObservations(scored, 2 * B);
  }
  scored = balanceSpeakers(scored, settings.recallSpeakerMinShare);
  scored = scored.slice(0, 2 * B);

  const include = request.include ?? {};
  const entitiesOpt = include.entities === undefined ? { maxTokens: K.defaultEntitiesMaxTokens } : include.entities;
  const chunksOpt = include.chunks ?? null;
  const sourceOpt = include.sourceFacts ?? null;
  const chunkBudget = chunksOpt ? nonNegInt(chunksOpt.maxTokens, K.defaultChunksMaxTokens, "include.chunks.max_tokens") : 0;
  const sharedSourceBudget = sourceOpt
    ? nonNegInt(sourceOpt.maxTokens, K.defaultSourceFactsMaxTokens, "include.source_facts.max_tokens", true)
    : 0;
  const perObsBudget = sourceOpt
    ? nonNegInt(sourceOpt.maxTokensPerObservation, -1, "include.source_facts.max_tokens_per_observation", true)
    : -1;

  const result = await withScope(deps.pool, scope, viewer, async (tx): Promise<RecallResult> => {
    // Observation → its sources (only those this viewer can read).
    const obsSourceIds = [...new Set(scored.flatMap((s) => (s.payload.factType === "observation" ? s.payload.sourceMemoryIds : [])))];
    const sources = await loadPayloads(tx, scope, obsSourceIds);

    // §12.2 chunks, before fact budgeting.
    let chunks: Record<string, RecallChunk> | undefined;
    if (chunksOpt) {
      const order: string[] = [];
      const seen = new Set<string>();
      const push = (id: string | null) => {
        if (id && !seen.has(id)) {
          seen.add(id);
          order.push(id);
        }
      };
      for (const s of scored) {
        if (s.payload.factType === "observation") for (const sid of s.payload.sourceMemoryIds) push(sources.get(sid)?.chunkId ?? null);
        else push(s.payload.chunkId);
      }
      const rows = order.length
        ? (
            await tx.query<{
              chunk_id: string;
              document_id: string;
              chunk_index: number;
              chunk_text: string;
              doc_tags: string[] | null;
              has_doc: boolean;
            }>(
              `SELECT c.chunk_id, c.document_id, c.chunk_index, c.chunk_text, d.tags AS doc_tags, (d.id IS NOT NULL) AS has_doc
                 FROM memory.memory_chunks c
                 LEFT JOIN memory.memory_documents d
                   ON d.tenant_id = c.tenant_id AND d.bank_id = c.bank_id AND d.id = c.document_id
                WHERE c.tenant_id = $1 AND c.bank_id = $2 AND c.chunk_id = ANY ($3::text[])`,
              [scope.tenantId, scope.bankId, order],
            )
          ).rows
        : [];
      const byId = new Map(rows.map((r) => [r.chunk_id, r]));
      const filtering = isTagFilterActive(tagFilter);
      const eligible: ChunkRow[] = [];
      for (const id of order) {
        const r = byId.get(id);
        if (!r) continue;
        if (filtering && (!r.has_doc || !matchesTagFilter(r.doc_tags, tagFilter))) continue;
        eligible.push({ id: r.chunk_id, documentId: r.document_id, chunkIndex: Number(r.chunk_index), text: r.chunk_text });
      }
      chunks = {};
      for (const c of budgetChunks(eligible, chunkBudget)) chunks[c.id] = c;
    }

    // §12.3 facts.
    const kept = budgetFacts(
      scored.map((s) => ({ s, text: s.payload.text })),
      maxTokens,
    ).map((x) => x.s);
    const facts = kept.map((s) => {
      const f = toFact(s.payload, {
        final: s.final,
        reranker: s.reranker,
        semantic: s.cand.semantic,
        keyword: s.cand.keyword,
      });
      // As known then, every fact returned was current: a status it took later is not shown.
      if (knownAt) delete f.status;
      return f;
    });

    // Origins: each fact's document, or for an observation the documents of its readable sources.
    const docsOf = (p: UnitPayload): string[] =>
      p.factType === "observation" ? p.sourceMemoryIds.flatMap((id) => sources.get(id)?.documentId ?? []) : p.documentId ? [p.documentId] : [];
    const originDocs = [...new Set(kept.flatMap((s) => docsOf(s.payload)))];
    const originOf = new Map(
      originDocs.length
        ? (
            await tx.query<{ id: string; origin: MemoryOrigin }>(
              `SELECT id, origin FROM memory.memory_documents WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::text[]) AND origin IS NOT NULL`,
              [scope.tenantId, scope.bankId, originDocs],
            )
          ).rows.map((r) => [r.id, r.origin])
        : [],
    );
    const originsOf = (p: UnitPayload): MemoryOrigin[] => {
      const out: MemoryOrigin[] = [];
      for (const d of docsOf(p)) {
        const o = originOf.get(d);
        if (o && !out.some((x) => sameOrigin(x, o))) out.push(o);
      }
      return out;
    };
    for (const [i, s] of kept.entries()) facts[i]!.origins = originsOf(s.payload);
    // Who said an observation: the person, the assistant, or `both` when it merges their words.
    for (const [i, s] of kept.entries()) {
      if (s.payload.factType !== "observation") continue;
      const said = new Set(s.payload.sourceMemoryIds.flatMap((id) => {
        const src = sources.get(id);
        return src && src.factType !== "observation" ? [speakerOfFact(src.factType)] : [];
      }));
      facts[i]!.speaker = said.size === 0 ? null : said.size > 1 ? "both" : [...said][0]!;
    }

    // §12.4 source facts.
    let sourceFacts: Record<string, RecallFact> | undefined;
    let sourceFactsTruncated: boolean | undefined;
    if (sourceOpt) {
      const obs = kept.filter((s) => s.payload.factType === "observation");
      const texts = new Map([...sources.values()].map((p) => [p.id, p.text]));
      const keepIds = budgetSourceFacts(
        obs.map((o) => ({ sourceIds: o.payload.sourceMemoryIds })),
        texts,
        { shared: sharedSourceBudget, perObservation: perObsBudget },
      );
      sourceFacts = {};
      for (const id of keepIds) {
        const p = sources.get(id);
        if (!p) continue;
        sourceFacts[id] = { ...toFact(p, { final: 0, reranker: null, semantic: null, keyword: null }), origins: originsOf(p) };
        // Every source of an observation shown as known at a moment stood then (see `ArmFilters.knownAt`).
        if (knownAt) delete sourceFacts[id].status;
      }
      const advertised = new Set(obs.flatMap((o) => o.payload.sourceMemoryIds));
      sourceFactsTruncated = [...advertised].some((id) => !(id in (sourceFacts ?? {})));
      for (const f of facts) if (f.type === "observation") f.sourceFactIds = [...(payloads.get(f.id)?.sourceMemoryIds ?? [])];
    }

    // §12.5 entities.
    let entities: Record<string, RecallEntity> | undefined;
    if (entitiesOpt) {
      const unitIds = [
        ...new Set(kept.flatMap((s) => (s.payload.factType === "observation" ? s.payload.sourceMemoryIds : [s.payload.id]))),
      ];
      const { rows } = unitIds.length
        ? await tx.query<{ unit_id: string; id: string; canonical_name: string }>(
            `SELECT ue.unit_id::text AS unit_id, e.id::text AS id, e.canonical_name
               FROM memory.memory_unit_entities ue
               JOIN memory.memory_units u ON u.tenant_id = ue.tenant_id AND u.bank_id = ue.bank_id AND u.id = ue.unit_id
               JOIN memory.memory_entities e ON e.tenant_id = ue.tenant_id AND e.bank_id = ue.bank_id AND e.id = ue.entity_id
              WHERE ue.tenant_id = $1 AND ue.bank_id = $2 AND ue.unit_id = ANY ($3::uuid[])
              ORDER BY lower(e.canonical_name), e.id`,
            [scope.tenantId, scope.bankId, unitIds],
          )
        : { rows: [] };
      const byUnit = new Map<string, { id: string; name: string }[]>();
      for (const r of rows) {
        const list = byUnit.get(r.unit_id) ?? [];
        list.push({ id: r.id, name: r.canonical_name });
        byUnit.set(r.unit_id, list);
      }
      entities = {};
      for (const [i, s] of kept.entries()) {
        const units = s.payload.factType === "observation" ? s.payload.sourceMemoryIds : [s.payload.id];
        const names: string[] = [];
        for (const u of units) {
          for (const e of byUnit.get(u) ?? []) {
            if (!names.includes(e.name)) names.push(e.name);
            entities[e.id] ??= { id: e.id, canonicalName: e.name, observations: [] };
          }
        }
        facts[i]!.entities = names;
      }
    }

    const out: RecallResult = { results: facts };
    if (entities) out.entities = entities;
    if (chunks) out.chunks = chunks;
    if (sourceFacts) {
      out.sourceFacts = sourceFacts;
      out.sourceFactsTruncated = sourceFactsTruncated;
    }
    return out;
  }, history);

  // §2: an empty result re-checks the bank, so a concurrently deleted bank is a 404.
  if (result.results.length === 0 && !(await bankExists(deps.pool, scope, viewer))) {
    throw notFound(`bank ${scope.bankId} not found`);
  }
  if (window) result.timeWindow = { start: window.start.toISOString(), end: window.end.toISOString() };
  if (request.trace) {
    result.trace = {
      budget: B,
      reranking: mode,
      window: window ? { start: window.start.toISOString(), end: window.end.toISOString() } : null,
      arms: {
        semantic: first.semantic.length,
        bm25: first.bm25.length,
        graph: graph.length,
        temporal: first.temporal.length,
      },
      candidates: fused.length,
    };
  }
  return result;
}
