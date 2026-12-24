import { VISIBILITY_COLUMNS } from "./baseline";

/** The columns `memory_units` and the old curation archive shared, as they stood at migration 10. */
const ARCHIVED = [
  "tenant_id", "bank_id", "id", "document_id", "chunk_id", "text", "context", "event_date", "occurred_start", "occurred_end", "mentioned_at",
  "fact_type", "tags", "metadata", "observation_scopes", "consolidated_at", "consolidation_failed_at", "proof_count", "source_memory_ids",
  "text_signals", "attachment_ids", "edited_at", "produced_by", "expires_at", "visibility", "audience", "owner_user_id", "created_at", "updated_at",
  "tally",
].join(", ");

/**
 * Migration 11: a fact, once stored, is never edited (issue #7).
 *
 * A person's memory is not rewritten behind their back, and neither is this one. The only way a
 * fact stops being current is something said: a correction supersedes it, a retraction retracts
 * it, a revised document supersedes the version before. The old fact stays, as history ("you used
 * to…"). It is deleted only by forgetting (a person, a document, a bank), which privacy law
 * requires.
 *
 * - `memory_units.status`: `active`, `superseded` or `retracted`, for facts. It moves forward only.
 * - `memory_supersessions`: why each fact stopped being current, and who said so. Insert-only.
 * - A trigger refuses any change to what a fact says, when, where from and to whom, and any
 *   delete outside a forget path (which sets `memory.forget_reason` for its transaction).
 *   Observations are derived and rebuilt by consolidation, so they stay writable.
 * - Row-level security hides superseded and retracted facts unless a transaction asks for
 *   history (`memory.history = on`), so every read, background jobs included, sees only what is
 *   current without a filter of its own.
 * - The curation archive's rows become retracted facts. The emptied archive table stays, closed
 *   to the engine's role: migration 10 alters it, and every migration must stay safe to run
 *   again.
 *
 * Idempotent.
 */
export function renderAppendOnlyFacts(): string {
  return `-- memory-engine migration 11: facts are append-only.

ALTER TABLE memory.memory_units ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
DO $$
BEGIN
  ALTER TABLE memory.memory_units ADD CONSTRAINT memory_units_status CHECK (status IN ('active', 'superseded', 'retracted'));
EXCEPTION WHEN duplicate_object THEN
  NULL;
END
$$;
CREATE INDEX IF NOT EXISTS memory_units_history ON memory.memory_units (tenant_id, bank_id, status) WHERE status <> 'active';

-- Why a fact stopped being current. It carries the visibility of the fact it supersedes: the
-- words of a correction are as private as what they correct.
CREATE TABLE IF NOT EXISTS memory.memory_supersessions (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  id uuid NOT NULL,
  old_id uuid NOT NULL,
  new_id uuid,
  kind text NOT NULL CHECK (kind IN ('corrects', 'retracts', 'revised')),
  said_by text,
  statement text,
  document_id text,${VISIBILITY_COLUMNS},
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bank_id, id),
  FOREIGN KEY (tenant_id, bank_id, old_id) REFERENCES memory.memory_units (tenant_id, bank_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, bank_id, new_id) REFERENCES memory.memory_units (tenant_id, bank_id, id) ON DELETE SET NULL (new_id)
);
CREATE INDEX IF NOT EXISTS memory_supersessions_old ON memory.memory_supersessions (tenant_id, bank_id, old_id);
CREATE INDEX IF NOT EXISTS memory_supersessions_new ON memory.memory_supersessions (tenant_id, bank_id, new_id) WHERE new_id IS NOT NULL;
ALTER TABLE memory.memory_supersessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory.memory_supersessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_visibility ON memory.memory_supersessions;
CREATE POLICY tenant_visibility ON memory.memory_supersessions
  USING (tenant_id = memory.current_tenant() AND memory.can_see(visibility, audience, owner_user_id))
  WITH CHECK (tenant_id = memory.current_tenant() AND memory.can_see(visibility, audience, owner_user_id));
GRANT SELECT, INSERT, DELETE ON memory.memory_supersessions TO memory_rls;

-- History is read only when a transaction asks for it.
CREATE OR REPLACE FUNCTION memory.include_history() RETURNS boolean
  LANGUAGE sql STABLE AS
$$ SELECT coalesce(current_setting('memory.history', true), '') = 'on' $$;
GRANT EXECUTE ON FUNCTION memory.include_history() TO memory_rls;

DROP POLICY IF EXISTS tenant_visibility ON memory.memory_units;
CREATE POLICY tenant_visibility ON memory.memory_units
  USING (tenant_id = memory.current_tenant() AND memory.can_see(visibility, audience, owner_user_id)
         AND (status = 'active' OR memory.include_history()))
  WITH CHECK (tenant_id = memory.current_tenant() AND memory.can_see(visibility, audience, owner_user_id));

CREATE OR REPLACE FUNCTION memory.facts_append_only() RETURNS trigger
  LANGUAGE plpgsql AS
$$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.fact_type <> 'observation' AND coalesce(current_setting('memory.forget_reason', true), '') = '' THEN
      RAISE EXCEPTION 'memory % is a fact, and facts are append-only: a fact is deleted only by forgetting it', OLD.id
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.fact_type = 'observation' AND NEW.fact_type = 'observation' THEN
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.bank_id, NEW.text, NEW.context, NEW.event_date, NEW.occurred_start, NEW.occurred_end, NEW.mentioned_at,
      NEW.fact_type, NEW.document_id, NEW.tags, NEW.metadata, NEW.produced_by, NEW.tally, NEW.attachment_ids, NEW.expires_at,
      NEW.visibility, NEW.audience, NEW.owner_user_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.bank_id, OLD.text, OLD.context, OLD.event_date, OLD.occurred_start, OLD.occurred_end, OLD.mentioned_at,
      OLD.fact_type, OLD.document_id, OLD.tags, OLD.metadata, OLD.produced_by, OLD.tally, OLD.attachment_ids, OLD.expires_at,
      OLD.visibility, OLD.audience, OLD.owner_user_id, OLD.created_at) THEN
    RAISE EXCEPTION 'memory % is a fact, and facts are append-only: what it says cannot change; a correction supersedes it', OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Its chunk can go (a revised document replaces its chunks); the link only clears.
  IF NEW.chunk_id IS DISTINCT FROM OLD.chunk_id AND NEW.chunk_id IS NOT NULL THEN
    RAISE EXCEPTION 'memory % is a fact, and facts are append-only: its source chunk cannot change', OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status = 'active' AND NEW.status IN ('superseded', 'retracted')) THEN
    RAISE EXCEPTION 'memory % is %, and a fact''s status only moves forward (active to superseded or retracted)', OLD.id, OLD.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS memory_units_append_only ON memory.memory_units;
CREATE TRIGGER memory_units_append_only BEFORE UPDATE OR DELETE ON memory.memory_units
  FOR EACH ROW EXECUTE FUNCTION memory.facts_append_only();

-- The curation archive's facts become retracted facts, with why they were taken out. Moved as
-- the table owner, past row-level security, which matches nothing without a tenant. The empty
-- table stays (migration 10 alters it, and a migration must be safe to run again), closed to
-- the engine.
DO $$
BEGIN
  IF to_regclass('memory.memory_units_invalidated') IS NOT NULL THEN
    ALTER TABLE memory.memory_units NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE memory.memory_supersessions NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE memory.memory_units_invalidated NO FORCE ROW LEVEL SECURITY;
    INSERT INTO memory.memory_units (${ARCHIVED}, status)
      SELECT ${ARCHIVED}, 'retracted' FROM memory.memory_units_invalidated
      ON CONFLICT DO NOTHING;
    INSERT INTO memory.memory_supersessions (tenant_id, bank_id, id, old_id, kind, statement, visibility, audience, owner_user_id, created_at)
      SELECT tenant_id, bank_id, gen_random_uuid(), id, 'retracts', invalidation_reason, visibility, audience, owner_user_id, coalesce(invalidated_at, now())
        FROM memory.memory_units_invalidated;
    DELETE FROM memory.memory_units_invalidated;
    ALTER TABLE memory.memory_units FORCE ROW LEVEL SECURITY;
    ALTER TABLE memory.memory_supersessions FORCE ROW LEVEL SECURITY;
    ALTER TABLE memory.memory_units_invalidated FORCE ROW LEVEL SECURITY;
    REVOKE ALL ON memory.memory_units_invalidated FROM memory_rls;
  END IF;
END
$$;

-- A person's scopes, now that the archive is gone and history holds their words too.
CREATE OR REPLACE FUNCTION memory.person_scopes(user_id text)
  RETURNS TABLE (tenant_id text, bank_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = memory, pg_temp AS
$$
  SELECT DISTINCT tenant_id, bank_id FROM (
    SELECT tenant_id, bank_id FROM memory.memory_units WHERE visibility = 'private' AND owner_user_id = user_id
    UNION SELECT tenant_id, bank_id FROM memory.memory_documents WHERE visibility = 'private' AND owner_user_id = user_id
    UNION SELECT tenant_id, bank_id FROM memory.memory_supersessions WHERE visibility = 'private' AND owner_user_id = user_id
    UNION SELECT tenant_id, bank_id FROM memory.memory_mental_models WHERE visibility = 'private' AND owner_user_id = user_id
    UNION SELECT tenant_id, bank_id FROM memory.memory_observation_history WHERE visibility = 'private' AND owner_user_id = user_id
  ) s
$$;
REVOKE ALL ON FUNCTION memory.person_scopes(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memory.person_scopes(text) TO memory_rls;`;
}
