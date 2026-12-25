import type { Agent } from "@mastra/core/agent";
import type { SqlPool, Tx } from "../db";
import { withScope } from "../db";
import { forbidden, invalidInput } from "../errors";
import { uuidv7 } from "../ids";
import { parseOrigin, sameOrigin, type MemoryOrigin } from "../origin";
import { SYSTEM, TENANT_VISIBLE, assertScope, assertVisibility, canSee, visibilityColumns, type Actor, type MemoryScope, type Visibility } from "../scope";
import type { SkillRegistry } from "../skills/registry";
import { chunkId, chunkText, sha256Hex } from "./chunking";
import { screen, type DefensePolicy } from "./defense";
import { normaliseNames, recordEntityStats, resolveEntities, type Mention } from "./entities";
import { extractChunk, sanitize, type ExtractedFact, type ExtractionUsage } from "./extract";
import { causalLinks, semanticLinks, temporalLinks, writeLinks } from "./links";
import { chainInserted, type Chain } from "../integrity";
import { supersede } from "../supersession";
import { retireObservationsCiting } from "../consolidation/cascade";
import { applyTakeBacks, type TakeBack } from "./corrections";

/**
 * RETAIN (spec/retain.md): turn items into chunks, facts, entities and links
 * inside one tenant's memory map.
 *
 * Every row written carries the item's VISIBILITY, and the caller may only retain at a level it could read back — a
 * member cannot file something as admins-only or as someone else's private
 * memory. The write itself then runs as the system actor, because linking a
 * new fact to its neighbours must see the whole map (links reveal nothing;
 * recall still filters every row by the viewer).
 */

export interface RetainItem {
  content: string;
  /** What this content is ("support chat", "meeting minutes"). */
  context?: string | null;
  /** When it happened. Absent = no timestamp, not "now". */
  eventDate?: Date | null;
  metadata?: Record<string, string | null | undefined>;
  /** Items sharing an id form one document; re-retaining a document replaces it. */
  documentId?: string;
  /** Names the caller already knows are involved (merged with extracted ones). */
  entities?: readonly { text: string }[];
  /** False: take the caller's entity names literally. */
  resolveEntities?: boolean;
  tags?: readonly string[];
  /** Who may see what comes of this item. Default: the whole tenant. */
  visibility?: Visibility;
  /** Force every fact's type. */
  factType?: "world" | "experience";
  /** Selects extraction skills: a `document` gets the critical-points overlay. */
  source?: "conversation" | "document" | "event";
  /**
   * Where this came from: a conversation (its thread, so the host can load it
   * whole), a document or external data. Recall and reflect hand it back. Every
   * item of one document shares it.
   */
  origin?: MemoryOrigin;
}

export interface RetainRequest {
  items: readonly RetainItem[];
  /**
   * `concise`: the extractor agent decides what is worth keeping.
   * `chunks`: no model at all — each chunk is stored as one fact with only the
   * caller's entities. Use it for structured events that are already one clean sentence.
   */
  mode?: "concise" | "chunks";
  /**
   * A document id that already exists: `replace` (default) re-retains it unless it is
   * unchanged; `keep` leaves it exactly as it is, whatever the new copy says. For
   * backfills, where the same item can arrive both live and replayed with a
   * different event time — that must not cost a second extraction.
   */
  ifExists?: "replace" | "keep";
  /**
   * `detect` (default): a fact that takes back something said before ("actually it's Denver, not
   * Boulder", "forget I said that") supersedes the stored fact it means, when one the caller can
   * see is plainly it (src/retain/corrections.ts). `off`: store what was said and nothing more.
   * Only `concise` mode detects: `chunks` mode runs no model.
   */
  corrections?: "detect" | "off";
}

export interface RetainResult {
  items: { factIds: string[]; blocked: boolean }[];
  usage: ExtractionUsage;
}

export interface RetainDeps {
  pool: SqlPool;
  extractor: Agent;
  embed(texts: string[]): Promise<number[][]>;
  skills: SkillRegistry;
  chunkSize: number;
  mission?: string | null;
  defense?: DefensePolicy;
  /** Chunks extracted at once. */
  concurrency?: number;
  /** Must equal the config the baseline was rendered with. Default "english". */
  textSearchConfig?: string;
  /** The bank's hash chain: every fact written is recorded in it, in the same transaction. */
  chain: Chain;
}

interface PreparedFact extends ExtractedFact {
  id: string;
  itemIndex: number;
  chunkIndex: number;
  mentionedAt: Date | null;
  callerEntities: { name: string; resolve: boolean }[];
  /** Batch-global indices. */
  causedByGlobal: number[];
}

const MONTH_YEAR = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const MONTH_DAY_YEAR = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/** The string that is embedded — richer than the stored text (§10). */
export function embeddingText(f: { text: string; occurredStart: Date | null; occurredEnd: Date | null; mentionedAt: Date | null }, entities: readonly string[]): string {
  let s = f.text;
  const start = f.occurredStart ?? f.mentionedAt;
  if (start) {
    const end = f.occurredEnd;
    s +=
      end && MONTH_YEAR.format(end) !== MONTH_YEAR.format(start)
        ? ` (happened from ${MONTH_YEAR.format(start)} to ${MONTH_YEAR.format(end)})`
        : ` (happened in ${MONTH_YEAR.format(start)})`;
  }
  if (entities.length > 0) s += ` [${entities.join(", ")}]`;
  return s;
}

/** Extra lexical terms for BM25: entity names and readable dates. */
export function textSignals(entities: readonly string[], start: Date | null, end: Date | null): string | null {
  const parts = [...entities];
  if (start) parts.push(MONTH_DAY_YEAR.format(start).replace(",", ""));
  if (end && (!start || end.getTime() !== start.getTime())) parts.push(MONTH_DAY_YEAR.format(end).replace(",", ""));
  return parts.length > 0 ? parts.join(" ") : null;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export async function retain(deps: RetainDeps, scope: MemoryScope, actor: Actor, request: RetainRequest): Promise<RetainResult> {
  assertScope(scope);
  if (request.items.length === 0) throw invalidInput("retain needs at least one item");
  const mode = request.mode ?? "concise";

  // 1. Visibility: the caller may only file what it could read back.
  const visibilities = request.items.map((i) => assertVisibility(i.visibility ?? TENANT_VISIBLE));
  visibilities.forEach((v, i) => {
    if (!canSee(actor, v)) throw forbidden(`item ${i}: cannot retain at a visibility the caller cannot see`);
  });
  const origins = request.items.map((i) => (i.origin === undefined || i.origin === null ? null : parseOrigin(i.origin)));

  // 2. Screening, before anything reaches a model or the database.
  const items = request.items.map((item, i) => {
    const content = sanitize(item.content);
    if (!deps.defense?.enabled) return { item, content, blocked: false, visibility: visibilities[i]! };
    const verdict = screen(content, deps.defense);
    return { item, content: verdict.text, blocked: verdict.action === "block", visibility: visibilities[i]! };
  });
  if (items.every((x) => x.blocked)) throw invalidInput("every item was blocked by the sensitive-data policy");

  // 3. Group by document. An item with no id is its own new document.
  const docs = new Map<string, number[]>();
  items.forEach((x, i) => {
    if (x.blocked) return;
    const id = x.item.documentId ?? uuidv7();
    docs.set(id, [...(docs.get(id) ?? []), i]);
  });

  const usage: ExtractionUsage = { inputTokens: 0, outputTokens: 0 };
  const factIds: string[][] = items.map(() => []);

  // Check every document before writing any.
  const plan = [...docs].map(([documentId, indices]) => {
    const vis = items[indices[0]!]!.visibility;
    if (indices.some((i) => JSON.stringify(items[i]!.visibility) !== JSON.stringify(vis))) {
      throw invalidInput(`document ${documentId}: every item of one document must share one visibility`);
    }
    const origin = origins[indices[0]!]!;
    if (indices.some((i) => { const o = origins[i]!; return origin === null ? o !== null : o === null || !sameOrigin(o, origin); })) {
      throw invalidInput(`document ${documentId}: every item of one document must share one origin`);
    }
    return { documentId, indices, vis, origin };
  });

  // Documents are written side by side (as concurrent retain jobs already are),
  // and the link passes run once for all of them after every write has committed,
  // so documents of one request link to each other too.
  const pending: PendingLinks[] = [];
  const takeBacks: (TakeBack & { said: string })[] = [];
  await inParallel(plan, DOCUMENT_CONCURRENCY, async ({ documentId, indices, vis, origin }) => {
    const out = await retainDocument(deps, scope, documentId, vis, origin, mode, indices.map((i) => ({ index: i, ...items[i]! })), usage, request.ifExists ?? "replace");
    for (const [i, ids] of out.factIds) factIds[i] = ids;
    if (out.links) pending.push(out.links);
    takeBacks.push(...out.takeBacks);
  });
  await writeDeferredLinks(deps, scope, pending);

  // 4. What was taken back: after every write, so the facts of this request are never candidates.
  if (takeBacks.length && request.corrections !== "off") {
    await applyTakeBacks(
      { pool: deps.pool, agent: deps.extractor, skills: deps.skills.resolve("corrector").preactivated, embed: deps.embed, textSearchConfig: deps.textSearchConfig ?? "english", chain: deps.chain },
      scope,
      actor,
      actor === SYSTEM ? null : actor.userId,
      takeBacks,
      new Set(factIds.flat()),
      usage,
    );
  }

  return { items: items.map((x, i) => ({ factIds: factIds[i]!, blocked: x.blocked })), usage };
}

/** Documents of one request written at once; each holds a pool connection while it writes. */
const DOCUMENT_CONCURRENCY = 4;

interface PendingLinks {
  dated: { id: string; factType: string; date: Date | null }[];
  embedded: { id: string; factType: string; embedding: number[] }[];
}

async function inParallel<T>(xs: readonly T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < xs.length) await fn(xs[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, xs.length) }, worker));
}

/** Temporal then semantic links for every fact the request wrote (§13.2), once all of it is committed. */
async function writeDeferredLinks(deps: RetainDeps, scope: MemoryScope, pending: readonly PendingLinks[]): Promise<void> {
  const dated = pending.flatMap((p) => p.dated);
  if (dated.length === 0) return;
  await withScope(deps.pool, scope, SYSTEM, async (tx) => writeLinks(tx, scope, await temporalLinks(tx, scope, dated)));
  await withScope(deps.pool, scope, SYSTEM, async (tx) => writeLinks(tx, scope, await semanticLinks(tx, scope, pending.flatMap((p) => p.embedded))));
}

async function retainDocument(
  deps: RetainDeps,
  scope: MemoryScope,
  documentId: string,
  visibility: Visibility,
  origin: MemoryOrigin | null,
  mode: "concise" | "chunks",
  parts: { index: number; item: RetainItem; content: string }[],
  usage: ExtractionUsage,
  ifExists: "replace" | "keep",
): Promise<{ factIds: Map<number, string[]>; links: PendingLinks | null; takeBacks: (TakeBack & { said: string })[] }> {
  const vis = visibilityColumns(visibility);
  const body = parts.map((p) => p.content).join("\n");
  const first = parts[0]!.item;
  const metadata = Object.fromEntries(Object.entries(first.metadata ?? {}).filter(([, v]) => typeof v === "string"));
  // Everything extraction reads, so an unchanged fingerprint means an unchanged result.
  const fingerprint = sha256Hex(
    JSON.stringify(parts.map((p) => [p.content, p.item.eventDate?.toISOString() ?? null, p.item.context ?? null, p.item.factType ?? null, p.item.entities ?? [], metadata])),
  );
  const retainParams = { mode, source: first.source ?? "conversation", fingerprint };

  if (ifExists === "keep" && parts.length === 1) {
    const existing = await withScope(deps.pool, scope, SYSTEM, async (tx) => {
      const { rows } = await tx.query<{ id: string | null }>(
        `SELECT u.id FROM memory.memory_documents d
           LEFT JOIN memory.memory_units u ON u.tenant_id = d.tenant_id AND u.bank_id = d.bank_id AND u.document_id = d.id
          WHERE d.tenant_id = $1 AND d.bank_id = $2 AND d.id = $3
          ORDER BY u.id`,
        [scope.tenantId, scope.bankId, documentId],
      );
      return rows.length ? rows.flatMap((r) => (r.id ? [r.id] : [])) : null;
    });
    if (existing) return { factIds: new Map([[parts[0]!.index, existing]]), links: null, takeBacks: [] };
  }

  // Spec §7 step 6: the same document, retained again with nothing changed, costs no
  // model call and keeps its facts (and their ids, links and observations) as they are.
  const unchanged = await withScope(deps.pool, scope, SYSTEM, async (tx) => {
    const { rows } = await tx.query<{ id: string | null }>(
      `SELECT u.id FROM memory.memory_documents d
         LEFT JOIN memory.memory_units u ON u.tenant_id = d.tenant_id AND u.bank_id = d.bank_id AND u.document_id = d.id
        WHERE d.tenant_id = $1 AND d.bank_id = $2 AND d.id = $3 AND d.content_hash = $4 AND d.retain_params = $5::jsonb
          AND d.tags = $6::text[] AND d.visibility = $7 AND d.audience IS NOT DISTINCT FROM $8 AND d.owner_user_id IS NOT DISTINCT FROM $9
        ORDER BY u.id`,
      [scope.tenantId, scope.bankId, documentId, sha256Hex(body), JSON.stringify(retainParams), [...(first.tags ?? [])], vis.visibility, vis.audience, vis.owner_user_id],
    );
    // No row: new or changed. One row with a null id: unchanged, and it yielded no facts.
    return rows.length ? rows.flatMap((r) => (r.id ? [r.id] : [])) : null;
  });
  if (parts.length === 1 && unchanged) {
    // Unchanged text keeps its facts; only a new origin is recorded.
    await withScope(deps.pool, scope, SYSTEM, (tx) =>
      tx.query(`UPDATE memory.memory_documents SET origin = $4::jsonb WHERE tenant_id = $1 AND bank_id = $2 AND id = $3 AND origin IS DISTINCT FROM $4::jsonb`, [
        scope.tenantId,
        scope.bankId,
        documentId,
        origin ? JSON.stringify(origin) : null,
      ]),
    );
    return { factIds: new Map([[parts[0]!.index, unchanged]]), links: null, takeBacks: [] };
  }

  // Chunk every part; chunk indices are global within the document.
  const chunks: { itemIndex: number; text: string; index: number; total: number }[] = [];
  for (const p of parts) {
    const pieces = chunkText(p.content, { maxChars: deps.chunkSize });
    pieces.forEach((text, k) => chunks.push({ itemIndex: p.index, text, index: k, total: pieces.length }));
  }
  const byItem = new Map(parts.map((p) => [p.index, p.item]));

  // Extract (or, in chunks mode, take each chunk as one fact).
  const perChunk = await mapLimit(chunks, deps.concurrency ?? 4, async (c) => {
    const item = byItem.get(c.itemIndex)!;
    if (mode === "chunks") {
      const fact: ExtractedFact = {
        text: c.text,
        factType: item.factType ?? "world",
        factKind: item.eventDate ? "event" : "conversation",
        occurredStart: item.eventDate ?? null,
        occurredEnd: item.eventDate ?? null,
        entities: [],
        causedBy: [],
        tally: null,
        // The host's own words, kept whole: nothing was concluded.
        inferred: false,
      };
      return [fact];
    }
    const skills = deps.skills.resolve("extractor", { source: item.source ?? "conversation", causal: true });
    const metadata = Object.fromEntries(Object.entries(item.metadata ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
    const { facts, usage: u } = await extractChunk(
      { agent: deps.extractor, skills: skills.preactivated },
      { chunk: c.text, index: c.index, total: c.total, eventDate: item.eventDate ?? null, context: item.context ?? null, metadata, mission: deps.mission ?? null },
    );
    usage.inputTokens += u.inputTokens;
    usage.outputTokens += u.outputTokens;
    return facts;
  });

  // Flatten, give ids, make causes batch-global, and offset when each fact was
  // said by 10 ms so their order is stable. Only the said-date moves: when it
  // happened stays exactly as extracted, because a month or a year is recognised
  // by its exact boundaries, and "April" 10 ms past midnight reads as April 1.
  const facts: PreparedFact[] = [];
  perChunk.forEach((list, ci) => {
    const base = facts.length;
    const item = byItem.get(chunks[ci]!.itemIndex)!;
    for (const f of list) {
      const i = facts.length;
      const shift = (d: Date | null) => (d ? new Date(d.getTime() + i * 10) : null);
      facts.push({
        ...f,
        factType: item.factType ?? f.factType,
        id: uuidv7(),
        itemIndex: chunks[ci]!.itemIndex,
        chunkIndex: ci,
        occurredStart: f.occurredStart,
        occurredEnd: f.occurredEnd,
        mentionedAt: shift(item.eventDate ?? null),
        callerEntities: (item.entities ?? []).map((e) => ({ name: e.text, resolve: item.resolveEntities ?? true })),
        causedByGlobal: f.causedBy.map((t) => base + t),
      });
    }
  });

  // Names per fact (extracted + caller), then the embedding text that mentions them.
  const names = facts.map((f) => normaliseNames([...f.entities.map((name) => ({ name, resolve: true })), ...f.callerEntities]));
  const vectors = facts.length ? await deps.embed(facts.map((f, i) => embeddingText(f, names[i]!.map((n) => n.name)))) : [];
  if (vectors.length !== facts.length) throw new Error(`embedder returned ${vectors.length} vectors for ${facts.length} facts`);

  await withScope(deps.pool, scope, SYSTEM, async (tx) => {
    await tx.query(
      `INSERT INTO memory.memory_banks (tenant_id, bank_id) VALUES ($1, $2) ON CONFLICT (tenant_id, bank_id) DO NOTHING`,
      [scope.tenantId, scope.bankId],
    );
    // A version sent again was said when its own items were: the earliest of their dates.
    const said = parts.map((p) => p.item.eventDate?.getTime()).filter((t): t is number => t !== undefined).sort((a, b) => a - b)[0];
    await replaceDocument(tx, scope, deps.chain, documentId, said === undefined ? null : new Date(said));
    await tx.query(
      `INSERT INTO memory.memory_documents (tenant_id, bank_id, id, original_text, content_hash, retain_params, metadata, tags, visibility, audience, owner_user_id, origin)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
       ON CONFLICT (tenant_id, bank_id, id) DO UPDATE SET
         original_text = EXCLUDED.original_text, content_hash = EXCLUDED.content_hash, retain_params = EXCLUDED.retain_params,
         metadata = EXCLUDED.metadata, tags = EXCLUDED.tags, visibility = EXCLUDED.visibility, audience = EXCLUDED.audience,
         owner_user_id = EXCLUDED.owner_user_id, origin = EXCLUDED.origin, updated_at = now()`,
      [
        scope.tenantId,
        scope.bankId,
        documentId,
        // Documents retain only their critical points; the full text already lives in the host's library.
        first.source === "document" ? null : body,
        sha256Hex(body),
        JSON.stringify(retainParams),
        JSON.stringify(metadata),
        [...(first.tags ?? [])],
        vis.visibility,
        vis.audience,
        vis.owner_user_id,
        origin ? JSON.stringify(origin) : null,
      ],
    );

    const chunkIds = chunks.map((_c, i) => chunkId(scope.bankId, documentId, i));
    for (const [i, c] of chunks.entries()) {
      await tx.query(
        `INSERT INTO memory.memory_chunks (tenant_id, bank_id, chunk_id, document_id, chunk_index, chunk_text, content_hash, visibility, audience, owner_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [scope.tenantId, scope.bankId, chunkIds[i], documentId, i, first.source === "document" ? "" : c.text, sha256Hex(c.text), vis.visibility, vis.audience, vis.owner_user_id],
      );
    }

    for (const [i, f] of facts.entries()) {
      const item = byItem.get(f.itemIndex)!;
      await tx.query(
        `INSERT INTO memory.memory_units (tenant_id, bank_id, id, document_id, chunk_id, text, embedding, context, event_date,
            occurred_start, occurred_end, mentioned_at, fact_type, tags, metadata, text_signals, produced_by, visibility, audience, owner_user_id, tally, inferred)
         VALUES ($1, $2, $3, $4, $5, $6, $7::vector, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
        [
          scope.tenantId,
          scope.bankId,
          f.id,
          documentId,
          chunkIds[f.chunkIndex],
          f.text,
          JSON.stringify(vectors[i]),
          item.context ?? null,
          f.occurredStart ?? f.mentionedAt,
          f.occurredStart,
          f.occurredEnd,
          f.mentionedAt,
          f.factType,
          [...(item.tags ?? [])],
          JSON.stringify(Object.fromEntries(Object.entries(item.metadata ?? {}).filter(([, v]) => typeof v === "string"))),
          textSignals(names[i]!.map((n) => n.name), f.occurredStart, f.occurredEnd),
          JSON.stringify(mode === "chunks" ? {} : deps.skills.resolve("extractor", { source: item.source ?? "conversation", causal: true }).producedBy),
          vis.visibility,
          vis.audience,
          vis.owner_user_id,
          // A host that files these as the assistant's words gets no tally: what it said was not done.
          f.tally && f.factType === "world" ? JSON.stringify(f.tally) : null,
          f.inferred === true,
        ],
      );
    }

    // Recorded in the bank's chain as written, in this transaction: a fact the chain does not hold shows in verify.
    await chainInserted(tx, scope, deps.chain, facts.map((f) => f.id));

    // Entities: resolve every mention, then post each fact's entities.
    const mentions: Mention[] = facts.flatMap((f, i) =>
      names[i]!.map((n) => ({
        name: n.name,
        resolve: n.resolve,
        label: false,
        nearby: names[i]!.filter((o) => o.name !== n.name).map((o) => o.name),
        date: f.occurredStart ?? f.mentionedAt,
      })),
    );
    const entityIds = await resolveEntities(tx, scope, mentions);
    const perFact = facts.map((f, i) => ({
      unitId: f.id,
      entityIds: [...new Set(names[i]!.map((n) => entityIds.get(n.name.toLowerCase())).filter((x): x is string => !!x))],
      date: f.occurredStart ?? f.mentionedAt,
    }));
    for (const p of perFact) {
      if (p.entityIds.length === 0) continue;
      await tx.query(
        `INSERT INTO memory.memory_unit_entities (tenant_id, bank_id, unit_id, entity_id)
         SELECT $1, $2, $3, e FROM unnest($4::uuid[]) AS e ON CONFLICT DO NOTHING`,
        [scope.tenantId, scope.bankId, p.unitId, p.entityIds],
      );
    }
    await recordEntityStats(tx, scope, perFact);

    // Causal links stay inside the document; temporal and semantic ones are the request's (writeDeferredLinks).
    await writeLinks(tx, scope, causalLinks(facts.map((f) => ({ id: f.id, causedBy: f.causedByGlobal }))));
  });

  const out = new Map<number, string[]>();
  for (const f of facts) out.set(f.itemIndex, [...(out.get(f.itemIndex) ?? []), f.id]);
  for (const p of parts) if (!out.has(p.index)) out.set(p.index, []);
  return {
    factIds: out,
    // Only the person takes back what they said: the assistant's own words never supersede anything.
    takeBacks: facts.flatMap((f) => (f.takesBack && f.factType === "world" ? [{ ...f.takesBack, factId: f.id, documentId, said: f.text, saidAt: f.mentionedAt }] : [])),
    links: facts.length
      ? {
          dated: facts.map((f) => ({ id: f.id, factType: f.factType, date: f.occurredStart ?? f.mentionedAt })),
          embedded: facts.map((f, i) => ({ id: f.id, factType: f.factType, embedding: vectors[i]! })),
        }
      : null,
  };
}

/**
 * A revised document (§4.1): the outgoing version's facts are superseded, never deleted. Facts
 * are append-only (migration 11), so a host cannot rewrite what a conversation said by sending
 * it again: the earlier version stays readable as history, and only forgetting the document
 * removes it. Every observation built from those facts is retired (an observation must never
 * outlive the evidence it summarised), and its other sources are marked unconsolidated so the
 * next consolidation rebuilds what still holds. The old chunks go; the history keeps its words.
 */
async function replaceDocument(tx: Tx, scope: MemoryScope, chain: Chain, documentId: string, saidAt: Date | null): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND document_id = $3 AND fact_type <> 'observation' FOR UPDATE`,
    [scope.tenantId, scope.bankId, documentId],
  );
  // A document can hold chunks and no facts (nothing worth remembering was said), so
  // the chunks are cleared whether or not there were units.
  if (rows.length) {
    const ids = rows.map((r) => r.id);
    await retireObservationsCiting(tx, scope, ids);
    await supersede(tx, scope, chain, ids, { kind: "revised", documentId, saidAt });
  }
  await tx.query(`DELETE FROM memory.memory_chunks WHERE tenant_id = $1 AND bank_id = $2 AND document_id = $3`, [scope.tenantId, scope.bankId, documentId]);
}
