import { gestaltRatio } from "./gestalt";
import { WORD_PATTERN, lowerCodePoints, trigramSetSimilarity, trigrams } from "./trigram";

/**
 * Entity-name compatibility and in-batch clustering (spec retain.md §11.3,
 * §11.5).
 */

/** Digit runs with optional dotted parts: "4", "3.10", "1.2.0". ASCII digits only. */
const NUMBER = /[0-9]+(?:\.[0-9]+)*/g;

/**
 * The normalised numbers in a name, distinct, in order of appearance.
 * Leading zeros are stripped from the integer part ("007" → "7", "000" → "0")
 * and an all-zero fractional part is dropped ("4.0" ≡ "4", "4.00" ≡ "4"), but
 * other fractional digits are kept verbatim, so "3.10" ≠ "3.1".
 */
export function nameNumbers(name: string): string[] {
  const out: string[] = [];
  for (const [raw] of name.matchAll(NUMBER)) {
    const dot = raw.indexOf(".");
    const intPart = (dot === -1 ? raw : raw.slice(0, dot)).replace(/^0+(?=\d)/, "");
    const frac = dot === -1 ? "" : raw.slice(dot + 1);
    const n = frac === "" || /^[0.]+$/.test(frac) ? intPart : `${intPart}.${frac}`;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Lowercased words, using the same word definition as the trigram split
 * (§12.1). An all-digit word loses its leading zeros, consistent with
 * {@link nameNumbers}, so "Apt 007" and "Apt 7" agree word for word.
 */
function nameWords(name: string): string[] {
  return Array.from(lowerCodePoints(name).matchAll(WORD_PATTERN), ([w]) => (/^[0-9]+$/.test(w) ? w.replace(/^0+(?=\d)/, "") : w));
}

function wordsMatch(a: string, b: string, ratioCutoff: number): boolean {
  return a === b || a.startsWith(b) || b.startsWith(a) || gestaltRatio(a, b) >= ratioCutoff;
}

function everyWordCovered(shorter: string[], longer: string[], ratioCutoff: number): boolean {
  return shorter.every((w) => longer.some((v) => wordsMatch(w, v, ratioCutoff)));
}

/**
 * §11.3 gate 2. Two names are incompatible when each carries a number the
 * other lacks ("Unit 4" vs "Unit 5"). Otherwise single-word names are always
 * compatible; else every word of the name with fewer words must match some word
 * of the other (equal, prefix either way, or gestalt ratio ≥ `ratioCutoff`).
 * With equal word counts the check must hold in both directions, which keeps
 * the gate symmetric.
 */
export function wordsCompatible(a: string, b: string, ratioCutoff = 0.6): boolean {
  const na = nameNumbers(a);
  const nb = nameNumbers(b);
  if (na.some((n) => !nb.includes(n)) && nb.some((n) => !na.includes(n))) return false;

  const wa = nameWords(a);
  const wb = nameWords(b);
  if (wa.length < 2 && wb.length < 2) return true;
  if (wa.length < wb.length) return everyWordCovered(wa, wb, ratioCutoff);
  if (wb.length < wa.length) return everyWordCovered(wb, wa, ratioCutoff);
  return everyWordCovered(wa, wb, ratioCutoff) && everyWordCovered(wb, wa, ratioCutoff);
}

export const MAX_CLUSTER_NAMES = 250;

interface Distinct {
  name: string;
  key: string;
  mentions: number;
  first: number;
  length: number;
}

/** Most mentions, then shortest (code points), then lexicographically smallest. */
function canonicalOrder(x: Distinct, y: Distinct): number {
  if (x.mentions !== y.mentions) return y.mentions - x.mentions;
  if (x.length !== y.length) return x.length - y.length;
  if (x.key !== y.key) return x.key < y.key ? -1 : 1;
  return x.name < y.name ? -1 : x.name > y.name ? 1 : 0;
}

/**
 * §11.5 in-batch clustering of names about to be created. Names are deduped
 * case-insensitively first (mentions summed; the most-mentioned spelling, then
 * the first seen, represents the group). With 2–250 distinct names, every pair
 * at trigram similarity ≥ `threshold` that also passes {@link wordsCompatible}
 * is unioned; above 250 (or below 2) each name is its own cluster.
 *
 * Each cluster lists its canonical name FIRST and the rest in the same
 * canonical order; clusters come in order of their earliest input appearance.
 */
export function clusterNames(names: readonly { name: string; mentions: number }[], threshold = 0.5): string[][] {
  const byKey = new Map<string, Distinct & { spellings: Map<string, number> }>();
  names.forEach(({ name, mentions }, i) => {
    const key = lowerCodePoints(name);
    let d = byKey.get(key);
    if (!d) {
      d = { name, key, mentions: 0, first: i, length: Array.from(name).length, spellings: new Map() };
      byKey.set(key, d);
    }
    d.mentions += mentions;
    const spelled = (d.spellings.get(name) ?? 0) + mentions;
    d.spellings.set(name, spelled);
    if (spelled > (d.spellings.get(d.name) ?? 0)) d.name = name;
  });
  const items = [...byKey.values()];
  const n = items.length;

  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };

  if (n >= 2 && n <= MAX_CLUSTER_NAMES) {
    const sets = items.map((d) => trigrams(d.key));
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (find(i) === find(j)) continue;
        if (trigramSetSimilarity(sets[i]!, sets[j]!) < threshold) continue;
        if (!wordsCompatible(items[i]!.key, items[j]!.key)) continue;
        parent[find(j)] = find(i);
      }
    }
  }

  const groups = new Map<number, Distinct[]>();
  items.forEach((d, i) => {
    const root = find(i);
    const g = groups.get(root);
    if (g) g.push(d);
    else groups.set(root, [d]);
  });
  return [...groups.values()]
    .sort((g, h) => Math.min(...g.map((d) => d.first)) - Math.min(...h.map((d) => d.first)))
    .map((g) => [...g].sort(canonicalOrder).map((d) => d.name));
}
