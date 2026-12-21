import type { SqlPool } from "../db";
import { withDiscovery, withScope } from "../db";
import { notFound } from "../errors";
import type { OperationsQueue } from "../operations";
import { SYSTEM, type MemoryScope } from "../scope";
import { isStale } from "./refresh";
import { COLS, isPaused, toModel, type MentalModel, type Row } from "./store";
import { cronDue, mergeTrigger } from "./trigger";

/**
 * When mental models refresh (spec/mental-models.md §4.8, operations.md §8.2):
 * explicitly, after a consolidation that could have touched them, and on cron.
 * Every refresh of one model shares a serialization key, so they never overlap.
 */

export const REFRESH_KIND = "mental_model_refresh";
const keyFor = (id: string) => `mental_model:${id}`;

export interface RefreshPayload {
  mentalModelId: string;
  mode?: "full";
  automatic?: boolean;
}

export interface SubmitOptions {
  mode?: "full";
  /** After-consolidation and cron: park behind the minimum interval, and never run a paused model. */
  automatic?: boolean;
  /** Do nothing if a refresh for this model is already pending or running. */
  skipIfInFlight?: boolean;
}

export type SubmitResult = { status: "queued" | "deduplicated" | "in_flight"; id: string } | { status: "paused" };

async function loadModel(pool: SqlPool, scope: MemoryScope, id: string): Promise<MentalModel | null> {
  return withScope(pool, scope, SYSTEM, async (tx) => {
    const { rows } = await tx.query<Row>(`SELECT ${COLS} FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [scope.tenantId, scope.bankId, id]);
    return rows[0] ? toModel(rows[0]) : null;
  });
}

/**
 * Submit a refresh. An explicit one dedupes only against a PENDING refresh —
 * upgrading it to full when asked, and releasing it from any minimum-interval
 * park it was waiting behind.
 */
export async function submitRefresh(queue: OperationsQueue, pool: SqlPool, scope: MemoryScope, id: string, opts: SubmitOptions = {}): Promise<SubmitResult> {
  const m = await loadModel(pool, scope, id);
  if (!m) throw notFound("mental model not found");
  if (opts.automatic && isPaused(m)) return { status: "paused" };
  const key = keyFor(id);
  const out = await withScope(pool, scope, SYSTEM, async (tx) => {
    const { rows } = await tx.query<{ id: string; status: string; payload: RefreshPayload | null }>(
      `SELECT id, status, payload FROM memory.memory_operations WHERE tenant_id = $1 AND bank_id = $2 AND kind = $3 AND serialization_key = $4
         AND status IN ('pending', 'processing') ORDER BY created_at FOR UPDATE`,
      [scope.tenantId, scope.bankId, REFRESH_KIND, key],
    );
    if (opts.skipIfInFlight && rows.length) return { status: "in_flight" as const, id: rows[0]!.id, deliver: false };
    const pending = rows.find((r) => r.status === "pending" && r.payload);
    if (pending) {
      const p = { ...pending.payload! };
      let release = false;
      if (opts.mode === "full") p.mode = "full";
      if (!opts.automatic && p.automatic) {
        p.automatic = false;
        release = true;
      }
      await tx.query(
        `UPDATE memory.memory_operations SET payload = $3, next_retry_at = CASE WHEN $4 THEN NULL ELSE next_retry_at END, updated_at = now() WHERE tenant_id = $1 AND id = $2`,
        [scope.tenantId, pending.id, JSON.stringify(p), release],
      );
      return { status: "deduplicated" as const, id: pending.id, deliver: release };
    }
    const payload: RefreshPayload = { mentalModelId: id, ...(opts.mode ? { mode: opts.mode } : {}), automatic: opts.automatic === true };
    const inserted = await queue.insert(tx, scope, { kind: REFRESH_KIND, payload, serializationKey: key });
    return { status: "queued" as const, id: inserted.id, deliver: true };
  });
  if (out.deliver) await queue.deliver({ id: out.id, kind: REFRESH_KIND });
  return { status: out.status, id: out.id };
}

/**
 * §4.8 after consolidation: models that auto-refresh and whose scope could
 * include what was consolidated, if they are actually stale. Fired once, on
 * the round that drained the backlog.
 */
export async function refreshAfterConsolidation(
  queue: OperationsQueue,
  pool: SqlPool,
  scope: MemoryScope,
  touched: { tags: readonly string[]; untagged: boolean },
): Promise<string[]> {
  const models = await withScope(pool, scope, SYSTEM, async (tx) =>
    (await tx.query<Row>(`SELECT ${COLS} FROM memory.memory_mental_models WHERE tenant_id = $1 AND bank_id = $2 AND (trigger->>'refresh_after_consolidation')::boolean`, [scope.tenantId, scope.bankId])).rows.map(toModel),
  );
  const submitted: string[] = [];
  for (const m of models) {
    if (isPaused(m)) continue;
    const scoped = (m.trigger.tag_groups?.length ?? 0) > 0;
    const candidate = m.tags.length === 0 || scoped || m.tags.some((t) => touched.tags.includes(t));
    if (!candidate) continue;
    if (!(await isStale(pool, scope, m))) continue;
    const r = await submitRefresh(queue, pool, scope, m.id, { automatic: true, skipIfInFlight: true });
    if (r.status === "queued") submitted.push(m.id);
  }
  return submitted;
}

/** operations.md §8.2: the cron sweep, across tenants. */
export async function cronTick(
  queue: OperationsQueue,
  pool: SqlPool,
  opts: { maxRows?: number; now?: Date; warn?: (obj: Record<string, unknown>, msg: string) => void },
): Promise<{ queued: number }> {
  const now = opts.now ?? new Date();
  const rows = await withDiscovery(pool, async (tx) =>
    (
      await tx.query<{ tenant_id: string; bank_id: string; id: string; trigger: unknown; last_refreshed_at: Date | string | null; last_full_refreshed_at: Date | string | null; last_refresh_failed_at: Date | string | null }>(
        `SELECT * FROM memory.mental_model_cron_candidates($1)`,
        [opts.maxRows ?? 500],
      )
    ).rows,
  );
  let queued = 0;
  for (const r of rows) {
    const scope = { tenantId: r.tenant_id, bankId: r.bank_id };
    let trigger;
    try {
      trigger = mergeTrigger(r.trigger, {});
    } catch {
      opts.warn?.({ tenantId: r.tenant_id, mentalModelId: r.id }, "mental model has an unreadable trigger; skipped by the cron sweep");
      continue;
    }
    const lastRefreshedAt = r.last_refreshed_at ? new Date(r.last_refreshed_at) : null;
    const lastFailed = r.last_refresh_failed_at ? new Date(r.last_refresh_failed_at) : null;
    if (lastFailed && (!lastRefreshedAt || lastFailed > lastRefreshedAt)) continue; // paused
    const due = cronDue(trigger, { lastRefreshedAt, lastFullRefreshedAt: r.last_full_refreshed_at ? new Date(r.last_full_refreshed_at) : null }, now);
    if (due === "invalid") {
      opts.warn?.({ tenantId: r.tenant_id, mentalModelId: r.id }, "mental model has an invalid cron; skipped");
      continue;
    }
    if (!due) continue;
    try {
      if (due === "plain") {
        const m = await loadModel(pool, scope, r.id);
        if (!m || !(await isStale(pool, scope, m))) continue; // a plain cron run skips a fresh page; a full one never does
      }
      const out = await submitRefresh(queue, pool, scope, r.id, { automatic: true, skipIfInFlight: true, ...(due === "full" ? { mode: "full" as const } : {}) });
      if (out.status === "queued") queued++;
    } catch (err) {
      opts.warn?.({ err, tenantId: r.tenant_id, mentalModelId: r.id }, "could not queue a scheduled mental-model refresh");
    }
  }
  return { queued };
}
