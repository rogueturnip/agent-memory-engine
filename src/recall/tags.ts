import { invalidInput } from "../errors";
import type { TagFilter, TagGroup, TagMatch } from "./types";

/**
 * Tag filtering (spec/recall.md §14), twice: as a parameterised SQL clause
 * and as an in-memory evaluator. The two MUST agree — the graph arm filters
 * in application code (§7.4) and chunk visibility (§12.2) does too — so both
 * are written from the same per-mode table and a parity test runs every case
 * through both.
 *
 * "Untagged" is a null or empty array. Semantics per mode, for a non-empty
 * filter list F against a row's tags T:
 *
 * | mode       | matches                 | untagged |
 * |------------|-------------------------|----------|
 * | any        | T ∩ F ≠ ∅               | included |
 * | all        | F ⊆ T                   | included |
 * | any_strict | T ∩ F ≠ ∅               | excluded |
 * | all_strict | F ⊆ T                   | excluded |
 * | exact      | T = F (⊆ both ways)     | excluded |
 *
 * An empty F means no filter, except `exact`, where it selects ONLY untagged
 * rows. Groups: `and: []` is true, `or: []` is false.
 */

const MODES: readonly TagMatch[] = ["any", "all", "any_strict", "all_strict", "exact"];

export interface SqlFragment {
  sql: string;
  params: unknown[];
}

/** Throws INVALID_INPUT on a malformed tree, an unknown mode, or a fuzzy leaf. */
export function validateTagFilter(filter: TagFilter): void {
  const hasTags = filter.tags !== undefined && filter.tags !== null && filter.tags.length > 0;
  const hasGroups = filter.tagGroups !== undefined && filter.tagGroups !== null && filter.tagGroups.length > 0;
  if (hasTags && hasGroups) throw invalidInput("tags and tag_groups are mutually exclusive");
  if (filter.tagsMatch !== undefined && !MODES.includes(filter.tagsMatch)) {
    throw invalidInput(`unknown tags_match "${String(filter.tagsMatch)}"`);
  }
  if (filter.tags) checkTags(filter.tags);
  for (const g of filter.tagGroups ?? []) validateGroup(g, 0);
}

function checkTags(tags: readonly unknown[]): void {
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== "string")) throw invalidInput("tags must be an array of strings");
}

function validateGroup(g: TagGroup, depth: number): void {
  if (depth > 32) throw invalidInput("tag_groups nested too deeply");
  if (!g || typeof g !== "object") throw invalidInput("tag group must be an object");
  const keys = Object.keys(g);
  if ("tags" in g) {
    if (keys.some((k) => k !== "tags" && k !== "match" && k !== "resolve")) throw invalidInput("unknown key in tag leaf");
    checkTags(g.tags);
    if (g.match !== undefined && !MODES.includes(g.match)) throw invalidInput(`unknown tag match "${String(g.match)}"`);
    if (g.resolve === "fuzzy") throw invalidInput("fuzzy tag resolution is not supported yet");
    if (g.resolve !== undefined && g.resolve !== "exact") throw invalidInput(`unknown tag resolve "${String(g.resolve)}"`);
    return;
  }
  if (keys.length !== 1) throw invalidInput("a tag group has exactly one of tags, and, or, not");
  if ("and" in g || "or" in g) {
    const list = "and" in g ? g.and : g.or;
    if (!Array.isArray(list)) throw invalidInput("and/or take a list of groups");
    for (const c of list) validateGroup(c, depth + 1);
    return;
  }
  if ("not" in g) {
    validateGroup(g.not, depth + 1);
    return;
  }
  throw invalidInput("a tag group has exactly one of tags, and, or, not");
}

/** True when the filter constrains anything at all. */
export function isTagFilterActive(filter: TagFilter): boolean {
  if (filter.tagGroups && filter.tagGroups.length > 0) return true;
  if (filter.tags && filter.tags.length > 0) return true;
  // `exact` with no tags = "untagged only", which IS a filter — but only when
  // the caller asked for exact explicitly with an (empty) tags list.
  return filter.tagsMatch === "exact" && Array.isArray(filter.tags);
}

// ── SQL ────────────────────────────────────────────────────────────────────

class Builder {
  readonly params: unknown[] = [];
  constructor(private readonly start: number) {}
  add(v: unknown): string {
    this.params.push(v);
    return `$${this.start + this.params.length - 1}::text[]`;
  }
}

function leafSql(col: string, tags: readonly string[], mode: TagMatch, b: Builder): string {
  const untagged = `(coalesce(cardinality(${col}), 0) = 0)`;
  if (tags.length === 0) return mode === "exact" ? untagged : "TRUE";
  const p = b.add([...tags]);
  switch (mode) {
    case "any":
      return `(coalesce(${col}, '{}') && ${p} OR ${untagged})`;
    case "all":
      return `(coalesce(${col}, '{}') @> ${p} OR ${untagged})`;
    case "any_strict":
      return `(coalesce(${col}, '{}') && ${p})`;
    case "all_strict":
      return `(coalesce(${col}, '{}') @> ${p})`;
    case "exact":
      return `(coalesce(${col}, '{}') @> ${p} AND coalesce(${col}, '{}') <@ ${p})`;
  }
}

function groupSql(col: string, g: TagGroup, b: Builder): string {
  if ("tags" in g) return leafSql(col, g.tags, g.match ?? "any_strict", b);
  if ("and" in g) return g.and.length === 0 ? "TRUE" : `(${g.and.map((c) => groupSql(col, c, b)).join(" AND ")})`;
  if ("or" in g) return g.or.length === 0 ? "FALSE" : `(${g.or.map((c) => groupSql(col, c, b)).join(" OR ")})`;
  return `(NOT ${groupSql(col, g.not, b)})`;
}

/**
 * The WHERE fragment for `filter` against array column `col` (e.g. `u.tags`),
 * with parameters numbered from `startIndex`. Always a valid boolean
 * expression; `TRUE` when nothing is filtered.
 */
export function buildTagSql(col: string, filter: TagFilter, startIndex: number): SqlFragment {
  const b = new Builder(startIndex);
  const parts: string[] = [];
  if (filter.tags !== undefined && filter.tags !== null) {
    const mode = filter.tagsMatch ?? "any";
    const s = leafSql(col, filter.tags, mode, b);
    if (s !== "TRUE") parts.push(s);
  }
  for (const g of filter.tagGroups ?? []) parts.push(groupSql(col, g, b));
  return { sql: parts.length === 0 ? "TRUE" : parts.join(" AND "), params: b.params };
}

// ── In memory ──────────────────────────────────────────────────────────────

function leafMatch(row: readonly string[], tags: readonly string[], mode: TagMatch): boolean {
  const untagged = row.length === 0;
  if (tags.length === 0) return mode === "exact" ? untagged : true;
  const set = new Set(row);
  const overlap = tags.some((t) => set.has(t));
  const contains = tags.every((t) => set.has(t));
  switch (mode) {
    case "any":
      return overlap || untagged;
    case "all":
      return contains || untagged;
    case "any_strict":
      return overlap;
    case "all_strict":
      return contains;
    case "exact": {
      const f = new Set(tags);
      return contains && row.every((t) => f.has(t));
    }
  }
}

function groupMatch(row: readonly string[], g: TagGroup): boolean {
  if ("tags" in g) return leafMatch(row, g.tags, g.match ?? "any_strict");
  if ("and" in g) return g.and.every((c) => groupMatch(row, c));
  if ("or" in g) return g.or.some((c) => groupMatch(row, c));
  return !groupMatch(row, g.not);
}

/** Same semantics as `buildTagSql`, evaluated on one row's tags. */
export function matchesTagFilter(rowTags: readonly string[] | null | undefined, filter: TagFilter): boolean {
  const row = rowTags ?? [];
  if (filter.tags !== undefined && filter.tags !== null && !leafMatch(row, filter.tags, filter.tagsMatch ?? "any")) return false;
  return (filter.tagGroups ?? []).every((g) => groupMatch(row, g));
}
