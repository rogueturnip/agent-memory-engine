import type { Agent } from "@mastra/core/agent";
import type { MemoryConfig, ObservationScopes } from "../config";
import { observationScopesSchema } from "../config";
import type { SqlPool, Tx } from "../db";
import { withScope } from "../db";
import { Defer } from "../operations";
import type { RecallRequest, RecallResult } from "../recall/types";
import { SYSTEM, visibilityColumns, visibilityFromRow, type MemoryScope, type Viewer, type Visibility } from "../scope";
import type { SkillRegistry } from "../skills/registry";
import { applyResponse, markFailed, type ApplyResult, type FetchedFact } from "./apply";
import {
  buildConsolidationMessage,
  buildDedupMessage,
  callWithRetry,
  parseConsolidation,
  parseDedup,
  repairResponse,
  touchedFacts,
  type BatchFact,
  type PoolObservation,
  type Usage,
} from "./llm";
import { batchKey, remainingCapacity, resolveScopes, ScopeResolutionError, settingsForScope, writeScopeKey, type ResolvedScopes } from "./scopes";

/**
 * CONSOLIDATION (spec/consolidation.md): turn a bank's new facts into
 * observations — one durable facet each, with its evidence and its current
 * value — inside ONE tenant.
 *
 * The invariant that matters most here is not in the spec, it is ours (plan
 * D8): facts are grouped by EXACT visibility before anything else, the
 * related-observation search runs as a viewer of exactly that level and is
 * narrowed to it, and the observations shown to the model are re-checked
 * against it. A person's private fact can only ever meet, and only ever
 * write, that person's private observations.
 */

export interface ConsolidationPayload {
  /** An explicit call: runs even with auto-consolidation off, and keeps going until the backlog drains. */
  callerRequested?: boolean;
  /** Only facts whose tags contain every tag of at least one of these scopes. */
  observationScopes?: string[][] | null;
}

export interface ConsolidationDeps {
  scope: MemoryScope;
  pool: SqlPool;
  embed(texts: string[]): Promise<number[][]>;
  consolidator: Agent;
  deduper: Agent;
  skills: SkillRegistry;
  recall(scope: MemoryScope, viewer: Viewer, request: RecallRequest): Promise<RecallResult>;
  cfg: MemoryConfig;
  log: { warn(obj: Record<string, unknown>, msg: string): void; error(obj: Record<string, unknown>, msg: string): void };
  /** Injected so tests skip the retry backoff. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ConsolidationContext {
  scope: MemoryScope;
  deadlineAt: number;
  isAlive(): Promise<boolean>;
  progress(patch: Record<string, unknown>): Promise<void>;
  /** Tags touched by earlier rounds of this chain (from the op's metadata), carried to the round that drains. */
  carried?: { tags: readonly string[]; untagged: boolean };
}

interface PendingFact extends BatchFact, FetchedFact {
  tags: string[];
  visibility: Visibility;
  /** The person's words or the assistant's: part of the batch key, and of which observations it may join. */
  speaker: "person" | "assistant";
  resolved: ResolvedScopes;
  key: string;
}

interface ConsolidationStats {
  total: number;
  processed: number;
  created: number;
  updated: number;
  deleted: number;
  merged: number;
  deduplicated: number;
  /** Facts the model found nothing durable in (its real answer, after the re-asks). */
  skipped: number;
  failed: number;
  /** Responses dropped because a source fact changed under them; those facts stay pending. */
  dropped: number;
  unresolvedActions: number;
  /** Every failed model attempt — even ones a split later rescued, because their deletes were lost. */
  failedAttempts: number;
  usage: Usage;
}

/** Bounded so a huge backlog never makes the count itself slow. */
const PENDING_COUNT_CAP = 100_000;
/** Below this much time left, hand off to a successor rather than start another batch. */
const DEADLINE_MARGIN_MS = 90_000;
const RELATED_MAX_TOKENS = 512;
const MAX_REASKS = 2;

const PENDING = `fact_type IN ('world', 'experience') AND consolidated_at IS NULL AND consolidation_failed_at IS NULL`;

function scopeFilterSql(scopes: readonly string[][] | null | undefined, param: number): string {
  if (!scopes || scopes.length === 0) return "TRUE";
  return `EXISTS (SELECT 1 FROM jsonb_array_elements($${param}::jsonb) s
                   WHERE tags @> ARRAY(SELECT jsonb_array_elements_text(s)))`;
}

interface FactRow {
  id: string;
  text: string;
  fact_type: "world" | "experience";
  tags: string[];
  observation_scopes: unknown;
  visibility: string;
  audience: string | null;
  owner_user_id: string | null;
  occurred_start: Date | string | null;
  occurred_end: Date | string | null;
  mentioned_at: Date | string | null;
  updated_at: Date | string;
}

const at = (d: Date | string | null) => (d === null ? null : new Date(d));

/** The viewer who can see exactly one visibility level — recall runs as them (RLS), narrowed to the level. */
function viewerFor(v: Visibility): Viewer {
  switch (v.level) {
    case "tenant":
      return { userId: null, audiences: [] };
    case "audience":
      return { userId: null, audiences: [v.audience] };
    case "private":
      return { userId: v.ownerUserId, audiences: [] };
  }
}

class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();
  /** Acquire every key, always in sorted order, so two holders of overlapping sets cannot deadlock. */
  async lock(keys: readonly string[]): Promise<() => void> {
    const releases: (() => void)[] = [];
    for (const key of [...new Set(keys)].sort()) {
      const prev = this.tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((r) => (release = r));
      const tail = prev.then(() => mine);
      this.tails.set(key, tail);
      await prev;
      releases.push(() => {
        release();
        if (this.tails.get(key) === tail) this.tails.delete(key);
      });
    }
    return () => releases.reverse().forEach((r) => r());
  }
}

export async function runConsolidation(deps: ConsolidationDeps, ctx: ConsolidationContext, payload: ConsolidationPayload): Promise<Record<string, unknown>> {
  const { scope, cfg } = deps;
  const caller = payload.callerRequested === true;
  if (!cfg.enableObservations) return { skipped: "observations are off for this bank" };
  // An explicit call drains the backlog even with auto-consolidation off.
  if (!caller && !cfg.enableAutoConsolidation) return { skipped: "auto-consolidation is off for this bank" };

  const stats: ConsolidationStats = {
    total: 0, processed: 0, created: 0, updated: 0, deleted: 0, merged: 0, deduplicated: 0,
    skipped: 0, failed: 0, dropped: 0, unresolvedActions: 0, failedAttempts: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
  };
  const refreshTags = new Set<string>(ctx.carried?.tags ?? []);
  const touched = { untagged: ctx.carried?.untagged === true };
  const run = <T,>(fn: (tx: Tx) => Promise<T>) => withScope(deps.pool, scope, SYSTEM, fn);
  const scopes = payload.observationScopes ?? null;
  const scopesJson = scopes ? JSON.stringify(scopes) : null;

  stats.total = Number(
    (
      await run((tx) =>
        tx.query<{ n: string | number }>(
          `SELECT count(*) AS n FROM (SELECT 1 FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND ${PENDING}
             AND ${scopeFilterSql(scopes, 4)} LIMIT $3) x`,
          scopesJson ? [scope.tenantId, scope.bankId, PENDING_COUNT_CAP, scopesJson] : [scope.tenantId, scope.bankId, PENDING_COUNT_CAP],
        ),
      )
    ).rows[0]?.n ?? 0,
  );

  const mutex = new KeyedMutex();
  const summary = () => {
    const out: Record<string, unknown> = { ...stats, pendingRefreshTags: [...refreshTags].sort(), pendingRefreshUntagged: touched.untagged };
    if (stats.failedAttempts > 0) {
      // Loud on purpose: a discarded response also discarded its deletes, even when a split rescued every fact.
      out["warning"] = `${stats.failedAttempts} model attempt(s) failed during this run`;
    }
    return out;
  };

  let budget = cfg.consolidationMaxMemoriesPerRound === 0 ? Number.POSITIVE_INFINITY : cfg.consolidationMaxMemoriesPerRound;
  for (;;) {
    if (Date.now() > ctx.deadlineAt - DEADLINE_MARGIN_MS) throw new Defer(new Date(), "time budget reached; continuing in a successor", summary());
    if (!(await ctx.isAlive())) return { ...summary(), cancelled: true };
    if (budget <= 0) break;

    const limit = Math.min(cfg.consolidationBatchSize, budget);
    const facts = await fetchPending(deps, limit, scopes, scopesJson);
    // Drained: the ONE round on which mental-model refreshes fire (spec §14).
    if (facts.length === 0) return { ...summary(), drained: true };
    budget -= facts.length;

    const before = stats.processed + stats.failed;
    const groups = new Map<string, PendingFact[]>();
    for (const f of facts) groups.set(f.key, [...(groups.get(f.key) ?? []), f]);

    // Groups in parallel up to the limit; if one fails, the others are awaited before the error surfaces.
    const queue = [...groups.values()];
    let firstError: unknown = null;
    const worker = async () => {
      while (queue.length > 0 && firstError === null) {
        const group = queue.shift()!;
        try {
          await consolidateGroup(deps, ctx, group, stats, refreshTags, mutex);
          if (group.some((f) => f.tags.length === 0)) touched.untagged = true;
        } catch (err) {
          firstError ??= err;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(cfg.consolidationLlmParallelism, groups.size) }, worker));
    if (firstError !== null) throw firstError;
    await ctx.progress({ processed: stats.processed, total: stats.total, created: stats.created, updated: stats.updated, merged: stats.merged, deleted: stats.deleted, failed: stats.failed });

    // Nothing moved (every response dropped under concurrent writes): try again later, never spin.
    if (stats.processed + stats.failed === before) throw new Defer(new Date(Date.now() + 30_000), "no progress this round; retrying shortly", summary());
  }

  // The round budget is spent. Keep going in a successor when asked to, or when auto is on.
  const more = await run((tx) =>
    tx.query(`SELECT 1 FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND ${PENDING} LIMIT 1`, [scope.tenantId, scope.bankId]),
  );
  if (more.rows.length > 0 && (caller || cfg.enableAutoConsolidation)) throw new Defer(new Date(), "round budget reached; continuing in a successor", summary());
  return more.rows.length === 0 ? { ...summary(), drained: true } : summary();
}

// ── §3 work selection ──────────────────────────────────────────────────────

async function fetchPending(deps: ConsolidationDeps, limit: number, scopes: string[][] | null, scopesJson: string | null): Promise<PendingFact[]> {
  const { scope, cfg } = deps;
  const parallel = cfg.consolidationLlmParallelism > 1;
  const read = parallel ? limit * 5 : limit;
  const { rows } = await withScope(deps.pool, scope, SYSTEM, (tx) =>
    tx.query<FactRow>(
      `SELECT id, text, fact_type, tags, observation_scopes, visibility, audience, owner_user_id, occurred_start, occurred_end, mentioned_at, updated_at
         FROM memory.memory_units
        WHERE tenant_id = $1 AND bank_id = $2 AND ${PENDING} AND ${scopeFilterSql(scopes, 4)}
        ORDER BY created_at ASC NULLS LAST, id ASC LIMIT $3`,
      scopesJson ? [scope.tenantId, scope.bankId, read, scopesJson] : [scope.tenantId, scope.bankId, read],
    ),
  );

  const facts: PendingFact[] = [];
  const unresolvable: string[] = [];
  for (const r of rows) {
    const visibility = visibilityFromRow(r);
    const speaker = r.fact_type === "experience" ? "assistant" : "person";
    const own = observationScopesSchema.safeParse(r.observation_scopes);
    const setting: ObservationScopes = r.observation_scopes !== null && own.success ? own.data : cfg.defaultObservationScopes;
    let resolved: ResolvedScopes;
    try {
      resolved = resolveScopes(r.tags, setting);
    } catch (err) {
      if (!(err instanceof ScopeResolutionError)) throw err;
      deps.log.warn({ factId: r.id, err: err.message }, "fact cannot be consolidated: its scopes do not resolve");
      unresolvable.push(r.id);
      continue;
    }
    facts.push({
      id: r.id,
      text: r.text,
      tags: r.tags,
      visibility,
      speaker,
      resolved,
      key: batchKey(visibility, speaker, resolved),
      occurredStart: at(r.occurred_start),
      occurredEnd: at(r.occurred_end),
      mentionedAt: at(r.mentioned_at),
      updatedAt: new Date(r.updated_at),
    });
  }
  await markFailed(deps.pool, scope, unresolvable);
  if (!parallel) return facts.slice(0, limit);

  // Fair fetch: oldest first, but no one group may take more than its share.
  const share = Math.ceil(limit / cfg.consolidationLlmParallelism);
  const taken = new Map<string, number>();
  const out: PendingFact[] = [];
  for (const f of facts) {
    if (out.length >= limit) break;
    const n = taken.get(f.key) ?? 0;
    if (n >= share) continue;
    taken.set(f.key, n + 1);
    out.push(f);
  }
  return out;
}

// ── §4 one group: every pass, every LLM batch ──────────────────────────────

async function consolidateGroup(
  deps: ConsolidationDeps,
  ctx: ConsolidationContext,
  group: PendingFact[],
  stats: ConsolidationStats,
  refreshTags: Set<string>,
  mutex: KeyedMutex,
): Promise<void> {
  const { visibility, resolved } = group[0]!;
  const release = await mutex.lock(resolved.scopes.map((s) => writeScopeKey(visibility, s)));
  try {
    let active = group;
    for (const [pass, scopeTags] of resolved.scopes.entries()) {
      const final = pass === resolved.scopes.length - 1;
      const failedHere = new Set<string>();
      for (let i = 0; i < active.length; i += deps.cfg.consolidationLlmBatchSize) {
        const chunk = active.slice(i, i + deps.cfg.consolidationLlmBatchSize);
        await processBatch(deps, ctx, chunk, scopeTags, final, stats, refreshTags, failedHere);
      }
      // A failing pass stops that fact's remaining passes.
      active = active.filter((f) => !failedHere.has(f.id));
    }
  } finally {
    release();
  }
}

/** §13: split on failure; re-ask facts a multi-fact response ignored. */
async function processBatch(
  deps: ConsolidationDeps,
  ctx: ConsolidationContext,
  batch: PendingFact[],
  scopeTags: string[],
  final: boolean,
  stats: ConsolidationStats,
  refreshTags: Set<string>,
  failedHere: Set<string>,
): Promise<void> {
  const asks = new Map<string, number>();
  const work: PendingFact[][] = [batch];
  while (work.length > 0) {
    const b = work.shift()!;
    // Defence in depth (§4): a batch must never mix scopes. If grouping ever lets one through, split it and say so.
    const keys = new Set(b.map((f) => f.key));
    if (keys.size > 1) {
      deps.log.error({ keys: [...keys] }, "consolidation grouping bug: a batch mixed scopes; splitting it");
      work.unshift(...[...keys].map((k) => b.filter((f) => f.key === k)));
      continue;
    }
    const out = await consolidateOnce(deps, b, scopeTags, final, stats);
    if (out === null) {
      if (b.length > 1) {
        const mid = Math.ceil(b.length / 2);
        work.unshift(b.slice(0, mid), b.slice(mid));
      } else {
        await markFailed(deps.pool, ctx.scope, [b[0]!.id]);
        failedHere.add(b[0]!.id);
        stats.failed++;
      }
      continue;
    }
    if (!out.applied) {
      stats.dropped++;
      continue;
    }
    const done = b.length === 1 ? b : b.filter((f) => out.touched.has(f.id));
    if (final) {
      stats.processed += done.length;
      if (b.length === 1 && !out.touched.has(b[0]!.id)) stats.skipped++;
      for (const f of done) for (const t of f.tags) refreshTags.add(t);
    }
    if (b.length > 1) {
      const missed = b.filter((f) => !out.touched.has(f.id));
      const firstTime = missed.filter((f) => (asks.get(f.id) ?? 0) === 0);
      const again = missed.filter((f) => (asks.get(f.id) ?? 0) >= 1 && (asks.get(f.id) ?? 0) < MAX_REASKS);
      for (const f of missed) asks.set(f.id, (asks.get(f.id) ?? 0) + 1);
      if (firstTime.length) work.push(firstTime);
      for (const f of again) work.push([f]);
    }
  }
}

// ── §6–9 one model call over one batch ────────────────────────────────────

async function consolidateOnce(
  deps: ConsolidationDeps,
  batch: PendingFact[],
  scopeTags: string[],
  final: boolean,
  stats: ConsolidationStats,
): Promise<(ApplyResult & { touched: Set<string> }) | null> {
  const { scope, cfg } = deps;
  const visibility = batch[0]!.visibility;
  const settings = settingsForScope(cfg, scopeTags);

  // §7 capacity.
  let remaining: number | null = null;
  if (settings.maxObservations >= 0 && scopeTags.length > 0) {
    const count =
      settings.maxObservations === 0
        ? 0
        : Number(
            (
              await withScope(deps.pool, scope, SYSTEM, (tx) => {
                const v = visibilityColumns(visibility);
                return tx.query<{ n: string | number }>(
                  `SELECT count(*) AS n FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND fact_type = 'observation'
                     AND visibility = $3 AND audience IS NOT DISTINCT FROM $4::text AND owner_user_id IS NOT DISTINCT FROM $5::text AND tags @> $6::text[]`,
                  [scope.tenantId, scope.bankId, v.visibility, v.audience, v.owner_user_id, scopeTags],
                );
              })
            ).rows[0]?.n ?? 0,
          );
    remaining = remainingCapacity(settings.maxObservations, scopeTags, count);
  }

  // §6 related observations: one embed call, one recall per fact, as a viewer of exactly this level.
  const vectors = await deps.embed(batch.map((f) => f.text));
  const viewer = viewerFor(visibility);
  const recalls = await Promise.all(
    batch.map((f, i) =>
      deps.recall(scope, viewer, {
        query: f.text,
        queryEmbedding: vectors[i]!,
        types: ["observation"],
        budget: "low",
        maxTokens: RELATED_MAX_TOKENS,
        reranking: "interleave",
        tags: scopeTags.length > 0 ? scopeTags : null,
        tagsMatch: scopeTags.length > 0 ? "all_strict" : "any",
        include: { entities: null },
        visibility,
      }),
    ),
  );
  // A failed recall is not "no related observations" — that would turn an update into a duplicate. It throws above.
  // Only observations of the same speaker: the person's facts never join one built from the
  // assistant's words, nor a summary that already mixes the two (written before they were kept apart).
  const speaker = batch[0]!.speaker;
  const poolIds = [...new Set(recalls.flatMap((r) => r.results.filter((x) => x.speaker === speaker).map((x) => x.id)))];
  const pool = await loadPool(deps, poolIds, visibility);

  const resolved = deps.skills.resolve("consolidator", { nearCapacity: remaining !== null && remaining <= batch.length });
  const response = await callWithRetry(
    {
      agent: deps.consolidator,
      skills: resolved.preactivated,
      temperature: 0,
      maxAttempts: cfg.consolidationMaxAttempts,
      sleep: deps.sleep,
      onFailedAttempt: (err) => {
        stats.failedAttempts++;
        deps.log.warn({ err: err instanceof Error ? err.message : String(err), batch: batch.length }, "consolidation attempt failed");
      },
    },
    buildConsolidationMessage({
      mission: settings.mission,
      remaining,
      speaker,
      facts: batch,
      pool,
      sourceFactsMaxTokens: settings.sourceFactsMaxTokens,
      sourceFactsMaxTokensPerObservation: settings.sourceFactsMaxTokensPerObservation,
    }),
    parseConsolidation,
    stats.usage,
  );
  if (response === null) return null;

  const repaired = repairResponse(response, { factIds: batch.map((f) => f.id), pool, remaining });
  stats.unresolvedActions += repaired.unresolvedActions;
  const touched = touchedFacts(repaired);
  const dedupSkills = deps.skills.resolve("deduper");
  const stamp = final ? (batch.length === 1 ? [batch[0]!.id] : batch.filter((f) => touched.has(f.id)).map((f) => f.id)) : [];

  const applied = await applyResponse(
    { pool: deps.pool, embed: deps.embed },
    {
      scope,
      visibility,
      scopeTags,
      facts: batch,
      response: repaired,
      stamp,
      producedBy: { ...resolved.producedBy, ...dedupSkills.producedBy },
      history: { enabled: cfg.enableObservationHistory, maxEntries: cfg.observationHistoryMaxEntries },
      dedup: {
        threshold: cfg.consolidationDedupThreshold,
        adjudicate: async (anchor, twin) =>
          (await callWithRetry(
            { agent: deps.deduper, skills: dedupSkills.preactivated, temperature: 0, maxAttempts: cfg.consolidationMaxAttempts, sleep: deps.sleep },
            buildDedupMessage(anchor, twin),
            (raw) => parseDedup(raw, twin),
            stats.usage,
          )) ?? { action: "keep" },
      },
    },
  );
  stats.created += applied.created;
  stats.updated += applied.updated;
  stats.deleted += applied.deleted;
  stats.merged += applied.merged;
  stats.deduplicated += applied.deduplicated;
  return { ...applied, touched };
}

/**
 * The observations shown to the model, read back with the visibility checked
 * AGAIN in SQL — the recall was already narrowed, this is the second lock on
 * the same door.
 */
async function loadPool(deps: ConsolidationDeps, ids: readonly string[], visibility: Visibility): Promise<PoolObservation[]> {
  if (ids.length === 0) return [];
  const v = visibilityColumns(visibility);
  return withScope(deps.pool, deps.scope, SYSTEM, async (tx) => {
    const { rows } = await tx.query<{
      id: string;
      text: string;
      proof_count: number | null;
      occurred_start: Date | string | null;
      occurred_end: Date | string | null;
      mentioned_at: Date | string | null;
      source_memory_ids: string[] | null;
    }>(
      `SELECT id, text, proof_count, occurred_start, occurred_end, mentioned_at, source_memory_ids FROM memory.memory_units
        WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[]) AND fact_type = 'observation'
          AND visibility = $4 AND audience IS NOT DISTINCT FROM $5::text AND owner_user_id IS NOT DISTINCT FROM $6::text`,
      [deps.scope.tenantId, deps.scope.bankId, ids, v.visibility, v.audience, v.owner_user_id],
    );
    const sourceIds = [...new Set(rows.flatMap((r) => r.source_memory_ids ?? []))];
    const { rows: src } = sourceIds.length
      ? await tx.query<{ id: string; text: string; context: string | null; occurred_start: Date | string | null; occurred_end: Date | string | null; mentioned_at: Date | string | null }>(
          `SELECT id, text, context, occurred_start, occurred_end, mentioned_at FROM memory.memory_units
            WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[])`,
          [deps.scope.tenantId, deps.scope.bankId, sourceIds],
        )
      : { rows: [] };
    const byId = new Map(src.map((s) => [s.id, s]));
    const order = new Map(ids.map((id, i) => [id, i]));
    return rows
      .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
      .map((r) => ({
        id: r.id,
        text: r.text,
        proofCount: r.proof_count ?? 1,
        occurredStart: at(r.occurred_start),
        occurredEnd: at(r.occurred_end),
        mentionedAt: at(r.mentioned_at),
        sources: (r.source_memory_ids ?? []).flatMap((id) => {
          const s = byId.get(id);
          return s ? [{ text: s.text, context: s.context, occurredStart: at(s.occurred_start), occurredEnd: at(s.occurred_end), mentionedAt: at(s.mentioned_at) }] : [];
        }),
      }));
  });
}
