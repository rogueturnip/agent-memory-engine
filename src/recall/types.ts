import type { MemoryOrigin } from "../origin";
/**
 * Recall request/response shapes (spec/recall.md §1, §13) and the settings
 * that steer it (§3, §16). Wire names are snake_case in the spec; these are
 * the camelCase TypeScript equivalents.
 */

import type { Visibility } from "../scope";

export const FACT_TYPES = ["world", "experience", "observation"] as const;
export type FactType = (typeof FACT_TYPES)[number];

/** Who a memory came from: see `RecallFact.speaker`. */
export type Speaker = "person" | "assistant" | "both";

export type Budget = "low" | "mid" | "high";
export type TagMatch = "any" | "all" | "any_strict" | "all_strict" | "exact";

/** §14.2. Fuzzy leaves (§14.3) are not supported yet and are rejected. */
export type TagGroup =
  | { tags: readonly string[]; match?: TagMatch; resolve?: "exact" | "fuzzy" }
  | { and: readonly TagGroup[] }
  | { or: readonly TagGroup[] }
  | { not: TagGroup };

/** The tag part of a request: either a simple filter or groups, never both (§2). */
export interface TagFilter {
  tags?: readonly string[] | null;
  tagsMatch?: TagMatch;
  tagGroups?: readonly TagGroup[] | null;
}

export type RerankingMode = "cross_encoder" | "rrf" | "interleave";

export interface RecallRequest extends TagFilter {
  query: string;
  /** null or empty = all three. The legacy `opinion` is silently dropped. */
  types?: readonly string[] | null;
  budget?: Budget;
  /** Token budget for returned fact text. Default 4096. */
  maxTokens?: number;
  /** Anchor for relative dates and recency. Naive values are UTC. */
  queryTimestamp?: string;
  include?: {
    /** On by default; `null` disables. */
    entities?: { maxTokens?: number } | null;
    /** Off by default. */
    chunks?: { maxTokens?: number } | null;
    /** Off by default. `maxTokensPerObservation: -1` = one shared budget. */
    sourceFacts?: { maxTokens?: number; maxTokensPerObservation?: number } | null;
    /**
     * Off by default: only what is current. On, facts that something said later superseded or
     * retracted come back too, each marked with its `status`: what the person used to say.
     */
    history?: boolean;
    /**
     * Off by default. On, `profile` carries the always-on profile this viewer may read (issue #9):
     * short lines about the person, each dated from the memories under it. Not with `knownAt`.
     */
    profile?: boolean;
  };
  minScores?: { semantic?: number; keyword?: number; reranker?: number; final?: number };
  /**
   * What the engine knew at this moment: only facts said by then (a conversation retained
   * later counts from when it took place), each as it stood then: a fact superseded or
   * retracted later comes back, unmarked; one superseded before it does not.
   * An observation comes back only when every fact it was built from stood then: consolidation
   * rewrites observations in place, so one that took in a later fact has no earlier text to show.
   * Relative dates in the query are read from this moment unless `queryTimestamp` is given.
   * Not with `include.history`. Separate from `queryTimestamp` on purpose: asking from a
   * moment is not the same as forgetting what came after it.
   */
  knownAt?: string | Date;
  /** Replaces date extraction from the query (§4). */
  temporalWindow?: { start: string | Date; end: string | Date };
  /** null = bank default (§11). */
  preferObservations?: boolean | null;
  trace?: boolean;
  // ── internal callers ──
  reranking?: RerankingMode;
  /** Skip embedding the query. */
  queryEmbedding?: readonly number[];
  /** Exclusive bounds on `updated_at` (NOT created_at), applied to every arm. */
  createdAfter?: string | Date;
  createdBefore?: string | Date;
  /**
   * Only rows at EXACTLY this visibility, on every arm. Narrows what the
   * viewer can see; never widens it (RLS still applies). Consolidation uses it
   * so one level's facts only ever meet that level's observations.
   */
  visibility?: Visibility;
}

export interface RecallScores {
  final: number;
  /** Normalised cross-encoder score; null for passthrough / rank-scoring providers. */
  reranker: number | null;
  semantic: number | null;
  keyword: number | null;
}

export interface RecallFact {
  id: string;
  text: string;
  type: FactType;
  /** Entity canonical names (an observation inherits its sources'). */
  entities: string[];
  context: string | null;
  occurredStart: string | null;
  occurredEnd: string | null;
  mentionedAt: string | null;
  documentId: string | null;
  chunkId: string | null;
  tags: string[];
  metadata: Record<string, unknown>;
  /**
   * Where it came from, as the host said when it retained it: a conversation
   * (its thread), a document or external data. One for a fact (none if the
   * host gave none); for an observation, the distinct origins of the facts
   * behind it that this viewer can read.
   */
  origins: MemoryOrigin[];
  /**
   * Who said it. `person`: what the person told the assistant (or a document they gave it).
   * `assistant`: what the assistant itself said, suggested or did: its estimates are not facts
   * about the person's life. An observation takes its sources': `both` when it merges the two,
   * null when none of its sources is readable to this viewer.
   */
  speaker: Speaker | null;
  /**
   * Concluded rather than said: a fact extraction drew from what was said ("is often tired", from
   * "I work night shifts"), and every observation, which is a conclusion drawn from facts. The
   * answering rules say an inference as one ("it sounds like…"), never as "you told me".
   */
  inferred: boolean;
  /**
   * Observations only: how many memories back it. A habit seen in eight
   * conversations is not the same as one mentioned once. Absent on plain facts.
   */
  proofCount?: number;
  /** Present when source facts were included. */
  sourceFactIds?: string[];
  /** Only with `include.history`, on a fact that is no longer current: `superseded` or `retracted`. */
  status?: "superseded" | "retracted";
  /**
   * What this fact replaced, oldest first: a correction someone said ("actually it's Denver, not
   * Boulder", `corrects`: never true), or an earlier value ("I moved to Denver", `updates`: true
   * `until` the next one took effect, ISO). Lets "where did I live before?" and "what was my
   * previous best?" be answered without reading history.
   */
  earlier?: { text: string; statement: string | null; kind: "corrects" | "updates"; until: string | null }[];
  scores: RecallScores;
}

export interface RecallEntity {
  id: string;
  canonicalName: string;
  /** Always empty (§12.5). */
  observations: never[];
}

export interface RecallChunk {
  id: string;
  documentId: string;
  chunkIndex: number;
  text: string;
  truncated: boolean;
}

export interface RecallResult {
  results: RecallFact[];
  entities?: Record<string, RecallEntity>;
  chunks?: Record<string, RecallChunk>;
  sourceFacts?: Record<string, RecallFact>;
  /** Some advertised source id is absent from `sourceFacts`. */
  sourceFactsTruncated?: boolean;
  /**
   * The time range the query names, worked out in code ("in the last four months" asked on
   * Feb 26, 2023 → Oct 26, 2022 to Feb 26, 2023), or the caller's own. Absent when it names none.
   * Hand it to the answering model so it does not do the date arithmetic itself.
   */
  timeWindow?: { start: string; end: string };
  /** With `include.profile`: the viewer's profile, or null when there is none to show. */
  profile?: { text: string; updatedAt: Date | null } | null;
  trace?: Record<string, unknown>;
}

/** A cross-encoder. `passthrough` keeps fusion order and never scores. */
export interface Reranker {
  kind: "scoring" | "passthrough";
  /**
   * One raw score per document, same order. A SHORTER array means the
   * reranker stopped partway (timeout): unscored candidates follow the scored
   * ones in fusion order with a score of 0 (§9.3).
   */
  rerank(query: string, documents: string[]): Promise<number[]>;
}

export type Arm = "semantic" | "bm25" | "graph" | "temporal";
type BoostLevel = "low" | "medium" | "high";

/**
 * Strategy boosts (§9.2). Typed hook only — not implemented yet; a non-null
 * value is rejected so a configured boost never silently does nothing.
 */
export type StrategyBoosts = Partial<Record<Arm, BoostLevel>> | null;

export type RecencyMode = "linear" | "exponential" | "none";

/** §3 + §16 + the deployment-level constants this implementation exposes. */
export interface RecallSettings {
  enableTextSearch: boolean;
  enableGraphRetrieval: boolean;
  enableTemporalRetrieval: boolean;
  /** false downgrades `cross_encoder` to `rrf`; never changes `interleave`. */
  enableReranking: boolean;
  /** Default for §11 when the request leaves it null. */
  recallPreferObservations: boolean;
  /** §11.1: each speaker's least share of every prefix of the ranking, 0 to 0.5; 0 turns it off. */
  recallSpeakerMinShare: number;
  recallBudgetFunction: "fixed" | "adaptive";
  budgetFixed: Record<Budget, number>;
  budgetAdaptiveRatio: Record<Budget, number>;
  budgetMin: number;
  budgetMax: number;
  /** Per-level override of B; applies only when > 0. */
  budgetOverrides: Record<Budget, number>;
  /** Cross-encoder candidate cap (pre-rerank trim). */
  rerankerMaxCandidates: number;
  /** Per-arm list cap before fusion; 0 = off. */
  recallMaxCandidatesPerSource: number;
  bm25MaxQueryTerms: number;
  bm25SelectiveTerms: boolean;
  recency: RecencyMode;
  /** Must equal the baseline's `textSearchConfig`. */
  textSearchConfig: string;
  graphTimeoutMs: number;
  queryMaxTokens: number;
  strategyBoosts: StrategyBoosts;
}

export const DEFAULT_RECALL_SETTINGS: RecallSettings = {
  enableTextSearch: true,
  enableGraphRetrieval: true,
  enableTemporalRetrieval: true,
  enableReranking: true,
  recallPreferObservations: true,
  recallSpeakerMinShare: 0.25,
  recallBudgetFunction: "fixed",
  budgetFixed: { low: 100, mid: 300, high: 1000 },
  budgetAdaptiveRatio: { low: 0.025, mid: 0.075, high: 0.25 },
  budgetMin: 20,
  budgetMax: 2000,
  budgetOverrides: { low: 0, mid: 0, high: 0 },
  rerankerMaxCandidates: 300,
  recallMaxCandidatesPerSource: 0,
  bm25MaxQueryTerms: 16,
  bm25SelectiveTerms: true,
  recency: "linear",
  textSearchConfig: "english",
  graphTimeoutMs: 10_000,
  queryMaxTokens: 500,
  strategyBoosts: null,
};

/** Spec constants that are not settings. */
export const RECALL_CONSTANTS = {
  semanticMinSimilarity: 0.3,
  graphSeedMinSimilarity: 0.3,
  graphMaxSeeds: 20,
  linkExpansionPerEntityLimit: 200,
  temporalSemanticMinSimilarity: 0.1,
  temporalPoolSize: 60,
  temporalEntryPoints: 10,
  temporalBuckets: 8,
  spreadingIterations: 5,
  spreadingFrontier: 20,
  spreadingNeighbours: 10,
  spreadingMinWeight: 0.1,
  spreadingDecay: 0.7,
  spreadingJoinThreshold: 0.2,
  rrfK: 60,
  defaultMaxTokens: 4096,
  defaultEntitiesMaxTokens: 500,
  defaultChunksMaxTokens: 8192,
  defaultSourceFactsMaxTokens: 4096,
} as const;
