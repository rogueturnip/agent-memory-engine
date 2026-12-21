/**
 * Migration 2: the platform operator's read-only view.
 *
 * Support needs to see, per tenant, whether memory is working — how much it
 * holds, whether work is stuck — without a shell. The engine role can never
 * see across tenants (that is the point of RLS), so this is one narrow
 * SECURITY DEFINER function, like the queue's discovery functions: it returns
 * COUNTS per tenant and bank, never a word of content.
 */
export function renderAdminOverview(): string {
  return `-- memory-engine migration 2: admin overview (counts only, no content).

CREATE OR REPLACE FUNCTION memory.admin_overview(max_rows integer)
  RETURNS TABLE (
    tenant_id text,
    bank_id text,
    facts bigint,
    observations bigint,
    private_facts bigint,
    unconsolidated bigint,
    ops_pending bigint,
    ops_failed bigint,
    last_write timestamptz
  )
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = memory, pg_temp AS
$$
  SELECT b.tenant_id, b.bank_id,
    (SELECT count(*) FROM memory.memory_units u WHERE u.tenant_id = b.tenant_id AND u.bank_id = b.bank_id AND u.fact_type <> 'observation'),
    (SELECT count(*) FROM memory.memory_units u WHERE u.tenant_id = b.tenant_id AND u.bank_id = b.bank_id AND u.fact_type = 'observation'),
    (SELECT count(*) FROM memory.memory_units u WHERE u.tenant_id = b.tenant_id AND u.bank_id = b.bank_id AND u.visibility = 'private'),
    (SELECT count(*) FROM memory.memory_units u WHERE u.tenant_id = b.tenant_id AND u.bank_id = b.bank_id
       AND u.consolidated_at IS NULL AND u.fact_type IN ('world', 'experience')),
    (SELECT count(*) FROM memory.memory_operations o WHERE o.tenant_id = b.tenant_id AND o.bank_id = b.bank_id AND o.status IN ('pending', 'processing')),
    (SELECT count(*) FROM memory.memory_operations o WHERE o.tenant_id = b.tenant_id AND o.bank_id = b.bank_id AND o.status = 'failed'),
    (SELECT max(u.updated_at) FROM memory.memory_units u WHERE u.tenant_id = b.tenant_id AND u.bank_id = b.bank_id)
  FROM memory.memory_banks b
  ORDER BY b.updated_at DESC
  LIMIT max_rows
$$;

REVOKE ALL ON FUNCTION memory.admin_overview(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memory.admin_overview(integer) TO memory_rls;
`;
}
