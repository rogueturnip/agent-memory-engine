import type { Agent } from "@mastra/core/agent";
import { parseTally, type Tally } from "../tally/types";
import type { InlineSkill } from "@mastra/core/skills";
import { activationText } from "../skills/registry";

/**
 * Fact extraction for one chunk (spec/retain.md §9).
 *
 * The model is a Mastra agent whose own prompt says only what it is; HOW to
 * extract lives in the pre-activated skills passed in here. We ask for JSON
 * as text and parse it leniently ourselves rather than through strict
 * structured output: a strict schema turns one malformed field into a lost
 * chunk, where the spec wants the good facts kept and the model asked once to
 * repair the rest.
 */

export interface ExtractedFact {
  text: string;
  factType: "world" | "experience";
  factKind: "event" | "conversation" | "other";
  occurredStart: Date | null;
  occurredEnd: Date | null;
  entities: string[];
  /** Indices (into this chunk's facts) of the facts this one was caused by. */
  causedBy: number[];
  /** The one countable thing the fact records, if any (see `src/tally`). */
  tally: Tally | null;
  /**
   * Concluded by the extracting model rather than said ("is often tired", from "I work night
   * shifts"). Only a literal `true` from the model marks it: a fact is taken as said otherwise.
   */
  inferred: boolean;
  /**
   * The speaker takes back something said before: `corrects` when this fact says what is true
   * instead ("actually it's Denver, not Boulder"), `retracts` when it only withdraws it ("forget
   * I said that"). `claim` is what they take back, in their words. Retain finds the fact it
   * means, or leaves everything as it is (src/retain/corrections.ts).
   */
  takesBack?: { kind: "corrects" | "retracts" | "updates"; claim: string } | null;
}

export interface ChunkRequest {
  chunk: string;
  index: number;
  total: number;
  eventDate: Date | null;
  context: string | null;
  metadata: Record<string, string>;
  mission: string | null;
}

export interface ExtractionUsage {
  inputTokens: number;
  outputTokens: number;
}

/** The model returned something we could not turn into facts after every repair attempt. */
export class ExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExtractionError";
  }
}

const MAX_ATTEMPTS = 4;
const SPLIT_FLOOR = 500;

// ── Request ────────────────────────────────────────────────────────────────

const LONG_DATE = new Intl.DateTimeFormat("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

export function buildChunkMessage(req: ChunkRequest): string {
  const parts: string[] = [];
  if (req.mission) parts.push(`## Focus for this memory\n${req.mission}`);
  parts.push(`Chunk ${req.index + 1}/${req.total}`);
  parts.push(
    `Event Date: ${req.eventDate ? `${LONG_DATE.format(req.eventDate)} (${req.eventDate.toISOString().slice(0, 10)})` : "Unknown"}`,
  );
  parts.push(`Context: ${req.context?.trim() ? req.context : "none"}`);
  const meta = Object.entries(req.metadata);
  if (meta.length > 0) parts.push(`Metadata:\n${meta.map(([k, v]) => `- ${k}: ${v}`).join("\n")}`);
  parts.push(`Content:\n${req.chunk}`);
  return parts.join("\n\n");
}

// ── Lenient parsing (§9.4) ─────────────────────────────────────────────────

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Strip control characters (except tab, LF, CR) and lone surrogates. */
export function sanitize(s: string): string {
  return s.replace(CONTROL, "");
}

function absent(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v.trim() === "" || v.trim().toLowerCase() === "n/a";
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v).length === 0;
  return false;
}

const str = (v: unknown): string | null => (absent(v) ? null : typeof v === "string" ? v.trim() : String(v));

function parseIso(v: unknown): Date | null {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  return y === 1 || y === 9999 ? null : d;
}

const DAY = 86_400_000;
const RELATIVE: [RegExp, number][] = [
  [/\b(last night|yesterday)\b/i, -1],
  [/\b(today|this morning|this afternoon|this evening|tonight)\b/i, 0],
  [/\btomorrow\b/i, 1],
  [/\blast week\b/i, -7],
  [/\bthis week\b/i, 0],
  [/\bnext week\b/i, 7],
  [/\blast month\b/i, -30],
  [/\bthis month\b/i, 0],
  [/\bnext month\b/i, 30],
];

/** An event with no start: infer one from relative words, relative to the event date (§9.4). */
export function inferStart(text: string, eventDate: Date | null): Date | null {
  if (!eventDate) return null;
  for (const [re, days] of RELATIVE) {
    if (re.test(text)) {
      const d = new Date(eventDate.getTime() + days * DAY);
      return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    }
  }
  return null;
}

export function composeFactText(what: string, when: string | null, who: string | null, why: string | null): string {
  const parts = [what];
  if (when) parts.push(`When: ${when}`);
  if (who) parts.push(`Involving: ${who}`);
  if (why) parts.push(why);
  return parts.join(" | ");
}

/** True for text with no letter or digit in it ("...", "-", "!!"). Short real facts are kept. */
export function isDegenerate(text: string): boolean {
  return !/[\p{L}\p{N}]/u.test(text);
}

export type ParseOutcome =
  | { kind: "envelope" }
  | { kind: "facts"; facts: ExtractedFact[]; malformed: number; returned: number; keysSeen: string[]; unparseable: number };

/**
 * The fact objects of a reply that is not valid JSON as a whole, each parsed on its own: a
 * smaller model's one slip (a string missing its closing quote) then costs that fact, not every
 * fact of the chunk. A fact that still doesn't parse is `null`, so positions (and the causes
 * that point at them) are kept. Braces are counted without reading strings, because the slip
 * is usually a broken string; a brace inside a fact's text is rare, and at worst loses that fact.
 */
export function salvageFacts(raw: string): (Record<string, unknown> | null)[] | null {
  const key = raw.search(/"facts"\s*:\s*\[/);
  const open = key >= 0 ? raw.indexOf("[", key) : raw.trimStart().startsWith("[") ? raw.indexOf("[") : -1;
  if (open < 0) return null;
  const out: (Record<string, unknown> | null)[] = [];
  let depth = 0;
  let start = -1;
  for (let i = open + 1; i < raw.length; i++) {
    const c = raw[i];
    if (c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        try {
          const v: unknown = JSON.parse(raw.slice(start, i + 1));
          out.push(v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
        } catch {
          out.push(null);
        }
        start = -1;
      }
    } else if (c === "]" && depth === 0) break;
  }
  return out.length > 0 ? out : null;
}

function stripFences(raw: string): string {
  const t = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  return fenced ? fenced[1]! : t;
}

export function parseExtraction(raw: string, eventDate: Date | null): ParseOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    // Tolerate prose around one JSON object.
    const first = raw.indexOf("{");
    const last = raw.lastIndexOf("}");
    if (first < 0 || last <= first) return { kind: "envelope" };
    try {
      parsed = JSON.parse(raw.slice(first, last + 1));
    } catch {
      const salvaged = salvageFacts(raw);
      if (!salvaged) return { kind: "envelope" };
      parsed = { facts: salvaged };
    }
  }

  let list: unknown;
  if (Array.isArray(parsed)) list = parsed;
  else if (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>)["facts"])) {
    list = (parsed as Record<string, unknown>)["facts"];
  } else return { kind: "envelope" };

  const entries = list as unknown[];
  const facts: ExtractedFact[] = [];
  const keysSeen = new Set<string>();
  let malformed = 0;
  let unparseable = 0;
  // Positions in the model's list → positions in ours, for remapping causes.
  const kept = new Map<number, number>();

  entries.forEach((entry, i) => {
    if (entry === null) {
      unparseable++; // a salvaged fact that was not valid JSON on its own
      return;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    const item = entry as Record<string, unknown>;
    Object.keys(item).forEach((k) => keysSeen.add(k));
    const textKey = ["what", "factual_core", "text"].find((k) => k in item);
    if (!textKey) {
      malformed++;
      return;
    }
    const what = str(item[textKey]);
    if (!what) return; // present but empty: skipped, not malformed
    const text = sanitize(composeFactText(what, str(item["when"]), str(item["who"]), str(item["why"]))).trim();
    if (isDegenerate(text)) return;

    const rawKind = str(item["fact_kind"]);
    const factKind: ExtractedFact["factKind"] =
      rawKind === "event" || rawKind === "conversation" || rawKind === "other" ? rawKind : "conversation";
    const rawType = str(item["fact_type"]);
    const factType: ExtractedFact["factType"] =
      rawType === "assistant" ? "experience" : rawType === "world" ? "world" : rawKind === "assistant" ? "experience" : "world";

    let occurredStart: Date | null = null;
    let occurredEnd: Date | null = null;
    if (factKind === "event") {
      occurredStart = parseIso(item["occurred_start"]) ?? inferStart(text, eventDate);
      occurredEnd = parseIso(item["occurred_end"]) ?? occurredStart;
    }

    const rawEntities = Array.isArray(item["entities"]) ? (item["entities"] as unknown[]) : [];
    const entities = rawEntities
      .map((e) => (typeof e === "string" ? e : typeof e === "number" ? String(e) : e && typeof e === "object" && "text" in e ? String((e as { text: unknown }).text) : ""))
      .map((e) => sanitize(e).replace(/\s+/g, " ").trim())
      .filter((e) => e.length > 0);

    const causes = Array.isArray(item["causal_relations"]) ? (item["causal_relations"] as unknown[]) : [];
    const causedBy = causes
      .map((c) => (c && typeof c === "object" ? (c as Record<string, unknown>)["target_index"] : undefined))
      .filter((t): t is number => typeof t === "number" && Number.isInteger(t) && t >= 0 && t < i);

    kept.set(i, facts.length);
    // Only the person's own things are counted: what the assistant suggested was not bought.
    const tally = factType === "world" ? parseTally(item["tally"]) : null;
    const inferred = item["inferred"] === true;
    facts.push({ text, factType, factKind, occurredStart, occurredEnd, entities, causedBy: causedBy.slice(0, 2), tally, inferred, takesBack: takesBackOf(item) });
  });

  // Causes point at the model's positions; rewrite them to ours and drop any
  // that pointed at a fact we rejected.
  for (const f of facts) f.causedBy = f.causedBy.flatMap((t) => (kept.has(t) ? [kept.get(t)!] : []));

  return { kind: "facts", facts, malformed, returned: entries.length, keysSeen: [...keysSeen], unparseable };
}

/**
 * What the fact replaces, if anything: a claim it corrects or retracts (never true), or an
 * earlier value it updates (true until now). "N/A" and empty mean nothing.
 */
function takesBackOf(item: Record<string, unknown>): ExtractedFact["takesBack"] {
  for (const kind of ["corrects", "retracts", "updates"] as const) {
    const claim = sanitize(str(item[kind]) ?? "").trim();
    if (claim && !/^(n\/?a|none|null|no)$/i.test(claim)) return { kind, claim: claim.slice(0, 500) };
  }
  return null;
}

// ── The call, with repair turns and overflow splitting ────────────────────

export interface ExtractDeps {
  agent: Agent;
  skills: readonly InlineSkill[];
  temperature?: number;
}

type Message = { role: "system"; content: string } | { role: "user"; content: string } | { role: "assistant"; content: string };

interface ModelReply {
  text: string;
  finishReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

/**
 * A repair turn runs warmer than the first try: at the first try's temperature a model tends to
 * write the same reply again, slip included, however the repair is worded.
 */
const REPAIR_TEMPERATURE = 0.5;

async function ask(deps: ExtractDeps, messages: Message[], attempt: number): Promise<ModelReply> {
  const base = deps.temperature ?? 0.1;
  const out = (await deps.agent.generate(messages, {
    modelSettings: { temperature: attempt === 1 ? base : Math.max(base, REPAIR_TEMPERATURE) },
  })) as unknown as ModelReply;
  return out;
}

export async function extractChunk(deps: ExtractDeps, req: ChunkRequest): Promise<{ facts: ExtractedFact[]; usage: ExtractionUsage }> {
  const usage: ExtractionUsage = { inputTokens: 0, outputTokens: 0 };
  const facts = await extractOrSplit(deps, req, usage);
  return { facts, usage };
}

async function extractOrSplit(deps: ExtractDeps, req: ChunkRequest, usage: ExtractionUsage): Promise<ExtractedFact[]> {
  const system: Message[] = deps.skills.map((s) => ({ role: "system" as const, content: activationText(s) }));
  const messages: Message[] = [...system, { role: "user", content: buildChunkMessage(req) }];

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const reply = await ask(deps, messages, attempt);
    usage.inputTokens += reply.usage?.inputTokens ?? 0;
    usage.outputTokens += reply.usage?.outputTokens ?? 0;

    if (reply.finishReason === "length") return split(deps, req, usage);

    const outcome = parseExtraction(reply.text, req.eventDate);
    const last = attempt === MAX_ATTEMPTS;
    if (outcome.kind === "envelope") {
      if (last) throw new ExtractionError("the model never returned a {\"facts\": [...]} object");
      messages.push(
        { role: "assistant", content: reply.text },
        { role: "user", content: 'Reply again with exactly one JSON object of the form {"facts": [...]}. An empty list is fine.' },
      );
      continue;
    }

    const usable = outcome.returned === 0 ? 1 : outcome.facts.length / outcome.returned;
    if (outcome.unparseable > 0 && usable < 0.8 && !last) {
      messages.push(
        { role: "assistant", content: reply.text },
        {
          role: "user",
          content:
            `${outcome.unparseable} of your facts were not valid JSON, for example a string missing its closing quote, ` +
            'or a quote inside a string that was not escaped as \\". Reply again with exactly one valid JSON object {"facts": [...]}.',
        },
      );
      continue;
    }
    if (outcome.malformed > 0 && usable < 0.8 && !last) {
      messages.push(
        { role: "assistant", content: reply.text },
        {
          role: "user",
          content:
            `Some facts used keys that are not part of the format (you used: ${outcome.keysSeen.join(", ")}). ` +
            "Each fact needs: what, when, where, who, why, fact_kind, occurred_start, occurred_end, fact_type, entities, causal_relations. Reply again.",
        },
      );
      continue;
    }
    if (outcome.malformed > 0 && outcome.facts.length === 0) {
      throw new ExtractionError(`no usable facts; the model used keys: ${outcome.keysSeen.join(", ")}`);
    }
    return outcome.facts;
  }
  throw new ExtractionError("extraction exhausted its attempts");
}

/** The answer overflowed the output limit: extract each half (§9.6). */
async function split(deps: ExtractDeps, req: ChunkRequest, usage: ExtractionUsage): Promise<ExtractedFact[]> {
  const halves = splitInHalf(req.chunk);
  if (!halves) return [];
  const [a, b] = await Promise.all(halves.map((chunk) => extractOrSplit(deps, { ...req, chunk }, usage)));
  // The second half's causes are positions in ITS list; shift them past the first half.
  const offset = a!.length;
  return [...a!, ...b!.map((f) => ({ ...f, causedBy: f.causedBy.map((t) => t + offset) }))];
}

export function splitInHalf(text: string): [string, string] | null {
  if (text.trim().length <= SPLIT_FLOOR) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed) && parsed.length >= 2) {
      const mid = Math.floor(parsed.length / 2);
      return [JSON.stringify(parsed.slice(0, mid)), JSON.stringify(parsed.slice(mid))];
    }
    if (Array.isArray(parsed) && parsed.length === 1 && parsed[0] && typeof parsed[0] === "object") {
      const turn = parsed[0] as Record<string, unknown>;
      if (typeof turn["content"] === "string") {
        const c = turn["content"];
        const m = Math.floor(c.length / 2);
        return [JSON.stringify([{ ...turn, content: c.slice(0, m) }]), JSON.stringify([{ ...turn, content: c.slice(m) }])];
      }
    }
    return null; // other JSON: give up rather than cut it into invalid JSON
  } catch {
    // plain text
  }
  const mid = Math.floor(text.length / 2);
  const span = Math.floor(text.length * 0.2);
  const window = text.slice(mid - span, mid + span);
  for (const sep of [". ", "! ", "? ", "\n\n"]) {
    const at = window.lastIndexOf(sep);
    if (at >= 0) {
      const cut = mid - span + at + sep.length;
      return [text.slice(0, cut), text.slice(cut)];
    }
  }
  return [text.slice(0, mid), text.slice(mid)];
}
