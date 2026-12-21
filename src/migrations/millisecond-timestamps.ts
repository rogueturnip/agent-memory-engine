/**
 * Migration 7: every timestamp in the `memory` schema keeps milliseconds.
 *
 * JavaScript dates hold milliseconds, and Postgres's `timestamptz` holds
 * microseconds. The engine reads timestamps into dates and passes them back
 * as bounds: mental models' "newest memory seen" watermark, the window a
 * refresh reads, the claim times of operations. Every such round trip lost
 * the microseconds, so on a real server the newest fact always read as newer
 * than the watermark that had just recorded it: each delta refresh re-sent it
 * to the editor as new, and a page sharing its bank with newer out-of-scope
 * facts stayed stale on every maintenance tick. (PGlite's clock only counts
 * milliseconds, which is why the in-process tests never saw it.)
 *
 * Storing milliseconds makes every round trip exact. Existing values are
 * rounded to the nearest millisecond. Idempotent: it only changes columns
 * that are not already `timestamptz(3)`, and the tenancy guard test fails on
 * any new column that isn't.
 */
export function renderMillisecondTimestamps(): string {
  return `-- memory-engine migration 7: timestamps keep milliseconds, the precision JavaScript dates hold.

DO $$
DECLARE
  col record;
BEGIN
  FOR col IN
    SELECT table_name, column_name
      FROM information_schema.columns
     WHERE table_schema = 'memory'
       AND data_type = 'timestamp with time zone'
       AND datetime_precision IS DISTINCT FROM 3
       AND table_name IN (SELECT tablename FROM pg_tables WHERE schemaname = 'memory')
  LOOP
    EXECUTE format('ALTER TABLE memory.%I ALTER COLUMN %I TYPE timestamptz(3)', col.table_name, col.column_name);
  END LOOP;
END
$$;`;
}
