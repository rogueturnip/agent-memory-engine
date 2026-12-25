import type { EarlierVersion } from "../supersession";
import { invalidInput } from "../errors";
import { countTokens, truncateToTokens } from "../tokens";
import { RECALL_CONSTANTS as K, type Arm, type FactType, type RecencyMode, type StrategyBoosts } from "./types";

/**
 * Fusion, scoring, floors, prefer-observations and the token budgets
 * (spec/recall.md §9–§12). Pure functions over plain data — the database work
 * lives in `arms.ts` and the orchestration in `index.ts`.
 */

const ARM_ORDER: readonly Arm[] = ["semantic", "bm25", "graph", "temporal"];

interface ArmEntry {
  id: string;
  factType: FactType;
  score: number;
  /** Temporal arm only: raw proximity (§8.4). */
  temporalProximity?: number | null;
}

export type ArmLists = Record<Arm, ArmEntry[]>;

export interface Candidate {
  id: string;
  factType: FactType;
  /** Fused score: RRF sum, or n − position for interleave. */
  fused: number;
  ranks: Partial<Record<Arm, number>>;
  semantic: number | null;
  keyword: number | null;
  temporalProximity: number | null;
}

/** §9.1: sort each arm by its own score, then apply the optional per-source cap. */
export function prepareLists(lists: ArmLists, perSourceCap: number): ArmLists {
  const out = {} as ArmLists;
  for (const arm of ARM_ORDER) {
    const sorted = [...lists[arm]].sort((a, b) => b.score - a.score);
    out[arm] = perSourceCap > 0 ? sorted.slice(0, perSourceCap) : sorted;
  }
  return out;
}

function blank(e: ArmEntry): Candidate {
  return { id: e.id, factType: e.factType, fused: 0, ranks: {}, semantic: null, keyword: null, temporalProximity: null };
}

function record(c: Candidate, arm: Arm, e: ArmEntry, rank: number): void {
  if (c.ranks[arm] === undefined) c.ranks[arm] = rank;
  if (arm === "semantic" && c.semantic === null) c.semantic = e.score;
  if (arm === "bm25" && c.keyword === null) c.keyword = e.score;
  if (arm === "temporal" && c.temporalProximity === null) c.temporalProximity = e.temporalProximity ?? null;
}

/** §9.2 RRF: Σ 1/(60 + rank), ranks from 1, arms in semantic, BM25, graph, temporal order. */
export function rrfFuse(lists: ArmLists, boosts: StrategyBoosts = null): Candidate[] {
  assertNoBoosts(boosts);
  const by = new Map<string, Candidate>();
  for (const arm of ARM_ORDER) {
    const seen = new Set<string>();
    for (const e of lists[arm]) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      const rank = seen.size;
      const c = by.get(e.id) ?? blank(e);
      c.fused += 1 / (K.rrfK + rank);
      record(c, arm, e, rank);
      by.set(e.id, c);
    }
  }
  // Stable: ties keep first-seen order (semantic first).
  return [...by.values()].sort((a, b) => b.fused - a.fused);
}

/** §9.2 interleave: round-robin across arms, duplicates dropped; fused = n − position. */
export function interleave(lists: ArmLists): Candidate[] {
  const by = new Map<string, Candidate>();
  const order: Candidate[] = [];
  const longest = Math.max(0, ...ARM_ORDER.map((a) => lists[a].length));
  for (let i = 0; i < longest; i++) {
    for (const arm of ARM_ORDER) {
      const e = lists[arm][i];
      if (!e) continue;
      let c = by.get(e.id);
      if (!c) {
        c = blank(e);
        by.set(e.id, c);
        order.push(c);
      }
      record(c, arm, e, i + 1);
    }
  }
  const n = order.length;
  order.forEach((c, pos) => (c.fused = n - pos));
  return order;
}

/** Strategy boosts (§9.2) are a typed hook only; a configured value is refused, not ignored. */
export function assertNoBoosts(boosts: StrategyBoosts): void {
  if (boosts && Object.keys(boosts).length > 0) throw invalidInput("strategy boosts are not implemented");
}

/** Pre-rerank trim: only when the pool is larger than the cap. Input is already RRF-sorted. */
export function trimPool(cands: readonly Candidate[], cap: number): Candidate[] {
  return cands.length > cap ? cands.slice(0, cap) : [...cands];
}

// ── §9.3 reranking and the combined score ──────────────────────────────────

/** A fact is current (`active`), or history: superseded or retracted by something said later (issue #7). */
export type FactStatus = "active" | "superseded" | "retracted";

export interface UnitPayload {
  id: string;
  factType: FactType;
  text: string;
  context: string | null;
  occurredStart: Date | null;
  occurredEnd: Date | null;
  mentionedAt: Date | null;
  documentId: string | null;
  chunkId: string | null;
  tags: string[];
  metadata: Record<string, unknown>;
  proofCount: number | null;
  sourceMemoryIds: string[];
  /** Concluded rather than said (migration 15); false on observations, which recall marks itself. */
  inferred: boolean;
  /** `active` (also when absent), or history a recall asked for (`include.history`). */
  status?: FactStatus;
  /** What a correction replaced, when this fact is the correction (read as the viewer). */
  earlier?: EarlierVersion[];
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** Document text for the cross-encoder: `[Month DD, YYYY (YYYY-MM-DD)] context: text`. */
export function rerankText(p: Pick<UnitPayload, "text" | "context" | "occurredStart">): string {
  let doc = p.context ? `${p.context}: ${p.text}` : p.text;
  if (p.occurredStart) {
    const d = p.occurredStart;
    const iso = d.toISOString().slice(0, 10);
    const long = `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, "0")}, ${d.getUTCFullYear()}`;
    doc = `[${long} (${iso})] ${doc}`;
  }
  return doc;
}

/** Raw scores already in [0, 1] are kept; otherwise the logistic sigmoid. NaN → 0. */
export function normaliseScores(raw: readonly number[]): number[] {
  const calibrated = raw.every((s) => Number.isNaN(s) || (s >= 0 && s <= 1));
  return raw.map((s) => {
    if (Number.isNaN(s)) return 0;
    return calibrated ? s : 1 / (1 + Math.exp(-s));
  });
}

const DAY_MS = 86_400_000;

/** Does [start, end] cover exactly one calendar month or year (end may be up to 1 day short)? */
export function isCoarseRange(start: Date | null, end: Date | null): boolean {
  if (!start || !end) return false;
  const y = start.getUTCFullYear();
  const m = start.getUTCMonth();
  if (start.getTime() !== Date.UTC(y, m, 1)) return false;
  const covers = (periodEnd: number) => {
    const e = end.getTime();
    return e <= periodEnd && e >= periodEnd - DAY_MS - 1;
  };
  const monthEnd = Date.UTC(y, m + 1, 1) - 1;
  const yearEnd = Date.UTC(y + 1, 0, 1) - 1;
  return covers(monthEnd) || (m === 0 && covers(yearEnd));
}

/** §9.3 recency in [0, 1]. */
export function recencyScore(
  p: Pick<UnitPayload, "occurredStart" | "occurredEnd" | "mentionedAt">,
  anchor: Date,
  mode: RecencyMode,
): number {
  if (mode === "none") return 0.5;
  const coarse = isCoarseRange(p.occurredStart, p.occurredEnd);
  const date = coarse ? p.occurredEnd : (p.occurredStart ?? p.mentionedAt ?? p.occurredEnd);
  if (!date) return 0.5;
  const ageDays = (anchor.getTime() - date.getTime()) / DAY_MS;
  let r: number;
  if (mode === "linear") r = Math.min(1, Math.max(0.1, 1 - ageDays / 365));
  else r = ageDays < 0 ? 1 : Math.pow(0.5, ageDays / 90);
  return coarse ? Math.min(r, 0.5) : r;
}

export function proofNorm(proofCount: number | null): number {
  if (proofCount === null || proofCount < 1) return 0.5;
  return Math.min(1, Math.max(0, 0.5 + Math.log(proofCount) / 10));
}

/** Passthrough seeding: base = 1 − 0.9 · rank / max(1, n − 1), rank from 0. */
export function passthroughBase(rank: number, n: number): number {
  return 1 - (0.9 * rank) / Math.max(1, n - 1);
}

export function combinedScore(base: number, recency: number, temporal: number, proof: number): number {
  return base * (1 + 0.2 * (recency - 0.5)) * (1 + 0.2 * (temporal - 0.5)) * (1 + 0.1 * (proof - 0.5));
}

export interface Scored {
  cand: Candidate;
  payload: UnitPayload;
  /** Normalised cross-encoder score; null when nothing scored it. */
  reranker: number | null;
  final: number;
}

/** §10: inclusive, AND-ed floors on the normalised reranker score and the final score. */
export function applyFloors(rows: readonly Scored[], floors: { reranker?: number; final?: number }): Scored[] {
  return rows.filter(
    (r) =>
      (floors.reranker === undefined || (r.reranker !== null && r.reranker >= floors.reranker)) &&
      (floors.final === undefined || r.final >= floors.final),
  );
}

/** §11: drop world/experience rows that an observation among the first `window` already covers. */
export function preferObservations(rows: readonly Scored[], window: number): Scored[] {
  const covered = new Set<string>();
  for (const r of rows.slice(0, window)) {
    if (r.payload.factType === "observation") for (const s of r.payload.sourceMemoryIds) covered.add(s);
  }
  if (covered.size === 0) return [...rows];
  return rows.filter((r) => r.payload.factType === "observation" || !covered.has(r.payload.id));
}

/**
 * §11.1 Neither speaker crowds out the other. Every prefix of the ranking holds at least
 * `minShare` of each speaker's facts (the person's `world`, the assistant's `experience`) while
 * that speaker has results left; otherwise the order is the ranking's. Observations belong to
 * neither. A cut anywhere later (2B, the token budget) keeps the share.
 *
 * An assistant's long replies yield many facts, a person's short turns few: in a conversation
 * about their painting the assistant's tips outnumbered what they said six to one, and filled
 * every slot. Advice about their painting needs what they said.
 */
export function balanceSpeakers(rows: readonly Scored[], minShare: number): Scored[] {
  const speakerOf = (r: Scored) => (r.payload.factType === "world" ? "person" : r.payload.factType === "experience" ? "assistant" : null);
  const lanes = { person: rows.filter((r) => speakerOf(r) === "person"), assistant: rows.filter((r) => speakerOf(r) === "assistant") };
  if (minShare <= 0 || lanes.person.length === 0 || lanes.assistant.length === 0) return [...rows];
  const share = Math.min(minShare, 0.5);
  const used = new Set<Scored>();
  const at = { person: 0, assistant: 0, all: 0 };
  const count = { person: 0, assistant: 0 };
  const out: Scored[] = [];
  while (out.length < rows.length) {
    const need = Math.floor((out.length + 1) * share);
    let next: Scored | undefined;
    for (const s of ["person", "assistant"] as const) {
      if (count[s] >= need) continue;
      while (at[s] < lanes[s].length && used.has(lanes[s][at[s]]!)) at[s]++;
      next = lanes[s][at[s]];
      if (next) break;
    }
    if (!next) {
      while (used.has(rows[at.all]!)) at.all++;
      next = rows[at.all]!;
    }
    used.add(next);
    out.push(next);
    const s = speakerOf(next);
    if (s) count[s]++;
  }
  return out;
}

// ── §12 budgets ────────────────────────────────────────────────────────────

/** Greedy by rank; a fact that does not fit is skipped. Nothing fits → the top fact whole. */
export function budgetFacts<T extends { text: string }>(rows: readonly T[], maxTokens: number): T[] {
  if (maxTokens <= 0 || rows.length === 0) return [];
  const out: T[] = [];
  let used = 0;
  for (const r of rows) {
    const n = countTokens(r.text);
    if (used + n <= maxTokens) {
      out.push(r);
      used += n;
    }
  }
  return out.length > 0 ? out : [rows[0]!];
}

export interface ChunkRow {
  id: string;
  documentId: string;
  chunkIndex: number;
  text: string;
}

/** Greedy fill; the chunk that crosses the limit is cut to fit, flagged, and filling stops. */
export function budgetChunks(
  chunks: readonly ChunkRow[],
  maxTokens: number,
): { id: string; documentId: string; chunkIndex: number; text: string; truncated: boolean }[] {
  const out: { id: string; documentId: string; chunkIndex: number; text: string; truncated: boolean }[] = [];
  let left = maxTokens;
  for (const c of chunks) {
    if (left <= 0) break;
    const n = countTokens(c.text);
    if (n <= left) {
      out.push({ ...c, truncated: false });
      left -= n;
      continue;
    }
    out.push({ ...c, text: truncateToTokens(c.text, left), truncated: true });
    break;
  }
  return out;
}

/**
 * §12.4. `perObservation ≥ 0`: each observation fills its own budget over its
 * own sources. Otherwise one shared budget (`shared = -1` = unlimited),
 * greedy, skipping what does not fit. Returns the ids kept, in order.
 */
export function budgetSourceFacts(
  observations: readonly { sourceIds: readonly string[] }[],
  texts: ReadonlyMap<string, string>,
  opts: { shared: number; perObservation: number },
): string[] {
  const kept: string[] = [];
  const keptSet = new Set<string>();
  const keep = (id: string) => {
    if (!keptSet.has(id)) {
      keptSet.add(id);
      kept.push(id);
    }
  };
  if (opts.perObservation >= 0) {
    for (const o of observations) {
      let left = opts.perObservation;
      for (const id of o.sourceIds) {
        const text = texts.get(id);
        if (text === undefined) continue;
        const n = countTokens(text);
        if (n <= left) {
          left -= n;
          keep(id);
        }
      }
    }
    return kept;
  }
  const order: string[] = [];
  const seen = new Set<string>();
  for (const o of observations) {
    for (const id of o.sourceIds) {
      if (!seen.has(id)) {
        seen.add(id);
        order.push(id);
      }
    }
  }
  let left = opts.shared < 0 ? Number.POSITIVE_INFINITY : opts.shared;
  for (const id of order) {
    const text = texts.get(id);
    if (text === undefined) continue;
    const n = countTokens(text);
    if (n <= left) {
      left -= n;
      keep(id);
    }
  }
  return kept;
}
