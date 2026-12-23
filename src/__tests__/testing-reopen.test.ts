import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../testing";

describe("createTestDatabase on a kept data directory", () => {
  it("applies the migrations an older database is missing when it is opened again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ame-reopen-"));
    try {
      // A database kept from before migrations 8 and 9: no document origin, no temporal index.
      const old = await createTestDatabase({ dataDir: dir });
      await old.superuser(`ALTER TABLE memory.memory_documents DROP COLUMN origin`);
      await old.superuser(`DROP INDEX memory.memory_units_type_when`);
      await old.close();

      const reopened = await createTestDatabase({ dataDir: dir });
      const cols = await reopened.superuser<{ n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'memory' AND table_name = 'memory_documents' AND column_name = 'origin'`,
      );
      const idx = await reopened.superuser<{ n: number }>(`SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = 'memory' AND indexname = 'memory_units_type_when'`);
      await reopened.close();
      expect(cols[0]!.n).toBe(1);
      expect(idx[0]!.n).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
