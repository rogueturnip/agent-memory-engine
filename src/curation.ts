import type { SqlPool, Tx } from "./db";
import { withScope } from "./db";
import { invalidInput, notFound } from "./errors";
import { uuidv7 } from "./ids";
import { retireObservationsCiting } from "./consolidation/cascade";
import { vectorLiteral } from "./recall/arms";
import { SYSTEM, canSee, visibilityFromRow, type Actor, type MemoryScope, type Visibility } from "./scope";

/**
 * Curation: a person fixes what the memory holds — edit a
 * fact, invalidate it into the archive, revert it back — without SQL.
 *
 * Every change is a row in `memory_audit` (who, what, before and after), and
 * every change to a fact runs the consolidation cascade: observations built on
 * the old version are retired and rebuilt, so a correction actually corrects.
 *
 * The caller must be able to SEE a row to touch it: an invisible fact reads
 * as not found, never as forbidden (that would confirm it exists).
 */

/** Columns `memory_units` and its archive share — the archive is the same row minus its vectors. */
export const ARCHIVE_COLUMNS = [
  "tenant_id", "bank_id", "id", "document_id", "chunk_id", "text", "context", "event_date", "occurred_start", "occurred_end", "mentioned_at",
  "fact_type", "tags", "metadata", "observation_scopes", "consolidated_at", "consolidation_failed_at", "proof_count", "source_memory_ids",
  "text_signals", "attachment_ids", "edited_at", "produced_by", "expires_at", "visibility", "audience", "owner_user_id", "created_at", "updated_at",
  "tally",
] as const;
const COPY = ARCHIVE_COLUMNS.join(", ");

export interface CuratedFact {
  id: string;
  text: string;
  type: "world" | "experience" | "observation";
  visibility: Visibility;
  occurredStart: Date | null;
  occurredEnd: Date | null;
  mentionedAt: Date | null;
  documentId: string | null;
  tags: string[];
  editedAt: Date | null;
  createdAt: Date;
  sourceFactIds: string[];
}

export interface ArchivedFact extends CuratedFact {
  invalidatedAt: Date;
  reason: string | null;
}

interface FactRow {
  id: string;
  text: string;
  fact_type: "world" | "experience" | "observation";
  visibility: string;
  audience: string | null;
  owner_user_id: string | null;
  occurred_start: Date | string | null;
  occurred_end: Date | string | null;
  mentioned_at: Date | string | null;
  document_id: string | null;
  tags: string[];
  edited_at: Date | string | null;
  created_at: Date | string;
  source_memory_ids: string[] | null;
  invalidated_at?: Date | string;
  invalidation_reason?: string | null;
}

const at = (v: Date | string | null | undefined) => (v === null || v === undefined ? null : new Date(v));
const FACT_COLS = "id, text, fact_type, visibility, audience, owner_user_id, occurred_start, occurred_end, mentioned_at, document_id, tags, edited_at, created_at, source_memory_ids";

const toFact = (r: FactRow): CuratedFact => ({
  id: r.id,
  text: r.text,
  type: r.fact_type,
  visibility: visibilityFromRow(r),
  occurredStart: at(r.occurred_start),
  occurredEnd: at(r.occurred_end),
  mentionedAt: at(r.mentioned_at),
  documentId: r.document_id,
  tags: r.tags,
  editedAt: at(r.edited_at),
  createdAt: new Date(r.created_at),
  sourceFactIds: r.source_memory_ids ?? [],
});

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

export interface AuditEntry {
  action: string;
  actorUserId: string | null;
  /** The visibility of what was touched: the log shows its text only to readers who could see it. */
  visibility: Visibility;
  request?: unknown;
  response?: unknown;
}

export async function writeAuditRow(tx: Tx, scope: MemoryScope, e: AuditEntry): Promise<void> {
  await tx.query(
    `INSERT INTO memory.memory_audit (tenant_id, id, action, transport, bank_id, actor_user_id, started_at, ended_at, request, response, metadata)
     VALUES ($1, $2, $3, 'library', $4, $5, now(), now(), $6, $7, $8)`,
    [scope.tenantId, uuidv7(), e.action, scope.bankId, e.actorUserId, JSON.stringify(e.request ?? null), JSON.stringify(e.response ?? null), JSON.stringify({ visibility: e.visibility })],
  );
}

/**
 * Who made a change, for the audit. A platform admin acts as the system (they
 * must reach a person's private memory to fix it) and is named through `by`.
 */
export interface Curator {
  actor: Actor;
  by?: string | null;
}
const actorId = (c: Curator) => c.by ?? (c.actor === SYSTEM ? null : c.actor.userId);

/** The row as the actor sees it — or not found. */
async function visibleFact(pool: SqlPool, scope: MemoryScope, actor: Actor, id: string): Promise<CuratedFact> {
  if (!isUuid(id)) throw notFound("memory not found");
  const row = await withScope(pool, scope, actor, async (tx) =>
    (await tx.query<FactRow>(`SELECT ${FACT_COLS} FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [scope.tenantId, scope.bankId, id])).rows[0],
  );
  if (!row) throw notFound("memory not found");
  return toFact(row);
}

export interface ListOptions {
  /** Case-insensitive substring of the text. */
  query?: string;
  types?: readonly ("world" | "experience" | "observation")[];
  /** Opaque cursor from the previous page. */
  cursor?: string | null;
  limit?: number;
}

/** Server-side paginated, newest first (CLAUDE.md: no unbounded lists). */
export async function listFacts(pool: SqlPool, scope: MemoryScope, actor: Actor, opts: ListOptions = {}): Promise<{ items: CuratedFact[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(Math.round(opts.limit ?? 50), 1), 200);
  const [cAt, cId] = opts.cursor ? decodeCursor(opts.cursor) : [null, null];
  return withScope(pool, scope, actor, async (tx) => {
    const { rows } = await tx.query<FactRow>(
      `SELECT ${FACT_COLS} FROM memory.memory_units
        WHERE tenant_id = $1 AND bank_id = $2 AND fact_type = ANY ($3::text[])
          AND ($4::text IS NULL OR text ILIKE '%' || $4 || '%')
          AND ($5::timestamptz IS NULL OR (created_at, id) < ($5, $6::uuid))
        ORDER BY created_at DESC, id DESC LIMIT $7`,
      [scope.tenantId, scope.bankId, opts.types?.length ? [...opts.types] : ["world", "experience", "observation"], opts.query?.trim() || null, cAt, cId, limit + 1],
    );
    const items = rows.slice(0, limit).map(toFact);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : null };
  });
}

const encodeCursor = (d: Date, id: string) => Buffer.from(`${d.toISOString()}|${id}`).toString("base64url");
function decodeCursor(c: string): [string, string] {
  const [d, id] = Buffer.from(c, "base64url").toString().split("|");
  if (!d || !id || Number.isNaN(new Date(d).getTime()) || !isUuid(id)) throw invalidInput("invalid cursor");
  return [d, id];
}

export interface EditInput {
  text?: string;
  occurredStart?: Date | null;
  occurredEnd?: Date | null;
}

/**
 * Correct a fact (or an observation's wording). A fact edit retires the
 * observations built on the old version and re-queues the fact, so the
 * correction flows into everything derived from it.
 */
export async function editFact(
  pool: SqlPool,
  scope: MemoryScope,
  curator: Curator,
  embed: (texts: string[]) => Promise<number[][]>,
  id: string,
  input: EditInput,
): Promise<{ fact: CuratedFact; retiredObservations: number }> {
  const actor = curator.actor;
  const before = await visibleFact(pool, scope, actor, id);
  if (input.text !== undefined && (typeof input.text !== "string" || !input.text.trim() || input.text.length > 20_000)) throw invalidInput("text must be 1-20000 characters");
  const text = input.text?.trim() ?? before.text;
  const [vec] = await embed([text]);
  return withScope(pool, scope, SYSTEM, async (tx) => {
    let retired = 0;
    if (before.type === "observation") {
      await tx.query(
        `INSERT INTO memory.memory_observation_history (tenant_id, bank_id, observation_id, content, visibility, audience, owner_user_id)
         SELECT tenant_id, bank_id, id, jsonb_build_object('previous_text', text, 'edited_by', $4::text), visibility, audience, owner_user_id
           FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`,
        [scope.tenantId, scope.bankId, id, actorId(curator)],
      );
    } else {
      retired = (await retireObservationsCiting(tx, scope, [id])).observations.length;
    }
    const { rows } = await tx.query<FactRow>(
      `UPDATE memory.memory_units SET text = $4, embedding = $5::vector, edited_at = now(), updated_at = now(),
              occurred_start = CASE WHEN $6 THEN $7::timestamptz ELSE occurred_start END,
              occurred_end = CASE WHEN $8 THEN $9::timestamptz ELSE occurred_end END,
              consolidated_at = CASE WHEN fact_type = 'observation' THEN consolidated_at ELSE NULL END, consolidation_failed_at = NULL
        WHERE tenant_id = $1 AND bank_id = $2 AND id = $3 RETURNING ${FACT_COLS}`,
      [scope.tenantId, scope.bankId, id, text, vectorLiteral(vec!), input.occurredStart !== undefined, input.occurredStart ?? null, input.occurredEnd !== undefined, input.occurredEnd ?? null],
    );
    if (!rows[0]) throw notFound("memory not found");
    const fact = toFact(rows[0]);
    await writeAuditRow(tx, scope, { action: "memory.edit", actorUserId: actorId(curator), visibility: before.visibility, request: { id, ...input }, response: { before: before.text, after: fact.text, retiredObservations: retired } });
    return { fact, retiredObservations: retired };
  });
}

/**
 * Take a fact out of memory into the archive (an observation is retired
 * outright — it is derived, and the next consolidation rebuilds what still
 * holds). Its entity links and causal edges are snapshotted so revert can
 * restore them.
 */
export async function invalidateFact(pool: SqlPool, scope: MemoryScope, curator: Curator, id: string, reason?: string | null): Promise<{ archived: boolean; retiredObservations: number }> {
  const before = await visibleFact(pool, scope, curator.actor, id);
  if (reason !== undefined && reason !== null && (typeof reason !== "string" || reason.length > 2000)) throw invalidInput("reason must be at most 2000 characters");
  return withScope(pool, scope, SYSTEM, async (tx) => {
    if (before.type === "observation") {
      await tx.query(`DELETE FROM memory.memory_observation_history WHERE tenant_id = $1 AND bank_id = $2 AND observation_id = $3`, [scope.tenantId, scope.bankId, id]);
      await tx.query(`DELETE FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [scope.tenantId, scope.bankId, id]);
      await writeAuditRow(tx, scope, { action: "memory.retire_observation", actorUserId: actorId(curator), visibility: before.visibility, request: { id, reason: reason ?? null }, response: { text: before.text } });
      return { archived: false, retiredObservations: 1 };
    }
    const retired = (await retireObservationsCiting(tx, scope, [id])).observations.length;
    await tx.query(
      `INSERT INTO memory.memory_units_invalidated (${COPY}, invalidation_reason, invalidated_at, entity_ids, causal_links)
       SELECT ${COPY}, $4, now(),
              (SELECT array_agg(entity_id) FROM memory.memory_unit_entities ue WHERE ue.tenant_id = u.tenant_id AND ue.bank_id = u.bank_id AND ue.unit_id = u.id),
              coalesce((SELECT jsonb_agg(jsonb_build_object('from_unit_id', l.from_unit_id, 'to_unit_id', l.to_unit_id, 'link_type', l.link_type, 'weight', l.weight))
                          FROM memory.memory_links l
                         WHERE l.tenant_id = u.tenant_id AND l.bank_id = u.bank_id AND l.link_type IN ('causes', 'caused_by', 'enables', 'prevents')
                           AND (l.from_unit_id = u.id OR l.to_unit_id = u.id)), '[]'::jsonb)
         FROM memory.memory_units u WHERE u.tenant_id = $1 AND u.bank_id = $2 AND u.id = $3`,
      [scope.tenantId, scope.bankId, id, reason ?? null],
    );
    await tx.query(`DELETE FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [scope.tenantId, scope.bankId, id]);
    await writeAuditRow(tx, scope, { action: "memory.invalidate", actorUserId: actorId(curator), visibility: before.visibility, request: { id, reason: reason ?? null }, response: { text: before.text, retiredObservations: retired } });
    return { archived: true, retiredObservations: retired };
  });
}

/** Bring an archived fact back: vectors recomputed, entity links and causal edges restored where both ends still exist. */
export async function revertFact(pool: SqlPool, scope: MemoryScope, curator: Curator, embed: (texts: string[]) => Promise<number[][]>, id: string): Promise<CuratedFact> {
  if (!isUuid(id)) throw notFound("archived memory not found");
  const archived = await withScope(pool, scope, curator.actor, async (tx) =>
    (await tx.query<FactRow & { entity_ids: string[] | null; causal_links: { from_unit_id: string; to_unit_id: string; link_type: string; weight: number }[] }>(
      `SELECT ${FACT_COLS}, entity_ids, causal_links FROM memory.memory_units_invalidated WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`,
      [scope.tenantId, scope.bankId, id],
    )).rows[0],
  );
  if (!archived) throw notFound("archived memory not found");
  const [vec] = await embed([archived.text]);
  return withScope(pool, scope, SYSTEM, async (tx) => {
    // Re-enters unconsolidated, so consolidation rebuilds what it supports.
    await tx.query(
      `INSERT INTO memory.memory_units (${COPY}, embedding)
       SELECT ${ARCHIVE_COLUMNS.map((c) => (c === "consolidated_at" ? "NULL" : c === "updated_at" ? "now()" : c)).join(", ")}, $4::vector
         FROM memory.memory_units_invalidated WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`,
      [scope.tenantId, scope.bankId, id, vectorLiteral(vec!)],
    );
    if (archived.entity_ids?.length) {
      await tx.query(
        `INSERT INTO memory.memory_unit_entities (tenant_id, bank_id, unit_id, entity_id)
         SELECT $1, $2, $3, e.id FROM memory.memory_entities e WHERE e.tenant_id = $1 AND e.bank_id = $2 AND e.id = ANY ($4::uuid[]) ON CONFLICT DO NOTHING`,
        [scope.tenantId, scope.bankId, id, archived.entity_ids],
      );
    }
    for (const l of archived.causal_links ?? []) {
      await tx.query(
        `INSERT INTO memory.memory_links (tenant_id, bank_id, from_unit_id, to_unit_id, link_type, weight)
         SELECT $1, $2, $3, $4, $5, $6
          WHERE EXISTS (SELECT 1 FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = $3)
            AND EXISTS (SELECT 1 FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = $4)
         ON CONFLICT DO NOTHING`,
        [scope.tenantId, scope.bankId, l.from_unit_id, l.to_unit_id, l.link_type, l.weight],
      );
    }
    await tx.query(`DELETE FROM memory.memory_units_invalidated WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [scope.tenantId, scope.bankId, id]);
    await writeAuditRow(tx, scope, { action: "memory.revert", actorUserId: actorId(curator), visibility: visibilityFromRow(archived), request: { id }, response: { text: archived.text } });
    const { rows } = await tx.query<FactRow>(`SELECT ${FACT_COLS} FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [scope.tenantId, scope.bankId, id]);
    return toFact(rows[0]!);
  });
}

/** The archive, as the actor may see it, newest first. */
export async function listArchived(pool: SqlPool, scope: MemoryScope, actor: Actor, opts: { limit?: number } = {}): Promise<ArchivedFact[]> {
  const limit = Math.min(Math.max(Math.round(opts.limit ?? 50), 1), 200);
  return withScope(pool, scope, actor, async (tx) => {
    const { rows } = await tx.query<FactRow>(
      `SELECT ${FACT_COLS}, invalidated_at, invalidation_reason FROM memory.memory_units_invalidated WHERE tenant_id = $1 AND bank_id = $2 ORDER BY invalidated_at DESC, id DESC LIMIT $3`,
      [scope.tenantId, scope.bankId, limit],
    );
    return rows.map((r) => ({ ...toFact(r), invalidatedAt: new Date(r.invalidated_at!), reason: r.invalidation_reason ?? null }));
  });
}

/**
 * Who changed what, newest first. Entries about something the reader could not
 * see keep their action, author and time, but not the text — the log must not
 * become a way to read a person's private memory.
 */
export async function auditLog(
  pool: SqlPool,
  scope: MemoryScope,
  reader: Actor,
  opts: { limit?: number } = {},
): Promise<{ action: string; actorUserId: string | null; at: Date; request: unknown; response: unknown; redacted: boolean }[]> {
  const limit = Math.min(Math.max(Math.round(opts.limit ?? 50), 1), 500);
  return withScope(pool, scope, SYSTEM, async (tx) => {
    const { rows } = await tx.query<{ action: string; actor_user_id: string | null; started_at: Date | string; request: unknown; response: unknown; metadata: { visibility?: Visibility } }>(
      `SELECT action, actor_user_id, started_at, request, response, metadata FROM memory.memory_audit WHERE tenant_id = $1 AND bank_id = $2 ORDER BY started_at DESC, id DESC LIMIT $3`,
      [scope.tenantId, scope.bankId, limit],
    );
    return rows.map((r) => {
      // No recorded visibility reads as private to nobody: redacted for everyone but the system.
      const visible = r.metadata?.visibility ? canSee(reader, r.metadata.visibility) : reader === SYSTEM;
      return { action: r.action, actorUserId: r.actor_user_id, at: new Date(r.started_at), request: visible ? r.request : null, response: visible ? r.response : null, redacted: !visible };
    });
  });
}
