/**
 * Migration 3: a person's rights over their own memory.
 *
 * Export and erasure must reach every tenant a person appears in, and the
 * engine role can never see across tenants. So, like the queue's discovery,
 * two narrow SECURITY DEFINER functions:
 *
 * - `person_scopes(user)` — which (tenant, bank) pairs hold something private
 *   to this person. Ids only; the export itself then reads each scope AS the
 *   person, under RLS.
 * - `erase_queued_retains(user)` — scrubs the content of retains queued on
 *   this person's behalf that have not finished, and cancels the ones not yet
 *   started, so a job running after their account is deleted cannot write
 *   their words back. Returns how many it touched; never returns content.
 */
export function renderPersonRights(): string {
  return `-- memory-engine migration 3: person export/erasure lookups.

CREATE OR REPLACE FUNCTION memory.person_scopes(user_id text)
  RETURNS TABLE (tenant_id text, bank_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = memory, pg_temp AS
$$
  SELECT DISTINCT tenant_id, bank_id FROM (
    SELECT tenant_id, bank_id FROM memory.memory_units WHERE visibility = 'private' AND owner_user_id = user_id
    UNION SELECT tenant_id, bank_id FROM memory.memory_documents WHERE visibility = 'private' AND owner_user_id = user_id
    UNION SELECT tenant_id, bank_id FROM memory.memory_units_invalidated WHERE visibility = 'private' AND owner_user_id = user_id
    UNION SELECT tenant_id, bank_id FROM memory.memory_mental_models WHERE visibility = 'private' AND owner_user_id = user_id
    UNION SELECT tenant_id, bank_id FROM memory.memory_observation_history WHERE visibility = 'private' AND owner_user_id = user_id
  ) s
$$;

CREATE INDEX IF NOT EXISTS memory_documents_owner ON memory.memory_documents (owner_user_id) WHERE owner_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_units_owner_global ON memory.memory_units (owner_user_id) WHERE owner_user_id IS NOT NULL;

CREATE OR REPLACE FUNCTION memory.erase_queued_retains(user_id text)
  RETURNS integer
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = memory, pg_temp AS
$$
  WITH hit AS (
    UPDATE memory.memory_operations
       SET payload = '{"scrubbed":true}'::jsonb,
           status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END,
           updated_at = now()
     WHERE kind = 'retain'
       AND status IN ('pending', 'processing', 'failed')
       AND payload -> 'actor' -> 'viewer' ->> 'userId' = user_id
     RETURNING 1)
  SELECT count(*)::integer FROM hit
$$;

REVOKE ALL ON FUNCTION memory.person_scopes(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION memory.erase_queued_retains(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memory.person_scopes(text) TO memory_rls;
GRANT EXECUTE ON FUNCTION memory.erase_queued_retains(text) TO memory_rls;
`;
}
