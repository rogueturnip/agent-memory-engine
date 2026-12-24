/**
 * Migration 12: a hash chain over every fact, so a change made around the engine shows (issue #7).
 *
 * Migration 11 made facts append-only for every role, but a superuser can still turn the
 * trigger off. This makes such a change detectable rather than impossible:
 *
 * - `memory_chain`, one append-only chain per bank. Each entry records one event about one fact:
 *   `insert` (the fact as written), `status` (superseded or retracted) or `tombstone` (forgotten).
 *   It holds the fact's id and hashes, never its words, so forgetting a fact leaves its tombstone
 *   and nothing of what it said. `hash` links each entry to the one before it; the engine computes
 *   both hashes (SHA-256, or HMAC-SHA-256 with a key only the host holds).
 * - A trigger refuses any change to an entry, and any delete except a bank's own deletion.
 * - `memory_banks.integrity`: `unsealed` for every bank that existed before this migration (its
 *   facts have no chain yet: `integrity.seal` adds them, once) and `sealed` for every bank created
 *   after. It only moves from unsealed to sealed.
 *
 * Safe to run again.
 */
export function renderIntegrityChain(): string {
  return `
CREATE TABLE IF NOT EXISTS memory.memory_chain (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  seq bigint NOT NULL,
  unit_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT memory_chain_kind CHECK (kind IN ('insert', 'status', 'tombstone')),
  content_hash text NOT NULL,
  keyed boolean NOT NULL,
  hash text NOT NULL,
  at timestamptz(3) NOT NULL,
  PRIMARY KEY (tenant_id, bank_id, seq),
  FOREIGN KEY (tenant_id, bank_id) REFERENCES memory.memory_banks (tenant_id, bank_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS memory_chain_unit ON memory.memory_chain (tenant_id, bank_id, unit_id);

ALTER TABLE memory.memory_chain ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory.memory_chain FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON memory.memory_chain;
CREATE POLICY tenant_isolation ON memory.memory_chain
  USING (tenant_id = memory.current_tenant())
  WITH CHECK (tenant_id = memory.current_tenant());
GRANT SELECT, INSERT, DELETE ON memory.memory_chain TO memory_rls;

CREATE OR REPLACE FUNCTION memory.chain_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND coalesce(current_setting('memory.forget_reason', true), '') = 'bank' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'the memory chain is append-only: an entry is never changed, and removed only with its bank'
    USING ERRCODE = 'integrity_constraint_violation';
END
$$;
DROP TRIGGER IF EXISTS memory_chain_append_only ON memory.memory_chain;
CREATE TRIGGER memory_chain_append_only BEFORE UPDATE OR DELETE ON memory.memory_chain
  FOR EACH ROW EXECUTE FUNCTION memory.chain_append_only();

-- Banks that exist now have facts with no chain: unsealed until integrity.seal runs. Banks
-- created from here on start sealed (an empty chain is a complete one).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'memory' AND table_name = 'memory_banks' AND column_name = 'integrity') THEN
    ALTER TABLE memory.memory_banks ADD COLUMN integrity text NOT NULL DEFAULT 'unsealed'
      CONSTRAINT memory_banks_integrity CHECK (integrity IN ('unsealed', 'sealed'));
    ALTER TABLE memory.memory_banks ALTER COLUMN integrity SET DEFAULT 'sealed';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION memory.bank_integrity_forward() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.integrity IS DISTINCT FROM OLD.integrity AND NOT (OLD.integrity = 'unsealed' AND NEW.integrity = 'sealed') THEN
    RAISE EXCEPTION 'bank %/% is sealed, and a sealed bank stays sealed', OLD.tenant_id, OLD.bank_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS memory_banks_integrity_forward ON memory.memory_banks;
CREATE TRIGGER memory_banks_integrity_forward BEFORE UPDATE ON memory.memory_banks
  FOR EACH ROW EXECUTE FUNCTION memory.bank_integrity_forward();`;
}
