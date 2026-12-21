import { randomBytes } from "node:crypto";
import type { SqlPool, Tx } from "../db";
import { withScope } from "../db";
import { conflict, forbidden, invalidInput, notFound } from "../errors";
import { capQueryTerms, tokenizeQuery, tsqueryText, vectorLiteral } from "../recall/arms";
import { buildTagSql } from "../recall/tags";
import type { TagFilter } from "../recall/types";
import { SYSTEM, TENANT_VISIBLE, assertVisibility, canSee, visibilityColumns, visibilityFromRow, type Actor, type MemoryScope, type Visibility } from "../scope";
import { createMentalModel, getMentalModel, toModel, COLS, updateMentalModel, type MentalModel, type Row } from "./store";
import { mergeTrigger, PAGE_DEFAULT_TRIGGER, type Trigger, type TriggerPatch } from "./trigger";

/**
 * Knowledge pages (spec/mental-models.md §7): mental models arranged in a
 * folder tree. A page OWNS exactly one mental model; a folder owns none. The
 * content lives only in the model — the tree is just where it sits.
 *
 * Every node has a visibility like every other row: a page carries
 * its model's visibility, and a viewer sees only the nodes RLS lets them see.
 */

const PAGE_MAX_TOKENS = 4096;
const NO_CONTENT = "No content yet.";
const SNIPPET = 280;

export interface KnowledgeNode {
  id: string;
  parentId: string | null;
  kind: "folder" | "page";
  name: string;
  mentalModelId: string | null;
  sortOrder: number;
  managed: boolean;
  visibility: Visibility;
  createdAt: Date;
  updatedAt: Date;
}

interface NodeRow {
  id: string;
  parent_id: string | null;
  kind: "folder" | "page";
  name: string;
  mental_model_id: string | null;
  sort_order: number;
  managed: boolean;
  visibility: string;
  audience: string | null;
  owner_user_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const NODE_COLS = "id, parent_id, kind, name, mental_model_id, sort_order, managed, visibility, audience, owner_user_id, created_at, updated_at";

const toNode = (r: NodeRow): KnowledgeNode => ({
  id: r.id,
  parentId: r.parent_id,
  kind: r.kind,
  name: r.name,
  mentalModelId: r.mental_model_id,
  sortOrder: r.sort_order,
  managed: r.managed,
  visibility: visibilityFromRow(r),
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at),
});

const newId = (prefix: string) => `${prefix}-${randomBytes(16).toString("hex")}`;

function validName(name: unknown): string {
  if (typeof name !== "string" || !name.trim() || name.length > 200) throw invalidInput("name must be 1-200 characters");
  return name.trim();
}

/** Structural writes serialize on the bank row so each waiter reads the tree the previous writer committed. */
async function lockBank(tx: Tx, scope: MemoryScope): Promise<void> {
  await tx.query(`INSERT INTO memory.memory_banks (tenant_id, bank_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [scope.tenantId, scope.bankId]);
  await tx.query(`SELECT 1 FROM memory.memory_banks WHERE tenant_id = $1 AND bank_id = $2 FOR NO KEY UPDATE`, [scope.tenantId, scope.bankId]);
}

async function allNodes(tx: Tx, scope: MemoryScope): Promise<KnowledgeNode[]> {
  const { rows } = await tx.query<NodeRow>(`SELECT ${NODE_COLS} FROM memory.memory_knowledge_nodes WHERE tenant_id = $1 AND bank_id = $2`, [scope.tenantId, scope.bankId]);
  return rows.map(toNode);
}

async function checkParent(tx: Tx, scope: MemoryScope, parentId: string | null): Promise<void> {
  if (parentId === null) return;
  const { rows } = await tx.query<{ kind: string }>(`SELECT kind FROM memory.memory_knowledge_nodes WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [scope.tenantId, scope.bankId, parentId]);
  if (!rows[0]) throw notFound("parent folder not found");
  if (rows[0].kind !== "folder") throw invalidInput("a parent must be a folder");
}

/** Names are unique per folder, case-insensitive (root pages share one implicit parent). */
async function checkNameFree(tx: Tx, scope: MemoryScope, parentId: string | null, name: string, except?: string): Promise<void> {
  const { rows } = await tx.query(
    `SELECT 1 FROM memory.memory_knowledge_nodes WHERE tenant_id = $1 AND bank_id = $2 AND parent_id IS NOT DISTINCT FROM $3 AND lower(name) = lower($4) AND ($5::text IS NULL OR id <> $5)`,
    [scope.tenantId, scope.bankId, parentId, name, except ?? null],
  );
  if (rows.length) throw conflict(`"${name}" already exists in this folder`);
}

export async function createFolder(pool: SqlPool, scope: MemoryScope, actor: Actor, input: { name: string; parentId?: string | null; sortOrder?: number; visibility?: Visibility }): Promise<KnowledgeNode> {
  const name = validName(input.name);
  const vis = assertVisibility(input.visibility ?? TENANT_VISIBLE);
  if (!canSee(actor, vis)) throw forbidden("cannot create a folder at a visibility the caller cannot see");
  const v = visibilityColumns(vis);
  return withScope(pool, scope, SYSTEM, async (tx) => {
    await lockBank(tx, scope);
    await checkParent(tx, scope, input.parentId ?? null);
    await checkNameFree(tx, scope, input.parentId ?? null, name);
    const { rows } = await tx.query<NodeRow>(
      `INSERT INTO memory.memory_knowledge_nodes (tenant_id, bank_id, id, parent_id, kind, name, sort_order, visibility, audience, owner_user_id)
       VALUES ($1, $2, $3, $4, 'folder', $5, $6, $7, $8, $9) RETURNING ${NODE_COLS}`,
      [scope.tenantId, scope.bankId, newId("kn"), input.parentId ?? null, name, input.sortOrder ?? 0, v.visibility, v.audience, v.owner_user_id],
    );
    return toNode(rows[0]!);
  });
}

export interface PageInput {
  name: string;
  parentId?: string | null;
  sourceQuery: string;
  tags?: readonly string[];
  maxTokens?: number;
  trigger?: TriggerPatch;
  sortOrder?: number;
  visibility?: Visibility;
}

/**
 * §7.2: a page is a living document — by default edited incrementally from
 * consolidated observations after each consolidation, never from its sibling
 * pages. Created empty; the caller queues its first refresh after commit.
 */
export async function createPage(
  pool: SqlPool,
  scope: MemoryScope,
  actor: Actor,
  embed: (texts: string[]) => Promise<number[][]>,
  input: PageInput,
  defaultTrigger: TriggerPatch = {},
): Promise<{ node: KnowledgeNode; model: MentalModel }> {
  const name = validName(input.name);
  const vis = assertVisibility(input.visibility ?? TENANT_VISIBLE);
  if (!canSee(actor, vis)) throw forbidden("cannot create a page at a visibility the caller cannot see");
  const trigger = mergeTrigger(mergeTrigger(mergeTrigger({}, PAGE_DEFAULT_TRIGGER), defaultTrigger), input.trigger);
  const v = visibilityColumns(vis);
  return withScope(pool, scope, SYSTEM, async (tx) => {
    await lockBank(tx, scope);
    await checkParent(tx, scope, input.parentId ?? null);
    // A duplicate fails BEFORE the model is created — the same transaction either way.
    await checkNameFree(tx, scope, input.parentId ?? null, name);
    const model = await createMentalModel(
      pool,
      scope,
      actor,
      embed,
      { id: newId("pg"), name, sourceQuery: input.sourceQuery, tags: input.tags, maxTokens: input.maxTokens ?? PAGE_MAX_TOKENS, trigger: trigger as TriggerPatch, visibility: vis },
      tx,
    );
    const { rows } = await tx.query<NodeRow>(
      `INSERT INTO memory.memory_knowledge_nodes (tenant_id, bank_id, id, parent_id, kind, name, mental_model_id, sort_order, visibility, audience, owner_user_id)
       VALUES ($1, $2, $3, $4, 'page', $5, $6, $7, $8, $9, $10) RETURNING ${NODE_COLS}`,
      [scope.tenantId, scope.bankId, newId("kn"), input.parentId ?? null, name, model.id, input.sortOrder ?? 0, v.visibility, v.audience, v.owner_user_id],
    );
    return { node: toNode(rows[0]!), model };
  });
}

/** A node the actor can see, or not found. */
async function visibleNode(pool: SqlPool, scope: MemoryScope, actor: Actor, id: string): Promise<KnowledgeNode> {
  const node = await withScope(pool, scope, actor, async (tx) =>
    (await tx.query<NodeRow>(`SELECT ${NODE_COLS} FROM memory.memory_knowledge_nodes WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [scope.tenantId, scope.bankId, id])).rows[0],
  );
  if (!node) throw notFound("node not found");
  return toNode(node);
}

/** §7.1 move guard: walk up from the new parent; reaching the node is a cycle, revisiting a node means stored data already has one. */
export function wouldCycle(nodes: readonly Pick<KnowledgeNode, "id" | "parentId">[], nodeId: string, newParentId: string | null): "cycle" | "corrupt" | null {
  if (newParentId === nodeId) return "cycle";
  const parentOf = new Map(nodes.map((n) => [n.id, n.parentId]));
  const seen = new Set<string>();
  for (let cur = newParentId; cur !== null && cur !== undefined; cur = parentOf.get(cur) ?? null) {
    if (cur === nodeId) return "cycle";
    if (seen.has(cur)) return "corrupt";
    seen.add(cur);
  }
  return null;
}

export interface NodePatch {
  name?: string;
  /** `null` moves to the root; absent leaves the parent alone. */
  parentId?: string | null;
  sortOrder?: number;
  page?: { sourceQuery?: string; tags?: readonly string[]; maxTokens?: number; trigger?: TriggerPatch };
}

/** Rename, move and page options in one transaction; only a changed source query asks for a refresh. */
export async function updateNode(
  pool: SqlPool,
  scope: MemoryScope,
  actor: Actor,
  embed: (texts: string[]) => Promise<number[][]>,
  id: string,
  patch: NodePatch,
): Promise<{ node: KnowledgeNode; sourceQueryChanged: boolean }> {
  const current = await visibleNode(pool, scope, actor, id);
  const name = patch.name !== undefined ? validName(patch.name) : current.name;
  const parentId = patch.parentId !== undefined ? patch.parentId : current.parentId;
  const node = await withScope(pool, scope, SYSTEM, async (tx) => {
    await lockBank(tx, scope);
    if (parentId !== current.parentId) {
      await checkParent(tx, scope, parentId);
      const guard = wouldCycle(await allNodes(tx, scope), id, parentId);
      if (guard === "cycle") throw invalidInput("a node cannot be moved inside itself");
      if (guard === "corrupt") throw conflict("the stored tree already contains a cycle; refusing to move");
    }
    if (name.toLowerCase() !== current.name.toLowerCase() || parentId !== current.parentId) await checkNameFree(tx, scope, parentId, name, id);
    const { rows } = await tx.query<NodeRow>(
      `UPDATE memory.memory_knowledge_nodes SET name = $4, parent_id = $5, sort_order = $6, updated_at = now() WHERE tenant_id = $1 AND bank_id = $2 AND id = $3 RETURNING ${NODE_COLS}`,
      [scope.tenantId, scope.bankId, id, name, parentId, patch.sortOrder ?? current.sortOrder],
    );
    return toNode(rows[0]!);
  });
  let sourceQueryChanged = false;
  if (current.kind === "page" && (patch.page || patch.name !== undefined)) {
    const out = await updateMentalModel(pool, scope, actor, embed, current.mentalModelId!, { ...(patch.name !== undefined ? { name } : {}), ...patch.page });
    sourceQueryChanged = out.sourceQueryChanged;
  }
  return { node, sourceQueryChanged };
}

/**
 * Delete a node and its whole subtree, pages' models included. A folder
 * holding anything the caller cannot see is refused whole — never half-deleted.
 */
export async function deleteNode(pool: SqlPool, scope: MemoryScope, actor: Actor, id: string): Promise<{ deleted: number }> {
  await visibleNode(pool, scope, actor, id);
  const [visible, all] = await Promise.all([
    withScope(pool, scope, actor, (tx) => allNodes(tx, scope)),
    withScope(pool, scope, SYSTEM, (tx) => allNodes(tx, scope)),
  ]);
  const subtree = collectSubtree(all, id);
  const canSeeIds = new Set(visible.map((n) => n.id));
  if (subtree.some((n) => !canSeeIds.has(n.id))) throw forbidden("this folder holds pages you cannot see; it cannot be deleted whole");
  return withScope(pool, scope, SYSTEM, async (tx) => {
    await lockBank(tx, scope);
    const models = subtree.map((n) => n.mentalModelId).filter((m): m is string => !!m);
    if (models.length) await tx.query(`DELETE FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::text[])`, [scope.tenantId, scope.bankId, models]);
    await tx.query(`DELETE FROM memory.memory_knowledge_nodes WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::text[])`, [scope.tenantId, scope.bankId, subtree.map((n) => n.id)]);
    return { deleted: subtree.length };
  });
}

/** Every node reachable below `rootId`, the root included — cycle-safe. */
export function collectSubtree<T extends Pick<KnowledgeNode, "id" | "parentId">>(nodes: readonly T[], rootId: string): T[] {
  const byParent = new Map<string | null, T[]>();
  for (const n of nodes) byParent.set(n.parentId, [...(byParent.get(n.parentId) ?? []), n]);
  const out: T[] = [];
  const seen = new Set<string>();
  const stack = nodes.filter((n) => n.id === rootId);
  while (stack.length) {
    const n = stack.pop()!;
    if (seen.has(n.id)) continue;
    seen.add(n.id);
    out.push(n);
    stack.push(...(byParent.get(n.id) ?? []));
  }
  return out;
}

// ── §7.5 the tree read ───────────────────────────────────────────────────

export interface TreePage {
  kind: "page";
  id: string;
  name: string;
  mentalModelId: string;
  tags: string[];
  description: string;
  lastRefreshedAt: Date | null;
  lastRefreshFailedAt: Date | null;
  trigger: Trigger;
  sortOrder: number;
}
export interface TreeFolder {
  kind: "folder";
  id: string;
  name: string;
  updatedAt: Date;
  sortOrder: number;
  children: (TreeFolder | TreePage)[];
}

export async function tree(pool: SqlPool, scope: MemoryScope, actor: Actor): Promise<(TreeFolder | TreePage)[]> {
  return withScope(pool, scope, actor, async (tx) => {
    const nodes = await allNodes(tx, scope);
    const models = new Map(
      (await tx.query<Row>(`SELECT ${COLS} FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2`, [scope.tenantId, scope.bankId])).rows.map((r) => [r.id, toModel(r)]),
    );
    const visible = new Set(nodes.map((n) => n.id));
    const order = (a: { sortOrder: number; name: string }, b: { sortOrder: number; name: string }) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name);
    const build = (parent: string | null, seen: Set<string>): (TreeFolder | TreePage)[] =>
      nodes
        // A node whose parent the viewer cannot see surfaces at the root rather than vanishing.
        .filter((n) => (parent === null ? n.parentId === null || !visible.has(n.parentId) : n.parentId === parent) && !seen.has(n.id))
        .flatMap((n): (TreeFolder | TreePage)[] => {
          if (n.kind === "folder") {
            const next = new Set(seen).add(n.id);
            return [{ kind: "folder", id: n.id, name: n.name, updatedAt: n.updatedAt, sortOrder: n.sortOrder, children: build(n.id, next) }];
          }
          const m = models.get(n.mentalModelId!);
          if (!m) return [];
          return [{ kind: "page", id: n.id, name: n.name, mentalModelId: m.id, tags: m.tags, description: m.sourceQuery, lastRefreshedAt: m.lastRefreshedAt, lastRefreshFailedAt: m.lastRefreshFailedAt, trigger: m.trigger, sortOrder: n.sortOrder }];
        })
        .sort(order);
    return build(null, new Set());
  });
}

// ── §7.3 search ──────────────────────────────────────────────────────────

export interface PageHit {
  id: string;
  name: string;
  mentalModelId: string;
  sourceQuery: string;
  snippet: string;
  score: number;
  updatedAt: Date | null;
}

const RRF_K = 60;

/** Hybrid, document-level: vector + BM25 over pages, fused by rank (k = 60), normalised so first-in-every-arm is 1.0. */
export async function searchPages(
  pool: SqlPool,
  scope: MemoryScope,
  actor: Actor,
  embed: (texts: string[]) => Promise<number[][]>,
  query: string,
  opts: { limit?: number; filter?: TagFilter; textSearch?: boolean; textSearchConfig?: string } = {},
): Promise<PageHit[]> {
  if (!query.trim()) return [];
  const limit = Math.min(Math.max(Math.round(opts.limit ?? 10), 1), 50);
  const fetch = Math.min(Math.max(4 * limit, 40), 200);
  const [vec] = await embed([query]);
  const config = opts.textSearchConfig ?? "english";
  return withScope(pool, scope, actor, async (tx) => {
    const tags = buildTagSql("m.tags", opts.filter ?? {}, 5);
    const pageJoin = `JOIN memory.memory_knowledge_nodes n ON n.tenant_id = m.tenant_id AND n.bank_id = m.bank_id AND n.mental_model_id = m.id AND n.kind = 'page'`;
    const vector = (
      await tx.query<{ id: string }>(
        `SELECT m.id FROM memory.memory_mental_models m ${pageJoin}
          WHERE m.tenant_id = $1 AND m.bank_id = $2 AND m.embedding IS NOT NULL AND ${tags.sql} AND $3::int > 0
          ORDER BY m.embedding <=> $4::vector LIMIT $3`,
        [scope.tenantId, scope.bankId, fetch, vectorLiteral(vec!), ...tags.params],
      )
    ).rows.map((r) => r.id);
    const arms = [vector];
    if (opts.textSearch !== false) {
      const tokens = await capQueryTerms(tx, scope, tokenizeQuery(query), { max: 16, selective: true, textSearchConfig: config });
      if (tokens.length) {
        const t2 = buildTagSql("m.tags", opts.filter ?? {}, 6);
        const bm25 = (
          await tx.query<{ id: string }>(
            `SELECT m.id FROM memory.memory_mental_models m ${pageJoin}
              WHERE m.tenant_id = $1 AND m.bank_id = $2 AND m.search_vector @@ to_tsquery($4::regconfig, $5) AND ${t2.sql} AND $3::int > 0
              ORDER BY ts_rank_cd(m.search_vector, to_tsquery($4::regconfig, $5)) DESC, m.id LIMIT $3`,
            [scope.tenantId, scope.bankId, fetch, config, tsqueryText(tokens, 16), ...t2.params],
          )
        ).rows.map((r) => r.id);
        arms.push(bm25);
      }
    }
    const score = new Map<string, number>();
    for (const arm of arms) arm.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + i + 1)));
    const norm = (RRF_K + 1) / arms.length;
    const ranked = [...score.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit);
    if (!ranked.length) return [];
    const ids = ranked.map(([id]) => id);
    const rows = (
      await tx.query<{ id: string; name: string; source_query: string | null; content: string | null; last_refreshed_at: Date | string | null; node_id: string }>(
        `SELECT m.id, m.name, m.source_query, m.content, m.last_refreshed_at, n.id AS node_id FROM memory.memory_mental_models m ${pageJoin}
          WHERE m.tenant_id = $1 AND m.bank_id = $2 AND m.id = ANY ($3::text[])`,
        [scope.tenantId, scope.bankId, ids],
      )
    ).rows;
    return ranked.flatMap(([id, s]) => {
      const r = rows.find((x) => x.id === id);
      if (!r) return [];
      const body = (r.content ?? "").trim();
      return [{ id: r.node_id, name: r.name, mentalModelId: r.id, sourceQuery: r.source_query ?? "", snippet: body ? body.slice(0, SNIPPET) : NO_CONTENT, score: Math.round(s * norm * 10_000) / 10_000, updatedAt: r.last_refreshed_at ? new Date(r.last_refreshed_at) : null }];
    });
  });
}

// ── §7.4 markdown and export ─────────────────────────────────────────────

const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "").replace(/\n/g, "\\n")}"`;

/** The page's type comes from its first `type:<x>` tag; every `type:` tag is hidden from the displayed tags. */
function pageType(tags: readonly string[]): { type: string; shownTags: string[] } {
  const typed = tags.find((t) => t.startsWith("type:") && t.length > 5);
  return { type: typed ? typed.slice(5) : "knowledge-page", shownTags: tags.filter((t) => !t.startsWith("type:")) };
}

export function pageMarkdown(m: Pick<MentalModel, "id" | "name" | "sourceQuery" | "tags" | "content" | "lastRefreshedAt" | "createdAt">, opts: { forReading?: boolean } = {}): string {
  const { type, shownTags } = pageType(m.tags);
  const fm: string[] = ["---", `id: ${q(m.id)}`, `type: ${q(type)}`, `title: ${q(m.name)}`];
  if (m.sourceQuery) fm.push(`description: ${q(m.sourceQuery)}`);
  if (shownTags.length) fm.push("tags:", ...shownTags.map((t) => `  - ${q(t)}`));
  fm.push(`timestamp: ${q((m.lastRefreshedAt ?? m.createdAt).toISOString())}`, "---");
  // Reading surfaces show a notice for an empty page; the export never does (it would read back as content).
  const body = m.content.trim() ? m.content.trimEnd() : opts.forReading ? NO_CONTENT : "";
  return body ? `${fm.join("\n")}\n\n${body}\n` : `${fm.join("\n")}\n`;
}

export interface ExportFile {
  path: string;
  content: string;
}

/** §7.4 bundle: index.md, one file per page, and each page's version log — one authorised read. */
export async function exportKnowledgeBase(pool: SqlPool, scope: MemoryScope, actor: Actor): Promise<ExportFile[]> {
  const t = await tree(pool, scope, actor);
  const files: ExportFile[] = [];
  const lines: string[] = [];
  const pages: TreePage[] = [];
  const walk = (items: (TreeFolder | TreePage)[], depth: number) => {
    for (const it of items) {
      const pad = "  ".repeat(depth);
      if (it.kind === "folder") {
        lines.push(`${pad}- **${it.name}/**`);
        walk(it.children, depth + 1);
      } else {
        lines.push(`${pad}- [${it.name}](./${it.id}.md)${it.description ? ` — ${it.description}` : ""}`);
        pages.push(it);
      }
    }
  };
  walk(t, 0);
  files.push({ path: "index.md", content: `---\ntype: "index"\ntitle: "Knowledge base"\n---\n\n${lines.length ? lines.join("\n") : "_No pages yet._"}\n` });
  await withScope(pool, scope, actor, async (tx) => {
    for (const p of pages) {
      const r = (await tx.query<Row>(`SELECT ${COLS} FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [scope.tenantId, scope.bankId, p.mentalModelId])).rows[0];
      if (!r) continue;
      files.push({ path: `${p.id}.md`, content: pageMarkdown({ ...toModel(r), id: p.id }) });
      const history = (
        await tx.query<{ changed_at: Date | string; content: { kind?: string; previous_content?: string } }>(
          `SELECT changed_at, content FROM memory.memory_mental_model_history WHERE tenant_id = $1 AND bank_id = $2 AND mental_model_id = $3 AND content->>'kind' = 'version' ORDER BY changed_at DESC, id DESC`,
          [scope.tenantId, scope.bankId, p.mentalModelId],
        )
      ).rows;
      const log = history.map((h) => `## ${new Date(h.changed_at).toISOString()}\n\n${h.content.previous_content?.trim() || "_(empty)_"}`).join("\n\n");
      files.push({ path: `${p.id}.log.md`, content: `# ${p.name} — history\n\n${log || "_No earlier versions._"}\n` });
    }
  });
  return files;
}

/** The page's model, as the actor sees it. */
export async function pageModel(pool: SqlPool, scope: MemoryScope, actor: Actor, nodeId: string): Promise<MentalModel | null> {
  const node = await visibleNode(pool, scope, actor, nodeId);
  return node.mentalModelId ? getMentalModel(pool, scope, actor, node.mentalModelId) : null;
}
