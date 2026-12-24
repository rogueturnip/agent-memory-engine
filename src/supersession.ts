import type { Tx } from "./db";
import type { MemoryScope } from "./scope";
import { chainStatus, type Chain } from "./integrity";

/**
 * How a fact stops being current (issue #7). Facts are append-only (migration 11): nothing ever
 * rewrites one. Something said replaces or withdraws it, and that is recorded here.
 *
 * - `corrects`: a correction said in conversation ("actually it's Denver, not Boulder"). The new
 *   fact supersedes the old one.
 * - `retracts`: a retraction ("forget I said that"). The old fact is retracted, with no new fact.
 * - `revised`: the document it came from was sent again, changed. The old version's facts are
 *   superseded by the new version's.
 *
 * The old fact stays, as history, hidden from every read that does not ask for history. Each
 * link carries the old fact's visibility: the words of a correction are as private as what they
 * correct.
 */
export type SupersessionKind = "corrects" | "retracts" | "revised";

export interface Supersession {
  kind: SupersessionKind;
  /** The facts that replace the old one (a correction's). None for a retraction or a revision. */
  newIds?: readonly string[];
  /** Who said so: the person, or the curator acting for them. */
  saidBy?: string | null;
  /** The words they said. */
  statement?: string | null;
  /** The conversation turn or document the change came from. */
  documentId?: string | null;
  /** When it was said (the turn's own date, for a conversation retained later). Default: now. */
  saidAt?: Date | null;
}

/** Mark the current facts among `oldIds` superseded (or retracted), and record why. Returns the ids changed. */
export async function supersede(tx: Tx, scope: MemoryScope, chain: Chain, oldIds: readonly string[], s: Supersession): Promise<string[]> {
  if (oldIds.length === 0) return [];
  // The changed rows are history the moment they change, and history is hidden.
  const changed = await withHistory(tx, () => mark(tx, scope, oldIds, s));
  // Written down in the same transaction: a status no entry records shows in verify.
  await chainStatus(tx, scope, chain, changed, s.kind === "retracts" ? "retracted" : "superseded");
  return changed;
}

/** Run `fn` with history readable, then put the transaction back as it was. Visibility still applies. */
export async function withHistory<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
  const was = (await tx.query<{ v: string }>(`SELECT coalesce(current_setting('memory.history', true), '') AS v`)).rows[0]?.v ?? "";
  await tx.query(`SELECT set_config('memory.history', 'on', true)`);
  try {
    return await fn();
  } finally {
    await tx.query(`SELECT set_config('memory.history', $1, true)`, [was]);
  }
}

/** What a correction replaced: the earlier fact and the words that corrected it. */
export interface EarlierVersion {
  text: string;
  statement: string | null;
}

/**
 * For each of `ids` that a correction made current, what it replaced, oldest first. Read as the
 * transaction's viewer: an earlier fact they may not see is not shown, nor is the correction's
 * wording. Only corrections count: a revised document's old version is not a claim anyone took
 * back, and a retraction has nothing current in its place.
 */
export async function earlierVersions(tx: Tx, scope: MemoryScope, ids: readonly string[]): Promise<Map<string, EarlierVersion[]>> {
  const out = new Map<string, EarlierVersion[]>();
  if (ids.length === 0) return out;
  const { rows } = await withHistory(tx, () =>
    tx.query<{ new_id: string; text: string; statement: string | null }>(
      `SELECT s.new_id::text AS new_id, u.text, s.statement
         FROM memory.memory_supersessions s
         JOIN memory.memory_units u ON u.tenant_id = s.tenant_id AND u.bank_id = s.bank_id AND u.id = s.old_id
        WHERE s.tenant_id = $1 AND s.bank_id = $2 AND s.kind = 'corrects' AND s.new_id = ANY ($3::uuid[])
        ORDER BY s.created_at, u.created_at`,
      [scope.tenantId, scope.bankId, [...ids]],
    ),
  );
  for (const r of rows) out.set(r.new_id, [...(out.get(r.new_id) ?? []), { text: r.text, statement: r.statement }]);
  return out;
}

async function mark(tx: Tx, scope: MemoryScope, oldIds: readonly string[], s: Supersession): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `UPDATE memory.memory_units SET status = $4, updated_at = now()
      WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[]) AND fact_type <> 'observation' AND status = 'active'
      RETURNING id`,
    [scope.tenantId, scope.bankId, [...oldIds], s.kind === "retracts" ? "retracted" : "superseded"],
  );
  const changed = rows.map((r) => r.id);
  if (changed.length === 0) return [];
  await tx.query(
    `INSERT INTO memory.memory_supersessions (tenant_id, bank_id, id, old_id, new_id, kind, said_by, statement, document_id, said_at, visibility, audience, owner_user_id)
     SELECT u.tenant_id, u.bank_id, gen_random_uuid(), u.id, n.id, $5, $6, $7, $8, coalesce($9::timestamptz, now()), u.visibility, u.audience, u.owner_user_id
       FROM memory.memory_units u
      CROSS JOIN unnest(CASE WHEN cardinality($4::uuid[]) = 0 THEN ARRAY[NULL::uuid] ELSE $4::uuid[] END) AS n(id)
      WHERE u.tenant_id = $1 AND u.bank_id = $2 AND u.id = ANY ($3::uuid[])`,
    [scope.tenantId, scope.bankId, changed, [...(s.newIds ?? [])], s.kind, s.saidBy ?? null, s.statement ?? null, s.documentId ?? null, s.saidAt?.toISOString() ?? null],
  );
  return changed;
}
