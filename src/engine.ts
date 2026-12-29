import { Agent } from "@mastra/core/agent";
import { createChain, seal as sealChain, verify as verifyChain, type IntegrityOptions, type VerifyReport } from "./integrity";
import type { MastraModelConfig } from "@mastra/core/llm";
import { deleteBank, ensureBank, getBank, getTenantOverrides, setTenantOverrides, updateBank, type Bank, type BankPatch } from "./banks";
import { configSchema, DEFAULT_CONFIG, resolveConfig, type ConfigOverrides, type MemoryConfig } from "./config";
import { runConsolidation, type ConsolidationPayload } from "./consolidation";
import { reflect, type ReflectRequest, type ReflectResult } from "./reflect";
import { cronTick, refreshAfterConsolidation, REFRESH_KIND, submitRefresh, type RefreshPayload, type SubmitResult } from "./mental-models";
import { isStale, refreshMentalModel, RefreshFailed, type RefreshDeps, type RefreshResult } from "./mental-models/refresh";
import {
  clearMentalModel,
  createMentalModel,
  deleteMentalModel,
  getMentalModel,
  listMentalModels,
  mentalModelHistory,
  updateMentalModel,
  type MentalModel,
  type MentalModelInput,
  type MentalModelPatch,
} from "./mental-models/store";
import {
  createFolder,
  createPage,
  deleteNode,
  exportKnowledgeBase,
  pageMarkdown,
  pageModel,
  searchPages,
  tree,
  updateNode,
  type ExportFile,
  type KnowledgeNode,
  type NodePatch,
  type PageHit,
  type PageInput,
  type TreeFolder,
  type TreePage,
} from "./mental-models/pages";
import type { TagFilter } from "./recall/types";
import { auditLog, correctFact, listFacts, retractFact, type CuratedFact, type Curator, type ListOptions } from "./curation";
import { applyManifest, exportManifest, validateManifest, type ApplyResult, type Manifest } from "./mental-models/templates";
import { exportBank, importBank, type ImportOptions, type ImportResult, type MemoryArchive } from "./transfer";
import { createDirective, deleteDirective, listDirectives, updateDirective, type Directive, type DirectiveInput } from "./reflect/directives";
import { withDiscovery, withScope, type SqlPool } from "./db";
import { exportPerson, forgetPerson, type ForgetResult, type PersonMemoryExport } from "./people";
import { forgetDocuments, type ForgetDocumentsResult } from "./documents";
import { MemoryError, notFound } from "./errors";
import { PROFILE_NAME, PROFILE_SOURCE_QUERY, profileId } from "./profile";
import { uuidv7 } from "./ids";
import { OperationsQueue, type JobTransport, type Operation, type OperationHandler, type QueueLogger, type RunResult } from "./operations";
import { SYSTEM, assertScope, assertViewer, type MemoryScope } from "./scope";
import { tally, type TallyRequest, type TallyResult } from "./tally";
import { SKILL_CATALOG } from "./skills/catalog.generated";
import { memoryAgentInstructions, SkillRegistry, type SkillHostOptions, type SkillRule } from "./skills/registry";
import { parseDefensePolicy } from "./retain/defense";
import { retain, type RetainRequest, type RetainResult } from "./retain";
import { recall } from "./recall";
import type { RecallRequest, RecallResult, Reranker } from "./recall/types";
import { SYSTEM as SYSTEM_ACTOR, TENANT_VISIBLE, assertVisibility, canSee, type Actor, type Viewer, type Visibility } from "./scope";
import { forbidden, invalidInput } from "./errors";
import { NonRetryable } from "./operations";

/**
 * The one object a host constructs.
 *
 * Everything arrives through here — the database pool, the job transport,
 * configuration defaults, host skills — because the package reads no
 * environment of its own: a value that works here because some env var
 * happened to be set silently does nothing in the next host.
 */
export interface MemoryEngineOptions {
  pool: SqlPool;
  /**
   * The models, as Mastra model configs (a router id such as
   * "vercel/openai/gpt-5.4", or a model object). Each memory job is its own
   * small Mastra agent; its know-how comes from skills, not from this config.
   */
  models: {
    extractor: MastraModelConfig;
    /** Facts → observations. Default: the extractor's model. */
    consolidator?: MastraModelConfig;
    /** Merge-or-keep for near-identical observations. Default: the consolidator's model. */
    deduper?: MastraModelConfig;
    /** Answers questions from memory with tools; must support tool calling. Default: the extractor's model. */
    reflector?: MastraModelConfig;
    /** Edits knowledge pages with operations. Default: the reflector's model. */
    pageEditor?: MastraModelConfig;
  };
  /** Embed texts in order. Every vector must have the dimension the baseline was rendered with. */
  embed(texts: string[]): Promise<number[][]>;
  /**
   * Embed one search query. Give it when the embedding model wants a query marked apart from the
   * text it is searched against (EmbeddingGemma's `task: search result | query: …`, Qwen3-Embedding's
   * instruction); `embed` then handles stored text. Default: `embed([query])`.
   */
  embedQuery?(query: string): Promise<number[]>;
  /** Secret/PII screening applied before anything reaches a model. Default: off. */
  defense?: unknown;
  /** A hosted cross-encoder. Absent: results keep their fusion order. */
  reranker?: Reranker;
  /** Must equal the `textSearchConfig` the baseline was rendered with. Default "english". */
  textSearchConfig?: string;
  /**
   * The hash chain that makes a change made around the engine show (`integrity.verify`). With a
   * `key`, every entry is an HMAC under it, so nobody without the key can forge one. Pass the
   * same key every time, and keep it outside the database. Default: SHA-256, no key.
   */
  integrity?: IntegrityOptions;
  /** How background work reaches `operations.run(id)` (a job queue, or a background task). */
  jobs: JobTransport;
  /** Global config; tenants and banks override per key. */
  config?: Partial<MemoryConfig>;
  /** Host skills: extra per job, or replacements by name. */
  skills?: SkillHostOptions;
  logger?: EngineLogger;
  /** Queue retry policy for every kind but consolidation. */
  maxRetries?: number;
  retryBackoffMs?: number;
  /** Maintenance sweep thresholds; see `maintenance.tick`. */
  sweep?: { graceMs?: number; staleMs?: number; maxRows?: number };
}

export interface EngineLogger extends QueueLogger {
  info(obj: Record<string, unknown>, msg: string): void;
}

const noop: EngineLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Reflect calls that write (or reason toward) the answer itself, as opposed to the mechanical passes. */
const WRITES_ANSWER = new Set(["loop", "closing", "synthesis", "reduce"]);
/** The calls whose output IS the answer: a one-pass answer, and reflect's closing, synthesis and reduce. */
const ANSWERS = new Set(["answer", "closing", "synthesis", "reduce"]);

/**
 * Operation kinds and skill rules grow with each milestone (retain in M1/M2,
 * consolidation in M3, …). They are internal: a host never registers a kind.
 */
export const SKILL_RULES: readonly SkillRule[] = [
  { job: "extractor", skill: "memory-fact-extraction", mode: "required" },
  { job: "extractor", skill: "causal-links", mode: "conditional", when: (c) => c["causal"] === true },
  { job: "extractor", skill: "document-critical-points", mode: "conditional", when: (c) => c["source"] === "document" },
  { job: "corrector", skill: "correction-target", mode: "required" },
  { job: "consolidator", skill: "observation-consolidation", mode: "required" },
  { job: "consolidator", skill: "temporal-supersession", mode: "required" },
  { job: "consolidator", skill: "observation-capacity", mode: "conditional", when: (c) => c["nearCapacity"] === true },
  { job: "deduper", skill: "observation-dedup", mode: "required" },
  // Reflect: one job, several kinds of call. `phase` says which (see src/reflect).
  { job: "reflector", skill: "reflect-retrieval-order", mode: "conditional", when: (c) => c["phase"] === "loop" },
  { job: "reflector", skill: "reflect-evidence-and-citation", mode: "conditional", when: (c) => WRITES_ANSWER.has(String(c["phase"])) },
  { job: "reflector", skill: "directive-compliance", mode: "conditional", when: (c) => c["directives"] === true && WRITES_ANSWER.has(String(c["phase"])) },
  { job: "reflector", skill: "disposition", mode: "conditional", when: (c) => c["disposition"] === true && WRITES_ANSWER.has(String(c["phase"])) },
  { job: "reflector", skill: "answer-as-document", mode: "conditional", when: (c) => c["document"] === true && (WRITES_ANSWER.has(String(c["phase"])) || c["phase"] === "rewrite") },
  { job: "reflector", skill: "reflect-claims-extraction", mode: "conditional", when: (c) => c["phase"] === "map" },
  { job: "reflector", skill: "long-context-synthesis", mode: "conditional", when: (c) => c["phase"] === "reduce" },
  { job: "reflector", skill: "answer-length-rewrite", mode: "conditional", when: (c) => c["phase"] === "rewrite" },
  { job: "reflector", skill: "reflect-structured-extraction", mode: "conditional", when: (c) => c["phase"] === "structured" },
  // One answering policy: a one-pass answer and every reflect step that writes the answer read the
  // same rules (advice is always given, a figure they never gave is not known, dates count from the
  // asking day). The search loop does not: it decides what to look for, not what to say.
  { job: "reflector", skill: "memory-answering", mode: "conditional", when: (c) => ANSWERS.has(String(c["phase"])) },
  // The step that writes an answer has no skill tool to load it on demand, so it reads the time rules up front (about 650 tokens).
  { job: "reflector", skill: "temporal-questions", mode: "conditional", when: (c) => ANSWERS.has(String(c["phase"])) },
  // On demand: offered to the reflect loop through Mastra's skill tools; the agent loads one when a question needs it.
  { job: "reflector", skill: "temporal-questions", mode: "on-demand" },
  { job: "reflector", skill: "conflicting-memories", mode: "on-demand" },
  { job: "reflector", skill: "thin-evidence-answers", mode: "on-demand" },
  { job: "page-editor", skill: "mental-model-delta-edit", mode: "conditional", when: (c) => c["pass"] === "edit" },
  { job: "page-editor", skill: "mental-model-retraction", mode: "conditional", when: (c) => c["pass"] === "retraction" },
  { job: "profiler", skill: "profile-writing", mode: "required" },
];

/** A lost message is re-sent after this long untouched — longer than a transport's own redelivery (SQS visibility: 16 min). */
const DEFAULT_GRACE_MS = 30 * 60_000;
/** A run is presumed dead once its lease is older than this — above a Lambda's 15-minute ceiling. */
const DEFAULT_STALE_MS = 20 * 60_000;
const TENANT_LEVEL = "tenant-level";

export interface MemoryEngine {
  /**
   * Remember: turn items into facts, entities and links. `actor` decides what
   * the caller may file — a viewer can only retain at a visibility they could
   * read back. Synchronous: returns when the facts are stored.
   */
  retain(scope: MemoryScope, actor: Actor, request: RetainRequest): Promise<RetainResult>;
  /**
   * The same, in the background: checks the caller's right to file at each
   * item's visibility now, then queues the work and returns its operation id.
   * The queued copy of the content is erased once the job finishes.
   */
  retainLater(scope: MemoryScope, actor: Actor, request: RetainRequest): Promise<{ id: string; deduplicated: boolean }>;
  /**
   * Remember: search the tenant's memory as THIS viewer. Rows the viewer may
   * not see never reach the ranking — the database hides them before any arm
   * scores them.
   */
  recall(scope: MemoryScope, viewer: Viewer, request: RecallRequest): Promise<RecallResult>;
  /**
   * Answer a question from the tenant's memory as THIS viewer: an agent that
   * must search before it answers, cites only what it retrieved, and follows
   * the directives this viewer is subject to.
   */
  reflect(scope: MemoryScope, viewer: Viewer, request: ReflectRequest): Promise<ReflectResult>;
  /**
   * Count or add up things the person told you about, across every conversation, as THIS
   * viewer: the reflector model picks which recorded things the question means, and code
   * does the arithmetic. Hand `text` to the model that writes the answer.
   */
  tally(scope: MemoryScope, viewer: Viewer, request: TallyRequest): Promise<TallyResult>;
  /**
   * Mental models: documents that answer one standing question, kept up to
   * date from memory (spec/mental-models.md). Each has a visibility and is
   * refreshed as a reader of exactly that level.
   */
  mentalModels: {
    /** Creates the model and queues its first refresh (unless `refresh: false`). */
    create(scope: MemoryScope, actor: Actor, input: MentalModelInput, opts?: { refresh?: boolean }): Promise<MentalModel>;
    get(scope: MemoryScope, actor: Actor, id: string): Promise<(MentalModel & { isStale: boolean }) | null>;
    list(scope: MemoryScope, actor: Actor): Promise<MentalModel[]>;
    /** A changed source query queues a refresh. */
    update(scope: MemoryScope, actor: Actor, id: string, patch: MentalModelPatch): Promise<MentalModel>;
    clear(scope: MemoryScope, actor: Actor, id: string): Promise<MentalModel>;
    delete(scope: MemoryScope, actor: Actor, id: string): Promise<boolean>;
    history(scope: MemoryScope, actor: Actor, id: string): Promise<{ changedAt: Date; entry: Record<string, unknown> }[]>;
    /** An explicit refresh: never parked, and the only thing that lifts a pause. */
    refresh(scope: MemoryScope, actor: Actor, id: string, opts?: { mode?: "full" }): Promise<SubmitResult>;
    /** Run the refresh pipeline now and return what it WOULD write. Persists nothing. */
    dryRun(scope: MemoryScope, actor: Actor, id: string, opts?: { mode?: "full" }): Promise<RefreshResult | null>;
  };
  /**
   * The always-on profile (issue #9): a short picture of the person, kept up to date after each
   * consolidation, that recall (`include.profile`), reflect (`includeProfile`) and the Mastra
   * processor (`profile: true`) put in front of every answer. One per visibility level; it is a
   * mental model with a reserved id, written as a reader of exactly that level. Idempotent:
   * the existing profile is returned as it is. Queues the first refresh unless `refresh: false`.
   */
  ensureProfile(scope: MemoryScope, actor: Actor, opts?: { visibility?: Visibility; refresh?: boolean }): Promise<MentalModel>;
  /**
   * Rewrite the profile at this visibility now, in this call (scripts and tests; normally consolidation
   * keeps it fresh). `asOf` is the day the writer is told it is (default now), for replaying a history.
   */
  refreshProfile(scope: MemoryScope, actor: Actor, opts?: { visibility?: Visibility; asOf?: Date }): Promise<RefreshResult | null>;
  /**
   * Knowledge pages: mental models arranged in a folder tree, each a living
   * document edited from observations after every consolidation.
   */
  pages: {
    createFolder(scope: MemoryScope, actor: Actor, input: { name: string; parentId?: string | null; sortOrder?: number; visibility?: Visibility }): Promise<KnowledgeNode>;
    /** Creates the page and its model, then queues its first refresh. */
    createPage(scope: MemoryScope, actor: Actor, input: PageInput): Promise<{ node: KnowledgeNode; model: MentalModel }>;
    update(scope: MemoryScope, actor: Actor, nodeId: string, patch: NodePatch): Promise<KnowledgeNode>;
    /** Removes the node's whole subtree; refused whole if it holds anything the caller cannot see. */
    delete(scope: MemoryScope, actor: Actor, nodeId: string): Promise<{ deleted: number }>;
    tree(scope: MemoryScope, actor: Actor): Promise<(TreeFolder | TreePage)[]>;
    read(scope: MemoryScope, actor: Actor, nodeId: string): Promise<{ model: MentalModel; markdown: string } | null>;
    search(scope: MemoryScope, actor: Actor, query: string, opts?: { limit?: number; filter?: TagFilter }): Promise<PageHit[]>;
    export(scope: MemoryScope, actor: Actor): Promise<ExportFile[]>;
  };
  /**
   * Curation: a person sees what memory holds and corrects it without SQL,
   * only by saying so (issue #7). A fact is never edited: a correction is
   * stored as something said and supersedes it; a retraction retracts it; the
   * old fact stays as history. Every change is audited, and flows into
   * everything derived from the fact. `curator.by` names the person when they
   * act as the system (a platform admin reaching someone's private memory).
   */
  curation: {
    /** Current facts, newest first. */
    list(scope: MemoryScope, actor: Actor, opts?: ListOptions): Promise<{ items: CuratedFact[]; nextCursor: string | null }>;
    /** Say what is true instead: `statement` is retained like a conversation turn, at the fact's visibility, and its facts supersede it. */
    correct(scope: MemoryScope, curator: Curator, id: string, statement: string): Promise<{ superseded: string; factIds: string[]; retiredObservations: number }>;
    /** Withdraw a fact ("forget I said that"), in the curator's words. It stays as history; forgetting it outright is `people.forget` or `documents.forget`. */
    retract(scope: MemoryScope, curator: Curator, id: string, statement: string): Promise<{ retracted: string; retiredObservations: number }>;
    audit(scope: MemoryScope, reader: Actor, opts?: { limit?: number }): ReturnType<typeof auditLog>;
  };
  /**
   * Transfer: one bank as a portable archive (no vectors — import recomputes
   * them). Every row keeps its visibility. Import only fills an empty bank.
   */
  /** The hash chain over every fact (migration 12). */
  integrity: {
    /** Replay the bank's chain against its facts as they are now. Read-only. */
    verify(scope: MemoryScope): Promise<VerifyReport>;
    /** Chain a bank's facts from before 0.3.0, once, after migrating. Until then `verify` reports them unsealed. */
    seal(scope: MemoryScope): Promise<{ sealed: number }>;
  };
  transfer: {
    export(scope: MemoryScope): Promise<MemoryArchive>;
    import(scope: MemoryScope, archive: unknown, opts?: ImportOptions): Promise<ImportResult>;
    clone(from: MemoryScope, to: MemoryScope, opts?: { by?: string | null }): Promise<ImportResult>;
  };
  /** Bank templates: one manifest seeds or updates a bank's config, mental models and directives. */
  templates: {
    validate(manifest: unknown): { manifest: Manifest } | { errors: string[] };
    /** Idempotent; queues a refresh for every model created or changed. Platform configuration: applied as the system. */
    apply(scope: MemoryScope, manifest: unknown, opts?: { dryRun?: boolean }): Promise<ApplyResult & { operations: string[] }>;
    export(scope: MemoryScope): Promise<Manifest>;
  };
  /** Rules for every reflect answer, each at a visibility like any other row. */
  directives: {
    list(scope: MemoryScope, actor: Actor): Promise<Directive[]>;
    create(scope: MemoryScope, actor: Actor, input: DirectiveInput): Promise<Directive>;
    update(scope: MemoryScope, actor: Actor, id: string, patch: Partial<DirectiveInput>): Promise<Directive>;
    delete(scope: MemoryScope, actor: Actor, id: string): Promise<boolean>;
  };
  banks: {
    ensure(scope: MemoryScope, init?: { name?: string }): Promise<Bank>;
    get(scope: MemoryScope): Promise<Bank | null>;
    update(scope: MemoryScope, patch: BankPatch): Promise<Bank>;
    /** Deletes the bank and everything in it. */
    delete(scope: MemoryScope): Promise<boolean>;
  };
  tenants: {
    getConfig(tenantId: string): Promise<ConfigOverrides>;
    setConfig(tenantId: string, patch: Record<string, unknown>): Promise<ConfigOverrides>;
  };
  /** The effective config for one bank: global → tenant → bank. */
  config(scope: MemoryScope): Promise<MemoryConfig>;
  operations: {
    /** What the host calls when a delivered message arrives. */
    run(id: string, opts?: { deadlineAt?: number }): Promise<RunResult>;
    get(scope: MemoryScope, id: string): Promise<Operation | null>;
    cancel(scope: MemoryScope, id: string): Promise<void>;
    retry(scope: MemoryScope, id: string): Promise<void>;
  };
  /**
   * Facts → observations (spec/consolidation.md). It runs on its own after
   * every retain; these are the explicit controls.
   */
  consolidation: {
    /** Queue a run that drains the backlog even with auto-consolidation off. `observationScopes` narrows it. */
    run(scope: MemoryScope, opts?: { observationScopes?: string[][] }): Promise<{ id: string; deduplicated: boolean }>;
    /** Give facts that failed alone another chance, and queue a run. Deletes nothing. */
    retryFailed(scope: MemoryScope): Promise<{ reset: number; operation: { id: string; deduplicated: boolean } | null }>;
  };
  maintenance: {
    /**
     * Discover and enqueue; never does the work itself. Call it from the
     * host's scheduler. Safe to overlap with itself. Re-sends lost operations,
     * recovers dead runs, and queues consolidation for any bank with a
     * backlog and no run in flight.
     */
    tick(): Promise<{ resent: number; recovered: number; failed: number; consolidationQueued: number; refreshesQueued: number }>;
  };
  /**
   * A person's rights over their own memory: what is private to
   * them, in every tenant. Shared contributions belong to the tenant and stay.
   */
  people: {
    export(userId: string): Promise<PersonMemoryExport[]>;
    forget(userId: string): Promise<ForgetResult>;
  };
  /**
   * Erasing a SOURCE (src/documents.ts): whole documents, with every fact,
   * observation and name derived from them, and their queued retains.
   * Consolidation and page refreshes are queued afterwards so what other
   * evidence still supports is rebuilt.
   */
  documents: {
    forget(scope: MemoryScope, documentIds: readonly string[]): Promise<ForgetDocumentsResult>;
  };
  /** For the platform operator's console: counts per tenant, never content. */
  admin: {
    overview(maxRows?: number): Promise<TenantMemoryOverview[]>;
  };
  skills: SkillRegistry;
}

export interface TenantMemoryOverview {
  tenantId: string;
  bankId: string;
  facts: number;
  observations: number;
  privateFacts: number;
  unconsolidated: number;
  opsPending: number;
  opsFailed: number;
  lastWrite: Date | null;
}

export function createMemoryEngine(opts: MemoryEngineOptions): MemoryEngine {
  const chain = createChain(opts.integrity);
  const log = opts.logger ?? noop;
  const global = configSchema.parse({ ...DEFAULT_CONFIG, ...opts.config });
  // Background kinds. They close over this engine's own retain, so a queued
  // retain runs exactly the code a synchronous one does.
  const handlers: Record<string, OperationHandler> = {
    retain: async ({ op, scope }) => {
      const payload = parseRetainPayload(op.payload);
      const out = await retainNow(scope, payload.actor, payload.request);
      return { factIds: out.items.map((i) => i.factIds), usage: out.usage };
    },
    [REFRESH_KIND]: async ({ op, scope }) => {
      const p = op.payload as RefreshPayload;
      try {
        const out = await refreshMentalModel(await refreshDeps(scope), p.mentalModelId, { mode: p.mode, automatic: p.automatic });
        return out ? { outcome: out.outcome, mode: out.mode, fallbackReason: out.fallbackReason, reflectSkipped: out.reflectSkipped, warnings: out.warnings, usage: out.usage } : { skipped: "the model no longer exists" };
      } catch (err) {
        // Keep the original class so retry classification still works: a transient cause retries, the rest fail now.
        if (err instanceof RefreshFailed) {
          const transient = err.cause !== undefined && /rate limit|429|5\d\d|timeout|timed out|ECONNRESET|ETIMEDOUT|overloaded/i.test(String(err.cause instanceof Error ? err.cause.message : err.cause));
          if (transient) throw err.cause;
          throw new NonRetryable(err.message);
        }
        throw err;
      }
    },
    consolidation: async ({ op, scope, deadlineAt, isAlive, progress }) => {
      const meta = op.resultMetadata as { pendingRefreshTags?: unknown; pendingRefreshUntagged?: unknown };
      const out = await runConsolidation(
        {
          scope,
          pool: opts.pool,
          embed: opts.embed,
          consolidator,
          deduper,
          skills,
          recall: (s, viewer, request) => engine.recall(s, viewer, request),
          cfg: await configFor(scope),
          log,
        },
        {
          scope,
          deadlineAt,
          isAlive,
          progress,
          carried: {
            tags: Array.isArray(meta.pendingRefreshTags) ? meta.pendingRefreshTags.filter((t): t is string => typeof t === "string") : [],
            untagged: meta.pendingRefreshUntagged === true,
          },
        },
        parseConsolidationPayload(op.payload),
      );
      if (out["drained"] === true) {
        // Best effort: a refresh that cannot be queued is caught by staleness on the next read or cron.
        try {
          const tags = Array.isArray(out["pendingRefreshTags"]) ? (out["pendingRefreshTags"] as string[]) : [];
          out["refreshesQueued"] = await refreshAfterConsolidation(queue, opts.pool, scope, { tags, untagged: out["pendingRefreshUntagged"] === true });
        } catch (err) {
          log.warn({ err, tenantId: scope.tenantId }, "could not queue mental-model refreshes after consolidation");
        }
      }
      return out;
    },
  };
  const queue = new OperationsQueue({
    pool: opts.pool,
    jobs: opts.jobs,
    handlers,
    scrubPayloadKinds: ["retain"],
    maxRetries: opts.maxRetries,
    retryBackoffMs: opts.retryBackoffMs,
    logger: log,
  });
  const skills = new SkillRegistry(SKILL_CATALOG, SKILL_RULES, opts.skills, (msg) => log.info({}, msg));
  // A search query, embedded as one (see `embedQuery`); stored text always goes through `embed`.
  const embedQuery = opts.embedQuery ?? (async (q: string) => (await opts.embed([q]))[0]!);
  const defense = parseDefensePolicy(opts.defense ?? { enabled: false, rules: [] });
  // Every agent opts out of the default error processors @mastra/core gives
  // each Agent (added after 1.67). They retry a transient model error twice on
  // their own, which would stack under the engine's retry policy (§8) and the
  // operation queue's retries.
  const extractor = new Agent({
    id: "memory-extractor",
    name: "memory-extractor",
    instructions: memoryAgentInstructions(
      "You extract durable facts from text for a long-term memory. Follow the activated skills exactly. Reply with one JSON object and nothing else.",
    ),
    model: opts.models.extractor,
    errorProcessorDefaults: false,
  });
  const consolidatorModel = opts.models.consolidator ?? opts.models.extractor;
  const consolidator = new Agent({
    id: "memory-consolidator",
    name: "memory-consolidator",
    instructions: memoryAgentInstructions(
      "You maintain observations in a long-term memory from new facts. Follow the activated skills exactly. Reply with one JSON object and nothing else.",
    ),
    model: consolidatorModel,
    errorProcessorDefaults: false,
  });
  const deduper = new Agent({
    id: "memory-deduper",
    name: "memory-deduper",
    instructions: memoryAgentInstructions(
      "You decide whether two memory observations state the same fact. Follow the activated skills exactly. Reply with one JSON object and nothing else.",
    ),
    model: opts.models.deduper ?? consolidatorModel,
    errorProcessorDefaults: false,
  });
  const reflectorModel = opts.models.reflector ?? opts.models.extractor;
  const reflector = new Agent({
    id: "memory-reflector",
    name: "memory-reflector",
    instructions: memoryAgentInstructions(
      "You answer questions from a long-term memory you can reach only through your tools. Follow the activated skills exactly. Search before you answer, and never state what you did not retrieve.",
    ),
    model: reflectorModel,
    errorProcessorDefaults: false,
  });
  const writer = new Agent({
    id: "memory-reflect-writer",
    name: "memory-reflect-writer",
    instructions: memoryAgentInstructions("You write from evidence a long-term memory retrieved. Follow the activated skills exactly and reply with exactly what they ask for."),
    model: reflectorModel,
    errorProcessorDefaults: false,
  });
  const tallyPicker = new Agent({
    id: "memory-tally-picker",
    name: "memory-tally-picker",
    instructions: memoryAgentInstructions("You decide which recorded things a question counts. Reply with exactly what you are asked for."),
    model: reflectorModel,
    errorProcessorDefaults: false,
  });
  const pageEditor = new Agent({
    id: "memory-page-editor",
    name: "memory-page-editor",
    instructions: memoryAgentInstructions("You edit knowledge pages with operations. Follow the activated skills exactly. Reply with one JSON object and nothing else."),
    model: opts.models.pageEditor ?? reflectorModel,
    errorProcessorDefaults: false,
  });
  const system = <T,>(scope: MemoryScope, fn: Parameters<typeof withScope<T>>[3]) => withScope(opts.pool, scope, SYSTEM, fn);

  async function refreshDeps(scope: MemoryScope): Promise<RefreshDeps> {
    const cfg = await configFor(scope);
    return {
      pool: opts.pool,
      scope,
      reflect: (viewer, request) => engine.reflect(scope, viewer, request),
      pageEditor,
      writer,
      skills,
      embed: opts.embed,
      minRefreshIntervalSeconds: cfg.mentalModelMinRefreshIntervalSeconds,
      observationsEnabled: cfg.enableObservations,
    };
  }

  async function configFor(scope: MemoryScope): Promise<MemoryConfig> {
    const { tenant, bank } = await system(scope, async (tx) => ({
      tenant: await getTenantOverrides(tx, scope.tenantId),
      bank: await getBank(tx, scope),
    }));
    return resolveConfig(global, tenant, bank?.config ?? {});
  }

  /** Queue an automatic consolidation; a pending one absorbs it. */
  async function queueConsolidation(scope: MemoryScope, cfg: MemoryConfig): Promise<{ id: string; deduplicated: boolean } | null> {
    if (!cfg.enableObservations || !cfg.enableAutoConsolidation) return null;
    return queue.submit(scope, { kind: "consolidation", payload: {}, dedupe: { statuses: ["pending"] } });
  }

  /**
   * After a curation write: consolidation rebuilds what the change touched,
   * and any auto-refreshing page whose citations just broke is refreshed
   * (spec/mental-models.md §4.6). Best effort — never fails the write.
   */
  async function afterCuration(scope: MemoryScope, tags: readonly string[]): Promise<void> {
    try {
      await queueConsolidation(scope, await configFor(scope));
      await refreshAfterConsolidation(queue, opts.pool, scope, { tags, untagged: true });
    } catch (err) {
      log.warn({ err, tenantId: scope.tenantId }, "follow-up work after a curation write could not be queued");
    }
  }

  async function retainNow(scope: MemoryScope, actor: Actor, request: RetainRequest): Promise<RetainResult> {
    const bank = await system(scope, (tx) => ensureBank(tx, scope));
    const tenant = await system(scope, (tx) => getTenantOverrides(tx, scope.tenantId));
    const cfg = resolveConfig(global, tenant, bank.config);
    const out = await retain(
      { pool: opts.pool, extractor, embed: opts.embed, skills, chunkSize: cfg.retainChunkSize, mission: bank.mission, defense, textSearchConfig: opts.textSearchConfig ?? "english", chain },
      scope,
      actor,
      request,
    );
    if (out.items.some((i) => i.factIds.length > 0)) {
      // The facts are committed whatever happens here; a lost enqueue is found by the maintenance reconcile.
      await queueConsolidation(scope, cfg).catch((err: unknown) => log.warn({ err, tenantId: scope.tenantId }, "could not queue consolidation after retain"));
    }
    return out;
  }

  const engine: MemoryEngine = {
    retain: retainNow,
    async recall(scope, viewer, request) {
      assertScope(scope);
      const { tenant, bank } = await system(scope, async (tx) => ({
        tenant: await getTenantOverrides(tx, scope.tenantId),
        bank: await getBank(tx, scope),
      }));
      const cfg = resolveConfig(global, tenant, bank?.config ?? {});
      return recall(
        {
          pool: opts.pool,
          embedQuery,
          reranker: opts.reranker,
          settings: {
            enableTextSearch: cfg.enableTextSearch,
            enableGraphRetrieval: cfg.enableGraphRetrieval,
            enableTemporalRetrieval: cfg.enableTemporalRetrieval,
            enableReranking: cfg.enableReranking,
            recallPreferObservations: cfg.recallPreferObservations,
            recallSpeakerMinShare: cfg.recallSpeakerMinShare,
            recallBudgetFunction: cfg.recallBudgetFunction,
            textSearchConfig: opts.textSearchConfig ?? "english",
          },
        },
        scope,
        viewer,
        request,
      );
    },
    tally: (scope, viewer, request) => tally({ pool: opts.pool, picker: tallyPicker }, scope, assertViewer(viewer), request),
    async reflect(scope, viewer, request) {
      assertScope(scope);
      const bank = await system(scope, (tx) => getBank(tx, scope));
      if (!bank) throw notFound(`bank ${scope.bankId} not found`);
      return reflect(
        {
          pool: opts.pool,
          scope,
          viewer,
          reflector,
          writer,
          skills,
          recall: (req) => engine.recall(scope, viewer, req),
          // Reflect embeds only search queries (its page search), so they go through the query embedder.
          embed: (texts) => Promise.all(texts.map(embedQuery)),
          count: async (question, asOf, knownAt) =>
            (await tally({ pool: opts.pool, picker: tallyPicker }, scope, assertViewer(viewer), { question, asOf, ...(knownAt ? { knownAt } : {}) })).text,
          cfg: await configFor(scope),
          bank: { mission: bank.mission, disposition: bank.disposition },
        },
        request,
      );
    },
    mentalModels: {
      async create(scope, actor, input, createOpts) {
        const m = await createMentalModel(opts.pool, assertScope(scope), actor, opts.embed, input);
        if (createOpts?.refresh !== false) await submitRefresh(queue, opts.pool, scope, m.id);
        return m;
      },
      async get(scope, actor, id) {
        const m = await getMentalModel(opts.pool, assertScope(scope), actor, id);
        return m ? { ...m, isStale: await isStale(opts.pool, scope, m) } : null;
      },
      list: (scope, actor) => listMentalModels(opts.pool, assertScope(scope), actor),
      async update(scope, actor, id, patch) {
        const { model, sourceQueryChanged } = await updateMentalModel(opts.pool, assertScope(scope), actor, opts.embed, id, patch);
        if (sourceQueryChanged) await submitRefresh(queue, opts.pool, scope, id);
        return model;
      },
      clear: (scope, actor, id) => clearMentalModel(opts.pool, assertScope(scope), actor, id),
      delete: (scope, actor, id) => deleteMentalModel(opts.pool, assertScope(scope), actor, id),
      history: (scope, actor, id) => mentalModelHistory(opts.pool, assertScope(scope), actor, id),
      async refresh(scope, actor, id, refreshOpts) {
        // The caller must be able to see the model; an invisible one is not found.
        if (!(await getMentalModel(opts.pool, assertScope(scope), actor, id))) throw notFound("mental model not found");
        return submitRefresh(queue, opts.pool, scope, id, { mode: refreshOpts?.mode });
      },
      async dryRun(scope, actor, id, refreshOpts) {
        if (!(await getMentalModel(opts.pool, assertScope(scope), actor, id))) throw notFound("mental model not found");
        return refreshMentalModel(await refreshDeps(scope), id, { mode: refreshOpts?.mode, dryRun: true });
      },
    },
    async ensureProfile(scope, actor, profileOpts) {
      const visibility = assertVisibility(profileOpts?.visibility ?? TENANT_VISIBLE);
      const id = profileId(visibility);
      const existing = await getMentalModel(opts.pool, assertScope(scope), actor, id);
      if (existing) return existing;
      let m: MentalModel;
      try {
        m = await createMentalModel(opts.pool, scope, actor, opts.embed, {
          id,
          name: PROFILE_NAME,
          sourceQuery: PROFILE_SOURCE_QUERY,
          visibility,
          maxTokens: 1024,
          trigger: { refresh_after_consolidation: true },
        });
      } catch (err) {
        // Two callers raced to create it: the other one won, which is the same outcome.
        const raced = err instanceof MemoryError && err.code === "CONFLICT" ? await getMentalModel(opts.pool, scope, actor, id) : null;
        if (raced) return raced;
        throw err;
      }
      if (profileOpts?.refresh !== false) await submitRefresh(queue, opts.pool, scope, id);
      return m;
    },
    async refreshProfile(scope, actor, profileOpts) {
      const id = profileId(assertVisibility(profileOpts?.visibility ?? TENANT_VISIBLE));
      if (!(await getMentalModel(opts.pool, assertScope(scope), actor, id))) throw notFound("profile not found");
      const deps = await refreshDeps(scope);
      const asOf = profileOpts?.asOf;
      return refreshMentalModel(asOf ? { ...deps, now: () => asOf } : deps, id);
    },
    pages: {
      createFolder: (scope, actor, input) => createFolder(opts.pool, assertScope(scope), actor, input),
      async createPage(scope, actor, input) {
        const out = await createPage(opts.pool, assertScope(scope), actor, opts.embed, input);
        await submitRefresh(queue, opts.pool, scope, out.model.id);
        return out;
      },
      async update(scope, actor, nodeId, patch) {
        const { node, sourceQueryChanged } = await updateNode(opts.pool, assertScope(scope), actor, opts.embed, nodeId, patch);
        if (sourceQueryChanged && node.mentalModelId) await submitRefresh(queue, opts.pool, scope, node.mentalModelId);
        return node;
      },
      delete: (scope, actor, nodeId) => deleteNode(opts.pool, assertScope(scope), actor, nodeId),
      tree: (scope, actor) => tree(opts.pool, assertScope(scope), actor),
      async read(scope, actor, nodeId) {
        const model = await pageModel(opts.pool, assertScope(scope), actor, nodeId);
        return model ? { model, markdown: pageMarkdown({ ...model, id: nodeId }, { forReading: true }) } : null;
      },
      async search(scope, actor, query, searchOpts) {
        const cfg = await configFor(assertScope(scope));
        return searchPages(opts.pool, scope, actor, opts.embed, query, { ...searchOpts, textSearch: cfg.enableTextSearch, textSearchConfig: opts.textSearchConfig ?? "english" });
      },
      export: (scope, actor) => exportKnowledgeBase(opts.pool, assertScope(scope), actor),
    },
    curation: {
      list: (scope, actor, listOpts) => listFacts(opts.pool, assertScope(scope), actor, listOpts),
      async correct(scope, curator, id, statement) {
        const out = await correctFact(opts.pool, chain, assertScope(scope), curator, id, statement, async (visibility, words) => {
          // Stored as a conversation turn is: extracted, dated now, at the old fact's visibility.
          const documentId = `correction:${uuidv7()}`;
          const said = await retainNow(scope, curator.actor, { items: [{ content: words, visibility, eventDate: new Date(), context: "a correction", documentId }], corrections: "off" });
          return { factIds: said.items[0]?.factIds ?? [], documentId };
        });
        await afterCuration(scope, []);
        return out;
      },
      async retract(scope, curator, id, statement) {
        const out = await retractFact(opts.pool, chain, assertScope(scope), curator, id, statement);
        await afterCuration(scope, []);
        return out;
      },
      audit: (scope, reader, auditOpts) => auditLog(opts.pool, assertScope(scope), reader, auditOpts),
    },
    integrity: {
      verify: (scope) => verifyChain(opts.pool, assertScope(scope), chain),
      seal: (scope) => sealChain(opts.pool, assertScope(scope), chain),
    },
    transfer: {
      export: (scope) => exportBank(opts.pool, scope),
      import: (scope, archive, importOpts) => importBank(opts.pool, scope, opts.embed, archive, chain, importOpts),
      async clone(from, to, cloneOpts) {
        return importBank(opts.pool, to, opts.embed, await exportBank(opts.pool, from), chain, cloneOpts);
      },
    },
    templates: {
      validate: (manifest) => validateManifest(manifest),
      async apply(scope, manifest, applyOpts) {
        const out = await applyManifest(opts.pool, assertScope(scope), opts.embed, manifest, applyOpts);
        const operations: string[] = [];
        if (!out.dryRun) {
          for (const id of out.refresh) {
            const r = await submitRefresh(queue, opts.pool, scope, id);
            if ("id" in r) operations.push(r.id);
          }
        }
        return { ...out, operations };
      },
      export: (scope) => exportManifest(opts.pool, assertScope(scope)),
    },
    directives: {
      list: (scope, actor) => listDirectives(opts.pool, assertScope(scope), actor),
      create: (scope, actor, input) => createDirective(opts.pool, assertScope(scope), actor, input),
      update: (scope, actor, id, patch) => updateDirective(opts.pool, assertScope(scope), actor, id, patch),
      delete: (scope, actor, id) => deleteDirective(opts.pool, assertScope(scope), actor, id),
    },
    async retainLater(scope, actor, request) {
      assertScope(scope);
      // Checked NOW, against the person asking — not later in the job, which
      // runs with no one behind it.
      request.items.forEach((item, i) => {
        if (!canSee(actor, assertVisibility(item.visibility ?? TENANT_VISIBLE))) {
          throw forbidden(`item ${i}: cannot retain at a visibility the caller cannot see`);
        }
      });
      if (request.items.length === 0) throw invalidInput("retain needs at least one item");
      await system(scope, (tx) => ensureBank(tx, scope));
      const docs = new Set(request.items.map((i) => i.documentId ?? null));
      const key = docs.size === 1 ? [...docs][0] : null;
      return queue.submit(scope, {
        kind: "retain",
        payload: serializeRetainPayload(actor, request),
        // Two retains of one document must land in submission order.
        serializationKey: key ?? null,
      });
    },
    banks: {
      ensure: (scope, init) => system(scope, (tx) => ensureBank(tx, scope, init)),
      get: (scope) => system(scope, (tx) => getBank(tx, scope)),
      update: (scope, patch) => system(scope, (tx) => updateBank(tx, scope, patch)),
      // Deleting a bank forgets everything in it, history included.
      delete: (scope) => withScope(opts.pool, scope, SYSTEM, (tx) => deleteBank(tx, scope), { forget: "bank" }),
    },
    tenants: {
      // Tenant config is not bank-scoped; the bank id only satisfies the scope shape.
      getConfig: (tenantId) => system({ tenantId, bankId: TENANT_LEVEL }, (tx) => getTenantOverrides(tx, tenantId)),
      setConfig: (tenantId, patch) => system({ tenantId, bankId: TENANT_LEVEL }, (tx) => setTenantOverrides(tx, tenantId, patch)),
    },
    async config(scope) {
      assertScope(scope);
      const { tenant, bank } = await system(scope, async (tx) => ({
        tenant: await getTenantOverrides(tx, scope.tenantId),
        bank: await getBank(tx, scope),
      }));
      if (!bank) throw notFound(`bank ${scope.bankId} not found`);
      return resolveConfig(global, tenant, bank.config);
    },
    operations: {
      run: (id, runOpts) => queue.run(id, runOpts),
      get: (scope, id) => queue.get(scope, id),
      cancel: (scope, id) => queue.cancel(scope, id),
      retry: (scope, id) => queue.retry(scope, id),
    },
    consolidation: {
      async run(scope, runOpts) {
        assertScope(scope);
        const scopes = runOpts?.observationScopes ?? null;
        if (scopes && (!Array.isArray(scopes) || scopes.some((s) => !Array.isArray(s) || s.some((t) => typeof t !== "string")))) {
          throw invalidInput("observationScopes must be a list of tag lists");
        }
        await system(scope, (tx) => ensureBank(tx, scope));
        const payload: ConsolidationPayload = { callerRequested: true, ...(scopes ? { observationScopes: scopes } : {}) };
        // A whole-bank request may be absorbed by a pending whole-bank run; a scoped one never is.
        const out = await queue.submit(scope, { kind: "consolidation", payload, ...(scopes ? {} : { dedupe: { statuses: ["pending"] as const } }) });
        if (out.deduplicated) {
          // The pending run now carries the caller's intent: it must drain even with auto-consolidation off.
          await system(scope, (tx) =>
            tx.query(
              `UPDATE memory.memory_operations SET payload = payload || '{"callerRequested": true}'::jsonb, updated_at = now()
                WHERE tenant_id = $1 AND id = $2 AND status = 'pending' AND payload IS NOT NULL AND NOT (payload ? 'observationScopes')`,
              [scope.tenantId, out.id],
            ),
          );
        }
        return out;
      },
      async retryFailed(scope) {
        assertScope(scope);
        const { rows } = await system(scope, (tx) =>
          tx.query<{ id: string }>(
            `UPDATE memory.memory_units SET consolidation_failed_at = NULL, consolidated_at = NULL, updated_at = now()
              WHERE tenant_id = $1 AND bank_id = $2 AND consolidation_failed_at IS NOT NULL RETURNING id`,
            [scope.tenantId, scope.bankId],
          ),
        );
        if (rows.length === 0) return { reset: 0, operation: null };
        return { reset: rows.length, operation: await engine.consolidation.run(scope) };
      },
    },
    maintenance: {
      async tick() {
        const swept = await queue.sweep({
          graceMs: opts.sweep?.graceMs ?? DEFAULT_GRACE_MS,
          staleMs: opts.sweep?.staleMs ?? DEFAULT_STALE_MS,
          maxRows: opts.sweep?.maxRows,
        });
        // §2 reconcile: a bank with a backlog and no run in flight gets one (subject to its own flags).
        const backlog = await withDiscovery(opts.pool, async (tx) =>
          (await tx.query<{ tenant_id: string; bank_id: string }>(`SELECT * FROM memory.consolidation_backlog($1)`, [opts.sweep?.maxRows ?? 200])).rows,
        );
        let consolidationQueued = 0;
        for (const row of backlog) {
          const scope = { tenantId: row.tenant_id, bankId: row.bank_id };
          try {
            const out = await queueConsolidation(scope, await configFor(scope));
            if (out && !out.deduplicated) consolidationQueued++;
          } catch (err) {
            log.warn({ err, tenantId: scope.tenantId }, "could not queue consolidation for a backlog");
          }
        }
        const { queued: refreshesQueued } = await cronTick(queue, opts.pool, { maxRows: opts.sweep?.maxRows, warn: (o, m) => log.warn(o, m) });
        return { ...swept, consolidationQueued, refreshesQueued };
      },
    },
    people: {
      export: (userId) => exportPerson(opts.pool, userId),
      forget: (userId) => forgetPerson(opts.pool, chain, userId),
    },
    documents: {
      async forget(scope, documentIds) {
        const out = await forgetDocuments(opts.pool, chain, scope, documentIds);
        if (out.facts > 0) await afterCuration(scope, []);
        return out;
      },
    },
    admin: {
      overview: (maxRows = 200) =>
        withDiscovery(opts.pool, async (tx) => {
          const { rows } = await tx.query<{
            tenant_id: string;
            bank_id: string;
            facts: string | number;
            observations: string | number;
            private_facts: string | number;
            unconsolidated: string | number;
            ops_pending: string | number;
            ops_failed: string | number;
            last_write: Date | string | null;
          }>(`SELECT * FROM memory.admin_overview($1)`, [Math.min(Math.max(1, maxRows), 1000)]);
          return rows.map((r) => ({
            tenantId: r.tenant_id,
            bankId: r.bank_id,
            facts: Number(r.facts),
            observations: Number(r.observations),
            privateFacts: Number(r.private_facts),
            unconsolidated: Number(r.unconsolidated),
            opsPending: Number(r.ops_pending),
            opsFailed: Number(r.ops_failed),
            lastWrite: r.last_write ? new Date(r.last_write) : null,
          }));
        }),
    },
    skills,
  };
  return engine;
}

function parseConsolidationPayload(raw: unknown): ConsolidationPayload {
  const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const scopes = p["observationScopes"];
  return {
    callerRequested: p["callerRequested"] === true,
    observationScopes: Array.isArray(scopes) ? (scopes as unknown[]).filter((s): s is string[] => Array.isArray(s) && s.every((t) => typeof t === "string")) : null,
  };
}

// ── Queued retain payload ──────────────────────────────────────────────────
// A request crosses the queue as JSON: dates become ISO strings, and the
// actor becomes either the system marker or the viewer it was checked against.

interface RetainPayload {
  actor: { system: true } | { viewer: Viewer };
  request: RetainRequest;
}

function serializeRetainPayload(actor: Actor, request: RetainRequest): unknown {
  return {
    actor: actor === SYSTEM_ACTOR ? { system: true } : { viewer: { userId: actor.userId, audiences: [...actor.audiences] } },
    request: { ...request, items: request.items.map((i) => ({ ...i, eventDate: i.eventDate ? i.eventDate.toISOString() : null })) },
  };
}

function parseRetainPayload(raw: unknown): { actor: Actor; request: RetainRequest } {
  const p = raw as Partial<RetainPayload> & { scrubbed?: boolean };
  if (!p || p.scrubbed || !p.request || !p.actor) throw new NonRetryable("this retain's content was already erased; resubmit the source");
  const actor: Actor = "system" in p.actor ? SYSTEM_ACTOR : p.actor.viewer;
  const items = p.request.items.map((i) => {
    const date = (i as { eventDate?: unknown }).eventDate;
    return { ...i, eventDate: typeof date === "string" ? new Date(date) : null };
  });
  return { actor, request: { ...p.request, items } };
}
