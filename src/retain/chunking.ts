import { createHash } from "node:crypto";

/**
 * Chunking for RETAIN (spec/retain.md §6).
 *
 * Every length here is in Unicode code points, never UTF-16 units: an emoji
 * is one character to a reader and must be one to the limit, or the same text
 * chunks differently depending on which script it is written in.
 *
 * The one property everything else leans on is IDEMPOTENCY: re-chunking any
 * chunk returns exactly that chunk. Chunk ids and the delta-retain hashes (§7)
 * are derived from chunk boundaries, so a chunker that re-splits its own
 * output would make an unchanged document look changed on every retain.
 * Each branch below says why its output survives a second pass.
 */

export const DEFAULT_CHUNK_CHARS = 3000;

export interface ChunkOptions {
  /** Max code points per chunk. Defaults to 3,000. */
  maxChars?: number;
  /** Max code points for one conversation turn / JSONL line kept whole. Defaults to `maxChars`. */
  structuredMaxChars?: number;
}

/** Most to least preferred; the empty separator splits per code point. */
const SEPARATORS = ["\n\n", "\n", ". ", "! ", "? ", "; ", ", ", " ", ""] as const;

type JsonObject = Record<string, unknown>;

/** Length in code points. A string iterator walks code points, not units. */
export function codePointLength(s: string): number {
  return [...s].length;
}

export function chunkText(text: string, opts: ChunkOptions = {}): string[] {
  const max = opts.maxChars ?? DEFAULT_CHUNK_CHARS;
  const structured = opts.structuredMaxChars ?? max;
  assertLimit("maxChars", max);
  assertLimit("structuredMaxChars", structured);

  // Ambiguity: §6 says "one chunk, verbatim", but a blank input would then
  // yield an empty chunk. We return none — the same answer the plain split
  // gives for whitespace, and an empty chunk carries nothing to extract.
  if (text.trim() === "") return [];

  // 1. Small enough: verbatim. This rule is also what makes every other
  //    branch idempotent — any chunk they emit at or under `max` comes back
  //    unchanged through here.
  if (codePointLength(text) <= max) return [text];

  const parsed = tryParseJson(text);
  if (parsed.ok) {
    // 2. A JSON array of objects is a conversation.
    if (Array.isArray(parsed.value) && parsed.value.every(isPlainObject)) {
      return chunkConversation(parsed.value as JsonObject[], max, structured);
    }
    // 3. A single object stays whole if it fits the structured limit.
    if (isPlainObject(parsed.value)) {
      // Ambiguity: §6 does not say whether the kept-whole object is the
      // input text or its re-serialisation. We emit the compact, scrubbed
      // form (so the §6 lone-surrogate rule applies) and measure that; it
      // re-parses to itself, so a second pass takes this same branch.
      const compact = JSON.stringify(scrubLoneSurrogates(parsed.value));
      if (codePointLength(compact) <= structured) return [compact];
    }
    return splitPlain(text, max);
  }

  // 4. JSONL: two or more non-blank lines, each a JSON object.
  const lines = jsonlObjects(text);
  if (lines) return chunkJsonl(lines, max, structured);

  // 5. Prose.
  return splitPlain(text, max);
}

/**
 * Recursive plain-text split (§6). Every chunk it returns is at most `limit`
 * code points (the per-code-point separator guarantees a way down), so for
 * `limit <= max` rule 1 returns each one verbatim on a second pass.
 */
function splitPlain(text: string, limit: number): string[] {
  const out: string[] = [];
  splitRecursive(text, 0, limit, out);
  return out;
}

function splitRecursive(text: string, from: number, limit: number, out: string[]): void {
  // The first separator (at or after `from`) that occurs in the text; the
  // empty separator always "occurs", so this always finds one.
  let i = from;
  while (i < SEPARATORS.length - 1 && !text.includes(SEPARATORS[i]!)) i++;
  const sep = SEPARATORS[i]!;
  const hasMore = i + 1 < SEPARATORS.length;

  let buffer = "";
  let bufferLen = 0;
  const flush = (): void => {
    const trimmed = buffer.trim();
    if (trimmed !== "") out.push(trimmed);
    buffer = "";
    bufferLen = 0;
  };

  for (const piece of piecesOf(text, sep)) {
    const len = codePointLength(piece);
    if (len >= limit) {
      flush();
      if (hasMore) splitRecursive(piece, i + 1, limit, out);
      else {
        // Only reachable with the empty separator, i.e. a single code point
        // and a limit of 1 — still within the limit.
        const trimmed = piece.trim();
        if (trimmed !== "") out.push(trimmed);
      }
      continue;
    }
    if (bufferLen + len > limit) flush();
    buffer += piece;
    bufferLen += len;
  }
  flush();
}

/**
 * Cut on `sep`, keeping the separator at the START of the following piece
 * ("a. b. c" → "a", ". b", ". c"). Empty pieces are dropped.
 */
function piecesOf(text: string, sep: string): string[] {
  if (sep === "") return [...text];
  const parts = text.split(sep);
  const pieces: string[] = [];
  parts.forEach((part, idx) => {
    const piece = idx === 0 ? part : sep + part;
    if (piece !== "") pieces.push(piece);
  });
  return pieces;
}

/**
 * Conversation mode. A group's size is 2 (brackets) + Σ(turn + 1 comma), which
 * over-counts the real serialisation by one, so a multi-turn group is always
 * under `max` and rule 1 returns it verbatim. A group of one oversized-but-
 * structured turn re-parses to that one turn and is rebuilt identically.
 */
function chunkConversation(turns: JsonObject[], max: number, structured: number): string[] {
  const serialised = turns.map((t) => JSON.stringify(scrubLoneSurrogates(t)));
  const out = packGroups(serialised, max, structured, 2, (group) => `[${group.join(",")}]`);
  // Only an empty array emits nothing (and only reaches here when padded with
  // whitespace past the limit): emit the whole array, compactly.
  return out.length > 0 ? out : ["[]"];
}

/**
 * JSONL mode: the same packing, each line costing length + 1, groups joined
 * with "\n". Lines are re-serialised compactly so a line kept whole on its own
 * is exactly what rule 3 produces for it on a second pass.
 */
function chunkJsonl(objects: JsonObject[], max: number, structured: number): string[] {
  const serialised = objects.map((o) => JSON.stringify(scrubLoneSurrogates(o)));
  return packGroups(serialised, max, structured, 0, (group) => group.join("\n"));
}

function packGroups(
  items: string[],
  max: number,
  structured: number,
  openCost: number,
  render: (group: string[]) => string,
): string[] {
  const out: string[] = [];
  let group: string[] = [];
  let size = openCost;
  const emit = (): void => {
    if (group.length > 0) out.push(render(group));
    group = [];
    size = openCost;
  };

  for (const item of items) {
    const len = codePointLength(item);
    if (len > structured) {
      emit();
      out.push(...splitPlain(item, Math.min(structured, max)));
      continue;
    }
    if (group.length > 0 && size + len + 1 > max) emit();
    group.push(item);
    size += len + 1;
  }
  emit();
  return out;
}

/** Non-blank lines (trailing CR stripped) if there are 2+ and all are JSON objects. */
function jsonlObjects(text: string): JsonObject[] | null {
  const lines = text
    .split("\n")
    .map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l))
    .filter((l) => l.trim() !== "");
  if (lines.length < 2) return null;
  const objects: JsonObject[] = [];
  for (const line of lines) {
    if (!line.trimStart().startsWith("{")) return null;
    const parsed = tryParseJson(line);
    if (!parsed.ok || !isPlainObject(parsed.value)) return null;
    objects.push(parsed.value);
  }
  return objects;
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  // Cheap guard: only text that could be an array or object is worth parsing.
  const head = text.trimStart()[0];
  if (head !== "[" && head !== "{") return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function isPlainObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Replace lone surrogates (legal in JSON via `\ud800` escapes, illegal in
 * UTF-8 and Postgres text) in every decoded string, keys included.
 *
 * Ambiguity: §6 says "scrubbed" without naming removal or replacement. We
 * replace with U+FFFD, matching `String.prototype.toWellFormed`, so the reader
 * can still see something was there. Either choice is idempotent.
 */
function scrubLoneSurrogates(value: unknown): unknown {
  if (typeof value === "string") return value.replace(LONE_SURROGATE, "�");
  if (Array.isArray(value)) return value.map(scrubLoneSurrogates);
  if (isPlainObject(value)) {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value)) out[k.replace(LONE_SURROGATE, "�")] = scrubLoneSurrogates(v);
    return out;
  }
  return value;
}

function assertLimit(name: string, n: number): void {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`${name} must be a positive integer, got ${n}`);
}

/**
 * Chunk id (§8): escape(bank) _ escape(document) _ index, with `~` → `~7E`
 * and `_` → `~5F` inside each component. Escaping `~` first is what makes the
 * mapping injective — an escaped `_` can never be confused with a literal one.
 */
export function chunkId(bankId: string, documentId: string, index: number): string {
  if (!Number.isInteger(index) || index < 0) throw new RangeError(`chunk index must be a non-negative integer, got ${index}`);
  return `${escapeIdPart(bankId)}_${escapeIdPart(documentId)}_${index}`;
}

function escapeIdPart(s: string): string {
  return s.replace(/~/g, "~7E").replace(/_/g, "~5F");
}

/** SHA-256 of the UTF-8 bytes, lowercase hex (§7 chunk and document hashes). */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
