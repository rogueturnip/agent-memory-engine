import type { SqlPool } from "../db";
import { withScope } from "../db";
import { conflict, forbidden, invalidInput, notFound } from "../errors";
import { uuidv7 } from "../ids";
import { matchesTagFilter } from "../recall/tags";
import type { TagFilter } from "../recall/types";
import { SYSTEM, TENANT_VISIBLE, assertVisibility, canSee, visibilityColumns, visibilityFromRow, type Actor, type MemoryScope, type Visibility } from "../scope";

/**
 * Directives (spec/reflect.md §13): rules a memory's owners set for every
 * answer — "never name individual customers", "answer in Spanish".
 *
 * A directive has a visibility like every other row: an admins-only
 * directive steers only the admins' answers, and a member never sees, and is
 * never steered by, another person's private one. Reads run as the viewer under
 * RLS; writes check the caller could read the directive back.
 */

export interface Directive {
  id: string;
  name: string;
  content: string;
  priority: number;
  isActive: boolean;
  tags: string[];
  visibility: Visibility;
  createdAt: Date;
  updatedAt: Date;
}

export interface DirectiveInput {
  name: string;
  content: string;
  priority?: number;
  isActive?: boolean;
  tags?: readonly string[];
  visibility?: Visibility;
}

interface Row {
  id: string;
  name: string;
  content: string;
  priority: number;
  is_active: boolean;
  tags: string[];
  visibility: string;
  audience: string | null;
  owner_user_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const toDirective = (r: Row): Directive => ({
  id: r.id,
  name: r.name,
  content: r.content,
  priority: r.priority,
  isActive: r.is_active,
  tags: r.tags,
  visibility: visibilityFromRow(r),
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at),
});

const NAME_MAX = 200;
const CONTENT_MAX = 4000;

function validate(input: Partial<DirectiveInput>, partial: boolean): void {
  if (!partial || input.name !== undefined) {
    if (typeof input.name !== "string" || !input.name.trim() || input.name.length > NAME_MAX) throw invalidInput(`name must be 1-${NAME_MAX} characters`);
  }
  if (!partial || input.content !== undefined) {
    if (typeof input.content !== "string" || !input.content.trim() || input.content.length > CONTENT_MAX) throw invalidInput(`content must be 1-${CONTENT_MAX} characters`);
  }
  if (input.priority !== undefined && !Number.isInteger(input.priority)) throw invalidInput("priority must be an integer");
  if (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.some((t) => typeof t !== "string" || !t))) throw invalidInput("tags must be non-empty strings");
}

const COLS = "id, name, content, priority, is_active, tags, visibility, audience, owner_user_id, created_at, updated_at";
const ORDER = "ORDER BY priority DESC, created_at DESC, id DESC";

/** Every directive this viewer can see, ordered by priority (§13). */
export async function listDirectives(pool: SqlPool, scope: MemoryScope, viewer: Actor, opts: { activeOnly?: boolean } = {}): Promise<Directive[]> {
  return withScope(pool, scope, viewer, async (tx) => {
    const { rows } = await tx.query<Row>(
      `SELECT ${COLS} FROM memory.memory_directives WHERE tenant_id = $1 AND bank_id = $2 ${opts.activeOnly ? "AND is_active" : ""} ${ORDER}`,
      [scope.tenantId, scope.bankId],
    );
    return rows.map(toDirective);
  });
}

export async function createDirective(pool: SqlPool, scope: MemoryScope, actor: Actor, input: DirectiveInput): Promise<Directive> {
  validate(input, false);
  const vis = assertVisibility(input.visibility ?? TENANT_VISIBLE);
  if (!canSee(actor, vis)) throw forbidden("cannot create a directive at a visibility the caller cannot see");
  const v = visibilityColumns(vis);
  return withScope(pool, scope, SYSTEM, async (tx) => {
    await tx.query(`INSERT INTO memory.memory_banks (tenant_id, bank_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [scope.tenantId, scope.bankId]);
    const dup = await tx.query(`SELECT 1 FROM memory.memory_directives WHERE tenant_id = $1 AND bank_id = $2 AND name = $3`, [scope.tenantId, scope.bankId, input.name.trim()]);
    if (dup.rows.length) throw conflict(`a directive named "${input.name.trim()}" already exists`);
    const { rows } = await tx.query<Row>(
      `INSERT INTO memory.memory_directives (tenant_id, bank_id, id, name, content, priority, is_active, tags, visibility, audience, owner_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING ${COLS}`,
      [scope.tenantId, scope.bankId, uuidv7(), input.name.trim(), input.content.trim(), input.priority ?? 0, input.isActive ?? true, [...(input.tags ?? [])], v.visibility, v.audience, v.owner_user_id],
    );
    return toDirective(rows[0]!);
  });
}

/** The caller must be able to see the directive to change it — an invisible one reads as not found. */
async function visibleOrThrow(pool: SqlPool, scope: MemoryScope, actor: Actor, id: string): Promise<Directive> {
  const found = await withScope(pool, scope, actor, async (tx) =>
    (await tx.query<Row>(`SELECT ${COLS} FROM memory.memory_directives WHERE tenant_id = $1 AND bank_id = $2 AND id = $3::uuid`, [scope.tenantId, scope.bankId, id])).rows[0],
  );
  if (!found) throw notFound("directive not found");
  return toDirective(found);
}

export async function updateDirective(pool: SqlPool, scope: MemoryScope, actor: Actor, id: string, patch: Partial<DirectiveInput>): Promise<Directive> {
  validate(patch, true);
  const current = await visibleOrThrow(pool, scope, actor, id);
  const vis = patch.visibility ? assertVisibility(patch.visibility) : current.visibility;
  if (!canSee(actor, vis)) throw forbidden("cannot move a directive to a visibility the caller cannot see");
  const v = visibilityColumns(vis);
  return withScope(pool, scope, SYSTEM, async (tx) => {
    const { rows } = await tx.query<Row>(
      `UPDATE memory.memory_directives SET name = $4, content = $5, priority = $6, is_active = $7, tags = $8, visibility = $9, audience = $10, owner_user_id = $11, updated_at = now()
        WHERE tenant_id = $1 AND bank_id = $2 AND id = $3::uuid RETURNING ${COLS}`,
      [
        scope.tenantId,
        scope.bankId,
        id,
        patch.name?.trim() ?? current.name,
        patch.content?.trim() ?? current.content,
        patch.priority ?? current.priority,
        patch.isActive ?? current.isActive,
        [...(patch.tags ?? current.tags)],
        v.visibility,
        v.audience,
        v.owner_user_id,
      ],
    );
    if (!rows[0]) throw notFound("directive not found");
    return toDirective(rows[0]);
  });
}

export async function deleteDirective(pool: SqlPool, scope: MemoryScope, actor: Actor, id: string): Promise<boolean> {
  await visibleOrThrow(pool, scope, actor, id);
  return withScope(pool, scope, SYSTEM, async (tx) => {
    const { rows } = await tx.query(`DELETE FROM memory.memory_directives WHERE tenant_id = $1 AND bank_id = $2 AND id = $3::uuid RETURNING id`, [scope.tenantId, scope.bankId, id]);
    return rows.length > 0;
  });
}

/**
 * Which of the viewer's active directives steer THIS reflect (§13):
 * untagged ones always; tagged ones only when the reflect's own tag filter
 * matches them; an untagged reflect gets ONLY untagged directives, so a
 * directive meant for one scope can never leak into every answer.
 */
export function applicableDirectives(directives: readonly Directive[], filter: TagFilter, applyAll: boolean): Directive[] {
  const active = directives.filter((d) => d.isActive);
  if (applyAll) return active;
  const tagged = (filter.tags?.length ?? 0) > 0 || (filter.tagGroups?.length ?? 0) > 0;
  return active.filter((d) => d.tags.length === 0 || (tagged && matchesTagFilter(d.tags, { ...filter, tagsMatch: strict(filter.tagsMatch) })));
}

/** A tagged directive must actually carry a matching tag: the lenient modes would let an untagged row through, and these are tagged. */
function strict(m: TagFilter["tagsMatch"]): TagFilter["tagsMatch"] {
  return m === "any" || m === undefined ? "any_strict" : m === "all" ? "all_strict" : m;
}

