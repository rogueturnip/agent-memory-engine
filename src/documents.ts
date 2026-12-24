import { withScope, type SqlPool } from "./db";
import { chainForgotten, type Chain } from "./integrity";
import { invalidInput } from "./errors";
import { SYSTEM, assertScope, type MemoryScope } from "./scope";
import { retireObservationsCiting } from "./consolidation/cascade";

/**
 * Forget whole documents: everything a retain of them produced, and everything
 * derived from that.
 *
 * For a host that must erase a SOURCE, not a person — for example chat turns
 * that quoted Gmail or Google Calendar expire after 30 days and go when the
 * Google connection is disconnected (Google Workspace AI Tools Addendum). A
 * document's facts hang off it (`document_id`), so deleting the document
 * takes its facts (history included), chunks, links and entity mentions with
 * it. What does not hang off it is handled here, in the same transaction:
 *
 * - **Observations** cite facts by id (`source_memory_ids`), not by document.
 *   Every observation citing a forgotten fact is deleted with its history,
 *   exactly as a re-ingest does, and its surviving sources are re-queued so
 *   consolidation rebuilds only what other evidence still supports.
 * - **Entities** first named by these facts and by nothing else are deleted:
 *   a name pulled out of an email is itself content from that email.
 * - **Queued retains** of these documents are scrubbed (pending ones
 *   cancelled), so a job that runs after the erasure cannot write them back.
 *   One already RUNNING cannot be stopped from here; it is counted in
 *   `inFlight`, and the caller should erase again once it has finished.
 *
 * Knowledge pages built from the retired observations are corrected by their
 * next refresh (the retraction pass), which the engine queues afterwards.
 */

export interface ForgetDocumentsResult {
  documents: number;
  facts: number;
  observations: number;
  entities: number;
  queuedRetainsErased: number;
  /** Retains of these documents running right now: erase again once they finish. */
  inFlight: number;
}

const MAX_DOCUMENTS = 500;

export async function forgetDocuments(pool: SqlPool, chain: Chain, scope: MemoryScope, documentIds: readonly string[]): Promise<ForgetDocumentsResult> {
  assertScope(scope);
  if (documentIds.length > MAX_DOCUMENTS) throw invalidInput(`at most ${MAX_DOCUMENTS} documents at once`);
  if (documentIds.some((id) => typeof id !== "string" || id.length === 0 || id.length > 300)) throw invalidInput("document ids must be non-empty strings");
  const ids = [...new Set(documentIds)];
  const empty: ForgetDocumentsResult = { documents: 0, facts: 0, observations: 0, entities: 0, queuedRetainsErased: 0, inFlight: 0 };
  if (ids.length === 0) return empty;

  return withScope(pool, scope, SYSTEM, async (tx) => {
    const base = [scope.tenantId, scope.bankId, ids] as const;
    // Queued retains of these documents: one document per retain is keyed by its id
    // (`serialization_key`); a multi-document retain is found in its items.
    const queued = `tenant_id = $1 AND bank_id = $2 AND kind = 'retain' AND payload IS NOT NULL AND NOT (payload ? 'scrubbed')
      AND (serialization_key = ANY ($3::text[])
           OR EXISTS (SELECT 1 FROM jsonb_array_elements(payload -> 'request' -> 'items') i WHERE i ->> 'documentId' = ANY ($3::text[])))`;
    const erased = await tx.query(
      `UPDATE memory.memory_operations
          SET payload = '{"scrubbed":true}'::jsonb, status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END, updated_at = now()
        WHERE ${queued} AND status IN ('pending', 'failed')
        RETURNING id`,
      base,
    );
    const running = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM memory.memory_operations WHERE ${queued} AND status = 'processing'`, base);

    const { rows: units } = await tx.query<{ id: string; fact_type: string }>(
      `SELECT id::text AS id, fact_type FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND document_id = ANY ($3::text[]) FOR UPDATE`,
      base,
    );
    const unitIds = units.map((u) => u.id);
    const { rows: named } = unitIds.length
      ? await tx.query<{ entity_id: string }>(
          `SELECT DISTINCT entity_id FROM memory.memory_unit_entities WHERE tenant_id = $1 AND bank_id = $2 AND unit_id = ANY ($3::uuid[])`,
          [scope.tenantId, scope.bankId, unitIds],
        )
      : { rows: [] };
    const retired = await retireObservationsCiting(tx, scope, unitIds);

    // Each fact forgotten leaves a tombstone in the chain: its hash, none of its words.
    await chainForgotten(tx, scope, chain, units.filter((u) => u.fact_type !== "observation").map((u) => u.id));
    // Facts (current and history), chunks, links and mentions cascade from the document.
    const docs = await tx.query(`DELETE FROM memory.memory_documents WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::text[]) RETURNING id`, base);
    if (unitIds.length) {
      await tx.query(`DELETE FROM memory.memory_graph_maintenance WHERE tenant_id = $1 AND bank_id = $2 AND unit_id = ANY ($3::uuid[])`, [scope.tenantId, scope.bankId, unitIds]);
    }

    // Names nothing else mentions any more (a fact kept as history still mentions its names).
    const entities = named.length
      ? await tx.query(
          `DELETE FROM memory.memory_entities e
            WHERE e.tenant_id = $1 AND e.bank_id = $2 AND e.id = ANY ($3::uuid[])
              AND NOT EXISTS (SELECT 1 FROM memory.memory_unit_entities ue WHERE ue.tenant_id = e.tenant_id AND ue.bank_id = e.bank_id AND ue.entity_id = e.id)
            RETURNING e.id`,
          [scope.tenantId, scope.bankId, named.map((n) => n.entity_id)],
        )
      : { rows: [] };

    return {
      documents: docs.rows.length,
      facts: unitIds.length,
      observations: retired.observations.length,
      entities: entities.rows.length,
      queuedRetainsErased: erased.rows.length,
      inFlight: Number(running.rows[0]?.n ?? 0),
    };
  }, { forget: "document" });
}
