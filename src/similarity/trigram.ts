/**
 * Trigram similarity matching PostgreSQL `pg_trgm`'s `similarity()` (spec
 * retain.md §12.1), so an in-memory comparison agrees with what the trigram
 * index probe in the database returns for the same pair.
 *
 * A word is a maximal run of word characters; everything else (whitespace,
 * punctuation, underscore, emoji) separates words. Each word is lowercased,
 * padded with two leading spaces and one trailing space, and every
 * 3-code-point window becomes a trigram.
 *
 * Word characters are Unicode `Alphabetic` plus decimal digits (`Nd`), not the
 * spec's literal `[\p{L}\p{N}]`: that is what Postgres's `iswalnum` actually
 * accepts (pinned against PGlite's pg_trgm, ctype C.UTF-8). The two differ on
 * vowel signs such as Devanagari "े" (Alphabetic, not L — a word character in
 * Postgres) and on `No` numbers such as "²", "½" (N, not Nd — separators in
 * Postgres). Character classes come from the database's libc locale, so a
 * server with a different ctype could still classify rare code points
 * differently; the parity fixtures are the tripwire.
 */

/** A maximal run of `pg_trgm` word characters. */
export const WORD_PATTERN = /[\p{Alphabetic}\p{Nd}]+/gu;

/**
 * Lowercase one code point at a time, keeping a single code point — the shape
 * of Postgres's per-character `towlower`. `String#toLowerCase` on the whole
 * string differs in two places that matter: it is context-sensitive (a final
 * capital sigma becomes "ς", Postgres gives "σ") and it can expand ("İ" becomes
 * "i" + combining dot, Postgres gives "i").
 */
export function lowerCodePoints(s: string): string {
  let out = "";
  for (const ch of s) {
    const lower = ch.toLowerCase();
    out += lower.length === ch.length ? lower : String.fromCodePoint(lower.codePointAt(0) ?? 0);
  }
  return out;
}

/** The set of `pg_trgm` trigrams of `s`. */
export function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (const match of s.matchAll(WORD_PATTERN)) {
    const cps = Array.from(`  ${lowerCodePoints(match[0])} `);
    for (let i = 0; i + 3 <= cps.length; i++) out.add(cps[i]! + cps[i + 1]! + cps[i + 2]!);
  }
  return out;
}

/** Jaccard similarity of two trigram sets; 0 when both are empty. */
export function trigramSetSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const t of small) if (large.has(t)) shared++;
  return shared / (a.size + b.size - shared);
}

/** `similarity(a, b)` as `pg_trgm` computes it (in double precision; Postgres returns float4). */
export function trigramSimilarity(a: string, b: string): number {
  return trigramSetSimilarity(trigrams(a), trigrams(b));
}
