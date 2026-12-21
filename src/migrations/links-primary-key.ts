/**
 * Migration 6: `memory_links` gets a primary key.
 *
 * It was the one table without one: its unique index already led with
 * `tenant_id`, so rows were never ambiguous across tenants, but a table with no
 * primary key cannot be logically replicated without REPLICA IDENTITY FULL,
 * and it was the one exception to "every table's identity leads with
 * tenant_id". The existing unique index becomes the key, so no data moves.
 * Idempotent: does nothing once the key exists.
 */
export function renderLinksPrimaryKey(): string {
  return `-- memory-engine migration 6: memory_links primary key (from its existing unique index).

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'memory.memory_links'::regclass AND contype = 'p'
  ) THEN
    ALTER TABLE memory.memory_links
      ADD CONSTRAINT memory_links_pkey PRIMARY KEY USING INDEX memory_links_unique;
  END IF;
END
$$;`;
}
