import type { Tx } from "../db";
import type { MemoryScope } from "../scope";

/**
 * The source-deletion cascade (spec/consolidation.md §11), in the caller's
 * transaction and BEFORE the facts go: every observation citing any of them is
 * deleted with its history (an observation must never outlive the evidence it
 * summarised), and its surviving co-sources are marked unconsolidated so the
 * next consolidation rebuilds what still holds.
 *
 * Shared by document re-ingest and by curation (edit, invalidate).
 */
export async function retireObservationsCiting(tx: Tx, scope: MemoryScope, factIds: readonly string[]): Promise<{ observations: string[]; requeued: string[] }> {
  if (factIds.length === 0) return { observations: [], requeued: [] };
  const { rows } = await tx.query<{ id: string; sources: string[] | null }>(
    `DELETE FROM memory.memory_units
      WHERE tenant_id = $1 AND bank_id = $2 AND fact_type = 'observation' AND source_memory_ids && $3::uuid[]
      RETURNING id, source_memory_ids AS sources`,
    [scope.tenantId, scope.bankId, [...factIds]],
  );
  if (rows.length === 0) return { observations: [], requeued: [] };
  // History has no foreign key to cascade through, and it holds the observations' old text.
  await tx.query(`DELETE FROM memory.memory_observation_history WHERE tenant_id = $1 AND bank_id = $2 AND observation_id = ANY ($3::uuid[])`, [
    scope.tenantId,
    scope.bankId,
    rows.map((r) => r.id),
  ]);
  const gone = new Set(factIds);
  const survivors = [...new Set(rows.flatMap((r) => r.sources ?? []))].filter((s) => !gone.has(s));
  if (survivors.length > 0) {
    await tx.query(
      `UPDATE memory.memory_units SET consolidated_at = NULL, updated_at = now() WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[]) AND fact_type <> 'observation'`,
      [scope.tenantId, scope.bankId, survivors],
    );
  }
  return { observations: rows.map((r) => r.id), requeued: survivors };
}
