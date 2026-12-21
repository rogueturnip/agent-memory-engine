import { randomBytes } from "node:crypto";
import type { SqlPool, Tx } from "../db";
import { withScope } from "../db";
import { conflict, forbidden, invalidInput, notFound } from "../errors";
import { vectorLiteral } from "../recall/arms";
import { SYSTEM, TENANT_VISIBLE, assertVisibility, canSee, visibilityColumns, visibilityFromRow, type Actor, type MemoryScope, type Visibility } from "../scope";
import { render, split, validateDocument, type MentalModelDocument } from "./document";
import { mergeTrigger, type Trigger, type TriggerPatch } from "./trigger";

/**
 * Mental models: stored documents that answer one standing question about a
 * memory (spec/mental-models.md §1). Every one has a visibility and
 * is refreshed AS a viewer of exactly that level, so a page can never say
 * something its readers could not have recalled themselves.
 *
 * Every write of content stores the pair (structure, render(structure)) — the
 * markdown is a view of the structure from the first byte.
 */

export interface MentalModel {
  id: string;
  name: string;
  sourceQuery: string;
  content: string;
  document: MentalModelDocument;
  tags: string[];
  maxTokens: number;
  trigger: Trigger;
  reflectResponse: Record<string, unknown> | null;
  lastRefreshedSourceQuery: string | null;
  lastRefreshedAt: Date | null;
  lastMemorySeenAt: Date | null;
  lastRefreshFailedAt: Date | null;
  lastFullRefreshedAt: Date | null;
  visibility: Visibility;
  createdAt: Date;
}

export interface MentalModelInput {
  id?: string;
  name: string;
  sourceQuery: string;
  content?: string;
  tags?: readonly string[];
  maxTokens?: number;
  trigger?: TriggerPatch;
  visibility?: Visibility;
}

export interface MentalModelPatch {
  name?: string;
  sourceQuery?: string;
  content?: string;
  tags?: readonly string[];
  maxTokens?: number;
  trigger?: TriggerPatch;
}

const MAX_TOKENS_RANGE = { min: 256, max: 8192 } as const;
const DEFAULT_MAX_TOKENS = 2048;
const HISTORY_MAX_ENTRIES = 50;
const ID = /^[a-z0-9][a-z0-9-]{0,127}$/;

export interface Row {
  id: string;
  name: string;
  source_query: string | null;
  content: string | null;
  structured_content: unknown;
  tags: string[];
  max_tokens: number;
  trigger: unknown;
  reflect_response: Record<string, unknown> | null;
  last_refreshed_source_query: string | null;
  last_refreshed_at: Date | string | null;
  last_memory_seen_at: Date | string | null;
  last_refresh_failed_at: Date | string | null;
  last_full_refreshed_at: Date | string | null;
  visibility: string;
  audience: string | null;
  owner_user_id: string | null;
  created_at: Date | string;
}

export const COLS = `id, name, source_query, content, structured_content, tags, max_tokens, trigger, reflect_response, last_refreshed_source_query,
  last_refreshed_at, last_memory_seen_at, last_refresh_failed_at, last_full_refreshed_at, visibility, audience, owner_user_id, created_at`;

const at = (v: Date | string | null) => (v === null ? null : new Date(v));

export function toModel(r: Row): MentalModel {
  const document = validateDocument(r.structured_content) ?? split(r.content ?? "");
  return {
    id: r.id,
    name: r.name,
    sourceQuery: r.source_query ?? "",
    content: render(document),
    document,
    tags: r.tags,
    maxTokens: r.max_tokens,
    trigger: mergeTrigger(r.trigger, {}),
    reflectResponse: r.reflect_response,
    lastRefreshedSourceQuery: r.last_refreshed_source_query,
    lastRefreshedAt: at(r.last_refreshed_at),
    lastMemorySeenAt: at(r.last_memory_seen_at),
    lastRefreshFailedAt: at(r.last_refresh_failed_at),
    lastFullRefreshedAt: at(r.last_full_refreshed_at),
    visibility: visibilityFromRow(r),
    createdAt: new Date(r.created_at),
  };
}

/** Paused: the last refresh failed after the last success. Automatic triggers skip it (§4.5). */
export const isPaused = (m: Pick<MentalModel, "lastRefreshFailedAt" | "lastRefreshedAt">) =>
  m.lastRefreshFailedAt !== null && (m.lastRefreshedAt === null || m.lastRefreshFailedAt > m.lastRefreshedAt);

function validateInput(input: Partial<MentalModelInput>, partial: boolean): void {
  if (!partial || input.name !== undefined) if (typeof input.name !== "string" || !input.name.trim() || input.name.length > 200) throw invalidInput("name must be 1-200 characters");
  if (!partial || input.sourceQuery !== undefined) {
    if (typeof input.sourceQuery !== "string" || !input.sourceQuery.trim() || input.sourceQuery.length > 4000) throw invalidInput("source_query must be 1-4000 characters");
  }
  if (input.maxTokens !== undefined && (!Number.isInteger(input.maxTokens) || input.maxTokens < MAX_TOKENS_RANGE.min || input.maxTokens > MAX_TOKENS_RANGE.max)) {
    throw invalidInput(`max_tokens must be ${MAX_TOKENS_RANGE.min}-${MAX_TOKENS_RANGE.max}`);
  }
  if (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.some((t) => typeof t !== "string" || !t))) throw invalidInput("tags must be non-empty strings");
  if (input.content !== undefined && typeof input.content !== "string") throw invalidInput("content must be a string");
}

/** Canonical content: split authored markdown, store the structure and its render. */
function canonical(markdown: string): { document: MentalModelDocument; content: string } {
  const document = split(markdown);
  return { document, content: render(document) };
}

export async function embedModel(embed: (texts: string[]) => Promise<number[][]>, name: string, content: string): Promise<string> {
  const [v] = await embed([`${name} ${content}`.trim()]);
  return vectorLiteral(v!);
}

export async function createMentalModel(
  pool: SqlPool,
  scope: MemoryScope,
  actor: Actor,
  embed: (texts: string[]) => Promise<number[][]>,
  input: MentalModelInput,
  tx?: Tx,
): Promise<MentalModel> {
  validateInput(input, false);
  const id = input.id ?? `mm-${randomBytes(16).toString("hex")}`;
  if (!ID.test(id)) throw invalidInput("id must be lowercase letters, digits and hyphens, starting with a letter or digit");
  const vis = assertVisibility(input.visibility ?? TENANT_VISIBLE);
  if (!canSee(actor, vis)) throw forbidden("cannot create a mental model at a visibility the caller cannot see");
  const trigger = mergeTrigger({}, input.trigger);
  const { document, content } = canonical(input.content ?? "");
  const vector = await embedModel(embed, input.name.trim(), content);
  const v = visibilityColumns(vis);
  const write = async (t: Tx) => {
    await t.query(`INSERT INTO memory.memory_banks (tenant_id, bank_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [scope.tenantId, scope.bankId]);
    const { rows } = await t.query<Row>(
      `INSERT INTO memory.memory_mental_models (tenant_id, bank_id, id, name, source_query, content, structured_content, embedding, tags, max_tokens, trigger,
          visibility, audience, owner_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (tenant_id, bank_id, id) DO NOTHING RETURNING ${COLS}`,
      [scope.tenantId, scope.bankId, id, input.name.trim(), input.sourceQuery.trim(), content, JSON.stringify(document), vector, [...(input.tags ?? [])],
        input.maxTokens ?? DEFAULT_MAX_TOKENS, JSON.stringify(trigger), v.visibility, v.audience, v.owner_user_id],
    );
    if (!rows[0]) throw conflict(`a mental model with id "${id}" already exists`);
    return toModel(rows[0]);
  };
  return tx ? write(tx) : withScope(pool, scope, SYSTEM, write);
}

/** A model the actor can see, or not found — an invisible model is indistinguishable from a missing one. */
export async function getMentalModel(pool: SqlPool, scope: MemoryScope, actor: Actor, id: string): Promise<MentalModel | null> {
  return withScope(pool, scope, actor, async (tx) => {
    const { rows } = await tx.query<Row>(`SELECT ${COLS} FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [scope.tenantId, scope.bankId, id]);
    return rows[0] ? toModel(rows[0]) : null;
  });
}

export async function listMentalModels(pool: SqlPool, scope: MemoryScope, actor: Actor): Promise<MentalModel[]> {
  return withScope(pool, scope, actor, async (tx) => {
    const { rows } = await tx.query<Row>(`SELECT ${COLS} FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2 ORDER BY name, id`, [scope.tenantId, scope.bankId]);
    return rows.map(toModel);
  });
}

/** §4.7: keep the PREVIOUS content (and a slim reflect record), trimmed to the newest 50 of its kind. */
export async function writeHistory(tx: Tx, scope: MemoryScope, m: Pick<MentalModel, "id" | "visibility">, entry: Record<string, unknown> & { kind: "version" | "failure" }): Promise<void> {
  const v = visibilityColumns(m.visibility);
  await tx.query(
    `INSERT INTO memory.memory_mental_model_history (tenant_id, bank_id, mental_model_id, content, visibility, audience, owner_user_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [scope.tenantId, scope.bankId, m.id, JSON.stringify(entry), v.visibility, v.audience, v.owner_user_id],
  );
  await tx.query(
    `DELETE FROM memory.memory_mental_model_history WHERE tenant_id = $1 AND bank_id = $2 AND mental_model_id = $3 AND content->>'kind' = $4
       AND id NOT IN (SELECT id FROM memory.memory_mental_model_history WHERE tenant_id = $1 AND bank_id = $2 AND mental_model_id = $3 AND content->>'kind' = $4
                       ORDER BY changed_at DESC, id DESC LIMIT $5)`,
    [scope.tenantId, scope.bankId, m.id, entry.kind, HISTORY_MAX_ENTRIES],
  );
}

export const slimResponse = (r: Record<string, unknown> | null) => (r ? { based_on: r["based_on"] ?? null, trace: r["trace"] ?? null } : null);

async function visibleOrThrow(pool: SqlPool, scope: MemoryScope, actor: Actor, id: string): Promise<MentalModel> {
  const m = await getMentalModel(pool, scope, actor, id);
  if (!m) throw notFound("mental model not found");
  return m;
}

/**
 * Patch a model. A trigger patch MERGES (§1.2). Content edited directly is
 * canonicalised, versioned, and counts as a refresh for the clock.
 */
export async function updateMentalModel(
  pool: SqlPool,
  scope: MemoryScope,
  actor: Actor,
  embed: (texts: string[]) => Promise<number[][]>,
  id: string,
  patch: MentalModelPatch,
): Promise<{ model: MentalModel; sourceQueryChanged: boolean }> {
  validateInput(patch, true);
  const current = await visibleOrThrow(pool, scope, actor, id);
  const trigger = patch.trigger !== undefined ? mergeTrigger(current.trigger, patch.trigger) : current.trigger;
  const name = patch.name?.trim() ?? current.name;
  const next = patch.content !== undefined ? canonical(patch.content) : { document: current.document, content: current.content };
  const contentChanged = patch.content !== undefined && next.content !== current.content;
  const vector = contentChanged || patch.name !== undefined ? await embedModel(embed, name, next.content) : null;
  return withScope(pool, scope, SYSTEM, async (tx) => {
    if (contentChanged) await writeHistory(tx, scope, current, { kind: "version", previous_content: current.content, previous_reflect_response: slimResponse(current.reflectResponse), edited: true });
    const { rows } = await tx.query<Row>(
      `UPDATE memory.memory_mental_models SET name = $4, source_query = $5, content = $6, structured_content = $7, embedding = coalesce($8::vector, embedding),
              tags = $9, max_tokens = $10, trigger = $11, last_refreshed_at = CASE WHEN $12 THEN now() ELSE last_refreshed_at END
        WHERE tenant_id = $1 AND bank_id = $2 AND id = $3 RETURNING ${COLS}`,
      [scope.tenantId, scope.bankId, id, name, patch.sourceQuery?.trim() ?? current.sourceQuery, next.content, JSON.stringify(next.document), vector,
        [...(patch.tags ?? current.tags)], patch.maxTokens ?? current.maxTokens, JSON.stringify(trigger), contentChanged],
    );
    if (!rows[0]) throw notFound("mental model not found");
    return { model: toModel(rows[0]), sourceQueryChanged: patch.sourceQuery !== undefined && patch.sourceQuery.trim() !== current.sourceQuery };
  });
}

/** §1.1 Clear: empty the document and forget its topic, so the next refresh is forced to full. */
export async function clearMentalModel(pool: SqlPool, scope: MemoryScope, actor: Actor, id: string): Promise<MentalModel> {
  const current = await visibleOrThrow(pool, scope, actor, id);
  return withScope(pool, scope, SYSTEM, async (tx) => {
    if (current.content) await writeHistory(tx, scope, current, { kind: "version", previous_content: current.content, previous_reflect_response: slimResponse(current.reflectResponse), cleared: true });
    const { rows } = await tx.query<Row>(
      `UPDATE memory.memory_mental_models SET content = '', structured_content = $4, last_refreshed_source_query = NULL
        WHERE tenant_id = $1 AND bank_id = $2 AND id = $3 RETURNING ${COLS}`,
      [scope.tenantId, scope.bankId, id, JSON.stringify(split(""))],
    );
    return toModel(rows[0]!);
  });
}

/** History and any knowledge-page node cascade with it. */
export async function deleteMentalModel(pool: SqlPool, scope: MemoryScope, actor: Actor, id: string): Promise<boolean> {
  await visibleOrThrow(pool, scope, actor, id);
  return withScope(pool, scope, SYSTEM, async (tx) => {
    const { rows } = await tx.query(`DELETE FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2 AND id = $3 RETURNING id`, [scope.tenantId, scope.bankId, id]);
    return rows.length > 0;
  });
}

export async function mentalModelHistory(pool: SqlPool, scope: MemoryScope, actor: Actor, id: string): Promise<{ changedAt: Date; entry: Record<string, unknown> }[]> {
  await visibleOrThrow(pool, scope, actor, id);
  return withScope(pool, scope, actor, async (tx) => {
    const { rows } = await tx.query<{ changed_at: Date | string; content: Record<string, unknown> }>(
      `SELECT changed_at, content FROM memory.memory_mental_model_history WHERE tenant_id = $1 AND bank_id = $2 AND mental_model_id = $3 ORDER BY changed_at DESC, id DESC`,
      [scope.tenantId, scope.bankId, id],
    );
    return rows.map((r) => ({ changedAt: new Date(r.changed_at), entry: r.content }));
  });
}
