/**
 * Migration 15: a fact says whether it was said or inferred (issue #10).
 *
 * `inferred` is true when extraction concluded the fact rather than heard it ("works night shifts"
 * is said; "is often tired" may be concluded from it). It is part of what the fact is: written
 * once, at insert, and fixed from then on like the rest of it (migration 11), and the hash chain
 * covers it (migration 12). Every fact stored before this one was not marked, and stays so.
 * Observations are rebuilt by consolidation and stay writable.
 *
 * Safe to run again.
 */
export function renderFactInferred(): string {
  return `
ALTER TABLE memory.memory_units ADD COLUMN IF NOT EXISTS inferred boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION memory.memory_units_inferred_fixed() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD.fact_type <> 'observation' AND NEW.inferred IS DISTINCT FROM OLD.inferred THEN
    RAISE EXCEPTION 'memory % is a fact, and facts are append-only: whether it was said or inferred cannot change', OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS memory_units_inferred_fixed ON memory.memory_units;
CREATE TRIGGER memory_units_inferred_fixed BEFORE UPDATE OF inferred ON memory.memory_units
  FOR EACH ROW EXECUTE FUNCTION memory.memory_units_inferred_fixed();
`.trim();
}
