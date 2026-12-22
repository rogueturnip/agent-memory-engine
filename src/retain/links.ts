import type { Tx } from "../db";
import type { MemoryScope } from "../scope";

/**
 * Links between facts (spec/retain.md §13). Recall's graph and temporal arms
 * walk these edges; nothing else does.
 */

export interface LinkRow {
  from: string;
  to: string;
  type: "temporal" | "semantic" | "caused_by";
  weight: number;
}

export interface DatedUnit {
  id: string;
  factType: string;
  date: Date | null;
}

const WINDOW_HOURS = 24;
const NEIGHBOURS = 20;
const SEMANTIC_MIN = 0.7;
const SEMANTIC_TOP = 20;

const temporalWeight = (a: Date, b: Date) => Math.max(0.3, 1 - Math.abs(a.getTime() - b.getTime()) / 3_600_000 / WINDOW_HOURS);

/** Temporal links for a batch of new units: to existing neighbours, within the batch, capped per unit. */
export async function temporalLinks(tx: Tx, scope: MemoryScope, units: readonly DatedUnit[]): Promise<LinkRow[]> {
  const dated = units.filter((u): u is DatedUnit & { date: Date } => u.date !== null);
  const batchIds = units.map((u) => u.id);
  const links: LinkRow[] = [];

  // One round trip per slice: each unit's nearest earlier and later neighbours, outside the batch.
  for (const slice of slices(dated)) {
    const { rows } = await tx.query<{ uid: string; id: string; d: Date | string }>(
      `SELECT q.uid, n.id, n.d
         FROM unnest($3::uuid[], $4::text[], $5::timestamptz[]) AS q(uid, ft, at)
         CROSS JOIN LATERAL (
           (SELECT id, coalesce(occurred_start, mentioned_at) AS d FROM memory.memory_units
             WHERE tenant_id = $1 AND bank_id = $2 AND fact_type = q.ft AND NOT (id = ANY ($6::uuid[]))
               AND coalesce(occurred_start, mentioned_at) <= q.at
             ORDER BY coalesce(occurred_start, mentioned_at) DESC LIMIT ${NEIGHBOURS})
           UNION ALL
           (SELECT id, coalesce(occurred_start, mentioned_at) AS d FROM memory.memory_units
             WHERE tenant_id = $1 AND bank_id = $2 AND fact_type = q.ft AND NOT (id = ANY ($6::uuid[]))
               AND coalesce(occurred_start, mentioned_at) > q.at
             ORDER BY coalesce(occurred_start, mentioned_at) ASC LIMIT ${NEIGHBOURS})
         ) n`,
      [scope.tenantId, scope.bankId, slice.map((u) => u.id), slice.map((u) => u.factType), slice.map((u) => u.date), batchIds],
    );
    const byUnit = new Map<string, { id: string; d: Date }[]>();
    for (const r of rows) byUnit.set(r.uid, [...(byUnit.get(r.uid) ?? []), { id: r.id, d: new Date(r.d) }]);
    for (const u of slice) {
      const nearest = (byUnit.get(u.id) ?? [])
        .sort((a, b) => Math.abs(a.d.getTime() - u.date.getTime()) - Math.abs(b.d.getTime() - u.date.getTime()))
        .slice(0, NEIGHBOURS);
      for (const n of nearest) links.push({ from: u.id, to: n.id, type: "temporal", weight: temporalWeight(u.date, n.d) });
    }
  }

  // Within the batch: each unit to the following same-type units inside the window, both ways.
  const byType = new Map<string, (DatedUnit & { date: Date })[]>();
  for (const u of dated) byType.set(u.factType, [...(byType.get(u.factType) ?? []), u]);
  for (const group of byType.values()) {
    group.sort((a, b) => a.date.getTime() - b.date.getTime());
    for (let i = 0; i < group.length; i++) {
      let added = 0;
      for (let j = i + 1; j < group.length && added < NEIGHBOURS; j++) {
        const a = group[i]!;
        const b = group[j]!;
        if ((b.date.getTime() - a.date.getTime()) / 3_600_000 > WINDOW_HOURS) break;
        const w = temporalWeight(a.date, b.date);
        links.push({ from: a.id, to: b.id, type: "temporal", weight: w }, { from: b.id, to: a.id, type: "temporal", weight: w });
        added++;
      }
    }
  }

  // Each unit keeps only its heaviest temporal links.
  const byFrom = new Map<string, LinkRow[]>();
  for (const l of links) byFrom.set(l.from, [...(byFrom.get(l.from) ?? []), l]);
  return [...byFrom.values()].flatMap((ls) => ls.sort((a, b) => b.weight - a.weight).slice(0, NEIGHBOURS));
}

/** `caused_by` edges from the extraction's own indices (already batch-global). */
export function causalLinks(units: readonly { id: string; causedBy: readonly number[] }[]): LinkRow[] {
  const out: LinkRow[] = [];
  units.forEach((u, i) => {
    for (const t of u.causedBy) {
      const target = units[t];
      if (target && t !== i) out.push({ from: u.id, to: target.id, type: "caused_by", weight: 1 });
    }
  });
  return out;
}

/**
 * Semantic links for new units, after they are written: each to its nearest
 * same-type neighbours in the bank above the similarity floor. Never to itself.
 */
export async function semanticLinks(tx: Tx, scope: MemoryScope, units: readonly { id: string; factType: string; embedding: readonly number[] }[]): Promise<LinkRow[]> {
  const out: LinkRow[] = [];
  // Iterative scan, as recall uses: in a database shared by many tenants the index's nearest
  // rows are mostly other tenants', and without it a small tenant's facts found few neighbours.
  await tx.query(`SET LOCAL hnsw.ef_search = 60`);
  await tx.query(`SET LOCAL hnsw.iterative_scan = strict_order`);
  await tx.query(`SET LOCAL hnsw.max_scan_tuples = 4000`);
  // pgvector prices its HNSW scan above reading and sorting a mid-sized bank, so Postgres read
  // the whole bank for every lookup (20–100 ms each at 12,000 facts; 5 ms on the index). With
  // sequential scans and sorts off, the HNSW index is the only plan that returns rows in
  // distance order. This transaction runs only these lookups.
  await tx.query(`SET LOCAL enable_seqscan = off`);
  await tx.query(`SET LOCAL enable_sort = off`);
  // One query per unit, with the type written into the SQL (from this fixed list only): the
  // HNSW indexes are partial, one per type, and a type passed as a value cannot select one.
  // Not batched: Postgres orders by an index only against a constant, so a LATERAL join over
  // many query vectors read every row of the bank instead.
  for (const type of INDEXED_TYPES) {
    for (const u of units.filter((x) => x.factType === type)) {
      const { rows } = await tx.query<{ id: string; sim: number }>(
        `SELECT id, 1 - (embedding <=> $3::vector) AS sim FROM memory.memory_units
          WHERE tenant_id = $1 AND bank_id = $2 AND fact_type = '${type}' AND id <> $4 AND embedding IS NOT NULL
          ORDER BY embedding <=> $3::vector LIMIT ${SEMANTIC_TOP}`,
        [scope.tenantId, scope.bankId, JSON.stringify(u.embedding), u.id],
      );
      collect(rows.map((r) => ({ uid: u.id, id: r.id, sim: r.sim })));
    }
  }
  return out;

  function collect(rows: { uid: string; id: string; sim: number }[]) {
    for (const r of rows) {
      const sim = Number(r.sim);
      if (Number.isFinite(sim) && sim >= SEMANTIC_MIN) out.push({ from: r.uid, to: r.id, type: "semantic", weight: Math.min(1, Math.max(0, sim)) });
    }
  }
}

/** The fact types with an HNSW index of their own (migrations/baseline.ts). */
const INDEXED_TYPES = ["world", "experience", "observation"] as const;

/** Batches small enough to keep one statement's parameters (embeddings included) modest. */
function slices<T>(xs: readonly T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

/** Insert links de-duplicated, in a stable order (lock ordering across concurrent writers). */
export async function writeLinks(tx: Tx, scope: MemoryScope, links: readonly LinkRow[]): Promise<void> {
  const unique = new Map<string, LinkRow>();
  for (const l of links) {
    if (l.from === l.to) continue;
    const key = `${l.from}|${l.to}|${l.type}`;
    const prev = unique.get(key);
    if (!prev || prev.weight < l.weight) unique.set(key, l);
  }
  const sorted = [...unique.values()].sort((a, b) => {
    const ka = [a.from < a.to ? a.from : a.to, a.from < a.to ? a.to : a.from, a.type].join("|");
    const kb = [b.from < b.to ? b.from : b.to, b.from < b.to ? b.to : b.from, b.type].join("|");
    return ka.localeCompare(kb);
  });
  if (sorted.length === 0) return;
  await tx.query(
    `INSERT INTO memory.memory_links (tenant_id, bank_id, from_unit_id, to_unit_id, link_type, weight)
     SELECT $1, $2, f, t, ty, w FROM unnest($3::uuid[], $4::uuid[], $5::text[], $6::float8[]) AS x(f, t, ty, w)
     ON CONFLICT (tenant_id, bank_id, from_unit_id, to_unit_id, link_type) DO UPDATE SET weight = greatest(memory_links.weight, EXCLUDED.weight)`,
    [scope.tenantId, scope.bankId, sorted.map((l) => l.from), sorted.map((l) => l.to), sorted.map((l) => l.type), sorted.map((l) => l.weight)],
  );
}
