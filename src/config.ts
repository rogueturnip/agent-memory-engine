import { z } from "zod";
import { invalidInput } from "./errors";

/**
 * Engine configuration that a tenant or a bank may override.
 *
 * Resolution is global (constructor) → tenant (`memory_tenant_config`) → bank
 * (`memory_banks.config`). A key set to JSON `null` at a level is a TOMBSTONE:
 * "use what the level above says", which is how an override is removed without
 * knowing the inherited value. Only keys in this schema can be overridden — an
 * unknown key is an error, never silently stored, because a typo'd override
 * that does nothing is indistinguishable from one that works until it matters.
 *
 * New features add their keys here as they land (consolidation, recall, …).
 */
/** How a fact's tags become the observation scope(s) it writes to (spec/consolidation.md §4). */
const SCOPE_MODES = ["combined", "per_tag", "all_combinations", "shared"] as const;
const tag = z.string().min(1).max(200);
export const observationScopesSchema = z.union([z.enum(SCOPE_MODES), z.array(z.array(tag).max(50)).max(50)]);
export type ObservationScopes = z.infer<typeof observationScopesSchema>;

/** One per-scope override (§5). */
const strategySchema = z
  .object({
    scopes: z.array(z.object({ tags: z.array(tag).min(1).max(50), tagsMatch: z.enum(["all", "exact"]).default("all") }).strict()).min(1).max(50),
    observationsMission: z.string().max(4000).optional(),
    maxObservationsPerScope: z.number().int().min(-1).optional(),
    sourceFactsMaxTokens: z.number().int().min(0).max(100_000).optional(),
    sourceFactsMaxTokensPerObservation: z.number().int().min(-1).max(100_000).optional(),
  })
  .strict();
export type ConsolidationStrategy = z.infer<typeof strategySchema>;

/**
 * §5: entries that are malformed, or override nothing, are DROPPED rather than
 * raised — one bad entry must not take every other scope's settings with it.
 */
const strategiesSchema = z.preprocess(
  (v) =>
    Array.isArray(v)
      ? v.flatMap((entry) => {
          const parsed = strategySchema.safeParse(entry);
          if (!parsed.success) return [];
          const overrides = Object.entries(parsed.data).filter(([key, x]) => key !== "scopes" && x !== undefined);
          return overrides.length > 0 ? [parsed.data] : [];
        })
      : v,
  z.array(strategySchema).max(100),
);

export const configSchema = z.object({
  /** Build observations from facts at all. */
  enableObservations: z.boolean(),
  /** Queue consolidation automatically after retain and from the maintenance sweep. */
  enableAutoConsolidation: z.boolean(),
  /** Characters per retain chunk. */
  retainChunkSize: z.number().int().min(500).max(20_000),
  /** Facts per consolidation run before it hands off to a successor. 0 = unlimited. */
  consolidationMaxMemoriesPerRound: z.number().int().min(0).max(10_000),
  // ── Consolidation (spec/consolidation.md) ──
  /** What observations should record, and how coarse. Empty = the generic default. */
  observationsMission: z.string().max(4000),
  /** How a fact with no `observationScopes` of its own maps its tags to scopes. */
  defaultObservationScopes: observationScopesSchema,
  /** Per-scope overrides; the first that claims a scope wins (§5). */
  consolidationStrategies: strategiesSchema,
  /** −1 unlimited, 0 no new observations, >0 a hard cap per scope (§7). */
  maxObservationsPerScope: z.number().int().min(-1),
  /** Facts fetched per loop. */
  consolidationBatchSize: z.number().int().min(1).max(1000),
  /** Facts per model call; 1 disables batching. */
  consolidationLlmBatchSize: z.number().int().min(1).max(50),
  /** Scope groups consolidated at once. */
  consolidationLlmParallelism: z.number().int().min(1).max(16),
  /** Attempts per model call before the batch is split. */
  consolidationMaxAttempts: z.number().int().min(1).max(10),
  /** Cosine similarity at which two observations are checked as twins; 1 disables. */
  consolidationDedupThreshold: z.number().min(0).max(1),
  /** Keep the previous text of every updated observation. */
  enableObservationHistory: z.boolean(),
  /** History rows kept per observation; ≤0 keeps all. */
  observationHistoryMaxEntries: z.number().int().max(10_000),
  // ── Reflect (spec/reflect.md §3, §14) ──
  /** Tool-loop iterations at the `mid` budget (low ×0.5, high ×2). */
  reflectMaxIterations: z.number().int().min(1).max(100),
  /** Estimated context a run may fill before it answers from what it has. */
  reflectMaxContextTokens: z.number().int().min(4000).max(2_000_000),
  /** Wall clock for one reflect, every call included. */
  reflectWallTimeoutSeconds: z.number().int().min(10).max(3600),
  /** Reasoning and writing temperature; −1 sends none (reasoning models). */
  reflectTemperature: z.number().min(-1).max(2),
  /** Keep memory ids in a reflect answer's text. Off: an answer is for a person; the ids stay in `basedOn`. */
  reflectIdsInAnswer: z.boolean(),
  /** Answer only in this language. Empty = the question's language. */
  llmOutputLanguage: z.string().max(100),
  // ── Mental models (spec/mental-models.md §4.3) ──
  /** Floor between AUTOMATIC refreshes of one model; a model's own trigger value wins. 0 = none. */
  mentalModelMinRefreshIntervalSeconds: z.number().int().min(0).max(30 * 86_400),
  // ── Recall (spec/recall.md §16) ──
  /** The keyword (BM25) arm. */
  enableTextSearch: z.boolean(),
  /** The entity/semantic/causal link-expansion arm. */
  enableGraphRetrieval: z.boolean(),
  /** Date understanding in queries, and the temporal arm. */
  enableTemporalRetrieval: z.boolean(),
  /** Use the reranker when one is configured. */
  enableReranking: z.boolean(),
  /** Prefer consolidated observations over the raw facts they summarise. */
  recallPreferObservations: z.boolean(),
  /** Each speaker's least share of recall's ranking while it has results: neither crowds out the other. 0 turns it off. */
  recallSpeakerMinShare: z.number().min(0).max(0.5),
  /** How the budget level becomes a row count: fixed numbers, or a share of max_tokens. */
  recallBudgetFunction: z.enum(["fixed", "adaptive"]),
});

export type MemoryConfig = z.infer<typeof configSchema>;
export type ConfigOverrides = { [K in keyof MemoryConfig]?: MemoryConfig[K] | null };

export const DEFAULT_CONFIG: MemoryConfig = {
  enableObservations: true,
  enableAutoConsolidation: true,
  retainChunkSize: 3000,
  consolidationMaxMemoriesPerRound: 100,
  observationsMission: "",
  defaultObservationScopes: "combined",
  consolidationStrategies: [],
  maxObservationsPerScope: -1,
  consolidationBatchSize: 50,
  consolidationLlmBatchSize: 8,
  consolidationLlmParallelism: 4,
  consolidationMaxAttempts: 3,
  consolidationDedupThreshold: 0.97,
  enableObservationHistory: true,
  observationHistoryMaxEntries: 50,
  reflectMaxIterations: 10,
  reflectMaxContextTokens: 100_000,
  reflectWallTimeoutSeconds: 300,
  reflectTemperature: 0.9,
  reflectIdsInAnswer: false,
  llmOutputLanguage: "",
  mentalModelMinRefreshIntervalSeconds: 0,
  enableTextSearch: true,
  enableGraphRetrieval: true,
  enableTemporalRetrieval: true,
  enableReranking: true,
  recallPreferObservations: true,
  recallSpeakerMinShare: 0.25,
  recallBudgetFunction: "fixed",
};

const KEYS = Object.keys(configSchema.shape) as (keyof MemoryConfig)[];

/** Validate an override bag: known keys only, each either `null` or a valid value. */
export function parseOverrides(input: unknown, where: string): ConfigOverrides {
  if (input === null || input === undefined) return {};
  if (typeof input !== "object" || Array.isArray(input)) throw invalidInput(`${where} config must be an object`);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!KEYS.includes(key as keyof MemoryConfig)) throw invalidInput(`${where} config: unknown key "${key}"`);
    if (value === null) {
      out[key] = null;
      continue;
    }
    const field = configSchema.shape[key as keyof MemoryConfig];
    const parsed = field.safeParse(value);
    if (!parsed.success) throw invalidInput(`${where} config: invalid value for "${key}"`);
    out[key] = parsed.data;
  }
  return out as ConfigOverrides;
}

/** Apply `layers` over `base`, top to bottom. `null` keeps the inherited value. */
export function resolveConfig(base: MemoryConfig, ...layers: ConfigOverrides[]): MemoryConfig {
  const out: Record<string, unknown> = { ...base };
  for (const layer of layers) {
    for (const key of KEYS) {
      const v = layer[key];
      if (v !== undefined && v !== null) out[key] = v;
    }
  }
  return configSchema.parse(out);
}

/** Merge a patch into stored overrides. A `null` in the patch removes the override. */
export function mergeOverrides(stored: ConfigOverrides, patch: ConfigOverrides): ConfigOverrides {
  const out: Record<string, unknown> = { ...stored };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else if (v !== undefined) out[k] = v;
  }
  return out as ConfigOverrides;
}
