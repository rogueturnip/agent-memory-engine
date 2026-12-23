import { afterEach, describe, expect, it, vi } from "vitest";
import * as chrono from "chrono-node";
import { analyzeQueryTime, type TimeWindow } from "../temporal-query";

vi.mock("chrono-node", async (importOriginal) => {
  const actual = await importOriginal<typeof import("chrono-node")>();
  return { ...actual, parse: vi.fn(actual.parse) };
});

const parseSpy = vi.mocked(chrono.parse);

afterEach(() => {
  parseSpy.mockClear();
});

/** Wednesday. */
const WED = new Date("2026-10-21T15:00:00.000Z");
const SAT = new Date("2026-10-24T09:30:00.000Z");
const SUN = new Date("2026-10-25T23:59:00.000Z");
const MON = new Date("2026-10-26T00:00:00.000Z");

/** Expected window from first day (YYYY-MM-DD) to last day, inclusive, in UTC. */
function days(first: string, last: string = first): TimeWindow {
  return { start: new Date(`${first}T00:00:00.000Z`), end: new Date(`${last}T23:59:59.999Z`) };
}

function expectWindow(query: string, ref: Date, expected: TimeWindow): void {
  const got = analyzeQueryTime(query, ref);
  expect(got, query).not.toBeNull();
  expect(got, query).not.toBe("none");
  const w = got as TimeWindow;
  expect({ start: w.start.toISOString(), end: w.end.toISOString() }, query).toEqual({
    start: expected.start.toISOString(),
    end: expected.end.toISOString(),
  });
}

type Row = [query: string, first: string, last?: string];

const PHRASE_ROWS: Record<string, Row[]> = {
  yesterday: [
    ["what did we talk about yesterday", "2026-10-20"],
    ["¿qué pasó ayer?", "2026-10-20"],
    ["cosa è successo ieri", "2026-10-20"],
    ["qu'avons-nous décidé hier", "2026-10-20"],
    ["was haben wir gestern besprochen", "2026-10-20"],
    ["что было вчера", "2026-10-20"],
  ],
  "day before yesterday": [
    ["the day before yesterday", "2026-10-19"],
    ["anteayer hablamos", "2026-10-19"],
    ["l'altro ieri", "2026-10-19"],
    ["l’altroieri abbiamo parlato", "2026-10-19"],
    ["avant-hier", "2026-10-19"],
    ["vorgestern", "2026-10-19"],
    ["позавчера", "2026-10-19"],
  ],
  today: [
    ["meetings today", "2026-10-21"],
    ["reuniones de hoy", "2026-10-21"],
    ["riunioni di oggi", "2026-10-21"],
    ["les réunions d'aujourd'hui", "2026-10-21"],
    ["les réunions d’aujourd’hui", "2026-10-21"],
    ["Termine heute", "2026-10-21"],
    ["встречи сегодня", "2026-10-21"],
  ],
  "a couple of days ago": [
    ["a couple of days ago", "2026-10-18", "2026-10-20"],
    ["couple days ago", "2026-10-18", "2026-10-20"],
    ["hace un par de días", "2026-10-18", "2026-10-20"],
    ["un paio di giorni fa", "2026-10-18", "2026-10-20"],
    ["il y a deux ou trois jours", "2026-10-18", "2026-10-20"],
    ["vor ein paar Tagen", "2026-10-18", "2026-10-20"],
    ["пару дней назад", "2026-10-18", "2026-10-20"],
  ],
  "a few days ago": [
    ["a few days ago", "2026-10-16", "2026-10-19"],
    ["hace unos días", "2026-10-16", "2026-10-19"],
    ["qualche giorno fa", "2026-10-16", "2026-10-19"],
    ["il y a quelques jours", "2026-10-16", "2026-10-19"],
    ["vor einigen Tagen", "2026-10-16", "2026-10-19"],
    ["несколько дней назад", "2026-10-16", "2026-10-19"],
  ],
  "a couple of weeks ago": [
    ["a couple of weeks ago", "2026-09-30", "2026-10-14"],
    ["hace un par de semanas", "2026-09-30", "2026-10-14"],
    ["un paio di settimane fa", "2026-09-30", "2026-10-14"],
    ["il y a un couple de semaines", "2026-09-30", "2026-10-14"],
    ["vor ein paar Wochen", "2026-09-30", "2026-10-14"],
    ["пару недель назад", "2026-09-30", "2026-10-14"],
  ],
  "a few weeks ago": [
    ["a few weeks ago", "2026-09-16", "2026-10-07"],
    ["hace algunas semanas", "2026-09-16", "2026-10-07"],
    ["alcune settimane fa", "2026-09-16", "2026-10-07"],
    ["il y a quelques semaines", "2026-09-16", "2026-10-07"],
    ["vor wenigen Wochen", "2026-09-16", "2026-10-07"],
    ["несколько недель назад", "2026-09-16", "2026-10-07"],
  ],
  "a couple of months ago": [
    ["a couple of months ago", "2026-07-23", "2026-09-21"],
    ["hace un par de meses", "2026-07-23", "2026-09-21"],
    ["un paio di mesi fa", "2026-07-23", "2026-09-21"],
    ["il y a deux-trois mois", "2026-07-23", "2026-09-21"],
    ["vor ein paar Monaten", "2026-07-23", "2026-09-21"],
    ["пару месяцев назад", "2026-07-23", "2026-09-21"],
  ],
  "a few months ago": [
    ["a few months ago", "2026-05-24", "2026-08-22"],
    ["hace unos meses", "2026-05-24", "2026-08-22"],
    ["qualche mese fa", "2026-05-24", "2026-08-22"],
    ["il y a quelques mois", "2026-05-24", "2026-08-22"],
    ["vor einigen Monaten", "2026-05-24", "2026-08-22"],
    ["несколько месяцев назад", "2026-05-24", "2026-08-22"],
  ],
  "last week": [
    ["what happened last week", "2026-10-12", "2026-10-18"],
    ["la semana pasada", "2026-10-12", "2026-10-18"],
    ["la settimana scorsa", "2026-10-12", "2026-10-18"],
    ["la scorsa settimana", "2026-10-12", "2026-10-18"],
    ["la semaine dernière", "2026-10-12", "2026-10-18"],
    ["letzte Woche", "2026-10-12", "2026-10-18"],
    ["на прошлой неделе", "2026-10-12", "2026-10-18"],
  ],
  "last month": [
    ["last month", "2026-09-01", "2026-09-30"],
    ["el mes pasado", "2026-09-01", "2026-09-30"],
    ["il mese scorso", "2026-09-01", "2026-09-30"],
    ["le mois dernier", "2026-09-01", "2026-09-30"],
    ["letzten Monat", "2026-09-01", "2026-09-30"],
    ["в прошлом месяце", "2026-09-01", "2026-09-30"],
  ],
  "last year": [
    ["last year", "2025-01-01", "2025-12-31"],
    ["el año pasado", "2025-01-01", "2025-12-31"],
    ["l'anno scorso", "2025-01-01", "2025-12-31"],
    ["l'année dernière", "2025-01-01", "2025-12-31"],
    ["l'an dernier", "2025-01-01", "2025-12-31"],
    ["letztes Jahr", "2025-01-01", "2025-12-31"],
    ["в прошлом году", "2025-01-01", "2025-12-31"],
  ],
  "last weekend": [
    ["last weekend", "2026-10-17", "2026-10-18"],
    ["el fin de semana pasado", "2026-10-17", "2026-10-18"],
    ["lo scorso fine settimana", "2026-10-17", "2026-10-18"],
    ["il weekend scorso", "2026-10-17", "2026-10-18"],
    ["le week-end dernier", "2026-10-17", "2026-10-18"],
    ["letztes Wochenende", "2026-10-17", "2026-10-18"],
    ["в прошлые выходные", "2026-10-17", "2026-10-18"],
  ],
};

describe("analyzeQueryTime — phrase classes (ref Wednesday 2026-10-21)", () => {
  for (const [phraseClass, rows] of Object.entries(PHRASE_ROWS)) {
    it.each(rows)(`${phraseClass}: %s`, (query, first, last) => {
      expectWindow(query, WED, days(first, last));
    });
  }

  it("does not call the parser when a phrase class matches", () => {
    analyzeQueryTime("what happened yesterday", WED);
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it("normalises with NFKC and lowercases", () => {
    // Fullwidth letters fold to ASCII under NFKC.
    expectWindow("ＹＥＳＴＥＲＤＡＹ", WED, days("2026-10-20"));
    expectWindow("LAST WEEK", WED, days("2026-10-12", "2026-10-18"));
  });

  it("matches whole words only", () => {
    expect(analyzeQueryTime("the yesterdays of old", WED)).toBeNull();
    expect(analyzeQueryTime("the last weekly report", WED)).toBeNull();
  });
});

describe("analyzeQueryTime — a span back from today (ref Wednesday 2026-10-21)", () => {
  // "How much did I spend in the last four months?" fell through to the parser, which read
  // "four months" as one day four months ago: the range came back as a single day.
  it.each([
    ["how much did I spend in the last four months?", "2026-06-21", "2026-10-21"],
    ["in the last 4 months", "2026-06-21", "2026-10-21"],
    ["over the past two weeks", "2026-10-07", "2026-10-21"],
    ["in the past few months", "2026-07-21", "2026-10-21"],
    ["the last couple of years", "2024-10-21", "2026-10-21"],
    ["during the past 10 days", "2026-10-11", "2026-10-21"],
    ["in the last month", "2026-09-21", "2026-10-21"],
    ["in the past year", "2025-10-21", "2026-10-21"],
  ])("%s", (query, first, last) => {
    expectWindow(query, WED, days(first, last));
  });

  it("leaves the calendar phrases alone", () => {
    expectWindow("last month", WED, days("2026-09-01", "2026-09-30"));
    expectWindow("last week", WED, days("2026-10-12", "2026-10-18"));
  });

  it("clamps the month end: three months back from May 31 is Feb 28", () => {
    expectWindow("in the past three months", new Date("2026-05-31T12:00:00Z"), days("2026-02-28", "2026-05-31"));
  });
});

describe("analyzeQueryTime — class order (first class wins)", () => {
  it.each<Row>([
    ["yesterday and last week", "2026-10-20"],
    ["last week, not today", "2026-10-21"],
    ["last month or last year", "2026-09-01", "2026-09-30"],
    ["a few days ago, in march 2024", "2026-10-16", "2026-10-19"],
    ["last year, in 2019", "2025-01-01", "2025-12-31"],
    ["march 2024 or in 2019", "2024-03-01", "2024-03-31"],
  ])("%s", (query, first, last) => {
    expectWindow(query, WED, days(first, last));
  });
});

describe("analyzeQueryTime — last weekend rule", () => {
  it.each<[string, Date, string, string]>([
    ["Wednesday", WED, "2026-10-17", "2026-10-18"],
    ["Saturday: the weekend before the current one", SAT, "2026-10-17", "2026-10-18"],
    ["Sunday: the weekend before the current one", SUN, "2026-10-17", "2026-10-18"],
    ["Monday: the weekend just gone", MON, "2026-10-24", "2026-10-25"],
  ])("asked on %s", (_label, ref, first, last) => {
    expectWindow("last weekend", ref, days(first, last));
  });

  it("last week on a Sunday and a Monday", () => {
    expectWindow("last week", SUN, days("2026-10-12", "2026-10-18"));
    expectWindow("last week", MON, days("2026-10-19", "2026-10-25"));
  });
});

describe("analyzeQueryTime — month boundaries", () => {
  it("last month in January is the previous December", () => {
    expectWindow("last month", new Date("2027-01-15T12:00:00Z"), days("2026-12-01", "2026-12-31"));
  });

  it("last month in March of a leap year is all of February (29 days)", () => {
    expectWindow("last month", new Date("2028-03-01T00:00:00Z"), days("2028-02-01", "2028-02-29"));
  });

  it("February of a non-leap and a leap year", () => {
    expectWindow("february 2027", WED, days("2027-02-01", "2027-02-28"));
    expectWindow("february 2024", WED, days("2024-02-01", "2024-02-29"));
  });

  it("day arithmetic crosses the year boundary", () => {
    expectWindow("a few days ago", new Date("2027-01-02T08:00:00Z"), days("2026-12-28", "2026-12-31"));
    expectWindow("yesterday", new Date("2027-01-01T00:00:00Z"), days("2026-12-31"));
  });
});

describe("analyzeQueryTime — month name + 4-digit year", () => {
  it.each<Row>([
    ["what happened in march 2024", "2024-03-01", "2024-03-31"],
    ["December, 2025", "2025-12-01", "2025-12-31"],
    ["the budget from marzo de 2024", "2024-03-01", "2024-03-31"],
    ["a settembre 2025", "2025-09-01", "2025-09-30"],
    ["en février 2026", "2026-02-01", "2026-02-28"],
    ["im März 2023", "2023-03-01", "2023-03-31"],
    ["в марте 2024 года", "2024-03-01", "2024-03-31"],
    ["январь 2020", "2020-01-01", "2020-01-31"],
    // An old year is still a valid month window: only the representable minimum matters here.
    ["october 1850", "1850-10-01", "1850-10-31"],
  ])("%s", (query, first, last) => {
    expectWindow(query, WED, days(first, last));
  });

  it("skips a month preceded by a day number and lets the fallback pick the exact day", () => {
    expectWindow("the meeting on 3 march 2024", WED, days("2024-03-03"));
    expectWindow("on the 14th of march 2024", WED, days("2024-03-14"));
    expect(parseSpy).toHaveBeenCalled();
  });

  it("returns an explicit no-constraint result below the minimum representable year", () => {
    expect(analyzeQueryTime("january 0000", WED)).toBe("none");
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it("year 1 is representable", () => {
    expectWindow("march 0001", WED, days("0001-03-01", "0001-03-31"));
  });
});

describe("analyzeQueryTime — year introduced by a word", () => {
  it.each<Row>([
    ["what did we do in 2019", "2019-01-01", "2019-12-31"],
    ["during 2020", "2020-01-01", "2020-12-31"],
    ["throughout 2021", "2021-01-01", "2021-12-31"],
    ["the year 2018", "2018-01-01", "2018-12-31"],
    ["lo que pasó en 2019", "2019-01-01", "2019-12-31"],
    ["durante 2022", "2022-01-01", "2022-12-31"],
    ["nel 2017", "2017-01-01", "2017-12-31"],
    ["pendant 2016", "2016-01-01", "2016-12-31"],
    ["l'année 2015", "2015-01-01", "2015-12-31"],
    ["im Jahr 2014", "2014-01-01", "2014-12-31"],
    ["während 2013", "2013-01-01", "2013-12-31"],
    ["в 2012 году", "2012-01-01", "2012-12-31"],
    // Range edges: [ref.year − 120, ref.year + 20] = [1906, 2046].
    ["in 1906", "1906-01-01", "1906-12-31"],
    ["in 2046", "2046-01-01", "2046-12-31"],
  ])("%s", (query, first, last) => {
    expectWindow(query, WED, days(first, last));
  });

  it.each(["in 1905", "in 2047", "in 1850"])("out-of-range %s falls through to a fallback that rejects it", (query) => {
    expect(analyzeQueryTime(query, WED)).toBeNull();
  });

  it.each(["since 2019", "from 2019", "desde 2019", "depuis 2019", "seit 2019", "с 2019"])(
    "%s is not a year window",
    (query) => {
      expect(analyzeQueryTime(query, WED)).toBeNull();
    },
  );

  it.each(["2019", "invoice 2019 total", "budget 2025"])("a bare 4-digit number (%s) is never a year", (query) => {
    expect(analyzeQueryTime(query, WED)).toBeNull();
  });

  it("skips an out-of-range introduced year in favour of a later in-range one", () => {
    expectWindow("in 1800 or in 2010", WED, days("2010-01-01", "2010-12-31"));
  });
});

describe("analyzeQueryTime — chrono fallback", () => {
  it.each<Row>([
    ["what happened on March 3rd", "2026-03-03"],
    ["the meeting on 2026-04-02", "2026-04-02"],
    ["what did we decide on Tuesday", "2026-10-20"],
    // Past preference: a weekday later this week means last week's.
    ["what did we decide on Friday", "2026-10-16"],
    // Past preference: a month/day later this year means last year's.
    ["what happened on December 20th", "2025-12-20"],
    ["anything tomorrow?", "2026-10-22"],
    ["late last night", "2026-10-20"],
    ["the 3 march 2024 inspection", "2024-03-03"],
  ])("%s", (query, first) => {
    expectWindow(query, WED, days(first));
  });

  it("prefers the higher-scoring span", () => {
    // "2026-04-02" (digits, +100) beats "Tuesday" (+30).
    expectWindow("on Tuesday we reviewed the 2026-04-02 report", WED, days("2026-04-02"));
  });

  it("breaks score ties by the longest span", () => {
    // Both spans score digits + month (150); "march 3rd, 2025" is longer than "june 4".
    expectWindow("compare june 4 with march 3rd, 2025", WED, days("2025-03-03"));
  });

  it("skips the parser when the prefilter finds nothing temporal", () => {
    expect(analyzeQueryTime("who is the board president", WED)).toBeNull();
    expect(analyzeQueryTime("quién es el presidente", WED)).toBeNull();
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it("runs the parser when the prefilter sees a digit or an English date word", () => {
    analyzeQueryTime("unit 12 complaints", WED);
    analyzeQueryTime("pool rules next season", WED);
    expect(parseSpy).toHaveBeenCalledTimes(2);
  });

  it("returns null when the parser finds no span", () => {
    expect(analyzeQueryTime("this is about the pool", WED)).toBeNull();
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects a span whose only date content is one 4-digit number (scores 0)", async () => {
    const actual = await vi.importActual<typeof import("chrono-node")>("chrono-node");
    const spanned = (text: string) => () =>
      actual.parse("2019-06-01", WED).map((r) => Object.assign(r, { text }));
    parseSpy.mockImplementationOnce(spanned("2019"));
    expect(analyzeQueryTime("budget 2019", WED)).toBeNull();
    parseSpy.mockImplementationOnce(spanned("in 2019"));
    expect(analyzeQueryTime("budget 2019", WED)).toBeNull();
    // Any other digit content scores +100 and is kept.
    parseSpy.mockImplementationOnce(spanned("2019-06-01"));
    expectWindow("budget 2019", WED, days("2019-06-01"));
  });

  it("returns null when the parser throws", () => {
    parseSpy.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    expect(analyzeQueryTime("on March 3rd", WED)).toBeNull();
  });
});

describe("analyzeQueryTime — window shape", () => {
  const queries = [
    ...Object.values(PHRASE_ROWS).flat().map(([q]) => q),
    "march 2024",
    "in 2019",
    "the meeting on 2026-04-02",
    "what did we decide on Tuesday",
  ];

  it.each(queries)("%s spans whole UTC days", (query) => {
    for (const ref of [WED, SAT, SUN, MON]) {
      const got = analyzeQueryTime(query, ref);
      if (got === null || got === "none") throw new Error(`no window for ${query}`);
      expect(got.start.toISOString()).toMatch(/T00:00:00\.000Z$/);
      expect(got.end.toISOString()).toMatch(/T23:59:59\.999Z$/);
      expect(got.end.getTime()).toBeGreaterThan(got.start.getTime());
    }
  });
});
