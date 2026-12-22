/**
 * Migration 8: a document records where it came from (src/origin.ts).
 *
 * `origin` is the host's own description of the source: a conversation (its
 * thread), a document (its name) or external data. Null for documents retained
 * before this migration or without one. Idempotent.
 */
export function renderDocumentOrigin(): string {
  return `-- memory-engine migration 8: where each document came from.

ALTER TABLE memory.memory_documents ADD COLUMN IF NOT EXISTS origin jsonb;`;
}
