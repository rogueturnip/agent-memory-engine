/**
 * Migration 10: a fact's tally — the one countable thing it records, as typed data.
 *
 * "How many pieces of furniture did I buy?" and "how much did I spend on workshops?" ask
 * for a count or a sum over things said in many conversations. A small model adding them
 * up from prose miscounts; with each countable thing stored as data, the model only picks
 * which ones count and code does the arithmetic (see `src/tally`).
 *
 * The tally is written once, with its fact, and never changed: a correction is a new fact
 * with its own tally, as for every other memory. Idempotent.
 */
export function renderTally(): string {
  return `-- memory-engine migration 10: a fact's tally.

ALTER TABLE memory.memory_units ADD COLUMN IF NOT EXISTS tally jsonb;
-- The archive is memory_units minus its vectors, column for column: a fact taken out and put
-- back keeps its tally.
ALTER TABLE memory.memory_units_invalidated ADD COLUMN IF NOT EXISTS tally jsonb;
CREATE INDEX IF NOT EXISTS memory_units_tally ON memory.memory_units (tenant_id, bank_id) WHERE tally IS NOT NULL;`;
}
