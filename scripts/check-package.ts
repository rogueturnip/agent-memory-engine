/**
 * Checks the built package the way a host will see it, before it is published:
 * every export in package.json loads from `dist`, nothing that ships names an
 * application it came from, and nothing that ships holds a credential or reads
 * one from the environment: keys for models (judges included) always come from
 * the host that sets the engine up, through its options.
 *
 *   bun run build && bun scripts/check-package.ts
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { scanSensitive } from "../src/retain/defense";

const ROOT = join(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  exports: Record<string, string | { types: string; import: string }>;
  files: string[];
};
const problems: string[] = [];

for (const [entry, target] of Object.entries(pkg.exports)) {
  if (typeof target === "string") continue;
  for (const file of [target.types, target.import]) {
    if (!existsSync(join(ROOT, file))) problems.push(`${entry}: ${file} is missing (run the build first)`);
  }
  if (entry.startsWith("./testing")) continue; // needs the optional PGlite peer; covered by the test suite
  try {
    await import(pathToFileURL(join(ROOT, target.import)).href);
  } catch (e) {
    problems.push(`${entry}: does not load: ${(e as Error).message}`);
  }
}

/**
 * Applications this engine has served. It ships to any host, so their names
 * must never appear in what it ships. Kept as SHA-256 of the lowercased word,
 * so this public check does not itself name them.
 */
const HOST_NAME_HASHES = new Set([
  "5781d5248ca06ec44bba4b24203b2e95abc74954a4f0318a0f5abe2c2313030c",
  "6327edcd49b6d1c472c67a2f065d679511ec937fc68ed0987ba2d9b11741ebb6",
]);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const walk = (p: string): string[] => (statSync(p).isDirectory() ? readdirSync(p).flatMap((n) => walk(join(p, n))) : [p]);
for (const shipped of pkg.files.map((f) => join(ROOT, f)).filter(existsSync).flatMap(walk)) {
  const name = shipped.slice(ROOT.length + 1);
  const text = readFileSync(shipped, "utf8");
  const words = new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);
  if ([...words].some((w) => HOST_NAME_HASHES.has(sha256(w)))) problems.push(`${name} names a host application`);
  // Code that reads the environment would pick up a key the host never passed.
  if (/\.(c|m)?js$/.test(name) && /\bprocess\s*\.\s*env\b/.test(text)) problems.push(`${name} reads process.env`);
  // The engine's own secret detector, over everything that ships.
  for (const hit of scanSensitive(text)) problems.push(`${name} holds what looks like a credential (${hit.category})`);
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`package ok: ${Object.keys(pkg.exports).length} exports, no host names, no credentials, no environment reads`);
