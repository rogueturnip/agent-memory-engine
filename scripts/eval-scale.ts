/**
 * Scale: how retain and recall hold up as memory grows, for one big tenant and
 * for many tenants side by side in one database.
 *
 *   bun scripts/eval-scale.ts --pg <url> --out <dir> [--single 1000,10000,50000,100000] [--tenants 100] [--per-tenant 1000]
 *
 * No model is called. Facts are stored in `chunks` mode (one fact per item, as a
 * host files structured events) and embedded by a local 1,536-dimension hash
 * embedder, so what is measured is the engine and Postgres: inserts, links,
 * the HNSW and BM25 indexes, row-level security and fusion. A host's embedding
 * and extraction calls come on top and depend on its provider.
 *
 * Every tenant gets planted "needle" facts; recall must find its own needle and
 * never return a row from another tenant (the isolation check).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createMemoryEngine, type MemoryEngine } from "../src/engine";
import type { SqlPool } from "../src/db";
import { renderAll } from "../src/migrations";
import { SYSTEM, type MemoryScope, type Viewer } from "../src/scope";
import { hashEmbedder } from "../src/testing/models";

const DIMENSIONS = 1536;
const VIEWER: Viewer = { userId: "scale-user", audiences: [] };
const QUERIES = 60;

// A vocabulary wide enough that BM25 and vectors both have work to do.
const PEOPLE = ["Ana", "Ben", "Chen", "Dara", "Eli", "Fatima", "Gus", "Hana", "Ivan", "Jade", "Kofi", "Lena", "Milo", "Nadia", "Omar", "Priya", "Quinn", "Rosa", "Sami", "Tara"];
const VERBS = ["booked", "cancelled", "moved", "paid for", "asked about", "reviewed", "shipped", "planned", "finished", "started", "renewed", "returned"];
const THINGS = ["the dentist appointment", "a flight to Lisbon", "the quarterly report", "the gym membership", "a birthday dinner", "the car service", "the kitchen renovation", "a piano lesson", "the team offsite", "the insurance claim", "a hiking trip", "the server migration", "the book club", "a yoga class", "the tax return", "the garden fence", "a concert ticket", "the lease renewal", "a sales demo", "the vet visit"];
const WHEN = ["on Monday", "last week", "in March", "before the holidays", "yesterday", "this morning", "after lunch", "on the weekend", "in the spring", "at the end of the month"];
const DETAIL = ["for 3 people", "at 9am", "with a 10% discount", "for the second time", "after two reminders", "with the new supplier", "using the shared card", "as a surprise", "without any changes", "at the usual place"];

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
const pick = <T,>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
const fact = (r: () => number, i: number) => `${pick(r, PEOPLE)} ${pick(r, VERBS)} ${pick(r, THINGS)} ${pick(r, WHEN)} ${pick(r, DETAIL)} (note ${i}).`;
const needle = (tenant: string) => `The locker code for ${tenant} is ${tenant.replace(/\W/g, "").slice(-6).toUpperCase()}-7731, kept by the night porter.`;

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!);
};

async function fill(engine: MemoryEngine, scope: MemoryScope, from: number, to: number, seed: number): Promise<number> {
  const r = rng(seed + from);
  const started = performance.now();
  const BATCH = 200;
  for (let i = from; i < to; i += BATCH) {
    const n = Math.min(BATCH, to - i);
    const eventDate = (k: number) => new Date(Date.UTC(2025, 0, 1) + ((i + k) % 700) * 86_400_000);
    await engine.retain(scope, SYSTEM, { mode: "chunks", items: Array.from({ length: n }, (_, k) => ({ content: fact(r, i + k), eventDate: eventDate(k) })) });
  }
  return ((to - from) / (performance.now() - started)) * 1000;
}

async function measure(engine: MemoryEngine, scope: MemoryScope, seed: number) {
  const r = rng(seed);
  const ms: number[] = [];
  for (let q = 0; q < QUERIES; q++) {
    const query = `When did ${pick(r, PEOPLE)} ${pick(r, VERBS)} ${pick(r, THINGS)}?`;
    const t = performance.now();
    await engine.recall(scope, VIEWER, { query, budget: "mid", maxTokens: 2048 });
    ms.push(performance.now() - t);
  }
  const t = performance.now();
  const found = (await engine.recall(scope, VIEWER, { query: `What is the locker code for ${scope.tenantId}?`, budget: "mid", maxTokens: 2048 })).results.some((f) => f.text.includes("7731"));
  ms.push(performance.now() - t);
  return { p50: pct(ms, 50), p95: pct(ms, 95), needleFound: found };
}

async function rows(pool: { query(text: string, params?: unknown[]): Promise<{ rows: { n: string }[] }> }, tenant?: string) {
  const { rows: r } = await pool.query(tenant ? `SELECT count(*)::text AS n FROM memory.memory_units WHERE tenant_id = $1` : `SELECT count(*)::text AS n FROM memory.memory_units`, tenant ? [tenant] : []);
  return Number(r[0]!.n);
}

async function main() {
  const { values } = parseArgs({
    options: {
      pg: { type: "string" },
      out: { type: "string" },
      single: { type: "string", default: "1000,10000,50000,100000" },
      tenants: { type: "string", default: "100" },
      "per-tenant": { type: "string", default: "1000" },
    },
  });
  if (!values.pg || !values.out) throw new Error("--pg and --out are required");
  mkdirSync(values.out, { recursive: true });
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: values.pg, max: 16 });
  const { rows: ready } = await pool.query<{ ok: boolean }>(`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'memory') AS ok`);
  if (!ready[0]?.ok) await pool.query(renderAll({ dimensions: DIMENSIONS }));
  const engine = createMemoryEngine({
    pool: pool as unknown as SqlPool,
    jobs: { enqueue: async () => undefined },
    models: { extractor: "unused", consolidator: "unused", reflector: "unused" },
    config: { enableAutoConsolidation: false },
    embed: hashEmbedder(DIMENSIONS),
  });
  const result: Record<string, unknown> = { dimensions: DIMENSIONS, queriesPerPoint: QUERIES + 1, postgres: (await pool.query<{ server_version: string }>("SHOW server_version")).rows[0]!.server_version };

  // 1. One tenant, growing.
  const big: MemoryScope = { tenantId: "tenant:big", bankId: "main" };
  await engine.banks.ensure(big);
  await engine.retain(big, SYSTEM, { mode: "chunks", items: [{ content: needle(big.tenantId) }] });
  const single: unknown[] = [];
  let have = 0;
  for (const target of values.single!.split(",").map(Number)) {
    const perSecond = await fill(engine, big, have, target, 1);
    have = target;
    const m = await measure(engine, big, target);
    const point = { facts: await rows(pool, big.tenantId), retainPerSecond: Math.round(perSecond), recallP50: m.p50, recallP95: m.p95, needleFound: m.needleFound };
    single.push(point);
    console.log("single", JSON.stringify(point));
  }
  result["single"] = single;

  // 2. Many tenants in the same database (next to the big one).
  const n = Number(values.tenants);
  const per = Number(values["per-tenant"]);
  const started = performance.now();
  const scopes: MemoryScope[] = [];
  for (let t = 0; t < n; t++) {
    const scope = { tenantId: `tenant:${String(t).padStart(4, "0")}`, bankId: "main" };
    scopes.push(scope);
    await engine.banks.ensure(scope);
    await engine.retain(scope, SYSTEM, { mode: "chunks", items: [{ content: needle(scope.tenantId) }] });
    await fill(engine, scope, 0, per, 100 + t);
    if (t % 10 === 9) console.log(`tenants ${t + 1}/${n}`);
  }
  const fillSeconds = (performance.now() - started) / 1000;
  const lat: number[] = [];
  let needles = 0;
  let leaks = 0;
  const r = rng(7);
  for (let q = 0; q < 300; q++) {
    const scope = pick(r, scopes);
    const t = performance.now();
    const out = await engine.recall(scope, VIEWER, { query: `What is the locker code for ${scope.tenantId}?`, budget: "mid", maxTokens: 2048 });
    lat.push(performance.now() - t);
    if (out.results.some((f) => f.text.includes(`code for ${scope.tenantId} `))) needles++;
    // Another tenant's needle names that tenant; any of them here is a leak.
    leaks += out.results.filter((f) => f.text.includes("locker code for") && !f.text.includes(`code for ${scope.tenantId} `)).length;
  }
  const big2 = await measure(engine, big, 999);
  result["multi"] = {
    tenants: n,
    factsPerTenant: per,
    totalFacts: await rows(pool),
    retainPerSecond: Math.round((n * per) / fillSeconds),
    recallP50: pct(lat, 50),
    recallP95: pct(lat, 95),
    queries: lat.length,
    ownNeedleFound: `${needles}/${lat.length}`,
    rowsFromOtherTenants: leaks,
    bigTenantAfter: big2,
  };
  console.log("multi", JSON.stringify(result["multi"]));
  writeFileSync(join(values.out, "scale.json"), JSON.stringify(result, null, 2));
  await pool.end();
}

await main();
