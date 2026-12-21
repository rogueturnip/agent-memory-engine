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

  for (const u of dated) {
    const { rows } = await tx.query<{ id: string; d: Date | string }>(
      `(SELECT id, coalesce(occurred_start, mentioned_at) AS d FROM memory.memory_units
         WHERE tenant_id = $1 AND bank_id = $2 AND fact_type = $3 AND NOT (id = ANY ($5::uuid[]))
           AND coalesce(occurred_start, mentioned_at) <= $4
         ORDER BY coalesce(occurred_start, mentioned_at) DESC LIMIT ${NEIGHBOURS})
       UNION ALL
       (SELECT id, coalesce(occurred_start, mentioned_at) AS d FROM memory.memory_units
         WHERE tenant_id = $1 AND bank_id = $2 AND fact_type = $3 AND NOT (id = ANY ($5::uuid[]))
           AND coalesce(occurred_start, mentioned_at) > $4
         ORDER BY coalesce(occurred_start, mentioned_at) ASC LIMIT ${NEIGHBOURS})`,
      [scope.tenantId, scope.bankId, u.factType, u.date, batchIds],
    );
    const nearest = rows
      .map((r) => ({ id: r.id, d: new Date(r.d) }))
      .sort((a, b) => Math.abs(a.d.getTime() - u.date.getTime()) - Math.abs(b.d.getTime() - u.date.getTime()))
      .slice(0, NEIGHBOURS);
    for (const n of nearest) links.push({ from: u.id, to: n.id, type: "temporal", weight: temporalWeight(u.date, n.d) });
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
  await tx.query(`SET LOCAL hnsw.ef_search = 60`);
  for (const u of units) {
    const { rows } = await tx.query<{ id: string; sim: number }>(
      `SELECT id, 1 - (embedding <=> $4::vector) AS sim FROM memory.memory_units
        WHERE tenant_id = $1 AND bank_id = $2 AND fact_type = $3 AND id <> $5 AND embedding IS NOT NULL
        ORDER BY embedding <=> $4::vector LIMIT ${SEMANTIC_TOP}`,
      [scope.tenantId, scope.bankId, u.factType, JSON.stringify(u.embedding), u.id],
    );
    for (const r of rows) {
      const sim = Number(r.sim);
      if (Number.isFinite(sim) && sim >= SEMANTIC_MIN) out.push({ from: u.id, to: r.id, type: "semantic", weight: Math.min(1, Math.max(0, sim)) });
    }
  }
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
