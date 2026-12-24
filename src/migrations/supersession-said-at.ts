/**
 * Migration 13: when each supersession was said (issue #8).
 *
 * `created_at` is when the row was stored. A conversation retained months after it took place
 * (an import, a backfill) stores its corrections today, though they were said back then. Reading
 * memory as of a moment (`asOf`) needs the time they were said: `said_at`. Rows written before
 * this migration have none, and read as said when they were stored. Nothing is rewritten.
 *
 * Safe to run again.
 */
export function renderSupersessionSaidAt(): string {
  return `
ALTER TABLE memory.memory_supersessions ADD COLUMN IF NOT EXISTS said_at timestamptz(3);
`.trim();
}
