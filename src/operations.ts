import type { SqlPool, Tx } from "./db";
import { withDiscovery, withScope } from "./db";
import { conflict, invalidInput, notFound } from "./errors";
import { uuidv7 } from "./ids";
import { SYSTEM, type MemoryScope } from "./scope";

/**
 * The operations queue (spec/operations.md).
 *
 * Nothing polls. The engine writes a row, then asks the HOST to deliver its id
 * (`jobs.enqueue`); the host later calls `run(id)`. A host may deliver through
 * a job queue or a background task; tests deliver in-process. Everything that makes the
 * queue correct — serialization, retry/defer, sticky cancel, the lease that
 * stops a late run from overwriting a newer one, batch rollup — lives in the
 * table and in this file, so it holds whatever the transport does (duplicate,
 * late or lost deliveries included: `sweep` re-sends what was lost).
 */

export type OperationStatus = "pending" | "processing" | "completed" | "failed" | "cancelled";

/** Kinds whose runs must not overlap within one bank (they would redo each other's work). */
const PER_BANK_KINDS = new Set(["consolidation", "graph_maintenance"]);

export interface Operation {
  id: string;
  tenantId: string;
  bankId: string;
  kind: string;
  status: OperationStatus;
  payload: unknown;
  resultMetadata: Record<string, unknown>;
  parentId: string | null;
  serializationKey: string | null;
  retryCount: number;
  nextRetryAt: Date | null;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
}

export interface EnqueueMessage {
  id: string;
  kind: string;
  /** Earliest delivery time, when the op was scheduled for later (retry, defer). Transports may honour it or not. */
  notBefore?: Date;
}

export interface JobTransport {
  enqueue(msg: EnqueueMessage): Promise<void>;
}

/** What a handler is given for one run. */
export interface RunContext {
  op: Operation;
  scope: MemoryScope;
  /** Epoch ms by which the handler should have returned; it re-queues itself rather than overrun. */
  deadlineAt: number;
  /** False once the op has been cancelled (or its bank deleted). Check at natural checkpoints. A failed read reports alive. */
  isAlive(): Promise<boolean>;
  /** Record progress; merged into `result_metadata` (sibling keys survive). */
  progress(patch: Record<string, unknown>): Promise<void>;
}

export type OperationHandler = (ctx: RunContext) => Promise<Record<string, unknown> | void>;

/** Ask for another attempt at `at`. Counts against the retry budget. */
export class RetryAt extends Error {
  constructor(
    readonly at: Date,
    message: string,
  ) {
    super(message);
    this.name = "RetryAt";
  }
}

/** "Not yet" — reschedule without consuming a retry or recording an error. */
export class Defer extends Error {
  constructor(
    readonly at: Date,
    readonly reason: string,
    readonly metadata: Record<string, unknown> = {},
  ) {
    super(reason);
    this.name = "Defer";
  }
}

/** Fail now, whatever the retry budget: retrying cannot help. */
export class NonRetryable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonRetryable";
  }
}

export type RunResult =
  | "completed"
  | "failed"
  | "retry"
  | "deferred"
  | "cancelled"
  /** Not pending (already ran, running elsewhere, or gone): a duplicate delivery. Nothing executed. */
  | "skipped"
  /** Pending but not claimable yet (serialization, a future retry time, or another run holds the row lock). */
  | "blocked";

export interface QueueOptions {
  pool: SqlPool;
  jobs: JobTransport;
  handlers: Readonly<Record<string, OperationHandler>>;
  /** Attempts after the first, for every kind but consolidation. Default 3. */
  maxRetries?: number;
  /** Fixed backoff between attempts for every kind but consolidation. Default 60 000. */
  retryBackoffMs?: number;
  logger?: QueueLogger;
  /**
   * Kinds whose payload is erased once they finish (completed or failed).
   * A queued retain carries the raw conversation — possibly someone's private
   * words — and the facts it produced are the durable record, so the copy in
   * the queue is not kept around.
   */
  scrubPayloadKinds?: readonly string[];
}

export interface QueueLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

const noopLogger: QueueLogger = { warn: () => undefined, error: () => undefined };

const ERROR_CAP = 5000;
const COLS = `id, tenant_id, bank_id, kind, status, payload, result_metadata, parent_id, serialization_key,
  retry_count, next_retry_at, error_message, created_at, updated_at, completed_at`;

interface OpRow {
  id: string;
  tenant_id: string;
  bank_id: string;
  kind: string;
  status: OperationStatus;
  payload: unknown;
  result_metadata: Record<string, unknown> | null;
  parent_id: string | null;
  serialization_key: string | null;
  retry_count: number;
  next_retry_at: Date | string | null;
  error_message: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  completed_at: Date | string | null;
}

const toDate = (v: Date | string | null): Date | null => (v === null ? null : new Date(v));

function toOperation(r: OpRow): Operation {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    bankId: r.bank_id,
    kind: r.kind,
    status: r.status,
    payload: r.payload,
    resultMetadata: r.result_metadata ?? {},
    parentId: r.parent_id,
    serializationKey: r.serialization_key,
    retryCount: r.retry_count,
    nextRetryAt: toDate(r.next_retry_at),
    errorMessage: r.error_message,
    createdAt: new Date(r.created_at),
    updatedAt: new Date(r.updated_at),
    completedAt: toDate(r.completed_at),
  };
}

/**
 * The claim predicate for one candidate row `o`: due, executable, and not
 * blocked by a serialized peer. A peer blocks if it is running, or if it is
 * an executable, due, pending row strictly older by (created_at, id) — so the
 * oldest pending peer always wins and a row can never block itself.
 */
const CLAIMABLE = `
  o.status = 'pending' AND o.payload IS NOT NULL
  AND (o.next_retry_at IS NULL OR o.next_retry_at <= now())
  AND NOT EXISTS (
    SELECT 1 FROM memory.memory_operations p
     WHERE p.tenant_id = o.tenant_id AND p.bank_id = o.bank_id AND p.kind = o.kind AND p.id <> o.id
       AND ( o.kind = ANY ($2::text[])
             OR (o.serialization_key IS NOT NULL AND p.serialization_key = o.serialization_key) )
       AND ( p.status = 'processing'
             OR (p.status = 'pending' AND p.payload IS NOT NULL
                 AND (p.next_retry_at IS NULL OR p.next_retry_at <= now())
                 AND (p.created_at, p.id) < (o.created_at, o.id)) )
  )`;

const PER_BANK = [...PER_BANK_KINDS];

export interface SubmitInput {
  kind: string;
  payload: unknown;
  /** Runs sharing a key (within bank and kind) never overlap and run oldest-first. */
  serializationKey?: string | null;
  /**
   * Skip the insert when an equivalent op already exists in these statuses.
   * Equivalent = same bank and kind, and the same serialization key when one is given.
   */
  dedupe?: { statuses: readonly ("pending" | "processing")[] };
  /** Caller-chosen id; resubmitting the same id returns the existing op. */
  id?: string;
}

export interface Submitted {
  id: string;
  deduplicated: boolean;
}

export class OperationsQueue {
  private readonly pool: SqlPool;
  private readonly jobs: JobTransport;
  private readonly handlers: Readonly<Record<string, OperationHandler>>;
  private readonly maxRetries: number;
  private readonly retryBackoffMs: number;
  private readonly log: QueueLogger;
  private readonly scrub: readonly string[];

  constructor(opts: QueueOptions) {
    this.scrub = opts.scrubPayloadKinds ?? [];
    this.pool = opts.pool;
    this.jobs = opts.jobs;
    this.handlers = opts.handlers;
    this.maxRetries = opts.maxRetries ?? 3;
    this.retryBackoffMs = opts.retryBackoffMs ?? 60_000;
    this.log = opts.logger ?? noopLogger;
  }

  // ── Submission ───────────────────────────────────────────────────────────

  /**
   * Insert one executable op inside `tx` (the caller's transaction, so the op
   * commits with the write that caused it). Returns the id to enqueue — the
   * caller enqueues AFTER commit via `deliver`, never before (a message for a
   * row that might still roll back is a message for nothing).
   */
  async insert(tx: Tx, scope: MemoryScope, input: SubmitInput): Promise<Submitted> {
    if (!input.kind) throw invalidInput("operation kind is required");
    if (input.payload === null || input.payload === undefined) {
      throw invalidInput("an executable operation needs a payload (use {} for none)");
    }
    const bank = await tx.query(
      `SELECT 1 FROM memory.memory_banks WHERE tenant_id = $1 AND bank_id = $2 FOR NO KEY UPDATE`,
      [scope.tenantId, scope.bankId],
    );
    if (bank.rows.length === 0) throw notFound(`bank ${scope.bankId} not found`);

    const key = input.serializationKey ?? null;
    if (input.dedupe) {
      const { rows } = await tx.query<{ id: string }>(
        `SELECT id FROM memory.memory_operations
          WHERE tenant_id = $1 AND bank_id = $2 AND kind = $3
            AND ($4::text IS NULL OR serialization_key = $4)
            AND status = ANY ($5::text[])
          ORDER BY created_at LIMIT 1`,
        [scope.tenantId, scope.bankId, input.kind, key, [...input.dedupe.statuses]],
      );
      if (rows[0]) return { id: rows[0].id, deduplicated: true };
    }

    const id = input.id ?? uuidv7();
    const { rows } = await tx.query<{ id: string; inserted: boolean }>(
      `WITH ins AS (
         INSERT INTO memory.memory_operations (tenant_id, bank_id, id, kind, payload, serialization_key)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO NOTHING
         RETURNING id)
       SELECT id, true AS inserted FROM ins
       UNION ALL
       SELECT id, false FROM memory.memory_operations WHERE id = $3 AND NOT EXISTS (SELECT 1 FROM ins)`,
      [scope.tenantId, scope.bankId, id, input.kind, JSON.stringify(input.payload), key],
    );
    if (!rows[0]) throw conflict(`operation id ${id} belongs to another tenant`);
    return { id: rows[0].id, deduplicated: !rows[0].inserted };
  }

  /** Submit in its own transaction, then deliver. */
  async submit(scope: MemoryScope, input: SubmitInput): Promise<Submitted> {
    const out = await withScope(this.pool, scope, SYSTEM, (tx) => this.insert(tx, scope, input));
    if (!out.deduplicated) await this.deliver({ id: out.id, kind: input.kind });
    return out;
  }

  /**
   * A batch: one non-executable parent and its children, atomically (a parent
   * whose children never committed could never resolve). The parent's status
   * is derived from its children as they finish.
   */
  async submitBatch(scope: MemoryScope, parentKind: string, children: readonly SubmitInput[]): Promise<{ parentId: string; childIds: string[] }> {
    if (children.length === 0) throw invalidInput("a batch needs at least one child");
    const out = await withScope(this.pool, scope, SYSTEM, async (tx) => {
      const parentId = uuidv7();
      await tx.query(
        `INSERT INTO memory.memory_operations (tenant_id, bank_id, id, kind, payload, result_metadata)
         VALUES ($1, $2, $3, $4, NULL, '{"is_parent": true}'::jsonb)`,
        [scope.tenantId, scope.bankId, parentId, parentKind],
      );
      const childIds: string[] = [];
      for (const child of children) {
        const { id } = await this.insert(tx, scope, { ...child, dedupe: undefined });
        await tx.query(`UPDATE memory.memory_operations SET parent_id = $2 WHERE tenant_id = $1 AND id = $3`, [
          scope.tenantId,
          parentId,
          id,
        ]);
        childIds.push(id);
      }
      return { parentId, childIds };
    });
    for (const [i, id] of out.childIds.entries()) await this.deliver({ id, kind: children[i]!.kind });
    return out;
  }

  /** Hand an id to the transport. Never throws: a lost message is recovered by `sweep`. */
  async deliver(msg: EnqueueMessage): Promise<void> {
    try {
      await this.jobs.enqueue(msg);
    } catch (err) {
      this.log.warn({ err, opId: msg.id }, "enqueue failed; the maintenance sweep will re-send it");
    }
  }

  // ── Running ──────────────────────────────────────────────────────────────

  /**
   * Run one operation by id — what the host calls when a message arrives.
   * Safe to call for duplicate, late or stale deliveries: only a claimable
   * pending row ever executes, and only its own run can finish it.
   */
  async run(id: string, opts: { deadlineAt?: number } = {}): Promise<RunResult> {
    const located = await withDiscovery(this.pool, async (tx) => {
      const { rows } = await tx.query<{ tenant_id: string; bank_id: string }>(`SELECT * FROM memory.operation_scope($1)`, [id]);
      return rows[0];
    });
    if (!located) return "skipped";
    const scope: MemoryScope = { tenantId: located.tenant_id, bankId: located.bank_id };

    const claim = await withScope(this.pool, scope, SYSTEM, async (tx) => {
      const { rows } = await tx.query<OpRow>(
        `SELECT ${COLS.split(",").map((c) => `o.${c.trim()}`).join(", ")} FROM memory.memory_operations o
          WHERE o.tenant_id = $1 AND o.id = $3 AND ${CLAIMABLE}
          FOR UPDATE OF o SKIP LOCKED`,
        [scope.tenantId, PER_BANK, id],
      );
      if (!rows[0]) {
        // "blocked" means "will become runnable" — a batch parent (no payload)
        // never does, so it is "skipped", never something to re-deliver.
        const { rows: cur } = await tx.query<{ waiting: boolean }>(
          `SELECT (status = 'pending' AND payload IS NOT NULL) AS waiting
             FROM memory.memory_operations WHERE tenant_id = $1 AND id = $2`,
          [scope.tenantId, id],
        );
        return { blocked: cur[0]?.waiting === true } as const;
      }
      const token = uuidv7();
      // Re-check on the locked row: a predicate read before the lock may be stale.
      const { rows: claimed } = await tx.query<OpRow>(
        `UPDATE memory.memory_operations o
            SET status = 'processing', claimed_at = now(), run_token = $4, updated_at = now()
          WHERE o.tenant_id = $1 AND o.id = $3 AND ${CLAIMABLE}
          RETURNING ${COLS}`,
        [scope.tenantId, PER_BANK, id, token],
      );
      return claimed[0] ? ({ op: toOperation(claimed[0]), token } as const) : ({ blocked: true } as const);
    });
    if ("blocked" in claim) return claim.blocked ? "blocked" : "skipped";

    const { op, token } = claim;
    const handler = this.handlers[op.kind];
    let outcome: { status: "completed"; metadata: Record<string, unknown> } | { status: "error"; err: unknown };
    if (!handler) {
      outcome = { status: "error", err: new NonRetryable(`no handler for operation kind "${op.kind}"`) };
    } else {
      try {
        const metadata =
          (await handler({
            op,
            scope,
            deadlineAt: opts.deadlineAt ?? Date.now() + 14 * 60_000,
            isAlive: () => this.isAlive(scope, op.id, token),
            progress: (patch) => this.progress(scope, op.id, token, patch),
          })) ?? {};
        outcome = { status: "completed", metadata };
      } catch (err) {
        outcome = { status: "error", err };
      }
    }

    const { result, redeliver } = await this.finish(scope, op, token, outcome);
    // Deliveries happen only AFTER the transaction committed: a message for a
    // row whose new state is not yet visible would be claimed, found
    // unclaimable, and dropped.
    if (redeliver) await this.deliver(redeliver);
    if (PER_BANK_KINDS.has(op.kind) || op.serializationKey) await this.handOff(scope, op);
    return result;
  }

  private async isAlive(scope: MemoryScope, id: string, token: string): Promise<boolean> {
    try {
      const { rows } = await withScope(this.pool, scope, SYSTEM, (tx) =>
        tx.query<{ ok: boolean }>(
          `SELECT (status = 'processing' AND run_token = $3) AS ok FROM memory.memory_operations WHERE tenant_id = $1 AND id = $2`,
          [scope.tenantId, id, token],
        ),
      );
      return rows[0]?.ok === true;
    } catch {
      return true; // A database blip must not abort good work.
    }
  }

  private async progress(scope: MemoryScope, id: string, token: string, patch: Record<string, unknown>): Promise<void> {
    await withScope(this.pool, scope, SYSTEM, (tx) =>
      tx.query(
        `UPDATE memory.memory_operations SET result_metadata = result_metadata || $4::jsonb, updated_at = now()
          WHERE tenant_id = $1 AND id = $2 AND run_token = $3 AND status = 'processing'`,
        [scope.tenantId, id, token, JSON.stringify(patch)],
      ),
    );
  }

  /** Write the run's outcome — guarded so it can never overwrite a cancel or a newer run. */
  private async finish(
    scope: MemoryScope,
    op: Operation,
    token: string,
    outcome: { status: "completed"; metadata: Record<string, unknown> } | { status: "error"; err: unknown },
  ): Promise<{ result: RunResult; redeliver?: EnqueueMessage }> {
    return withScope(this.pool, scope, SYSTEM, async (tx) => {
      const guard = `tenant_id = $1 AND id = $2 AND run_token = $3`;
      const base = [scope.tenantId, op.id, token];

      if (outcome.status === "completed") {
        const { rows } = await tx.query(
          `UPDATE memory.memory_operations
              SET status = 'completed', error_message = NULL, completed_at = now(), updated_at = now(),
                  run_token = NULL, claimed_at = NULL, result_metadata = result_metadata || $4::jsonb,
                  payload = CASE WHEN kind = ANY ($5::text[]) THEN '{"scrubbed":true}'::jsonb ELSE payload END
            WHERE ${guard} AND status = 'processing' RETURNING id`,
          [...base, JSON.stringify(outcome.metadata), [...this.scrub]],
        );
        return { result: await this.afterTerminal(tx, scope, op, rows.length > 0, "completed") };
      }

      const err = outcome.err;
      const message = (err instanceof Error ? err.message : String(err)).slice(0, ERROR_CAP);

      if (err instanceof Defer) {
        const { rows } = await tx.query(
          `UPDATE memory.memory_operations
              SET status = 'pending', next_retry_at = $4, run_token = NULL, claimed_at = NULL, updated_at = now(),
                  result_metadata = result_metadata || $5::jsonb
            WHERE ${guard} AND status <> 'cancelled' RETURNING id`,
          [...base, err.at, JSON.stringify(err.metadata)],
        );
        return rows.length > 0
          ? { result: "deferred", redeliver: { id: op.id, kind: op.kind, notBefore: err.at } }
          : { result: this.lostRun(op) };
      }

      const retryAt = await this.retryTime(tx, scope, op, err);
      if (retryAt) {
        const { rows } = await tx.query(
          `UPDATE memory.memory_operations
              SET status = 'pending', next_retry_at = $4, retry_count = retry_count + 1, error_message = $5,
                  run_token = NULL, claimed_at = NULL, updated_at = now(),
                  result_metadata = result_metadata || jsonb_build_object('last_retry_error', $5::text)
            WHERE ${guard} AND status <> 'cancelled' RETURNING id`,
          [...base, retryAt, message],
        );
        return rows.length > 0
          ? { result: "retry", redeliver: { id: op.id, kind: op.kind, notBefore: retryAt } }
          : { result: this.lostRun(op) };
      }

      const { rows } = await tx.query(
        `UPDATE memory.memory_operations
            SET status = 'failed', error_message = $4, completed_at = now(), updated_at = now(),
                run_token = NULL, claimed_at = NULL,
                payload = CASE WHEN kind = ANY ($5::text[]) THEN '{"scrubbed":true}'::jsonb ELSE payload END
          WHERE ${guard} AND status <> 'cancelled' RETURNING id`,
        [...base, message, [...this.scrub]],
      );
      return { result: await this.afterTerminal(tx, scope, op, rows.length > 0, "failed") };
    });
  }

  private async afterTerminal(tx: Tx, scope: MemoryScope, op: Operation, wrote: boolean, status: RunResult): Promise<RunResult> {
    if (!wrote) return this.lostRun(op);
    if (op.parentId) await this.rollUp(tx, scope, op.parentId);
    return status;
  }

  private lostRun(op: Operation): RunResult {
    // Cancelled, deleted with its bank, or reclaimed by a newer run: this run's
    // result is stale and is dropped on purpose.
    this.log.warn({ opId: op.id, kind: op.kind }, "operation changed under a run; its result was not written");
    return "cancelled";
  }

  /** When to try again, or null to fail now. */
  private async retryTime(tx: Tx, scope: MemoryScope, op: Operation, err: unknown): Promise<Date | null> {
    if (err instanceof NonRetryable) return null;
    if (err instanceof RetryAt) return op.retryCount < this.maxRetries ? err.at : null;
    if (op.kind === "consolidation") {
      // Unbounded: capping would silently strand the bank's backlog through a
      // long outage. But if another consolidation is already waiting, let IT
      // cover these rows — every retain queues one, so retrying both storms.
      const { rows } = await tx.query(
        `SELECT 1 FROM memory.memory_operations
          WHERE tenant_id = $1 AND bank_id = $2 AND kind = 'consolidation' AND status = 'pending' AND id <> $3 LIMIT 1`,
        [scope.tenantId, scope.bankId, op.id],
      );
      if (rows.length > 0) return null;
      const seconds = Math.min(5 * 2 ** op.retryCount, 1800);
      return new Date(Date.now() + seconds * 1000);
    }
    return op.retryCount < this.maxRetries ? new Date(Date.now() + this.retryBackoffMs) : null;
  }

  /**
   * Derive a batch parent's status once every child has finished. Runs in the
   * child's terminal transaction. A failure outranks a cancellation (it has a
   * cause); a cancelled parent is never revived by late children.
   */
  private async rollUp(tx: Tx, scope: MemoryScope, parentId: string): Promise<void> {
    try {
      const parent = await tx.query<{ status: OperationStatus }>(
        `SELECT status FROM memory.memory_operations WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [scope.tenantId, parentId],
      );
      if (!parent.rows[0] || parent.rows[0].status === "cancelled") return;
      const { rows } = await tx.query<{ status: OperationStatus; error_message: string | null }>(
        `SELECT status, error_message FROM memory.memory_operations WHERE tenant_id = $1 AND parent_id = $2`,
        [scope.tenantId, parentId],
      );
      if (rows.some((r) => r.status === "pending" || r.status === "processing")) return;
      const failed = rows.filter((r) => r.status === "failed");
      if (failed.length > 0) {
        const reasons = [...new Set(failed.map((r) => r.error_message ?? "unknown error"))].join("; ");
        await tx.query(
          `UPDATE memory.memory_operations SET status = 'failed', completed_at = now(), updated_at = now(), error_message = $3
            WHERE tenant_id = $1 AND id = $2`,
          [scope.tenantId, parentId, `${failed.length} of ${rows.length} parts failed: ${reasons}`.slice(0, ERROR_CAP)],
        );
      } else if (rows.some((r) => r.status === "cancelled")) {
        await tx.query(`UPDATE memory.memory_operations SET status = 'cancelled', updated_at = now() WHERE tenant_id = $1 AND id = $2`, [
          scope.tenantId,
          parentId,
        ]);
      } else {
        await tx.query(
          `UPDATE memory.memory_operations SET status = 'completed', completed_at = now(), updated_at = now() WHERE tenant_id = $1 AND id = $2`,
          [scope.tenantId, parentId],
        );
      }
    } catch (err) {
      // The child's own status is the critical write; a rollup failure is logged, never raised.
      this.log.error({ err, parentId }, "batch rollup failed");
    }
  }

  /** After a serialized run ends, the next waiting peer is delivered — this replaces a poller's next poll. */
  private async handOff(scope: MemoryScope, op: Operation): Promise<void> {
    const next = await withScope(this.pool, scope, SYSTEM, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `SELECT o.id FROM memory.memory_operations o
          WHERE o.tenant_id = $1 AND o.bank_id = $3 AND o.kind = $4
            AND ($5::text IS NULL OR o.serialization_key = $5)
            AND ${CLAIMABLE}
          ORDER BY o.created_at, o.id LIMIT 1`,
        [scope.tenantId, PER_BANK, scope.bankId, op.kind, PER_BANK_KINDS.has(op.kind) ? null : op.serializationKey],
      );
      return rows[0]?.id;
    });
    if (next) await this.deliver({ id: next, kind: op.kind });
  }

  // ── Control ──────────────────────────────────────────────────────────────

  async get(scope: MemoryScope, id: string): Promise<Operation | null> {
    return withScope(this.pool, scope, SYSTEM, async (tx) => {
      const { rows } = await tx.query<OpRow>(
        `SELECT ${COLS} FROM memory.memory_operations WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`,
        [scope.tenantId, scope.bankId, id],
      );
      return rows[0] ? toOperation(rows[0]) : null;
    });
  }

  /** Cancel a pending or running op. Sticky: no run can overwrite it afterwards. */
  async cancel(scope: MemoryScope, id: string): Promise<void> {
    await withScope(this.pool, scope, SYSTEM, async (tx) => {
      const { rows } = await tx.query<{ parent_id: string | null }>(
        `UPDATE memory.memory_operations SET status = 'cancelled', updated_at = now()
          WHERE tenant_id = $1 AND bank_id = $2 AND id = $3 AND status IN ('pending', 'processing')
          RETURNING parent_id`,
        [scope.tenantId, scope.bankId, id],
      );
      if (!rows[0]) {
        const exists = await tx.query(`SELECT 1 FROM memory.memory_operations WHERE tenant_id = $1 AND bank_id = $2 AND id = $3`, [
          scope.tenantId,
          scope.bankId,
          id,
        ]);
        throw exists.rows.length > 0 ? conflict(`operation ${id} has already finished`) : notFound(`operation ${id} not found`);
      }
      if (rows[0].parent_id) await this.rollUp(tx, scope, rows[0].parent_id);
    });
  }

  /** Re-queue a failed or cancelled op (or run a deferred one now), with a fresh retry budget. */
  async retry(scope: MemoryScope, id: string): Promise<void> {
    const kind = await withScope(this.pool, scope, SYSTEM, async (tx) => {
      const { rows } = await tx.query<{ kind: string }>(
        `UPDATE memory.memory_operations
            SET status = 'pending', error_message = NULL, completed_at = NULL, next_retry_at = NULL,
                run_token = NULL, claimed_at = NULL, retry_count = 0, updated_at = now()
          WHERE tenant_id = $1 AND bank_id = $2 AND id = $3 AND payload IS NOT NULL
            AND (status IN ('failed', 'cancelled') OR (status = 'pending' AND next_retry_at > now()))
          RETURNING kind`,
        [scope.tenantId, scope.bankId, id],
      );
      if (!rows[0]) throw conflict(`operation ${id} is not retryable`);
      return rows[0].kind;
    });
    await this.deliver({ id, kind });
  }

  // ── Maintenance ──────────────────────────────────────────────────────────

  /**
   * Catch what the transport lost. Pending, due work nobody touched for
   * `graceMs` is re-sent (duplicates are harmless). Running work whose lease
   * outlived `staleMs` is a dead run: it goes back to pending with one more
   * attempt counted, or fails once the budget is spent, so a job that reliably
   * kills its runner cannot loop for ever.
   */
  async sweep(opts: { graceMs: number; staleMs: number; maxRows?: number }): Promise<{ resent: number; recovered: number; failed: number }> {
    const found = await withDiscovery(this.pool, async (tx) => {
      const { rows } = await tx.query<{ tenant_id: string; bank_id: string; id: string; kind: string; status: OperationStatus }>(
        `SELECT * FROM memory.discover_stranded_operations(make_interval(secs => $1), make_interval(secs => $2), $3)`,
        [opts.graceMs / 1000, opts.staleMs / 1000, opts.maxRows ?? 500],
      );
      return rows;
    });

    let resent = 0;
    let recovered = 0;
    let failed = 0;
    for (const row of found) {
      if (row.status === "pending") {
        await this.deliver({ id: row.id, kind: row.kind });
        resent++;
        continue;
      }
      const scope = { tenantId: row.tenant_id, bankId: row.bank_id };
      const outcome = await withScope(this.pool, scope, SYSTEM, async (tx) => {
        const { rows } = await tx.query<{ status: OperationStatus; parent_id: string | null }>(
          `UPDATE memory.memory_operations
              SET status = CASE WHEN retry_count < $3 THEN 'pending' ELSE 'failed' END,
                  retry_count = CASE WHEN retry_count < $3 THEN retry_count + 1 ELSE retry_count END,
                  error_message = CASE WHEN retry_count < $3 THEN error_message
                                       ELSE 'too many recovery attempts: the run kept dying before it finished' END,
                  completed_at = CASE WHEN retry_count < $3 THEN NULL ELSE now() END,
                  run_token = NULL, claimed_at = NULL, next_retry_at = NULL, updated_at = now()
            WHERE tenant_id = $1 AND id = $2 AND status = 'processing'
            RETURNING status, parent_id`,
          [scope.tenantId, row.id, this.maxRetries],
        );
        const r = rows[0];
        if (r?.status === "failed" && r.parent_id) await this.rollUp(tx, scope, r.parent_id);
        return r?.status;
      });
      if (outcome === "pending") {
        recovered++;
        await this.deliver({ id: row.id, kind: row.kind });
      } else if (outcome === "failed") {
        failed++;
      }
    }
    return { resent, recovered, failed };
  }
}
