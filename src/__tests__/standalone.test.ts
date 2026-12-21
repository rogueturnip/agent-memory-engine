import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The package works in any host, unchanged.
 *
 * Two ways it would quietly stop being true: importing something the package
 * does not declare (it works in one host's install and breaks in the next),
 * and reading configuration from the environment instead of the constructor
 * (an env read works in one host and silently does nothing in the next).
 */
const SRC = join(fileURLToPath(new URL(".", import.meta.url)), "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "__tests__" ? [] : sourceFiles(p);
    return /\.ts$/.test(name) ? [p] : [];
  });
}

describe("standalone", () => {
  const files = sourceFiles(SRC);

  it("finds the source files", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  const pkg = JSON.parse(readFileSync(join(SRC, "..", "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
  const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})]);
  /** `@scope/name/sub` → `@scope/name`; `name/sub` → `name`. */
  const packageOf = (spec: string) => spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");

  it.each(files.map((f) => [relative(SRC, f), f]))("%s imports only node built-ins and declared dependencies", (_name, file) => {
    const text = readFileSync(file, "utf8");
    const specs = [
      ...[...text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"'.][^"']*)["']/gm)].map((m) => m[1]!),
      ...[...text.matchAll(/\bimport\(\s*["']([^"'.][^"']*)["']\s*\)/g)].map((m) => m[1]!),
    ];
    const undeclared = specs.filter((s) => !s.startsWith("node:") && !declared.has(packageOf(s)));
    expect(undeclared).toEqual([]);
  });

  it.each(files.map((f) => [relative(SRC, f), f]))("%s does not read process.env", (_name, file) => {
    expect(readFileSync(file, "utf8")).not.toMatch(/process\.env/);
  });
});

describe("a persisted test database", () => {
  // `dataDir` is PGlite's on-disk folder; the server matrix has no such thing.
  it.skipIf(Boolean(process.env.MEMORY_TEST_DATABASE_URL))("reopens from its directory with the schema and rows intact", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createTestDatabase } = await import("../testing");
    const dir = mkdtempSync(join(tmpdir(), "memdb-"));
    try {
      const a = await createTestDatabase({ dataDir: dir });
      await a.superuser(`INSERT INTO memory.memory_banks (tenant_id, bank_id) VALUES ('t:1', 'main')`);
      await a.close();
      const b = await createTestDatabase({ dataDir: dir });
      expect(await b.superuser(`SELECT tenant_id FROM memory.memory_banks`)).toEqual([{ tenant_id: "t:1" }]);
      await b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
