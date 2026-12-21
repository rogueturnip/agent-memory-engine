/**
 * Migration 5: finding mental models whose cron may be due (operations.md §8.2).
 *
 * Like the other discovery functions, one narrow SECURITY DEFINER that looks
 * across tenants and returns ids, the trigger and the refresh clocks — never a
 * word of a page's content. Due-ness itself is computed in the engine.
 */
export function renderMentalModelCron(): string {
  return `-- memory-engine migration 5: mental-model cron discovery (ids, triggers and clocks only, no content).

CREATE OR REPLACE FUNCTION memory.mental_model_cron_candidates(max_rows integer)
  RETURNS TABLE (tenant_id text, bank_id text, id text, trigger jsonb,
                 last_refreshed_at timestamptz, last_full_refreshed_at timestamptz, last_refresh_failed_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = memory, pg_temp AS
$$
  SELECT m.tenant_id, m.bank_id, m.id, m.trigger, m.last_refreshed_at, m.last_full_refreshed_at, m.last_refresh_failed_at
    FROM memory.memory_mental_models m
   WHERE (coalesce(m.trigger->>'refresh_cron', '') <> '' OR coalesce(m.trigger->>'full_refresh_cron', '') <> '')
     AND NOT EXISTS (
           SELECT 1 FROM memory.memory_operations o
            WHERE o.tenant_id = m.tenant_id AND o.bank_id = m.bank_id
              AND o.kind = 'mental_model_refresh' AND o.serialization_key = 'mental_model:' || m.id
              AND o.status IN ('pending', 'processing'))
   ORDER BY m.last_refreshed_at NULLS FIRST
   LIMIT max_rows
$$;

REVOKE ALL ON FUNCTION memory.mental_model_cron_candidates(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memory.mental_model_cron_candidates(integer) TO memory_rls;
`;
}
