import type { Agent } from "@mastra/core/agent";
import { withScope, type SqlPool } from "../db";
import { invalidInput } from "../errors";
import { formatDay } from "../recall/render";
import { factAsOf } from "../recall/arms";
import { analyzeQueryTime } from "../recall/temporal-query";
import type { MemoryScope, Viewer } from "../scope";
import type { Tally } from "./types";

export { parseTally, type Tally, type TallyBasis, type TallyStatus } from "./types";

/**
 * Counting from memory (an event ledger).
 *
 * "How many pieces of furniture did I buy?" draws on things said across many conversations.
 * A small model reading them as prose misses one, counts one twice, or adds wrongly. Here
 * every countable thing was stored as data when it was said (a fact's `tally`, written at
 * retain). The model is asked only the part it is good at — which rows the question means —
 * and code does the counting and the adding, then shows its working.
 *
 * Rows come from the database as THIS viewer, like recall: a row they may not see never
 * reaches the model.
 *
 * Things a person has are kept like an account. "I have 37 pre-1920 coins" is a balance as of
 * the day it was said; "I added a 1915-S Barber quarter" four days later is an entry against
 * it; how many they have on a date is the latest balance on or before it plus the entries
 * since, worked out in `balance`. A balance said again later replaces the earlier one; it is
 * never added to it. Nothing is written onto an old row for this: which balance is latest is
 * read from the dates.
 */

export interface TallyRequest {
  /** The question being answered. */
  question: string;
  /**
   * Words naming what is counted ("furniture", "sofa", "mattress"). A row matches when its
   * kind, item or fact text contains one. Absent: every countable thing in the bank, up to
   * `maxRows`, which suits a small bank; a large one should pass terms.
   */
  terms?: string[];
  /** Today, for questions such as "in the last three months". Default: now. */
  asOf?: Date;
  /** Count only what had been said by this moment, each fact as it stood then (recall's `knownAt`). */
  knownAt?: Date;
  /** Most rows shown to the model, oldest first. Default 200. */
  maxRows?: number;
}

export interface TallyRow {
  /** The fact the row came from. */
  id: string;
  text: string;
  tally: Tally;
  /** When it happened, or else when it was said (ISO). */
  at: string | null;
  /** How many facts told this same thing (see `mergeRows`); 1 when told once. */
  told: number;
  /** The document (conversation) the fact came from, when known. */
  source?: string | null;
  /** The end of the span it is dated by ("in April" ends April 30), when later than `at` (ISO). */
  until?: string | null;
  /**
   * Dated before the time the question names, and shown only because a balance carries
   * forward: it counts toward how many they had then, never as a thing done in that time.
   */
  before?: boolean;
}

export interface TallyResult {
  /** The rows the model chose from. */
  rows: TallyRow[];
  /** The rows it said the question counts. */
  counted: TallyRow[];
  /** How many things: each counted row is one, or its `quantity`. */
  count: number;
  /** The counted rows' amounts, summed per unit (a row with no amount adds nothing). */
  totals: { unit: string; amount: number }[];
  /** The counted rows and the arithmetic, for an answering prompt. Empty when none counted. */
  text: string;
  usage: { inputTokens: number; outputTokens: number };
}

export interface TallyDeps {
  pool: SqlPool;
  /** Picks the rows; any agent that follows instructions. */
  picker: Agent;
}

const ROW_CAP = 500;

export async function tally(deps: TallyDeps, scope: MemoryScope, viewer: Viewer, request: TallyRequest): Promise<TallyResult> {
  if (typeof request.question !== "string" || !request.question.trim()) throw invalidInput("question is required");
  const max = request.maxRows ?? 200;
  if (!Number.isInteger(max) || max < 1 || max > ROW_CAP) throw invalidInput(`maxRows must be a whole number from 1 to ${ROW_CAP}`);
  const terms = (request.terms ?? []).map((t) => t.trim()).filter(Boolean);
  // ILIKE patterns with the caller's text escaped, so a term is matched as written.
  const patterns = terms.map((t) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);

  const pinned = request.knownAt ?? null;
  const found = await withScope(deps.pool, scope, viewer, async (tx) => {
    const { rows: found } = await tx.query<{ id: string; text: string; tally: Tally; at: Date | string | null; until: Date | string | null; source: string | null }>(
      // A thing told as done cannot have happened after it was told: a later date is a slip in
      // what was said ("I just went to a workshop on March 15", said on February 26), and the
      // day it was said stands in for it, so a question about the months before is not misled.
      `WITH t AS (
         SELECT u.id, u.text, u.tally, u.document_id AS source,
                CASE WHEN u.occurred_end > u.occurred_start AND u.occurred_start <= u.mentioned_at
                     THEN least(u.occurred_end, u.mentioned_at) END AS until,
                CASE WHEN u.tally->>'status' = 'done' AND u.occurred_start > u.mentioned_at THEN u.mentioned_at
                     ELSE coalesce(u.occurred_start, u.mentioned_at) END AS at
           FROM memory.memory_units u
        WHERE u.tenant_id = $1 AND u.bank_id = $2 AND u.tally IS NOT NULL
          AND (cardinality($3::text[]) = 0
               OR u.tally->>'kind' ILIKE ANY ($3::text[]) OR u.tally->>'item' ILIKE ANY ($3::text[]) OR u.text ILIKE ANY ($3::text[]))
          AND ($5::timestamptz IS NULL OR ${factAsOf("u", "$5")})
       )
       SELECT id, text, tally, at, until, source FROM t ORDER BY at NULLS LAST, id LIMIT $4`,
      [scope.tenantId, scope.bankId, patterns, max, pinned?.toISOString() ?? null],
    );
    return found.map((r) => ({ id: r.id, text: r.text, tally: r.tally, at: r.at === null ? null : new Date(r.at).toISOString(), told: 1, source: r.source, until: r.until === null ? null : new Date(r.until).toISOString() }));
    // As known at a moment, a fact superseded since is history now: read it, and let the moment decide.
  }, { history: pinned !== null });
  const asOf = request.asOf ?? new Date();
  const window = analyzeQueryTime(request.question, asOf);
  const range = window === "none" ? null : window;
  const merged = mergeRows(found);
  // What someone had in March depends on everything up to March: with a balance or a
  // disposal among the rows, the rows before the range stay, marked, instead of being cut.
  const holdings = merged.some((r) => r.tally.basis !== undefined);
  const rows = (holdings ? upTo(merged, range) : inWindow(merged, range)).sort((a, b) => (a.at ?? "~").localeCompare(b.at ?? "~"));

  const none: TallyResult = { rows, counted: [], count: 0, totals: [], text: "", usage: { inputTokens: 0, outputTokens: 0 } };
  if (rows.length === 0) return none;

  const out = await deps.picker.generate([{ role: "user", content: pickPrompt(request.question, rows, asOf, range !== null) }], {
    modelSettings: { temperature: 0 },
  });
  const usage = { inputTokens: out.usage?.inputTokens ?? 0, outputTokens: out.usage?.outputTokens ?? 0 };
  const picked = parsePicks(out.text, rows.length);
  const counted = picked.map((n) => rows[n - 1]!);
  return { ...summarise(rows, counted), usage };
}

const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Words of four letters or more that two names share: "animal", "shelter"; never "a", "for". */
const sharesWord = (a: string, b: string) => {
  const words = new Set(norm(a).split(" ").filter((w) => w.length >= 4));
  return norm(b).split(" ").some((w) => words.has(w));
};

/** The same figure, in the same unit, from the same conversation, for things named alike. */
function sameFigureSameTalk(a: TallyRow, b: TallyRow): boolean {
  return (
    !!a.source &&
    a.source === b.source &&
    a.tally.amount === b.tally.amount &&
    a.tally.unit === b.tally.unit &&
    sharesWord(a.tally.item, b.tally.item)
  );
}

/**
 * One row per thing. A thing told in several conversations, or written as several facts, comes
 * back as several rows ("digital marketing workshop" five times, once with its $500): rows of
 * the same kind whose item names match, where one name holds the other ("writing workshop",
 * "writing workshop at a literary festival"), or where one row's fact names the other's item,
 * are one thing; so are rows of different kinds naming the same thing ("bookshelf" bought,
 * "IKEA bookshelf" assembled) when at most one gives a figure. The merged row keeps the figure
 * someone gave, the fullest name, and the date of the row with the figure (else the earliest).
 * Two different things with the same name ("coffee" bought twice) would be merged too: a
 * small model telling those apart from repeats did worse than this rule on real conversations.
 * Two figures are one thing only when one conversation gives the same figure twice for things
 * named alike ("$2,000 for a local animal shelter", filed once as fundraising and once as a
 * purchase): a small model writes one event as several facts, and kinds it does not keep apart.
 */
export function mergeRows(rows: readonly TallyRow[]): TallyRow[] {
  const out: TallyRow[] = [];
  for (const r of rows) {
    const name = norm(r.tally.item);
    const same = out.find((o) => {
      if (o.tally.status !== r.tally.status || o.tally.basis !== r.tally.basis) return false;
      // Two balances are two statements of how many, on two days: `balance` keeps the latest.
      if (r.tally.basis === "total") return false;
      const other = norm(o.tally.item);
      if (o.tally.kind !== r.tally.kind) {
        // Bought, then assembled: one bookshelf. Across kinds only the same thing by its last
        // word ("IKEA bookshelf", "bookshelf"), and never two figures, which may both count.
        if (o.tally.amount !== null && r.tally.amount !== null) return sameFigureSameTalk(o, r);
        return other === name || ` ${other}`.endsWith(` ${name}`) || ` ${name}`.endsWith(` ${other}`);
      }
      // Within a kind, a repeat may name the thing by another part of it: "wobbly leg" and
      // "kitchen table leg", where the second's fact says "fixed a wobbly leg on their kitchen table".
      return (
        other === name ||
        ` ${other} `.includes(` ${name} `) ||
        ` ${name} `.includes(` ${other} `) ||
        ` ${norm(o.text)} `.includes(` ${name} `) ||
        ` ${norm(r.text)} `.includes(` ${other} `)
      );
    });
    if (!same) {
      out.push({ ...r, tally: { ...r.tally } });
      continue;
    }
    same.told += r.told;
    if (norm(r.tally.item).length > norm(same.tally.item).length) same.tally.item = r.tally.item;
    if (same.tally.amount === null && r.tally.amount !== null) {
      Object.assign(same.tally, { amount: r.tally.amount, unit: r.tally.unit });
      [same.id, same.text, same.at] = [r.id, r.text, r.at ?? same.at];
    }
    // Told twice is still one thing: the larger quantity stands, never the sum.
    if (r.tally.quantity !== null) same.tally.quantity = Math.max(same.tally.quantity ?? 0, r.tally.quantity);
  }
  return out;
}

/** When a row's dating ends: the end of its span ("in April" ends April 30), else its day. */
const lastDay = (r: TallyRow) => Date.parse(r.until ?? r.at!);

/**
 * Only the rows inside the range the question names ("in the last four months", worked out in
 * code by recall's parser); every row when it names none. A row with no date is kept, and so is
 * one dated by a span that reaches into the range ("last month", said on May 25, is all of April,
 * and "the last month" asked on May 30 starts April 30): it may have happened inside it, and only
 * the model reading it can tell.
 */
export function inWindow(rows: readonly TallyRow[], w: { start: Date; end: Date } | null): TallyRow[] {
  if (!w) return [...rows];
  return rows.filter((r) => r.at === null || (Date.parse(r.at) <= w.end.getTime() && lastDay(r) >= w.start.getTime()));
}

/**
 * Every row up to the end of the range the question names, those before its start marked;
 * every row when it names none. A row with no date is kept, unmarked.
 */
export function upTo(rows: readonly TallyRow[], w: { start: Date; end: Date } | null): TallyRow[] {
  if (!w) return [...rows];
  return rows
    .filter((r) => r.at === null || Date.parse(r.at) <= w.end.getTime())
    .map((r) => (r.at !== null && lastDay(r) < w.start.getTime() ? { ...r, before: true } : r));
}

/** One line per row, numbered, oldest first: the date, what it is, and the fact it came from. */
export function tallyLine(r: TallyRow): string {
  const t = r.tally;
  const facts = [
    t.basis === "total" ? `they have ${t.quantity}` : t.status,
    ...(t.basis === "out" ? ["no longer theirs"] : []),
    ...(t.amount !== null ? [`${t.amount}${t.unit ? ` ${t.unit}` : ""}`] : []),
    ...(t.basis !== "total" && t.quantity && t.quantity > 1 ? [`quantity ${t.quantity}`] : []),
    ...(r.told > 1 ? [`told ${r.told} times`] : []),
    ...(r.before ? ["before the time asked about"] : []),
  ];
  const when = r.at ? `[${formatDay(new Date(r.at))}] ` : "";
  // The fact's own "When: …" part is left out: the row's date, settled in code, stands for it.
  // Shown both, a small model trusted a slipped date in the words over the row's.
  const words = r.text.split(" | ").filter((p) => !/^when:/i.test(p.trim())).join(" | ");
  return `${when}${t.kind}: ${t.item} (${facts.join("; ")}) — "${words}"`;
}

export function pickPrompt(question: string, rows: readonly TallyRow[], asOf: Date, dated = false): string {
  const holdings = rows.some((r) => r.tally.basis !== undefined);
  return [
    `Question: ${question}`,
    `Today: ${formatDay(asOf)}`,
    "",
    "Things the person told you about, one per row:",
    ...rows.map((r, i) => `${i + 1}. ${tallyLine(r)}`),
    "",
    "Which rows does the question count or add up?",
    "- A thing counts by what it is, not what it is called: a mattress is furniture, ordering something is buying it.",
    // When code has already kept only the rows inside the question's range, the model is told
    // so: left to judge dates itself, it dropped a row whose words carried a slipped date.
    dated && holdings
      ? "- Rows marked before the time asked about count only toward how many they had then; every other row is inside it: do not leave one out for its date."
      : dated
        ? "- Every row is already inside the time the question asks about: do not leave one out for its date."
        : "- Only rows inside any time the question names.",
    // Balances: the model picks the rows, code does the account (see `balance`).
    ...(holdings
      ? [
          "- \"They have N\" is how many they had on that day. For how many they have, or had at a time, pick it and every row that adds to it or takes from it, before or after it; the sum is worked out for you.",
          "- A thing no longer theirs counts as a thing done when the question asks what they sold, gave away or lost.",
          "- For what they got, made or did (bought, acquired, baked, attended), count those things, never a \"they have N\" row: what they have is not what they got.",
        ]
      : []),
    "- A planned or cancelled thing counts only when the question asks about plans or cancellations.",
    "- When two rows are the same thing told twice, pick only one of them.",
    "- A row that sums up several others (\"five workshops\") is never picked alongside them.",
    "Reply with the row numbers separated by commas, or NONE.",
  ].join("\n");
}

/** Row numbers from the model's reply, each once, in range; none for NONE or anything unreadable. */
export function parsePicks(reply: string, total: number): number[] {
  if (/^\s*none\b/i.test(reply)) return [];
  const seen = new Set<number>();
  for (const m of reply.matchAll(/\d+/g)) {
    const n = Number(m[0]);
    if (n >= 1 && n <= total) seen.add(n);
  }
  return [...seen].sort((a, b) => a - b);
}

const stem = (t: string) =>
  norm(t)
    .split(" ")
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w))
    .join(" ");

/** One item names the other ("neon tetras", "neon tetra"; "coins", "pre-1920 American coins"). */
function sameItem(a: Tally, b: Tally): boolean {
  const [x, y] = [stem(a.item), stem(b.item)];
  return x === y || ` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `);
}

const time = (r: TallyRow) => (r.at === null ? Number.NEGATIVE_INFINITY : Date.parse(r.at));

export interface Ledger {
  /** The latest balance of each thing; the ones it replaced are in `replaced`. */
  balances: TallyRow[];
  replaced: TallyRow[];
  /** Rows after the balance they belong to, or belonging to none: +quantity, or − when no longer theirs. */
  entries: { row: TallyRow; change: number }[];
  /** Rows a balance said on or after their day already includes. */
  included: TallyRow[];
  count: number;
}

/**
 * The account, when the counted rows hold a balance: the latest balance of each thing, plus
 * every other row not already in it. A row is in a balance when it names the same thing or is
 * of the same kind, and the balance was said on or after its day: "I have 37 coins" said after
 * buying a quarter includes the quarter; said before, the quarter is one more. A row naming no
 * balance's thing counts on its own (a betta besides the tank's fish). Null with no balance.
 *
 * What it can't see: a thing got before a balance, named differently and of another kind,
 * reads as one more. The extraction skill names a holding's things by what they are, so that
 * is rare; telling it apart would take the model, which this keeps out of the arithmetic.
 */
export function balance(counted: readonly TallyRow[]): Ledger | null {
  const totals = counted.filter((r) => r.tally.basis === "total").sort((a, b) => time(a) - time(b));
  if (totals.length === 0) return null;
  const accounts: TallyRow[] = [];
  const replaced: TallyRow[] = [];
  for (const r of totals) {
    const i = accounts.findIndex((a) => sameItem(a.tally, r.tally));
    if (i < 0) accounts.push(r);
    else replaced.push(accounts.splice(i, 1, r)[0]!);
  }
  const entries: Ledger["entries"] = [];
  const included: TallyRow[] = [];
  for (const r of counted) {
    if (r.tally.basis === "total") continue;
    // A later total holds a thing got before it only when it is at least as many: "they have 1"
    // cannot already hold a purchase of 2.
    const inBalance = accounts.some(
      (a) => (sameItem(a.tally, r.tally) || a.tally.kind === r.tally.kind) && time(a) >= time(r) && (a.tally.quantity ?? 0) >= (r.tally.quantity ?? 1),
    );
    if (inBalance) included.push(r);
    else entries.push({ row: r, change: (r.tally.basis === "out" ? -1 : 1) * (r.tally.quantity ?? 1) });
  }
  const count = accounts.reduce((n, a) => n + (a.tally.quantity ?? 0), 0) + entries.reduce((n, e) => n + e.change, 0);
  return { balances: accounts, replaced, entries, included, count };
}

const signed = (n: number) => (n < 0 ? `−${-n}` : `+${n}`);

/** The arithmetic, done here and shown, so the answer can state it. */
export function summarise(rows: TallyRow[], counted: TallyRow[]): Omit<TallyResult, "usage"> {
  const ledger = balance(counted);
  const count = ledger ? ledger.count : counted.reduce((n, r) => n + (r.tally.quantity ?? 1), 0);
  const byUnit = new Map<string, number>();
  for (const r of counted) {
    if (r.tally.amount === null) continue;
    const unit = r.tally.unit ?? "";
    byUnit.set(unit, (byUnit.get(unit) ?? 0) + r.tally.amount);
  }
  // An amount with no unit adding up to nothing is a model's placeholder, not a figure.
  const totals = [...byUnit.entries()].filter(([unit, amount]) => unit || amount !== 0).map(([unit, amount]) => ({ unit, amount: Math.round(amount * 100) / 100 }));
  const lines = ledger
    ? [
        ...ledger.balances.map((r) => `- Had ${r.tally.quantity}: ${tallyLine(r)}`),
        ...ledger.entries.map((e) => `- ${signed(e.change)}: ${tallyLine(e.row)}`),
        ...ledger.included.map((r) => `- Already in a later total: ${tallyLine(r)}`),
        ...ledger.replaced.map((r) => `- Replaced by a later total: ${tallyLine(r)}`),
      ]
    : counted.map((r) => `- ${tallyLine(r)}`);
  const sum = ledger ? ` (${ledger.balances.map((r) => r.tally.quantity).join(" + ")}${ledger.entries.map((e) => ` ${e.change < 0 ? "−" : "+"} ${Math.abs(e.change)}`).join("")})` : "";
  const text = counted.length
    ? [
        "Counted from what they told you (the arithmetic is done for you):",
        ...lines,
        `Count: ${count}${sum}.` + (totals.length ? ` Total: ${totals.map((t) => `${t.amount}${t.unit ? ` ${t.unit}` : ""}`).join(", ")}.` : ""),
        "A thing missing from this list may still be in the memories below: add it if it belongs.",
      ].join("\n")
    : "";
  return { rows, counted, count, totals, text };
}
