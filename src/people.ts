import type { Tally } from "./tally/types";
import { chainForgotten, type Chain } from "./integrity";
import { withDiscovery, withScope, type SqlPool } from "./db";
import { invalidInput } from "./errors";
import { SYSTEM, type MemoryScope } from "./scope";

/**
 * A person's rights over their own memory.
 *
 * What a person OWNS is what was filed private to them: their private facts,
 * the observations built only from those, and anything else at `private`
 * visibility with their id. That is what export returns and what forget
 * erases — across every tenant they appear in.
 *
 * What they contributed at tenant or audience level belongs to that tenant, the
 * same as the messages and records they created there, and stays (a recorded
 * decision, D8). Queued retains still carrying their words are erased too, so
 * a job that runs after the deletion cannot bring them back.
 */

const USER = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/;

export interface PersonMemoryExport {
  tenantId: string;
  bankId: string;
  facts: {
    id: string;
    text: string;
    type: string;
    occurredStart: string | null;
    occurredEnd: string | null;
    mentionedAt: string | null;
    createdAt: string;
    /** The countable thing the fact records, as stored (`src/tally`); null when none. */
    tally: Tally | null;
    /** `active`, or `superseded` / `retracted` when something said later replaced or withdrew it. */
    status: "active" | "superseded" | "retracted";
  }[];
}

export interface ForgetResult {
  scopes: number;
  facts: number;
  documents: number;
  queuedRetainsErased: number;
}

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

/** Every (tenant, bank) holding something private to this person. Ids only. */
async function scopesOf(pool: SqlPool, userId: string): Promise<MemoryScope[]> {
  if (!USER.test(userId)) throw invalidInput("userId is not a valid id");
  return withDiscovery(pool, async (tx) => {
    const { rows } = await tx.query<{ tenant_id: string; bank_id: string }>(`SELECT * FROM memory.person_scopes($1)`, [userId]);
    return rows.map((r) => ({ tenantId: r.tenant_id, bankId: r.bank_id }));
  });
}

export async function exportPerson(pool: SqlPool, userId: string): Promise<PersonMemoryExport[]> {
  const out: PersonMemoryExport[] = [];
  for (const scope of await scopesOf(pool, userId)) {
    // Read AS the person: RLS shows them exactly what they may see, and the
    // owner predicate narrows it to what is theirs.
    const facts = await withScope(pool, scope, { userId, audiences: [] }, async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        text: string;
        fact_type: string;
        occurred_start: Date | string | null;
        occurred_end: Date | string | null;
        mentioned_at: Date | string | null;
        created_at: Date | string;
        tally: Tally | null;
        status: "active" | "superseded" | "retracted";
      }>(
        `SELECT id, text, fact_type, occurred_start, occurred_end, mentioned_at, created_at, tally, status FROM memory.memory_units
          WHERE tenant_id = $1 AND bank_id = $2 AND visibility = 'private' AND owner_user_id = $3
          ORDER BY created_at`,
        [scope.tenantId, scope.bankId, userId],
      );
      return rows.map((r) => ({
        id: r.id,
        text: r.text,
        type: r.fact_type,
        occurredStart: iso(r.occurred_start),
        occurredEnd: iso(r.occurred_end),
        mentionedAt: iso(r.mentioned_at),
        createdAt: iso(r.created_at)!,
        tally: r.tally ?? null,
        status: r.status,
      }));
    }, { history: true });
    out.push({ ...scope, facts });
  }
  return out;
}

export async function forgetPerson(pool: SqlPool, chain: Chain, userId: string): Promise<ForgetResult> {
  const result: ForgetResult = { scopes: 0, facts: 0, documents: 0, queuedRetainsErased: 0 };
  for (const scope of await scopesOf(pool, userId)) {
    result.scopes++;
    await withScope(pool, scope, SYSTEM, async (tx) => {
      const base = [scope.tenantId, scope.bankId, userId];
      // Facts first, so the count is what was erased (deleting a document
      // first would cascade them away uncounted); then their documents, whose
      // chunks cascade.
      const facts = await tx.query(
        `DELETE FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND visibility = 'private' AND owner_user_id = $3 RETURNING id::text AS id, fact_type`,
        base,
      );
      result.facts += facts.rows.length;
      // Each fact forgotten leaves a tombstone in the chain: its hash, none of its words.
      await chainForgotten(tx, scope, chain, (facts.rows as { id: string; fact_type: string }[]).filter((r) => r.fact_type !== "observation").map((r) => r.id));
      const docs = await tx.query(
        `DELETE FROM memory.memory_documents WHERE tenant_id = $1 AND bank_id = $2 AND visibility = 'private' AND owner_user_id = $3 RETURNING id`,
        base,
      );
      result.documents += docs.rows.length;
      for (const table of ["memory_supersessions", "memory_observation_history", "memory_mental_models", "memory_knowledge_nodes", "memory_directives"]) {
        await tx.query(
          `DELETE FROM memory.${table} WHERE tenant_id = $1 AND bank_id = $2 AND visibility = 'private' AND owner_user_id = $3`,
          base,
        );
      }
    }, { forget: "person" });
  }
  // Queued retains still carrying their words, in ANY tenant (a queued item
  // may not have produced a private row yet). Erased, then cancelled.
  result.queuedRetainsErased = await withDiscovery(pool, async (tx) => {
    const { rows } = await tx.query<{ n: number }>(`SELECT memory.erase_queued_retains($1) AS n`, [userId]);
    return Number(rows[0]?.n ?? 0);
  });
  return result;
}
