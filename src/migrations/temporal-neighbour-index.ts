/**
 * Migration 9: an index for the temporal-link lookup (spec/retain.md §13.1).
 *
 * Retain finds each new fact's nearest neighbours in time by
 * `coalesce(occurred_start, mentioned_at)`. With no index on that expression
 * every lookup sorted all of the bank's facts of that type, so retain slowed as
 * memory grew. This index serves the lookup in both directions. Idempotent.
 */
export function renderTemporalNeighbourIndex(): string {
  return `-- memory-engine migration 9: index for temporal-link neighbours.

CREATE INDEX IF NOT EXISTS memory_units_type_when ON memory.memory_units (tenant_id, bank_id, fact_type, (coalesce(occurred_start, mentioned_at)));`;
}
