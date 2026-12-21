import type { Tx } from "../db";
import { uuidv7 } from "../ids";
import type { MemoryScope } from "../scope";
import { gestaltRatio } from "../similarity/gestalt";
import { clusterNames, wordsCompatible } from "../similarity/names";
import { trigrams, trigramSimilarity } from "../similarity/trigram";

/**
 * Entity resolution (spec/retain.md §11): map every name a fact mentions to
 * one entity row in the bank, reusing an existing entity when the evidence
 * says it is the same thing ("Jon Smith" ≈ "Jonathan Smith" who keeps
 * appearing with the same people) and creating one otherwise.
 *
 * Entities are names only — they carry no facts — so sharing one across
 * visibility levels reveals nothing; the facts attached to it keep their own
 * visibility.
 */

export interface Mention {
  name: string;
  /** False: take the caller's name literally — reuse only on case-insensitive equality. */
  resolve: boolean;
  /** `key:value` taxonomy labels match exactly and are never merged fuzzily. */
  label: boolean;
  /** The other names on the same fact. */
  nearby: string[];
  /** The fact's date (start, else mentioned). */
  date: Date | null;
}

const MERGE_FLOOR = 0.3;
const PROBE_LIMIT = 200;
const REUSE_AT = 0.6;
const MAX_NAME = 512;

interface Candidate {
  id: string;
  canonical_name: string;
  last_seen: Date | string;
}

/** Clean and dedupe a fact's names (§11.1). The stricter `resolve` flag wins on a clash. */
export function normaliseNames(names: { name: string; resolve: boolean }[]): { name: string; resolve: boolean }[] {
  const byLower = new Map<string, { name: string; resolve: boolean }>();
  for (const n of names) {
    const name = n.name.replace(/\s+/g, " ").trim();
    if (!name || [...name].length > MAX_NAME) continue;
    const key = name.toLowerCase();
    const prev = byLower.get(key);
    byLower.set(key, prev ? { name: prev.name, resolve: prev.resolve && n.resolve } : { name, resolve: n.resolve });
  }
  return [...byLower.values()];
}

/** Score one candidate for one mention (§11.4). */
export function scoreCandidate(
  mention: Mention,
  candidate: { name: string; lastSeen: Date | null },
  cooccurring: ReadonlySet<string>,
  degree: (name: string) => number,
): number {
  const a = mention.name.toLowerCase();
  const b = candidate.name.toLowerCase();
  const ta = trigrams(a);
  const tb = trigrams(b);
  if (ta.size === tb.size && [...ta].every((t) => tb.has(t))) return 1;

  const r = gestaltRatio(a, b);
  let c = 0;
  if (mention.nearby.length > 0) {
    for (const n of mention.nearby) {
      if (cooccurring.has(n.toLowerCase())) c += 1 / Math.sqrt(Math.max(degree(n.toLowerCase()), 1));
    }
    c /= mention.nearby.length;
  }
  let t = 0;
  if (candidate.lastSeen && mention.date) {
    const days = Math.abs(candidate.lastSeen.getTime() - mention.date.getTime()) / 86_400_000;
    if (days < 7) t = 1 - days / 7;
  }
  return 0.5 * r + 0.3 * c + 0.2 * t;
}

/**
 * Resolve every mention to an entity id, creating what does not exist.
 * Returns a map from lowercased mention name to entity id.
 */
export async function resolveEntities(tx: Tx, scope: MemoryScope, mentions: readonly Mention[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (mentions.length === 0) return out;
  const base = [scope.tenantId, scope.bankId];

  // Exact matches first — labels and literal names only ever match exactly,
  // and an exact hit is the cheapest answer for everything else too.
  const lowers = [...new Set(mentions.map((m) => m.name.toLowerCase()))];
  const exact = await tx.query<{ id: string; lname: string }>(
    `SELECT id, lower(canonical_name) AS lname FROM memory.memory_entities
      WHERE tenant_id = $1 AND bank_id = $2 AND lower(canonical_name) = ANY ($3::text[])`,
    [...base, lowers],
  );
  for (const r of exact.rows) out.set(r.lname, r.id);

  const fuzzy = mentions.filter((m) => m.resolve && !m.label && !out.has(m.name.toLowerCase()));
  const fuzzyNames = [...new Set(fuzzy.map((m) => m.name.toLowerCase()))];
  if (fuzzyNames.length > 0) {
    await tx.query(`SELECT set_config('pg_trgm.similarity_threshold', $1, true)`, [String(MERGE_FLOOR)]);
    const probe = await tx.query<Candidate & { q: string }>(
      `SELECT q.name AS q, e.id, e.canonical_name, e.last_seen
         FROM unnest($3::text[]) AS q(name)
         CROSS JOIN LATERAL (
           SELECT id, canonical_name, last_seen FROM memory.memory_entities
            WHERE tenant_id = $1 AND bank_id = $2 AND entity_kind <> 'label'
              AND lower(canonical_name) % q.name
            ORDER BY similarity(lower(canonical_name), q.name) DESC
            LIMIT ${PROBE_LIMIT}) e`,
      [...base, fuzzyNames],
    );
    const byName = new Map<string, Candidate[]>();
    for (const r of probe.rows) byName.set(r.q, [...(byName.get(r.q) ?? []), r]);

    // Co-occurrence context: which existing names each candidate has appeared with.
    const candidateIds = [...new Set(probe.rows.map((r) => r.id))];
    const coRows = candidateIds.length
      ? await tx.query<{ a: string; b: string; aname: string; bname: string }>(
          `SELECT c.entity_id_1 AS a, c.entity_id_2 AS b, lower(e1.canonical_name) AS aname, lower(e2.canonical_name) AS bname
             FROM memory.memory_entity_cooccurrences c
             JOIN memory.memory_entities e1 ON e1.tenant_id = c.tenant_id AND e1.bank_id = c.bank_id AND e1.id = c.entity_id_1
             JOIN memory.memory_entities e2 ON e2.tenant_id = c.tenant_id AND e2.bank_id = c.bank_id AND e2.id = c.entity_id_2
            WHERE c.tenant_id = $1 AND c.bank_id = $2 AND (c.entity_id_1 = ANY ($3::uuid[]) OR c.entity_id_2 = ANY ($3::uuid[]))`,
          [...base, candidateIds],
        )
      : { rows: [] };
    const partners = new Map<string, Set<string>>();
    const degreeOf = new Map<string, number>();
    for (const r of coRows.rows) {
      partners.set(r.a, (partners.get(r.a) ?? new Set()).add(r.bname));
      partners.set(r.b, (partners.get(r.b) ?? new Set()).add(r.aname));
      degreeOf.set(r.aname, (degreeOf.get(r.aname) ?? 0) + 1);
      degreeOf.set(r.bname, (degreeOf.get(r.bname) ?? 0) + 1);
    }

    for (const m of fuzzy) {
      const key = m.name.toLowerCase();
      if (out.has(key)) continue;
      let best: { id: string; score: number } | null = null;
      for (const c of byName.get(key) ?? []) {
        if (trigramSimilarity(key, c.canonical_name.toLowerCase()) < MERGE_FLOOR) continue;
        if (!wordsCompatible(key, c.canonical_name.toLowerCase())) continue;
        const score = scoreCandidate(
          m,
          { name: c.canonical_name, lastSeen: c.last_seen ? new Date(c.last_seen) : null },
          partners.get(c.id) ?? new Set(),
          (n) => degreeOf.get(n) ?? 0,
        );
        if (!best || score > best.score) best = { id: c.id, score };
      }
      if (best && Math.round(best.score * 1e6) / 1e6 >= REUSE_AT) out.set(key, best.id);
    }
  }

  // Everything still unmatched is new. Cluster near-identical new names first,
  // so "Acme Plumbing" and "ACME plumbing co" in one batch become one entity.
  const fresh = mentions.filter((m) => !out.has(m.name.toLowerCase()));
  const counts = new Map<string, { name: string; mentions: number; label: boolean; resolve: boolean; date: Date | null }>();
  for (const m of fresh) {
    const key = m.name.toLowerCase();
    const prev = counts.get(key);
    const date = prev?.date && m.date ? (prev.date < m.date ? prev.date : m.date) : (prev?.date ?? m.date);
    counts.set(key, { name: prev?.name ?? m.name, mentions: (prev?.mentions ?? 0) + 1, label: m.label, resolve: m.resolve, date });
  }
  const clusterable = [...counts.values()].filter((c) => c.resolve && !c.label);
  const clusters = clusterNames(clusterable.map((c) => ({ name: c.name, mentions: c.mentions })));
  const groups: { canonical: string; members: string[]; label: boolean; date: Date | null }[] = clusters.map((names) => ({
    canonical: names[0]!,
    members: names,
    label: false,
    date: names.map((n) => counts.get(n.toLowerCase())?.date ?? null).reduce<Date | null>((a, d) => (!a || (d && d < a) ? d : a), null),
  }));
  for (const c of counts.values()) {
    if (!c.resolve || c.label) groups.push({ canonical: c.name, members: [c.name], label: c.label, date: c.date });
  }

  for (const g of groups) {
    const { rows } = await tx.query<{ id: string }>(
      `WITH ins AS (
         INSERT INTO memory.memory_entities (tenant_id, bank_id, id, canonical_name, entity_kind, first_seen, last_seen, mention_count)
         VALUES ($1, $2, $3, $4, $5, coalesce($6, now()), coalesce($6, now()), 0)
         ON CONFLICT (tenant_id, bank_id, lower(canonical_name)) DO NOTHING
         RETURNING id)
       SELECT id FROM ins
       UNION ALL
       SELECT id FROM memory.memory_entities WHERE tenant_id = $1 AND bank_id = $2 AND lower(canonical_name) = lower($4)
       LIMIT 1`,
      [...base, uuidv7(), g.canonical, g.label ? "label" : "regular", g.date],
    );
    for (const member of g.members) out.set(member.toLowerCase(), rows[0]!.id);
  }
  return out;
}

/**
 * After the facts are written: bump mention counts and last-seen, and record
 * which entities appeared on the same fact (§11.6). Sorted keys keep lock
 * order stable across concurrent retains.
 */
export async function recordEntityStats(
  tx: Tx,
  scope: MemoryScope,
  facts: readonly { entityIds: readonly string[]; date: Date | null }[],
): Promise<void> {
  const mentions = new Map<string, { n: number; last: Date | null }>();
  const pairs = new Map<string, { a: string; b: string; n: number; last: Date | null }>();
  const later = (x: Date | null, y: Date | null) => (!x ? y : !y ? x : x > y ? x : y);
  for (const f of facts) {
    const ids = [...new Set(f.entityIds)].sort();
    for (const id of ids) {
      const m = mentions.get(id);
      mentions.set(id, { n: (m?.n ?? 0) + 1, last: later(m?.last ?? null, f.date) });
    }
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const key = `${ids[i]}|${ids[j]}`;
        const p = pairs.get(key);
        pairs.set(key, { a: ids[i]!, b: ids[j]!, n: (p?.n ?? 0) + 1, last: later(p?.last ?? null, f.date) });
      }
    }
  }
  for (const [id, m] of [...mentions].sort(([a], [b]) => a.localeCompare(b))) {
    await tx.query(
      `UPDATE memory.memory_entities SET mention_count = mention_count + $4, last_seen = greatest(last_seen, coalesce($5, last_seen))
        WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`,
      [scope.tenantId, scope.bankId, id, m.n, m.last],
    );
  }
  for (const p of [...pairs.values()].sort((x, y) => `${x.a}${x.b}`.localeCompare(`${y.a}${y.b}`))) {
    await tx.query(
      `INSERT INTO memory.memory_entity_cooccurrences (tenant_id, bank_id, entity_id_1, entity_id_2, cooccurrence_count, last_cooccurred)
       VALUES ($1, $2, $3, $4, $5, coalesce($6, now()))
       ON CONFLICT (tenant_id, bank_id, entity_id_1, entity_id_2) DO UPDATE
         SET cooccurrence_count = memory_entity_cooccurrences.cooccurrence_count + EXCLUDED.cooccurrence_count,
             last_cooccurred = greatest(memory_entity_cooccurrences.last_cooccurred, EXCLUDED.last_cooccurred)`,
      [scope.tenantId, scope.bankId, p.a, p.b, p.n, p.last],
    );
  }
}
