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
 * - `updates`: a value that changed over time ("I moved to Denver", "my new personal best is
 *   25:50"). Unlike a correction, the old fact was true: until the new one took effect. That
 *   end is never written onto it; it is read from the new fact (`earlierVersions`).
 *
 * The old fact stays, as history, hidden from every read that does not ask for history. Each
 * link carries the old fact's visibility: the words of a correction are as private as what they
 * correct.
 */
export type SupersessionKind = "corrects" | "retracts" | "revised" | "updates";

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

/** How far back `earlierVersions` follows a fact's history. */
const MAX_BACK = 10;

/** What a correction or an update replaced: the earlier fact and the words that replaced it. */
export interface EarlierVersion {
  text: string;
  statement: string | null;
  /** `corrects`: it was never true. `updates`: it was true until `until`. */
  kind: "corrects" | "updates";
  /** For an update, when the fact after it took effect (its event date, else when it was said). ISO. */
  until: string | null;
}

/**
 * For each of `ids` that a correction or an update made current, everything it replaced, oldest
 * first: Boston, then Denver, before Austin. Each step back follows the link to the fact before
 * it. Read as the transaction's viewer: an earlier fact they may not see is not shown, nor is
 * the wording that replaced it, and the walk stops there. A revised document's old version is
 * not a claim anyone took back, and a retraction has nothing current in its place.
 */
export async function earlierVersions(tx: Tx, scope: MemoryScope, ids: readonly string[]): Promise<Map<string, EarlierVersion[]>> {
  const out = new Map<string, EarlierVersion[]>();
  if (ids.length === 0) return out;
  const { rows } = await withHistory(tx, () =>
    tx.query<{ head: string; text: string; statement: string | null; kind: "corrects" | "updates"; until: Date | string | null }>(
      `WITH RECURSIVE back AS (
         SELECT s.new_id AS head, s.old_id, s.new_id AS by_id, s.kind, s.statement, s.created_at, 1 AS depth
           FROM memory.memory_supersessions s
          WHERE s.tenant_id = $1 AND s.bank_id = $2 AND s.kind IN ('corrects', 'updates') AND s.new_id = ANY ($3::uuid[])
         UNION ALL
         SELECT b.head, s.old_id, s.new_id, s.kind, s.statement, s.created_at, b.depth + 1
           FROM back b
           JOIN memory.memory_supersessions s ON s.tenant_id = $1 AND s.bank_id = $2 AND s.kind IN ('corrects', 'updates') AND s.new_id = b.old_id
          WHERE b.depth < ${MAX_BACK}
       )
       SELECT b.head::text AS head, u.text, b.statement, b.kind,
              CASE WHEN b.kind = 'updates' THEN coalesce(n.occurred_start, n.mentioned_at, n.created_at) END AS until
         FROM back b
         JOIN memory.memory_units u ON u.tenant_id = $1 AND u.bank_id = $2 AND u.id = b.old_id
         JOIN memory.memory_units n ON n.tenant_id = $1 AND n.bank_id = $2 AND n.id = b.by_id
        ORDER BY b.head, b.depth DESC, b.created_at, u.created_at`,
      [scope.tenantId, scope.bankId, [...ids]],
    ),
  );
  for (const r of rows) {
    const until = r.until === null ? null : new Date(r.until).toISOString();
    out.set(r.head, [...(out.get(r.head) ?? []), { text: r.text, statement: r.statement, kind: r.kind, until }]);
  }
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
