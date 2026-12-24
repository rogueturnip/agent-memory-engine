/**
 * Query temporal analysis (spec/recall.md §4).
 *
 * Turns a recall query into at most one time window. Pure CPU: no I/O, no clock reads (the caller
 * passes the reference date). Phrase classes are tried in the spec's order and the first match
 * wins; anything they miss goes to a scored `chrono-node` fallback that yields a single day.
 *
 * All arithmetic is in UTC. Windows run from 00:00:00.000 on the first day to 23:59:59.999 on the
 * last day.
 */
import * as chrono from "chrono-node";

export type TimeWindow = { start: Date; end: Date };

/**
 * `null`   — no temporal intent found.
 * `"none"` — explicit no-constraint result (a month + year below the minimum representable year);
 *            it also suppresses the fallback.
 */
export type TemporalAnalysis = TimeWindow | "none" | null;

const DAY_MS = 86_400_000;

/** Smallest year a window can start in (year 1, as in a proleptic-Gregorian `date`). */
const MIN_REPRESENTABLE_YEAR = 1;
const YEAR_RANGE_BEFORE = 120;
const YEAR_RANGE_AFTER = 20;

// ---------------------------------------------------------------------------------------------
// Date helpers (UTC, day granularity)
// ---------------------------------------------------------------------------------------------

type Day = { y: number; m: number; d: number }; // m is 0-based

/** Midnight UTC of a calendar day. `setUTCFullYear` avoids Date.UTC's 0–99 → 19xx remapping. */
function dayStartMs(y: number, m: number, d: number): number {
  const date = new Date(0);
  date.setUTCFullYear(y, m, d);
  date.setUTCHours(0, 0, 0, 0);
  return date.getTime();
}

function refDay(ref: Date): Day {
  return { y: ref.getUTCFullYear(), m: ref.getUTCMonth(), d: ref.getUTCDate() };
}

function dayRange(firstDayMs: number, lastDayMs: number): TimeWindow {
  return { start: new Date(firstDayMs), end: new Date(lastDayMs + DAY_MS - 1) };
}

/** Window spanning [ref − fromDaysAgo, ref − toDaysAgo] (inclusive days). */
function daysAgo(ref: Date, fromDaysAgo: number, toDaysAgo: number): TimeWindow {
  const { y, m, d } = refDay(ref);
  const today = dayStartMs(y, m, d);
  return dayRange(today - fromDaysAgo * DAY_MS, today - toDaysAgo * DAY_MS);
}

function wholeMonth(y: number, m: number): TimeWindow {
  return dayRange(dayStartMs(y, m, 1), dayStartMs(y, m + 1, 1) - DAY_MS);
}

function wholeYear(y: number): TimeWindow {
  return dayRange(dayStartMs(y, 0, 1), dayStartMs(y, 11, 31));
}

function lastWeek(ref: Date): TimeWindow {
  const dow = ref.getUTCDay(); // 0 = Sunday
  const sinceMonday = (dow + 6) % 7;
  return daysAgo(ref, sinceMonday + 7, sinceMonday + 1);
}

function lastMonth(ref: Date): TimeWindow {
  const { y, m } = refDay(ref);
  return m === 0 ? wholeMonth(y - 1, 11) : wholeMonth(y, m - 1);
}

/** The Saturday + Sunday before; on a Saturday or Sunday, the weekend before the current one. */
function lastWeekend(ref: Date): TimeWindow {
  const dow = ref.getUTCDay();
  const backToSaturday = ((dow + 1) % 7) + (dow === 6 || dow === 0 ? 7 : 0);
  return daysAgo(ref, backToSaturday, backToSaturday - 1);
}

// ---------------------------------------------------------------------------------------------
// Phrase tables (our own wording, EN / ES / IT / FR / DE / RU)
// ---------------------------------------------------------------------------------------------

/** Unicode-aware word boundaries (`\b` is ASCII-only and misses Cyrillic / accented letters). */
const B = "(?<![\\p{L}\\p{N}])";
const E = "(?![\\p{L}\\p{N}])";
const APOS = "['’]";

function phrases(alternatives: readonly string[]): RegExp {
  return new RegExp(`${B}(?:${alternatives.join("|")})${E}`, "u");
}

type PhraseClass = { name: string; pattern: RegExp; window: (ref: Date) => TimeWindow };

const PHRASE_CLASSES: readonly PhraseClass[] = [
  {
    name: "yesterday",
    // The negative lookbehinds keep the multi-word "day before yesterday" forms (whose last word
    // is "yesterday") from being claimed by this earlier class.
    pattern: phrases([
      "(?<!before\\s)yesterday",
      "ayer",
      `(?<!altro\\s|altr${APOS}|l${APOS}altro\\s)ieri`,
      "(?<!avant-|avant\\s)hier",
      "gestern",
      "вчера",
    ]),
    window: (ref) => daysAgo(ref, 1, 1),
  },
  {
    name: "day before yesterday",
    pattern: phrases([
      "(?:the\\s+)?day\\s+before\\s+yesterday",
      "anteayer",
      "antier",
      "antes\\s+de\\s+ayer",
      `l${APOS}altro\\s+ieri`,
      "altro\\s+ieri",
      "altroieri",
      "l'altroieri",
      "avant-hier",
      "avant\\s+hier",
      "vorgestern",
      "позавчера",
    ]),
    window: (ref) => daysAgo(ref, 2, 2),
  },
  {
    name: "today",
    pattern: phrases(["today", "hoy", "oggi", `aujourd${APOS}hui`, "heute", "сегодня"]),
    window: (ref) => daysAgo(ref, 0, 0),
  },
  {
    name: "a couple of days ago",
    pattern: phrases([
      "(?:a\\s+)?couple\\s+(?:of\\s+)?days\\s+ago",
      "hace\\s+un\\s+par\\s+de\\s+d[ií]as",
      "un\\s+paio\\s+di\\s+giorni\\s+fa",
      "il\\s+y\\s+a\\s+(?:un\\s+couple\\s+de|deux\\s+ou\\s+trois|deux-trois)\\s+jours",
      "vor\\s+ein\\s+paar\\s+tagen",
      "пар(?:у|а)\\s+дней\\s+назад",
    ]),
    window: (ref) => daysAgo(ref, 3, 1),
  },
  {
    name: "a few days ago",
    pattern: phrases([
      "(?:a\\s+)?few\\s+days\\s+ago",
      "hace\\s+(?:unos\\s+pocos|unos|algunos|pocos)\\s+d[ií]as",
      "(?:qualche\\s+giorno|alcuni\\s+giorni|pochi\\s+giorni)\\s+fa",
      "il\\s+y\\s+a\\s+(?:quelques|plusieurs)\\s+jours",
      "vor\\s+(?:einigen|wenigen)\\s+tagen",
      "несколько\\s+дней\\s+назад",
    ]),
    window: (ref) => daysAgo(ref, 5, 2),
  },
  {
    name: "a couple of weeks ago",
    pattern: phrases([
      "(?:a\\s+)?couple\\s+(?:of\\s+)?weeks\\s+ago",
      "hace\\s+un\\s+par\\s+de\\s+semanas",
      "un\\s+paio\\s+di\\s+settimane\\s+fa",
      "il\\s+y\\s+a\\s+(?:un\\s+couple\\s+de|deux\\s+ou\\s+trois|deux-trois)\\s+semaines",
      "vor\\s+ein\\s+paar\\s+wochen",
      "пар(?:у|а)\\s+недель\\s+назад",
    ]),
    window: (ref) => daysAgo(ref, 21, 7),
  },
  {
    name: "a few weeks ago",
    pattern: phrases([
      "(?:a\\s+)?few\\s+weeks\\s+ago",
      "hace\\s+(?:unas\\s+pocas|unas|algunas|pocas)\\s+semanas",
      "(?:qualche\\s+settimana|alcune\\s+settimane|poche\\s+settimane)\\s+fa",
      "il\\s+y\\s+a\\s+(?:quelques|plusieurs)\\s+semaines",
      "vor\\s+(?:einigen|wenigen)\\s+wochen",
      "несколько\\s+недель\\s+назад",
    ]),
    window: (ref) => daysAgo(ref, 35, 14),
  },
  {
    name: "a couple of months ago",
    pattern: phrases([
      "(?:a\\s+)?couple\\s+(?:of\\s+)?months\\s+ago",
      "hace\\s+un\\s+par\\s+de\\s+meses",
      "un\\s+paio\\s+di\\s+mesi\\s+fa",
      "il\\s+y\\s+a\\s+(?:un\\s+couple\\s+de|deux\\s+ou\\s+trois|deux-trois)\\s+mois",
      "vor\\s+ein\\s+paar\\s+monaten",
      "пар(?:у|а)\\s+месяцев\\s+назад",
    ]),
    window: (ref) => daysAgo(ref, 90, 30),
  },
  {
    name: "a few months ago",
    pattern: phrases([
      "(?:a\\s+)?few\\s+months\\s+ago",
      "hace\\s+(?:unos\\s+pocos|unos|algunos|pocos)\\s+meses",
      "(?:qualche\\s+mese|alcuni\\s+mesi|pochi\\s+mesi)\\s+fa",
      "il\\s+y\\s+a\\s+(?:quelques|plusieurs)\\s+mois",
      "vor\\s+(?:einigen|wenigen)\\s+monaten",
      "несколько\\s+месяцев\\s+назад",
    ]),
    window: (ref) => daysAgo(ref, 150, 60),
  },
  {
    name: "last week",
    pattern: phrases([
      "(?:last|previous)\\s+week",
      "(?:la\\s+)?semana\\s+(?:pasada|anterior)",
      "(?:la\\s+)?pasada\\s+semana",
      "settimana\\s+(?:scorsa|passata|precedente)",
      "scorsa\\s+settimana",
      "semaine\\s+(?:derni[eè]re|pass[ée]e|pr[ée]c[ée]dente)",
      "(?:letzte|letzten|vergangene|vergangenen|vorige|vorigen)\\s+woche",
      "прошл(?:ой|ая|ую)\\s+недел(?:е|я|ю)",
    ]),
    window: lastWeek,
  },
  {
    name: "last month",
    pattern: phrases([
      "(?:last|previous)\\s+month",
      "mes\\s+(?:pasado|anterior)",
      "pasado\\s+mes",
      "mese\\s+(?:scorso|passato|precedente)",
      "scorso\\s+mese",
      "mois\\s+(?:dernier|pass[ée]|pr[ée]c[ée]dent)",
      "(?:letzten|letzter|vergangenen|vergangener|vorigen|voriger)\\s+monat",
      "прошл(?:ом|ый)\\s+месяц[еа]?",
    ]),
    window: lastMonth,
  },
  {
    name: "last year",
    pattern: phrases([
      "(?:last|previous)\\s+year",
      "a[ñn]o\\s+(?:pasado|anterior)",
      "pasado\\s+a[ñn]o",
      "anno\\s+(?:scorso|passato|precedente)",
      "scorso\\s+anno",
      "ann[ée]e\\s+(?:derni[eè]re|pass[ée]e|pr[ée]c[ée]dente)",
      "an\\s+(?:dernier|pass[ée])",
      "(?:letztes|letzten|vergangenes|vergangenen|voriges|vorigen)\\s+jahr",
      "vorjahr",
      "прошл(?:ом|ый)\\s+год[уа]?",
    ]),
    window: (ref) => wholeYear(ref.getUTCFullYear() - 1),
  },
  {
    name: "last weekend",
    pattern: phrases([
      "(?:last|previous)\\s+weekend",
      "fin\\s+de\\s+semana\\s+(?:pasado|anterior)",
      "pasado\\s+fin\\s+de\\s+semana",
      "finde\\s+pasado",
      "(?:fine\\s+settimana|weekend)\\s+(?:scorso|passato)",
      "scorso\\s+(?:fine\\s+settimana|weekend)",
      "week-?end\\s+(?:dernier|pass[ée]|pr[ée]c[ée]dent)",
      "(?:letztes|letzten|vergangenes|vergangenen|voriges|vorigen)\\s+wochenende",
      "прошлые\\s+выходные",
    ]),
    window: lastWeekend,
  },
];

// ---------------------------------------------------------------------------------------------
// A span back from today: "in the last four months", "over the past two weeks"
// ---------------------------------------------------------------------------------------------

const COUNT_WORDS: Readonly<Record<string, number>> = {
  a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, "a couple of": 2, "couple of": 2, few: 3, "a few": 3, several: 3,
};

/**
 * `(the) last|past [N] day(s)|week(s)|month(s)|year(s)`: from N units before today through today.
 * Without a count it is one unit ("in the past year"). Bare "last month" / "last week" are left to
 * their phrase classes, which mean the calendar month or week before this one; "the last month"
 * and "past month" mean the span. English only, like the parser fallback it pre-empts: without
 * it "four months" was read as the single day four months ago.
 */
const SPAN_BACK = new RegExp(
  `${B}(the\\s+)?(last|past)\\s+(?:(\\d{1,3}|${Object.keys(COUNT_WORDS).sort((a, b) => b.length - a.length).map((w) => w.replace(/ /g, "\\s+")).join("|")})\\s+)?(day|week|month|year)s?${E}`,
  "u",
);

function matchSpanBack(q: string, ref: Date): TimeWindow | undefined {
  const m = SPAN_BACK.exec(q);
  if (!m) return undefined;
  const [, article, word, count, unit] = m;
  if (!article && word === "last" && !count) return undefined; // "last month": the calendar month
  const n = count === undefined ? 1 : /^\d+$/.test(count) ? Number(count) : COUNT_WORDS[count.replace(/\s+/g, " ")]!;
  if (!(n >= 1)) return undefined;
  const { y, m: mo, d } = refDay(ref);
  const today = dayStartMs(y, mo, d);
  if (unit === "day" || unit === "week") return dayRange(today - n * (unit === "week" ? 7 : 1) * DAY_MS, today);
  // Calendar months and years back, the day clamped to the month's end (May 31 − 3 months = Feb 28).
  const months = unit === "year" ? n * 12 : n;
  const first = new Date(dayStartMs(y, mo - months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return dayRange(dayStartMs(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, lastDay)), today);
}

/** Full month names per language (no abbreviations: "mar", "jan" collide with words), 0-based index. */
const MONTH_NAMES: readonly (readonly string[])[] = [
  ["january", "enero", "gennaio", "janvier", "januar", "jänner", "январ[ьяе]"],
  ["february", "febrero", "febbraio", "f[ée]vrier", "februar", "феврал[ьяе]"],
  ["march", "marzo", "mars", "märz", "maerz", "март[ае]?"],
  ["april", "abril", "aprile", "avril", "апрел[ьяе]"],
  ["may", "mayo", "maggio", "mai", "ма[йяе]"],
  ["june", "junio", "giugno", "juin", "juni", "июн[ьяе]"],
  ["july", "julio", "luglio", "juillet", "juli", "июл[ьяе]"],
  ["august", "agosto", "ao[ûu]t", "август[ае]?"],
  ["september", "septiembre", "setiembre", "settembre", "septembre", "сентябр[ьяе]"],
  ["october", "octubre", "ottobre", "octobre", "oktober", "октябр[ьяе]"],
  ["november", "noviembre", "novembre", "ноябр[ьяе]"],
  ["december", "diciembre", "dicembre", "d[ée]cembre", "dezember", "декабр[ьяе]"],
];

const MONTH_ALTERNATION = MONTH_NAMES.flat().join("|");
const MONTH_REGEXES: readonly RegExp[] = MONTH_NAMES.map((names) => new RegExp(`^(?:${names.join("|")})$`, "u"));

/**
 * `<month> [de|of|,] YYYY`, with an optional day number captured just before the month name
 * (`3 march`, `3rd of march`, `3 de marzo`, `3. märz`, `3 марта`) so the match can be skipped.
 */
const MONTH_YEAR = new RegExp(
  `(?:(?<![\\p{N}])(\\d{1,2})(?:st|nd|rd|th|er|º|°|\\.)?\\s*(?:of\\s+|de\\s+)?)?` +
    `${B}(${MONTH_ALTERNATION})\\.?${E}\\s*(?:,\\s*|de\\s+|del\\s+|of\\s+)?(\\d{4})(?![\\p{N}])`,
  "gu",
);

/**
 * A year introduced by a word. "since" / "from" and their equivalents (desde, dal, depuis, seit,
 * ab, с) are deliberately absent.
 */
const YEAR_INTRODUCERS = [
  // EN
  "in",
  "during",
  "throughout",
  "year",
  "in\\s+the\\s+year",
  // ES
  "en",
  "durante",
  "a\\s+lo\\s+largo\\s+de",
  "a[ñn]o",
  "en\\s+el\\s+a[ñn]o",
  // IT
  "nel",
  "nell['’]anno",
  "nel\\s+corso\\s+del",
  "anno",
  // FR
  "pendant",
  "durant",
  "au\\s+cours\\s+de",
  "tout\\s+au\\s+long\\s+de",
  "ann[ée]e",
  "l['’]ann[ée]e",
  "en\\s+l['’]an",
  // DE
  "im",
  "im\\s+jahre?",
  "während",
  "jahr",
  // RU
  "в",
  "во",
  "в\\s+течение",
  "году",
  "год",
];

const INTRODUCED_YEAR = new RegExp(`${B}(?:${YEAR_INTRODUCERS.join("|")})\\s+(\\d{4})(?![\\p{N}])`, "gu");

function monthIndex(name: string): number {
  return MONTH_REGEXES.findIndex((re) => re.test(name));
}

function matchMonthYear(q: string): TemporalAnalysis | undefined {
  for (const match of q.matchAll(MONTH_YEAR)) {
    const [, dayNumber, monthName, yearText] = match;
    if (dayNumber !== undefined) continue; // exact date → fallback
    if (monthName === undefined || yearText === undefined) continue;
    const month = monthIndex(monthName);
    if (month < 0) continue;
    const year = Number(yearText);
    if (year < MIN_REPRESENTABLE_YEAR) return "none";
    return wholeMonth(year, month);
  }
  return undefined;
}

function matchIntroducedYear(q: string, ref: Date): TimeWindow | undefined {
  const refYear = ref.getUTCFullYear();
  for (const match of q.matchAll(INTRODUCED_YEAR)) {
    const year = Number(match[1]);
    if (year >= refYear - YEAR_RANGE_BEFORE && year <= refYear + YEAR_RANGE_AFTER) return wholeYear(year);
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Fallback: chrono-node, scored spans
// ---------------------------------------------------------------------------------------------

const EN_MONTH = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\b/;
const EN_WEEKDAY = /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)\b/;
const EN_RELATIVE = /\b(?:today|yesterday|tomorrow|tonight|now)\b/;
const EN_PERIOD =
  /\b(?:last|next|this|past|previous|ago|days?|weeks?|months?|years?|hours?|quarters?|weekends?|morning|afternoon|evening|night|noon|midnight)\b/;

function prefilter(q: string): boolean {
  return /[0-9]/.test(q) || EN_MONTH.test(q) || EN_WEEKDAY.test(q) || EN_RELATIVE.test(q) || EN_PERIOD.test(q);
}

function scoreSpan(text: string): number {
  const span = text.toLowerCase();
  const hasMonth = EN_MONTH.test(span);
  const hasWeekday = EN_WEEKDAY.test(span);
  const hasRelative = EN_RELATIVE.test(span);
  const digitRuns = span.match(/[0-9]+/g) ?? [];
  // A span whose only date content is one 4-digit number is rejected outright.
  if (digitRuns.length === 1 && digitRuns[0]?.length === 4 && !hasMonth && !hasWeekday && !hasRelative) return 0;
  let score = 0;
  if (digitRuns.length > 0) score += 100;
  if (hasMonth) score += 50;
  if (hasRelative) score += 50;
  if (hasWeekday) score += 30;
  if (EN_PERIOD.test(span)) score += 20;
  return score;
}

/** Calendar day of a parsed span, nudged into the past when the parser guessed a future date. */
function resolvedDay(result: chrono.ParsedResult, ref: Date): Day | undefined {
  const start = result.start;
  const y = start.get("year");
  const m = start.get("month");
  const d = start.get("day");
  if (y === null || m === null || d === null) return undefined;
  let ms = dayStartMs(y, m - 1, d);
  const { y: ry, m: rm, d: rd } = refDay(ref);
  const today = dayStartMs(ry, rm, rd);
  if (ms > today && !start.isCertain("year")) {
    if (start.isCertain("weekday") && !start.isCertain("day")) {
      ms -= 7 * DAY_MS;
    } else {
      const back = new Date(ms);
      ms = dayStartMs(y - 1, back.getUTCMonth(), back.getUTCDate());
    }
  }
  const day = new Date(ms);
  return { y: day.getUTCFullYear(), m: day.getUTCMonth(), d: day.getUTCDate() };
}

function fallback(q: string, ref: Date): TimeWindow | null {
  if (!prefilter(q)) return null;
  let results: chrono.ParsedResult[];
  try {
    results = chrono.parse(q, { instant: ref, timezone: 0 });
  } catch {
    return null;
  }
  let best: { score: number; length: number; day: Day } | undefined;
  for (const result of results) {
    const score = scoreSpan(result.text);
    if (score === 0) continue;
    const day = resolvedDay(result, ref);
    if (day === undefined) continue;
    const length = result.text.length;
    if (best === undefined || score > best.score || (score === best.score && length > best.length)) {
      best = { score, length, day };
    }
  }
  if (best === undefined) return null;
  const ms = dayStartMs(best.day.y, best.day.m, best.day.d);
  return dayRange(ms, ms);
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

/**
 * Analyse a recall query against reference date `ref` (spec/recall.md §4).
 *
 * @returns a window, `"none"` for an explicit no-constraint result, or `null` when the query has
 *          no temporal intent.
 */
export function analyzeQueryTime(query: string, ref: Date): TemporalAnalysis {
  const q = query.normalize("NFKC").toLowerCase();

  const span = matchSpanBack(q, ref);
  if (span) return span;

  for (const phraseClass of PHRASE_CLASSES) {
    if (phraseClass.pattern.test(q)) return phraseClass.window(ref);
  }

  const monthYear = matchMonthYear(q);
  if (monthYear !== undefined) return monthYear;

  const year = matchIntroducedYear(q, ref);
  if (year !== undefined) return year;

  return fallback(q, ref);
}
