import type { SqlPool, Tx } from "../db";
import { withScope } from "../db";
import { uuidv7 } from "../ids";
import { vectorLiteral } from "../recall/arms";
import { SYSTEM, visibilityColumns, type MemoryScope, type Visibility } from "../scope";
import type { RepairResult } from "./llm";
import { writeScopeKey } from "./scopes";

/**
 * Apply one consolidation response atomically (spec/consolidation.md §9–12).
 *
 * Everything that needs a model or the embedder happens first, with no
 * transaction open. Then ONE transaction locks the write set, re-checks that
 * nothing it read has moved, and writes. A response built on facts that
 * changed underneath it is dropped whole — stamps included — so those facts are
 * simply read again on the next fetch.
 */

export interface FetchedFact {
  id: string;
  updatedAt: Date;
}

export interface ApplyInput {
  scope: MemoryScope;
  visibility: Visibility;
  /** The pass's write scope; an observation's tags always include these (decided by code). */
  scopeTags: readonly string[];
  facts: readonly FetchedFact[];
  response: RepairResult;
  /** Facts to mark consolidated (only on a multi-scope fact's final pass). */
  stamp: readonly string[];
  producedBy: Record<string, string>;
  history: { enabled: boolean; maxEntries: number };
  dedup: {
    threshold: number;
    /** The `observation-dedup` call for one pair: merge (with a union text) or keep. */
    adjudicate(anchor: string, twin: string): Promise<{ action: "merge"; text: string } | { action: "keep" }>;
  };
}

export interface ApplyDeps {
  pool: SqlPool;
  embed(texts: string[]): Promise<number[][]>;
}

export interface ApplyResult {
  /** False when a source fact changed under the response and nothing was written. */
  applied: boolean;
  created: number;
  updated: number;
  deleted: number;
  merged: number;
  /** Creates or updates folded into a near-identical observation (§10). */
  deduplicated: number;
  /** Actions skipped because every source had been deleted (§8 step 9). */
  skippedDeadSources: number;
}

interface Twin {
  id: string;
  text: string;
  mergedText: string;
  mergedEmbedding: number[];
}

interface Bounds {
  event_date: Date | null;
  occurred_start: Date | null;
  occurred_end: Date | null;
  mentioned_at: Date | null;
}

const DEDUP_CONCURRENCY = 8;
const DEDUP_TOP_K = 5;

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** SQL for "an observation in this write scope": exact visibility, and every scope tag. */
function inWriteScope(alias: string, first: number): string {
  return `${alias}.fact_type = 'observation' AND ${alias}.visibility = $${first} AND ${alias}.audience IS NOT DISTINCT FROM $${first + 1}::text
    AND ${alias}.owner_user_id IS NOT DISTINCT FROM $${first + 2}::text AND ${alias}.tags @> $${first + 3}::text[]`;
}

function writeScopeParams(v: Visibility, tags: readonly string[]): unknown[] {
  const c = visibilityColumns(v);
  return [c.visibility, c.audience, c.owner_user_id, [...tags]];
}

/** §10 probe: the closest observation in the same write scope, at or above the threshold. */
async function probeTwin(tx: Tx, input: ApplyInput, embedding: number[], exclude: string | null): Promise<{ id: string; text: string } | null> {
  const { rows } = await tx.query<{ id: string; text: string; sim: number }>(
    `SELECT u.id, u.text, 1 - (u.embedding <=> $3::vector) AS sim FROM memory.memory_units u
      WHERE u.tenant_id = $1 AND u.bank_id = $2 AND ${inWriteScope("u", 4)}
        AND u.embedding IS NOT NULL AND ($8::uuid IS NULL OR u.id <> $8::uuid)
      ORDER BY u.embedding <=> $3::vector LIMIT ${DEDUP_TOP_K}`,
    [input.scope.tenantId, input.scope.bankId, vectorLiteral(embedding), ...writeScopeParams(input.visibility, input.scopeTags), exclude],
  );
  const best = rows.find((r) => Number(r.sim) >= input.dedup.threshold);
  return best ? { id: best.id, text: best.text } : null;
}

export async function applyResponse(deps: ApplyDeps, input: ApplyInput): Promise<ApplyResult> {
  const result: ApplyResult = { applied: false, created: 0, updated: 0, deleted: 0, merged: 0, deduplicated: 0, skippedDeadSources: 0 };
  const run = <T,>(fn: (tx: Tx) => Promise<T>) => withScope(deps.pool, input.scope, SYSTEM, fn);

  // §8 step 9 preflight: drop actions whose sources are all gone, before embedding anything.
  const batchIds = input.facts.map((f) => f.id);
  const live = new Set(
    (
      await run((tx) =>
        tx.query<{ id: string }>(`SELECT id FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[])`, [
          input.scope.tenantId,
          input.scope.bankId,
          batchIds,
        ]),
      )
    ).rows.map((r) => r.id),
  );
  const alive = <T extends { sourceFactIds: string[] }>(a: T) => a.sourceFactIds.some((id) => live.has(id));
  const creates = input.response.creates.filter(alive);
  const updates = input.response.updates.filter(alive);
  result.skippedDeadSources = input.response.creates.length - creates.length + (input.response.updates.length - updates.length);

  // Embed every surviving text in ONE call, then probe and adjudicate twins (§10).
  const texts = [...creates.map((c) => c.text), ...updates.map((u) => u.text)];
  const vectors = texts.length ? await deps.embed(texts) : [];
  if (vectors.length !== texts.length) throw new Error(`embedder returned ${vectors.length} vectors for ${texts.length} texts`);
  const createVec = vectors.slice(0, creates.length);
  const updateVec = vectors.slice(creates.length);

  const dedupOn = input.dedup.threshold < 1;
  const findTwin = async (text: string, vec: number[], exclude: string | null): Promise<Twin | null> => {
    if (!dedupOn) return null;
    const twin = await run((tx) => probeTwin(tx, input, vec, exclude));
    if (!twin) return null;
    const verdict = await input.dedup.adjudicate(text, twin.text);
    if (verdict.action !== "merge") return null;
    return { id: twin.id, text: twin.text, mergedText: verdict.text, mergedEmbedding: [] };
  };
  const createTwins = await mapLimit(creates.map((c, i) => [c, i] as const), DEDUP_CONCURRENCY, ([c, i]) => findTwin(c.text, createVec[i]!, null));
  const updateTwins = await mapLimit(updates.map((u, i) => [u, i] as const), DEDUP_CONCURRENCY, ([u, i]) => findTwin(u.text, updateVec[i]!, u.observationId));
  const twins = [...createTwins, ...updateTwins].filter((t): t is Twin => t !== null);
  if (twins.length) {
    const merged = await deps.embed(twins.map((t) => t.mergedText));
    twins.forEach((t, i) => (t.mergedEmbedding = merged[i]!));
  }

  const vis = visibilityColumns(input.visibility);
  const produced = JSON.stringify(input.producedBy);
  const t = input.scope.tenantId;
  const b = input.scope.bankId;

  await run(async (tx) => {
    // Serialise writers of this one write scope (several Lambdas may run consolidation for different banks;
    // within a bank the queue already serialises, this covers any other writer of the scope).
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [JSON.stringify([t, b, writeScopeKey(input.visibility, input.scopeTags)])]);

    // 1. Lock the write set in one order: facts, then the observations touched.
    const touched = [
      ...new Set([
        ...input.response.deletes.flatMap((d) => [d.observationId, ...(d.mergedInto ? [d.mergedInto] : [])]),
        ...updates.map((u) => u.observationId),
        ...twins.map((x) => x.id),
      ]),
    ];
    const lockedFacts = await tx.query<{ id: string; updated_at: Date | string }>(
      `SELECT id, updated_at FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id FOR UPDATE`,
      [t, b, batchIds],
    );
    await tx.query(`SELECT id FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id FOR UPDATE`, [t, b, touched]);

    // 2. A source fact changed (or vanished) since it was read: drop everything, stamps included.
    const now = new Map(lockedFacts.rows.map((r) => [r.id, new Date(r.updated_at).getTime()]));
    if (input.facts.some((f) => now.get(f.id) !== f.updatedAt.getTime())) return;
    result.applied = true;

    const liveSources = async (idList: readonly string[]) => {
      if (idList.length === 0) return new Map<string, Bounds>();
      const { rows } = await tx.query<Bounds & { id: string }>(
        `SELECT id, event_date, occurred_start, occurred_end, mentioned_at FROM memory.memory_units
          WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[]) AND fact_type <> 'observation' FOR SHARE`,
        [t, b, [...new Set(idList)]],
      );
      return new Map(rows.map((r) => [r.id, r]));
    };
    const readObs = async (id: string) =>
      (
        await tx.query<Bounds & { id: string; text: string; tags: string[]; source_memory_ids: string[] | null }>(
          `SELECT id, text, tags, source_memory_ids, event_date, occurred_start, occurred_end, mentioned_at
             FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = $3 AND fact_type = 'observation'`,
          [t, b, id],
        )
      ).rows[0] ?? null;
    const writeHistory = async (obs: Bounds & { id: string; text: string; tags: string[] }, newSources: readonly string[]) => {
      if (!input.history.enabled) return;
      await tx.query(
        `INSERT INTO memory.memory_observation_history (tenant_id, bank_id, observation_id, content, produced_by, visibility, audience, owner_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          t,
          b,
          obs.id,
          JSON.stringify({
            previous_text: obs.text,
            previous_tags: obs.tags,
            previous_occurred_start: obs.occurred_start,
            previous_occurred_end: obs.occurred_end,
            previous_mentioned_at: obs.mentioned_at,
            new_source_memory_ids: newSources,
          }),
          produced,
          vis.visibility,
          vis.audience,
          vis.owner_user_id,
        ],
      );
      if (input.history.maxEntries > 0) {
        await tx.query(
          `DELETE FROM memory.memory_observation_history WHERE tenant_id = $1 AND bank_id = $2 AND observation_id = $3
             AND id NOT IN (SELECT id FROM memory.memory_observation_history WHERE tenant_id = $1 AND bank_id = $2 AND observation_id = $3
                             ORDER BY changed_at DESC, id DESC LIMIT $4)`,
          [t, b, obs.id, input.history.maxEntries],
        );
      }
    };
    /** Write an observation's new state: union sources (live only), widen bounds, new text. */
    const rewrite = async (
      obs: Bounds & { id: string; text: string; tags: string[]; source_memory_ids: string[] | null },
      add: readonly string[],
      text: string,
      embedding: number[] | null,
    ) => {
      const all = [...new Set([...(obs.source_memory_ids ?? []), ...add])];
      const src = await liveSources(all);
      const ids = all.filter((id) => src.has(id));
      const bounds = widen([obs, ...src.values()]);
      await tx.query(
        `UPDATE memory.memory_units SET text = $4, embedding = coalesce($5::vector, embedding), source_memory_ids = $6::uuid[], proof_count = $7,
                tags = coalesce((SELECT array_agg(DISTINCT x ORDER BY x) FROM unnest(tags || $8::text[]) AS x), '{}'),
                event_date = $9, occurred_start = $10, occurred_end = $11, mentioned_at = $12, produced_by = $13, updated_at = now()
          WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`,
        [t, b, obs.id, text, embedding ? vectorLiteral(embedding) : null, ids, Math.max(ids.length, 1), [...input.scopeTags],
          bounds.event_date, bounds.occurred_start, bounds.occurred_end, bounds.mentioned_at, produced],
      );
    };
    const deleteObservation = async (id: string) => {
      await tx.query(`DELETE FROM memory.memory_observation_history WHERE tenant_id = $1 AND bank_id = $2 AND observation_id = $3`, [t, b, id]);
      await tx.query(`DELETE FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = $3 AND fact_type = 'observation'`, [t, b, id]);
    };
    /** Fold `source` into `twin` (§10): sources and bounds move, the twin takes the merged text. */
    const foldInto = async (twin: Twin, add: readonly string[]): Promise<boolean> => {
      const row = await readObs(twin.id);
      // Guarded on the twin being unchanged since the probe; otherwise the caller keeps both.
      if (!row || row.text !== twin.text) return false;
      await writeHistory(row, add);
      await rewrite(row, add, twin.mergedText, twin.mergedEmbedding);
      return true;
    };

    // 3. Deletes first (frees capacity); merge-deletes read their evidence before it goes.
    const createdHere = new Set<string>();
    const pendingFolds: { from: string[]; target: string | null }[] = [];
    for (const d of input.response.deletes) {
      const row = await readObs(d.observationId);
      if (!row) continue;
      if (d.mergedInto) pendingFolds.push({ from: row.source_memory_ids ?? [], target: d.mergedInto });
      await deleteObservation(d.observationId);
      result.deleted++;
      if (d.mergedInto) result.merged++;
    }

    // 4. Updates.
    for (const [i, u] of updates.entries()) {
      const row = await readObs(u.observationId);
      if (!row) continue; // gone: no write, and no history for a missing row
      await writeHistory(row, u.sourceFactIds);
      await rewrite(row, u.sourceFactIds, u.text, updateVec[i]!);
      result.updated++;
      const twin = updateTwins[i];
      if (twin) {
        // The rewritten observation now sits next to a twin: fold it in and drop it. A failed fold keeps both.
        const updatedRow = await readObs(u.observationId);
        if (updatedRow && (await foldInto(twin, updatedRow.source_memory_ids ?? []))) {
          await deleteObservation(u.observationId);
          result.deduplicated++;
        }
      }
    }

    // 5. Creates, or a fold into their twin.
    for (const [i, c] of creates.entries()) {
      const twin = createTwins[i];
      if (twin && (await foldInto(twin, c.sourceFactIds))) {
        result.deduplicated++;
        continue;
      }
      const src = await liveSources(c.sourceFactIds);
      const ids = c.sourceFactIds.filter((id) => src.has(id));
      if (ids.length === 0) continue;
      const bounds = widen([...src.values()]);
      const id = uuidv7();
      createdHere.add(id);
      await tx.query(
        `INSERT INTO memory.memory_units (tenant_id, bank_id, id, text, embedding, fact_type, tags, source_memory_ids, proof_count,
            event_date, occurred_start, occurred_end, mentioned_at, produced_by, visibility, audience, owner_user_id)
         VALUES ($1, $2, $3, $4, $5::vector, 'observation', $6, $7::uuid[], $8, coalesce($9, now()), $10, $11, coalesce($12, now()), $13, $14, $15, $16)`,
        [t, b, id, c.text, vectorLiteral(createVec[i]!), [...input.scopeTags].sort(), ids, ids.length,
          bounds.event_date, bounds.occurred_start, bounds.occurred_end, bounds.mentioned_at, produced, vis.visibility, vis.audience, vis.owner_user_id],
      );
      result.created++;
    }

    // 6. Evidence from merge-deletes moves to its target, keeping the target's text.
    //    No usable target: re-queue the evidence so a later pass attaches it.
    //    (A plain delete retires a belief: its evidence is NOT re-queued.)
    for (const fold of pendingFolds) {
      const target = fold.target && !createdHere.has(fold.target) ? await readObs(fold.target) : null;
      if (target) {
        await rewrite(target, fold.from, target.text, null);
      } else if (fold.from.length) {
        await tx.query(
          `UPDATE memory.memory_units SET consolidated_at = NULL, updated_at = now()
            WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[]) AND fact_type <> 'observation'`,
          [t, b, fold.from],
        );
      }
    }

    // 7. Stamp.
    if (input.stamp.length) {
      await tx.query(
        `UPDATE memory.memory_units SET consolidated_at = now(), consolidation_failed_at = NULL
          WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[])`,
        [t, b, [...input.stamp]],
      );
    }
  });
  return result;
}

const at = (d: Date | string | null) => (d === null ? null : new Date(d));

/** Earliest event date and start, latest end and mention (§1); missing values are ignored. */
export function widen(rows: readonly Bounds[]): Bounds {
  const pick = (key: keyof Bounds, fn: (a: number, b: number) => number) => {
    const xs = rows.map((r) => at(r[key])).filter((d): d is Date => d !== null);
    // Two-argument reducer on purpose: reduce(Math.min) would also pass the index and the array, and return NaN.
    return xs.length ? new Date(xs.map((d) => d.getTime()).reduce((a, b) => fn(a, b))) : null;
  };
  return {
    event_date: pick("event_date", Math.min),
    occurred_start: pick("occurred_start", Math.min),
    occurred_end: pick("occurred_end", Math.max),
    mentioned_at: pick("mentioned_at", Math.max),
  };
}

/** Mark facts that failed alone (§13): only an explicit retry clears it. */
export async function markFailed(pool: SqlPool, scope: MemoryScope, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await withScope(pool, scope, SYSTEM, (tx) =>
    tx.query(
      `UPDATE memory.memory_units SET consolidation_failed_at = now(), consolidated_at = NULL
        WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[]) AND fact_type <> 'observation'`,
      [scope.tenantId, scope.bankId, [...ids]],
    ),
  );
}
