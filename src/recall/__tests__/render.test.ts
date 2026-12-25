import { describe, expect, it } from "vitest";
import { span, chronological, daysFrom, memoryDate, memoryLine, memoryLines, memorySections, sourceExcerpts, timeWindowLine } from "../render";
import type { RecallChunk, RecallFact } from "../types";

const f = (occurredStart: string | null, mentionedAt: string | null, occurredEnd: string | null = null, text = "x") => ({ text, occurredStart, occurredEnd, mentionedAt });

describe("memoryDate", () => {
  it("shows one weekday date when it happened the day it was said", () => {
    expect(memoryDate(f("2023-05-30T09:00:00Z", "2023-05-30T21:00:00Z"))).toBe("[Tue, May 30, 2023]");
  });

  it("shows when it happened AND when it was said once they differ", () => {
    expect(memoryDate(f("2023-05-20T00:00:00Z", "2023-05-23T18:03:00Z"))).toBe("[Sat, May 20, 2023; mentioned Tue, May 23, 2023]");
  });

  it("says a fact with no date of its own was only mentioned then", () => {
    expect(memoryDate(f(null, "2023-02-14T20:47:00Z"))).toBe("[mentioned Tue, Feb 14, 2023]");
  });

  it("keeps a coarse date at the precision it was recorded", () => {
    expect(memoryDate(f("2023-04-01T00:00:00Z", "2023-05-30T00:00:00Z", "2023-04-30T23:59:59Z"))).toBe("[April 2023; mentioned Tue, May 30, 2023]");
    expect(memoryDate(f("2022-01-01T00:00:00Z", null, "2022-12-31T23:59:59Z"))).toBe("[2022]");
  });

  it("is empty for an undated fact, and the line is then just the text", () => {
    expect(memoryDate(f(null, null))).toBe("");
    expect(memoryLine(f(null, null, null, "Pool opens at 9"))).toBe("Pool opens at 9");
  });
});

describe("chronological", () => {
  it("orders oldest first by when it happened (else when said), undated last", () => {
    const facts = [f(null, null, null, "undated"), f("2023-05-20T00:00:00Z", null, null, "may"), f(null, "2023-02-14T00:00:00Z", null, "feb"), f("2023-03-01T00:00:00Z", "2023-05-01T00:00:00Z", null, "mar")];
    expect(chronological(facts).map((x) => x.text)).toEqual(["feb", "mar", "may", "undated"]);
  });
});

describe("memoryLines", () => {
  it("gives the time only to memories said the same day as another in the list", () => {
    const lines = memoryLines([
      f(null, "2023-05-28T09:05:00Z", null, "about 1,250 followers"),
      f(null, "2023-05-28T14:10:00Z", null, "close to 1,300 followers"),
      f(null, "2023-05-20T10:00:00Z", null, "joined a gym"),
    ]);
    expect(lines).toEqual([
      "[mentioned Sun, May 28, 2023, 9:05 AM UTC] about 1,250 followers",
      "[mentioned Sun, May 28, 2023, 2:10 PM UTC] close to 1,300 followers",
      "[mentioned Sat, May 20, 2023] joined a gym",
    ]);
  });

  it("says when it was said, by the hour, for an event of that same day", () => {
    expect(memoryDate(f("2023-05-28T00:00:00Z", "2023-05-28T14:10:00Z"), { time: true })).toBe("[Sun, May 28, 2023; mentioned at 2:10 PM UTC]");
  });
});

describe("memorySections", () => {
  const said = (speaker: "person" | "assistant" | "both" | null, text: string) => ({ ...f(null, null, null, text), speaker });

  it("heads the person's words first, then summaries of both, then the assistant's, keeping the order inside each", () => {
    const out = memorySections([
      said("assistant", "The assistant quoted a taxi at 20,000 yen"),
      said("person", "The train is $10, a friend said"),
      said("both", "Getting from the airport: a $60 taxi, or trains the assistant listed"),
      said("person", "A taxi would cost around $60"),
    ]);
    expect(out).toBe(
      [
        "What they told you (their own words: the source for facts about their life):",
        "- The train is $10, a friend said",
        "- A taxi would cost around $60",
        "",
        "Summaries of what they told you together with what you told them (check who said each part):",
        "- Getting from the airport: a $60 taxi, or trains the assistant listed",
        "",
        'What you told them (your own suggestions, estimates and answers: they answer "what did you tell me", not facts about their life):',
        "- The assistant quoted a taxi at 20,000 yen",
      ].join("\n"),
    );
  });

  it("leaves out an empty heading, and puts a memory of unknown speaker under its own", () => {
    expect(memorySections([said("person", "likes tea")])).toBe("What they told you (their own words: the source for facts about their life):\n- likes tea");
    expect(memorySections([said(null, "a summary")])).toBe("Other memories:\n- a summary");
    expect(memorySections([])).toBe("");
  });
});

describe("dates counted from today", () => {
  const asOf = new Date("2023-02-26T15:00:00Z");

  it("counts whole days before or after today", () => {
    expect(daysFrom(new Date("2023-02-26T01:00:00Z"), asOf)).toBe("today");
    expect(daysFrom(new Date("2023-02-25T23:00:00Z"), asOf)).toBe("1 day before today");
    expect(daysFrom(new Date("2023-01-20T00:00:00Z"), asOf)).toBe("37 days before today");
    expect(daysFrom(new Date("2023-03-01T00:00:00Z"), asOf)).toBe("in 3 days");
  });

  it("puts the count beside the first day a memory shows", () => {
    const happened = { occurredStart: "2023-01-20T00:00:00Z", occurredEnd: null, mentionedAt: "2023-01-23T00:00:00Z" };
    expect(memoryDate(happened, { asOf })).toBe("[Fri, Jan 20, 2023, 37 days before today; mentioned Mon, Jan 23, 2023]");
    const saidOnly = { occurredStart: null, occurredEnd: null, mentionedAt: "2023-02-20T00:00:00Z" };
    expect(memoryDate(saidOnly, { asOf })).toBe("[mentioned Mon, Feb 20, 2023, 6 days before today]");
  });

  it("leaves a month or a year without a count", () => {
    const month = { occurredStart: "2023-01-01T00:00:00Z", occurredEnd: "2023-01-31T23:59:59.999Z", mentionedAt: null };
    expect(memoryDate(month, { asOf })).toBe("[January 2023]");
  });

  it("without today, dates read as before", () => {
    const happened = { occurredStart: "2023-01-20T00:00:00Z", occurredEnd: null, mentionedAt: null };
    expect(memoryDate(happened)).toBe("[Fri, Jan 20, 2023]");
    expect(memoryLines([{ ...happened, text: "x" }], { asOf })[0]).toBe("[Fri, Jan 20, 2023, 37 days before today] x");
  });

  it("states the question's range above the memories", () => {
    const w = { start: "2022-10-26T00:00:00.000Z", end: "2023-02-26T23:59:59.999Z" };
    expect(timeWindowLine(w, asOf)).toBe("The question is about Wed, Oct 26, 2022 to Sun, Feb 26, 2023 (today is Sun, Feb 26, 2023).");
    expect(timeWindowLine({ start: "2023-02-20T00:00:00.000Z", end: "2023-02-20T23:59:59.999Z" })).toBe("The question is about Mon, Feb 20, 2023.");
  });
});

describe("sourceExcerpts", () => {
  const turns = (...t: [string, string][]) => JSON.stringify(t.map(([role, content]) => ({ role, content })));
  const chunk = (id: string, documentId: string, text: string, chunkIndex = 0): RecallChunk => ({ id, documentId, chunkIndex, text, truncated: false });
  const fact = (text: string, chunkId: string | null, mentionedAt: string) => ({ text, chunkId, mentionedAt, occurredStart: null }) as unknown as RecallFact;

  const may = turns(
    ["user", "Morning! Planning my week."],
    ["assistant", "Happy to help with the week."],
    ["user", "My friend said the train is $10 and a taxi is $60 to the airport."],
    ["assistant", "A taxi there usually runs about $45."],
    ["user", "Thanks, unrelated: I bought a lamp."],
  );
  const april = turns(["user", "I ordered a Casper mattress today."], ["assistant", "Nice choice."]);
  const chunks = { c1: chunk("c1", "s-may", may), c2: chunk("c2", "s-apr", april) };

  it("quotes the turn a memory came from and its neighbours, labelled by speaker", () => {
    const out = sourceExcerpts([fact("The train to the airport is $10; a taxi is $60", "c1", "2023-05-20T00:00:00Z")], chunks);
    expect(out).toBe(
      "Conversation of Sat, May 20, 2023:\n" +
        "You said: Happy to help with the week.\n" +
        "They said: My friend said the train is $10 and a taxi is $60 to the airport.\n" +
        "You said: A taxi there usually runs about $45.",
    );
  });

  it("puts conversations oldest first, and quotes a turn once however many memories point to it", () => {
    const out = sourceExcerpts(
      [
        fact("train is $10", "c1", "2023-05-20T00:00:00Z"),
        fact("taxi is $60 to the airport", "c1", "2023-05-20T00:00:00Z"),
        fact("ordered a Casper mattress", "c2", "2023-04-02T00:00:00Z"),
      ],
      chunks,
      { neighbours: 0 },
    );
    expect(out.indexOf("Apr 2, 2023")).toBeLessThan(out.indexOf("May 20, 2023"));
    expect(out.match(/train is \$10/g)).toHaveLength(1);
  });

  it("marks a gap between turns, and shortens long turns to the words their memory points at", () => {
    const out = sourceExcerpts(
      [fact("Planning my week", "c1", "2023-05-20T00:00:00Z"), fact("bought a lamp", "c1", "2023-05-20T00:00:00Z")],
      chunks,
      { neighbours: 0, turnChars: 12, sourceTurnChars: 12 },
    );
    expect(out).toBe("Conversation of Sat, May 20, 2023:\nThey said: …Planning my…\n…\nThey said: …bought a…");
  });

  it("quotes a long turn's detail past its opening: the stretch the question and the memory point at", () => {
    // A held-out miss: the memory summed up five examples, and the cartoon's name sat 1,400
    // characters into the assistant's answer, past where the quote used to stop.
    const filler = (topic: string) => `${topic} used humor and satire to criticise leaders and policies, and it reached a wide audience. `.repeat(3);
    const answer = [
      "Yes, there are several examples.",
      `1. The Daily Show: ${filler("The show")}`,
      `2. The Colbert Report: ${filler("The report")}`,
      `3. Nazi propaganda: ${filler("It")}`,
      '4. Soviet propaganda: it also used humor. One example is the popular Soviet cartoon "Nu, pogodi!" which mocked Western culture.',
      `5. Political cartoons: ${filler("They")}`,
    ].join("\n\n");
    const long = { s1: chunk("s1", "s-prop", turns(["user", "Any examples of propaganda that used humor?"], ["assistant", answer], ["user", "Is humor effective?"])) };
    const memory = fact("The assistant gave examples of propaganda using humor: The Daily Show, The Colbert Report, Nazi propaganda, Soviet propaganda and political cartoons.", "s1", "2023-05-29T00:00:00Z");
    expect(answer.indexOf("Nu, pogodi!")).toBeGreaterThan(1000);
    const out = sourceExcerpts([memory], long, { query: "Remind me of that Soviet cartoon you mentioned that mocked Western culture?" });
    expect(out).toContain('"Nu, pogodi!" which mocked Western culture');
    // The turns beside it stay short; a turn that fits is quoted whole.
    expect(out).toContain("They said: Any examples of propaganda that used humor?");
  });

  it("finds a summary's turns through the facts it was built from", () => {
    const summary = { ...fact("Getting to the airport: train $10, taxi $60", null, "2023-05-20T00:00:00Z"), sourceFactIds: ["f1"] } as RecallFact;
    const source = fact("friend said the train is $10", "c1", "2023-05-20T00:00:00Z");
    expect(sourceExcerpts([summary], chunks, { neighbours: 0 })).toBe("");
    expect(sourceExcerpts([summary], chunks, { neighbours: 0, sourceFacts: { f1: source } })).toBe(
      "Conversation of Sat, May 20, 2023:\nThey said: My friend said the train is $10 and a taxi is $60 to the airport.",
    );
  });

  it("reads a turn split across chunks: the first piece names the speaker, the rest continue it", () => {
    const first = chunk("p1", "s-long", '{"role":"assistant","content":"Narita is far from Shinjuku.\\nThe Skyliner costs', 0);
    const rest = chunk("p2", "s-long", ' about $25 and takes 40 minutes."}]', 1);
    const out = sourceExcerpts(
      [fact("Narita is far from Shinjuku", "p1", "2023-05-23T00:00:00Z"), fact("Skyliner costs about $25", "p2", "2023-05-23T00:00:00Z")],
      { p1: first, p2: rest },
    );
    expect(out).toBe("Conversation of Tue, May 23, 2023:\nYou said: Narita is far from Shinjuku. The Skyliner costs\n(continued) about $25 and takes 40 minutes.");
  });

  it("quotes a document's text as it is, and skips memories with no chunk", () => {
    const doc = { c3: chunk("c3", "lease", "The lease ends on June 30.") };
    expect(sourceExcerpts([fact("lease ends June 30", "c3", "2023-01-01T00:00:00Z"), fact("no chunk", null, "2023-01-01T00:00:00Z")], doc)).toBe(
      "Conversation of Sun, Jan 1, 2023:\nThe lease ends on June 30.",
    );
    expect(sourceExcerpts([], chunks)).toBe("");
  });
});

describe("span: the time between two days, counted in code", () => {
  const d = (iso: string) => new Date(`${iso}T00:00:00Z`);
  it("days, whole weeks and calendar months with what is left over", () => {
    expect(span(d("2023-02-26"), d("2023-03-19"))).toBe("Sun, Feb 26, 2023 → Sun, Mar 19, 2023: 21 days (3 weeks); 22 counting both days");
    expect(span(d("2023-01-19"), d("2023-04-10"))).toBe("Thu, Jan 19, 2023 → Mon, Apr 10, 2023: 81 days (11 weeks and 4 days; 2 months and 22 days); 82 counting both days");
    expect(span(d("2023-03-20"), d("2023-03-27"))).toBe("Mon, Mar 20, 2023 → Mon, Mar 27, 2023: 7 days (1 week); 8 counting both days");
  });
  it("short gaps and a later day given first", () => {
    expect(span(d("2023-05-01"), d("2023-05-02"))).toBe("Mon, May 1, 2023 → Tue, May 2, 2023: 1 day; 2 counting both days");
    expect(span(d("2023-05-02"), d("2023-05-01"))).toBe("Tue, May 2, 2023 back to Mon, May 1, 2023: 1 day; 2 counting both days");
  });
});
