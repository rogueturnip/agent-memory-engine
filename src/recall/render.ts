import { isCoarseRange } from "./fusion";
import { describeOrigin } from "../origin";
import type { RecallFact } from "./types";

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

export const formatDay = (d: Date): string => DAY.format(d);

type Dated = Pick<RecallFact, "occurredStart" | "occurredEnd" | "mentionedAt">;

const toDate = (iso: string | null) => (iso ? new Date(iso) : null);
const sameDay = (a: Date, b: Date) => Math.floor(a.getTime() / DAY_MS) === Math.floor(b.getTime() / DAY_MS);

/** When it happened, at the precision it was recorded: a day, a month or a year. */
function happened(start: Date, end: Date | null): string {
  if (!isCoarseRange(start, end)) return formatDay(start);
  return end!.getTime() - start.getTime() > 40 * DAY_MS ? String(start.getUTCFullYear()) : MONTH.format(start);
}

/** `[Sat, May 20, 2023; mentioned Tue, May 23, 2023]`, or `""` for an undated fact. */
export function memoryDate(f: Dated): string {
  const start = toDate(f.occurredStart);
  const said = toDate(f.mentionedAt);
  if (!start) return said ? `[mentioned ${formatDay(said)}]` : "";
  const when = happened(start, toDate(f.occurredEnd));
  return said && !sameDay(start, said) ? `[${when}; mentioned ${formatDay(said)}]` : `[${when}]`;
}

/**
 * A document or external source is named after the fact ("(from the document
 * "Lease.pdf")"). A conversation is not: it is the default, and its thread id
 * is for the host, never the model.
 */
export function memoryLine(f: Dated & Pick<RecallFact, "text"> & { origins?: RecallFact["origins"] }): string {
  const date = memoryDate(f);
  const named = (f.origins ?? []).filter((o) => o.kind !== "conversation").map(describeOrigin);
  const line = named.length ? `${f.text} (from ${named.join("; ")})` : f.text;
  return date ? `${date} ${line}` : line;
}

/** Oldest first, undated last: the latest value and every item of a count sit in reading order. */
export function chronological<T extends Dated>(facts: readonly T[]): T[] {
  const key = (f: Dated) => {
    const t = Date.parse(f.occurredStart ?? f.mentionedAt ?? "");
    return Number.isNaN(t) ? Infinity : t;
  };
  return [...facts].sort((a, b) => Number(key(a) > key(b)) - Number(key(a) < key(b)));
}
