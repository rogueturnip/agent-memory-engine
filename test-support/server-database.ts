/**
 * The test database on a real Postgres server, for CI's server matrix.
 *
 * When MEMORY_TEST_DATABASE_URL is set (a superuser URL), vitest.config.ts
 * sends every import of `src/testing` here instead. Each call creates its own
 * database, so test files stay as isolated as they are on PGlite. The
 * hazard is reproduced the same way: the pool logs in as `app_login`, a role
 * WITH BYPASSRLS, so the engine's switch to `memory_rls` is what the tests
 * prove.
 *
 * It lives outside `src/` because it is never shipped: hosts test with PGlite
 * or with their own database.
 */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { renderAll } from "../src/migrations";
import { APP_LOGIN_ROLE, TEST_DIMENSIONS, type TestDatabase } from "../src/testing/index";

export * from "../src/testing/index";

const URL_VAR = "MEMORY_TEST_DATABASE_URL";
const APP_PASSWORD = "app_login";
/**
 * Roles are cluster-wide, so concurrent test workers set them up one at a time. An advisory lock
 * belongs to the database it is taken in, and every test has a database of its own, so the lock is
 * taken in the server's own database: taken in the new one, it never made two workers wait, and
 * two of them created `memory_rls` at once.
 */
const SETUP_LOCK = 724_001;

function serverUrl(): URL {
  const raw = process.env[URL_VAR];
  if (!raw) throw new Error(`${URL_VAR} is not set`);
  return new URL(raw);
}

function withDatabase(url: URL, database: string, user?: { name: string; password: string }): string {
  const next = new URL(url);
  next.pathname = `/${database}`;
  if (user) {
    next.username = user.name;
    next.password = user.password;
  }
  return next.toString();
}

export async function createTestDatabase(opts: { dimensions?: number; dataDir?: string } = {}): Promise<TestDatabase> {
  const url = serverUrl();
  const name = `ame_test_${randomBytes(6).toString("hex")}`;

  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }

  const lock = new pg.Client({ connectionString: url.toString() });
  const setup = new pg.Client({ connectionString: withDatabase(url, name) });
  await lock.connect();
  await setup.connect();
  try {
    await lock.query(`SELECT pg_advisory_lock(${SETUP_LOCK})`);
    await setup.query(renderAll({ dimensions: opts.dimensions ?? TEST_DIMENSIONS }));
    await setup.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_LOGIN_ROLE}') THEN
          CREATE ROLE ${APP_LOGIN_ROLE} LOGIN BYPASSRLS PASSWORD '${APP_PASSWORD}';
        END IF;
      END $$;
      GRANT memory_rls TO ${APP_LOGIN_ROLE};
      GRANT USAGE ON SCHEMA memory TO ${APP_LOGIN_ROLE};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA memory TO ${APP_LOGIN_ROLE};
    `);
  } finally {
    await lock.query(`SELECT pg_advisory_unlock(${SETUP_LOCK})`).catch(() => undefined);
    await Promise.all([lock.end(), setup.end()]);
  }

  const superPool = new pg.Pool({ connectionString: withDatabase(url, name), max: 2 });
  const appPool = new pg.Pool({ connectionString: withDatabase(url, name, { name: APP_LOGIN_ROLE, password: APP_PASSWORD }), max: 4 });

  return {
    pool: appPool,
    async superuser<R>(text: string, params?: readonly unknown[]) {
      return (await superPool.query(text, params ? [...params] : undefined)).rows as R[];
    },
    async fixture<R>(text: string, params?: readonly unknown[]) {
      const client = await superPool.connect();
      try {
        await client.query("SET session_replication_role = replica");
        return (await client.query(text, params ? [...params] : undefined)).rows as R[];
      } finally {
        await client.query("RESET session_replication_role").catch(() => undefined);
        client.release();
      }
    },
    async appLoginRaw<R>(text: string, params?: readonly unknown[]) {
      return (await appPool.query(text, params ? [...params] : undefined)).rows as R[];
    },
    async close() {
      await Promise.all([appPool.end(), superPool.end()]);
      const drop = new pg.Client({ connectionString: url.toString() });
      await drop.connect();
      try {
        await drop.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await drop.end();
      }
    },
  };
}
