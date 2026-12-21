import { fileURLToPath } from "node:url";
import { defineConfig, configDefaults, type Plugin } from "vitest/config";

const TESTING_INDEX = fileURLToPath(new URL("./src/testing/index.ts", import.meta.url));
const SERVER_DATABASE = fileURLToPath(new URL("./test-support/server-database.ts", import.meta.url));

/**
 * With MEMORY_TEST_DATABASE_URL set, every import of `src/testing` gets the
 * server-backed test database instead of PGlite (test-support/server-database.ts),
 * so the whole suite runs on a real Postgres server. That module still reaches the real one.
 */
function serverDatabase(): Plugin {
  return {
    name: "memory-test-server-database",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer || importer === SERVER_DATABASE) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return resolved?.id === TESTING_INDEX ? SERVER_DATABASE : null;
    },
  };
}

export default defineConfig({
  plugins: process.env.MEMORY_TEST_DATABASE_URL ? [serverDatabase()] : [],
  test: {
    globals: true,
    exclude: [...configDefaults.exclude, "**/e2e/**"],
  },
});
