/**
 * Ratcliff/Obershelp "gestalt pattern matching" (Ratcliff & Metzener, Dr.
 * Dobb's Journal, 1988), per spec retain.md §12.2, implemented from that
 * published description:
 *
 *   find the longest common contiguous substring of the two strings; count its
 *   length; repeat on the unmatched parts to its left and to its right.
 *   ratio = 2·M / (|a| + |b|), M the total matched length.
 *
 * Strings are compared by Unicode code point and there is no junk heuristic.
 * When several common substrings tie for longest, the one starting earliest in
 * `a` (then earliest in `b`) is taken — the published description leaves ties
 * open, so the ratio is deterministic but not guaranteed symmetric:
 * gestaltRatio(a, b) and gestaltRatio(b, a) can differ when ties occur.
 */
export function gestaltRatio(a: string, b: string): number {
  const x = toCodePoints(a);
  const y = toCodePoints(b);
  const total = x.length + y.length;
  if (total === 0) return 1;
  return (2 * matchedLength(x, y)) / total;
}

function toCodePoints(s: string): Int32Array {
  return Int32Array.from(Array.from(s, (ch) => ch.codePointAt(0) ?? 0));
}

/**
 * Total matched length M. Iterative (explicit stack) so deep recursion on long
 * inputs cannot overflow; each step is an O(n·m) longest-common-substring DP
 * over one row, which is ample for names (≤512 code points).
 */
function matchedLength(x: Int32Array, y: Int32Array): number {
  let matched = 0;
  const stack: [number, number, number, number][] = [[0, x.length, 0, y.length]];
  const row = new Int32Array(y.length + 1);
  while (stack.length > 0) {
    const [aLo, aHi, bLo, bHi] = stack.pop()!;
    if (aLo >= aHi || bLo >= bHi) continue;
    const { length, aStart, bStart } = longestCommon(x, aLo, aHi, y, bLo, bHi, row);
    if (length === 0) continue;
    matched += length;
    stack.push([aStart + length, aHi, bStart + length, bHi]);
    stack.push([aLo, aStart, bLo, bStart]);
  }
  return matched;
}

/** Longest common substring of x[aLo,aHi) and y[bLo,bHi); ties → earliest in x, then in y. */
function longestCommon(
  x: Int32Array,
  aLo: number,
  aHi: number,
  y: Int32Array,
  bLo: number,
  bHi: number,
  row: Int32Array,
): { length: number; aStart: number; bStart: number } {
  // row[j + 1] = length of the common suffix ending at x[i], y[bLo + j].
  row.fill(0, 0, bHi - bLo + 1);
  let best = 0;
  let aStart = aLo;
  let bStart = bLo;
  for (let i = aLo; i < aHi; i++) {
    // Walk j downwards so row[j] still holds the previous i's value.
    for (let j = bHi - bLo - 1; j >= 0; j--) {
      if (x[i] === y[bLo + j]) {
        const len = (row[j] ?? 0) + 1;
        row[j + 1] = len;
        const start = i - len + 1;
        const startB = bLo + j - len + 1;
        if (len > best || (len === best && (start < aStart || (start === aStart && startB < bStart)))) {
          best = len;
          aStart = start;
          bStart = startB;
        }
      } else {
        row[j + 1] = 0;
      }
    }
  }
  return { length: best, aStart, bStart };
}
