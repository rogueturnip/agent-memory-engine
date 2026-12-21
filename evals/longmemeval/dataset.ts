import { readFileSync } from "node:fs";
import type { QuestionType } from "./judge";

/**
 * LongMemEval records (https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned,
 * MIT). The data is downloaded to a cache outside the repo, never committed.
 */
interface Turn {
  role: "user" | "assistant";
  content: string;
  has_answer?: boolean;
}

export interface LmeQuestion {
  question_id: string;
  question_type: QuestionType;
  question: string;
  answer: string;
  question_date: string;
  haystack_dates: string[];
  haystack_session_ids: string[];
  haystack_sessions: Turn[][];
  answer_session_ids: string[];
}

export const VARIANTS = {
  oracle: "longmemeval_oracle.json",
  s: "longmemeval_s_cleaned.json",
  m: "longmemeval_m_cleaned.json",
} as const;
export type Variant = keyof typeof VARIANTS;

export const DATASET_URL = (v: Variant) => `https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/${VARIANTS[v]}`;

export function loadQuestions(path: string): LmeQuestion[] {
  return JSON.parse(readFileSync(path, "utf8")) as LmeQuestion[];
}

/** An abstention question: the honest answer is "I don't know". */
export const isAbstention = (q: Pick<LmeQuestion, "question_id">) => q.question_id.includes("_abs");

/** "2023/04/10 (Mon) 23:07" → that instant, read as UTC. */
export function parseLmeDate(s: string): Date {
  const m = /^(\d{4})\/(\d{2})\/(\d{2})(?: \([A-Za-z]{3}\))?(?: (\d{2}):(\d{2}))?/.exec(s.trim());
  if (!m) throw new Error(`unrecognised LongMemEval date: ${s}`);
  const [, y, mo, d, h = "0", mi = "0"] = m;
  return new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi)));
}

/** Deterministic PRNG (mulberry32) so a sample is the same run after run. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A stratified sample: every question type (and abstention) keeps its share
 * of the full set, at least one each, and the same seed always picks the same
 * questions — so two runs before and after a skill change are comparable.
 */
export function stratifiedSample(qs: readonly LmeQuestion[], n: number, seed = 1): LmeQuestion[] {
  if (n >= qs.length) return [...qs];
  const strata = new Map<string, LmeQuestion[]>();
  for (const q of qs) {
    const key = `${q.question_type}${isAbstention(q) ? ":abs" : ""}`;
    strata.set(key, [...(strata.get(key) ?? []), q]);
  }
  const rand = rng(seed);
  const picked: LmeQuestion[] = [];
  const keys = [...strata.keys()].sort();
  for (const key of keys) {
    const group = [...strata.get(key)!];
    for (let i = group.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [group[i], group[j]] = [group[j]!, group[i]!];
    }
    const take = Math.max(1, Math.round((group.length / qs.length) * n));
    picked.push(...group.slice(0, take));
  }
  return picked.slice(0, Math.max(n, keys.length));
}

/**
 * A stratified sample drawn only from questions OUTSIDE earlier samples: a
 * held-out set for changes tuned on those. `heldOutFrom` [1] excludes seed 1's
 * sample; [1, 2] also excludes the set drawn with seed 2 after that.
 */
export function heldOutSample(qs: readonly LmeQuestion[], n: number, seed: number, heldOutFrom: readonly number[] = []): LmeQuestion[] {
  let pool = qs;
  for (const s of heldOutFrom) {
    const seen = new Set(stratifiedSample(pool, n, s).map((q) => q.question_id));
    pool = pool.filter((q) => !seen.has(q.question_id));
  }
  return stratifiedSample(pool, n, seed);
}

/** `"1"` → seed 1's sample; `"1:2"` → the sample `--held-out-from 1 --seed 2` draws. */
export function sampleFromSpec(qs: readonly LmeQuestion[], n: number, spec: string): LmeQuestion[] {
  const seeds = spec.split(":").map(Number);
  return heldOutSample(qs, n, seeds.at(-1)!, seeds.slice(0, -1));
}
