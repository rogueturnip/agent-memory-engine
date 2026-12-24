import { assertScope, assertViewer, SYSTEM, type Actor, type MemoryScope } from "./scope";

/**
 * The only thing the engine needs from a database driver. `pg.Pool` satisfies
 * it as-is; `./testing` adapts an in-process PGlite to it. Keeping it this
 * small is what lets the package run against any Postgres client a host
 * already has, with no driver dependency of its own.
 */
export interface SqlClient {
  query<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<{ rows: R[] }>;
}

export interface SqlPool {
  connect(): Promise<SqlClient & { release(err?: Error | boolean): void }>;
}

/** A client inside one engine transaction. */
export type Tx = SqlClient;

/** The role every engine transaction runs as. Created by the baseline migration. */
export const ENGINE_ROLE = "memory_rls";

async function inTransaction<T>(pool: SqlPool, setup: (c: SqlClient) => Promise<void>, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    try {
      // FIRST, before anything reads a row: the host's login role may hold
      // BYPASSRLS (many managed Postgres logins do). From here on the transaction is the
      // engine role, which does not, so every policy applies.
      await client.query(`SET LOCAL ROLE ${ENGINE_ROLE}`);
      await setup(client);
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        broken = true;
      }
      throw err;
    }
  } finally {
    client.release(broken);
  }
}

/**
 * Run `fn` inside one tenant, as one actor. Every read and write the engine
 * makes goes through here (or `withDiscovery` for the narrow cross-tenant
 * lookups), so the tenant and visibility settings are always in place before
 * the first statement.
 */
export interface ScopeOptions {
  /**
   * Also read superseded and retracted facts. Off, row-level security shows only what is
   * current, to every read, background jobs included (migration 11).
   */
  history?: boolean;
  /**
   * This transaction forgets: a person, a document or a bank. Only then may a fact be deleted;
   * the append-only trigger refuses a delete anywhere else. Forgetting reads history too.
   */
  forget?: "person" | "document" | "bank";
}

export async function withScope<T>(pool: SqlPool, scope: MemoryScope, actor: Actor, fn: (tx: Tx) => Promise<T>, opts: ScopeOptions = {}): Promise<T> {
  assertScope(scope);
  const system = actor === SYSTEM;
  if (!system) assertViewer(actor);
  return inTransaction(
    pool,
    async (c) => {
      await c.query(
        `SELECT set_config('memory.tenant_id', $1, true),
                set_config('memory.viewer_user_id', $2, true),
                set_config('memory.viewer_audiences', $3, true),
                set_config('memory.viewer_mode', $4, true),
                set_config('memory.history', $5, true),
                set_config('memory.forget_reason', $6, true)`,
        [
          scope.tenantId,
          system ? "" : (actor.userId ?? ""),
          system ? "" : actor.audiences.join(","),
          system ? "system" : "viewer",
          opts.history || opts.forget ? "on" : "",
          opts.forget ?? "",
        ],
      );
    },
    fn,
  );
}

/**
 * Cross-tenant discovery (the queue sweep, `run(id)` locating its tenant).
 *
 * No tenant is set, so every table policy matches nothing — the ONLY things
 * that return rows here are the `SECURITY DEFINER` functions the migration
 * created, and they return ids, never content.
 */
export function withDiscovery<T>(pool: SqlPool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return inTransaction(pool, async () => undefined, fn);
}
