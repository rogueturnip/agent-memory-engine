import { Cron } from "croner";
import { z } from "zod";
import { invalidInput } from "../errors";

/**
 * When and how a mental model refreshes (spec/mental-models.md §1.2, §2;
 * operations.md §8.2). Stored as snake_case JSON on the model row.
 */

const tagMatch = z.enum(["any", "all", "any_strict", "all_strict", "exact"]);
const factType = z.enum(["world", "experience", "observation"]);
// A stored tag group must be EXACT: staleness builds SQL from it without resolving anything.
const tagGroup: z.ZodType = z.lazy(() =>
  z.union([
    z.object({ tags: z.array(z.string().min(1)).min(1), match: tagMatch.optional() }).strict(),
    z.object({ and: z.array(tagGroup).min(1) }).strict(),
    z.object({ or: z.array(tagGroup).min(1) }).strict(),
    z.object({ not: tagGroup }).strict(),
  ]),
);

const triggerSchema = z
  .object({
    mode: z.enum(["full", "delta"]).default("full"),
    refresh_after_consolidation: z.boolean().default(false),
    refresh_cron: z.string().nullable().default(null),
    full_refresh_cron: z.string().nullable().default(null),
    min_refresh_interval_seconds: z.number().int().min(0).nullable().default(null),
    budget: z.enum(["low", "mid", "high"]).nullable().default(null),
    fact_types: z.array(factType).min(1).nullable().default(null),
    exclude_mental_models: z.boolean().default(false),
    exclude_mental_model_ids: z.array(z.string()).nullable().default(null),
    tags_match: tagMatch.nullable().default(null),
    tag_groups: z.array(tagGroup).nullable().default(null),
    include_chunks: z.boolean().nullable().default(null),
    recall_max_tokens: z.number().int().min(1).nullable().default(null),
    recall_chunks_max_tokens: z.number().int().min(1).nullable().default(null),
    reflect_search_observations_max_tokens: z.number().int().min(1).nullable().default(null),
    reflect_search_observations_include_entities: z.boolean().nullable().default(null),
    response_schema: z.record(z.string(), z.unknown()).nullable().default(null),
    keep_trace: z.boolean().default(false),
    /** Internal: a scoped creator's forced read scope, AND-ed onto every refresh. */
    scope_tag_groups: z.array(tagGroup).nullable().default(null),
  })
  .strict();

export type Trigger = z.infer<typeof triggerSchema>;
export type TriggerPatch = Partial<z.input<typeof triggerSchema>>;

export const DEFAULT_TRIGGER: Trigger = triggerSchema.parse({});

/** A knowledge page is a living document, edited from observations after each consolidation (§7.2). */
export const PAGE_DEFAULT_TRIGGER: TriggerPatch = { mode: "delta", fact_types: ["observation"], exclude_mental_models: true, refresh_after_consolidation: true };

export function validCron(expr: string): boolean {
  try {
    if (expr.trim().split(/\s+/).length !== 5) return false;
    new Cron(expr, { timezone: "UTC", paused: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Merge a patch over a stored trigger (§1.2): only fields the caller set
 * change. Setting one of `refresh_cron` / `refresh_after_consolidation`
 * without the other drops the other — both at once would race.
 */
export function mergeTrigger(stored: unknown, patch: TriggerPatch | null | undefined): Trigger {
  const base = triggerSchema.safeParse(stored ?? {});
  const current: Record<string, unknown> = base.success ? { ...base.data } : { ...DEFAULT_TRIGGER };
  const p: Record<string, unknown> = { ...(patch ?? {}) };
  for (const k of ["refresh_cron", "full_refresh_cron"]) if (typeof p[k] === "string" && !(p[k] as string).trim()) p[k] = null;
  if ("refresh_cron" in p && p["refresh_cron"] && !("refresh_after_consolidation" in p)) current["refresh_after_consolidation"] = false;
  if ("refresh_after_consolidation" in p && p["refresh_after_consolidation"] === true && !("refresh_cron" in p)) current["refresh_cron"] = null;
  const parsed = triggerSchema.safeParse({ ...current, ...p });
  if (!parsed.success) throw invalidInput(`trigger: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`);
  const t = parsed.data;
  if (t.refresh_after_consolidation && t.refresh_cron) throw invalidInput("trigger: refresh_after_consolidation and refresh_cron cannot both be set");
  for (const k of ["refresh_cron", "full_refresh_cron"] as const) {
    if (t[k] && !validCron(t[k]!)) throw invalidInput(`trigger: ${k} is not a valid 5-field cron expression`);
  }
  return t;
}

/** The most recent cron boundary at or before `now`, UTC. Null for an invalid expression. */
function lastBoundary(expr: string, now: Date): Date | null {
  try {
    const c = new Cron(expr, { timezone: "UTC", paused: true });
    const prev = c.previousRuns(1, new Date(now.getTime() + 1));
    return prev[0] ?? null;
  } catch {
    return null;
  }
}

/** operations.md §8.2: the latest boundary at or before now is later than `last`, or `last` is null. */
export function firedSince(expr: string, last: Date | null, now: Date): boolean | null {
  const b = lastBoundary(expr, now);
  if (!b) return null; // invalid: the caller skips the model with a warning
  return last === null || b > last;
}

export interface CronState {
  lastRefreshedAt: Date | null;
  lastFullRefreshedAt: Date | null;
}

/** Which refresh, if any, a model's crons call for now (§8.2). */
export function cronDue(t: Trigger, s: CronState, now: Date): "full" | "plain" | null | "invalid" {
  if (t.full_refresh_cron) {
    const f = firedSince(t.full_refresh_cron, s.lastFullRefreshedAt, now);
    if (f === null) return "invalid";
    // Only when some refresh ran since the last full one — otherwise there is no drift to correct.
    if (f && (!s.lastFullRefreshedAt || !s.lastRefreshedAt || s.lastRefreshedAt > s.lastFullRefreshedAt)) return "full";
  }
  if (t.refresh_cron) {
    const p = firedSince(t.refresh_cron, s.lastRefreshedAt, now);
    if (p === null) return "invalid";
    if (p) return "plain";
  }
  return null;
}
