import { uuidv7 } from "./ids";
import { chainInserted, readChain, verifyRows, type Chain, type ChainEntry } from "./integrity";
import type { SqlPool, Tx } from "./db";
import { withScope } from "./db";
import { conflict, invalidInput, notFound } from "./errors";
import { vectorLiteral } from "./recall/arms";
import { embeddingText } from "./retain";
import { SYSTEM, assertScope, type MemoryScope } from "./scope";
import { writeAuditRow } from "./curation";

/**
 * Transfer: one bank as a portable archive — export it, import
 * it into an empty bank, or clone one bank into another.
 *
 * The archive carries every row that holds memory, WITHOUT vectors: embeddings
 * belong to the embedder that made them, so import recomputes them exactly as
 * retain and consolidation do (facts from their text, dates and entity names;
 * observations from their text; pages from name + content). Every row keeps
 * its visibility — a private memory stays private to the same person in the
 * target, and an admins-only one stays admins-only.
 *
 * Facts kept as history (superseded or retracted, issue #7) travel with the
 * links that say why, so the target holds the same history as the source.
 *
 * The archive carries the source bank's hash chain (version 2), and import replays it before
 * writing anything: an archive edited after export (a fact's words, its status, a fact added or
 * taken out) is refused whole. The target bank then starts a chain of its own.
 *
 * Not carried: the operations queue, the audit log and the maintenance queues
 * (they describe work in the source, not memory).
 */

const ARCHIVE_FORMAT = "agent-memory-archive";
const ARCHIVE_VERSION = 2;

/** Parent tables first: import inserts in this order. */
export const ARCHIVE_TABLES = [
  "memory_documents",
  "memory_chunks",
  "memory_units",
  "memory_supersessions",
  "memory_entities",
  "memory_unit_entities",
  "memory_entity_cooccurrences",
  "memory_links",
  "memory_observation_history",
  "memory_mental_models",
  "memory_mental_model_history",
  "memory_knowledge_nodes",
  "memory_directives",
] as const;
type ArchiveTable = (typeof ARCHIVE_TABLES)[number];

/** Columns never exported: the scope (replaced on import), vectors (recomputed) and generated text search. */
const DROPPED = ["tenant_id", "bank_id", "embedding", "search_vector"];
/** Identity ids: regenerated on import, so a clone inside the same tenant cannot collide. */
const IDENTITY: Partial<Record<ArchiveTable, string>> = { memory_observation_history: "id", memory_mental_model_history: "id" };

export interface MemoryArchive {
  format: typeof ARCHIVE_FORMAT;
  version: number;
  exportedAt: string;
  source: MemoryScope;
  bank: { name: string | null; mission: string | null; disposition: unknown; config: unknown };
  tables: Partial<Record<ArchiveTable, Record<string, unknown>[]>>;
  /** The source bank's hash chain (version 2). */
  chain?: ChainEntry[];
  /** Whether the source bank was sealed: every fact it held was in its chain. */
  integrity?: "sealed" | "unsealed";
}

export async function exportBank(pool: SqlPool, scope: MemoryScope): Promise<MemoryArchive> {
  assertScope(scope);
  return withScope(pool, scope, SYSTEM, async (tx) => {
    const bank = (
      await tx.query<{ name: string | null; mission: string | null; disposition: unknown; config: unknown; integrity: "sealed" | "unsealed" }>(
        `SELECT name, mission, disposition, config, integrity FROM memory.memory_banks WHERE tenant_id = $1 AND bank_id = $2`,
        [scope.tenantId, scope.bankId],
      )
    ).rows[0];
    if (!bank) throw notFound(`bank ${scope.bankId} not found`);
    const tables: MemoryArchive["tables"] = {};
    const drop = DROPPED.map((c) => `- '${c}'`).join(" ");
    for (const t of ARCHIVE_TABLES) {
      const { rows } = await tx.query<{ row: Record<string, unknown> }>(
        `SELECT to_jsonb(x) ${drop} AS row FROM memory.${t} x WHERE x.tenant_id = $1 AND x.bank_id = $2`,
        [scope.tenantId, scope.bankId],
      );
      tables[t] = rows.map((r) => r.row);
    }
    const { integrity, ...about } = bank;
    return { format: ARCHIVE_FORMAT, version: ARCHIVE_VERSION, exportedAt: new Date().toISOString(), source: scope, bank: about, tables, chain: await readChain(tx, scope), integrity };
  }, { history: true });
}

/**
 * An archive exported before 0.3.0 may carry the curation archive (`memory_units_invalidated`),
 * which 0.3.0 replaced: those facts arrive as retracted facts, with why they were taken out.
 */
const LEGACY_ARCHIVE_COLUMNS = ["invalidation_reason", "invalidated_at", "entity_ids", "causal_links"];

function without<T>(record: Record<string, T>, keys: readonly string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([k]) => !keys.includes(k)));
}

function withoutLegacyArchive(a: MemoryArchive): MemoryArchive {
  const tables = a.tables as Record<string, Record<string, unknown>[] | undefined>;
  const legacy = tables["memory_units_invalidated"];
  if (!legacy) return a;
  const rest = without(tables, ["memory_units_invalidated"]);
  // The archive's own columns (why and when it was taken out) move to the supersession row.
  const retracted = legacy.map((row) => ({ ...without(row, LEGACY_ARCHIVE_COLUMNS), status: "retracted" }));
  const why = legacy.map((row) => ({
    id: uuidv7(),
    old_id: row["id"],
    new_id: null,
    kind: "retracts",
    statement: row["invalidation_reason"] ?? null,
    visibility: row["visibility"],
    audience: row["audience"] ?? null,
    owner_user_id: row["owner_user_id"] ?? null,
    created_at: row["invalidated_at"] ?? a.exportedAt,
  }));
  return {
    ...a,
    tables: {
      ...(rest as MemoryArchive["tables"]),
      memory_units: [...((rest["memory_units"] as Record<string, unknown>[] | undefined) ?? []), ...retracted],
      memory_supersessions: [...((rest["memory_supersessions"] as Record<string, unknown>[] | undefined) ?? []), ...why],
    },
  };
}

function validate(archive: unknown): MemoryArchive {
  const a = archive as Partial<MemoryArchive> | null;
  if (!a || typeof a !== "object" || a.format !== ARCHIVE_FORMAT) throw invalidInput("not a memory archive");
  if (typeof a.version !== "number" || a.version < 1 || a.version > ARCHIVE_VERSION) throw invalidInput(`unsupported archive version ${String(a.version)}`);
  if (!a.tables || typeof a.tables !== "object") throw invalidInput("the archive has no tables");
  if (a.chain !== undefined && !Array.isArray(a.chain)) throw invalidInput("the archive's chain must be a list");
  if (a.version >= 2 && !Array.isArray(a.chain)) throw invalidInput("a version 2 archive carries its chain");
  const legacy = a.tables as Record<string, unknown>;
  if (legacy["memory_units_invalidated"] !== undefined && !Array.isArray(legacy["memory_units_invalidated"])) throw invalidInput('table "memory_units_invalidated" must be a list');
  for (const k of Object.keys(a.tables)) if (!(ARCHIVE_TABLES as readonly string[]).includes(k) && k !== "memory_units_invalidated") throw invalidInput(`unknown table "${k}" in the archive`);
  return withoutLegacyArchive(a as MemoryArchive);
}

/** Folders before the pages and folders inside them (the parent foreign key is not deferrable). */
function parentsFirst(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const placed = new Set<unknown>();
  let pending = [...rows];
  while (pending.length) {
    const ready = pending.filter((r) => r["parent_id"] === null || r["parent_id"] === undefined || placed.has(r["parent_id"]));
    if (ready.length === 0) throw invalidInput("the archive's knowledge tree has a cycle or a missing parent");
    for (const r of ready) {
      out.push(r);
      placed.add(r["id"]);
    }
    pending = pending.filter((r) => !ready.includes(r));
  }
  return out;
}

async function insertRows(tx: Tx, scope: MemoryScope, table: ArchiveTable, rows: Record<string, unknown>[]): Promise<void> {
  const identity = IDENTITY[table];
  for (const raw of table === "memory_knowledge_nodes" ? parentsFirst(rows) : rows) {
    const row: Record<string, unknown> = { ...raw, tenant_id: scope.tenantId, bank_id: scope.bankId };
    for (const c of DROPPED.slice(2)) delete row[c];
    if (identity) delete row[identity];
    const cols = Object.keys(row);
    if (cols.some((c) => !/^[a-z_][a-z0-9_]*$/.test(c))) throw invalidInput(`table ${table}: invalid column name in the archive`);
    const list = cols.map((c) => `"${c}"`).join(", ");
    // jsonb_populate_record does every type conversion (arrays, jsonb, timestamps) from the column definitions.
    await tx.query(`INSERT INTO memory.${table} (${list}) SELECT ${list} FROM jsonb_populate_record(NULL::memory.${table}, $1::jsonb)`, [JSON.stringify(row)]);
  }
}

export interface ImportResult {
  rows: Record<string, number>;
  reembedded: { units: number; pages: number };
  /** The archive's chain was replayed and every fact matched it. False only with `allowUnverified`. */
  verified: boolean;
}

export interface ImportOptions {
  by?: string | null;
  /**
   * Import an archive that carries nothing to check it by: one exported before 0.3.0, or from a
   * bank not sealed yet. Written to the audit. Never lets through an archive that fails its check.
   */
  allowUnverified?: boolean;
}

/**
 * Replay the archive's chain against its facts before anything is written. A mismatch refuses
 * the archive whole; an archive with nothing to check needs `allowUnverified`.
 */
function checkArchive(a: MemoryArchive, chain: Chain, allowUnverified: boolean): boolean {
  if (a.version < 2 || !a.chain) {
    if (allowUnverified) return false;
    throw invalidInput("this archive was exported before 0.3.0 and carries no hash chain to check it by: pass allowUnverified: true to import it unchecked");
  }
  const facts = ((a.tables.memory_units ?? []) as Record<string, unknown>[])
    .filter((u) => u["fact_type"] !== "observation")
    .map((u) => ({ ...u, tenant_id: a.source.tenantId, bank_id: a.source.bankId }));
  const r = verifyRows(chain, a.chain, facts, a.integrity !== "unsealed");
  const wrong = [
    r.broken !== null ? `the chain is broken at entry ${r.broken}` : null,
    r.changed.length ? `${r.changed.length} fact(s) differ from the chain` : null,
    r.missing.length ? `${r.missing.length} fact(s) the chain records are missing` : null,
    r.unchained.length ? `${r.unchained.length} fact(s) are not in the chain` : null,
    r.needsKey ? "the chain is keyed and this engine has no integrity key" : null,
  ].filter((x): x is string => x !== null);
  if (wrong.length) throw invalidInput(`the archive does not verify: ${wrong.join("; ")}. A chain keyed under a different integrity key reads as broken.`);
  if (!r.sealed) {
    if (allowUnverified) return false;
    throw invalidInput("this archive comes from a bank that was not sealed, so some facts have nothing to check them by: seal the source bank and export again, or pass allowUnverified: true");
  }
  return true;
}

/**
 * Load an archive into an EMPTY bank (created if missing). A bank that already
 * holds memory is refused — merging two memories is curation, not transfer.
 */
export async function importBank(
  pool: SqlPool,
  scope: MemoryScope,
  embed: (texts: string[]) => Promise<number[][]>,
  archive: unknown,
  chain: Chain,
  opts: ImportOptions = {},
): Promise<ImportResult> {
  assertScope(scope);
  const a = validate(archive);
  // Before anything else, the embedder included: an archive that fails its check costs nothing.
  const verified = checkArchive(a, chain, opts.allowUnverified === true);
  const units = (a.tables.memory_units ?? []) as Record<string, unknown>[];
  const pages = (a.tables.memory_mental_models ?? []) as Record<string, unknown>[];

  // Embeddings first, outside the transaction (a slow embedder must not hold locks).
  const entityName = new Map(((a.tables.memory_entities ?? []) as Record<string, unknown>[]).map((e) => [e["id"], String(e["canonical_name"])]));
  const namesOf = new Map<unknown, string[]>();
  for (const ue of (a.tables.memory_unit_entities ?? []) as Record<string, unknown>[]) {
    const n = entityName.get(ue["entity_id"]);
    if (n) namesOf.set(ue["unit_id"], [...(namesOf.get(ue["unit_id"]) ?? []), n]);
  }
  const at = (v: unknown) => (typeof v === "string" ? new Date(v) : null);
  const unitTexts = units.map((u) =>
    u["fact_type"] === "observation"
      ? String(u["text"])
      : embeddingText({ text: String(u["text"]), occurredStart: at(u["occurred_start"]), occurredEnd: at(u["occurred_end"]), mentionedAt: at(u["mentioned_at"]) }, namesOf.get(u["id"]) ?? []),
  );
  const pageTexts = pages.map((m) => `${String(m["name"])} ${String(m["content"] ?? "")}`.trim());
  const vectors = [...unitTexts, ...pageTexts].length ? await embed([...unitTexts, ...pageTexts]) : [];
  if (vectors.length !== unitTexts.length + pageTexts.length) throw new Error(`embedder returned ${vectors.length} vectors for ${unitTexts.length + pageTexts.length} texts`);

  return withScope(pool, scope, SYSTEM, async (tx) => {
    await tx.query(
      `INSERT INTO memory.memory_banks (tenant_id, bank_id, name, mission, disposition, config) VALUES ($1, $2, $3, $4, coalesce($5::jsonb, '{"skepticism":3,"literalism":3,"empathy":3}'::jsonb), coalesce($6::jsonb, '{}'::jsonb))
       ON CONFLICT (tenant_id, bank_id) DO NOTHING`,
      [scope.tenantId, scope.bankId, a.bank?.name ?? null, a.bank?.mission ?? null, a.bank?.disposition ? JSON.stringify(a.bank.disposition) : null, a.bank?.config ? JSON.stringify(a.bank.config) : null],
    );
    const busy = await tx.query(`SELECT 1 FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 LIMIT 1`, [scope.tenantId, scope.bankId]);
    if (busy.rows.length) throw conflict("the target bank already holds memory; import only into an empty bank");

    const counts: Record<string, number> = {};
    for (const t of ARCHIVE_TABLES) {
      const rows = (a.tables[t] ?? []) as Record<string, unknown>[];
      await insertRows(tx, scope, t, rows);
      counts[t] = rows.length;
    }
    for (const [i, u] of units.entries()) {
      await tx.query(`UPDATE memory.memory_units SET embedding = $4::vector WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [scope.tenantId, scope.bankId, u["id"], vectorLiteral(vectors[i]!)]);
    }
    // The imported facts start this bank's chain as they arrived (PR 4 checks the source's chain first).
    await chainInserted(tx, scope, chain, units.filter((u) => u["fact_type"] !== "observation").map((u) => String(u["id"])));
    for (const [i, m] of pages.entries()) {
      await tx.query(`UPDATE memory.memory_mental_models SET embedding = $4::vector WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [
        scope.tenantId,
        scope.bankId,
        m["id"],
        vectorLiteral(vectors[units.length + i]!),
      ]);
    }
    await writeAuditRow(tx, scope, {
      action: "memory.import",
      actorUserId: opts.by ?? null,
      visibility: { level: "tenant" },
      request: { source: a.source, exportedAt: a.exportedAt, ...(verified ? {} : { allowUnverified: true }) },
      response: { rows: counts, verified },
    });
    return { rows: counts, reembedded: { units: units.length, pages: pages.length }, verified };
  }, { history: true });
}
