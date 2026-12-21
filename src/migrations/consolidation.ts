/**
 * Migration 4: finding consolidation backlogs (spec/consolidation.md §2).
 *
 * The maintenance reconcile must find banks — in ANY tenant — that hold facts
 * nobody has consolidated and have no consolidation job in flight, so a lost
 * job never strands a backlog. The engine role cannot see across tenants, so
 * this is one narrow SECURITY DEFINER function like the queue's own discovery:
 * it returns tenant and bank ids, never content.
 */
export function renderConsolidation(): string {
  return `-- memory-engine migration 4: consolidation backlog discovery (ids only, no content).

CREATE OR REPLACE FUNCTION memory.consolidation_backlog(max_rows integer)
  RETURNS TABLE (tenant_id text, bank_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = memory, pg_temp AS
$$
  SELECT b.tenant_id, b.bank_id
    FROM memory.memory_banks b
   WHERE EXISTS (
           SELECT 1 FROM memory.memory_units u
            WHERE u.tenant_id = b.tenant_id AND u.bank_id = b.bank_id
              AND u.consolidated_at IS NULL AND u.consolidation_failed_at IS NULL
              AND u.fact_type IN ('world', 'experience'))
     AND NOT EXISTS (
           SELECT 1 FROM memory.memory_operations o
            WHERE o.tenant_id = b.tenant_id AND o.bank_id = b.bank_id
              AND o.kind = 'consolidation' AND o.status IN ('pending', 'processing'))
   ORDER BY b.updated_at
   LIMIT max_rows
$$;

REVOKE ALL ON FUNCTION memory.consolidation_backlog(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memory.consolidation_backlog(integer) TO memory_rls;
`;
}
