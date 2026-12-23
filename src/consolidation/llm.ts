import type { Agent } from "@mastra/core/agent";
import type { InlineSkill } from "@mastra/core/skills";
import { Defer } from "../operations";
import { sanitize } from "../retain/extract";
import { activationText } from "../skills/registry";

/**
 * The consolidation model call (spec/consolidation.md §8, §10).
 *
 * Like extraction, the agent's own prompt says only what it is; the procedure
 * lives in pre-activated skills. The reply is JSON as text, parsed here, and
 * then REPAIRED in code (§8, in the spec's order): models miscopy ids, update
 * an observation twice, or cite a fact that is not in the batch, and each of
 * those must be fixed or dropped deterministically rather than written.
 */

export interface BatchFact {
  id: string;
  text: string;
  occurredStart: Date | null;
  occurredEnd: Date | null;
  mentionedAt: Date | null;
}

interface SourceFact {
  text: string;
  context: string | null;
  occurredStart: Date | null;
  occurredEnd: Date | null;
  mentionedAt: Date | null;
}

export interface PoolObservation {
  id: string;
  text: string;
  proofCount: number;
  occurredStart: Date | null;
  occurredEnd: Date | null;
  mentionedAt: Date | null;
  sources: SourceFact[];
}

interface CreateAction {
  text: string;
  sourceFactIds: string[];
  reason: string;
}
interface UpdateAction {
  observationId: string;
  text: string;
  sourceFactIds: string[];
  reason: string;
}
interface DeleteAction {
  observationId: string;
  mergedInto: string | null;
  reason: string;
}
export interface ConsolidationResponse {
  creates: CreateAction[];
  updates: UpdateAction[];
  deletes: DeleteAction[];
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

// ── The request ────────────────────────────────────────────────────────────

/** Our own default wording (the spec asks for "any durable, notable information"). */
export const DEFAULT_MISSION = "Record any durable, notable information: who and what matters here, what was decided or agreed, what changed, and what is true now.";

const time = (d: Date | null) => (d ? d.toISOString().slice(0, 16) + "Z" : null);

function latest(...ds: (Date | null)[]): Date | null {
  const t = ds.filter((d): d is Date => d !== null);
  return t.length === 0 ? null : new Date(Math.max(...t.map((d) => d.getTime())));
}

function factLine(f: BatchFact): string {
  const when = [
    f.occurredStart && `occurred_start=${time(f.occurredStart)}`,
    f.occurredEnd && `occurred_end=${time(f.occurredEnd)}`,
    f.mentionedAt && `mentioned_at=${time(f.mentionedAt)}`,
  ].filter(Boolean);
  return `- [${f.id}] ${f.text}${when.length ? ` (${when.join(", ")})` : ""}`;
}

/** Characters are a fair stand-in for tokens at this scale (~4 per token). */
const CHARS_PER_TOKEN = 4;
const truncate = (s: string, maxTokens: number) => (maxTokens < 0 || s.length <= maxTokens * CHARS_PER_TOKEN ? s : `${s.slice(0, maxTokens * CHARS_PER_TOKEN)}…`);

export interface PromptInput {
  mission: string;
  /** null = unlimited. */
  remaining: number | null;
  /** Whose words the new facts are. Absent: the person's. */
  speaker?: "person" | "assistant";
  facts: readonly BatchFact[];
  pool: readonly PoolObservation[];
  sourceFactsMaxTokens: number;
  sourceFactsMaxTokensPerObservation: number;
}

export function buildConsolidationMessage(input: PromptInput): string {
  const parts: string[] = [`## Mission\n${input.mission.trim() || DEFAULT_MISSION}`];
  if (input.remaining === 0) {
    parts.push("## Capacity\nThe observation limit for this scope is reached: you may only update or delete observations, not create new ones.");
  } else if (input.remaining !== null && input.remaining <= input.facts.length) {
    parts.push(`## Capacity\nOnly ${input.remaining} new observation(s) may be created in this scope. Prefer updating existing observations.`);
  }
  if (input.speaker === "assistant") {
    parts.push(
      "## Whose words\nThese facts are what the assistant itself said, suggested, estimated or did, not what the person told it. " +
        "Every observation you write from them says so (\"The assistant suggested…\", \"The assistant estimated…\"): " +
        "never state the assistant's figures or advice as plain facts about the person's life or the world.",
    );
  }
  parts.push(`## New facts\n${input.facts.map(factLine).join("\n")}`);

  // §8: code computes "newer than the input" — the model is never asked to compare times.
  const newestInput = latest(...input.facts.flatMap((f) => [f.occurredStart, f.occurredEnd, f.mentionedAt]));
  let budget = input.sourceFactsMaxTokens;
  const lines = input.pool.map((o) => {
    const obsLatest = latest(o.occurredStart, o.occurredEnd, o.mentionedAt);
    const sources: Record<string, unknown>[] = [];
    let used = 0;
    for (const s of o.sources) {
      const text = truncate(s.text, input.sourceFactsMaxTokensPerObservation);
      const cost = Math.ceil(text.length / CHARS_PER_TOKEN);
      if (budget - cost < 0 || (input.sourceFactsMaxTokensPerObservation >= 0 && used + cost > input.sourceFactsMaxTokensPerObservation)) break;
      budget -= cost;
      used += cost;
      sources.push(
        compact({
          text,
          context: s.context ? truncate(s.context, 50) : null,
          occurred_start: time(s.occurredStart),
          occurred_end: time(s.occurredEnd),
          mentioned_at: time(s.mentionedAt),
        }),
      );
    }
    return JSON.stringify(
      compact({
        id: o.id,
        text: o.text,
        proof_count: o.proofCount,
        occurred_start: time(o.occurredStart),
        occurred_end: time(o.occurredEnd),
        mentioned_at: time(o.mentionedAt),
        newer_than_input_facts: obsLatest && newestInput && obsLatest > newestInput ? true : null,
        source_memories: sources,
      }),
    );
  });
  parts.push(`## Existing observations\n${lines.length ? `[\n${lines.join(",\n")}\n]` : "[] (none yet)"}`);
  return parts.join("\n\n");
}

function compact(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));
}

// ── Parsing ────────────────────────────────────────────────────────────────

/** The reply could not be used at all: no identical re-send, the batch is split instead (§8). */
export class FailFast extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FailFast";
  }
}

function parseJson(raw: string): unknown {
  const t = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  const body = fenced ? fenced[1]! : t;
  try {
    return JSON.parse(body);
  } catch {
    const first = body.indexOf("{");
    const last = body.lastIndexOf("}");
    if (first < 0 || last <= first) throw new FailFast("the reply was not JSON");
    try {
      return JSON.parse(body.slice(first, last + 1));
    } catch {
      throw new FailFast("the reply was not JSON");
    }
  }
}

const text = (v: unknown) => (typeof v === "string" ? sanitize(v).trim() : "");
const ids = (v: unknown) => [...new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => x.trim()) : [])];
const list = (v: unknown, key: string): Record<string, unknown>[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new FailFast(`"${key}" must be an array`);
  return v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x));
};

export function parseConsolidation(raw: string): ConsolidationResponse {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new FailFast("the reply must be one JSON object");
  const o = parsed as Record<string, unknown>;
  const creates = list(o["creates"], "creates")
    .map((c) => ({ text: text(c["text"]), sourceFactIds: ids(c["source_fact_ids"]), reason: text(c["reason"]) }))
    .filter((c) => c.text && c.sourceFactIds.length > 0);
  const updates = list(o["updates"], "updates")
    .map((u) => ({ observationId: text(u["observation_id"]), text: text(u["text"]), sourceFactIds: ids(u["source_fact_ids"]), reason: text(u["reason"]) }))
    .filter((u) => u.observationId && u.text && u.sourceFactIds.length > 0);
  const deletes = list(o["deletes"], "deletes")
    .map((d) => ({ observationId: text(d["observation_id"] ?? d["id"]), mergedInto: text(d["merged_into"]) || null, reason: text(d["reason"]) }))
    // A delete without an id is malformed; it is dropped, never allowed to sink the response.
    .filter((d) => d.observationId);
  return { creates, updates, deletes };
}

// ── §8 code-side repair ────────────────────────────────────────────────────

export interface RepairResult extends ConsolidationResponse {
  /** Creates and updates dropped because none of their sources is in the batch. */
  unresolvedActions: number;
}

const ws = (s: string) => s.replace(/\s+/g, " ").trim();

/** A miscopied id: not known, but exactly one known id shares its first 13 characters (two UUID groups). */
function repairId(id: string, known: ReadonlySet<string>): string {
  if (known.has(id) || id.length < 13) return id;
  const hits = [...known].filter((k) => k.slice(0, 13) === id.slice(0, 13));
  return hits.length === 1 ? hits[0]! : id;
}

function collapseUpdates(updates: readonly UpdateAction[]): UpdateAction[] {
  const byId = new Map<string, UpdateAction>();
  for (const u of updates) {
    const prev = byId.get(u.observationId);
    byId.set(u.observationId, prev ? { ...u, sourceFactIds: [...new Set([...prev.sourceFactIds, ...u.sourceFactIds])] } : u);
  }
  return [...byId.values()];
}

export function repairResponse(
  response: ConsolidationResponse,
  ctx: { factIds: readonly string[]; pool: readonly PoolObservation[]; remaining: number | null },
): RepairResult {
  const factIds = new Set(ctx.factIds);
  const poolIds = new Set(ctx.pool.map((o) => o.id));
  let creates = [...response.creates];
  let updates: UpdateAction[] = [];

  // 1. An "update" of a fact id is a create.
  for (const u of response.updates) {
    if (factIds.has(u.observationId)) creates.push({ text: u.text, sourceFactIds: u.sourceFactIds, reason: u.reason });
    else updates.push(u);
  }
  // 2. Never more creates than the scope has room for.
  if (ctx.remaining !== null) creates = creates.slice(0, ctx.remaining);
  // 3–4. Repair miscopied ids (pool ids, and — the same failure — fact ids), then collapse.
  const fixSources = (s: readonly string[]) => [...new Set(s.map((id) => repairId(id, factIds)))];
  updates = collapseUpdates(updates.map((u) => ({ ...u, observationId: repairId(u.observationId, poolIds), sourceFactIds: fixSources(u.sourceFactIds) })));
  creates = creates.map((c) => ({ ...c, sourceFactIds: fixSources(c.sourceFactIds) }));
  let deletes = response.deletes.map((d) => ({
    ...d,
    observationId: repairId(d.observationId, poolIds),
    mergedInto: d.mergedInto ? repairId(d.mergedInto, poolIds) : null,
  }));
  // 5. The update wins over a delete of the same observation.
  const updated = new Set(updates.map((u) => u.observationId));
  deletes = deletes.filter((d) => !updated.has(d.observationId));
  // 6. Deletes, updates and merge targets must name observations that were shown.
  updates = updates.filter((u) => poolIds.has(u.observationId));
  deletes = deletes
    .filter((d) => poolIds.has(d.observationId))
    .map((d) => ({ ...d, mergedInto: d.mergedInto && poolIds.has(d.mergedInto) && d.mergedInto !== d.observationId ? d.mergedInto : null }));
  const seenDeletes = new Set<string>();
  deletes = deletes.filter((d) => (seenDeletes.has(d.observationId) ? false : (seenDeletes.add(d.observationId), true)));
  // 7. Sources must be facts of this batch; an action left with none is unresolved.
  let unresolved = 0;
  const keep = <T extends { sourceFactIds: string[] }>(a: T): T | null => {
    const s = a.sourceFactIds.filter((id) => factIds.has(id));
    if (s.length === 0) {
      unresolved++;
      return null;
    }
    return { ...a, sourceFactIds: s };
  };
  updates = updates.map(keep).filter((u): u is UpdateAction => u !== null);
  creates = creates.map(keep).filter((c): c is CreateAction => c !== null);
  // 8. A create that restates a shown observation, or this response's own update, is dropped.
  const known = new Set([...ctx.pool.map((o) => ws(o.text)), ...updates.map((u) => ws(u.text))]);
  const createdTexts = new Set<string>();
  creates = creates.filter((c) => {
    const t = ws(c.text);
    if (known.has(t) || createdTexts.has(t)) return false;
    createdTexts.add(t);
    return true;
  });
  return { creates, updates, deletes, unresolvedActions: unresolved };
}

/** The facts this response touched (cited by a create or an update). */
export function touchedFacts(r: ConsolidationResponse): Set<string> {
  return new Set([...r.creates, ...r.updates].flatMap((a) => a.sourceFactIds));
}

// ── The call and its failure classes ───────────────────────────────────────

type Message = { role: "system"; content: string } | { role: "user"; content: string };
interface ModelReply {
  text: string;
  finishReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

interface ProviderError {
  statusCode?: number;
  isRetryable?: boolean;
  responseHeaders?: Record<string, string>;
  cause?: unknown;
}

function providerError(err: unknown): ProviderError | null {
  let e: unknown = err;
  for (let depth = 0; depth < 4 && e && typeof e === "object"; depth++) {
    const p = e as ProviderError;
    if (typeof p.statusCode === "number" || typeof p.isRetryable === "boolean") return p;
    e = p.cause;
  }
  return null;
}

/**
 * §8 failure classes. `propagate` leaves the facts alone and lets the JOB defer
 * or fail (an auth error or a rate limit says nothing about these facts);
 * `fail-fast` means re-sending the same prompt cannot help; `retry` is the rest.
 */
export function classify(err: unknown): { kind: "propagate"; error: Error } | { kind: "fail-fast" } | { kind: "retry" } {
  if (err instanceof FailFast) return { kind: "fail-fast" };
  const p = providerError(err);
  if (p?.statusCode === 401 || p?.statusCode === 403) return { kind: "propagate", error: err instanceof Error ? err : new Error(String(err)) };
  if (p?.statusCode === 429) {
    const reset = Number(p.responseHeaders?.["retry-after"] ?? p.responseHeaders?.["Retry-After"]);
    const at = new Date(Date.now() + (Number.isFinite(reset) && reset > 0 ? reset * 1000 : 60_000));
    return { kind: "propagate", error: new Defer(at, "the model provider is rate limiting") };
  }
  if (p?.isRetryable === false) return { kind: "fail-fast" };
  return { kind: "retry" };
}

export interface CallDeps {
  agent: Agent;
  skills: readonly InlineSkill[];
  temperature: number;
  maxAttempts: number;
  /** Injected so tests do not wait out the backoff. */
  sleep?: (ms: number) => Promise<void>;
  /** Counts every failed attempt, even ones a later split rescues (§8). */
  onFailedAttempt?: (err: unknown) => void;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * One call with the §8 retry policy. Returns the reply, or `null` when the
 * batch failed (the caller splits it); throws only for `propagate`.
 */
export async function callWithRetry<T>(deps: CallDeps, user: string, parse: (raw: string) => T, usage: Usage): Promise<T | null> {
  const messages: Message[] = [...deps.skills.map((s) => ({ role: "system" as const, content: activationText(s) })), { role: "user", content: user }];
  const sleep = deps.sleep ?? realSleep;
  for (let attempt = 1; attempt <= deps.maxAttempts; attempt++) {
    try {
      const reply = (await deps.agent.generate(messages, { modelSettings: { temperature: deps.temperature } })) as unknown as ModelReply;
      usage.inputTokens += reply.usage?.inputTokens ?? 0;
      usage.outputTokens += reply.usage?.outputTokens ?? 0;
      if (reply.finishReason === "length") throw new FailFast("the reply was cut off at the output limit");
      return parse(reply.text);
    } catch (err) {
      deps.onFailedAttempt?.(err);
      const c = classify(err);
      if (c.kind === "propagate") throw c.error;
      if (c.kind === "fail-fast" || attempt === deps.maxAttempts) return null;
      await sleep(Math.min(1000 * 2 ** (attempt - 1), 8000));
    }
  }
  return null;
}

// ── §10 the dedup adjudication ─────────────────────────────────────────────

export function buildDedupMessage(a: string, b: string): string {
  return `## Observation A\n${a}\n\n## Observation B\n${b}`;
}

/** An invalid or unparsable reply means `keep`; an empty merge text falls back to the twin's. */
export function parseDedup(raw: string, twinText: string): { action: "merge"; text: string } | { action: "keep" } {
  try {
    const o = parseJson(raw) as Record<string, unknown>;
    if (o["action"] !== "merge") return { action: "keep" };
    return { action: "merge", text: text(o["text"]) || twinText };
  } catch {
    return { action: "keep" };
  }
}
