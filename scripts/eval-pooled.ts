/**
 * Score ablation configs on SEVERAL built question sets and pool them.
 *
 *   bun --env-file=<secrets> scripts/eval-pooled.ts --pg <url> --out <dir> --only dates,new-idea \
 *     --set A=<manifest>@1 --set B=<manifest>@1:2 --set C=<manifest>@1:2:3 [--repeat 3]
 *
 * One 50-question set swings about ±6 points with the questions drawn, so an
 * idea is judged on every built set together, never on a favourable one. Each
 * set runs through eval-ablations.ts (same configs, same repeats); the pooled
 * score is the mean of the set means (the sets are the same size).
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

interface Row {
  name: string;
  change: string;
  summary: { accuracy: number | null; leakedFacts: number } | null;
}

/** `A=/path/manifest@1:2` → the set's name, manifest and `--held-out-from`/`--seed` args. */
export function parseSet(spec: string): { name: string; db: string; args: string[] } {
  const m = /^([^=]+)=(.+)@([\d:]+)$/.exec(spec);
  if (!m) throw new Error(`--set must look like NAME=<manifest>@<seed[:seed...]>, got ${spec}`);
  const seeds = m[3]!.split(":");
  const heldOut = seeds.slice(0, -1);
  return { name: m[1]!, db: m[2]!, args: ["--seed", seeds.at(-1)!, ...(heldOut.length ? ["--held-out-from", heldOut.join(",")] : [])] };
}

/** Mean of the per-set accuracies; null when any set failed (a partial pool would flatter). */
export function pool(perSet: (number | null)[]): number | null {
  const scores = perSet.filter((x): x is number => x !== null);
  if (scores.length === 0 || scores.length < perSet.length) return null;
  return Math.round((scores.reduce((s, x) => s + x, 0) / scores.length) * 10) / 10;
}

function main() {
  const { values } = parseArgs({
    options: {
      pg: { type: "string" },
      out: { type: "string" },
      only: { type: "string" },
      set: { type: "string", multiple: true },
      repeat: { type: "string", default: "3" },
    },
  });
  if (!values.out || !values.only || !values.set?.length) throw new Error("--out, --only and at least one --set are required");
  const sets = values.set.map(parseSet);

  const bySet = new Map<string, Row[]>();
  for (const s of sets) {
    console.log(`■ set ${s.name}`);
    const dir = join(values.out, s.name);
    const res = spawnSync(
      process.execPath,
      ["scripts/eval-ablations.ts", "--db", s.db, ...s.args, ...(values.pg ? ["--pg", values.pg] : []), "--out", dir, "--only", values.only, "--repeat", values.repeat!],
      { stdio: ["ignore", "inherit", "inherit"], env: process.env },
    );
    if (res.status !== 0) throw new Error(`set ${s.name} failed (exit ${res.status})`);
    bySet.set(s.name, JSON.parse(readFileSync(join(dir, "results.json"), "utf8")) as Row[]);
  }

  const names = values.only.split(",").map((x) => x.trim());
  const head = `| Config | ${sets.map((s) => s.name).join(" | ")} | Pooled | Leaks |`;
  const sep = `|${"---|".repeat(sets.length + 3)}`;
  const body = names.map((n) => {
    const rows = sets.map((s) => bySet.get(s.name)!.find((r) => r.name === n)?.summary ?? null);
    const acc = rows.map((r) => r?.accuracy ?? null);
    const leaks = rows.reduce((t, r) => t + (r?.leakedFacts ?? 0), 0);
    return `| ${n} | ${acc.map((a) => (a === null ? "failed" : `${a}%`)).join(" | ")} | **${pool(acc) ?? "—"}%** | ${leaks} |`;
  });
  const table = [head, sep, ...body].join("\n");
  writeFileSync(join(values.out, "pooled.md"), table + "\n");
  console.log(table);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
