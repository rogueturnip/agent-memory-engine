import type { Agent } from "@mastra/core/agent";
import type { InlineSkill } from "@mastra/core/skills";
import type { SqlPool, Tx } from "../db";
import { withScope } from "../db";
import { Defer } from "../operations";
import { buildTagSql } from "../recall/tags";
import type { TagFilter, TagGroup } from "../recall/types";
import { extractStructured, type ReflectRequest, type ReflectResult } from "../reflect";
import { isProfileId, parseProfileReply, profileInput, profileSources, renderProfile, type Profile, type ProfileSource } from "../profile";
import { SYSTEM, type MemoryScope, type Viewer, type Visibility } from "../scope";
import type { SkillRegistry } from "../skills/registry";
import { activationText } from "../skills/registry";
import {
  applyOperations,
  documentForModel,
  fromEmitted,
  loadDocument,
  parseOperations,
  render,
  RETRACTION_OPS,
  split,
  type MentalModelDocument,
  type OpLog,
  type Operation,
  type ShapeError,
} from "./document";
import { COLS, embedModel, slimResponse, toModel, writeHistory, type MentalModel, type Row } from "./store";

/**
 * Refreshing a mental model (spec/mental-models.md §2–4).
 *
 * Two ways to bring a page up to date:
 *  - FULL: reflect writes the whole document again from the memories in scope;
 *  - DELTA: reflect gathers only what is NEW since the page's watermark, and a
 *    page-editor agent turns that into small operations on the existing
 *    document. Untouched text cannot drift.
 *
 * The page is refreshed as a viewer of exactly its own visibility:
 * a tenant-wide page is written only from what the whole tenant may see.
 *
 * When a refresh fails, nothing is written but the record of the failure:
 * the old document stays, the watermark does not move, and automatic triggers
 * pause until someone refreshes it explicitly.
 */

export interface RefreshOptions {
  /** An explicit "refresh now (full)" or a full-refresh cron tick. */
  mode?: "full";
  /** Automatic triggers park behind the minimum interval; explicit ones do not. */
  automatic?: boolean;
  /** Run the pipeline and return everything, persisting nothing. */
  dryRun?: boolean;
}

export type RefreshOutcome =
  | "content_written"
  | "content_unchanged"
  | "content_preserved_no_new_facts"
  | "refresh_failed_empty_candidate"
  | "refresh_failed_delta_not_applied"
  | "refresh_failed_structured_output"
  | "refresh_failed_error";

export interface RefreshResult {
  outcome: RefreshOutcome;
  mode: "full" | "delta";
  fallbackReason: string | null;
  reflectSkipped: string | null;
  ops: OpLog[];
  warnings: string[];
  document: MentalModelDocument | null;
  usage: { inputTokens: number; outputTokens: number };
}

export class RefreshFailed extends Error {
  constructor(
    readonly reason: string,
    readonly outcome: RefreshOutcome,
    readonly cause?: unknown,
  ) {
    super(`mental model refresh failed: ${reason}`);
    this.name = "RefreshFailed";
  }
}

export interface RefreshDeps {
  pool: SqlPool;
  scope: MemoryScope;
  reflect(viewer: Viewer, request: ReflectRequest): Promise<ReflectResult>;
  pageEditor: Agent;
  writer: Agent;
  skills: SkillRegistry;
  embed(texts: string[]): Promise<number[][]>;
  /** Resolved bank/tenant/global default for automatic refreshes; the trigger's own value wins. */
  minRefreshIntervalSeconds: number;
  /** With observations off nothing is ever "pending consolidation", so retraction must not wait for it. */
  observationsEnabled: boolean;
  now?: () => Date;
}

const MEMORY_TYPES = ["world", "experience", "observation"] as const;
const CHARS_PER_TOKEN = 4;
const tokensOf = (s: string) => Math.ceil(s.length / CHARS_PER_TOKEN);

/** The viewer who sees exactly what everyone able to read this page may see. */
function readerFor(v: Visibility): Viewer {
  if (v.level === "audience") return { userId: null, audiences: [v.audience] };
  if (v.level === "private") return { userId: v.ownerUserId, audiences: [] };
  return { userId: null, audiences: [] };
}

/** §2: which memories a refresh may read. */
function resolveScope(m: Pick<MentalModel, "tags" | "trigger">): TagFilter {
  const t = m.trigger;
  let filter: TagFilter;
  if (t.tag_groups && t.tag_groups.length) filter = { tagGroups: t.tag_groups as TagGroup[] };
  else if (m.tags.length) filter = { tags: m.tags, tagsMatch: t.tags_match ?? "all_strict" };
  else filter = { tags: null, tagsMatch: t.tags_match ?? "any" };
  if (t.scope_tag_groups && t.scope_tag_groups.length) filter = { ...filter, tagGroups: [...(filter.tagGroups ?? []), ...(t.scope_tag_groups as TagGroup[])] };
  return filter;
}

const typesOf = (m: Pick<MentalModel, "trigger">) => m.trigger.fact_types ?? [...MEMORY_TYPES];

/** Newest in-scope `updated_at` in (lower, upper], read as the page's reader. */
async function newestInScope(tx: Tx, scope: MemoryScope, m: MentalModel, bounds: { lower: Date | null; upper: Date | null }): Promise<Date | null> {
  const filter = resolveScope(m);
  const tags = buildTagSql("u.tags", filter, 6);
  const { rows } = await tx.query<{ n: Date | string | null }>(
    `SELECT max(u.updated_at) AS n FROM memory.memory_units u
      WHERE u.tenant_id = $1 AND u.bank_id = $2 AND u.fact_type = ANY ($3::text[])
        AND ($4::timestamptz IS NULL OR u.updated_at > $4) AND ($5::timestamptz IS NULL OR u.updated_at <= $5) AND ${tags.sql}`,
    [scope.tenantId, scope.bankId, typesOf(m), bounds.lower, bounds.upper, ...tags.params],
  );
  return rows[0]?.n ? new Date(rows[0].n) : null;
}

/** Cited memory ids (world/experience/observation only) from a stored `based_on`. */
function citedMemoryIds(reflectResponse: Record<string, unknown> | null): { id: string; text: string; type: string }[] {
  const b = (reflectResponse?.["based_on"] ?? []) as unknown;
  if (!Array.isArray(b)) return [];
  return b.filter(
    (e): e is { id: string; text: string; type: string } =>
      !!e && typeof e === "object" && typeof (e as { id?: unknown }).id === "string" && MEMORY_TYPES.includes((e as { type?: string }).type as never),
  );
}

async function liveIds(tx: Tx, scope: MemoryScope, ids: readonly string[]): Promise<Set<string>> {
  const valid = ids.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (!valid.length) return new Set();
  const { rows } = await tx.query<{ id: string }>(`SELECT id FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[])`, [scope.tenantId, scope.bankId, valid]);
  return new Set(rows.map((r) => r.id));
}

/** §3: is this page behind its memories? (The single-model check; refresh triggers always use it.) */
export async function isStale(pool: SqlPool, scope: MemoryScope, m: MentalModel): Promise<boolean> {
  if (!m.lastMemorySeenAt) return true;
  return withScope(pool, scope, readerFor(m.visibility), async (tx) => {
    // Cheap and exact: if nothing anywhere was written after the watermark, nothing in scope was either. Read live.
    const newest = await tx.query<{ n: Date | string | null }>(`SELECT max(updated_at) AS n FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2`, [scope.tenantId, scope.bankId]);
    const bankNewest = newest.rows[0]?.n ? new Date(newest.rows[0].n) : null;
    if (bankNewest && bankNewest > m.lastMemorySeenAt!) {
      if (await newestInScope(tx, scope, m, { lower: m.lastMemorySeenAt, upper: null })) return true;
    }
    // Retracted grounding: a fact the page cites is gone. Deletions never move the watermark; this is how they are noticed.
    const cited = citedMemoryIds(m.reflectResponse).map((c) => c.id);
    if (!cited.length) return false;
    const live = await liveIds(tx, scope, cited);
    return cited.some((id) => !live.has(id));
  });
}

const TRANSIENT = /rate limit|429|5\d\d|timeout|timed out|ECONNRESET|ETIMEDOUT|overloaded/i;

/** Preserve and fail: no content, structure, watermark, clock or source query changes — only the record. */
async function failRefresh(deps: RefreshDeps, m: MentalModel, opts: RefreshOptions, reason: string, outcome: RefreshOutcome, cause?: unknown): Promise<never> {
  const { scope } = deps;
  if (!opts.dryRun) {
    const transient = cause !== undefined && TRANSIENT.test(cause instanceof Error ? cause.message : String(cause));
    await withScope(deps.pool, scope, SYSTEM, async (tx) => {
      await tx.query(
        `UPDATE memory.memory_mental_models SET reflect_response = $4, last_refresh_failed_at = CASE WHEN $5 THEN last_refresh_failed_at ELSE now() END
          WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`,
        [scope.tenantId, scope.bankId, m.id, JSON.stringify({ ...(m.reflectResponse ?? {}), outcome, refresh_skipped: reason }), transient],
      );
      await writeHistory(tx, scope, m, { kind: "failure", reason, outcome, transient });
    });
  }
  throw new RefreshFailed(reason, outcome, cause);
}

export async function refreshMentalModel(deps: RefreshDeps, id: string, opts: RefreshOptions = {}): Promise<RefreshResult | null> {
  const { scope } = deps;
  const now = (deps.now ?? (() => new Date()))();
  // The model and the database's own clock, read together: a missing row means "refresh nothing".
  const loaded = await withScope(deps.pool, scope, SYSTEM, async (tx) => {
    const { rows } = await tx.query<Row & { cutoff: Date | string }>(`SELECT ${COLS}, now() AS cutoff FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [
      scope.tenantId,
      scope.bankId,
      id,
    ]);
    return rows[0] ? { model: toModel(rows[0]), cutoff: new Date(rows[0].cutoff) } : null;
  });
  if (!loaded) return null;
  const { model: m, cutoff } = loaded;

  // §4.3 parking: an automatic refresh inside the minimum interval waits, it does not run or fail.
  if (opts.automatic) {
    const interval = m.trigger.min_refresh_interval_seconds ?? deps.minRefreshIntervalSeconds;
    if (interval > 0 && m.lastRefreshedAt && m.lastRefreshedAt.getTime() + interval * 1000 > now.getTime()) {
      throw new Defer(new Date(m.lastRefreshedAt.getTime() + interval * 1000), "minimum refresh interval");
    }
  }

  // The profile (issue #9) is written by its own path: lines that cite memories, dated and rendered in code.
  if (isProfileId(m.id)) return refreshProfile(deps, m, cutoff, opts);

  const warnings: string[] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };
  const reader = readerFor(m.visibility);

  // §4.1 mode.
  let mode: "full" | "delta" = opts.mode ?? m.trigger.mode;
  let fallbackReason: string | null = null;
  let baseline: MentalModelDocument | null = null;
  if (mode === "delta") {
    if (!m.content.trim()) [mode, fallbackReason] = ["full", "no_baseline_content"];
    else if (m.lastRefreshedSourceQuery && m.lastRefreshedSourceQuery !== m.sourceQuery) [mode, fallbackReason] = ["full", "source_query_changed"];
    else {
      baseline = loadDocument(m.document, m.content);
      if (!baseline) [mode, fallbackReason] = ["full", "structured_doc_unreadable"];
    }
  }
  const lower = mode === "delta" ? (m.lastMemorySeenAt ?? m.lastRefreshedAt) : null;

  const fail = (reason: string, outcome: RefreshOutcome, cause?: unknown): Promise<never> => failRefresh(deps, m, opts, reason, outcome, cause);

  // §4.2 gather: the snapshot watermark, and whether there is anything to read at all.
  const { inWindow, unclamped } = await withScope(deps.pool, scope, reader, async (tx) => ({
    inWindow: await newestInScope(tx, scope, m, { lower, upper: cutoff }),
    unclamped: await newestInScope(tx, scope, m, { lower, upper: null }),
  }));
  let reflectSkipped: string | null = null;
  let reflected: ReflectResult | null = null;
  const excludeAll = m.trigger.exclude_mental_models;
  if (!unclamped) {
    // Siblings may still be a source — only for a page with nothing to lose.
    const nothingToLose = !m.content.trim() || !m.lastMemorySeenAt;
    const siblings =
      !excludeAll && nothingToLose
        ? await withScope(deps.pool, scope, reader, async (tx) =>
            (
              await tx.query(
                `SELECT 1 FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2 AND id <> $3 AND NOT (id = ANY ($4::text[])) AND coalesce(trim(content), '') <> '' LIMIT 1`,
                [scope.tenantId, scope.bankId, id, m.trigger.exclude_mental_model_ids ?? []],
              )
            ).rows.length > 0,
          )
        : false;
    if (!siblings) reflectSkipped = "no_sources_in_scope";
  }

  if (!reflectSkipped) {
    const filter = resolveScope(m);
    try {
      reflected = await deps.reflect(reader, {
        query: m.sourceQuery,
        context: refreshContext(m, mode),
        budget: m.trigger.budget ?? "mid",
        maxTokens: m.maxTokens,
        answerAsDocument: true,
        ...filter,
        types: m.trigger.fact_types,
        createdBefore: new Date(cutoff.getTime() + 1),
        ...(lower ? { createdAfter: lower } : {}),
        excludeMentalModels: excludeAll,
        excludeMentalModelIds: [id, ...(m.trigger.exclude_mental_model_ids ?? [])],
        toolDefaults: {
          ...(m.trigger.recall_max_tokens ? { recallMaxTokens: m.trigger.recall_max_tokens } : {}),
          ...(m.trigger.recall_chunks_max_tokens ? { recallMaxChunkTokens: m.trigger.recall_chunks_max_tokens } : {}),
          searchObservationsMaxTokens: m.trigger.reflect_search_observations_max_tokens ?? 5000,
        },
      });
      usage.inputTokens += reflected.usage.inputTokens;
      usage.outputTokens += reflected.usage.outputTokens;
    } catch (err) {
      const reason = err instanceof Error && /no answer|produced no answer/i.test(err.message) ? "no_answer" : "retrieval_failed";
      return fail(reason, "refresh_failed_error", err);
    }
  }

  // This run's evidence, serialised for storage.
  const evidence = reflected ? basedOnEntries(reflected) : [];
  const retrieved = reflected ? reflected.toolTrace.filter((t) => t.tool === "recall" || t.tool === "search_observations").length : 0;
  if (reflected && retrieved > 0 && evidence.length === 0) warnings.push("facts were retrieved but none were used");

  let document: MentalModelDocument | null = null;
  let ops: OpLog[] = [];
  let basedOn = evidence;
  try {
    if (mode === "full") {
      if (reflectSkipped) {
        document = null; // nothing to read: preserve
      } else {
        const emitted = reflected!.document ? fromEmitted(reflected!.document) : null;
        const doc = emitted && !("errors" in emitted) ? emitted : null;
        if (!doc || !render(doc).trim()) return await fail("empty_candidate", "refresh_failed_empty_candidate");
        document = doc;
      }
    } else {
      // §4.4 delta: retraction first (a retraction alone is reason to edit), then the edit.
      let doc = baseline!;
      const retraction = await retract(deps, m, doc, evidence, usage, warnings);
      ops = retraction.log;
      doc = retraction.document;
      basedOn = mergeBasedOn(citedMemoryIds(m.reflectResponse), evidence, retraction.pruned);
      const newFacts = evidence;
      if (newFacts.length === 0) {
        document = retraction.changed ? doc : null;
        if (!retraction.changed) reflectSkipped ??= "no_new_facts";
      } else {
        const edit = await editDocument(deps, m, doc, newFacts, usage);
        if (edit === "failed") return await fail("delta_ops_failed", "refresh_failed_delta_not_applied");
        if (edit.ops.length > 0 && edit.log.every((l) => !l.applied)) return await fail("delta_ops_all_skipped", "refresh_failed_delta_not_applied");
        if (edit.log.some((l) => !l.applied)) warnings.push(`${edit.log.filter((l) => !l.applied).length} operation(s) were skipped`);
        ops = [...ops, ...edit.log];
        document = edit.document;
      }
      if (document && tokensOf(render(document)) > m.maxTokens) warnings.push("the document is over its max_tokens budget");
    }
  } catch (err) {
    if (err instanceof RefreshFailed) throw err;
    return fail("unexpected_error", "refresh_failed_error", err);
  }

  const content = document ? render(document) : null;
  const unchanged = content !== null && content === m.content;
  const outcome: RefreshOutcome = content === null ? "content_preserved_no_new_facts" : unchanged ? "content_unchanged" : "content_written";

  // §1.2 response_schema: extracted from the FINAL stored content; failure fails the refresh.
  let structuredOutput: unknown = undefined;
  if (m.trigger.response_schema && !opts.dryRun) {
    const s = await extractStructured(deps.writer, deps.skills, content ?? m.content, m.trigger.response_schema);
    usage.inputTokens += s.usage.inputTokens;
    usage.outputTokens += s.usage.outputTokens;
    if (s.error) return fail("structured_output_failed", "refresh_failed_structured_output", new Error(s.error));
    structuredOutput = s.value;
  }

  const result: RefreshResult = { outcome, mode, fallbackReason, reflectSkipped, ops, warnings, document, usage };
  if (opts.dryRun) return result;

  const reflectResponse: Record<string, unknown> = {
    text: reflected?.text ?? null,
    based_on: basedOn,
    outcome,
    ops,
    reflect_skipped: reflectSkipped,
    delta_applied: mode === "delta" && ops.some((o) => o.applied),
    document_tokens: content ? tokensOf(content) : tokensOf(m.content),
    document_budget: m.maxTokens,
    warnings,
    ...(structuredOutput !== undefined ? { structured_output: structuredOutput } : {}),
    ...(m.trigger.keep_trace && reflected ? { trace: reflected.toolTrace.map((t) => ({ tool: t.tool, args: t.args, error: t.error ?? null })) } : {}),
  };
  const vector = content !== null && !unchanged ? await embedModel(deps.embed, m.name, content) : null;
  await withScope(deps.pool, scope, SYSTEM, async (tx) => {
    // The watermark only ever advances, and only to a row the snapshot could actually see — never now().
    const watermark = inWindow && (!m.lastMemorySeenAt || inWindow > m.lastMemorySeenAt) ? inWindow : m.lastMemorySeenAt;
    if (content !== null && !unchanged) {
      await writeHistory(tx, scope, m, { kind: "version", previous_content: m.content, previous_reflect_response: slimResponse(m.reflectResponse) });
    }
    await tx.query(
      `UPDATE memory.memory_mental_models
          SET content = coalesce($4, content), structured_content = coalesce($5::jsonb, structured_content), embedding = coalesce($6::vector, embedding),
              reflect_response = $7, last_refreshed_source_query = $8, last_memory_seen_at = $9, last_refreshed_at = now(), last_refresh_failed_at = NULL,
              last_full_refreshed_at = CASE WHEN $10 THEN now() ELSE last_full_refreshed_at END
        WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`,
      [scope.tenantId, scope.bankId, id, content, document ? JSON.stringify(document) : null, vector, JSON.stringify(reflectResponse), m.sourceQuery, watermark, mode === "full"],
    );
  });
  return result;
}

// ── the profile (issue #9) ───────────────────────────────────────────────

/** About 6000 tokens of the person's memories, newest first. */
const PROFILE_INPUT_CHARS = 24_000;

/**
 * A profile refresh: the person's own memories (as the page's reader), one
 * call to the profile writer for lines that cite them, then code checks the
 * citations, dates each line and renders the text. Always a full rewrite: the
 * profile is small, and a line is only as current as the memories under it.
 */
async function refreshProfile(deps: RefreshDeps, m: MentalModel, cutoff: Date, opts: RefreshOptions): Promise<RefreshResult> {
  const { scope } = deps;
  const usage = { inputTokens: 0, outputTokens: 0 };
  const warnings: string[] = [];
  const reader = readerFor(m.visibility);
  const { sources, inWindow } = await withScope(deps.pool, scope, reader, async (tx) => ({
    sources: await profileSources(tx, scope, { before: cutoff, maxChars: PROFILE_INPUT_CHARS }),
    inWindow: await newestInScope(tx, scope, m, { lower: null, upper: cutoff }),
  }));

  let profile: Profile | null = null;
  let reflectSkipped: string | null = null;
  if (!sources.length) reflectSkipped = "no_sources_in_scope";
  else {
    try {
      profile = await writeProfile(deps, sources, (deps.now ?? (() => new Date()))(), usage);
    } catch (err) {
      return failRefresh(deps, m, opts, "profile_writer_failed", "refresh_failed_error", err);
    }
    if (!profile) return failRefresh(deps, m, opts, "profile_reply_unreadable", "refresh_failed_empty_candidate");
    if (!profile.lasting.length && !profile.current.length) return failRefresh(deps, m, opts, "empty_candidate", "refresh_failed_empty_candidate");
  }

  const rendered = profile ? renderProfile(profile) : null;
  const document = rendered !== null ? split(rendered) : null;
  const content = document ? render(document) : null;
  const unchanged = content !== null && content === m.content;
  const outcome: RefreshOutcome = content === null ? "content_preserved_no_new_facts" : unchanged ? "content_unchanged" : "content_written";
  const result: RefreshResult = { outcome, mode: "full", fallbackReason: null, reflectSkipped, ops: [], warnings, document, usage };
  if (opts.dryRun) return result;

  const cited = new Set(profile ? [...profile.lasting, ...profile.current].flatMap((l) => l.cites) : []);
  const basedOn = sources.filter((s) => cited.has(s.id)).map((s) => ({ id: s.id, text: s.text, type: s.type, context: null }));
  const reflectResponse: Record<string, unknown> = profile
    ? { text: null, based_on: basedOn, profile, outcome, ops: [], reflect_skipped: null, delta_applied: false, document_tokens: tokensOf(content!), document_budget: m.maxTokens, warnings }
    : { ...(m.reflectResponse ?? {}), outcome, reflect_skipped: reflectSkipped, warnings };
  const vector = content !== null && !unchanged ? await embedModel(deps.embed, m.name, content) : null;
  await withScope(deps.pool, scope, SYSTEM, async (tx) => {
    const watermark = inWindow && (!m.lastMemorySeenAt || inWindow > m.lastMemorySeenAt) ? inWindow : m.lastMemorySeenAt;
    if (content !== null && !unchanged) {
      await writeHistory(tx, scope, m, { kind: "version", previous_content: m.content, previous_reflect_response: slimResponse(m.reflectResponse) });
    }
    await tx.query(
      `UPDATE memory.memory_mental_models
          SET content = coalesce($4, content), structured_content = coalesce($5::jsonb, structured_content), embedding = coalesce($6::vector, embedding),
              reflect_response = $7, last_refreshed_source_query = $8, last_memory_seen_at = $9, last_refreshed_at = now(), last_refresh_failed_at = NULL,
              last_full_refreshed_at = now()
        WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`,
      [scope.tenantId, scope.bankId, m.id, content, document ? JSON.stringify(document) : null, vector, JSON.stringify(reflectResponse), m.sourceQuery, watermark],
    );
  });
  return result;
}

/** One call to the profile writer, with one corrective retry when the reply is not the expected JSON. */
async function writeProfile(deps: RefreshDeps, sources: readonly ProfileSource[], today: Date, usage: { inputTokens: number; outputTokens: number }): Promise<Profile | null> {
  const messages: { role: "system" | "user" | "assistant"; content: string }[] = [
    ...deps.skills.resolve("profiler").preactivated.map((s) => ({ role: "system" as const, content: activationText(s) })),
    { role: "user", content: profileInput(sources, today) },
  ];
  for (let attempt = 0; attempt < 2; attempt++) {
    const out = await deps.writer.generate(messages as never, { modelSettings: { temperature: 0, maxRetries: 1 } } as never);
    const u = (out as { totalUsage?: { inputTokens?: number; outputTokens?: number } }).totalUsage;
    usage.inputTokens += u?.inputTokens ?? 0;
    usage.outputTokens += u?.outputTokens ?? 0;
    const raw = (out as { text?: string }).text ?? "";
    const parsed = parseProfileReply(raw, sources);
    if (parsed) return parsed;
    messages.push(
      { role: "assistant", content: raw },
      { role: "user", content: 'Your reply could not be read. Reply again with one JSON object {"lasting": [{"text": "...", "cites": ["m1"]}], "current": [...]} and nothing else.' },
    );
  }
  return null;
}

function refreshContext(m: MentalModel, mode: "full" | "delta"): string {
  const common = `You are writing the knowledge page "${m.name}". Include only what answers its topic, and keep concrete examples.`;
  return mode === "full"
    ? `${common} For every value that changes over time, say since when it has held and keep its dated history, so later facts can be placed.`
    : `${common} You are reading only what is NEW since the page was last written. Report it as dated events. Never call anything current, latest or still true — this batch is partial and may be older than the page.`;
}

function basedOnEntries(r: ReflectResult): { id: string; text: string; type: string; context: string | null }[] {
  return [...r.basedOn.world, ...r.basedOn.experience, ...r.basedOn.observation].map((u) => ({ id: u.id, text: u.text, type: u.type, context: null }));
}

/** Delta `based_on` accumulates: previous entries carried forward, de-duplicated, minus what a completed retraction pruned. */
function mergeBasedOn(previous: readonly { id: string; text: string; type: string }[], current: readonly { id: string; text: string; type: string; context: string | null }[], pruned: ReadonlySet<string>) {
  const out = new Map<string, { id: string; text: string; type: string; context: string | null }>();
  for (const e of [...previous.map((p) => ({ ...p, context: null })), ...current]) if (!pruned.has(e.id)) out.set(e.id, e);
  return [...out.values()];
}

// ── §4.6 retraction ──────────────────────────────────────────────────────

async function retract(
  deps: RefreshDeps,
  m: MentalModel,
  doc: MentalModelDocument,
  evidence: readonly { id: string; text: string; type: string }[],
  usage: { inputTokens: number; outputTokens: number },
  warnings: string[],
): Promise<{ document: MentalModelDocument; log: OpLog[]; changed: boolean; pruned: Set<string> }> {
  const none = { document: doc, log: [] as OpLog[], changed: false, pruned: new Set<string>() };
  const cited = citedMemoryIds(m.reflectResponse);
  if (!cited.length) return none;
  const { live, pending } = await withScope(deps.pool, deps.scope, SYSTEM, async (tx) => ({
    live: await liveIds(tx, deps.scope, cited.map((c) => c.id)),
    pending:
      deps.observationsEnabled &&
      (await tx.query(`SELECT 1 FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND consolidated_at IS NULL AND consolidation_failed_at IS NULL AND fact_type IN ('world', 'experience') LIMIT 1`, [deps.scope.tenantId, deps.scope.bankId])).rows.length > 0,
  }));
  const retracted = cited.filter((c) => !live.has(c.id));
  if (!retracted.length) return none;
  if (retracted.length === cited.length) {
    // Every citation broke at once: a re-created bank, not a retraction. Prune the links, never the prose.
    warnings.push("every cited fact is missing — provenance was pruned and the text kept");
    return { ...none, pruned: new Set(retracted.map((r) => r.id)) };
  }
  if (pending) {
    // A re-ingest may be mid-way: unsaying now could delete true content nothing would notice again.
    warnings.push("retraction deferred: facts are pending consolidation");
    return none;
  }
  const input =
    `## Topic\n${m.sourceQuery}\n\n## Current document\n${documentForModel(doc)}\n\n` +
    `## Retracted facts (no longer true or no longer on record)\n${retracted.map((r) => `- (${r.type}) ${r.text}`).join("\n")}\n\n` +
    `## Still-supported facts\n${evidence.map((e) => `- (${e.type}) ${e.text}`).join("\n") || "(none in this run)"}\n\n` +
    `## Output budget\nAbout ${Math.max(2048, Math.round(1.5 * m.maxTokens))} tokens.`;
  const reply = await askForOps(deps, deps.skills.resolve("page-editor", { pass: "retraction" }).preactivated, input, RETRACTION_OPS, usage, null);
  if (reply === "failed") {
    warnings.push("retraction pass failed; its citations were kept");
    return none;
  }
  const applied = applyOperations(doc, reply);
  return { document: applied.document, log: applied.log, changed: render(applied.document) !== render(doc), pruned: new Set(retracted.map((r) => r.id)) };
}

// ── §4.4 the delta edit ──────────────────────────────────────────────────

async function editDocument(
  deps: RefreshDeps,
  m: MentalModel,
  doc: MentalModelDocument,
  facts: readonly { id: string; text: string; type: string }[],
  usage: { inputTokens: number; outputTokens: number },
): Promise<{ document: MentalModelDocument; log: OpLog[]; ops: Operation[] } | "failed"> {
  const size = tokensOf(render(doc));
  const flag = size >= m.maxTokens ? " — EXCEEDED: reclaim space" : size >= 0.8 * m.maxTokens ? " — near the limit: prefer replacing stale blocks" : "";
  const input =
    `## Topic\n${m.sourceQuery}\n\n## Current document\n${documentForModel(doc)}\n\n` +
    `## New facts since the last refresh\n${facts.map((f) => `- [${f.type} ${f.id}] ${f.text}`).join("\n")}\n\n` +
    `## Budgets\nOutput: about ${Math.max(2048, Math.round(1.5 * m.maxTokens))} tokens. Document: ${size} of ${m.maxTokens} tokens${flag}.`;
  const ops = await askForOps(deps, deps.skills.resolve("page-editor", { pass: "edit" }).preactivated, input, undefined, usage, doc);
  if (ops === "failed") return "failed";
  const applied = applyOperations(doc, ops);
  return { ...applied, ops };
}

/**
 * One call for operations, with exactly ONE corrective retry (§5.6): on a
 * shape failure, or — for the edit pass — on references the document lacks.
 * The retry appends to the same conversation so the prefix stays identical.
 */
async function askForOps(
  deps: RefreshDeps,
  skills: readonly InlineSkill[],
  input: string,
  allowed: ReadonlySet<Operation["op"]> | undefined,
  usage: { inputTokens: number; outputTokens: number },
  referenceDoc: MentalModelDocument | null,
): Promise<Operation[] | "failed"> {
  const messages: { role: "system" | "user" | "assistant"; content: string }[] = [
    ...skills.map((s) => ({ role: "system" as const, content: activationText(s) })),
    { role: "user", content: input },
  ];
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw: string;
    try {
      const out = await deps.pageEditor.generate(messages as never, { modelSettings: { temperature: 0, maxRetries: 1 } } as never);
      const u = (out as { totalUsage?: { inputTokens?: number; outputTokens?: number } }).totalUsage;
      usage.inputTokens += u?.inputTokens ?? 0;
      usage.outputTokens += u?.outputTokens ?? 0;
      raw = (out as { text?: string }).text ?? "";
    } catch {
      return "failed";
    }
    const parsed = parseOperations(raw, allowed);
    if ("ops" in parsed) {
      if (!referenceDoc || attempt === 1) return parsed.ops;
      const bad = applyOperations(referenceDoc, parsed.ops).log.filter((l) => !l.applied && /^unknown (section_id|block_id)|belongs to section/.test(l.reason ?? ""));
      if (!bad.length) return parsed.ops;
      messages.push({ role: "assistant", content: raw }, { role: "user", content: referenceCorrection(referenceDoc, parsed.ops, bad) });
      continue;
    }
    if (attempt === 1) return "failed";
    messages.push({ role: "assistant", content: raw }, { role: "user", content: shapeCorrection(parsed.errors) });
  }
  return "failed";
}

function shapeCorrection(errors: readonly ShapeError[]): string {
  return (
    "Your reply could not be used. Each problem:\n" +
    errors.map((e) => `- op ${e.index}: ${e.error} — sent: ${e.op}`).join("\n") +
    '\n\nReply again with the COMPLETE list, as one JSON object {"operations": [...]}.'
  );
}

function referenceCorrection(doc: MentalModelDocument, ops: readonly Operation[], bad: readonly OpLog[]): string {
  const named = new Set(bad.map((b) => (ops[b.index] as { section_id?: string }).section_id).filter((s): s is string => !!s));
  const blocks = doc.sections
    .filter((s) => named.has(s.id))
    .map((s) => `- ${s.id}: ${s.blocks.map((b) => `${b.id} "${b.text.slice(0, 80)}"`).join("; ")}`)
    .join("\n");
  return (
    `Some operations name ids the document does not have:\n${bad.map((b) => `- op ${b.index}: ${b.reason}`).join("\n")}\n\n` +
    `The document's section ids: ${doc.sections.map((s) => s.id).join(", ")}\n${blocks ? `Blocks of the sections you named:\n${blocks}\n` : ""}` +
    '\nReply again with the COMPLETE list, as one JSON object {"operations": [...]}, using only these ids.'
  );
}
