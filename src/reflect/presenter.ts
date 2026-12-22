/**
 * What the reflect model sees, and how its words are mapped back (spec/reflect.md §8).
 *
 * Real ids are UUIDs: long, easy to miscopy, and meaningless to a model. Every
 * id shown to the model becomes a short alias — `f3` for a fact, `o2` for an
 * observation, `p1` for a page, `c4` for a chunk — and every alias the model
 * writes back (in a tool argument, an answer, a citation) is mapped to the
 * real id. Anything that LOOKS like an id but was never shown is scrubbed, so
 * the caller can never receive an id the model invented.
 */

export type IdKind = "fact" | "observation" | "page" | "chunk";
const PREFIX: Record<IdKind, string> = { fact: "f", observation: "o", page: "p", chunk: "c" };

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
export const UNVERIFIED_ID = "[unverified id]";

export class Presenter {
  private readonly toAlias = new Map<string, string>();
  private readonly toId = new Map<string, string>();
  private readonly kindOf = new Map<string, IdKind>();
  private readonly counters: Record<IdKind, number> = { fact: 0, observation: 0, page: 0, chunk: 0 };
  /** Every UUID the model has been shown, anywhere. */
  private readonly seen = new Set<string>();
  /** "list:id:full|snippet" already rendered once. */
  private readonly shown = new Set<string>();

  alias(kind: IdKind, id: string): string {
    const existing = this.toAlias.get(id);
    if (existing) return existing;
    const a = `${PREFIX[kind]}${++this.counters[kind]}`;
    this.toAlias.set(id, a);
    this.toId.set(a, id);
    this.kindOf.set(id, kind);
    this.see(id);
    return a;
  }

  /** Record every UUID in text the model is given (the prompt, the question, directives, raw tool output). */
  see(text: string): void {
    for (const m of text.matchAll(UUID)) this.seen.add(m[0].toLowerCase());
  }

  /** An alias (exact whole value) → its real id; anything else is returned unchanged. */
  resolve(value: string): string {
    return this.toId.get(value.trim()) ?? value;
  }

  /** Map aliases inside a tool argument value: exact whole strings only, recursively; `query` and `reason` are never touched. */
  resolveArgs<T>(value: T, key?: string): T {
    if (key === "query" || key === "reason") return value;
    if (typeof value === "string") return this.resolve(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.resolveArgs(v)) as T;
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, this.resolveArgs(v, k)])) as T;
    }
    return value;
  }

  /** Swap aliases written in prose for real ids, then scrub any UUID the model never saw. */
  resolveProse(text: string): string {
    const swapped = text.replace(/\b([fopc])(\d+)\b/g, (whole) => this.toId.get(whole) ?? whole);
    return this.scrub(swapped);
  }

  /**
   * The answer with no ids in it, for a person to read: every alias this
   * presenter issued and every UUID (bare or inside a chunk id) is removed, with
   * the words that only named it ("memory", "see", "chunk") and any bracket it
   * leaves holding nothing else. Aliases it never issued are ordinary words
   * ("room p7"). The ids stay available in `basedOn`.
   */
  stripIds(text: string): string {
    const token = (t: string) => this.toId.has(t) || /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(t);
    const TOKEN = /[\w.-]*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[\w.-]*|\b[fopc]\d+\b/gi;
    const NAMING = /^(?:see|cf\.?|and|memor(?:y|ies)|chunks?|observations?|facts?|pages?|ids?|sources?|from)$/i;
    const bracketed = text.replace(/\s*([([])([^()[\]]*)([)\]])/g, (whole, open: string, inner: string, close: string) => {
      const ids = [...inner.matchAll(TOKEN)].filter((m) => token(m[0]));
      if (!ids.length) return whole;
      const rest = inner.replace(TOKEN, (t) => (token(t) ? "" : t));
      const words = rest.split(/[\s,;:]+/).filter(Boolean);
      if (words.every((w) => NAMING.test(w))) return "";
      const kept = rest
        .replace(/\b(?:memor(?:y|ies)|chunks?|observations?|facts?|pages?|ids?)\b\s*(?=[,;]|$)/gi, "")
        .replace(/(?:\s*[,;])+\s*(?=[,;]|$)/g, "")
        .replace(/^[\s,;:]+|[\s,;:]+$/g, "");
      return `${whole.match(/^\s*/)![0]}${open}${kept}${close}`;
    });
    const NAMED = /(?:\s*[,;])?(?:\s+(?:see|cf\.?))?(?:\s+(?:memor(?:y|ies)|chunks?|observations?|facts?|pages?|ids?))?\s*/;
    return bracketed
      .replace(new RegExp(`${NAMED.source}(${TOKEN.source})`, "gi"), (whole, t: string) => (token(t) ? "" : whole))
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\s+([.,;:!?])/g, "$1");
  }

  scrub(text: string): string {
    return text.replace(UUID, (m) => (this.seen.has(m.toLowerCase()) ? m : UNVERIFIED_ID));
  }

  kind(id: string): IdKind | undefined {
    return this.kindOf.get(id);
  }

  /** True the first time an item is rendered in this list with this completeness; false after. */
  firstShowing(list: string, id: string, full: boolean): boolean {
    const key = `${list}:${id}:${full ? "full" : "snippet"}`;
    if (this.shown.has(key)) return false;
    this.shown.add(key);
    return true;
  }
}

/** Minute precision, UTC (§8). */
export function shortTime(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  const d = typeof v === "string" ? new Date(v) : v;
  return Number.isNaN(d.getTime()) ? null : `${d.toISOString().slice(0, 16)}Z`;
}

/** Drop null, undefined, empty strings, empty arrays and empty objects (§2 "nulls and empty fields pruned"). */
export function prune<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => {
      if (v === null || v === undefined || v === "") return false;
      if (Array.isArray(v)) return v.length > 0;
      if (typeof v === "object") return Object.keys(v as object).length > 0;
      return true;
    }),
  ) as Partial<T>;
}
