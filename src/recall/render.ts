import { isCoarseRange } from "./fusion";
import { describeOrigin } from "../origin";
import type { RecallChunk, RecallFact, Speaker } from "./types";

/**
 * Recalled facts as a model reads them — one renderer for the host's agents and
 * the evals, so a score measures what the agents actually see.
 *
 * A fact carries two dates that answer different questions: when it HAPPENED
 * and when it was SAID. "The thing I mentioned on Tuesday" is found by the
 * second; "how long ago was the trip" by the first. Both are shown whenever
 * they differ, with the weekday, because people speak in weekdays.
 */

const DAY = new Intl.DateTimeFormat("en-US", { weekday: "short", year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
const MONTH = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "long", timeZone: "UTC" });
const DAY_MS = 86_400_000;

const TIME = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" });

export const formatDay = (d: Date): string => DAY.format(d);
const formatTime = (d: Date): string => `${TIME.format(d)} UTC`;

type Dated = Pick<RecallFact, "occurredStart" | "occurredEnd" | "mentionedAt">;

/** `time`: show the time it was said. `asOf`: today, so each date says how many days before it was. */
export type DateOptions = { time?: boolean; asOf?: Date };

const toDate = (iso: string | null) => (iso ? new Date(iso) : null);
const sameDay = (a: Date, b: Date) => Math.floor(a.getTime() / DAY_MS) === Math.floor(b.getTime() / DAY_MS);

/** When it happened, at the precision it was recorded: a day, a month or a year. */
function happened(start: Date, end: Date | null): string {
  if (!isCoarseRange(start, end)) return formatDay(start);
  return end!.getTime() - start.getTime() > 40 * DAY_MS ? String(start.getUTCFullYear()) : MONTH.format(start);
}

/**
 * How far a day is from today, counted in code: "37 days before today", "today", "in 3 days".
 * Small models get "how many days ago" and "in the last four months" wrong when they do the
 * calendar arithmetic themselves.
 */
export function daysFrom(day: Date, asOf: Date): string {
  const n = Math.floor(asOf.getTime() / DAY_MS) - Math.floor(day.getTime() / DAY_MS);
  if (n === 0) return "today";
  if (n === 1) return "1 day before today";
  if (n === -1) return "in 1 day";
  return n > 0 ? `${n} days before today` : `in ${-n} days`;
}

/**
 * The time between two days, counted in code: "Sun, Feb 26, 2023 → Sun, Mar 19, 2023: 21 days
 * (3 weeks); 22 counting both days". Weeks and months are given whole with what is left over, and
 * months are calendar months ("1 month and 21 days"), so a model never divides or carries itself.
 * A small model writes "February 26 → March 19 = 26 days" when left to do it.
 */
export function span(from: Date, to: Date): string {
  const [a, b] = from.getTime() <= to.getTime() ? [from, to] : [to, from];
  const days = Math.floor(b.getTime() / DAY_MS) - Math.floor(a.getTime() / DAY_MS);
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  const parts = [plural(days, "day")];
  if (days >= 7) parts.push(days % 7 ? `${plural(Math.floor(days / 7), "week")} and ${plural(days % 7, "day")}` : plural(days / 7, "week"));
  let months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  if (b.getUTCDate() < a.getUTCDate()) months--;
  if (months >= 1) {
    const anchor = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + months, a.getUTCDate()));
    const rest = Math.floor(b.getTime() / DAY_MS) - Math.floor(anchor.getTime() / DAY_MS);
    parts.push(rest ? `${plural(months, "month")} and ${plural(rest, "day")}` : plural(months, "month"));
  }
  const order = from.getTime() <= to.getTime() ? `${formatDay(a)} → ${formatDay(b)}` : `${formatDay(b)} back to ${formatDay(a)}`;
  return `${order}: ${parts[0]}${parts.length > 1 ? ` (${parts.slice(1).join("; ")})` : ""}; ${days + 1} counting both days`;
}

/**
 * The time range a question names, as a line above the memories: the range was worked out in
 * code (see `RecallResult.timeWindow`), so the model only has to compare dates, not compute them.
 */
export function timeWindowLine(window: { start: string; end: string }, asOf?: Date): string {
  const start = new Date(window.start);
  const end = new Date(window.end);
  const range = sameDay(start, end) ? formatDay(start) : `${formatDay(start)} to ${formatDay(end)}`;
  return `The question is about ${range}${asOf ? ` (today is ${formatDay(asOf)})` : ""}.`;
}

/**
 * `[Sat, May 20, 2023; mentioned Tue, May 23, 2023]`, or `""` for an undated fact. With `time`,
 * the time it was said too (`mentioned Sun, May 28, 2023, 2:10 PM UTC`), for telling apart two
 * things said the same day: "about 1,250 followers" in the morning, "close to 1,300" that evening.
 */
export function memoryDate(f: Dated, opts: DateOptions = {}): string {
  const start = toDate(f.occurredStart);
  const said = toDate(f.mentionedAt);
  const at = said && opts.time ? `, ${formatTime(said)}` : "";
  // With `asOf`, the first day shown says how long before today it was. A month or a year is
  // left as it is: "about 300 days" would claim a precision the memory never had.
  const ago = (d: Date) => (opts.asOf ? `, ${daysFrom(d, opts.asOf)}` : "");
  if (!start) return said ? `[mentioned ${formatDay(said)}${ago(said)}${at}]` : "";
  const coarse = isCoarseRange(start, toDate(f.occurredEnd));
  const when = happened(start, toDate(f.occurredEnd)) + (coarse ? "" : ago(start));
  if (said && !sameDay(start, said)) return `[${when}; mentioned ${formatDay(said)}${at}]`;
  return at ? `[${when}; mentioned at ${formatTime(said!)}]` : `[${when}]`;
}

/**
 * A document or external source is named after the fact ("(from the document
 * "Lease.pdf")"). A conversation is not: it is the default, and its thread id
 * is for the host, never the model.
 */
type Line = Dated &
  Pick<RecallFact, "text"> & { origins?: RecallFact["origins"]; earlier?: RecallFact["earlier"]; inferred?: boolean; type?: RecallFact["type"] };

export function memoryLine(f: Line, opts: DateOptions = {}): string {
  const date = memoryDate(f, opts);
  const named = (f.origins ?? []).filter((o) => o.kind !== "conversation").map(describeOrigin);
  let line = named.length ? `${f.text} (from ${named.join("; ")})` : f.text;
  // A correction or an update carries what it replaced: the current value reads first, and a
  // question about the earlier one ("before Denver", "my previous best") still has it.
  const corrected = (f.earlier ?? []).filter((e) => e.kind !== "updates");
  const before = (f.earlier ?? []).filter((e) => e.kind === "updates");
  if (corrected.length) line += ` (a correction: earlier remembered as ${corrected.map((e) => `"${e.text}"`).join(", ")})`;
  if (before.length) line += ` (before this: ${before.map((e) => `"${e.text}"${e.until ? ` until ${formatDay(new Date(e.until))}` : ""}`).join("; ")})`;
  // A fact extraction concluded is said as one ("it sounds like…"). An observation is a conclusion
  // too, but one drawn across what was said: its own heading says it is a summary, and marking it
  // here would have every count and habit hedged.
  if (f.inferred && f.type !== "observation") line += " (inferred, not said)";
  return date ? `${date} ${line}` : line;
}

/**
 * A list of memories as a model reads them. A memory said on the same day as another in the list
 * carries the time it was said, so the later of the two can be told apart from the earlier; the
 * rest show the day alone.
 */
export function memoryLines(facts: readonly Line[], opts: { asOf?: Date } = {}): string[] {
  const dayOf = (f: Line) => (f.mentionedAt ? Math.floor(Date.parse(f.mentionedAt) / DAY_MS) : NaN);
  const perDay = new Map<number, number>();
  for (const f of facts) {
    const d = dayOf(f);
    if (!Number.isNaN(d)) perDay.set(d, (perDay.get(d) ?? 0) + 1);
  }
  return facts.map((f) => memoryLine(f, { time: (perDay.get(dayOf(f)) ?? 0) > 1, asOf: opts.asOf }));
}

/**
 * Who said each memory, as headed lists: what the person told you first, then summaries that
 * merge both, then what you (the assistant) told them. A model answering "how much will I save
 * on the train?" must use the person's "$10, my friend said", not its own fare estimate from the
 * same chat; with both in one list a smaller model takes whichever is more detailed. Within each
 * list the order given is kept (relevance, or time).
 */
const SECTIONS: readonly [Speaker | null, string][] = [
  ["person", "What they told you (their own words: the source for facts about their life)"],
  ["both", "Summaries of what they told you together with what you told them (check who said each part)"],
  ["assistant", "What you told them (your own suggestions, estimates and answers: they answer \"what did you tell me\", not facts about their life)"],
  [null, "Other memories"],
];

export function memorySections(facts: readonly (Line & { speaker?: Speaker | null })[], opts: { asOf?: Date } = {}): string {
  const lines = memoryLines(facts, opts);
  const blocks: string[] = [];
  for (const [speaker, heading] of SECTIONS) {
    const mine = lines.filter((_, i) => (facts[i]!.speaker ?? null) === speaker);
    if (mine.length) blocks.push(`${heading}:\n${mine.map((l) => `- ${l}`).join("\n")}`);
  }
  return blocks.join("\n\n");
}

/** Oldest first, undated last: the latest value and every item of a count sit in reading order. */
export function chronological<T extends Dated>(facts: readonly T[]): T[] {
  const key = (f: Dated) => {
    const t = Date.parse(f.occurredStart ?? f.mentionedAt ?? "");
    return Number.isNaN(t) ? Infinity : t;
  };
  return [...facts].sort((a, b) => Number(key(a) > key(b)) - Number(key(a) < key(b)));
}

// ---------------------------------------------------------------------------------------------
// Source excerpts: the words a memory came from
// ---------------------------------------------------------------------------------------------

type Turn = { role: string; content: string };

const STOP = new Set(
  "about after again also been before being could does doing from have having here into just like more most much only other over same some such than that their them then there these they this those through very want were what when where which while will with would your yours".split(" "),
);
const words = (t: string) => new Set((t.toLowerCase().match(/[\p{L}\p{N}$]{3,}/gu) ?? []).filter((w) => !STOP.has(w)));

/** JSON string text without its quotes, read back; a piece cut mid-escape is read as best it can be. */
function unescapeJson(s: string): string {
  try {
    return JSON.parse(`"${s}"`) as string;
  } catch {
    return s.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
}

/**
 * A chunk of a retained conversation, as its turns; null for anything else (a document's text).
 * A turn too long for one chunk is split across several (retain's chunking): its first piece
 * still names the speaker, and the pieces after it are marked as the same turn continued.
 */
function turnsOf(text: string): Turn[] | null {
  try {
    const v: unknown = JSON.parse(text);
    if (!Array.isArray(v) || v.length === 0) return null;
    const turns = v.filter((t): t is Turn => typeof t === "object" && t !== null && typeof (t as Turn).role === "string" && typeof (t as Turn).content === "string");
    return turns.length === v.length ? turns : null;
  } catch {
    const head = /^\[?\{"role":"(\w+)","content":"/.exec(text);
    if (head) return [{ role: head[1]!, content: unescapeJson(text.slice(head[0].length).replace(/"\}\]?$/, "")) }];
    if (/"\}\]?$/.test(text)) return [{ role: "continued", content: unescapeJson(text.replace(/"\}\]?$/, "")) }];
    return null;
  }
}

/** The turn that shares the most words with the memory; -1 when none shares any. */
function bestTurn(turns: readonly Turn[], fact: string): number {
  const want = words(fact);
  let best = -1;
  let bestScore = 0;
  turns.forEach((t, i) => {
    let n = 0;
    for (const w of words(t.content)) if (want.has(w)) n++;
    // The person's own turn wins a tie: it is the source for facts about their life.
    const score = n + (t.role === "user" ? 0.5 : 0);
    if (n > 0 && score > bestScore) [best, bestScore] = [i, score];
  });
  return best;
}

const cut = (t: string, max: number) => {
  const flat = t.replace(/\s+/g, " ").trim();
  return [...flat].length <= max ? flat : `${[...flat].slice(0, max).join("")}…`;
};

/**
 * At most `max` characters of a long turn: the stretch holding the most of `want`'s words, so
 * the detail a memory or a question points at is in it, even past the turn's opening. A turn
 * that fits is kept whole; with no word to look for, its opening is kept.
 */
export function windowOf(t: string, max: number, want: ReadonlySet<string>): string {
  const flat = t.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  if (chars.length <= max) return flat;
  const lower = chars.join("").toLowerCase();
  const hits: number[] = [];
  for (const m of lower.matchAll(/[\p{L}\p{N}$]{3,}/gu)) if (want.has(m[0])) hits.push([...lower.slice(0, m.index)].length);
  let start = 0;
  let most = 0;
  // Each window starts a little before a hit, so the words leading into it are kept.
  for (const h of hits) {
    const from = Math.max(0, Math.min(h - Math.floor(max / 8), chars.length - max));
    const n = hits.filter((x) => x >= from && x < from + max).length;
    if (n > most) [start, most] = [from, n];
  }
  // Whole words only, inside the limit: a start mid-word moves on to the next word, an end
  // mid-word moves back to the last one.
  const mid = (i: number) => i > 0 && i < chars.length && /\S/.test(chars[i - 1]!) && /\S/.test(chars[i]!);
  while (mid(start)) start++;
  let end = Math.min(chars.length, start + max);
  while (end > start && mid(end)) end--;
  return `${start > 0 ? "…" : ""}${chars.slice(start, end).join("").trim()}${end < chars.length ? "…" : ""}`;
}

export interface ExcerptOptions {
  /** Turns kept on each side of the one a memory came from. Default 1. */
  neighbours?: number;
  /** Characters kept of each turn beside the one a memory came from. Default 600. */
  turnChars?: number;
  /**
   * Characters kept of the turn a memory came from. Default 2000. A memory is a summary of its
   * turn, and a small extracting model drops the detail ("one example is the cartoon 'Nu,
   * pogodi!'"): the turn itself must show it, wherever in a long answer or pasted article it sits.
   */
  sourceTurnChars?: number;
  /** The question being answered: its words, with the memory's, choose the stretch of a long turn shown. */
  query?: string;
  /**
   * `RecallResult.sourceFacts`: a summary (observation) has no chunk of its own, so the turns it
   * came from are found through the facts it was built from.
   */
  sourceFacts?: Readonly<Record<string, RecallFact>>;
}

/**
 * The words recalled memories were taken from, so a small model reads what was actually said
 * rather than a paraphrase of it: for each memory, the turn it came from and the turns either
 * side, labelled with who spoke. One block per conversation, headed by its date, oldest first;
 * a conversation's turns appear once however many memories point into them. A chunk that is not
 * a conversation (a document's text) is quoted as it is, shortened.
 *
 * The turn a memory came from is found by the words they share: retain records the chunk, not
 * the turn.
 */
export function sourceExcerpts(facts: readonly RecallFact[], chunks: Readonly<Record<string, RecallChunk>>, opts: ExcerptOptions = {}): string {
  const near = opts.neighbours ?? 1;
  const max = opts.turnChars ?? 600;
  const sourceMax = opts.sourceTurnChars ?? 2000;
  const asked = words(opts.query ?? "");
  const byDoc = new Map<string, { date: number; parts: Map<number, { turns: Turn[] | null; text: string; keep: Set<number>; source: Map<number, Set<string>> }> }>();
  const own = (f: RecallFact) => (f.chunkId ? [f] : (f.sourceFactIds ?? []).map((id) => opts.sourceFacts?.[id]).filter((s): s is RecallFact => !!s?.chunkId));
  for (const f of facts.flatMap(own)) {
    const c = f.chunkId ? chunks[f.chunkId] : undefined;
    if (!c) continue;
    const date = Date.parse(f.mentionedAt ?? f.occurredStart ?? "");
    let doc = byDoc.get(c.documentId);
    if (!doc) byDoc.set(c.documentId, (doc = { date: Number.isNaN(date) ? Infinity : date, parts: new Map() }));
    else if (!Number.isNaN(date)) doc.date = Math.min(doc.date, date);
    let part = doc.parts.get(c.chunkIndex);
    if (!part) doc.parts.set(c.chunkIndex, (part = { turns: turnsOf(c.text), text: c.text, keep: new Set(), source: new Map() }));
    if (!part.turns) continue;
    const at = bestTurn(part.turns, f.text);
    if (at < 0) continue;
    part.source.set(at, new Set([...(part.source.get(at) ?? []), ...words(f.text), ...asked]));
    for (let i = Math.max(0, at - near); i <= Math.min(part.turns.length - 1, at + near); i++) part.keep.add(i);
  }
  const blocks: string[] = [];
  for (const doc of [...byDoc.values()].sort((a, b) => a.date - b.date)) {
    const lines: string[] = [];
    for (const [, part] of [...doc.parts.entries()].sort((a, b) => a[0] - b[0])) {
      if (!part.turns) {
        lines.push(cut(part.text, max * 2));
        continue;
      }
      let last = -2;
      for (const i of [...part.keep].sort((a, b) => a - b)) {
        if (last >= 0 && i > last + 1) lines.push("…");
        const t = part.turns[i]!;
        const who = t.role === "user" ? "They said: " : t.role === "assistant" ? "You said: " : t.role === "continued" ? "(continued) " : `${t.role}: `;
        const want = part.source.get(i);
        lines.push(`${who}${want ? windowOf(t.content, sourceMax, want) : cut(t.content, max)}`);
        last = i;
      }
    }
    if (!lines.length) continue;
    const head = Number.isFinite(doc.date) ? `Conversation of ${formatDay(new Date(doc.date))}` : "Conversation";
    blocks.push(`${head}:\n${lines.join("\n")}`);
  }
  return blocks.join("\n\n");
}
