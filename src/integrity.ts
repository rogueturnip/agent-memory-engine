import { createHash, createHmac } from "node:crypto";
import { withScope, type SqlPool, type Tx } from "./db";
import { SYSTEM, type MemoryScope } from "./scope";
import { withHistory } from "./supersession";

/**
 * The hash chain (issue #7, migration 12): every fact's life, written down so a change made
 * around the engine shows.
 *
 * Facts are append-only, and the database refuses any edit (migration 11), but a superuser can
 * turn a trigger off. The chain makes that detectable. Each bank's chain records, in order, each
 * fact as it was written (`insert`), each status change (`status`) and each fact forgotten
 * (`tombstone`). An entry's `hash` covers the one before it, so an entry cannot be changed,
 * removed or slipped in without breaking every hash after it. `verify` replays the chain against
 * the facts as they are now.
 *
 * The chain holds ids and hashes, never words: forgetting a fact leaves its tombstone and nothing
 * of what it said.
 *
 * With `integrity: { key }`, every hash is an HMAC-SHA-256 under a key only the host holds, so
 * even someone who can write the database cannot forge an entry that verifies. Without one it is
 * SHA-256: tampering still shows, unless the tamperer rewrites the whole chain after it (keep
 * `verify`'s `head` somewhere else to catch that too). The package never stores the key, and
 * reads it only from the engine options.
 */

export interface IntegrityOptions {
  /** HMAC key. Hold it outside the database: anyone with it can forge entries that verify. */
  key?: string | Uint8Array;
}

export interface Chain {
  readonly keyed: boolean;
  /** SHA-256, or HMAC-SHA-256 when keyed. */
  digest(data: string): string;
}

export function createChain(opts: IntegrityOptions = {}): Chain {
  const key = opts.key;
  if (key !== undefined && (typeof key === "string" ? key.length === 0 : key.byteLength === 0)) throw new Error("integrity.key must not be empty");
  return {
    keyed: key !== undefined,
    digest: (data) => (key === undefined ? sha256(data) : createHmac("sha256", key).update(data).digest("hex")),
  };
}

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

/**
 * The columns that say what a fact is: exactly the ones the append-only trigger fixes. The vector,
 * the source chunk and consolidation's bookkeeping are left out; they may change.
 */
const FIXED = [
  "id",
  "tenant_id",
  "bank_id",
  "text",
  "context",
  "event_date",
  "occurred_start",
  "occurred_end",
  "mentioned_at",
  "fact_type",
  "document_id",
  "tags",
  "metadata",
  "produced_by",
  "tally",
  "attachment_ids",
  "expires_at",
  "visibility",
  "audience",
  "owner_user_id",
  "created_at",
] as const;

type FactRow = Record<(typeof FIXED)[number], unknown> & { status: string; inferred: boolean };

const TIMES = new Set<string>(["event_date", "occurred_start", "occurred_end", "mentioned_at", "expires_at", "created_at"]);
const utc = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/**
 * One stable text for a row: fixed key order, sorted object keys, times in UTC to the millisecond.
 * A fact marked inferred (migration 15) carries the mark at the end. One that is not reads exactly
 * as every fact did before the mark existed, so their chains still verify.
 */
export function canonical(row: Record<string, unknown>): string {
  const norm = (v: unknown): unknown => {
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])]));
    return v ?? null;
  };
  const fixed: [string, unknown][] = FIXED.map((c) => [c, norm(row[c])]);
  if (row["inferred"] === true) fixed.push(["inferred", true]);
  return JSON.stringify(fixed);
}

/** The facts (never observations) among `ids`, or all of the bank's, current and history alike. */
async function readFacts(tx: Tx, scope: MemoryScope, ids: readonly string[] | null): Promise<FactRow[]> {
  // Timestamps are read as UTC text to the millisecond, so no driver's date parsing touches a hash.
  const cols = FIXED.map((c) => (TIMES.has(c) ? `${utc(c)} AS ${c}` : c === "id" ? "id::text AS id" : c)).join(", ");
  const { rows } = await withHistory(tx, () =>
    tx.query<FactRow>(
      `SELECT ${cols}, inferred, status FROM memory.memory_units
        WHERE tenant_id = $1 AND bank_id = $2 AND fact_type <> 'observation' ${ids ? "AND id = ANY ($3::uuid[])" : ""}
        ORDER BY id`,
      ids ? [scope.tenantId, scope.bankId, [...ids]] : [scope.tenantId, scope.bankId],
    ),
  );
  return rows;
}

type Kind = "insert" | "status" | "tombstone";
interface Event {
  unitId: string;
  kind: Kind;
  contentHash: string;
}

const statusHash = (chain: Chain, id: string, status: string) => chain.digest(`${id}\n${status}`);
const link = (digest: (s: string) => string, prev: string, seq: number, e: Event, keyed: boolean, at: string) =>
  digest([prev, seq, e.kind, e.unitId, e.contentHash, keyed, at].join("\n"));

// Chain queries order by the column (c.seq), never its text alias: as text, "9" sorts after "10".

/** Append events to the bank's chain. One writer at a time per bank, so two writes cannot fork it. */
async function append(tx: Tx, scope: MemoryScope, chain: Chain, events: readonly Event[]): Promise<void> {
  if (events.length === 0) return;
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 7))`, [`memory_chain:${scope.tenantId}:${scope.bankId}`]);
  const { rows } = await tx.query<{ seq: string; hash: string }>(
    `SELECT c.seq::text AS seq, c.hash FROM memory.memory_chain c WHERE c.tenant_id = $1 AND c.bank_id = $2 ORDER BY c.seq DESC LIMIT 1`,
    [scope.tenantId, scope.bankId],
  );
  let seq = rows.length ? Number(rows[0]!.seq) : 0;
  let prev = rows[0]?.hash ?? "";
  const at = new Date().toISOString();
  const out: { seq: number; hash: string; e: Event }[] = [];
  for (const e of events) {
    seq++;
    prev = link(chain.digest, prev, seq, e, chain.keyed, at);
    out.push({ seq, hash: prev, e });
  }
  await tx.query(
    `INSERT INTO memory.memory_chain (tenant_id, bank_id, seq, unit_id, kind, content_hash, keyed, hash, at)
     SELECT $1, $2, s, u, k, c, $8, h, $9::timestamptz
       FROM unnest($3::bigint[], $4::uuid[], $5::text[], $6::text[], $7::text[]) AS x(s, u, k, c, h)`,
    [scope.tenantId, scope.bankId, out.map((o) => o.seq), out.map((o) => o.e.unitId), out.map((o) => o.e.kind), out.map((o) => o.e.contentHash), out.map((o) => o.hash), chain.keyed, at],
  );
}

/** Record facts just written: each as it is, and its status when it arrived as history. */
export async function chainInserted(tx: Tx, scope: MemoryScope, chain: Chain, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const facts = await readFacts(tx, scope, ids);
  await append(
    tx,
    scope,
    chain,
    facts.flatMap((f) => [
      { unitId: f.id as string, kind: "insert" as const, contentHash: chain.digest(canonical(f)) },
      ...(f.status === "active" ? [] : [{ unitId: f.id as string, kind: "status" as const, contentHash: statusHash(chain, f.id as string, f.status) }]),
    ]),
  );
}

/** Record facts that stopped being current. */
export async function chainStatus(tx: Tx, scope: MemoryScope, chain: Chain, ids: readonly string[], status: "superseded" | "retracted"): Promise<void> {
  await append(tx, scope, chain, ids.map((unitId) => ({ unitId, kind: "status", contentHash: statusHash(chain, unitId, status) })));
}

/** Record facts forgotten: each tombstone keeps the hash the fact was written with, and none of its words. */
export async function chainForgotten(tx: Tx, scope: MemoryScope, chain: Chain, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const { rows } = await tx.query<{ unit_id: string; content_hash: string }>(
    `SELECT DISTINCT ON (c.unit_id) c.unit_id::text AS unit_id, c.content_hash FROM memory.memory_chain c
      WHERE c.tenant_id = $1 AND c.bank_id = $2 AND c.kind = 'insert' AND c.unit_id = ANY ($3::uuid[])
      ORDER BY c.unit_id, c.seq DESC`,
    [scope.tenantId, scope.bankId, [...ids]],
  );
  const written = new Map(rows.map((r) => [r.unit_id, r.content_hash]));
  // A fact from before the bank was sealed has no entry: its tombstone says so.
  await append(tx, scope, chain, ids.map((unitId) => ({ unitId, kind: "tombstone", contentHash: written.get(unitId) ?? "unsealed" })));
}

export interface VerifyReport {
  /** Nothing is wrong: the bank is sealed, the chain is whole, and every fact is as recorded. */
  ok: boolean;
  /** False for a bank from before 0.3.0 until `integrity.seal` runs: its older facts are not chained yet. */
  sealed: boolean;
  entries: number;
  facts: number;
  /** The last entry. Keep it outside the database to catch a chain rewritten from some point on. */
  head: { seq: number; hash: string } | null;
  /** The first entry whose hash does not follow from the one before: the chain was edited there. */
  broken: number | null;
  /** Facts that differ from what was recorded: what they say, or their status. */
  changed: { id: string; what: "content" | "status" | "forgotten" }[];
  /** Facts recorded and gone, with no tombstone: deleted around the engine. */
  missing: string[];
  /** Facts with no entry in a sealed bank: written around the engine. */
  unchained: string[];
  /** Facts with no entry in a bank not sealed yet. */
  unsealed: number;
  /** Facts forgotten through the engine, and when. */
  forgotten: { id: string; at: string }[];
  /** The chain has keyed entries and this engine has no key, so they could not be checked. */
  needsKey: boolean;
}

interface Recorded {
  content: string;
  keyed: boolean;
  status: string;
  forgottenAt: string | null;
}

/** One chain entry as stored, and as an archive carries it. `at` is UTC text to the millisecond. */
export interface ChainEntry {
  seq: number;
  unit_id: string;
  kind: Kind;
  content_hash: string;
  keyed: boolean;
  hash: string;
  at: string;
}

/** Replay the bank's chain against its facts as they are now. Read-only. */
export async function verify(pool: SqlPool, scope: MemoryScope, chain: Chain): Promise<VerifyReport> {
  return withScope(pool, scope, SYSTEM, async (tx) => {
    const bank = await tx.query<{ integrity: string }>(`SELECT integrity FROM memory.memory_banks WHERE tenant_id = $1 AND bank_id = $2`, [scope.tenantId, scope.bankId]);
    const entries = await readChain(tx, scope);
    const facts = await readFacts(tx, scope, null);
    return replay(chain, entries, facts, bank.rows[0]?.integrity !== "unsealed");
  });
}

/** The bank's chain, in order. */
export async function readChain(tx: Tx, scope: MemoryScope): Promise<ChainEntry[]> {
  const { rows } = await tx.query<Omit<ChainEntry, "seq"> & { seq: string }>(
    `SELECT c.seq::text AS seq, c.unit_id::text AS unit_id, c.kind, c.content_hash, c.keyed, c.hash, ${utc("c.at")} AS at
       FROM memory.memory_chain c WHERE c.tenant_id = $1 AND c.bank_id = $2 ORDER BY c.seq`,
    [scope.tenantId, scope.bankId],
  );
  return rows.map((r) => ({ ...r, seq: Number(r.seq) }));
}

/**
 * Check an exported bank before it is imported: the same replay `verify` runs, over the
 * archive's own chain and facts. `facts` are the archive's fact rows (never observations) with
 * the source scope put back, since the hashes were taken where the facts were written.
 */
export function verifyRows(chain: Chain, entries: readonly ChainEntry[], facts: readonly Record<string, unknown>[], sealed: boolean): VerifyReport {
  const iso = (v: unknown) => (v === null || v === undefined ? null : new Date(String(v)).toISOString());
  const rows = facts.map((f) => {
    const r: Record<string, unknown> = { ...f };
    for (const c of TIMES) r[c] = iso(f[c]);
    return r as FactRow;
  });
  return replay(chain, entries.map((e) => ({ ...e, seq: Number(e.seq), at: new Date(e.at).toISOString() })), rows, sealed);
}

/** The one check: the chain must follow link by link, and every fact must be as it records. */
function replay(chain: Chain, entries: readonly ChainEntry[], facts: readonly FactRow[], sealed: boolean): VerifyReport {
  const plain = createChain();
  let broken: number | null = null;
  let needsKey = false;
  let sawKeyed = false;
  let prev = "";
  const recorded = new Map<string, Recorded>();
  entries.forEach((r, i) => {
    const e: Event = { unitId: r.unit_id, kind: r.kind, contentHash: r.content_hash };
    // An entry out of order, a keyed chain that drops back to plain hashes, or a hash that does
    // not follow from the one before: the chain was edited here.
    let follows = r.seq === i + 1 && !(sawKeyed && !r.keyed);
    if (r.keyed && !chain.keyed) needsKey = true;
    else follows &&= link(r.keyed ? chain.digest : plain.digest, prev, r.seq, e, r.keyed, r.at) === r.hash;
    if (!follows && broken === null) broken = r.seq;
    sawKeyed ||= r.keyed;
    prev = r.hash;

    const was = recorded.get(r.unit_id);
    if (r.kind === "insert") recorded.set(r.unit_id, { content: r.content_hash, keyed: r.keyed, status: "active", forgottenAt: null });
    else if (was && r.kind === "status") {
      const d = r.keyed ? chain.digest : plain.digest;
      was.status = ["superseded", "retracted"].find((st) => d(`${r.unit_id}\n${st}`) === r.content_hash) ?? "unknown";
    } else if (r.kind === "tombstone") recorded.set(r.unit_id, { ...(was ?? { content: r.content_hash, keyed: r.keyed, status: "active" }), forgottenAt: r.at });
  });

  const changed: VerifyReport["changed"] = [];
  const unchained: string[] = [];
  let unsealed = 0;
  const present = new Set<string>();
  for (const f of facts) {
    const id = f.id as string;
    present.add(id);
    const rec = recorded.get(id);
    if (!rec) {
      if (sealed) unchained.push(id);
      else unsealed++;
      continue;
    }
    if (rec.forgottenAt) {
      changed.push({ id, what: "forgotten" }); // forgotten, yet here again
      continue;
    }
    if (rec.keyed && !chain.keyed) continue; // needsKey says why it went unchecked
    if ((rec.keyed ? chain.digest : plain.digest)(canonical(f)) !== rec.content) changed.push({ id, what: "content" });
    else if (f.status !== rec.status) changed.push({ id, what: "status" });
  }
  const missing = [...recorded].filter(([id, r]) => !r.forgottenAt && !present.has(id)).map(([id]) => id);
  const forgotten = [...recorded].filter(([, r]) => r.forgottenAt).map(([id, r]) => ({ id, at: r.forgottenAt! }));
  const last = entries.at(-1);
  return {
    ok: sealed && broken === null && !needsKey && changed.length === 0 && missing.length === 0 && unchained.length === 0,
    sealed,
    entries: entries.length,
    facts: facts.length,
    head: last ? { seq: last.seq, hash: last.hash } : null,
    broken,
    changed,
    missing,
    unchained,
    unsealed,
    forgotten,
    needsKey,
  };
}

/**
 * Chain a bank's facts from before 0.3.0, once, and mark it sealed. Call it after migrating, for
 * each bank: until then `verify` reports those facts as unsealed. Run it when nothing has
 * tampered with the bank, since it records the facts as they are. Idempotent.
 */
export async function seal(pool: SqlPool, scope: MemoryScope, chain: Chain): Promise<{ sealed: number }> {
  return withScope(pool, scope, SYSTEM, async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 7))`, [`memory_chain:${scope.tenantId}:${scope.bankId}`]);
    const { rows } = await withHistory(tx, () =>
      tx.query<{ id: string }>(
        `SELECT u.id::text AS id FROM memory.memory_units u
          WHERE u.tenant_id = $1 AND u.bank_id = $2 AND u.fact_type <> 'observation'
            AND NOT EXISTS (SELECT 1 FROM memory.memory_chain c WHERE c.tenant_id = u.tenant_id AND c.bank_id = u.bank_id AND c.unit_id = u.id)
          ORDER BY u.id`,
        [scope.tenantId, scope.bankId],
      ),
    );
    const { rows: bank } = await tx.query<{ integrity: string }>(`SELECT integrity FROM memory.memory_banks WHERE tenant_id = $1 AND bank_id = $2`, [scope.tenantId, scope.bankId]);
    // In a sealed bank an unchained fact was written around the engine: sealing it would bless it.
    if (bank[0]?.integrity !== "unsealed") return { sealed: 0 };
    await chainInserted(tx, scope, chain, rows.map((r) => r.id));
    await tx.query(`UPDATE memory.memory_banks SET integrity = 'sealed' WHERE tenant_id = $1 AND bank_id = $2`, [scope.tenantId, scope.bankId]);
    return { sealed: rows.length };
  });
}
