/**
 * The climb toward Hindsight's LongMemEval-S score, one lever at a time
 *.
 *
 *   bun --env-file=<secrets> scripts/eval-ablations.ts --pg <url> --db <manifest> --out <dir> [--only name,name] [--repeat n]
 *
 * Every configuration replays the SAME saved ingestion (--db manifest + --pg
 * database from the baseline run), so a configuration costs only its answers.
 * Each runs the normal eval CLI in its own process; this script only chooses
 * the flags and collects the results into one table (results.json + table.md).
 *
 * Answering is not deterministic: on 50 questions two runs of the same
 * configuration differed by 4 points with identical retrieval. `--repeat n`
 * answers each configuration n times and reports the mean and the range, so a
 * lever is only credited when it beats that noise.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

interface Config {
  name: string;
  /** What this configuration changes, for the table. */
  change: string;
  args: string[];
  env?: Record<string, string>;
}

const RERANK = ["--reranker", "cohere/rerank-v5-pro"];
const BEST = ["--prompt", "skill", ...RERANK, "--recall-tokens", "8192"];
const ALL = [...BEST, "--chunks"];

export const CONFIGS: Config[] = [
  // Re-answers the baseline on the current code, so every lever below is compared like for like.
  { name: "base", change: "baseline on current code", args: [] },
  {
    name: "skill",
    change: "memory-answering skill",
    args: ["--prompt", "skill"],
  },
  { name: "rerank", change: "cross-encoder reranker", args: RERANK },
  {
    name: "budget",
    change: "8k recall budget",
    args: ["--recall-tokens", "8192"],
  },
  { name: "chunks", change: "source excerpts", args: ["--chunks"] },
  { name: "all", change: "all four together", args: ALL },
  // "best" drops source excerpts after one bad single run; three runs later it scored below "all" (88% vs 90.7% on Sonnet).
  {
    name: "best",
    change: "skill + reranker + 8k budget (no excerpts)",
    args: BEST,
  },
  {
    name: "best-sonnet",
    change: "best + Claude Sonnet 5.5 answering",
    args: BEST,
    env: { MEMORY_EVAL_ANSWER: "vercel/anthropic/claude-sonnet-5.5" },
  },
  {
    name: "skill-sonnet",
    change: "memory-answering skill + Claude Sonnet 5.5 answering",
    args: ["--prompt", "skill"],
    env: { MEMORY_EVAL_ANSWER: "vercel/anthropic/claude-sonnet-5.5" },
  },
  {
    name: "all-sonnet",
    change: "all four + Claude Sonnet 5.5 answering",
    args: ALL,
    env: { MEMORY_EVAL_ANSWER: "vercel/anthropic/claude-sonnet-5.5" },
  },
  {
    name: "all-opus",
    change: "all four + Claude Opus 5.5 answering",
    args: ALL,
    env: { MEMORY_EVAL_ANSWER: "vercel/anthropic/claude-opus-5.5" },
  },
  {
    name: "dates",
    change: "all four + both dates and weekdays (shared renderer)",
    args: ALL,
  },
  {
    name: "dates-time",
    change: "dates + memories oldest first",
    args: [...ALL, "--order", "time"],
  },
  {
    name: "dates-think",
    change: "dates + answerer reasons first",
    args: [...ALL, "--think"],
  },
  {
    name: "dates-time-think",
    change: "dates + oldest first + reasons first",
    args: [...ALL, "--order", "time", "--think"],
  },
  {
    name: "keep-covered",
    change: "dates + recall keeps raw facts a recalled observation covers (the old default)",
    args: [...ALL, "--keep-covered-facts"],
  },
  {
    name: "all-terra",
    change: "all four + GPT-6.1 Terra answering",
    args: ALL,
    env: { MEMORY_EVAL_ANSWER: "vercel/openai/gpt-6.1-terra" },
  },
  {
    name: "all-luna",
    change: "all four + GPT-6 Luna answering",
    args: ALL,
    env: { MEMORY_EVAL_ANSWER: "vercel/openai/gpt-6-luna" },
  },
];

interface Summary {
  accuracy: number | null;
  byType: Record<string, { n: number; accuracy: number | null }>;
  abstention: { n: number; accuracy: number | null };
  evidenceRecall: number | null;
  leakedFacts: number;
  errors: number;
  tokens: { answer: { inputTokens: number; outputTokens: number } };
}

function main() {
  const { values } = parseArgs({
    options: {
      pg: { type: "string" },
      db: { type: "string" },
      out: { type: "string" },
      only: { type: "string" },
      sample: { type: "string", default: "50" },
      seed: { type: "string", default: "1" },
      "held-out-from": { type: "string" },
      repeat: { type: "string", default: "1" },
    },
  });
  if (!values.db || !values.out)
    throw new Error("--db (the baseline's manifest) and --out are required");
  if (!existsSync(`${values.db}.ingested.json`))
    throw new Error(
      `no ingestion manifest at ${values.db}.ingested.json — run the baseline first`,
    );
  const only = values.only?.split(",").map((s) => s.trim());
  const configs = CONFIGS.filter((c) => !only || only.includes(c.name));
  mkdirSync(values.out, { recursive: true });

  const repeat = Math.max(1, Number(values.repeat));
  const rows: {
    name: string;
    change: string;
    summary: Summary | null;
    runs: (number | null)[];
    exit: number | null;
  }[] = [];
  for (const c of configs) {
    console.log(`▶ ${c.name}: ${c.change}`);
    const runs: { summary: Summary | null; exit: number | null }[] = [];
    for (let r = 1; r <= repeat; r++) {
      const dir = join(values.out, repeat > 1 ? `${c.name}-r${r}` : c.name);
      const res = spawnSync(
        process.execPath,
        [
          "scripts/eval-longmemeval.ts",
          "--variant",
          "s",
          "--sample",
          values.sample!,
          "--seed",
          values.seed!,
          ...(values["held-out-from"]
            ? ["--held-out-from", values["held-out-from"]]
            : []),
          "--db",
          values.db,
          ...(values.pg ? ["--pg", values.pg] : []),
          "--out",
          dir,
          ...c.args,
        ],
        {
          stdio: ["ignore", "ignore", "inherit"],
          env: { ...process.env, ...c.env },
        },
      );
      const file = join(dir, "summary.json");
      const summary = existsSync(file)
        ? (JSON.parse(readFileSync(file, "utf8")) as { summary: Summary })
            .summary
        : null;
      runs.push({ summary, exit: res.status });
      console.log(
        summary
          ? `  ${summary.accuracy}% (leaks ${summary.leakedFacts}, errors ${summary.errors})`
          : `  failed (exit ${res.status})`,
      );
    }
    const ok = runs.flatMap((r) => (r.summary ? [r.summary] : []));
    rows.push({
      name: c.name,
      change: c.change,
      summary: ok.length ? mean(ok) : null,
      runs: runs.map((r) => r.summary?.accuracy ?? null),
      exit: runs.at(-1)?.exit ?? null,
    });
  }

  writeFileSync(
    join(values.out, "results.json"),
    JSON.stringify(rows, null, 2),
  );
  const types = [
    ...new Set(rows.flatMap((r) => Object.keys(r.summary?.byType ?? {}))),
  ].sort();
  const range = (r: (typeof rows)[number]) => {
    const a = r.runs.filter((x): x is number => x !== null);
    return a.length > 1 ? ` (${Math.min(...a)}–${Math.max(...a)})` : "";
  };
  const head = `| Config | Change | Overall | ${types.join(" | ")} | Abstention | Leaks |`;
  const sep = `|${"---|".repeat(5 + types.length)}`;
  const body = rows.map((r) =>
    r.summary
      ? `| ${r.name} | ${r.change} | **${r.summary.accuracy}%**${range(r)} | ${types.map((t) => `${r.summary!.byType[t]?.accuracy ?? "—"}%`).join(" | ")} | ${r.summary.abstention.accuracy ?? "—"}% | ${r.summary.leakedFacts} |`
      : `| ${r.name} | ${r.change} | failed | ${types.map(() => "—").join(" | ")} | — | — |`,
  );
  writeFileSync(
    join(values.out, "table.md"),
    [head, sep, ...body].join("\n") + "\n",
  );
  console.log([head, sep, ...body].join("\n"));
}

const avg = (xs: (number | null)[]) => {
  const a = xs.filter((x): x is number => x !== null);
  return a.length
    ? Math.round((a.reduce((s, x) => s + x, 0) / a.length) * 10) / 10
    : null;
};

/** The mean of several runs of one configuration (accuracies averaged; leaks and errors summed). */
export function mean(runs: Summary[]): Summary {
  const types = [...new Set(runs.flatMap((r) => Object.keys(r.byType)))];
  return {
    ...runs[0]!,
    accuracy: avg(runs.map((r) => r.accuracy)),
    byType: Object.fromEntries(
      types.map((t) => [
        t,
        {
          n: runs[0]!.byType[t]?.n ?? 0,
          accuracy: avg(runs.map((r) => r.byType[t]?.accuracy ?? null)),
        },
      ]),
    ),
    abstention: {
      n: runs[0]!.abstention.n,
      accuracy: avg(runs.map((r) => r.abstention.accuracy)),
    },
    leakedFacts: runs.reduce((s, r) => s + r.leakedFacts, 0),
    errors: runs.reduce((s, r) => s + r.errors, 0),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) main();
