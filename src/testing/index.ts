import { PGlite } from "@electric-sql/pglite";
import { btree_gin } from "@electric-sql/pglite/contrib/btree_gin";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { vector } from "@electric-sql/pglite-pgvector";
import type { SqlClient, SqlPool } from "../db";
import { MIGRATIONS, renderAll } from "../migrations";

/**
 * A real Postgres in-process (PGlite, Postgres compiled to WASM) with the
 * baseline applied — so RLS, pgvector, generated columns and constraints are
 * exercised for real, with no database server and no credentials.
 *
 * It reproduces the production hazard on purpose: the pool connects as
 * `app_login`, a role WITH `BYPASSRLS` (managed Postgres logins often have it,
 * for example through Neon's `neon_superuser`). If the engine ever stops switching to `memory_rls`, every
 * isolation test sees other tenants' rows and goes red.
 */
export interface TestDatabase {
  pool: SqlPool;
  /** Run SQL as the superuser, bypassing everything — for test setup and assertions only. */
  superuser<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<R[]>;
  /**
   * Run SQL as the superuser with triggers off, as a data seed would — for test setup that must
   * shape a stored fact (date it, retype it), which the append-only trigger otherwise refuses.
   */
  fixture<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<R[]>;
  /** Run SQL as the app login role WITHOUT the engine's role switch (to prove the switch matters). */
  appLoginRaw<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<R[]>;
  close(): Promise<void>;
}

export const TEST_DIMENSIONS = 8;
export const APP_LOGIN_ROLE = "app_login";

/** PGlite is one session: a FIFO lock stands in for a pool so transactions never interleave. */
function mutex() {
  let tail: Promise<void> = Promise.resolve();
  return async function acquire(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    const prev = tail;
    tail = prev.then(() => next);
    await prev;
    return release;
  };
}

/**
 * `dataDir` keeps the database on disk between runs (the eval harness reuses
 * an expensive ingestion across answer-side experiments). A new directory
 * gets the schema; an existing one gets every migration after the baseline
 * (each is idempotent), so a database kept from an older version still opens.
 */
export async function createTestDatabase(opts: { dimensions?: number; dataDir?: string } = {}): Promise<TestDatabase> {
  const db = await PGlite.create({ extensions: { vector, pg_trgm, btree_gin }, ...(opts.dataDir ? { dataDir: opts.dataDir } : {}) });
  const existing = await db.query<{ ok: boolean }>(`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'memory') AS ok`);
  if (!existing.rows[0]?.ok) {
    await db.exec(renderAll({ dimensions: opts.dimensions ?? TEST_DIMENSIONS }));
    await db.exec(`
      CREATE ROLE ${APP_LOGIN_ROLE} BYPASSRLS;
      GRANT memory_rls TO ${APP_LOGIN_ROLE};
      GRANT USAGE ON SCHEMA memory TO ${APP_LOGIN_ROLE};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA memory TO ${APP_LOGIN_ROLE};
    `);
  } else {
    const dims = opts.dimensions ?? TEST_DIMENSIONS;
    for (const m of MIGRATIONS.slice(1)) await db.exec(m.render({ dimensions: dims }));
  }

  const lock = mutex();
  const run = async <R,>(text: string, params?: readonly unknown[]): Promise<R[]> => {
    const res = await db.query<R>(text, params ? [...params] : undefined);
    return res.rows;
  };

  const pool: SqlPool = {
    async connect() {
      const release = await lock();
      await db.exec(`SET SESSION AUTHORIZATION ${APP_LOGIN_ROLE}`);
      const client: SqlClient & { release(err?: Error | boolean): void } = {
        async query<R>(text: string, params?: readonly unknown[]) {
          return { rows: await run<R>(text, params) };
        },
        release() {
          void db.exec("RESET SESSION AUTHORIZATION").finally(release);
        },
      };
      return client;
    },
  };

  return {
    pool,
    async superuser<R>(text: string, params?: readonly unknown[]) {
      const release = await lock();
      try {
        // PGlite's RESET SESSION AUTHORIZATION can leave the app login role in place once the
        // pool has used the session, so the superuser is named outright.
        await db.exec("SET SESSION AUTHORIZATION postgres");
        return await run<R>(text, params);
      } finally {
        release();
      }
    },
    async fixture<R>(text: string, params?: readonly unknown[]) {
      const release = await lock();
      try {
        // The session is the superuser's again (a released client may still be ending its role switch).
        await db.exec("SET SESSION AUTHORIZATION postgres");
        await db.exec("SET session_replication_role = replica");
        return await run<R>(text, params);
      } finally {
        await db.exec("RESET session_replication_role");
        release();
      }
    },
    async appLoginRaw<R>(text: string, params?: readonly unknown[]) {
      const release = await lock();
      try {
        await db.exec(`SET SESSION AUTHORIZATION ${APP_LOGIN_ROLE}`);
        return await run<R>(text, params);
      } finally {
        await db.exec("RESET SESSION AUTHORIZATION");
        release();
      }
    },
    close: () => db.close(),
  };
}
