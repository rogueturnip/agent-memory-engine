/**
 * Migration 14: a supersession may be an update (issue #8).
 *
 * `updates` records a value that changed over time ("I moved to Denver"): the old fact was true
 * until the new one took effect. A correction (`corrects`) says the old one never was. Nothing
 * else changes, and no row is rewritten.
 *
 * Safe to run again.
 */
export function renderSupersessionUpdates(): string {
  return `
ALTER TABLE memory.memory_supersessions DROP CONSTRAINT IF EXISTS memory_supersessions_kind_check;
ALTER TABLE memory.memory_supersessions ADD CONSTRAINT memory_supersessions_kind_check
  CHECK (kind IN ('corrects', 'retracts', 'revised', 'updates'));
`.trim();
}
