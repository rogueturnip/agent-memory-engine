import type { SqlPool, Tx } from "./db";
import { withScope } from "./db";
import { invalidInput, notFound } from "./errors";
import { uuidv7 } from "./ids";
import type { Chain } from "./integrity";
import { supersede } from "./supersession";
import { retireObservationsCiting } from "./consolidation/cascade";
import { SYSTEM, canSee, visibilityFromRow, type Actor, type MemoryScope, type Visibility } from "./scope";

/**
 * Curation: a person sees what the memory holds and corrects it, without SQL, and only by saying
 * so (issue #7). A fact is never edited: a correction is stored as something said, and it
 * supersedes the old fact; a retraction retracts it. The old fact stays as history.
 *
 * Every change is a row in `memory_audit` (who, what, and the words they said), and every change
 * runs the consolidation cascade: observations built on the old fact are retired and rebuilt, so
 * a correction actually corrects.
 *
 * The caller must be able to SEE a row to touch it: an invisible fact reads
 * as not found, never as forbidden (that would confirm it exists).
 */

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

const STATEMENT_MAX = 2000;

function statementOf(statement: unknown): string {
  if (typeof statement !== "string" || !statement.trim() || statement.length > STATEMENT_MAX) throw invalidInput(`statement must be 1-${STATEMENT_MAX} characters: what was said`);
  return statement.trim();
}

/** A current fact the curator can see, or not found. Observations are derived: their facts are what to correct. */
async function correctable(pool: SqlPool, scope: MemoryScope, curator: Curator, id: string): Promise<CuratedFact> {
  const fact = await visibleFact(pool, scope, curator.actor, id);
  if (fact.type === "observation") throw invalidInput("an observation is built from facts: correct or retract the facts it comes from, and it is rebuilt");
  return fact;
}

/**
 * Correct a fact by saying what is true instead. `remember` stores the statement exactly as a
 * conversation turn would be stored (`retain`, at the old fact's visibility) and returns the
 * facts it produced; those supersede the old one. A statement that produces no fact supersedes
 * nothing: there would be nothing in its place.
 */
export async function correctFact(
  pool: SqlPool,
  chain: Chain,
  scope: MemoryScope,
  curator: Curator,
  id: string,
  statement: string,
  remember: (visibility: Visibility, statement: string) => Promise<{ factIds: string[]; documentId: string }>,
): Promise<{ superseded: string; factIds: string[]; retiredObservations: number }> {
  const words = statementOf(statement);
  const before = await correctable(pool, scope, curator, id);
  const said = await remember(before.visibility, words);
  if (said.factIds.length === 0) throw invalidInput("the statement says nothing to remember in the fact's place: say what is true instead");
  return withScope(pool, scope, SYSTEM, async (tx) => {
    const retired = (await retireObservationsCiting(tx, scope, [id])).observations.length;
    const changed = await supersede(tx, scope, chain, [id], { kind: "corrects", newIds: said.factIds, saidBy: actorId(curator), statement: words, documentId: said.documentId });
    // Superseded meanwhile by something else: the statement is still remembered, as a fact of its own.
    if (changed.length === 0) throw notFound("memory not found");
    await writeAuditRow(tx, scope, { action: "memory.correct", actorUserId: actorId(curator), visibility: before.visibility, request: { id, statement: words }, response: { before: before.text, factIds: said.factIds, retiredObservations: retired } });
    return { superseded: id, factIds: said.factIds, retiredObservations: retired };
  });
}

/** Retract a fact ("forget I said that"): it stops being current and stays as history. Forgetting it outright is `people.forget` or `documents.forget`. */
export async function retractFact(pool: SqlPool, chain: Chain, scope: MemoryScope, curator: Curator, id: string, statement: string): Promise<{ retracted: string; retiredObservations: number }> {
  const words = statementOf(statement);
  const before = await correctable(pool, scope, curator, id);
  return withScope(pool, scope, SYSTEM, async (tx) => {
    const retired = (await retireObservationsCiting(tx, scope, [id])).observations.length;
    const changed = await supersede(tx, scope, chain, [id], { kind: "retracts", saidBy: actorId(curator), statement: words });
    if (changed.length === 0) throw notFound("memory not found");
    await writeAuditRow(tx, scope, { action: "memory.retract", actorUserId: actorId(curator), visibility: before.visibility, request: { id, statement: words }, response: { text: before.text, retiredObservations: retired } });
    return { retracted: id, retiredObservations: retired };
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
