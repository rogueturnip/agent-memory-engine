import type { Agent } from "@mastra/core/agent";
import { readProfile } from "../profile";
import type { InputProcessor, ProcessInputStepArgs } from "@mastra/core/processors";
import type { InlineSkill } from "@mastra/core/skills";
import { createTool } from "@mastra/core/tools";
import { createSkillTools } from "@mastra/core/workspace";
import { inlineWorkspaceSkills } from "../skills/workspace";
import { z } from "zod";
import type { MemoryConfig } from "../config";
import type { SqlPool } from "../db";
import { withScope } from "../db";
import { invalidInput, MemoryError } from "../errors";
import { sameOrigin, type MemoryOrigin } from "../origin";
import type { Budget, RecallRequest, RecallResult, TagFilter } from "../recall/types";
import type { MemoryScope, Viewer } from "../scope";
import type { SkillContext, SkillRegistry } from "../skills/registry";
import { activationText } from "../skills/registry";
import { applicableDirectives, listDirectives, type Directive } from "./directives";
import { Presenter } from "./presenter";
import { closingMessage, gatheredEvidence, isNeutral, normaliseDisposition, openingMessage, synthesisMessage, type Disposition, type OpeningInput } from "./prompt";
import { buildTools, newState, offeredTools, pagesRefreshedAfter, TOOL_DEFAULTS, wordsAroundFound, type ReflectState, type ToolDefaults, type ToolTraceEntry } from "./tools";

/**
 * REFLECT (spec/reflect.md): answer a question from a tenant's memory, as one
 * viewer, with a Mastra agent that has to SEARCH before it may answer.
 *
 * The loop is the agent's; the discipline around it is ours:
 *  - a forced opening (pages → observations → facts), set per step by an input
 *    processor;
 *  - gates: no answer before a search, no "not recorded" before recall;
 *  - the answer written as plain text by a closing call with no tools, or — when
 *    the run outgrew its context or the closing came back empty twice — by a
 *    synthesis pass over everything retrieved (map-reduce when it is large);
 *  - citations that can only name what was actually retrieved, and an id
 *    scrubber for anything the model made up.
 *
 * Every read happens as the viewer, under RLS: reflect can never tell someone
 * what recall would not have shown them.
 */

export interface ReflectRequest extends TagFilter {
  query: string;
  context?: string | null;
  /**
   * When the question is being asked. "Today" for the model, and the anchor for
   * every relative date its searches resolve. Default: `knownAt`, else now.
   */
  asOf?: string | Date;
  /**
   * Answer as the engine could have then: every search and the ledger read memory as it
   * stood at this moment (recall's `knownAt`), and a knowledge page refreshed after it is
   * not read. Separate from `asOf` on purpose: a "now" a little behind the clock must not
   * hide what was just said.
   */
  knownAt?: string | Date;
  budget?: Budget;
  /** Target length of the VISIBLE answer, in tokens. Never a provider cap. */
  maxTokens?: number | null;
  /** JSON Schema for a structured copy of the answer. */
  responseSchema?: Record<string, unknown> | null;
  /** Limit facts to these types (world, experience, observation). */
  types?: readonly string[] | null;
  createdAfter?: string | Date;
  createdBefore?: string | Date;
  excludeMentalModelIds?: readonly string[];
  /** Offer no knowledge-page tools at all (a refresh that must not read its siblings). */
  excludeMentalModels?: boolean;
  /** Internal (a mental-model refresh): override the tools' default budgets. */
  toolDefaults?: Partial<ToolDefaults>;
  /** Answer as sections (a knowledge page), not prose. */
  answerAsDocument?: boolean;
  /**
   * The language to answer in ("French", "es", "Brazilian Portuguese"). Wins over
   * the bank's `llmOutputLanguage`; neither set = the question's language.
   */
  language?: string;
  applyAllDirectives?: boolean;
  /** Keep memory ids in the answer text. Default: the bank's `reflectIdsInAnswer` (off). */
  idsInAnswer?: boolean;
  /**
   * Put the viewer's always-on profile (issue #9) in front of the question, so the answer knows who
   * it is talking to before it searches. Not with `knownAt`: the profile is what is true now.
   */
  includeProfile?: boolean;
}

export interface DocumentSection {
  heading: string;
  level: number;
  blocks: string[];
}

export interface BasedOnUnit {
  id: string;
  text: string;
  type: string;
  occurredStart: string | null;
  occurredEnd: string | null;
  mentionedAt: string | null;
  documentId: string | null;
  /** Where it came from (see RecallFact.origins): a conversation, a document or external data. */
  origins: MemoryOrigin[];
}

export interface ReflectResult {
  text: string;
  document: { sections: DocumentSection[] } | null;
  basedOn: {
    world: BasedOnUnit[];
    experience: BasedOnUnit[];
    opinion: never[];
    observation: BasedOnUnit[];
    "mental-models": string[];
    directives: { id: string; name: string; content: string }[];
  };
  structuredOutput: unknown;
  structuredOutputError: string | null;
  directivesApplied: { id: string; name: string; content: string }[];
  /** The answer is longer than `maxTokens` even after the rewrite. Reported, never fatal. */
  overLength: boolean;
  /**
   * The model's own verdict that memory does not hold the answer: the text is
   * a "not recorded", not an answer. From the closing's last line
   * (`ANSWER FOUND: no`), or from `answer_ready`'s flag when the closing gave none
   * or synthesis wrote the text. A missing flag reads as found.
   */
  abstained: boolean;
  /** How the answer was written. */
  path: "closing" | "synthesis" | "map-reduce";
  usage: { inputTokens: number; outputTokens: number };
  toolTrace: { tool: string; args: Record<string, unknown>; output: unknown; error?: string }[];
  iterations: number;
}

/** No usable answer came out. Never a placeholder: a placeholder reads as a real answer downstream. */
export class ReflectError extends MemoryError {
  constructor(message: string) {
    super("REFLECT_FAILED", message);
  }
}

export interface ReflectDeps {
  pool: SqlPool;
  scope: MemoryScope;
  viewer: Viewer;
  /** The tool-using agent. */
  reflector: Agent;
  /** Same model, no tools: closing fallbacks, synthesis, map/reduce, rewrite, structured output. */
  writer: Agent;
  skills: SkillRegistry;
  recall(request: RecallRequest): Promise<RecallResult>;
  embed(texts: string[]): Promise<number[][]>;
  /** The ledger (engine.tally) as this viewer, asked on the question's date: its working, or "" when nothing counts. */
  count?(question: string, asOf: Date, knownAt: Date | null): Promise<string>;
  cfg: MemoryConfig;
  bank: { mission: string | null; disposition: Disposition | null };
  now?: () => Date;
}

const BUDGET_MULTIPLIER: Record<Budget, number> = { low: 0.5, mid: 1, high: 2 };
const CHARS_PER_TOKEN = 4;
const tokensOf = (s: string) => Math.ceil(s.length / CHARS_PER_TOKEN);
const FORCED_ORDER = ["search_mental_models", "search_observations", "recall"] as const;
const NO_CLAIMS = "NO RELEVANT CLAIMS";

type Usage = { inputTokens: number; outputTokens: number };

interface Loop {
  step: number;
  forced: string[];
  forcedIndex: number;
  /** The tool the last step was told to call, and whether it already got its one retry. */
  expecting: string | null;
  retried: boolean;
  released: boolean;
  forceRecall: boolean;
  negativeRefused: boolean;
  ready: { answerFound: boolean } | null;
  anyToolCall: boolean;
  /** Repeated calls (`state.repeats`) the controller has already acted on. */
  repeatsSeen: number;
}

interface DonePayload {
  answer: string | null;
  document: { sections: DocumentSection[] } | null;
  answerFound: boolean;
  memoryIds: string[];
  observationIds: string[];
  mentalModelIds: string[];
}

function toolNamesOf(step: unknown): string[] {
  const calls = (step as { toolCalls?: unknown[] } | undefined)?.toolCalls ?? [];
  return calls.map((c) => {
    const o = c as { toolName?: string; payload?: { toolName?: string } };
    return o.toolName ?? o.payload?.toolName ?? "";
  });
}

function addUsage(total: Usage, out: unknown): void {
  const u = (out as { totalUsage?: { inputTokens?: number; outputTokens?: number }; usage?: { inputTokens?: number; outputTokens?: number } }) ?? {};
  const src = u.totalUsage ?? u.usage;
  total.inputTokens += src?.inputTokens ?? 0;
  total.outputTokens += src?.outputTokens ?? 0;
}

const isFalse = (v: unknown) => v === false || v === "false";

/** §6: decode a `document` the way a sloppy provider sends it, or say exactly what is wrong. */
export function parseDocument(raw: unknown): { sections: DocumentSection[] } | { error: string } {
  let v = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return { error: "document must be a JSON object {sections: [...]}, not markdown text" };
    }
  }
  if (Array.isArray(v)) v = { sections: v };
  if (!v || typeof v !== "object" || !Array.isArray((v as { sections?: unknown }).sections)) {
    return { error: "document must be {sections: [{heading, level, blocks}]} — a bare section needs the sections array around it" };
  }
  const errors: string[] = [];
  const sections = ((v as { sections: unknown[] }).sections ?? []).map((s, i) => {
    const o = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
    const heading = typeof o["heading"] === "string" ? o["heading"].replace(/^#+\s*/, "").trim() : "";
    if (!heading) errors.push(`sections[${i}].heading is required`);
    const level = Number.isInteger(o["level"]) ? (o["level"] as number) : 2;
    const blocks = Array.isArray(o["blocks"]) ? o["blocks"].filter((b): b is string => typeof b === "string" && b.trim().length > 0) : [];
    if (blocks.length === 0) errors.push(`sections[${i}].blocks must be a non-empty list of strings`);
    if (blocks.some((b) => /^#{1,6}\s/.test(b.trim()))) errors.push(`sections[${i}].blocks must not contain headings`);
    return { heading, level, blocks };
  });
  if (sections.length === 0) errors.push("sections must not be empty");
  return errors.length ? { error: errors.join("; ") } : { sections };
}

export function documentToMarkdown(doc: { sections: DocumentSection[] }): string {
  return doc.sections.map((s) => `${"#".repeat(Math.min(Math.max(s.level, 1), 6))} ${s.heading}\n\n${s.blocks.join("\n\n")}`).join("\n\n");
}

export async function reflect(deps: ReflectDeps, request: ReflectRequest): Promise<ReflectResult> {
  // ── validate ──
  if (typeof request.query !== "string" || !request.query.trim()) throw invalidInput("query is required");
  const budget: Budget = request.budget ?? (request.answerAsDocument ? "mid" : "low");
  if (!(budget in BUDGET_MULTIPLIER)) throw invalidInput("unknown budget");
  if (request.maxTokens !== undefined && request.maxTokens !== null && (!Number.isInteger(request.maxTokens) || request.maxTokens < 1)) {
    throw invalidInput("max_tokens must be a positive integer");
  }
  let schema: z.ZodType | null = null;
  if (request.responseSchema) {
    const props = (request.responseSchema as { properties?: unknown }).properties;
    if (!props || typeof props !== "object" || Object.keys(props).length === 0) throw invalidInput("response_schema needs at least one property");
    try {
      schema = (z as unknown as { fromJSONSchema(s: unknown): z.ZodType }).fromJSONSchema(request.responseSchema);
    } catch (err) {
      throw invalidInput(`response_schema is not a usable JSON Schema: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const { cfg } = deps;
  const knownAt = request.knownAt !== undefined ? new Date(request.knownAt) : null;
  if (knownAt && Number.isNaN(knownAt.getTime())) throw invalidInput("known_at is not a valid date");
  const now = request.asOf !== undefined ? new Date(request.asOf) : (knownAt ?? (deps.now ?? (() => new Date()))());
  if (Number.isNaN(now.getTime())) throw invalidInput("as_of is not a valid date");
  const documentMode = request.answerAsDocument === true;
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new ReflectError(`reflect timed out after ${cfg.reflectWallTimeoutSeconds}s`)), cfg.reflectWallTimeoutSeconds * 1000);
  // Time is kept back for the answer, measured from this model's own speed (see `pace`); this
  // backstop cuts a search still running when only the smallest reserve is left. A slow local
  // model once searched until the limit and the run ended with no answer at all.
  const limitMs = cfg.reflectWallTimeoutSeconds * 1000;
  const began = Date.now();
  const pace = newPace(limitMs);
  const searchStop = new AbortController();
  const searchTimer = setTimeout(() => searchStop.abort(), limitMs * (1 - MIN_RESERVE));
  const searchSignal = AbortSignal.any([timeout.signal, searchStop.signal]);
  const temperature = cfg.reflectTemperature < 0 ? undefined : cfg.reflectTemperature;

  try {
    const filter: TagFilter = { tags: request.tags, tagsMatch: request.tagsMatch, tagGroups: request.tagGroups };
    const directives = applicableDirectives(await listDirectives(deps.pool, deps.scope, deps.viewer, { activeOnly: true }), filter, request.applyAllDirectives === true);
    const disposition = normaliseDisposition(deps.bank.disposition);
    const outputLanguage = answerLanguage(request.language) ?? (cfg.llmOutputLanguage.trim() || null);
    const excluded = new Set(request.excludeMentalModelIds ?? []);
    // A page is rewritten in place on refresh: one refreshed after the moment asked about may
    // say what was not known then. One refreshed before it holds only what was.
    if (knownAt) for (const id of await pagesRefreshedAfter(deps.pool, deps.scope, deps.viewer, knownAt)) excluded.add(id);
    const offered = await offeredTools({ pool: deps.pool, scope: deps.scope, viewer: deps.viewer, excludedMentalModels: excluded }, { observations: cfg.enableObservations, ledger: deps.count !== undefined });
    if (request.excludeMentalModels) {
      offered.delete("search_mental_models");
      offered.delete("read_mental_models");
    }
    const iterations = Math.max(1, Math.round(cfg.reflectMaxIterations * BUDGET_MULTIPLIER[budget]));

    const presenter = new Presenter();
    const opening: OpeningInput = {
      query: request.query,
      context: request.context ?? null,
      today: now,
      maxTokens: request.maxTokens ?? null,
      documentMode,
      mission: deps.bank.mission,
      disposition,
      directives,
      outputLanguage,
      profile: request.includeProfile && !knownAt ? ((await readProfile(deps.pool, deps.scope, deps.viewer))?.text ?? null) : null,
    };
    const openingText = openingMessage(opening);
    presenter.see(openingText);

    const skillCtx = (phase: string): SkillContext => ({ phase, directives: directives.length > 0, disposition: !isNeutral(disposition), document: documentMode });
    const system = (skills: readonly InlineSkill[]) => skills.map((s) => ({ role: "system" as const, content: activationText(s) }));
    const state: ReflectState = newState();
    const used = () => tokensOf(openingText) + state.trace.reduce((a, t) => a + tokensOf(JSON.stringify(t.presented ?? "")), 0);
    const overBudget = () => used() > cfg.reflectMaxContextTokens;

    const loop: Loop = {
      step: 0,
      forced: FORCED_ORDER.filter((t) => offered.has(t)),
      forcedIndex: 0,
      expecting: null,
      retried: false,
      released: false,
      forceRecall: false,
      negativeRefused: false,
      ready: null,
      anyToolCall: false,
      repeatsSeen: 0,
    };
    // A model repeating a call is going round in circles. It is sent to the first search it has
    // not run, in the forced order; with none left and a second repeat, the search ends and the
    // answer is written from what was found. A fresh page once released the forced order, and a
    // small model then read that page again and again for every step, never reaching recall.
    const skippedLayer = () => FORCED_ORDER.find((t) => offered.has(t) && !state.ran.has(t)) ?? null;
    const goingInCircles = () => state.repeats >= 2 && state.repeats > loop.repeatsSeen && skippedLayer() === null;

    const tools = buildTools(
      {
        pool: deps.pool,
        scope: deps.scope,
        viewer: deps.viewer,
        presenter,
        state,
        // Relative dates in a search ("last month") resolve against the asking time, not the wall clock.
        recall: (req) => deps.recall({ ...req, queryTimestamp: now.toISOString() }),
        embed: deps.embed,
        asOf: now,
        ...(deps.count ? { count: (q: string) => deps.count!(q, now, knownAt) } : {}),
        filters: {
          ...filter,
          types: request.types,
          createdAfter: request.createdAfter,
          createdBefore: request.createdBefore,
          ...(knownAt ? { knownAt } : {}),
        },
        defaults: { ...TOOL_DEFAULTS, ...request.toolDefaults },
        tokenCeiling: () => Math.max(1000, Math.min(16_000, cfg.reflectMaxContextTokens - used())),
        excludedMentalModels: excluded,
        onPages: (pages) => {
          // §4 release: fresh, non-empty pages at low/mid budget stop the forced descent.
          if (budget === "high" || pages.length === 0 || !pages.every((p) => !p.is_stale && (p.content ?? "").trim().length > 0)) return null;
          loop.released = true;
          return "These pages are fresh. Answer from them if they state the answer; search further only for a specific missing detail.";
        },
      },
      offered,
    );

    tools["answer_ready"] = createTool({
      id: "answer_ready",
      description: "Call when you have gathered enough to answer. answer_found is false only if the memory truly does not hold the answer.",
      inputSchema: z.object({ answer_found: z.unknown().optional() }).passthrough(),
      execute: (async (input: { answer_found?: unknown }) => {
        if (!state.searched) return { error: "Search first: no search has returned a result yet." };
        const negative = isFalse(input.answer_found);
        // §5: "not recorded" needs a recall with the key terms first — once, and not on the last turn.
        if (negative && offered.has("recall") && !state.recallRan && !loop.negativeRefused && loop.step < iterations - 1) {
          loop.negativeRefused = true;
          loop.forceRecall = true;
          return { error: "Before concluding it is not recorded, call recall with the question's key terms exactly as written (names, numbers, codes)." };
        }
        loop.ready = { answerFound: !negative };
        return { ok: true };
      }) as never,
    });

    // The per-step controller: forced opening, then `required` (never a prose turn).
    const control: InputProcessor = {
      id: "reflect-control",
      name: "reflect-control",
      processInputStep: (args: ProcessInputStepArgs) => {
        pace.stepStarts();
        loop.step = args.stepNumber;
        const called = args.stepNumber > 0 ? toolNamesOf(args.steps[args.steps.length - 1]) : [];
        if (called.length > 0) loop.anyToolCall = true;
        if (loop.expecting) {
          const hit = called.includes(loop.expecting);
          // A forced step that produced no call gets ONE retry; then that layer is skipped.
          const advance = hit || loop.retried;
          loop.retried = !advance;
          if (advance) {
            if (loop.expecting === "recall" && loop.forceRecall) loop.forceRecall = false;
            else if (loop.forced[loop.forcedIndex] === loop.expecting) loop.forcedIndex++;
          }
        }
        let name: string | null = null;
        const repeated = state.repeats > loop.repeatsSeen;
        loop.repeatsSeen = state.repeats;
        if (repeated && skippedLayer()) name = skippedLayer();
        else if (loop.forceRecall) name = "recall";
        else if (!loop.released && loop.forcedIndex < loop.forced.length) name = loop.forced[loop.forcedIndex]!;
        loop.expecting = name;
        return { toolChoice: name ? { type: "tool" as const, toolName: name } : ("required" as const) };
      },
    };

    // ── the tool loop ──
    const loopResolved = deps.skills.resolve("reflector", skillCtx("loop"));
    const loopSkills = loopResolved.preactivated;
    // On-demand skills ride on Mastra's own skill tools; the agent loads one when the question calls for it.
    const skillTools = loopResolved.onDemand.length ? createSkillTools(inlineWorkspaceSkills(loopResolved.onDemand)) : {};
    let steps = 0;
    try {
      const out = await deps.reflector.generate([...system(loopSkills), { role: "user" as const, content: openingText }], {
        toolsets: { memory: tools as never, skills: skillTools as never },
        maxSteps: iterations,
        stopWhen: () => loop.ready !== null || state.fatal !== null || overBudget() || goingInCircles() || !pace.stepEnds(),
        inputProcessors: [control],
        abortSignal: searchSignal,
        modelSettings: { temperature, maxRetries: 1 },
      } as never);
      addUsage(usage, out);
      steps = (out as { steps?: unknown[] }).steps?.length ?? 0;
      for (const s of (out as { steps?: unknown[] }).steps ?? []) if (toolNamesOf(s).length > 0) loop.anyToolCall = true;
      const err = (out as { error?: unknown }).error;
      if (err && state.fatal === null && !searchStop.signal.aborted) throw err;
    } catch (err) {
      if (timeout.signal.aborted) throw timeout.signal.reason;
      if (!searchStop.signal.aborted) throw err;
    }
    clearTimeout(searchTimer);
    // Cut short while searching: whatever the tools returned is the evidence to answer from.
    if (searchStop.signal.aborted && state.trace.length > 0) loop.anyToolCall = true;
    if (state.fatal !== null) throw state.fatal;
    if (!loop.anyToolCall) throw new ReflectError(`a tool-calling model is required: the model never called a tool (asked for ${loop.forced[0] ?? "a required tool"})`);

    // ── the answer ──
    let payload: DonePayload | null = null;
    let path: ReflectResult["path"] = "closing";
    const evidence = gatheredEvidence(state, presenter, now);
    const closingSkills = deps.skills.resolve("reflector", skillCtx("closing")).preactivated;
    const closingStarted = Date.now();
    if (!overBudget()) payload = await closing(deps, { openingText, opening, evidence, state, loop, skills: closingSkills, presenter, documentMode, temperature, signal: timeout.signal, usage });
    // Before "not recorded": read what was actually said around the closest memories, and answer
    // again from that. The fact keeps the gist; the detail asked for is often in the turn beside it.
    // The second look is extra: it runs only when another answer call fits in the time left, and
    // if it cannot finish the first answer stands. It once ran into the limit and the run ended
    // with no answer at all, though it already had one.
    const lookUntil = began + limitMs * (1 - MIN_RESERVE);
    const lookFits = () => Date.now() + (Date.now() - closingStarted) <= lookUntil;
    if (payload && !payload.answerFound && state.evidence.size > 0 && !overBudget() && !timeout.signal.aborted && lookFits()) {
      const words = await wordsAroundFound({ pool: deps.pool, scope: deps.scope, viewer: deps.viewer, state }, request.query);
      if (words) {
        const lookStop = new AbortController();
        const lookTimer = setTimeout(() => lookStop.abort(), Math.max(0, lookUntil - Date.now()));
        const first = payload;
        try {
          const again = await closing(deps, {
            openingText,
            opening,
            evidence: `${evidence}\n\nWhat was actually said around the closest memories (the detail asked for may be here, though the memories above leave it out):\n${words}`,
            state,
            loop,
            skills: closingSkills,
            presenter,
            documentMode,
            temperature,
            signal: AbortSignal.any([timeout.signal, lookStop.signal]),
            usage,
          });
          if (again) payload = again;
        } catch (err) {
          if (!lookStop.signal.aborted || timeout.signal.aborted) throw err;
          payload = first;
        } finally {
          clearTimeout(lookTimer);
        }
      }
    }
    let text: string;
    let document: { sections: DocumentSection[] } | null = null;
    let synthCited: ReturnType<typeof citedIn> | null = null;
    if (payload) {
      document = payload.document;
      text = document ? documentToMarkdown(document) : (payload.answer ?? "");
    } else {
      // §6.2–6.3: forced synthesis, map-reduce when the evidence is large.
      const synth = await synthesize(deps, { opening, evidence, state, skillCtx, documentMode, signal: timeout.signal, usage, temperature });
      path = synth.path;
      text = synth.text;
      document = synth.document;
      synthCited = citedIn(text, presenter);
    }
    // The answer calls were cancelled by the limit: say that, not "no answer".
    if (timeout.signal.aborted) throw timeout.signal.reason;
    if (!text.trim()) throw new ReflectError("the run produced no answer");

    // ── §7 length rewrite ──
    let overLength = false;
    if (request.maxTokens && tokensOf(text) > request.maxTokens) {
      const rewritten = await rewrite(deps, { text, document, maxTokens: request.maxTokens, skills: deps.skills.resolve("reflector", skillCtx("rewrite")).preactivated, signal: timeout.signal, usage });
      text = rewritten.text;
      document = rewritten.document;
      overLength = tokensOf(text) > request.maxTokens;
    }

    // ── §8 aliases back to ids, unseen ids scrubbed; or, for a person to read, no ids at all ──
    const prose = (request.idsInAnswer ?? cfg.reflectIdsInAnswer) ? (t: string) => presenter.resolveProse(t) : (t: string) => presenter.stripIds(t);
    text = prose(text);
    if (document) document = { sections: document.sections.map((s) => ({ ...s, heading: prose(s.heading), blocks: s.blocks.map((b) => prose(b)) })) };

    // ── §8 citations: only what was retrieved, per kind ──
    const cite = (ids: string[], kind: "fact" | "observation" | "page") => ids.map((x) => presenter.resolve(x)).filter((id) => state.retrieved[kind].has(id));
    const cited = {
      fact: cite(payload?.memoryIds ?? synthCited?.fact ?? [], "fact"),
      observation: cite(payload?.observationIds ?? synthCited?.observation ?? [], "observation"),
      page: cite(payload?.mentalModelIds ?? synthCited?.page ?? [], "page"),
    };
    const basedOn = await buildBasedOn(deps, state, cited, directives);

    // ── §9 structured output ──
    let structuredOutput: unknown = null;
    let structuredOutputError: string | null = null;
    if (schema && request.responseSchema) {
      const s = await structured(deps, { text, schema, jsonSchema: request.responseSchema, skills: deps.skills.resolve("reflector", skillCtx("structured")).preactivated, signal: timeout.signal, usage });
      structuredOutput = s.value;
      structuredOutputError = s.error;
    }

    const applied = directives.map((d) => ({ id: d.id, name: d.name, content: d.content }));
    return {
      text,
      document,
      basedOn,
      structuredOutput,
      structuredOutputError,
      directivesApplied: applied,
      overLength,
      abstained: payload ? !payload.answerFound : loop.ready?.answerFound === false,
      path,
      usage,
      toolTrace: state.trace.map((t) => ({ tool: t.tool, args: t.args, output: t.output, ...(t.error ? { error: t.error } : {}) })),
      iterations: steps,
    };
  } catch (err) {
    if (timeout.signal.aborted && !(err instanceof ReflectError)) throw timeout.signal.reason;
    throw err;
  } finally {
    clearTimeout(timer);
    clearTimeout(searchTimer);
  }
}

// ── §6.1 the closing call ────────────────────────────────────────────────

interface ClosingInput {
  openingText: string;
  opening: OpeningInput;
  /** Everything found, gathered (see gatheredEvidence). */
  evidence: string;
  state: ReflectState;
  loop: Loop;
  skills: InlineSkill[];
  presenter: Presenter;
  documentMode: boolean;
  temperature: number | undefined;
  signal: AbortSignal;
  usage: Usage;
}

/** The least share of the time limit kept back for writing the answer, however fast the model. */
const MIN_RESERVE = 0.2;

/**
 * Time for the search loop, from the model's own speed: another search starts only when it and
 * the answer could both finish inside the limit. The answer is reckoned at two steps (the call
 * that writes it, and one re-ask), each as slow as the slowest search step so far: a step and
 * the answer re-read about the same evidence. A fixed split could not fit both a fast hosted
 * model and a local one taking a minute a step.
 */
export function newPace(limitMs: number, now: () => number = Date.now) {
  const began = now();
  let started = began;
  let slowest = 0;
  return {
    stepStarts() {
      started = now();
    },
    /** A step has finished: true while another step still leaves time to answer. */
    stepEnds(): boolean {
      const t = now();
      slowest = Math.max(slowest, t - started);
      const reserve = Math.max(2 * slowest, limitMs * MIN_RESERVE);
      return t - began + slowest + reserve <= limitMs;
    },
  };
}

/** The closing's last line: whether the memories held the answer. Read, then cut from the answer. */
const FOUND_LINE = /\n?[ \t]*[*_`]*answer[ _]found[*_`]*\s*[:=-][\s*_`]*(yes|no|true|false)\b[*_`.]*[ \t]*$/i;

/** The answer text and the closing's own verdict on whether it found one (null when it gave none). */
export function readFound(raw: string): { text: string; found: boolean | null } {
  const t = raw.trim();
  const m = FOUND_LINE.exec(t);
  if (!m) return { text: t, found: null };
  return { text: t.slice(0, m.index).trim(), found: /^(yes|true)$/i.test(m[1]!) };
}

/**
 * A knowledge page written as markdown: one section per heading, its paragraphs as blocks. A
 * small model writes markdown reliably and a JSON document of sections not, so the page is read
 * from the markdown rather than asked for as JSON.
 */
export function markdownToDocument(raw: string): { sections: DocumentSection[] } | { error: string } {
  const sections: DocumentSection[] = [];
  let current: DocumentSection | null = null;
  let para: string[] = [];
  let before = "";
  const flush = () => {
    const block = para.join("\n").trim();
    para = [];
    if (!block) return;
    if (current) current.blocks.push(block);
    else before += block;
  };
  for (const line of raw.replace(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i, "$1").split("\n")) {
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      current = { heading: h[2]!.trim(), level: h[1]!.length, blocks: [] };
      sections.push(current);
    } else if (!line.trim()) flush();
    else para.push(line);
  }
  flush();
  if (sections.length === 0) return { error: "the page has no headings: start each section with a markdown heading such as \"## Opening hours\"" };
  if (before) return { error: "write nothing before the first heading" };
  const empty = sections.filter((s) => s.blocks.length === 0).map((s) => `"${s.heading}"`);
  if (empty.length) return { error: `every heading needs text under it: ${empty.join(", ")} has none` };
  return { sections };
}

/** Aliases written in the answer ([f3], (o2), p1), as ids per kind: what the answer cites. */
function citedIn(text: string, presenter: Presenter): { fact: string[]; observation: string[]; page: string[] } {
  const out = { fact: [] as string[], observation: [] as string[], page: [] as string[] };
  for (const m of text.matchAll(/\b[fop]\d+\b/g)) {
    const id = presenter.resolve(m[0]);
    if (id === m[0]) continue;
    const kind = presenter.kind(id);
    if (kind === "fact" || kind === "observation" || kind === "page") if (!out[kind].includes(id)) out[kind].push(id);
  }
  return out;
}

/**
 * §6.1: the answer, written as plain text by a call with no tools. It once had to go inside a
 * `done` tool call's JSON arguments, which a small local model sometimes broke (a stray brace,
 * a zero byte), costing a re-ask every time. Everything `done` carried now comes from the text:
 * citations from the ids in it, whether it found the answer from its last line, a page's
 * sections from its headings. Null: two empty replies, so synthesis writes it.
 */
async function closing(deps: ReflectDeps, c: ClosingInput): Promise<DonePayload | null> {
  let feedback: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const out = await deps.reflector.generate(
      [...c.skills.map((s) => ({ role: "system" as const, content: activationText(s) })), { role: "user" as const, content: closingMessage(c.openingText, c.evidence, c.opening, feedback) }],
      { abortSignal: c.signal, modelSettings: { temperature: c.temperature, maxRetries: 1 } } as never,
    );
    addUsage(c.usage, out);
    const { text, found } = readFound((out as { text?: string }).text ?? "");
    if (!text) {
      feedback = "your reply was empty. Write the answer.";
      continue;
    }
    let document: DonePayload["document"] = null;
    if (c.documentMode) {
      const parsed = markdownToDocument(text);
      if ("error" in parsed) {
        feedback = parsed.error;
        continue;
      }
      document = parsed;
    }
    const cited = citedIn(text, c.presenter);
    return {
      answer: document ? null : text,
      document,
      // No last line: the search's own verdict (`answer_ready`), and found when it gave none either.
      answerFound: found ?? c.loop.ready?.answerFound ?? true,
      memoryIds: cited.fact,
      observationIds: cited.observation,
      mentalModelIds: cited.page,
    };
  }
  if (c.documentMode && feedback) throw new ReflectError(`the document failed validation twice: ${feedback}`);
  return null;
}

// ── §6.2–6.3 forced synthesis and map-reduce ─────────────────────────────

interface SynthInput {
  opening: OpeningInput;
  evidence: string;
  state: ReflectState;
  skillCtx(phase: string): SkillContext;
  documentMode: boolean;
  signal: AbortSignal;
  usage: Usage;
  temperature: number | undefined;
}

const LIST_KEYS = ["observations", "memories", "results", "mental_models"] as const;

/** Greedy, order-keeping packing of the evidence into chunks of at most `budget` tokens (§6.3). */
export function packEvidence(trace: readonly Pick<ToolTraceEntry, "tool" | "args" | "presented">[], budget: number): string[] {
  const pieces: string[] = [];
  for (const t of trace) {
    const head = `${t.tool}(${JSON.stringify({ ...t.args, reason: undefined })})`;
    const whole = `${head}\n${JSON.stringify(t.presented)}`;
    if (tokensOf(whole) <= budget) {
      pieces.push(whole);
      continue;
    }
    // Oversized: split on its list; a sibling bigger than half the budget is packed on its own.
    const presented = (t.presented ?? {}) as Record<string, unknown>;
    const key = LIST_KEYS.find((k) => Array.isArray(presented[k]));
    for (const [k, v] of Object.entries(presented)) {
      if (k === key) continue;
      const s = `${head} ${k}: ${JSON.stringify(v)}`;
      pieces.push(tokensOf(s) > budget ? s.slice(0, budget * CHARS_PER_TOKEN) : s);
    }
    if (key) {
      for (const item of presented[key] as unknown[]) {
        const s = `${head} ${key}: ${JSON.stringify(item)}`;
        pieces.push(tokensOf(s) > budget ? s.slice(0, budget * CHARS_PER_TOKEN) : s);
      }
    }
  }
  const chunks: string[] = [];
  let current = "";
  for (const p of pieces) {
    if (current && tokensOf(current) + tokensOf(p) > budget) {
      chunks.push(current);
      current = "";
    }
    current = current ? `${current}\n\n${p}` : p;
  }
  if (current) chunks.push(current);
  return chunks;
}

async function synthesize(deps: ReflectDeps, s: SynthInput): Promise<{ text: string; document: { sections: DocumentSection[] } | null; path: "synthesis" | "map-reduce" }> {
  const budget = Math.max(1024, Math.floor(0.8 * deps.cfg.reflectMaxContextTokens));
  // The gathered evidence when it fits; past that, the tool results packed for map-reduce.
  const chunks = tokensOf(s.evidence) <= budget ? (s.evidence ? [s.evidence] : []) : packEvidence(s.state.trace, budget);
  const write = async (phase: "synthesis" | "reduce", evidence: string) => {
    const skills = deps.skills.resolve("reflector", s.skillCtx(phase)).preactivated;
    const out = await deps.writer.generate(
      [...skills.map((k) => ({ role: "system" as const, content: activationText(k) })), { role: "user" as const, content: synthesisMessage(s.opening, evidence) + (s.documentMode ? '\n\nReply with the document JSON only: {"sections": [...]}' : "") }],
      { abortSignal: s.signal, modelSettings: { temperature: s.temperature, maxRetries: 1 } } as never,
    );
    addUsage(s.usage, out);
    return (out as { text?: string }).text ?? "";
  };
  let raw: string;
  let path: "synthesis" | "map-reduce" = "synthesis";
  if (chunks.length <= 1) {
    raw = await write("synthesis", chunks[0] ?? "");
    // An empty reply is a slip, not an answer: one more try before the run fails for want of one.
    if (!raw.trim()) raw = await write("synthesis", chunks[0] ?? "");
  } else {
    path = "map-reduce";
    const mapSkills = deps.skills.resolve("reflector", s.skillCtx("map")).preactivated;
    const claims = await Promise.all(
      chunks.map(async (chunk) => {
        const out = await deps.writer.generate(
          [...mapSkills.map((k) => ({ role: "system" as const, content: activationText(k) })), { role: "user" as const, content: `## Question\n${s.opening.query}\n\n## Evidence\n${chunk}` }],
          { abortSignal: s.signal, modelSettings: { temperature: 0, maxRetries: 1 } } as never,
        );
        addUsage(s.usage, out);
        const t = ((out as { text?: string }).text ?? "").trim();
        return t === NO_CLAIMS ? "" : t;
      }),
    );
    const reduce = claims.filter(Boolean).map((c, i) => `### Claims ${i + 1}\n${c}`).join("\n\n");
    raw = await write("reduce", reduce);
    if (!raw.trim()) raw = await write("reduce", reduce);
  }
  if (!s.documentMode) return { text: raw.trim(), document: null, path };
  const parsed = parseDocument(extractJson(raw));
  if ("error" in parsed) throw new ReflectError(`synthesis did not produce a valid document: ${parsed.error}`);
  return { text: documentToMarkdown(parsed), document: parsed, path };
}

function extractJson(raw: string): unknown {
  const t = raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
  try {
    return JSON.parse(t);
  } catch {
    const a = t.indexOf("{");
    const b = t.lastIndexOf("}");
    if (a >= 0 && b > a) {
      try {
        return JSON.parse(t.slice(a, b + 1));
      } catch {
        return t;
      }
    }
    return t;
  }
}

// ── §7 length rewrite ────────────────────────────────────────────────────

async function rewrite(
  deps: ReflectDeps,
  r: { text: string; document: { sections: DocumentSection[] } | null; maxTokens: number; skills: InlineSkill[]; signal: AbortSignal; usage: Usage },
): Promise<{ text: string; document: { sections: DocumentSection[] } | null }> {
  const ask = async (extra = "") => {
    const body = r.document ? JSON.stringify(r.document) : r.text;
    const out = await deps.writer.generate(
      [...r.skills.map((k) => ({ role: "system" as const, content: activationText(k) })), { role: "user" as const, content: `## Target\nAbout ${r.maxTokens} tokens.\n\n## Answer\n${body}${extra}` }],
      { abortSignal: r.signal, modelSettings: { temperature: 0, maxRetries: 1 } } as never,
    );
    addUsage(r.usage, out);
    return ((out as { text?: string }).text ?? "").trim();
  };
  const first = await ask();
  if (!r.document) return { text: first || r.text, document: null };
  let parsed = parseDocument(extractJson(first));
  if ("error" in parsed) parsed = parseDocument(extractJson(await ask(`\n\n## Your last reply was invalid\n${parsed.error}\nReply with the sections JSON only.`)));
  // A rewrite that will not come back as sections keeps the original document.
  if ("error" in parsed) return { text: r.text, document: r.document };
  return { text: documentToMarkdown(parsed), document: parsed };
}

// ── §9 structured output ─────────────────────────────────────────────────

export async function extractStructured(
  writer: Agent,
  skills: SkillRegistry,
  text: string,
  jsonSchema: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ value: unknown; error: string | null; usage: Usage }> {
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let schema: z.ZodType;
  try {
    schema = (z as unknown as { fromJSONSchema(s: unknown): z.ZodType }).fromJSONSchema(jsonSchema);
  } catch (err) {
    return { value: null, error: `response_schema is not a usable JSON Schema: ${err instanceof Error ? err.message : String(err)}`, usage };
  }
  const out = await structured({ writer } as ReflectDeps, {
    text,
    schema,
    jsonSchema,
    skills: skills.resolve("reflector", { phase: "structured" }).preactivated,
    signal: signal ?? new AbortController().signal,
    usage,
  });
  return { ...out, usage };
}

async function structured(
  deps: ReflectDeps,
  s: { text: string; schema: z.ZodType; jsonSchema: Record<string, unknown>; skills: InlineSkill[]; signal: AbortSignal; usage: Usage },
): Promise<{ value: unknown; error: string | null }> {
  let feedback = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const out = await deps.writer.generate(
      [...s.skills.map((k) => ({ role: "system" as const, content: activationText(k) })), { role: "user" as const, content: `## Schema\n${JSON.stringify(s.jsonSchema)}\n\n## Answer\n${s.text}${feedback}` }],
      { abortSignal: s.signal, modelSettings: { temperature: 0, maxRetries: 1 } } as never,
    );
    addUsage(s.usage, out);
    const parsed = s.schema.safeParse(extractJson((out as { text?: string }).text ?? ""));
    if (parsed.success) return { value: parsed.data, error: null };
    feedback = `\n\n## Your last reply did not match the schema\n${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("\n")}`;
  }
  return { value: null, error: feedback.replace(/^\n\n## Your last reply did not match the schema\n/, "") };
}

// ── §10 based_on ─────────────────────────────────────────────────────────

/** A language name or code, one short line: it is written into the prompt. */
function answerLanguage(v: string | undefined): string | null {
  if (v === undefined) return null;
  const t = v.trim();
  if (!t) return null;
  if (t.length > 60 || !/^[\p{L}\p{M}][\p{L}\p{M}\s()'-]*$/u.test(t)) throw invalidInput("language must be a language name or code, such as \"French\" or \"pt-BR\"");
  return t;
}

async function buildBasedOn(
  deps: ReflectDeps,
  state: ReflectState,
  cited: { fact: string[]; observation: string[]; page: string[] },
  directives: readonly Directive[],
): Promise<ReflectResult["basedOn"]> {
  // Cited ids of a kind if any were cited; otherwise everything of that kind that was retrieved.
  const pick = (kind: "fact" | "observation" | "page") => (cited[kind].length ? cited[kind] : [...state.retrieved[kind]]);
  const unitIds = [...pick("fact"), ...pick("observation")];
  // Re-read from the store, as the viewer: callers get stored provenance, never the pruned tool copy.
  const rows = unitIds.length
    ? await withScope(deps.pool, deps.scope, deps.viewer, async (tx) =>
        (
          await tx.query<{ id: string; text: string; fact_type: string; occurred_start: Date | null; occurred_end: Date | null; mentioned_at: Date | null; document_id: string | null; origins: MemoryOrigin[] | null }>(
            // A fact's origin is its document's; an observation's, those of the readable facts behind it.
            `SELECT u.id, u.text, u.fact_type, u.occurred_start, u.occurred_end, u.mentioned_at, u.document_id,
                    (SELECT jsonb_agg(DISTINCT d.origin) FROM memory.memory_documents d
                      WHERE d.tenant_id = u.tenant_id AND d.bank_id = u.bank_id AND d.origin IS NOT NULL
                        AND d.id IN (SELECT s.document_id FROM memory.memory_units s
                                      WHERE s.tenant_id = u.tenant_id AND s.bank_id = u.bank_id
                                        AND (s.id = u.id OR s.id = ANY (u.source_memory_ids)))) AS origins
               FROM memory.memory_units u
              WHERE u.tenant_id = $1 AND u.bank_id = $2 AND u.id = ANY ($3::uuid[])`,
            [deps.scope.tenantId, deps.scope.bankId, unitIds],
          )
        ).rows,
      )
    : [];
  const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
  const unit = (r: (typeof rows)[number]): BasedOnUnit => ({
    id: r.id,
    text: r.text,
    type: r.fact_type,
    occurredStart: iso(r.occurred_start),
    occurredEnd: iso(r.occurred_end),
    mentionedAt: iso(r.mentioned_at),
    documentId: r.document_id,
    origins: (r.origins ?? []).filter((o, i, all) => all.findIndex((x) => sameOrigin(x, o)) === i),
  });
  return {
    world: rows.filter((r) => r.fact_type === "world").map(unit),
    experience: rows.filter((r) => r.fact_type === "experience").map(unit),
    opinion: [],
    observation: rows.filter((r) => r.fact_type === "observation").map(unit),
    "mental-models": pick("page").flatMap((id) => {
      const p = state.pages.get(id);
      return p ? [`${p.name}: ${p.content}`] : [];
    }),
    directives: directives.map((d) => ({ id: d.id, name: d.name, content: d.content })),
  };
}
