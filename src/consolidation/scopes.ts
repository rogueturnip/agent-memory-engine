import type { ConsolidationStrategy, MemoryConfig, ObservationScopes } from "../config";
import type { Speaker } from "../recall/types";
import type { Visibility } from "../scope";

/**
 * Which observations a fact may feed (spec/consolidation.md §4–5).
 *
 * Two things decide it, and BOTH are part of every batch key:
 *  - the fact's VISIBILITY, exactly. A private fact only ever feeds that
 *    person's private observations, an admins fact only admins observations. This
 *    is what keeps derived knowledge from widening who can see something.
 *  - its TAG scope(s), from the fact's own `observation_scopes` setting or the
 *    bank default.
 *
 * Facts with different keys never share a model call.
 */

/** Tags beyond this make `all_combinations` explode (2^n scopes); such a fact fails rather than silently truncating. */
export const MAX_COMBINATION_TAGS = 8;

export class ScopeResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScopeResolutionError";
  }
}

const norm = (tags: readonly string[]) => [...new Set(tags)].sort();

function globToRegExp(glob: string): RegExp {
  const body = glob.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${body}$`);
}

/** §4 glob expansion: `*` is the only wildcard, case-sensitive. */
function expandExplicit(scopes: readonly (readonly string[])[], tags: readonly string[]): string[][] {
  const out: string[][] = [];
  for (const scope of scopes) {
    if (scope.length === 0) {
      out.push([]); // intentionally empty: the untagged scope
      continue;
    }
    const literals = scope.filter((t) => !t.includes("*"));
    const globs = scope.filter((t) => t.includes("*"));
    const matched = globs.flatMap((g) => tags.filter((t) => globToRegExp(g).test(t)));
    // A scope of globs that matched nothing must not become the bank-wide scope.
    if (literals.length === 0 && matched.length === 0) continue;
    out.push(norm([...literals, ...matched]));
  }
  return out;
}

export interface ResolvedScopes {
  /** The scopes written, each a sorted, de-duplicated tag set. */
  scopes: string[][];
  /** Which branch produced them — part of the batch key so modes cannot collide. */
  shape: "combined" | "scope" | "fanout";
}

export function resolveScopes(tags: readonly string[], setting: ObservationScopes): ResolvedScopes {
  const t = norm(tags);
  if (setting === "combined") return { scopes: [t], shape: "combined" };
  if (setting === "shared") return { scopes: [[]], shape: "scope" };
  if (setting === "per_tag") {
    if (t.length === 0) return { scopes: [t], shape: "combined" };
    return t.length === 1 ? { scopes: [t], shape: "scope" } : { scopes: t.map((x) => [x]), shape: "fanout" };
  }
  if (setting === "all_combinations") {
    if (t.length === 0) return { scopes: [t], shape: "combined" };
    if (t.length > MAX_COMBINATION_TAGS) {
      throw new ScopeResolutionError(`all_combinations over ${t.length} tags (max ${MAX_COMBINATION_TAGS})`);
    }
    const scopes: string[][] = [];
    for (let mask = 1; mask < 1 << t.length; mask++) scopes.push(t.filter((_, i) => mask & (1 << i)));
    return scopes.length === 1 ? { scopes, shape: "scope" } : { scopes, shape: "fanout" };
  }
  if (setting.length === 0) return { scopes: [t], shape: "combined" };
  const expanded = uniqueScopes(expandExplicit(setting, t));
  if (expanded.length === 0) return { scopes: [t], shape: "combined" }; // every scope dropped
  return expanded.length === 1 ? { scopes: expanded, shape: "scope" } : { scopes: expanded, shape: "fanout" };
}

function uniqueScopes(scopes: string[][]): string[][] {
  const seen = new Set<string>();
  return scopes.filter((s) => {
    const k = JSON.stringify(s);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function visibilityKey(v: Visibility): string {
  switch (v.level) {
    case "tenant":
      return "tenant";
    case "audience":
      return `audience:${v.audience}`;
    case "private":
      return `private:${v.ownerUserId}`;
  }
}

/**
 * The batch key: visibility first, then who said the facts, then the scope shape and its scopes.
 * The person's words and the assistant's never share a call, so no observation merges what the
 * person said with what the assistant suggested (a "$10 train, a friend said" folded into the
 * assistant's fare table reads as one more estimate). JSON-encoded so no tag value can forge a
 * separator.
 */
export function batchKey(visibility: Visibility, speaker: Speaker, resolved: ResolvedScopes): string {
  return JSON.stringify([visibilityKey(visibility), speaker, resolved.shape, resolved.scopes]);
}

/** One write scope: where an observation lives. The lock and the cap are per write scope. */
export function writeScopeKey(visibility: Visibility, scope: readonly string[]): string {
  return JSON.stringify([visibilityKey(visibility), [...scope]]);
}

// ── §5 strategies ────────────────────────────────────────────────────────────

export interface ScopeSettings {
  mission: string;
  maxObservations: number;
  sourceFactsMaxTokens: number;
  sourceFactsMaxTokensPerObservation: number;
}

const SOURCE_FACTS_MAX_TOKENS = 4096;
const SOURCE_FACTS_MAX_TOKENS_PER_OBSERVATION = 256;

function claims(strategy: ConsolidationStrategy, scopeTags: readonly string[]): boolean {
  return strategy.scopes.some((pattern) => {
    const res = pattern.tags.map(globToRegExp);
    const everyGlobMatches = res.every((re) => scopeTags.some((t) => re.test(t)));
    if (pattern.tagsMatch === "all") return everyGlobMatches;
    return everyGlobMatches && scopeTags.every((t) => res.some((re) => re.test(t)));
  });
}

/**
 * The first strategy that claims a scope wins outright; what it leaves unset
 * comes from the bank, never from a later strategy. The untagged scope is never
 * claimed.
 */
export function settingsForScope(cfg: MemoryConfig, scopeTags: readonly string[]): ScopeSettings {
  const base: ScopeSettings = {
    mission: cfg.observationsMission,
    maxObservations: cfg.maxObservationsPerScope,
    sourceFactsMaxTokens: SOURCE_FACTS_MAX_TOKENS,
    sourceFactsMaxTokensPerObservation: SOURCE_FACTS_MAX_TOKENS_PER_OBSERVATION,
  };
  if (scopeTags.length === 0) return base;
  const s = cfg.consolidationStrategies.find((x) => claims(x, scopeTags));
  if (!s) return base;
  return {
    mission: s.observationsMission ?? base.mission,
    maxObservations: s.maxObservationsPerScope ?? base.maxObservations,
    sourceFactsMaxTokens: s.sourceFactsMaxTokens ?? base.sourceFactsMaxTokens,
    sourceFactsMaxTokensPerObservation: s.sourceFactsMaxTokensPerObservation ?? base.sourceFactsMaxTokensPerObservation,
  };
}

/** §7: how many creates this pass may make. `null` = unlimited. */
export function remainingCapacity(cap: number, scopeTags: readonly string[], count: number): number | null {
  if (scopeTags.length === 0 || cap < 0) return null; // the untagged scope is never capped
  if (cap === 0) return 0;
  return Math.max(cap - count, 0);
}
